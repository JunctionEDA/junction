import { E, api, appState, applySheetContext, requestRender } from "./editor";
// dialogs/project.ts — the project file (.kicad_pro) and document-level settings.
//
// The collab protocol is item-level: a change names one item by uuid.  Two things the dialogs edit are not items:
//
//  * Page settings — the (paper …) and (title_block …) of a schematic sheet or a board.  They travel as an ordinary op on
//    that document whose single change carries `docProps` (logic.ts pageSettingsChange) under a reserved id.  The server
//    stores and relays ops opaquely, so every web client applies it live and replays it when it loads the document
//    (snapshot + the ops after it).  The desktop has no handler for it and ignores the change; a snapshot the desktop
//    writes afterwards therefore does not contain it.
//
//  * The .kicad_pro — a JSON document of its own (docType kicad_pro).  The web editor never joins it, so a write goes
//    through a short-lived second socket: one marker op on that document moves its head, then the new text is uploaded
//    as the snapshot at that sequence number (the server keeps snapshots insert-only, so it cannot replace the one it
//    has without a new op).  Other clients read the file when they open the project.

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObj = { [k: string]: Json };
interface DocEntry { docId: string; path: string; docType: string }
interface ProjectState { project: { projectId: string; name: string; docs: DocEntry[] } | null; docs: DocEntry[]; docId: string | null; me: unknown; role: string | null }
// appState is read where it is used: this module can be evaluated before ./editor (an import cycle),
// and a copy taken here would then stay undefined for good.

export function proDoc(): DocEntry | null { return appState.project ? appState.project.docs.find((d) => d.docType === "kicad_pro") || null : null; }
/** The parsed .kicad_pro ({} when the project has none or it has not arrived yet). */
export function projectJson(): JsonObj {
  try { const j = E.proSettings ? JSON.parse(E.proSettings) : null; return j && typeof j === "object" && !Array.isArray(j) ? j as JsonObj : {}; } catch (e) { return {}; }
}
/** Fetch the .kicad_pro now (the editor loads it lazily); resolves to the parsed object. */
export async function loadProject(): Promise<JsonObj> {
  const pro = proDoc(); if (!pro) return {};
  const point = historyPoint();
  try {
    const t = point ? (await point.read(pro.docId)).file : await api(`/api/docs/${pro.docId}/content`);
    if (point === historyPoint() && pro.docId === proDoc()?.docId) E.proSettings = typeof t === "string" ? t : JSON.stringify(t);
  } catch (e) { /* keep what we have */ }
  return projectJson();
}
export function obj(v: Json | undefined): JsonObj { return v && typeof v === "object" && !Array.isArray(v) ? v : {}; }
/** Get-or-create a nested object: sub(pro, "schematic", "drawing"). */
export function sub(root: JsonObj, ...path: string[]): JsonObj { let o = root; for (const k of path) { const n = o[k]; if (!n || typeof n !== "object" || Array.isArray(n)) o[k] = {}; o = o[k] as JsonObj; } return o; }

import { sideSession } from "../editor/side-session";
import { historyPoint } from "../editor/history-point";
/** One op on a document this page has not joined; resolves to the op's sequence number. */
export function submitDocOp(docId: string, changes: unknown[]): Promise<number> { return sideSession(docId, changes).then((r) => r.seq); }
/**
 * Another document of the project as it stands now: its snapshot with every later op applied (the same catch-up a
 * joining client gets).  Signed-out viewers fall back to the last snapshot alone.
 */
export async function readDoc(docId: string, docType = "kicad_sch"): Promise<KDoc> {
  let file: string | null = null, ops: { changes: unknown[] }[] = [];
  const point = historyPoint();
  if (point) {
    const past = await point.background(docId);
    file = past.file; ops = past.ops;
  } else {
    try { const r = await sideSession(docId); file = r.file; ops = r.thenOps; } catch (e) { file = null; }
    if (file === null) { const r = await fetch(`/api/docs/${docId}/content`); if (!r.ok) throw new Error(`${r.status}`); file = await r.text(); }
  }
  const doc = KiCadCanvas.parseDoc(file, docType); const IU = docType === "kicad_sch" ? 1e4 : 1e6;
  const applyProps = KiCadCanvas.applyDocProps as (d: KDoc, p: unknown) => boolean;
  for (const op of ops) for (const c of (Array.isArray(op.changes) ? op.changes : []) as (KChange & { docProps?: unknown })[]) {
    try { if (c && c.docProps) applyProps(doc, c.docProps); else KiCadCanvas.applyChange(doc, c, IU); } catch (e) { /* an op this reader cannot take */ }
  }
  return doc;
}

/**
 * Change the .kicad_pro: `mutate` edits a fresh copy of the current file; the result is written back as the
 * project document's next snapshot and becomes this page's design settings at once.  Rejects when the project
 * has no .kicad_pro or the user may not edit.
 */
export async function saveProject(mutate: (pro: JsonObj) => void, label = "project settings"): Promise<JsonObj> {
  const pro = proDoc(); if (!pro) throw new Error("this project has no .kicad_pro file");
  if (E.viewOnly) throw new Error("view-only access");
  const cur = await loadProject(); mutate(cur);
  const text = JSON.stringify(cur, null, 2) + "\n";
  const seq = await submitDocOp(pro.docId, [{ id: "project", kind: "MODIFIED", typeName: "PROJECT_FILE", note: label }]);
  const r = await fetch(`/api/docs/${pro.docId}/snapshots?seq=${seq}`, { method: "POST", headers: { "content-type": "text/plain" }, body: text });
  if (!r.ok) throw new Error(`${r.status} ${await r.text().catch(() => r.statusText)}`);
  adoptProject(text);
  return cur;
}
const listeners = new Set<() => void>();
/** Called whenever the project settings change on this page (after a save). */
export function onProjectChanged(fn: () => void): void { listeners.add(fn); }
export function adoptProject(text: string): void {
  E.proSettings = text;
  const pcb = CollabTools.pcb as (PcbToolModule & { setDesignSettings?(t: string): void }) | undefined;
  if (pcb && pcb.setDesignSettings) { try { pcb.setDesignSettings(text); } catch (e) { /* module without rules */ } }
  if (E.kdoc) { applySheetContext(E.kdoc); requestRender(); }
  for (const fn of listeners) { try { fn(); } catch (e) { console.warn(e); } }
}
// The document list arrives with the project, which can be after the first document is drawn.
export function currentDocEntry(): DocEntry | null { return (appState.docs || []).find((d) => d.docId === appState.docId) || null; }
export function projectDocs(): DocEntry[] { return appState.docs || []; }
export function projectName(): string { const p = proDoc(); return p ? p.path.split("/").pop()!.replace(/\.kicad_pro$/, "") : (appState.project ? appState.project.name : ""); }
/** A document's base as the server holds it: the snapshot text and every op after it (for a copy of the file). */
export function docBase(docId: string): Promise<{ file: string | null; ops: { changes: unknown[] }[] }> {
  const point = historyPoint();
  return point ? point.read(docId) : sideSession(docId).then((r) => ({ file: r.file, ops: r.thenOps }));
}
