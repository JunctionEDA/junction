// editor/export-netlist — File > Export > Netlist… (DIALOG_EXPORT_NETLIST): a notebook of the netlist formats,
// "Export Netlist" / "Close".  KiCad and Allegro (sim/netlist-kicad.ts), OrcadPCB2, CadStar, PADS
// (sim/netlist-formats.ts), all from the project's hierarchy, SPICE and SPICE Model (sim/spice-netlist.ts).
// The file is offered as a download named after the project (<stem>.net / .cir); Allegro's netlist and its devices/
// folder of device files come as one .zip, as the browser cannot write a folder next to the file.  The page last used and the SPICE
// options are remembered per browser, as KiCad keeps them in its settings.
import { E } from "./state";
import { state } from "./appstore";
import { box, checkField, h, messageBox, note, notebook, openDialog, reportPanel, textField, type Field, type ReportLine } from "./pcbdialogs/ui";
import { openAnnotate } from "../dialogs/annotate";
import { footprintPadsOf, projectNetlist } from "./pcbdialogs/update-pcb";
import { liveDocument, loadProjectFile, projectDocs } from "./projectfile";
import { download, fileStem } from "./download";
import { schEngineJob, schEngineUsable } from "../engine/bridge";
import * as NK from "../sim/netlist-kicad";
import { schVariantNames } from "../dialogs/sch-variants";
import { zip } from "../fab/zip";
import { KICAD_BASE_VERSION } from "../canvas/version";
import * as SP from "../sim/spice-netlist";
import { runKibisDeck } from "../sim/kibis-run";
import { NGSPICE_URL } from "../sim/ngspice-url";
import { openWorker } from "../plugins/spice";
import { builtinLibrary } from "../sim/builtin-libs";
import * as NF from "../sim/netlist-formats";
import * as S from "../dialogs/sim-model-logic";
import { projectModelFiles } from "../dialogs/sim-files";
import { symbolViewForVariant } from "../canvas/variant-model";
import { currentVariant } from "./variant";

const PAGES = ["KiCad", "OrcadPCB2", "Allegro", "CadStar", "PADS", "SPICE", "SPICE Model"] as const;
const HEAD: Record<string, string> = { KiCad: "Export netlist in KiCad format", OrcadPCB2: "Export netlist in OrcadPCB2 format", Allegro: "Export netlist in Allegro format",
  CadStar: "Export netlist in CadStar format", PADS: "Export netlist in PADS format", SPICE: "Export netlist in SPICE format", "SPICE Model": "Export netlist as a SPICE .subckt model" };
const EXT: Record<string, string> = { KiCad: "net", OrcadPCB2: "net", Allegro: "txt", CadStar: "frp", PADS: "asc", SPICE: "cir", "SPICE Model": "sub" };

interface Saved { page?: number; curSheetAsRoot?: boolean; saveAllVoltages?: boolean; saveAllCurrents?: boolean; saveAllDissipations?: boolean; saveAllEvents?: boolean; modelCurSheetAsRoot?: boolean }
const KEY = "kc.exportNetlist";
function loadSaved(): Saved { try { return JSON.parse(localStorage.getItem(KEY) || "{}") as Saved; } catch (e) { return {}; } }
function store(s: Saved): void { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) { /* not remembered */ } }

interface SchInternals { _?: { symbolPins(doc: KDoc, item: KItem): { number: string }[]; isPowerSymbol(doc: KDoc, libId: string): boolean } }

/** The ngspice parameter tables (static/dist/sim-ngspice.js, the bundle the Simulation Model Editor loads) in this
 *  bundle's model logic: without them an ngspice model (a transistor, a diode, a MOSFET) has no parameters, so its
 *  .model line and its instance parameters (l=, w=, area=) would be left out of the netlist. */
let ngTables: Promise<void> | null = null;
export function loadNgspiceTables(): Promise<void> {
  if (S.hasNgspiceData()) return Promise.resolve();
  const w = window as unknown as { KiCadSimNgspice?: Parameters<typeof S.setNgspiceData>[0] };
  if (w.KiCadSimNgspice) { S.setNgspiceData(w.KiCadSimNgspice); return Promise.resolve(); }
  if (!ngTables) ngTables = new Promise<void>((resolve) => {
    const own = document.querySelector<HTMLScriptElement>('script[src*="/static/dist/editor.js"]');
    const query = own ? (own.getAttribute("src") || "").split("?")[1] : "";
    const sc = document.createElement("script"); sc.src = "/static/dist/sim-ngspice.js" + (query ? "?" + query : "");
    sc.onload = () => { if (w.KiCadSimNgspice) S.setNgspiceData(w.KiCadSimNgspice); resolve(); };
    sc.onerror = () => { ngTables = null; resolve(); };
    document.head.appendChild(sc);
  });
  return ngTables;
}

/** The SPICE netlist of the project's hierarchy (or of the current sheet's subtree) with its libraries read. */
export async function projectSpiceNetlist(options: number, report: (m: string, sev: "error" | "warning") => void, model = false, items?: (list: SP.SimItemInfo[]) => void): Promise<string | null> {
  const [res] = await Promise.all([projectNetlist(), loadNgspiceTables()]);
  if ("error" in res) { report(res.error, "error"); return null; }
  const sch = CollabTools.sch as (SchToolModule & SchInternals) | undefined, hp = sch && sch._;
  if (!hp) { report("The schematic tools are not loaded.", "error"); return null; }
  const insts = res.netlist.instances || [];
  // each instance with the sheet symbol that places it (its exclude-from-simulation and fields) and its parent's version
  const docOf = (f: string): KDoc | null => { const x = res.files.get(f); return x ? (x.doc as KDoc) : null; };
  const placed = new Map(NK.nlSheets(insts, docOf).map((s) => [s.uuidPath.join("/"), s]));
  const parentDoc = (u: string[]): KDoc | null => { const p = insts.find((i) => i.uuidPath.length === u.length - 1 && i.uuidPath.every((x, k) => u[k] === x)); return p ? docOf(p.file) : null; };
  let sheets = insts.map((i) => { const pl = placed.get(i.uuidPath.join("/")), pd = parentDoc(i.uuidPath);
    return { index: i.index, uuidPath: i.uuidPath, doc: docOf(i.file) as KDoc, sheetNode: pl ? pl.sheetNode : null, parentVersion: pd ? pd.version : undefined }; }).filter((s) => s.doc);
  if (options & SP.OPTION_CUR_SHEET_AS_ROOT) {
    const cur = projectDocs().find((d) => d.docId === state.docId) || null;
    const here = insts.find((i) => cur && i.file === cur.path);
    if (here) sheets = sheets.filter((s) => here.uuidPath.every((u, k) => s.uuidPath[k] === u));
  }
  const variant = currentVariant();
  if (variant) SP.setVariantView((n, v, path, ver) => symbolViewForVariant(n, v, path, ver));
  let textVars: Record<string, string> = {};
  try { const pro = E.proSettings ? JSON.parse(E.proSettings as string) as Record<string, unknown> : {}; textVars = (pro.text_variables as Record<string, string>) || {}; } catch (e) { textVars = {}; }
  const { symbols, texts, ports } = SP.readHierarchy({ sheets, netMap: res.netlist.netMap || new Map(), symbolPins: hp.symbolPins,
    isPower: (d, it) => hp.isPowerSymbol(d, String(((KiCadCanvas.kid(it.node, "lib_id") as SNode | null) || [])[1])), variant: variant || undefined, textVars });
  // every Sim.Library the symbols name, read before the (synchronous) exporter runs
  const files = projectModelFiles(projectDocs()), libs = new Map<string, S.SpiceLibrary | null>();
  const norm = (s: string): string => s.replace(/\\/g, "/").replace(/^\$\{KIPRJMOD\}\//, "").replace(/^\.\//, "");
  for (const sym of symbols) {
    const p = (sym.fields.find((f) => f.name === S.F.LIBRARY) || { value: "" }).value; if (!p || libs.has(p)) continue;
    const f = files.find((x) => norm(x.path) === norm(p)) || files.find((x) => norm(p).endsWith("/" + norm(x.path))) || null;
    let text: string | null = builtinLibrary(p); try { if (text === null) text = f ? await f.load() : null; } catch (e) { text = null; }
    if (text !== null && !S.isIbisPath(p)) {
      const errs: string[] = [];
      text = await S.expandSpiceIncludes(text, p, async (cands) => { for (const c of cands) { const g = files.find((x) => norm(x.path) === norm(c)); if (g) { const t = await g.load(); if (t !== null) return t; } } return null; }, errs);
    }
    libs.set(p, text === null ? null : S.isIbisPath(p) ? S.parseIbisLibrary(text, p) : S.parseSpiceLibrary(text));
  }
  return SP.spiceNetlistRunningKibis({ symbols, texts, options, library: (p) => libs.get(p) || null, report, subckt: model ? { name: projectName(), ports } : undefined, items }, kibisDeck);
}
/** KIBIS_PIN::getKuKdFromFile's ngspice: one of its own for each deck, ended with it (the deck quits it). */
async function kibisDeck(deck: string): Promise<string | null> {
  let session: Awaited<ReturnType<typeof openWorker>> | null = null;
  try { session = await openWorker(NGSPICE_URL); return await runKibisDeck(session, deck); }
  catch (e) { console.warn(e); return null; }
  finally { if (session) session.close(); }
}

/**
 * ERC_TESTER::TestSimModelIssues over the hierarchy: each symbol of each sheet instance taking part in the simulation
 * (ExtractSimulationModelFacts) gets its model created (SIM_LIB_MGR::CreateModel with the libraries it names read
 * first); the messages of a symbol whose creation reported any, by sheet instance (its uuid path below the root) and
 * symbol id.  Null when the project's netlist cannot be built.
 */
export async function projectSimModelIssues(): Promise<Map<string, Map<string, string>> | null> {
  const res = await projectNetlist(); if ("error" in res) return null;
  const sch = CollabTools.sch as (SchToolModule & SchInternals) | undefined, hp = sch && sch._; if (!hp) return null;
  const insts = res.netlist.instances || [];
  const docOf = (f: string): KDoc | null => { const x = res.files.get(f); return x ? (x.doc as KDoc) : null; };
  const placed = new Map(NK.nlSheets(insts, docOf).map((s) => [s.uuidPath.join("/"), s]));
  const parentDoc = (u: string[]): KDoc | null => { const p = insts.find((i) => i.uuidPath.length === u.length - 1 && i.uuidPath.every((x, k) => u[k] === x)); return p ? docOf(p.file) : null; };
  const sheets = insts.map((i) => { const pl = placed.get(i.uuidPath.join("/")), pd = parentDoc(i.uuidPath);
    return { index: i.index, uuidPath: i.uuidPath, doc: docOf(i.file) as KDoc, sheetNode: pl ? pl.sheetNode : null, parentVersion: pd ? pd.version : undefined }; }).filter((s) => s.doc);
  const variant = currentVariant();
  if (variant) SP.setVariantView((n, v, path, ver) => symbolViewForVariant(n, v, path, ver));
  let textVars: Record<string, string> = {};
  try { const pro = E.proSettings ? JSON.parse(E.proSettings as string) as Record<string, unknown> : {}; textVars = (pro.text_variables as Record<string, string>) || {}; } catch (e) { textVars = {}; }
  const facts: SP.SimModelFact[] = [];
  SP.readHierarchy({ sheets, netMap: res.netlist.netMap || new Map(), symbolPins: hp.symbolPins,
    isPower: (d, it) => hp.isPowerSymbol(d, String(((KiCadCanvas.kid(it.node, "lib_id") as SNode | null) || [])[1])), variant: variant || undefined, textVars, facts });
  const libs = await readSimLibraries(facts.map((f) => (f.fields.find((x) => x.name === S.F.LIBRARY) || { value: "" }).value));
  const out = new Map<string, Map<string, string>>();
  for (const f of facts) {
    const msgs = SP.createSymbolModel(f, (p) => libs.get(p) || null); if (!msgs.length) continue;
    const key = f.uuidPath.slice(1).join("/"); let m = out.get(key); if (!m) out.set(key, (m = new Map()));
    m.set(f.id, msgs.join("\n").trim());   // WX_STRING_REPORTER::GetMessages, trimmed
  }
  return out;
}
/** Each SPICE library path read once (built-in, a project file, its includes expanded); null for one that cannot be read. */
async function readSimLibraries(paths: string[]): Promise<Map<string, S.SpiceLibrary | null>> {
  const files = projectModelFiles(projectDocs()), libs = new Map<string, S.SpiceLibrary | null>();
  const norm = (s: string): string => s.replace(/\\/g, "/").replace(/^\$\{KIPRJMOD\}\//, "").replace(/^\.\//, "");
  for (const p of paths) {
    if (!p || libs.has(p)) continue;
    const f = files.find((x) => norm(x.path) === norm(p)) || files.find((x) => norm(p).endsWith("/" + norm(x.path))) || null;
    let text: string | null = builtinLibrary(p); try { if (text === null) text = f ? await f.load() : null; } catch (e) { text = null; }
    if (text !== null && !S.isIbisPath(p)) {
      const errs: string[] = [];
      text = await S.expandSpiceIncludes(text, p, async (cands) => { for (const c of cands) { const g = files.find((x) => norm(x.path) === norm(c)); if (g) { const t = await g.load(); if (t !== null) return t; } } return null; }, errs);
    }
    libs.set(p, text === null ? null : S.isIbisPath(p) ? S.parseIbisLibrary(text, p) : S.parseSpiceLibrary(text));
  }
  return libs;
}

/** GetBuildVersion() as the netlist headers carry it */
const BUILD_VERSION = KICAD_BASE_VERSION;
/** PROJECT::GetProjectName: the .kicad_pro's file name without its extension. */
function projectName(): string {
  const pro = projectDocs().find((d) => /\.kicad_pro$/.test(d.path));
  return pro ? (pro.path.split("/").pop() as string).replace(/\.kicad_pro$/, "") : fileStem().stem;
}
/** The NlInput of the project's hierarchy: sheets by page, the .kicad_pro's text variables, variants and root sheet
 *  name, the symbol library table's URIs and the net classes. */
export async function projectNlInput(): Promise<NK.NlInput | { error: string }> {
  const res = await projectNetlist();
  if ("error" in res) return res;
  let pro: Record<string, unknown> = {};
  try { const t = (E.proSettings as string | null) || (await loadProjectFile()); pro = t ? JSON.parse(t) : {}; } catch (e) { pro = {}; }
  const sheets = NK.nlSheets(res.netlist.instances || [], (f) => { const x = res.files.get(f); return x ? (x.doc as KDoc) : null; });
  const docs = sheets.map((s) => s.doc);
  const reg = new Map<string, string>();
  const sch = pro.schematic as { variants?: { name?: string; description?: string }[] } | undefined;
  for (const v of (sch && Array.isArray(sch.variants) ? sch.variants : [])) if (v && typeof v.name === "string") reg.set(v.name, typeof v.description === "string" ? v.description : "");
  const variants = schVariantNames(docs as never, pro).slice(1).map((name) => ({ name, description: reg.get(name) || "" }));
  // the project sym-lib-table's rows, else the global table's ${KICAD10_SYMBOL_DIR}
  const uris = new Map<string, string>();
  const table = projectDocs().find((d) => /(^|\/)sym-lib-table$/.test(d.path));
  if (table) {
    try {
      const t = KiCadCanvas.parse((await liveDocument(table.docId)).file) as SNode | null;
      for (const row of (t || []).filter((c) => Array.isArray(c) && c[0] === "lib") as SNode[]) {
        const name = String(((KiCadCanvas.kid(row, "name") as SNode | null) || [])[1] || ""), uri = String(((KiCadCanvas.kid(row, "uri") as SNode | null) || [])[1] || "");
        if (name) uris.set(name, uri);
      }
    } catch (e) { /* the global table only */ }
  }
  const ns = (pro.net_settings || {}) as { classes?: { name?: string }[]; netclass_assignments?: Record<string, string | string[]> | null; netclass_patterns?: { netclass?: string; pattern?: string }[] };
  const classes = new Set(["Default", ...(ns.classes || []).map((c) => String((c && c.name) || "")).filter(Boolean)]);
  const wild = (p: string): RegExp => new RegExp("^" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
  const pats = (ns.netclass_patterns || []).filter((p) => p && p.pattern && p.netclass).map((p) => ({ re: wild(String(p.pattern)), cls: String(p.netclass) }));
  const netClass = (name: string): string => {
    const a = (ns.netclass_assignments || {})[name]; const direct = Array.isArray(a) ? a[0] : a;
    const cls = direct || (pats.find((p) => p.re.test(name)) || { cls: "" }).cls;
    return cls && classes.has(cls) ? cls : "Default";
  };
  const rootUuid = sheets.length ? sheets.find((s) => !s.sheetNode)?.uuidPath[0] : "";
  const rootSheetName = String(((pro.sheets as unknown[][] | undefined) || []).find((e) => Array.isArray(e) && e[0] === rootUuid)?.[1] || "");
  return { sheets, netlist: res.netlist, source: res.root, date: NK.iso8601Local(new Date()), version: BUILD_VERSION,
    textVars: (pro.text_variables as Record<string, string>) || {}, variants, rootSheetName, netClass,
    footprintPads: footprintPadsOf,
    libUri: (nick) => (uris.has(nick) ? (uris.get(nick) as string) : `\${KICAD10_SYMBOL_DIR}/${nick}.kicad_sym`) };
}

/** The project's KiCad netlist (GNL_OPT_KICAD) as the schematic sends it to the board with Update PCB, or null. */
export async function kicadNetlistText(): Promise<string | null> {
  const inp = await projectNlInput(); if ("error" in inp) return null;
  return NK.kicadNetlist(inp);
}

/** The sheets of the hierarchy as the netlist exporters walk them, or null when the project cannot be read. */
async function hierarchySheets(): Promise<NK.NlSheet[] | null> {
  const res = await projectNetlist();
  if ("error" in res) return null;
  return NK.nlSheets(res.netlist.instances || [], (f) => { const x = res.files.get(f); return x ? (x.doc as KDoc) : null; });
}
/** The sheet symbols from the top-level sheet down to an instance (none for the root). */
function sheetChain(sheets: NK.NlSheet[], sh: NK.NlSheet): (SNode | null)[] {
  const chain: (SNode | null)[] = [];
  for (let k = 2; k <= sh.uuidPath.length; k++) { const a = sheets.find((x) => x.uuidPath.length === k && x.uuidPath.every((u, j) => sh.uuidPath[j] === u)); chain.push(a ? a.sheetNode : null); }
  return chain;
}
/** SCHEMATIC_SETTINGS::m_AnnotateReusedSheetSuffixes of the open project. */
function suffixModeOf(): boolean {
  try { const pro = JSON.parse((E.proSettings as string | null) || "{}") as { schematic?: { annotation?: { reused_sheet_suffixes?: boolean } } }; return !!(pro.schematic && pro.schematic.annotation && pro.schematic.annotation.reused_sheet_suffixes); } catch (e) { return false; }
}
/**
 * KIWAY MAIL_SCH_GET_REF_SUFFIXES (SCHEMATIC::FormatRefSuffixes) from the project's schematic: each sheet path's
 * composed Reference Suffix in page order and the footprints whose package takes another sheet's; null when the
 * project's schematic cannot be read (a standalone board).
 */
export async function schematicRefSuffixes(): Promise<{ payload: string | null; suffixMode: boolean }> {
  const suffixMode = suffixModeOf();
  const sheets = await hierarchySheets();
  if (!sheets || !sheets.length) return { payload: null, suffixMode };
  const RS = KiCadCanvas.refSuffix;
  // LIB_SYMBOL::GetUnitCount of a placed symbol: its library symbol's highest unit
  const units = (doc: KDoc, node: SNode): number => {
    const id = String((KiCadCanvas.kid(node, "lib_name") || KiCadCanvas.kid(node, "lib_id") || [])[1] || ""), lib = KiCadCanvas.resolveLib(doc, id); let n = 1;
    if (lib) for (const sub of KiCadCanvas.kids(lib, "symbol")) { const m = /_(\d+)_(\d+)$/.exec(String(sub[1])); if (m) n = Math.max(n, +m[1]); }
    return n;
  };
  const rs = RS.refSuffixes(sheets.map((sh) => ({ doc: sh.doc, path: "/" + sh.uuidPath.join("/"), sheets: sheetChain(sheets, sh) })), suffixMode, units);
  return { payload: RS.formatRefSuffixes(rs), suffixMode };
}
type AnnotInstance = { doc: KDoc; path: string; page: number; sheets?: (SNode | null)[]; suffixMode?: boolean };
/**
 * SCH_EDIT_FRAME::CheckAnnotate( ANNOTATE_ALL ) over the hierarchy's sheet instances: the schematic module's
 * SCH_REFERENCE_LIST::CheckAnnotation (sch.checkAnnotate).  When the project numbers reused sheets with suffixes
 * (annotation.reused_sheet_suffixes) each instance's references compose with the Reference Suffix of the sheets down to it.
 */
function annotationErrors(sheets: NK.NlSheet[]): number {
  const S = ((window as unknown as { CollabTools?: { sch?: { checkAnnotate?(insts: AnnotInstance[]): number } } }).CollabTools || {}).sch;
  if (!S || !S.checkAnnotate) return 0;
  const suffixes = suffixModeOf();
  // each instance's sheet symbols from the top down: the schematic module composes their Reference Suffix fields
  return S.checkAnnotate(sheets.map((sh, i) => {
    return { doc: sh.doc, path: "/" + sh.uuidPath.join("/"), page: i + 1, sheets: sheetChain(sheets, sh), suffixMode: suffixes };
  }));
}
/**
 * SCH_EDIT_FRAME::ReadyToNetlist: the schematic must be annotated (else ModalAnnotate opens the Annotate dialog with the
 * reason and the work goes on only when it is annotated once that dialog is closed), then "Error: duplicate sheet
 * names. Continue?" when two sheets on one sheet share a name.
 */
export async function readyToNetlist(annotateMessage: string, opts?: { annotate?: boolean; state?: { cancelled: boolean } }): Promise<boolean> {
  let sheets = await hierarchySheets();
  if (!sheets) return true;   // the export itself reports what could not be read
  if (annotationErrors(sheets) > 0) {
    // the Annotate dialog works on the schematic editor's sheets: from the board the schematic stays as it is
    if (opts && opts.annotate === false) return false;
    await openAnnotate({ message: annotateMessage });
    sheets = await hierarchySheets();
    if (!sheets || annotationErrors(sheets) > 0) return false;
  }
  if (NK.duplicateSheetNames(sheets) > 0) {
    // IsOK( this, ... ): a Yes / No question, No (and Escape) stops
    const go = await new Promise<boolean>((done) => { if (!messageBox("Confirmation", "Error: duplicate sheet names. Continue?", [{ label: "No", fn: () => done(false) }, { label: "Yes", fn: () => done(true) }], 0)) done(true); });
    if (!go) { if (opts && opts.state) opts.state.cancelled = true; return false; }
  }
  return true;
}

export function openExportNetlist(): void {
  const saved = loadSaved();
  const { stem } = fileStem();
  const opts: Record<string, Field<boolean>> = {};
  let report: { el: HTMLElement; set(lines: ReportLine[]): void } | null = null;
  let nb: ReturnType<typeof notebook> | null = null;
  const pageHead = (name: string): HTMLElement => h("div", { style: "margin-bottom:10px" }, HEAD[name]);
  const pages = PAGES.map((name) => ({ label: name, build(el: HTMLElement) {
    el.append(pageHead(name));
    if (name === "SPICE") {
      opts.curSheetAsRoot = checkField(!!saved.curSheetAsRoot, "Use current sheet as root", { key: "cur-sheet-as-root", tip: "Export netlist only for the current sheet" });
      opts.saveAllVoltages = checkField(!!saved.saveAllVoltages, "Save all voltages", { key: "save-all-voltages", tip: "Write a directive to save all voltages (.save all)" });
      opts.saveAllCurrents = checkField(!!saved.saveAllCurrents, "Save all currents", { key: "save-all-currents", tip: "Write a directive to save all currents (.probe alli)" });
      opts.saveAllDissipations = checkField(!!saved.saveAllDissipations, "Save all power dissipations", { key: "save-all-dissipations", tip: "Write directives to save power dissipation of all items (.probe p(<item>))" });
      opts.saveAllEvents = checkField(!!saved.saveAllEvents, "Save all digital event data", { key: "save-all-events", tip: "If not set, write a directive to prevent the saving of digital event data (esave none)" });
      for (const k of ["curSheetAsRoot", "saveAllVoltages", "saveAllCurrents", "saveAllDissipations", "saveAllEvents"]) el.append(h("div", { style: "margin-bottom:5px" }, opts[k].el));
      const run = checkField(false, "Run external simulator command:", { ro: true, key: "run-simulator", tip: "Enter the command line to run SPICE\nUsually '<path to SPICE binary> \"%I\"'\n%I will be replaced by the netlist filepath" });
      el.append(h("div", { style: "margin-top:10px" }, run.el), textField("", { ro: true, key: "simulator-command" }).el, note("A browser cannot run a simulator on this computer."));
    } else if (name === "SPICE Model") {
      opts.modelCurSheetAsRoot = checkField(!!saved.modelCurSheetAsRoot, "Use current sheet as root", { key: "model-cur-sheet-as-root", tip: "Export netlist only for the current sheet" });
      el.append(opts.modelCurSheetAsRoot.el);
    }
  } }));
  const dlg = openDialog({ title: "Export Netlist", width: 560, okLabel: "Export Netlist", cancelLabel: "Close",
    build(body) {
      nb = notebook(pages, { start: Math.min(Math.max(saved.page || 0, 0), PAGES.length - 1) });
      report = reportPanel("120px");
      body.append(nb.el, box("Messages", report.el));
    },
    ok() {
      const page = nb ? nb.current() : 0, name = PAGES[page];
      const v = (k: string, d: boolean): boolean => (opts[k] ? opts[k].get() : d);
      store({ page, curSheetAsRoot: v("curSheetAsRoot", !!saved.curSheetAsRoot), saveAllVoltages: v("saveAllVoltages", !!saved.saveAllVoltages), saveAllCurrents: v("saveAllCurrents", !!saved.saveAllCurrents),
        saveAllDissipations: v("saveAllDissipations", !!saved.saveAllDissipations), saveAllEvents: v("saveAllEvents", !!saved.saveAllEvents), modelCurSheetAsRoot: v("modelCurSheetAsRoot", !!saved.modelCurSheetAsRoot) });
      const lines: ReportLine[] = [];
      const say = (text: string, severity: string): void => { lines.push({ severity, text }); if (report) report.set(lines.slice()); };
      const fname = `${stem}.${EXT[name]}`;
      void (async () => {
        if (!(await readyToNetlist("Exporting netlist requires a fully annotated schematic."))) return;
        let text: string | null = null;
        // KiCad Engine on: the desktop's own netlist exporters (JOB_EXPORT_SCH_NETLIST), on every sheet as it is now
        // SPICE: the project's model libraries go with the files; "current sheet as root" stays with the editor's exporter
        const engineFormat = ({ KiCad: "kicad", OrcadPCB2: "orcadpcb2", Allegro: "allegro", CadStar: "cadstar", PADS: "pads", SPICE: "spice", "SPICE Model": "spicemodel" } as Record<string, string>)[name];
        const subSheet = (name === "SPICE" && v("curSheetAsRoot", !!saved.curSheetAsRoot)) || (name === "SPICE Model" && v("modelCurSheetAsRoot", !!saved.modelCurSheetAsRoot));
        if (engineFormat && !subSheet && schEngineUsable()) {
          const settings: Record<string, unknown> = { format: engineFormat };
          if (name === "SPICE") Object.assign(settings, { "spice.save_all_voltages": v("saveAllVoltages", !!saved.saveAllVoltages), "spice.save_all_currents": v("saveAllCurrents", !!saved.saveAllCurrents),
            "spice.save_all_dissipations": v("saveAllDissipations", !!saved.saveAllDissipations), "spice.save_all_events": v("saveAllEvents", !!saved.saveAllEvents) });
          const r = await schEngineJob("netlist", settings, fname);
          if (r && r.answer.ok && r.files.length) {
            for (const m of r.answer.messages || []) if (m.severity === "error" || m.severity === "warning") say(m.text, m.severity);
            if (r.files.length === 1) download(new Blob([r.files[0].data as BlobPart], { type: "text/plain" }), fname);
            else download(new Blob([(await zip(r.files.map((f) => ({ name: f.name, data: f.data })))) as BlobPart], { type: "application/zip" }), `${stem}-${engineFormat}.zip`);
            say(`Netlist exported to '${fname}'.`, "info");
            if (dlg) dlg.close();
            return;
          }
          if (r) for (const m of r.answer.messages || []) if (m.severity === "error") console.warn("engine netlist:", m.text);
        }
        try {
          if (name === "KiCad" || name === "Allegro") {
            const inp = await projectNlInput();
            if ("error" in inp) { say(inp.error, "error"); return; }
            if (name === "KiCad") text = NK.kicadNetlist(inp);
            else {
              const a = NK.allegroNetlist(inp, (m, sev) => say(m, sev));
              const entries = [{ name: fname, data: a.netlist }, ...[...a.devices].map(([f, d]) => ({ name: "devices/" + f, data: d }))];
              const bytes = await zip(entries);
              download(new Blob([bytes as BlobPart], { type: "application/zip" }), `${stem}-allegro.zip`);
              say(`Netlist exported to '${fname}' with ${a.devices.size} device file${a.devices.size === 1 ? "" : "s"} in 'devices' (${stem}-allegro.zip).`, "info");
              if (dlg) dlg.close();   // TransferDataFromWindow returned true: the dialog ends
              return;
            }
          }
          else if (name === "SPICE" || name === "SPICE Model") {
            let o = 0;
            if (name === "SPICE") {
              o |= SP.OPTION_SIM_COMMAND;
              if (v("saveAllVoltages", false)) o |= SP.OPTION_SAVE_ALL_VOLTAGES;
              if (v("saveAllCurrents", false)) o |= SP.OPTION_SAVE_ALL_CURRENTS;
              if (v("saveAllDissipations", false)) o |= SP.OPTION_SAVE_ALL_DISSIPATIONS;
              if (v("saveAllEvents", false)) o |= SP.OPTION_SAVE_ALL_EVENTS;
              if (v("curSheetAsRoot", false)) o |= SP.OPTION_CUR_SHEET_AS_ROOT;
            } else if (v("modelCurSheetAsRoot", false)) o |= SP.OPTION_CUR_SHEET_AS_ROOT;
            text = await projectSpiceNetlist(o, (m, sev) => say(m, sev), name === "SPICE Model");
          } else {
            const res = await projectNetlist();
            if ("error" in res) { say(res.error, "error"); return; }
            const now = new Date(), ver = BUILD_VERSION;
            text = name === "OrcadPCB2" ? NF.orcadPcb2(res.netlist, now) : name === "CadStar" ? NF.cadstar(res.netlist, now, ver) : NF.pads(res.netlist);
          }
        } catch (e) { console.warn(e); text = null; }
        if (text === null) { say(`Failed to create file '${fname}'.`, "error"); return; }
        download(text, fname);
        say(`Netlist exported to '${fname}'.`, "info");
        if (dlg) dlg.close();   // TransferDataFromWindow returned true: the dialog ends
      })();
      return false;
    } });
}
