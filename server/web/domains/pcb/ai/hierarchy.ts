// hierarchy.ts — the project's schematic as a hierarchy of sheets, for the design tools.
//
// A sheet symbol on one sheet names a file (Sheetfile) that is another document of the project.  The tools that
// draw on a sheet need to know where it hangs (a symbol records the path of sheet uuids above it, and its
// reference under that path), a new sub-sheet needs its file made before its symbol is drawn, and the board is
// updated from the netlist of the whole hierarchy (canvas/pcb-netlist.ts buildNetlist, the editor's own), not
// from each file on its own.

/* eslint-disable @typescript-eslint/no-explicit-any */
import { ED, K, ToolError, projectDocs, resolveDoc } from "./design";
import { topLevelSheetsOf } from "../editor/bootpick";

const W = window as any;
const SCH = (): any => (W.CollabTools && W.CollabTools.sch) || null;

export interface SheetDoc { docId: string; path: string; doc: any }
export interface MadeSheet { docId: string; path: string; created: boolean }
/**
 * How a new sheet file is made where these tools run: the MCP host posts it to the server, the local workspace
 * keeps it with the project's files.  `ensure` answers the document for a project path, making it from `seed`
 * when there is none; with nothing set here a sub-sheet cannot be made.
 */
export const sheetFiles: { ensure: ((path: string, seed: string) => Promise<MadeSheet>) | null } = { ensure: null };

const baseName = (p: string) => p.split("/").pop() || p;
const dirName = (p: string) => { const s = p.split("/"); s.pop(); return s.join("/"); };
export function joinPath(dir: string, file: string): string {
  const out: string[] = [];
  for (const p of (dir + "/" + file).split("/")) { if (p === "..") out.pop(); else if (p && p !== ".") out.push(p); }
  return out.join("/");
}
/** A sheet symbol's field (Sheetname / Sheetfile; files kept before KiCad 7 say "Sheet name" / "Sheet file"). */
export function sheetField(node: any, which: "name" | "file"): string {
  const k = K(); const re = which === "name" ? /^Sheet ?name$/i : /^Sheet ?file$/i;
  const p = k.kids(node, "property").find((q: any) => re.test(k.str(q[1])));
  return p ? k.str(p[2]) : "";
}

/** Every schematic file of the project as it is now (the open one live, the others the server's or the script's planned copy). */
export async function loadSheets(): Promise<SheetDoc[]> {
  const out: SheetDoc[] = [];
  for (const d of projectDocs().filter((x) => x.docType === "kicad_sch")) {
    try { const r = await resolveDoc(d.path); out.push({ docId: d.docId, path: d.path, doc: r.doc }); } catch { /* a file that cannot be read is not part of the hierarchy */ }
  }
  return out;
}

/** The file a sheet symbol on `parent` shows, among the project's sheets. */
export function childOf(sheets: SheetDoc[], parent: SheetDoc, node: any): SheetDoc | null {
  const file = sheetField(node, "file"); if (!file) return null;
  const target = joinPath(dirName(parent.path), file);
  return sheets.find((s) => s.path === target) || sheets.find((s) => s.path === file) || (file.includes("/") ? null : sheets.find((s) => baseName(s.path) === file) || null);
}

interface Hang { parent: SheetDoc; item: any }
/** Each sheet file's places in the hierarchy: the sheet symbols that show it. */
export function hangs(sheets: SheetDoc[]): Map<string, Hang[]> {
  const out = new Map<string, Hang[]>();
  for (const s of sheets) for (const it of s.doc.items.values() as Iterable<any>) {
    if (it.kind !== "sheet") continue;
    const c = childOf(sheets, s, it.node); if (!c) continue;
    const l = out.get(c.path); if (l) l.push({ parent: s, item: it }); else out.set(c.path, [{ parent: s, item: it }]);
  }
  return out;
}
/** True when some sheet of the project holds a sheet symbol: the netlist is the hierarchy's, not each file's. */
export function isHierarchy(sheets: SheetDoc[]): boolean {
  return sheets.some((s) => Array.from(s.doc.items.values() as Iterable<any>).some((it) => it.kind === "sheet"));
}

/**
 * The instance path the items of a sheet file record ("/<root uuid>/<sheet symbol uuid>…"): followed up through the
 * sheet symbols that show it to a file nothing shows (a top-level sheet).  Null for a file that hangs nowhere but is
 * not the root (it is not part of the design yet).
 */
export function homePath(sheets: SheetDoc[], path: string): string | null {
  const up = hangs(sheets); const k = K(); const steps: string[] = []; let at = sheets.find((s) => s.path === path) || null; const seen = new Set<string>();
  while (at) {
    if (seen.has(at.path)) return null; seen.add(at.path);
    const h = (up.get(at.path) || [])[0];
    if (!h) { const u = at.doc.uuid ? String(at.doc.uuid) : ""; return u ? "/" + [u, ...steps].join("/") : null; }
    steps.unshift(k.uuidOf(h.item.node)); at = h.parent;
  }
  return null;
}

/** The project's root sheet: the one named after the project file, else the shallowest file no sheet symbol shows. */
export function rootSheet(sheets: SheetDoc[]): SheetDoc | null {
  if (!sheets.length) return null;
  const st = ED()?.api?.state || {}; const all: any[] = (st.project && st.project.docs) || projectDocs();
  const pro = all.find((d: any) => d && (d.docType === "kicad_pro" || /\.kicad_pro$/.test(d.path || "")));
  const stem = pro ? String(pro.path).replace(/\.kicad_pro$/, "") : "";
  const named = stem ? sheets.find((s) => s.path.replace(/\.kicad_sch$/, "") === stem) : undefined; if (named) return named;
  const up = hangs(sheets); const free = sheets.filter((s) => !up.has(s.path));
  return (free.length ? free : sheets).slice().sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.length - b.path.length)[0];
}

/** SCH_SHEET_LIST::GetNextPageNumber over what the files record: the smallest positive whole page no sheet has. */
export function nextPage(sheets: SheetDoc[], more: string[] = []): number {
  const k = K(); const used = new Set<number>([1]);
  const take = (t: string) => { if (/^\s*\d+\s*$/.test(t)) used.add(parseInt(t, 10)); };
  for (const s of sheets) for (const it of s.doc.items.values() as Iterable<any>) {
    if (it.kind !== "sheet") continue;
    for (const inst of k.kids(it.node, "instances")) for (const pr of k.kids(inst, "project")) for (const pa of k.kids(pr, "path")) { const pg = k.kid(pa, "page"); if (pg) take(k.str(pg[1])); }
  }
  for (const m of more) take(m);
  let n = 1; while (used.has(n)) n++;
  return n;
}

/** The references the project's other sheets use, so a new part or power symbol does not repeat one. */
export function otherRefs(sheets: SheetDoc[], path: string): Set<string> {
  const out = new Set<string>();
  for (const s of sheets) { if (s.path === path) continue; for (const it of s.doc.items.values() as Iterable<any>) if (it.kind === "symbol" && it.ref) out.add(it.ref); }
  return out;
}

/** The netlist of the whole hierarchy, as the editor's Update PCB from Schematic reads it. */
export function projectNetlist(sheets: SheetDoc[]): any {
  const k = K(), s = SCH(), hp = s && s._; if (!hp || !hp.symbolPins) throw new ToolError("The schematic tools are not loaded.");
  const files = new Map<string, { doc: any; uuid: string; file: string }>();
  for (const sh of sheets) files.set(sh.path, { doc: sh.doc, uuid: sh.doc.uuid || "", file: sh.path });
  const root = rootSheet(sheets); if (!root) throw new ToolError("this project has no schematic");
  const ed = ED(); let pro: any = null; try { pro = ed && ed.proSettings ? JSON.parse(ed.proSettings) : null; } catch { pro = null; }
  const st = ed?.api?.state || {}; const all: any[] = (st.project && st.project.docs) || projectDocs();
  let tops: { sheet: { doc: any; uuid: string; file: string }; name: string; uuid: string }[] = [];
  try { tops = topLevelSheetsOf(pro, all, all).map((t: any) => ({ sheet: files.get(t.doc.path)!, name: t.name, uuid: t.uuid })).filter((t: any) => !!t.sheet); } catch { tops = []; }
  const resolve = (file: string, parent: { file: string }) => files.get(joinPath(dirName(parent.file), file)) || files.get(file) || (file.includes("/") ? null : Array.from(files.values()).find((f) => baseName(f.file) === file) || null);
  const isPower = (d: any, it: any) => hp.isPowerSymbol(d, String((k.kid(it.node, "lib_id") || [])[1]));
  return k.pcbNetlist.buildNetlist(tops.length > 1 ? tops : files.get(root.path), resolve, { symbolPins: hp.symbolPins, isPower }, baseName(root.path).replace(/\.kicad_sch$/, ""), k.pcbNetlist.netlistOptions(ed ? ed.proSettings || null : null));
}
