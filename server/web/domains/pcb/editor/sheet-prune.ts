// editor/sheet-prune.ts — a sheet file leaves the project with the last sheet that used it.
//
// Draw Sheet makes the sheet's file at once (tools/sch-tools/sheets.ts ensureSheetDoc).  Deleting the sheet used to
// leave that file behind: the hierarchy no longer showed it, but the project still had it, so GitHub sync, the
// history and downloads kept a sheet nobody could reach.  After a schematic edit that deletes a sheet (or points it
// at another file) the file it named is offered to the server (POST /api/docs/{id}/remove-unused-sheet, src/sheets.rs),
// which removes it only when no schematic of the project still names it and it is not a top-level sheet.  The removal
// joins the edit's undo step: Undo makes the file again with the content it had, Redo removes it again.  Cut keeps
// the file (the sheet may be pasted back), as eeschema keeps it on disk.
import { commitObservers, undoStack } from "./tools";
import { allDocs, publishDocs, refreshDocs, topLevelSchematics } from "./doc";
import { state } from "./appstore";
import { E } from "./state";
import { api } from "./util";
import type { CommitOpts, UndoEntry } from "./types";

type Entry = { docId: string; path: string; docType: string };

const dirOf = (p: string): string => p.split("/").slice(0, -1).join("/");
function joinPath(dir: string, rel: string): string {
  const out: string[] = [];
  for (const x of [...dir.split("/"), ...rel.replace(/\\/g, "/").split("/")]) { if (!x || x === ".") continue; if (x === "..") out.pop(); else out.push(x); }
  return out.join("/");
}
/** The Sheetfile of a (sheet …) node, or "". */
export function sheetFileOfNode(node: unknown[] | null | undefined): string {
  if (!node || node[0] !== "sheet") return "";
  for (const c of node) {
    if (Array.isArray(c) && c[0] === "property" && /^sheet ?file$/i.test(String(c[1]))) return String(c[2] || "");
  }
  return "";
}
/** The files the open sheet's sheets name, as project paths. */
function filesHere(dir: string): Set<string> {
  const out = new Set<string>();
  if (E.kdoc) for (const it of E.kdoc.items.values()) { const f = it.kind === "sheet" ? sheetFileOfNode(it.node) : ""; if (f) out.add(joinPath(dir, f)); }
  return out;
}

/** What the commit is about to drop: the files of the sheets it removes or changes, read before it applies. */
let pending: { docId: string; files: Set<string> } | null = null;

function before(changes: unknown[], opts: CommitOpts | undefined): void {
  pending = null;
  if (!E.kdoc || E.kdoc.type !== "sch" || !state.doc || !state.project || E.viewOnly) return;
  if (opts && (opts.cut || opts.noUndo)) return;   // a cut sheet may be pasted back; a step with no undo has nowhere to keep the file
  const dir = dirOf(state.doc.path); const files = new Set<string>();
  for (const c of changes as { id: string; kind: string }[]) {
    if (c.kind !== "REMOVED" && c.kind !== "MODIFIED") continue;
    const it = E.kdoc.items.get(c.id); const f = it && it.kind === "sheet" ? sheetFileOfNode(it.node) : "";
    if (f) files.add(joinPath(dir, f));
  }
  if (files.size) pending = { docId: state.doc.docId, files };
}

async function removeFile(doc: Entry): Promise<{ path: string; content: string } | null> {
  // the edit's op goes out over the socket just before this request: a "still used" answer is tried again once it has landed
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await api(`/api/docs/${doc.docId}/remove-unused-sheet`, { method: "POST", body: "{}" }) as { ok?: boolean; path?: string; content?: string; reason?: string };
      if (r && r.ok) {
        await refreshDocs();   // the file list follows at once (the server's notice brings everyone else's)
        return { path: r.path || doc.path, content: r.content || "" };
      }
      if (!r || !/still uses it/.test(r.reason || "")) return null;
    } catch (e) { return null; }
    await new Promise((res) => setTimeout(res, 800 * (attempt + 1)));
  }
  return null;
}

async function restoreFile(path: string, content: string): Promise<void> {
  if (!state.project) return;
  const res = await api(`/api/projects/${state.project.projectId}/docs`, { method: "POST", body: JSON.stringify({ path, docType: "kicad_sch" }) }) as { docId?: string; existing?: boolean } | null;
  if (!res || !res.docId) return;
  if (!res.existing) await api(`/api/docs/${res.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "text/plain" }, body: content });
  await refreshDocs(); publishDocs();
}

function after(): void {
  const p = pending; pending = null;
  if (!p || !state.doc || state.doc.docId !== p.docId || !state.project) return;
  const step = undoStack[undoStack.length - 1] as UndoEntry | undefined; if (!step) return;
  const here = filesHere(dirOf(state.doc.path));
  const tops = new Set(topLevelSchematics().map((t) => t.doc.docId));
  const gone = Array.from(p.files).filter((f) => !here.has(f))
    .map((f) => allDocs().find((d) => d.docType === "kicad_sch" && d.path === f))
    .filter((d): d is Entry => !!d && d.docId !== p.docId && !tops.has(d.docId));
  if (!gone.length) return;
  // the removals belong to this step: Undo brings the files back with the sheets, Redo removes them again
  const removed: { path: string; content: string }[] = [];
  const done = Promise.all(gone.map(async (d) => { const r = await removeFile(d); if (r) removed.push(r); }));
  const prevUndo = step.undoOthers, prevRedo = step.redoOthers;
  step.undoOthers = () => { if (prevUndo) prevUndo(); void done.then(() => Promise.all(removed.map((r) => restoreFile(r.path, r.content)))); };
  step.redoOthers = () => {
    if (prevRedo) prevRedo();
    void done.then(async () => {
      await refreshDocs();
      for (const r of removed) { const d = allDocs().find((x) => x.docType === "kicad_sch" && x.path === r.path); if (d) await removeFile(d); }
    });
  };
}

let installed = false;
export function installSheetPrune(): void {
  if (installed) return; installed = true;
  commitObservers.push((phase, changes, _label, opts) => {
    try { if (phase === "before") before(changes, opts as CommitOpts | undefined); else after(); } catch (e) { pending = null; console.warn("sheet prune", e); }
  });
}
