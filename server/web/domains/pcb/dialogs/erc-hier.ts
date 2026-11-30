// dialogs/erc-hier.ts — ERC_TESTER::RunTests over the whole SCH_SHEET_LIST: Run ERC checks every sheet of the
// hierarchy, not only the one on screen, and puts each sheet's markers on that sheet.  Each sheet instance is checked
// with its sub-sheets (the sheet pins against their hierarchical labels) and its parent sheet's pins (its labels
// against them); markers carry the sheet path and document they belong to.  The open sheet's markers go to the
// canvas; the others wait until their sheet is opened (onSheetOpened), and the ERC dialog lists them all.
import { E, appState, requestRender, store } from "./editor";
import { obj, projectJson } from "./project";
import { applySeverities, defaultSeverity, sheetOrder } from "./erc-rules";
import { projectSimModelIssues } from "../editor/export-netlist";
import { sheetList, type SheetInstance } from "./sch-hierarchy";
import { currentSheetPath } from "../editor/variant";
import { loadSheets, netMap, onNetsChanged } from "../editor/schnets";
import { reportScale, serverErc, toMarker, uuidIndex } from "../editor/kicad-check";
import { libSymbol } from "./change-symbols";
import * as VM from "../canvas/variant-model";
import { ercLibraries } from "./erc-library";

export interface HierMarker { code: string; severity: string; x: number; y: number; text: string; ids: string[]; docId?: string; sheetPath?: string; sheetKey?: string; selected?: boolean; [k: string]: unknown }
interface SchErc { ercCheck(doc: KDoc, opts: Record<string, unknown>): HierMarker[]; ercHierarchy?(docs: { doc: KDoc; key: string; path?: string | null; parent?: number | null; sheetId?: string | null; root?: boolean }[], opts?: Record<string, unknown>): HierMarker[][]; state: { markers?: unknown[]; markersDoc?: KDoc | null } }
const sch = (): SchErc | null => ((window as unknown as { CollabTools?: { sch?: SchErc } }).CollabTools || {}).sch || null;

/** The project's ERC options for ercCheck: its Pin Conflicts Map, the connection grid (schematic.connection_grid_size,
 *  mils) and the netclasses it defines (net_settings.classes) for undefined_netclass. */
export function ercProjectOpts(): Record<string, unknown> {
  const pro = projectJson(), erc = obj(pro.erc), sch = obj(pro.schematic), ns = obj(pro.net_settings);
  const cg = typeof sch.connection_grid_size === "number" && sch.connection_grid_size > 0 ? sch.connection_grid_size * 0.0254 : 1.27;
  const classes = Array.isArray(ns.classes) ? (ns.classes as unknown[]).map((c) => String(obj(c as never).name || "")).filter((n) => n) : null;
  const sev = obj(erc.rule_severities);
  return { pinMap: Array.isArray(erc.pin_map) ? erc.pin_map : undefined, connectionGrid: cg, netclasses: classes, defaultNetclass: "Default", textVars: sev.unresolved_variable !== "ignore", suffixMode: obj(sch.annotation).reused_sheet_suffixes === true };
}
/** TestVariantSymbols' library adapter for the browser's checks: every variant symbol override the sheets name, loaded
 *  (and flattened) once per run from the project's libraries, then the official ones; none when both of its rules are
 *  ignored. */
export async function variantSymbolOpts(docs: KDoc[]): Promise<{ variantSymbol?: (libId: string) => SNode | null }> {
  const sev = obj(obj(projectJson().erc).rule_severities) as Record<string, unknown>;
  if (sev.variant_symbol_invalid === "ignore" && sev.variant_symbol_incompatible === "ignore") return {};
  const ids = new Set<string>();
  for (const d of docs) for (const it of d.items.values()) if (it.kind === "symbol") for (const id of VM.symbolVariantOverrides(it.node)) ids.add(id);
  const got = new Map<string, SNode | null>();
  await Promise.all([...ids].map(async (id) => { let x: SNode | null = null; try { x = await libSymbol(id); } catch (e) { x = null; } got.set(id, x); }));
  return { variantSymbol: (libId) => got.get(libId) || null };
}
/** The markers of the last hierarchical run, by sheet instance (root first, then by page number). */
let sheets: { docId: string; sheetPath: string; key: string; markers: HierMarker[] }[] = [], runPid: string | null = null;
/** Who checked the last run: KiCad on the server, or the browser's own checks. */
export let ercSource: "kicad" | "browser" = "browser";
const pidNow = (): string | null => { const p = (appState as unknown as { project: { projectId: string } | null }).project; return p ? p.projectId : null; };
/** The last run's sheets, when it was made in this project. */
const runSheets = (): typeof sheets => (runPid === pidNow() ? sheets : []);
const hereDoc = (): string | null => (appState as unknown as { docId: string | null }).docId;
/** The open sheet instance as a run key (its sheet symbol uuids below the root), or null when it cannot be told. */
function hereKey(): string | null {
  const p = currentSheetPath(); if (!p) return null;
  return p.split("/").slice(2).join("/");   // "/<root uuid>/<sheet>/…": the run keys leave the root out
}
/** GetCurrentSheet() among the run's sheet instances: a sheet used twice keeps each instance's markers apart. */
function hereSheet<T extends { docId: string; key: string }>(list: T[]): T | null {
  const here = hereDoc(), k = hereKey();
  return (k !== null ? list.find((x) => x.docId === here && x.key === k) : undefined) || list.find((x) => x.docId === here) || null;
}
/** The marker belongs to the sheet instance on screen (markers without a sheet are the open sheet's). */
export function onOpenSheet(m: { docId?: string; sheetKey?: string }): boolean {
  if (!m.docId) return true;
  if (m.docId !== hereDoc()) return false;
  const s = hereSheet(runSheets()); return !s || m.sheetKey === undefined || m.sheetKey === s.key;
}

/** The browser's run had no net map of the hierarchy: the bus entry member test (net_not_bus_member) was not made. */
export let netMapMissing = false;
/**
 * Run the ERC over every sheet instance.  `resolve` applies the project's exclusions to one sheet's list
 * (dialogs/erc.ts withExclusions).  Returns the open sheet's markers (already on the canvas).
 */
export async function runHierErc(opts: { showAllErrors?: boolean; onPhase?: (msg: string) => void; signal?: AbortSignal }, resolve: (l: HierMarker[]) => HierMarker[]): Promise<HierMarker[] | null> {
  const s = sch(); if (!s) return null;
  let list: SheetInstance[] = [];
  try { list = await sheetList(); } catch (e) { list = []; }
  const here = hereDoc();
  if (!list.length || !list.some((x) => x.docId === here)) return null;   // a sheet outside the hierarchy: the caller checks it alone
  const erc = obj(projectJson().erc), sev = obj(erc.rule_severities) as Record<string, unknown>, base = ercProjectOpts();
  const out: typeof sheets = [], docs: { doc: KDoc; key: string; path?: string | null; parent?: number | null; sheetId?: string | null; root?: boolean }[] = [], raw: HierMarker[][] = [];
  // the sheet instance a sheet symbol sits on, and each instance's KIID_PATH (the top-level sheet's uuid first)
  const parentOf = (inst: SheetInstance): number => (inst.sheetItemId && inst.parentDocId ? list.findIndex((p) => p.docId === inst.parentDocId && p.uuidPath.join("/") === inst.uuidPath.slice(0, -1).join("/")) : -1);
  const fullPath = (inst: SheetInstance): string[] => {
    let top = inst; for (let k = 0; k < 64; k++) { const pi = parentOf(top); if (pi < 0) break; top = list[pi]; }
    const u = String((top.doc as KDoc & { uuid?: string }).uuid || "");
    return u ? [u, ...inst.uuidPath] : [];
  };
  // KiCad's own ERC on the server (editor/kicad-check.ts): each sheet instance takes the report's sheet with its uuid path
  // ("/<root>/<sheet>/…"; the run keys leave the root out).  The browser's checks below when it cannot run.
  const rep = here ? await serverErc(here, { showAllErrors: !!opts.showAllErrors, units: E.units, onPhase: opts.onPhase, signal: opts.signal }) : null;
  const k = reportScale(rep);
  if (opts.signal && opts.signal.aborted) return null;   // the dialog's Cancel: the server run was stopped
  if (rep && Array.isArray(rep.sheets)) {
    for (const inst of list) {
      const key = inst.uuidPath.join("/");
      const ks = rep.sheets.find((x) => { const segs = String(x.uuid_path || "").split("/").filter(Boolean); return segs.length === inst.uuidPath.length + 1 && segs.slice(1).join("/") === key; });
      const doc = inst.docId === here && E.kdoc ? E.kdoc : inst.doc, ix = uuidIndex(doc);
      const all = (ks ? ks.violations || [] : []).map((v) => toMarker(v, ix, k) as unknown as HierMarker);
      const ms = resolve(all);
      const up = ks ? String(ks.uuid_path || "").split("/").filter(Boolean) : fullPath(inst);
      for (const m of ms) { m.docId = inst.docId; m.sheetPath = inst.sheetPath; m.sheetKey = key; m.uuidPath = up; }
      out.push({ docId: inst.docId, sheetPath: inst.sheetPath, key, markers: ms });
    }
    sheets = out; runPid = pidNow(); ercSource = "kicad";
    const mine = hereSheet(out);
    return mine ? mine.markers : [];
  }
  ercSource = "browser";
  // TestLibSymbolIssues, TestPinMap and TestFootprintLinkIssues read the libraries: they are fetched once for the run
  (base as Record<string, unknown>).libraries = await ercLibraries(list.map((inst) => (inst.docId === here && E.kdoc ? E.kdoc : inst.doc)));
  if (opts.signal && opts.signal.aborted) return null;
  // the net names KiCad gives (the hierarchy's net map), for the tests that compare and print them
  let netName: ((i: number, id: string, pin: string) => string | undefined) | undefined;
  let netOfItem: ((i: number, id: string) => { name: string; bus: boolean; prio: number; members: string[] } | undefined) | undefined;
  try {
    await loadSheets();
    const nm = netMap();
    if (nm) {
      const at = list.map((inst) => nm.instances.find((x) => x.file === inst.path && x.uuidPath.slice(1).join("/") === inst.uuidPath.join("/")));
      netName = (i, id, pin) => { const x = at[i]; return x ? nm.index.get(x.index + "|" + id + "#pin:" + pin) : undefined; };
      netOfItem = (i, id) => {
        const x = at[i], name = x ? nm.index.get(x.index + "|" + id) : undefined, e = name ? nm.map.get(name) : undefined;
        return e ? { name: e.name, bus: e.bus, prio: e.driver ? e.driver.prio : 0, members: e.busMembers } : undefined;
      };
    }
  } catch (e) { netName = undefined; netOfItem = undefined; }
  netMapMissing = !netOfItem;
  const vopts = await variantSymbolOpts(list.map((inst) => (inst.docId === here && E.kdoc ? E.kdoc : inst.doc)));
  // TestSimModelIssues (when the test is enabled): every symbol's model created, with the libraries it names
  let simIssues: Map<string, Map<string, string>> | null = null;
  if (String(sev.simulation_model_issue || defaultSeverity("simulation_model_issue")) !== "ignore") {
    if (opts.onPhase) opts.onPhase("Checking SPICE models...");
    try { simIssues = await projectSimModelIssues(); } catch (e) { simIssues = null; }
  }
  for (const [li, inst] of list.entries()) {
    // the sub-sheets this instance's sheet symbols name, and the pins of the sheet symbol that names it
    const subDocs = new Map<string, KDoc>();
    for (const child of list) if (child.parentDocId === inst.docId && child.sheetItemId && child.uuidPath.slice(0, -1).join("/") === inst.uuidPath.join("/")) {
      const it = inst.doc.items.get(child.sheetItemId); if (it && it.file) subDocs.set(it.file, child.doc);
    }
    let parentPins: string[] | null = null;
    const pIdx = parentOf(inst);
    if (inst.sheetItemId && inst.parentDocId) {
      const parent = pIdx >= 0 ? list[pIdx] : undefined;
      const it = parent && parent.doc.items.get(inst.sheetItemId);
      if (it) parentPins = KiCadCanvas.kids(it.node, "pin").map((p) => KiCadCanvas.str(p[1] as SNode));
    }
    const doc = inst.docId === here && E.kdoc ? E.kdoc : inst.doc;
    let ms: HierMarker[] = [];
    // the instance path the symbols record: "/<root uuid>/<sheet uuids>" (the keys leave the root out)
    const fp = fullPath(inst);
    // the tests across sheets (units, local / global and similar names, single global labels) run once below
    try { ms = s.ercCheck(doc, Object.assign({}, base, vopts, { sheetDocs: subDocs, parentPins, showAllErrors: !!opts.showAllErrors, root: !inst.sheetItemId, crossSheet: !s.ercHierarchy ? true : false, path: fp.length ? "/" + fp.join("/") : null, netOfItem: netOfItem ? (id: string) => netOfItem!(li, id) : undefined, simModelIssues: simIssues ? simIssues.get(inst.uuidPath.join("/")) || null : null })); } catch (e) { ms = []; }
    docs.push({ doc, key: inst.uuidPath.join("/"), path: fp.length ? "/" + fp.join("/") : undefined, parent: pIdx >= 0 ? pIdx : null, sheetId: inst.sheetItemId, root: !inst.sheetItemId }); raw.push(ms);
  }
  let cross: HierMarker[][] = [];
  try { cross = s.ercHierarchy ? s.ercHierarchy(docs, Object.assign({}, base, { showAllErrors: !!opts.showAllErrors, netName })) : []; } catch (e) { cross = []; }
  list.forEach((inst, i) => {
    const key = docs[i].key, all = raw[i].concat(cross[i] || []);
    const up = fullPath(inst);
    // SHEETLIST_ERC_ITEMS_PROVIDER: a sheet's markers by x, y and message (the dialog then lists errors before warnings)
    const ms = resolve(applySeverities(sheetOrder(all), sev) as HierMarker[]);
    for (const m of ms) {
      m.docId = inst.docId; m.sheetPath = inst.sheetPath; m.sheetKey = key; m.uuidPath = up;
      // ERC_ITEM::GetMainItemSheetPath / GetAuxItemSheetPath: an item on another sheet instance keeps that sheet
      for (const it of (m.items as { sheet?: number; docId?: string; sheetPath?: string; sheetKey?: string }[] | undefined) || []) {
        const at = typeof it.sheet === "number" ? list[it.sheet] : undefined;
        if (at && it.sheet !== i) { it.docId = at.docId; it.sheetPath = at.sheetPath; it.sheetKey = docs[it.sheet!].key; }
      }
    }
    out.push({ docId: inst.docId, sheetPath: inst.sheetPath, key, markers: ms });
  });
  sheets = out; runPid = pidNow();
  const mine = hereSheet(out);
  return mine ? mine.markers : [];
}

/** Every marker of the last run in hierarchy order; the open sheet's entry is the live list on the canvas. */
export function allMarkers(live: HierMarker[]): HierMarker[] {
  const sheets = runSheets(); if (!sheets.length) return live;
  const open = hereSheet(sheets), out: HierMarker[] = [];
  for (const s of sheets) out.push(...(s === open ? live : s.markers));
  if (!open) out.push(...live);
  return out;
}
/**
 * Hand a changed full list back (an exclusion, a deleted marker, a severity change): each sheet keeps its markers in
 * the list's order; returns the open sheet's part for the canvas.
 */
export function distribute(all: HierMarker[]): HierMarker[] {
  const sheets = runSheets();
  if (!sheets.length) return all;
  const open = hereSheet(sheets);
  for (const s of sheets) s.markers = [];
  const live: HierMarker[] = [];
  for (const m of all) {
    // keys leave the top-level sheet out, so several top-level sheets all have the key "": the document tells them apart
    const s = sheets.find((x) => x.key === m.sheetKey && (!m.docId || x.docId === m.docId)) || (m.docId ? null : open) || null;
    if (s) s.markers.push(m);
    if (s ? s === open : !m.docId || m.docId === hereDoc()) live.push(m);
  }
  return live;
}
/** A sheet just opened: its markers from the last run go on the canvas (SCH_SCREEN keeps its own markers; another
 *  sheet's never show here). */
let shown: { doc: KDoc; key: string | null } | null = null;
export function onSheetOpened(): void {
  if (!E.kdoc || E.kdoc.type !== "sch") return;
  const s = hereSheet(runSheets()), list = s ? s.markers : [];
  shown = { doc: E.kdoc, key: s ? s.key : null };
  const EE = E as unknown as { markers: unknown[]; renderOpts: Record<string, unknown> };
  if (!list.length && !(EE.markers && EE.markers.length)) return;
  const M = sch(); if (M) { M.state.markers = list; M.state.markersDoc = E.kdoc; }
  EE.markers = list; EE.renderOpts.markers = list.length ? list : undefined;
  (store as unknown as { slice(k: string, v: unknown): void }).slice("viewport", { renderOpts: Object.assign({}, EE.renderOpts) }); requestRender();
}
/** The last run's sheet instances in page order with the one on screen (FindNext's SCH_SHEET_LIST walk). */
export function runSheetList(): { sheets: { docId: string; sheetPath: string; key: string; markers: HierMarker[] }[]; open: number } {
  const list = runSheets(), o = hereSheet(list);
  return { sheets: list, open: o ? list.indexOf(o) : -1 };
}
// The open sheet's instance is known once the other sheets are read (the net map): a sheet used twice may turn out to
// be another instance than the one first guessed, and its own markers go up then.
onNetsChanged(() => {
  if (!shown || !E.kdoc || shown.doc !== E.kdoc) return;
  const s = hereSheet(runSheets());
  if (s && s.key !== shown.key) onSheetOpened();
});
/** A project switch forgets the run. */
/** ours (Live duplicate designators): every sheet instance as the annotation check takes it, the open one at `here`
 * (the editor's own copy of it); the open sheet alone when it is outside the hierarchy. */
export async function annotationInstances(): Promise<{ insts: { doc: KDoc; path: string | null; page: number }[]; here: number }> {
  let list: SheetInstance[] = []; try { list = await sheetList(); } catch { list = []; }
  const hereId = hereDoc(), k = hereKey();
  if (!E.kdoc) return { insts: [], here: -1 };
  if (!list.length || !list.some((x) => x.docId === hereId)) return { insts: [{ doc: E.kdoc as KDoc, path: null, page: 1 }], here: 0 };
  const parentOf = (inst: SheetInstance): number => (inst.sheetItemId && inst.parentDocId ? list.findIndex((p) => p.docId === inst.parentDocId && p.uuidPath.join("/") === inst.uuidPath.slice(0, -1).join("/")) : -1);
  const fullPath = (inst: SheetInstance): string | null => {
    let top = inst; for (let n = 0; n < 64; n++) { const pi = parentOf(top); if (pi < 0) break; top = list[pi]; }
    const u = String((top.doc as KDoc & { uuid?: string }).uuid || ""); return u ? "/" + [u, ...inst.uuidPath].join("/") : null;
  };
  let here = k !== null ? list.findIndex((x) => x.docId === hereId && x.uuidPath.join("/") === k) : -1; if (here < 0) here = list.findIndex((x) => x.docId === hereId);
  const insts = list.map((inst, i) => ({ doc: (inst.docId === hereId ? E.kdoc : inst.doc) as KDoc, path: fullPath(inst), page: i + 1 }));
  return { insts, here };
}
export function forgetHierErc(): void { sheets = []; runPid = null; }
