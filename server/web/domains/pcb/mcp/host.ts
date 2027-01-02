// mcp/host — the headless editor behind the MCP endpoint (src/mcp.rs).
//
// The design assistant's tools (web/domains/pcb/ai) read and change a design through the editor that has it
// open: the parsed document, the schematic and board tool modules, the autorouter, and the commit
// path that turns a change into an op.  None of that exists on the server, which never parses a
// KiCad file.  So the server starts this program (Node, one per person who is using the endpoint)
// and hands it each tool call.  It opens the document the call names exactly as a browser tab
// would, over the collaboration socket, and stands in for the editor: the same modules run against
// the same live document, and an edit leaves as the same op, so it shows up at once for everyone
// in the document.
//
// Wire format, one JSON object per line.  In: { id, base, token, agent, canWrite, user, tool,
// project, args }.  Out: { id, ok: true, result, record?, svg? } or { id, ok: false, error }.
// Calls are run one at a time: the modules keep the open editor in a global.

/* eslint-disable @typescript-eslint/no-explicit-any */
import { shortChecks, shortSim } from "./short";
import { foldOps } from "./compact";
import { repairDemoGround } from "./repair-demo-ground";
import { sheetPath } from "../sheet-path";
import { fullPath, pcbOfDoc, pcbsOf, relativePath, scopedDocs, sheetWritePath, type Pcb } from "../../../platform/doctabs/pcbs";
import "./env";
import "../canvas/index";
import "../canvas/newstroke-ext";   // the whole Newstroke table (a browser page fetches the rest as static/dist/newstroke-ext.js)
import "../../../../static/sch-tools.js";
import "../../../../static/pcb-tools.js";
import "../router/index";
import "../fab/index";
import * as design from "../ai/design";
import { ToolError } from "../ai/design";
import { candidateLine, findLayouts } from "../ai/layout-reuse";
import { textFaces } from "../fonts-used";
import { nodeEngineAnalysis, nodeEngineAvailable, nodeEngineDrc, nodeEngineNetlistUpdate, nodeEngineRatsnest, nodeEngineRoute, nodeSchEngineAvailable, nodeSchEngineJob, nodeEngineDatasheet, nodeSchEngineSim } from "../engine/node";
import { runKicadExport } from "../engine/exports";
import { zip as zipFiles } from "../fab/zip";
import { changedSheets, sheetPictures, sheetReport } from "./schematic-verification";
import { pickBlockLayout } from "../library/block-layout";
import { reviewDesign } from "../ai/review";
import * as library from "../ai/library";
import { simulinkScript } from "../sim/simulink";
import { buildProposal, getPath, setPath, staleReason, writeRules } from "../ai/proposals";
import { planFixes } from "./fixes";
import { installEnclosurePlanner } from "./enclosure-studio";
import { eng, fftOf, findVector, measurements, plotOf, runKibisDeckNode, runSpice, stepValues, summarize, type SimRun, type Vector } from "./simulate";
import { monteCarloRuns, optimizeRuns, smokeOf } from "./simulate-advanced";
import { mergeEstimates, vectorsAt, type EstimatedPart } from "./sim-estimate";
import { simulateEm, EmError } from "../sim/em-run";
import { checkSignalIntegrity, simulatePower, SiError, IrError, ThermalError, TopologyError } from "../sim/integrity-run";
import * as NK from "../sim/netlist-kicad";
import * as SP from "../sim/spice-netlist";
import * as SM from "../dialogs/sim-model-logic";
import { NGSPICE } from "../dialogs/sim-model-ngspice";
import { builtinLibrary } from "../sim/builtin-libs";
import { wasmUnsupported } from "../sim/ngspice-wasm";
import { diffDocs } from "../../../platform/review/diff";
import { getBom } from "./bom";
import { BOARD_TYPES, CHECKED, FAB_STACKUPS, OPTION_KEYS, VENDORS, buildOptions, buildThickness, fabSourceOf, layerCount, resolveFabOptions, type BoardKind } from "../editor/pcbdialogs/fab-stackups";
import { collect as bomCollect } from "../parts/bom";
import { BUILTIN_TEMPLATES, cleanTemplate, plmLines, renderTemplate, templateJson, templatesOf } from "../parts/bom-templates";
import { drawingPdfs, drawingsTool, sweepDrawings, type DrawingDeps } from "./drawings";
import { harnessBomLines, harnessesTool, sweepSystems, systemsTool, type SystemDeps } from "./systems";
import { systemBoard } from "../system/boards";
import { buildPackage, packageZip } from "../fab/index";
import { preloadHinter } from "../fab/freetype";
import { renderPicture, svgTextToPaths, textPaths, turnSvg, type Emphasis } from "./picture";
import { PCB_BG as PCB_PICTURE_BG } from "../canvas/colors";
import { findPerson, highlight, people, resolveTargets, settle, traceNet } from "./teammate";
import { unpackPoint3 } from "../../mechanical/api";
import { topLevelSheetsOf } from "../editor/bootpick";
import { sheetFiles } from "../ai/hierarchy";
import { boardHeights, modelsLate } from "./model-boxes";
import { projectModelUrl } from "../viewer3d/project-model";
import { DocSession, editProjectFile, readRulesDocument, readTextDocument, writeRulesDocument, writeTextDocument, type Conn, type DocEntry, type UndoRecord } from "./session";
import { McpToolError } from "../../../platform/mcp/host";
import { DOMAIN_TOOLS } from "../../mcp-tools";
import type { Link, LinkEnv } from "./onshape-sync";
import type { IdxInbox } from "../tools/pcb-tools/mcad-idx";
import * as VM from "../canvas/variant-model";
import * as Drift from "../dialogs/library-drift-logic";
import { lookupLibraryItems } from "../library/lib-lookup";
import { parityOf } from "../dialogs/schematic-setup-logic";
import { addLibrary, blockLibs, blockRevisionContent } from "../ai/blocks";
import { formatLibTable, parseLibTable } from "../symedit/model";
import * as PP from "../canvas/pin-planning";
import { packLibrary, unpackLibrary } from "../tools/pcb-tools/packed-library";
import { parseRequirementsCsv, symbolBlock } from "../editor/pcbdialogs/lifecycle-csv";
import { DbError, blockFolder, parseDbLibId, validateProperties, type DbStore } from "../library/design-blocks";
import { IPC_WIZARDS, ipcWizardCall } from "../plugins/ipc7351";
import { readMatrix, withMatrix, type MatrixCell } from "../editor/pcbdialogs/clearance-matrix-model";
import { FAB_PROCESSES, appliedFab, capRows, fabById, fabRules, projectEdits, suggestProcess, withFabBlock, type FabProcess } from "../editor/pcbdialogs/fab-capabilities-model";

declare const process: any;
declare function require(name: string): any;

const W = globalThis as any;
library.useDatasheetEngine((r) => nodeEngineDatasheet(r));
const K = (): any => W.KiCadCanvas;

interface Project { projectId: string; name: string; role: string; docs: DocEntry[] }
interface Request { /** the run this call is (the server's get_run / cancel_run name it) */ run?: string; id: number; base: string; /** the public origin the client reached the server on: what a link for a person starts with */ site?: string; token: string; agent: string; canWrite: boolean; user: { id: number; login: string; name: string }; tool: string; project: Project | null; args: any; /** the PCB of this project the person's calls worked on last (src/mcp_host.rs) */ lastPcb?: string; /** another of the person's processes has worked since this one's last call */ othersWorked?: boolean }
interface Request { pendingSheets?: string[]; beforeBoardWrite?: (docId: string) => void }
interface Reply { result: unknown; record?: unknown; records?: unknown[]; swap?: unknown; svg?: string; svgs?: string[]; verificationDocId?: string; verificationSeq?: number }

const SESSION_IDLE_MS = 5 * 60 * 1000, PROCESS_IDLE_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------- a call as a job
// A long call (an autoroute, a placement, a script of them) tells the server what it is doing while it computes, and
// hears a stop or a cancel.  This process is busy for the whole computation, so both go round it: what the job tells
// is written straight to stdout as a line of its own, { run, event }, and the server's answer is a small file beside
// the temporary files, "stop" (keep the best so far) or "cancel" (change nothing), looked for a few times a second.
let currentRun = "";
const runControlFile = (run: string): string => require("node:path").join(require("node:os").tmpdir(), `junction-run-${run.replace(/[^A-Za-z0-9]/g, "")}.ctl`);
function runHooks(): { event(e: Record<string, unknown>): void; control(): number } | undefined {
  const run = currentRun; if (!run) return undefined;
  const fs = require("node:fs"), file = runControlFile(run); let last = 0, answer = 0;
  return {
    event(e) { if (e.type === "iteration") return; try { fs.writeSync(1, JSON.stringify({ run, event: e }) + "\n"); } catch { /* a full pipe drops the line, never the run */ } },
    control() {
      if (answer) return answer; const now = Date.now(); if (now - last < 200) return 0; last = now;
      try { answer = String(fs.readFileSync(file, "utf8")).trim() === "cancel" ? 2 : 1; } catch { answer = 0; }
      return answer;
    },
  };
}
/** What the server asked of the running call: 0 nothing, 1 stop and keep, 2 cancel. */
function runControl(): number { const h = runHooks(); return h ? h.control() : 0; }

// ---------------------------------------------------------------- the server, as the person

let conn: Conn = { base: "", token: "", agent: "" };
const realFetch = W.fetch.bind(W);
/** The shared modules fetch site-relative URLs with the browser's cookie; here they go to the server with the person's token. */
W.fetch = (input: any, init?: any) => {
  if (typeof input === "string" && input.startsWith("/")) {
    const headers = new W.Headers((init && init.headers) || {}); headers.set("authorization", `Bearer ${conn.token}`);
    return scopedFetch(conn.base + input, input, Object.assign({}, init, { headers, credentials: undefined }));
  }
  return realFetch(input, init);
};

/**
 * The folder of the PCB the running tool call works on ("" at the project's root, or none), and the project
 * (scopeToPcb).  The shared modules name the files they make as the PCB's own editor sees them; as in the browser
 * (editor/pcbscope.ts), the two requests that carry such a path get the folder put in front on the way out and
 * taken off the answer.
 */
let scope: { projectId: string; dir: string; pcbs: Pcb[] } | null = null;
async function scopedFetch(url: string, path: string, init: any): Promise<any> {
  const sc = scope, method = String((init && init.method) || "GET").toUpperCase();
  const at = path.split("?")[0].replace(/\/$/, "");
  const names = !!sc && typeof init.body === "string" && ((method === "POST" && at === `/api/projects/${sc.projectId}/docs`) || (method === "PATCH" && /^\/api\/docs\/[0-9a-f-]{36}$/i.test(at)));
  if (!names) return realFetch(url, init);
  let body: any; try { body = JSON.parse(init.body); } catch { return realFetch(url, init); }
  if (!body || typeof body.path !== "string") return realFetch(url, init);
  const sheet = /\.kicad_sch$/i.test(body.path);
  if (!sheet && !sc!.dir) return realFetch(url, init);
  const full = sheet ? sheetWritePath(sc!.dir, body.path, sc!.pcbs) : fullPath(sc!.dir, body.path);
  if (full === null) return new W.Response("that path is outside the project", { status: 400 });
  const r = await realFetch(url, Object.assign({}, init, { body: JSON.stringify(Object.assign({}, body, { path: full })) }));
  if (!r.ok) return r;
  let answer: any; try { answer = await r.clone().json(); } catch { return r; }
  if (!answer || typeof answer.path !== "string") return r;
  if (sheet && answer.path !== full) return new W.Response("The server returned a different sheet path", { status: 409 });
  return new W.Response(JSON.stringify(Object.assign({}, answer, { path: relativePath(sc!.dir, answer.path) })), { status: r.status, headers: { "content-type": "application/json" } });
}

async function api(path: string, init?: any): Promise<any> {
  let r: any;
  try { r = await W.fetch(path, init); } catch { throw new ToolError("The server could not be reached."); }
  const text = await r.text(); let body: any = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!r.ok) throw Object.assign(new ToolError((body && body.message) || `The server refused the request (${r.status}).`), { code: body && body.error });
  return body;
}
const post = (path: string, body: unknown, method = "POST") => api(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// ---------------------------------------------------------------- fonts

let fontProject = "";
/** The font files of a document's text, from the project, for the zone filler (web/domains/pcb/fab/outline-font.ts). */
K().loadFontsFor = async (doc: unknown): Promise<void> => {
  const pid = fontProject; if (!pid) return;
  // FreeType for their hinting (web/domains/pcb/fab/freetype.ts), from the server's static files
  const hinter = preloadHinter((u) => W.fetch(u));
  await Promise.all(textFaces(doc).filter(([face, bold, italic]) => !K().fontData(face, bold, italic)).map(async ([face, bold, italic]) => {
    try {
      const r = await W.fetch(`/api/projects/${pid}/fonts/file?family=${encodeURIComponent(face)}&bold=${bold ? 1 : 0}&italic=${italic ? 1 : 0}`);
      if (!r.ok || fontProject !== pid) return;
      K().setFontData(face, bold, italic, { data: await r.arrayBuffer(), bold: r.headers.get("x-font-bold") === "1", italic: r.headers.get("x-font-italic") === "1" });
    } catch { /* the text is then treated as stroke-font text */ }
  }));
  await hinter;
};
/** Another project's uploaded fonts must not answer for this one's under the same names. */
function useFontProject(id: string): void { if (id !== fontProject) { fontProject = id; K().fontChanged(); } }

// ---------------------------------------------------------------- documents

const sessions = new Map<string, DocSession>();
function session(entry: DocEntry): DocSession {
  let s = sessions.get(entry.docId);
  if (!s) { s = new DocSession(entry, conn); sessions.set(entry.docId, s); }
  s.touch(conn);
  if (activityNow && activityProject && activityProject.has(entry.docId)) s.setActivity(activityNow);
  return s;
}

// ---------------------------------------------------------------- what the assistant is doing

/** The assistant's tools as an activity beside its name on everyone's canvas (a person's tool shows the same way). */
const ACTIVITY: Record<string, string> = {
  apply_changes: "Editing", undo_changes: "Undoing a change", redo_changes: "Redoing a change", run_python: "Running a script",
  run_checks: "Running checks", check_layout: "Checking the layout", hand_route: "Planning the routing", layout_reuse: "Reusing a layout", layout_candidates: "Comparing layouts", design_assertions: "Checking assertions", review_design: "Reviewing the design", propose_fixes: "Preparing fixes",
  render_view: "Looking at the design", get_design_overview: "Reading the design", list_components: "Reading the design", get_component: "Reading the design",
  list_nets: "Reading the design", get_geometry: "Reading the design", get_items: "Reading the design", get_board_info: "Reading the design", trace_net: "Tracing a net",
  get_selection: "Looking at your selection", highlight: "Pointing something out", simulate: "Simulating", simulate_em: "Simulating", simulate_power: "Simulating",
  check_signal_integrity: "Checking signal integrity", export_fab: "Exporting fab files", kicad_export: "Exporting with KiCad", get_bom: "Reading the BOM", find_parts: "Finding parts",
  find_datasheets: "Reading datasheets", read_datasheet: "Reading a datasheet", view_datasheet: "Reading a datasheet", add_comment: "Commenting",
  create_checkpoint: "Saving a checkpoint", compare_versions: "Comparing versions", set_constraints: "Setting constraints", get_constraints: "Reading constraints",
};
/** How long the activity stays up after the call ends (the next call usually follows within this). */
const ACTIVITY_LINGER_MS = 6000;
let activityNow: string | null = null, activityProject: Set<string> | null = null, activityTimer: any = 0;
function announce(req: Request): void {
  const label = ACTIVITY[req.tool] || null; const p = req.project;
  if (!label || !p) return;
  clearTimeout(activityTimer);
  activityNow = label; activityProject = new Set(p.docs.map((d) => d.docId));
  for (const [docId, s] of sessions) s.setActivity(activityProject.has(docId) ? label : null);
}
function settleActivity(): void {
  clearTimeout(activityTimer);
  activityTimer = setTimeout(() => { activityNow = null; activityProject = null; for (const s of sessions.values()) s.setActivity(null); }, ACTIVITY_LINGER_MS);
  if (activityTimer && typeof activityTimer.unref === "function") activityTimer.unref();
}

const baseName = (p: string) => p.split("/").pop() || p;
const drawable = (d: DocEntry) => d.docType === "kicad_sch" || d.docType === "kicad_pcb";
const depth = (p: string) => p.split("/").length;

/** The sheet KiCad opens first: the one named after the project file, else the shallowest. */
function rootSchematic(p: Project): DocEntry | null {
  const sch = p.docs.filter((d) => d.docType === "kicad_sch"); if (!sch.length) return null;
  const pro = p.docs.find((d) => d.docType === "kicad_pro");
  const want = pro ? pro.path.replace(/\.kicad_pro$/, ".kicad_sch") : "";
  return sch.find((d) => d.path === want) || sch.slice().sort((a, b) => depth(a.path) - depth(b.path) || a.path.length - b.path.length)[0];
}

function findDocument(p: Project, name: unknown): DocEntry {
  const docs = p.docs.filter(drawable);
  const listed = () => docs.map((d) => d.path).join(", ") || "(none)";
  if (typeof name !== "string" || !name.trim()) throw new ToolError(`Say which document: ${listed()}.`);
  const q = name.trim().toLowerCase(); const stem = (s: string) => s.replace(/\.kicad_(sch|pcb)$/, "");
  const hit = docs.find((d) => d.path.toLowerCase() === q) || docs.find((d) => d.docId === q)
    || docs.find((d) => baseName(d.path).toLowerCase() === q)
    || (/^(board|pcb|the board)$/.test(q) ? docs.find((d) => d.docType === "kicad_pcb") : undefined)
    || (/^(schematic|sch|root|the schematic)$/.test(q) ? rootSchematic(p) || undefined : undefined)
    || (() => { const m = docs.filter((d) => stem(baseName(d.path).toLowerCase()) === stem(q)); return m.length === 1 ? m[0] : undefined; })();
  if (!hit) throw new ToolError(`There is no document "${name}" in ${p.name}. The documents are: ${listed()}.`);
  return hit;
}

const proCache = new Map<string, { at: number; text: string }>();
/** The project file as it stands (design rules, net classes, text variables); null when the project has none. */
async function projectFile(p: Project, fresh = false): Promise<string | null> {
  const pro = p.docs.find((d) => d.docType === "kicad_pro"); if (!pro) return null;
  const hit = proCache.get(pro.docId); if (hit && !fresh && Date.now() - hit.at < 4000) return hit.text;
  try { const text = await readTextDocument(conn, pro.docId); proCache.set(pro.docId, { at: Date.now(), text }); return text; }
  catch (e) { console.warn("mcp host: project file not read", e); return hit ? hit.text : null; }
}

const druCache = new Map<string, { at: number; text: string }>();
/** The project's custom rules file (.kicad_dru) as it stands: the newest snapshot with the rules edits journalled
 *  after it (each carries the whole new text).  null when the project has none. */
async function rulesFile(p: Project, fresh = false): Promise<string | null> {
  const dru = rulesDoc(p); if (!dru) return null;
  const hit = druCache.get(dru.docId); if (hit && !fresh && Date.now() - hit.at < 4000) return hit.text;
  try { const text = await readRulesDocument(conn, dru.docId); druCache.set(dru.docId, { at: Date.now(), text }); return text; }
  catch (e) { console.warn("mcp host: rules file not read", e); return hit ? hit.text : null; }
}
/** The rules document of the project: the one beside the board when there are several. */
function rulesDoc(p: Project): DocEntry | undefined {
  const all = p.docs.filter((d) => d.docType === "design_rules" || /\.kicad_dru$/i.test(d.path)); if (all.length < 2) return all[0];
  const board = p.docs.find((d) => d.docType === "kicad_pcb"); const stem = board ? board.path.replace(/\.kicad_pcb$/i, ".kicad_dru") : "";
  return all.find((d) => d.path === stem) || all[0];
}

/** What the drawing sheet and the text variables need to know about where a document sits in its project. */
function sheetContext(doc: any, entry: DocEntry, p: Project, pro: string | null): void {
  doc.fileName = baseName(entry.path); doc.filePath = entry.path; doc.projectName = p.name;
  try { const v = pro ? JSON.parse(pro).text_variables : null; doc.projectVars = v && typeof v === "object" && Object.keys(v).length ? v : null; } catch { doc.projectVars = null; }
  if (doc.type !== "sch") { doc.sheetName = ""; doc.sheetPath = ""; doc.sheetCount = 1; return; }
  doc.sheetCount = p.docs.filter((d) => d.docType === "kicad_sch").length || 1;
  // several top-level sheets (SCHEMATIC::GetTopLevelSheets): each is named by the project file, and in its path
  let tops: { doc: DocEntry; name: string }[] = [];
  try { tops = topLevelSheetsOf(pro ? JSON.parse(pro) : null, p.docs, p.docs); } catch { tops = []; }
  const top = tops.length > 1 ? tops.find((t) => t.doc.docId === entry.docId) : undefined;
  const root = rootSchematic(p);
  if (top) { doc.sheetName = top.name; doc.sheetPath = "/" + top.name + "/"; }
  else if (root && root.docId === entry.docId) { doc.sheetName = "Root"; doc.sheetPath = "/"; }
  else { doc.sheetName = baseName(entry.path).replace(/\.kicad_sch$/, ""); doc.sheetPath = "/" + doc.sheetName + "/"; }
}

/** The object the shared modules know as the editor (window.CollabEditor), for one document of one project. */
/**
 * The board as a whole file for KiCad's engine: sourceText with the net table an older file's items refer to by
 * number (the document keeps the table apart from the items).
 */
function engineBoardText(sess: DocSession, doc: any): string {
  const k = K(); const base = k.parse(sess.file); const out: any[] = [base[0], ...liveHeader(k, base, doc)];
  const declared = new Map<number, any>(); for (const n of base.slice(1)) if (Array.isArray(n) && n[0] === "net") declared.set(Number(n[1]), n);
  // the file's own declaration where the name still stands (it keeps its quoting), a new one for a net made since
  if (declared.size && doc.nets) for (const [code, name] of doc.nets as Map<number, string>) { if (code < 0) continue; const was = declared.get(code); out.push(was && String(was[2]) === name ? was : ["net", code, name]); }
  for (const it of doc.items.values()) out.push(it.node);
  for (const n of base.slice(1)) if (Array.isArray(n) && (n[0] === "embedded_fonts" || n[0] === "embedded_files")) out.push(n);
  return k.serialize(out) + "\n";
}
/** KiCad's own DRC of the live board on the wasm engine in this process (engine/node.ts); null when this server has none. */
async function engineDrcOf(sess: DocSession, pro: string | null, dru: string | null, o: { refill?: boolean; allTrackErrors?: boolean }): Promise<any> {
  const doc = sess.kdoc; if (!doc || doc.type !== "pcb" || !nodeEngineAvailable()) return null;
  try { await K().loadFontsFor(doc); } catch { /* text without its font is checked in the stroke font */ }
  const fonts: [string, ArrayBuffer][] = [];
  try { for (const [face, , , held] of K().allFontData() as [string, boolean, boolean, { data: ArrayBuffer; bold: boolean; italic: boolean }][]) if (held && held.data) fonts.push([`${face}__${held.bold ? "b" : ""}${held.italic ? "i" : ""}.ttf`, held.data]); } catch { /* none */ }
  return nodeEngineDrc({ pcb: engineBoardText(sess, doc), pro, dru, fonts, refill: o.refill !== false, allTrackErrors: !!o.allTrackErrors });
}

function editorFor(req: Request, p: Project, sess: DocSession | null, pro: string | null, dru: string | null = null): any {
  const tabs = p.docs.filter(drawable);
  const viewOnly = !req.canWrite || p.role !== "editor" || (!!sess && sess.role !== "editor");
  const state = { project: { projectId: p.projectId, name: p.name, docs: p.docs }, docs: tabs, doc: sess ? sess.entry : null, docId: sess ? sess.entry.docId : null, role: p.role, me: req.user };
  const nothing = () => undefined;
  return { kdoc: sess ? sess.kdoc : null, IU: sess ? sess.IU : 1e6, proSettings: pro, druText: dru, viewOnly, selection: new Set<string>(), selected: null, zoom: 1,
    engineDrc: sess && sess.entry.docType === "kicad_pcb" ? (o: { refill?: boolean; allTrackErrors?: boolean }) => engineDrcOf(sess, pro, dru, o || {}) : undefined,
    // KiCad's interactive router and ratsnest on the wasm engine in this process, on the live board as it stands
    engineRoutePlan: sess && sess.entry.docType === "kicad_pcb" && nodeEngineAvailable() ? (commands: Record<string, unknown>[]) => nodeEngineRoute({ pcb: engineBoardText(sess, sess.kdoc), pro, dru }, commands) : undefined,
    // the shared core's planners (pcbnew/analysis: sketch_route, sketch_place) on the live board as it stands
    engineAnalysis: sess && sess.entry.docType === "kicad_pcb" && nodeEngineAvailable() ? (request: Record<string, unknown>) => nodeEngineAnalysis({ pcb: engineBoardText(sess, sess.kdoc), pro, dru }, request) : undefined,
    // the same as a job: the autorouter and the placer tell their progress and log and can be stopped or cancelled (get_run, cancel_run)
    engineAnalysisJob: sess && sess.entry.docType === "kicad_pcb" && nodeEngineAvailable() ? (request: Record<string, unknown>) => nodeEngineAnalysis({ pcb: engineBoardText(sess, sess.kdoc), pro, dru }, request, runHooks()) : undefined,
    runControl,
    engineRatsnest: sess && sess.entry.docType === "kicad_pcb" && nodeEngineAvailable() ? () => nodeEngineRatsnest({ pcb: engineBoardText(sess, sess.kdoc), pro, dru }) : undefined,
    // Update PCB from Schematic on the engine: KiCad's netlist of the project's schematic, and KiCad's updater on the live board
    engineSchNetlist: sess && sess.entry.docType === "kicad_pcb" && nodeEngineAvailable() && nodeSchEngineAvailable() ? async (): Promise<string | null> => {
      const proj = await engineProjectFiles(p); if (!proj.root) return null;
      const r = await nodeSchEngineJob({ root: proj.root, files: proj.files }, "netlist", { format: "kicad" }, "update.net");
      return r && r.answer.ok && r.files.length === 1 ? new TextDecoder().decode(r.files[0].data) : null;
    } : undefined,
    engineNetlistPlan: sess && sess.entry.docType === "kicad_pcb" && nodeEngineAvailable() ? (netlist: string, options: Record<string, unknown>, libs: Record<string, string>) => nodeEngineNetlistUpdate({ pcb: engineBoardText(sess, sess.kdoc), pro, dru }, netlist, options, libs) : undefined,
    api: { state, toolCtx: () => ({ setHighlight: nothing, setSelection: nothing }), applyView: nothing, requestRender: nothing } };
}

/** Run `fn` with a document open as the editor's, the way the assistant's tools expect to find it. */
async function withDocument<T>(req: Request, name: unknown, fn: (sess: DocSession, doc: any, ed: any) => T | Promise<T>): Promise<T> {
  const p = needProject(req); const entry = findDocument(p, name); const sess = session(entry);
  const pro = await projectFile(p); const doc = await sess.current();
  sheetContext(doc, entry, p, pro);
  // the 3D models kept in this project, for whatever reads the parts' models
  W.KiCadProjectModel = (stem: string, ext?: string) => projectModelUrl(p.docs, stem, ext);
  // a board text set in a font is written with its outlines, as pcbnew stores them: the font files have to be here
  if (doc && doc.type === "pcb" && req.canWrite) { try { await K().loadFontsFor(doc); } catch { /* written without outlines */ } }
  const dru = entry.docType === "kicad_pcb" ? await rulesFile(p) : null;
  const ed = editorFor(req, p, sess, pro, dru); W.CollabEditor = ed;
  try { return await fn(sess, doc, ed); } finally { W.CollabEditor = null; }
}

/** The shared modules word their errors for the in-app assistant (a proposal card, "the open document"); here there is neither. */
function plain(message: string): string {
  return message.replace(/^No proposal was shown, because/, "Nothing was applied, because").replace(/\bfor one proposal; split it into steps a person can review/, "for one call; split it into several")
    .replace(/\bsplit the proposal\b/g, "split the call").replace(/\bon the open document\b/g, "in this document").replace(/\bthe proposal\b/g, "the change").replace(/\bproposal\b/g, "change");
}
function needProject(req: Request): Project { if (!req.project) throw new ToolError("This tool needs a project."); return req.project; }
const without = (args: any, ...keys: string[]) => { const o = Object.assign({}, args); for (const k of ["project", "document", ...keys]) delete o[k]; return o; };
const r3 = (v: number) => Math.round(v * 1000) / 1000;

// ---------------------------------------------------------------- changes

function needWrite(req: Request, p: Project): void {
  if (!req.canWrite) throw new ToolError("This connection was allowed to read only. Reconnect it and tick \"Let it make changes\" to edit.");
  if (p.role !== "editor") throw new ToolError(`You have view-only access to ${p.name}.`);
}

const RULE_PATHS = ["min_track_width", "min_clearance", "min_copper_edge_clearance", "min_hole_clearance", "min_text_height", "min_groove_width"];
/** The parts of the project file a set_rules edit writes, as they were, so the edit can be taken back. */
function rulesBefore(text: string, paths: string[][] = []): { classes: unknown; rules: Record<string, unknown>; rigidFlex: unknown; paths: { path: string[]; value: unknown }[] } {
  const pro = JSON.parse(text); const rules: Record<string, unknown> = {};
  const now = (((pro.board || {}).design_settings || {}).rules || {}) as Record<string, unknown>;
  const defaults = (K().projectFile && K().projectFile.RULE_DEFAULTS) || {};
  for (const k of RULE_PATHS) rules[k] = now[k] !== undefined ? now[k] : defaults[k];
  const rf = pro.junction && pro.junction.rigid_flex !== undefined ? JSON.parse(JSON.stringify(pro.junction.rigid_flex)) : null;
  return { classes: JSON.parse(JSON.stringify(((pro.net_settings || {}).classes) || [])), rules, rigidFlex: rf, paths: paths.map((path) => ({ path, value: getPath(pro, path) })) };
}
/** The project file paths a change's pro_edits write (Edit Teardrops' targets, DRC exclusions). */
const proPaths = (r: any): string[][] => (r && typeof r.pro_edits === "string" ? (JSON.parse(r.pro_edits) as { path: string[] }[]).map((x) => x.path) : r && Array.isArray(r.paths) ? r.paths.map((x: any) => x.path) : []);
function restoreRules(pro: any, was: { classes: unknown; rules: Record<string, unknown>; rigidFlex?: unknown; paths?: { path: string[]; value: unknown }[] }): void {
  for (const p of was.paths || []) setPath(pro, p.path, p.value);
  if (was.rigidFlex !== undefined) { if (was.rigidFlex === null) { if (pro.junction) delete pro.junction.rigid_flex; } else { pro.junction = pro.junction || {}; pro.junction.rigid_flex = was.rigidFlex; } }
  const ns = pro.net_settings = pro.net_settings || { classes: [], meta: { version: 4 } }; ns.classes = was.classes;
  const board = pro.board = pro.board || {}; const ds = board.design_settings = board.design_settings || {}; const rules = ds.rules = ds.rules || {};
  for (const [k, v] of Object.entries(was.rules)) if (v !== undefined) rules[k] = v;
}

/**
 * layout_reuse: the chip's layouts on the person's other boards (and this one), each with the plan of what would
 * move; mode apply runs apply_changes op reuse_layout with the same choice, so it is undoable and can be proposed.
 */
async function layoutReuse(req: Request): Promise<Reply> {
  const a = req.args || {};
  if (typeof a.ref !== "string" || !a.ref) throw new ToolError("ref is the chip on this board whose layout to reuse (U3).");
  const opts = { radius: typeof a.radius === "number" ? a.radius : undefined, routing: a.routing !== false, self: a.self !== false, online: a.online !== false, projects: Array.isArray(a.projects) ? a.projects.map(String) : undefined };
  if (a.mode === "apply") {
    const edit: Record<string, unknown> = { op: "reuse_layout", ref: a.ref, candidate: a.candidate, anyway: a.anyway === true, ...opts };
    return applyChanges(Object.assign({}, req, { tool: "apply_changes", args: { project: a.project, document: a.document || "board", title: `Reuse the layout of ${a.ref}`, edits: [edit], propose: a.propose === true, dry_run: a.dry_run === true } }));
  }
  if (a.mode !== undefined && a.mode !== "find") throw new ToolError("mode is find or apply.");
  return withDocument(req, a.document || "board", async (_sess, doc) => {
    const ans = await findLayouts(doc, { ref: a.ref, ...opts, max: 12 }, design.openEntry()?.docId || null);
    const candidates = ans.candidates.map((c, i) => ({
      candidate: i, source: c.source, chip: c.ref, footprint: c.footprint, value: c.value, score: c.score, matched: c.matched, members: c.members,
      summary: candidateLine(c),
      moves: c.plan.moves.map((m) => ({ ref: m.ref, x: m.x, y: m.y, rotation: m.rotation, side: m.side, takes_place_of: m.from })),
      tracks: c.plan.tracks.length, vias: c.plan.vias.length,
      unmatched: c.plan.unmatched.length ? c.plan.unmatched : undefined, left_here: c.plan.left.length ? c.plan.left : undefined,
      overlaps: c.plan.overlaps.length ? c.plan.overlaps : undefined, conflicts: c.plan.conflicts.length ? c.plan.conflicts.slice(0, 12) : undefined,
      notes: c.plan.notes.length ? c.plan.notes : undefined, template: a.with_template === true ? c.template : undefined }));
    return { result: { chip: ans.anchor, candidates, skipped: ans.skipped.length ? ans.skipped : undefined, boards_searched: ans.searched, online: ans.online,
      note: candidates.length ? "Apply one with layout_reuse mode apply and candidate (its index), or apply_changes {op: \"reuse_layout\", ref, candidate}. propose: true puts it on a card first." : "No other layout of this chip was found." } };
  });
}

/** The sheet files a running script has made (run_python takes them away again when the script fails or was a dry run); null outside a script. */
let scriptSheets: { docId: string; path: string }[] | null = null;
/**
 * Take a sheet file made for a change that then did not happen out of the project again (the server's own rule for
 * a sheet file no schematic names, src/sheets.rs: DELETE /api/docs is for library files).  Answers why when it stays.
 */
async function dropSheetFile(p: Project, docId: string): Promise<string | null> {
  const s = sessions.get(docId); if (s) { try { s.close(); } catch { /* gone */ } sessions.delete(docId); }
  try {
    const r = await W.fetch(`/api/docs/${docId}/remove-unused-sheet`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (!r.ok) return `the server answered ${r.status}`;
    const j: any = await r.json().catch(() => null);
    if (!j || j.ok !== true) return String((j && j.reason) || "the server kept it");
    const i = p.docs.findIndex((d) => d.docId === docId); if (i >= 0) p.docs.splice(i, 1);
    return null;
  } catch (e) { return e instanceof Error ? e.message : String(e); }
}
// The request has already been narrowed to one PCB. Never let another board's power.kicad_sch
// hold this one up. A script's staged changes have no database revision until it finishes.
export function requireSheetReview(req: Request, boardId?: string): void {
  // A 3D scene sees the entire project. It identifies the actual board only once a part is resolved.
  const p = req.project;
  const docs = boardId && p ? pcbOfDoc(pcbsOf(p.docs, p.name), boardId)?.docs : p?.docs;
  if (boardId && !docs?.some(d => d.docId === boardId && d.docType === "kicad_pcb")) throw new ToolError("Could not identify the PCB for this part.");
  const pending = docs?.filter(d => d.docType === "kicad_sch" && req.pendingSheets?.includes(d.docId));
  if (pending?.length) throw new ToolError(`PCB design is waiting for schematic verification on ${pending.map(d => d.path).join(", ")}. Finish schematic generation separately. Run check_layout with verify true on each sheet, inspect the images, fix problems and submit inspection notes on the checked revision.`);
}

async function applyChanges(req: Request, live = false, stage?: (sess: DocSession) => void): Promise<Reply> {
  const p = needProject(req); const args = req.args || {};
  return withDocument(req, args.document, async (sess, _doc, ed) => {
    if (_doc.type === "pcb" && !args.dry_run) requireSheetReview(req);
    // a new sub-sheet (the add_sheet edit): its file is made on the server before its sheet symbol is drawn; a dry run makes none
    const made: { docId: string; path: string }[] = [];
    sheetFiles.ensure = async (path: string, seed: string) => {
      const have = p.docs.find((d) => d.path === path); if (have) return { docId: have.docId, path: have.path, created: false };
      if (args.dry_run || args.propose === true) return { docId: "", path, created: true };
      needWrite(req, p); if (ed.viewOnly) throw new ToolError(`You have view-only access to ${p.name}.`);
      const res = await post(`/api/projects/${p.projectId}/docs`, { path, docType: "kicad_sch" }); if (!res?.docId || res.path !== path) throw new ToolError(`${path} could not be made.`);
      if (!res.existing) { const r = await W.fetch(`/api/docs/${res.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "text/plain" }, body: seed }); if (!r.ok) throw new ToolError(`${path} could not be written (${r.status}).`); }
      const entry = { docId: res.docId, path: res.path || path, docType: "kicad_sch" } as DocEntry;
      if (!p.docs.some((d) => d.docId === entry.docId)) p.docs.push(entry);
      if (!res.existing) { made.push({ docId: entry.docId, path: entry.path }); if (scriptSheets) scriptSheets.push({ docId: entry.docId, path: entry.path }); }
      return { docId: entry.docId, path: entry.path, created: !res.existing };
    };
    let prop: Awaited<ReturnType<typeof buildProposal>>;
    try { prop = await buildProposal({ title: args.title, rationale: args.rationale, edits: args.edits }); }
    catch (e) { if (!scriptSheets) for (const m of made) await dropSheetFile(p, m.docId); throw e; }
    finally { sheetFiles.ensure = null; }
    if (args.propose === true && (args.edits || []).some((e: any) => e && e.op === "add_sheet" && !p.docs.some((d) => d.path === (e.__sheet && e.__sheet.path)))) throw new ToolError("A new sub-sheet makes a file, so it cannot wait as a proposal: apply add_sheet directly (undo_changes takes the sheet symbol back).");
    const summary: any = { document: prop.docPath, edits: prop.lines.map((l) => l.text), details: prop.details,
      connectivity: !prop.connectivity ? undefined : prop.connectivity.length
        ? { changed: prop.connectivity, note: "These pins are connected differently by the change. If that is not what it is for (a tidy-up must not change connections), undo it and apply a corrected version." }
        : prop.lines.some((l) => /^Add /.test(l.text)) ? "the pins that were there before are on the same nets as before; list_nets shows how the new parts are connected"
        : "unchanged: every pin is on the same net as before" };
    if (args.dry_run) return { result: Object.assign({ applied: false, note: "Dry run: nothing was changed. Call again without dry_run to apply." }, summary) };
    needWrite(req, p);
    if (ed.viewOnly) throw new ToolError(`You have view-only access to ${p.name}.`);
    const stale = staleReason(prop); if (stale) throw new ToolError(stale);
    if (args.propose === true) {
      if (stage) throw new ToolError("A script's edits are applied as it runs; propose changes with apply_changes and propose: true.");
      return { result: Object.assign(await park(req, sess, _doc, prop), summary) };
    }

    let rules: unknown; const pro = p.docs.find((d) => d.docType === "kicad_pro");
    if (prop.rules) {
      if (!pro) throw new ToolError("This project has no .kicad_pro file, so its board rules cannot be changed.");
      const text = await projectFile(p, true); if (!text) throw new ToolError("The project file could not be read.");
      rules = rulesBefore(text, proPaths(prop.rules)); const r = prop.rules;
      const saved = await editProjectFile(conn, pro.docId, (j) => writeRules(j, r), "board rules");
      proCache.set(pro.docId, { at: Date.now(), text: saved.text });
    }
    let undo: UndoRecord = { inverse: [], after: {} };
    if (stage && prop.changes.length) {
      // planned, not yet drawn: the script reads and measures its plan here, and the watchers see it drawn when it is done
      // (the board setup is a document header, not a drawing, and is sent at once)
      const setup = prop.changes.filter((c: any) => c.typeName === "BOARD_SETUP"), rest = prop.changes.filter((c: any) => c.typeName !== "BOARD_SETUP");
      if (setup.length) {
        undo = await sess.commit(setup);
      }
      stage(sess);
      const added = rest.length ? sess.stageApply(rest) : [];
      return { result: Object.assign({ applied: true, changes: prop.changes.length, staged: true, added, board_rules: rules ? "written to the project file" : undefined }, summary),
        record: setup.length || rules ? { docId: sess.entry.docId, title: prop.title, edits: summary.edits, undo: Object.assign({}, undo, rules ? { rules } : {}) } : undefined };
    }
    if (prop.changes.length) {
      design.forgetDocs();   // the copies kept of the project's other documents are older than this change
      try { undo = await sess.commit(prop.changes, live); }
      catch (e) { if (rules) throw new ToolError(`${e instanceof Error ? e.message : String(e)} The board rules of this change were saved; the other edits were not applied.`); throw e; }
    }
    // Live DRC (pcb-tools/live-drc.ts): the rule violations around what this change touched, as the editor marks them
    let liveDrc: any;
    const now: any = (sess as any).kdoc || _doc;
    if (now && now.type === "pcb" && prop.changes.length && args.check !== false) {
      try {
        const P = W.PcbTools; const ids = prop.changes.filter((c: any) => c.kind !== "REMOVED").map((c: any) => c.id);
        const r = P.liveDrc.liveDrc(now, P.designSettings(ed.proSettings || null), ids, { rules: ed.druText || null });
        liveDrc = r.markers.length ? { count: r.markers.length, violations: r.markers.slice(0, 20).map((m: any) => ({ severity: m.severity, code: m.code, message: m.text, x: r3(m.x), y: r3(m.y) })), note: "Found by the live DRC around the changed items; fix them or run run_checks for the whole board." } : "none around the changed items";
      } catch { liveDrc = undefined; }
    }
    return { result: Object.assign({ applied: true, changes: prop.changes.length, board_rules: rules ? "written to the project file" : undefined, live_drc: liveDrc }, summary),
      record: { docId: sess.entry.docId, title: prop.title, edits: summary.edits, undo: Object.assign({}, undo, rules ? { rules } : {}) } };
  });
}

/** Each page has the whole sheet and up to three close-ups. Recording observations
 *  rechecks the document without sending the pictures twice. */
async function checkSheetLayout(req: Request): Promise<Reply> {
  const a = req.args || {}, verify = a.verify === true;
  if (verify) design.forgetDocs();
  return withDocument(req, a.document, async (sess, doc) => {
    const version = sess.version;
    const result = await sheetReport(doc, { within: a.within, of: a.of, wrap: a.wrap, limit: a.limit, free: a.free },
      verify, verify ? a.verification_page : 1);
    if (!verify) return { result };
    if (version !== sess.version || sess.kdoc !== doc) throw new ToolError("The sheet changed during verification. Check it again.");
    const inspecting = typeof a.inspection === "string" && a.inspection.trim();
    return { result, verificationDocId: sess.entry.docId, verificationSeq: sess.revision, svgs: inspecting ? undefined : sheetPictures(doc, result.render_views) };
  });
}

/** Check committed changes at the outer call boundary, after all script publications and
 *  rollbacks. A failed check or picture must never turn a saved edit into a failed edit. */
async function verifyAppliedSheets(req: Request, reply: Reply): Promise<void> {
  const sheets = changedSheets(needProject(req).docs, reply);
  if (!sheets.length) return;
  design.forgetDocs();
  const reports: unknown[] = [], pictures: string[] = [];
  for (const entry of sheets) {
    try {
      await withDocument(req, entry.docId, async (sess, doc) => {
        const version = sess.version;
        const { document, erc, count, by_kind, overlaps, section_checks, formatting, render_views,
          verification_page, verification_pages, ready } = await sheetReport(doc, { limit: 5 }, true);
        if (version !== sess.version || sess.kdoc !== doc) throw new ToolError("The sheet changed during verification.");
        // Limit edit previews. check_layout with verify:true pages through the full set.
        let previews = 0;
        if (!pictures.length) {
          try {
            for (const svg of sheetPictures(doc, render_views.slice(0, 2))) {
              if (svg.length > 2_000_000) break;
              pictures.push(svg);
              previews++;
            }
          } catch { /* render_view can still be requested separately */ }
        }
        reports.push({ document, ready, erc, layout: { count, by_kind, overlaps }, section_checks,
          formatting, render_views, verification_page, verification_pages, previews });
      });
    } catch (e) {
      reports.push({ document: entry.path, ready: false, error: e instanceof ToolError ? e.message : "Verification failed. Retry check_layout with verify:true." });
    }
  }
  (reply.result as Record<string, unknown>).schematic_verification = reports;
  if (pictures.length) reply.svgs = pictures;
}

// ---------------------------------------------------------------- proposals: changes a person accepts

/**
 * Where a planned change lands, for an editor that cannot draw it itself (the desktop app draws these over the
 * canvas): one box per touched item in mm with its kind, and new tracks and wires as line segments.
 */
function previewOf(sess: DocSession, doc: any, changes: any[]): { boxes: (number | string)[][]; segs: number[][] } {
  const k = K(); const boxes: (number | string)[][] = [], segs: number[][] = []; const r = (v: number) => Math.round(v * 1e4) / 1e4;
  // A proposed symbol can install a project-local library alias. Keep it out of the live cache.
  const scratch = Object.assign({}, doc, { items: new Map(), lib: new Map(doc.lib) });
  for (const c of changes) if (c.kind !== "REMOVED") { try { k.applyChange(scratch, c, sess.IU); } catch { /* not drawn */ } }
  for (const c of changes) {
    const now = doc.items.get(c.id), next: any = scratch.items.get(c.id);
    const b = c.kind === "REMOVED" ? now && now.bbox : (next && next.bbox) || (now && now.bbox);
    if (b && boxes.length < 200) boxes.push([r(b[0]), r(b[1]), r(b[2]), r(b[3]), c.kind === "REMOVED" ? "remove" : c.kind === "ADDED" ? "add" : "modify"]);
    if (c.kind !== "ADDED" || !next || segs.length >= 600) continue;
    try {
      if (next.kind === "wire" || next.kind === "bus") { const pts = k.ptsOf(next.node); for (let i = 1; i < pts.length; i++) segs.push([r(pts[i - 1][0]), r(pts[i - 1][1]), r(pts[i][0]), r(pts[i][1]), 0.15]); }
      else if (next.kind === "segment") { const a = k.kid(next.node, "start"), e = k.kid(next.node, "end"), w = k.kid(next.node, "width"); if (a && e) segs.push([r(k.num(a[1])), r(k.num(a[2])), r(k.num(e[1])), r(k.num(e[2])), w ? r(k.num(w[1])) : 0.2]); }
    } catch { /* a box is enough */ }
  }
  return { boxes, segs };
}

/** Store a planned change for the people in the document to accept or reject (src/proposals.rs), and point at it. */
async function park(req: Request, sess: DocSession, doc: any, prop: any): Promise<any> {
  if (!prop.changes.length && !prop.rules) throw new ToolError("These edits change nothing, so there is nothing to propose.");
  const body = { lines: prop.lines.map((l: any) => ({ kind: l.kind, text: l.text })), changes: prop.changes, basis: prop.basis, rules: prop.rules || null, connectivity: prop.connectivity || null,
    preview: previewOf(sess, doc, prop.changes) };
  const stored = await api(`/api/docs/${sess.entry.docId}/proposals`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: prop.title, rationale: prop.rationale || "", app: req.agent || "", body }) });
  // the assistant's cursor goes to what the proposal touches, so people look there
  let seen: unknown;
  try {
    const ids = prop.changes.filter((c: any) => c.kind !== "ADDED" && doc.items.has(c.id)).map((c: any) => c.id).slice(0, 40);
    let box: number[] | null = null;
    const scratch = Object.assign({}, doc, { items: new Map() });
    for (const c of prop.changes) if (c.kind === "ADDED") { try { K().applyChange(scratch, c, sess.IU); } catch { /* drawn by the editor */ } }
    for (const it of scratch.items.values() as Iterable<any>) if (it.bbox) box = box ? [Math.min(box[0], it.bbox[0]), Math.min(box[1], it.bbox[1]), Math.max(box[2], it.bbox[2]), Math.max(box[3], it.bbox[3])] : it.bbox.slice();
    if (ids.length || box) { const h: any = await highlight(sess, doc, { ids: ids.length ? ids : undefined, area: !ids.length && box ? box : undefined, note: `Proposed: ${prop.title}`, seconds: 60 }); seen = h.seen_by; }
  } catch { /* the proposal stands without the pointer */ }
  return { applied: false, proposed: true, proposal: stored.id, status: "pending", seen_by: seen,
    note: "Nothing was changed. The people in this document see the change drawn over the design and choose Accept or Reject. Read the outcome with list_proposals (wait_s waits for it); do not apply the same edits yourself meanwhile." };
}

const proposalRow = (r: any) => ({ proposal: r.id, document: r.docPath, title: r.title, status: r.status, edits: (r.lines || []).length, proposed: r.createdAt,
  decided_by: r.decidedBy ? r.decidedBy.name || r.decidedBy.login : undefined, decided: r.decidedAt || undefined, reason: r.reason || undefined });

async function listProposals(req: Request): Promise<Reply> {
  const p = needProject(req), a = req.args || {};
  if (a.withdraw) {
    needWrite(req, p);
    const r = await api(`/api/proposals/${encodeURIComponent(String(a.withdraw))}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "withdrawn", reason: String(a.reason || "") }) });
    return { result: proposalRow(r) };
  }
  if (a.proposal) {
    const until = Date.now() + Math.max(0, Math.min(50, Number(a.wait_s) || 0)) * 1000;
    for (;;) {
      const r = await api(`/api/proposals/${encodeURIComponent(String(a.proposal))}`);
      if (r.projectId !== p.projectId) throw new ToolError("That proposal is not in this project.");
      if (r.status !== "pending" || Date.now() >= until) {
        const row: any = proposalRow(r);
        if (r.status === "pending") row.note = "Still waiting for a person to decide. Carry on with other work or ask them; do not apply it yourself.";
        if (r.status === "accepted") row.note = "Applied by the person as their own edit; the design now contains it.";
        if (r.status === "stale") row.note = "The design changed under it. Read the design again and propose a new version if it is still wanted.";
        return { result: row };
      }
      await new Promise((ok) => setTimeout(ok, 1500));
    }
  }
  const docs = a.document ? [findDocument(p, a.document)] : p.docs.filter((d) => d.docType === "kicad_sch" || d.docType === "kicad_pcb");
  const out: any[] = [];
  for (const d of docs) {
    const j = await api(`/api/docs/${d.docId}/proposals${a.status ? `?status=${encodeURIComponent(String(a.status))}` : ""}`);
    for (const r of j.proposals || []) out.push(proposalRow(r));
  }
  out.sort((x, y) => String(y.proposed).localeCompare(String(x.proposed)));
  return { result: { proposals: out.slice(0, 30), note: out.length ? undefined : "No proposals." } };
}

async function proposeFixes(req: Request): Promise<Reply> {
  const p = needProject(req), a = req.args || {}; needWrite(req, p);
  return withDocument(req, a.document, async (sess, doc, ed) => {
    if (ed.viewOnly) throw new ToolError(`You have view-only access to ${p.name}.`);
    let markers: any[];
    if (doc.type === "sch") markers = await design.projectErc(doc, sess.entry.path);
    else markers = design.boardDrc(doc);
    const rows = markers.filter((m) => m.severity === "error" || m.severity === "warning");
    const { plans, left } = planFixes(doc, rows, Array.isArray(a.codes) ? a.codes.map(String) : undefined);
    const waiting = (await api(`/api/docs/${sess.entry.docId}/proposals?status=pending`)).proposals || [];
    const proposed: any[] = [], failed: any[] = [];
    for (const plan of plans) {
      if (waiting.some((w: any) => w.title === plan.title)) { failed.push({ fix: plan.title, why: "The same fix is already waiting for a decision." }); continue; }
      try {
        const prop = await buildProposal({ title: plan.title, rationale: plan.rationale, edits: plan.edits });
        const stored = await park(req, sess, doc, prop);
        proposed.push({ proposal: stored.proposal, title: plan.title, fixes: plan.fixes, codes: plan.codes, edits: prop.lines.length });
      } catch (e) { failed.push({ fix: plan.title, why: plain(e instanceof Error ? e.message : String(e)) }); }
    }
    return { result: { document: sess.entry.path, check: doc.type === "sch" ? "ERC" : "DRC", violations: rows.length, proposed, could_not_plan: failed.length ? failed : undefined,
      left_for_you: left.length ? left.slice(0, 20) : undefined,
      note: proposed.length ? "Nothing was changed. Each fix waits as its own proposal for a person to Accept or Reject in the editor; list_proposals gives the outcome. Run the check again after they decide."
        : rows.length ? "None of these violations has a mechanical fix. Work through left_for_you: each needs a design decision; propose your change with apply_changes propose: true." : "The check is clean: nothing to fix." } };
  });
}

// ---------------------------------------------------------------- simulation

const ANALYSIS = /^\s*\.(tran|ac|dc|op)\b/i;

/** KiCad's SPICE netlist of the project's schematic hierarchy (editor/export-netlist.ts projectSpiceNetlist), read from the live documents. */
async function schematicSpice(req: Request, p: Project, withCommands: boolean, notes: string[], items?: { name: string; ref: string; fields?: Record<string, string> }[]): Promise<{ netlist: string; files: [string, string][] }> {
  const schs = p.docs.filter((d) => d.docType === "kicad_sch"); if (!schs.length) throw new ToolError("This project has no schematic to simulate. Pass a netlist instead.");
  const pro = p.docs.find((d) => d.docType === "kicad_pro"); const stem = (x: string) => x.replace(/\.[^./]+$/, "");
  const root = (req.args.document ? findDocument(p, req.args.document) : null) || (pro && schs.find((d) => stem(d.path) === stem(pro.path)))
    || schs.slice().sort((x, y) => x.path.split("/").length - y.path.split("/").length || x.path.length - y.path.length)[0]!;
  if (root.docType !== "kicad_sch") throw new ToolError("Simulation reads a schematic: name a sheet, or leave document out for the root sheet.");
  return withDocument(req, root.path, async (_sess, doc, ed) => {
    const k = K(), sch = W.CollabTools && W.CollabTools.sch, hp = sch && sch._; if (!hp || !hp.symbolPins) throw new ToolError("The schematic tools are not loaded.");
    const files = new Map<string, { doc: any; uuid: string; file: string }>();
    for (const d of schs) { try { const dd = d.path === root.path ? doc : (await design.resolveDoc(d.path)).doc; files.set(d.path, { doc: dd, uuid: dd.uuid || "", file: d.path }); } catch { /* reported as a missing sheet */ } }
    const rootFile = files.get(root.path)!;
    // a KiCad 10 project with several top-level sheets: the netlist covers all of them (unless a sheet was named)
    let tops: { sheet: { doc: any; uuid: string; file: string }; name: string; uuid: string }[] = [];
    if (!req.args.document) { try { const pt = await projectFile(p); tops = topLevelSheetsOf(pt ? JSON.parse(pt) : null, p.docs, p.docs).map((t) => ({ sheet: files.get(t.doc.path)!, name: t.name, uuid: t.uuid })).filter((t) => !!t.sheet); } catch { tops = []; } }
    const resolve = (file: string, parent: { file: string }) => {
      return files.get(sheetPath(parent.file, file)) || null;
    };
    const isPower = (d: any, it: any) => hp.isPowerSymbol(d, String((k.kid(it.node, "lib_id") || [])[1]));
    const nl = k.pcbNetlist.buildNetlist(tops.length > 1 ? tops : rootFile, resolve, { symbolPins: hp.symbolPins, isPower }, root.path.split("/").pop()!.replace(/\.kicad_sch$/, ""), k.pcbNetlist.netlistOptions(ed.proSettings || null));
    const insts: any[] = nl.instances || []; const docOf = (f: string) => { const x = files.get(f); return x ? x.doc : null; };
    const placed = new Map<string, any>(NK.nlSheets(insts, docOf).map((x: any) => [x.uuidPath.join("/"), x]));
    const parentDoc = (u: string[]) => { const par = insts.find((i) => i.uuidPath.length === u.length - 1 && i.uuidPath.every((x: string, j: number) => u[j] === x)); return par ? docOf(par.file) : null; };
    const sheets = insts.map((i) => { const pl = placed.get(i.uuidPath.join("/")), pd = parentDoc(i.uuidPath);
      return { index: i.index, uuidPath: i.uuidPath, doc: docOf(i.file), sheetNode: pl ? pl.sheetNode : null, parentVersion: pd ? pd.version : undefined }; }).filter((x) => x.doc);
    let textVars: Record<string, string> = {}; try { textVars = ((ed.proSettings ? JSON.parse(ed.proSettings) : {}).text_variables as Record<string, string>) || {}; } catch { textVars = {}; }
    if (!SM.hasNgspiceData()) SM.setNgspiceData(NGSPICE);   // the ngspice models' parameters (instance l=/w=, .model overrides)
    const { symbols, texts } = SP.readHierarchy({ sheets, netMap: nl.netMap || new Map(), symbolPins: hp.symbolPins, isPower, textVars } as any);
    // the project's SPICE model files: parsed for the exporter, and handed to ngspice where the netlist includes them
    const models = p.docs.filter((d) => d.docType === "spice_model" || /\.(lib|sub|cir|mod|model|sp|spice|ibs)$/i.test(d.path));
    const norm = (x: string) => x.replace(/\\/g, "/").replace(/^\$\{KIPRJMOD\}\//, "").replace(/^\.\//, "");
    const loaded = new Map<string, string | null>(); let bytes = 0;
    const load = async (d: DocEntry) => { if (!loaded.has(d.path)) { let t: string | null = null; try { t = await readTextDocument(conn, d.docId); } catch { t = null; } if (t !== null && (bytes += t.length) > 8e6) t = null; loaded.set(d.path, t); } return loaded.get(d.path)!; };
    const find = (path: string) => models.find((x) => norm(x.path) === norm(path)) || models.find((x) => norm(path).endsWith("/" + norm(x.path))) || null;
    const libs = new Map<string, any>();
    for (const sym of symbols) {
      const path = (sym.fields.find((f: any) => f.name === SM.F.LIBRARY) || { value: "" }).value; if (!path || libs.has(path)) continue;
      const f = find(path); let text = builtinLibrary(path); if (text === null) text = f ? await load(f) : null;
      if (text !== null && !SM.isIbisPath(path)) text = await SM.expandSpiceIncludes(text, path, async (cands: string[]) => { for (const c of cands) { const g = find(c); if (g) { const t = await load(g); if (t !== null) return t; } } return null; }, []);
      if (text === null) notes.push(`The model library ${path} is not in the project.`);
      libs.set(path, text === null ? null : SM.isIbisPath(path) ? SM.parseIbisLibrary(text, path) : SM.parseSpiceLibrary(text));
    }
    let netlist = await SP.spiceNetlistRunningKibis({ symbols, texts, options: SP.OPTION_SAVE_ALL_VOLTAGES | SP.OPTION_SAVE_ALL_CURRENTS | (withCommands ? SP.OPTION_SIM_COMMAND : 0), library: (x) => libs.get(x) || null,
      report: (m, sev) => { if (notes.length < 12) notes.push(`${sev === "error" ? "Error" : "Warning"}: ${m}`); },
      items: (list: any[]) => { if (items) for (const x of list) items.push({ name: x.name, ref: x.ref, fields: x.fields }); } },
      (deck) => runKibisDeckNode(deck, String(process.env.KC_PYODIDE_DIR || ""), 60000));
    for (const d of models) await load(d);
    const given: [string, string][] = [];
    for (const [path, text] of loaded) if (text !== null) given.push([`/proj/${norm(path)}`, text]);
    for (const m of netlist.matchAll(/^\s*\.include\s+"([^"]+)"/gim)) { const b = builtinLibrary(m[1]); if (b !== null) given.push([m[1], b]); }
    netlist = netlist.replace(/^(\s*\.(?:include|lib)\s+)"([^"]+)"/gim, (all, head, path) => { const f = find(path); return f ? `${head}"/proj/${norm(f.path)}"` : all; });
    return { netlist, files: given };
  });
}

/**
 * The estimated models of the parts with none (eeschema/sim/sim_model_estimate.cpp on the schematic engine): the
 * engine lists the datasheets worth reading, their power facts are read (datasheetPowerFacts), and the estimate runs
 * again with them.  `facts` goes on to the probe so its netlist is the one that was run.
 */
async function estimateModels(p: Project, datasheets: boolean): Promise<{ proj: { root: string; files: Record<string, string> }; parts: EstimatedPart[]; facts: Record<string, any>; read: string[]; failed: string[] }> {
  if (!nodeSchEngineAvailable()) throw new ToolError("estimate and probe need the schematic engine, which this server does not have.");
  const pf = await engineProjectFiles(p); if (!pf.root) throw new ToolError("The project has no root schematic for the engine.");
  const proj = { root: pf.root, files: pf.files };
  let r: any = await nodeSchEngineSim(proj, { op: "estimate" });
  if (!r || typeof r.error === "string") throw new ToolError(`The models could not be estimated: ${r ? r.error : "no engine"}.`);
  let facts: Record<string, any> = {}, read: string[] = [], failed: string[] = [];
  if (datasheets && Array.isArray(r.datasheets) && r.datasheets.length) {
    const ds = await datasheetPowerFacts(r.datasheets); facts = ds.facts; read = ds.read; failed = ds.failed;
    if (Object.keys(facts).length) { const again: any = await nodeSchEngineSim(proj, { op: "estimate", datasheets: facts }); if (again && typeof again.error !== "string") r = again; }
  }
  return { proj, parts: Array.isArray(r.parts) ? r.parts : [], facts, read, failed };
}

async function simulate(req: Request): Promise<Reply> {
  const p = needProject(req), a = req.args || {}; const notes: string[] = [];
  if (a.mode === "states") return statesAnswer(p, a);
  const probe = a.mode === "probe";
  if (probe && (typeof a.netlist === "string" || a.step || a.monte_carlo || a.optimize || a.export)) throw new ToolError("mode probe runs the schematic once: leave out netlist, step, monte_carlo, optimize and export.");
  const cmd = String(a.command || "").trim();
  if (cmd && !ANALYSIS.test(cmd)) throw new ToolError("command is one ngspice analysis line: .op, .tran <step> <stop>, .ac dec <points> <fstart> <fstop> or .dc <source> <start> <stop> <step>.");
  let netlist: string, files: [string, string][] = [];
  const simItems: { name: string; ref: string; fields?: Record<string, string> }[] = [];   // the parts' fields, for tolerances and ratings
  if (typeof a.netlist === "string" && a.netlist.trim()) { netlist = a.netlist; if (netlist.length > 400000) throw new ToolError("The netlist is too long (400,000 characters at most)."); if (!/^\s*\.end\s*$/im.test(netlist)) netlist += "\n.end\n"; }
  else ({ netlist, files } = await schematicSpice(req, p, !cmd, notes, simItems));
  // estimate: models for the parts with none, from their datasheets or typical values (sim_model_estimate.cpp)
  let est: Awaited<ReturnType<typeof estimateModels>> | null = null, estimated: Record<string, unknown> | null = null;
  if (a.estimate === true && typeof a.netlist === "string") notes.push("estimate applies to the schematic's netlist, not to a netlist passed in; nothing was estimated.");
  else if (a.estimate === true) {
    est = await estimateModels(p, a.datasheets !== false);
    const m = mergeEstimates(netlist, est.parts, simItems); netlist = m.netlist;
    estimated = { parts: m.estimated, not_estimated: m.skipped.length ? m.skipped : undefined, datasheets_read: est.read.length ? est.read : undefined, datasheets_not_read: est.failed.length ? est.failed : undefined,
      note: m.estimated.length ? "These parts have no SPICE model: their models are ESTIMATES (from the datasheet where it says so, else typical values). Say so when you report their numbers." : "Every part had a model; nothing was estimated." };
  }
  // what the WebAssembly ngspice cannot run (OSDI, d_cosim, code model libraries of one's own), said up front
  for (const w of wasmUnsupported(netlist)) notes.push(w);
  if (cmd) { const lines = netlist.split("\n").filter((l) => !ANALYSIS.test(l)); let end = lines.findIndex((l) => /^\s*\.end\s*$/i.test(l)); if (end < 0) end = lines.length; lines.splice(end, 0, cmd); netlist = lines.join("\n"); }
  if (a.export === "simulink") {   // co-simulation: the circuit as a MATLAB script building a Simscape subsystem (sim/simulink.ts)
    const r = simulinkScript(netlist, { model: typeof a.model === "string" ? a.model : p.name, probes: Array.isArray(a.probes) ? a.probes.map(String) : [], inputs: Array.isArray(a.inputs) ? a.inputs.map(String) : [] });
    return { result: { file: `${r.model}.m`, script: r.script, blocks: r.blocks, nets: r.nets.length, outputs: r.outputs, inputs: r.inputs, skipped: r.skipped.length ? r.skipped : undefined, notes: notes.length ? notes : undefined,
      note: "Save script as the .m file and run it in MATLAB with Simscape: it builds the subsystem Circuit in a new model; the outputs are its outports, the inputs its inports." } };
  }
  const lineOf = netlist.split("\n").find((l) => ANALYSIS.test(l));
  if (!lineOf) throw new ToolError("There is no analysis to run: the schematic has no simulation command in a text. Pass command, for example \".tran 10u 10m\" or \".ac dec 20 10 1meg\".");
  if (netlist.split("\n").filter((l) => ANALYSIS.test(l)).length > 1) throw new ToolError("One analysis per call: pass command to choose it.");
  // .step (LTspice's; ngspice has none): run once per value with ".param name=value"
  const STEP = /^\s*\.step\b/i; const stepLine = typeof a.step === "string" && a.step.trim() ? (/^\s*\./.test(a.step) ? a.step : `.step param ${a.step}`) : netlist.split("\n").find((l) => STEP.test(l));
  netlist = netlist.split("\n").filter((l) => !STEP.test(l)).join("\n");
  let step: { name: string; values: number[] } | null = null;
  if (stepLine) {
    step = stepValues(stepLine); if (!step || !step.values.length) throw new ToolError(`Could not read the step "${stepLine.trim()}": write .step param R 1k 10k 1k, .step dec param R 1k 1meg 5 or .step param R list 1k 2k 5k.`);
    if (step.values.length > 20) throw new ToolError(`The step has ${step.values.length} values; 20 runs at most. Widen the increment or list the values.`);
    if (!new RegExp(`\\{\\s*${step.name}\\b|=\\s*${step.name}\\b|\\b${step.name}\\s*[-+*/)]`, "i").test(netlist)) notes.push(`Nothing in the netlist uses {${step.name}}; every run is the same. Write the value as {${step.name}} on the part.`);
  }
  if (a.netlist_only === true) return { result: { netlist, step: step ? { name: step.name, values: step.values } : undefined, estimated: estimated || undefined, notes: notes.length ? notes : undefined } };
  if (probe && step) throw new ToolError("mode probe runs the schematic once: remove the .step (or pass step on a plain simulate).");
  const limit = Math.max(5, Math.min(120, Number(a.timeout_s) || 40)) * 1000;
  // Monte Carlo: N runs with every R, C and L drawn from its tolerance (sim/sim-analysis.ts, mcp/simulate-advanced.ts)
  if (a.monte_carlo && typeof a.monte_carlo === "object") {
    const probes = Array.isArray(a.probes) ? a.probes.slice(0, 8).map(String) : [];
    const deadline = Date.now() + Math.max(10, Math.min(300, Number(a.monte_carlo.time_s) || 120)) * 1000;
    const mc = await monteCarloRuns(netlist, simItems, probes, a.monte_carlo, (n) => runSpice(n, files, String(process.env.KC_PYODIDE_DIR || ""), limit), deadline);
    mc.result.analysis = lineOf.trim(); if (notes.length) mc.result.warnings = notes.slice(0, 12);
    return a.plot === false || !mc.svg ? { result: mc.result } : { result: mc.result, svg: mc.svg };
  }
  // Optimizer: part or .param values moved inside bounds until the goals are met (sim/optimize.ts)
  if (a.optimize && typeof a.optimize === "object") {
    const probes = Array.isArray(a.probes) ? a.probes.slice(0, 8).map(String) : [];
    const deadline = Date.now() + Math.max(10, Math.min(300, Number(a.optimize.time_s) || 120)) * 1000;
    const res = await optimizeRuns(netlist, simItems, probes, a.optimize, (n) => runSpice(n, files, String(process.env.KC_PYODIDE_DIR || ""), limit), deadline);
    res.analysis = lineOf.trim(); if (notes.length) res.warnings = notes.slice(0, 12);
    return { result: res };
  }
  const withParam = (v: number) => { const ls = netlist.split("\n").filter((l) => !new RegExp(`^\\s*\\.param\\s+${step!.name}\\s*=`, "i").test(l)); let end = ls.findIndex((l) => /^\s*\.end\s*$/i.test(l)); if (end < 0) end = ls.length; ls.splice(end, 0, `.param ${step!.name}=${v}`); return ls.join("\n"); };
  const runOne = async (text: string): Promise<SimRun> => {
    try { return await runSpice(text, files, String(process.env.KC_PYODIDE_DIR || ""), limit); }
    catch (e) { if (e instanceof ToolError && typeof a.netlist !== "string") throw new ToolError(`${e.message}${notes.length ? ` Notes from the netlist: ${notes.join(" ")}` : ""}`); throw e; }
  };
  const t0 = Date.now(); const runs: SimRun[] = [];
  if (step) for (const v of step.values) { if (Date.now() - t0 > 170000) { notes.push(`Stopped after ${runs.length} of ${step.values.length} runs (3 minutes).`); break; } runs.push(await runOne(withParam(v))); }
  else runs.push(await runOne(netlist));
  const run = runs[0]!;
  const problems = run.errors.map((x) => x.trim()).filter((x) => x && !/^(Note:|Using SPARSE|No compatibility mode|Warning: No job)/i.test(x)).slice(0, 10);
  if (!run.vectors.length || !run.points) throw new ToolError(`ngspice produced no result. ${problems.concat(notes).join(" ").slice(0, 1500) || "Check that the circuit has a ground (net 0 or GND), a source, and a model for every part (the Sim fields of each symbol)."} ${a.estimate === true ? "" : "estimate: true gives parts with no model an estimated one. "}Pass netlist_only: true to read the netlist that was run.`);
  if (probe) return probeAnswer(p, a, run, lineOf.trim(), est, estimated, problems.concat(notes));
  const sweep = run.vectors[0]!, rest = run.kind === "op" ? run.vectors : run.vectors.slice(1);
  const missing: string[] = []; let shown: Vector[] = [];
  if (Array.isArray(a.probes) && a.probes.length) for (const pr of a.probes.slice(0, 8)) { const v = findVector(run, String(pr)); if (v && v !== sweep) { if (!shown.includes(v)) shown.push(v); } else missing.push(String(pr)); }
  else {
    const volts = rest.filter((v) => /^v\(/i.test(v.name) || /voltage/i.test(v.type));
    const named = volts.filter((v) => !/net-\(|unconnected|#/i.test(v.name));
    shown = (named.length ? named : volts.length ? volts : rest).slice(0, run.kind === "op" ? 60 : 6);
  }
  if (run.kind === "op" && !(Array.isArray(a.probes) && a.probes.length)) shown = rest.slice(0, 80);
  const signals: Record<string, unknown> = {}; for (const v of shown) signals[v.name] = run.kind === "op" ? (summarize(run, v) as any).value : summarize(run, v);
  const others = rest.filter((v) => !shown.includes(v)).map((v) => v.name);
  const result: any = { analysis: lineOf.trim(), points: run.points, sweep: run.kind === "op" ? undefined : `${sweep.name} ${eng(sweep.re[0]!)} to ${eng(sweep.re[sweep.re.length - 1]!)}`, signals,
    not_found: missing.length ? missing : undefined, other_signals: others.length ? others.slice(0, 60) : undefined, more: others.length > 60 ? others.length - 60 : undefined,
    warnings: problems.concat(notes).length ? problems.concat(notes).slice(0, 12) : undefined, estimated: estimated || undefined };
  const meas = measurements(run.info); if (Object.keys(meas.results).length) result.measurements = meas.results; if (meas.failed.length) result.measurements_failed = meas.failed;
  if (a.fft) {
    const o = typeof a.fft === "object" ? a.fft : {}; const v = o.signal ? findVector(run, String(o.signal)) : shown[0];
    if (!v || v === sweep) throw new ToolError(`fft: no signal ${o.signal ? `"${o.signal}"` : "to transform"}; name one with fft.signal, like "V(out)".`);
    const sp = fftOf(run, v, { points: Number(o.points) || undefined, fundamental: Number(o.fundamental) || undefined }); const { f, mag, ...info } = sp;
    const top = mag.map((m, k) => [m, k] as const).slice(1).sort((x, y) => y[0] - x[0]).slice(0, 8).map(([m, k]) => ({ f: eng(f[k]!, "Hz"), magnitude: eng(m) }));
    result.fft = Object.assign({ signal: v.name }, info, { peaks: top });
  }
  // smoke: every part against its ratings across this run
  if (a.smoke) Object.assign(result, smokeOf(netlist, run, simItems, typeof a.smoke === "object" && typeof a.smoke.derate === "number" ? Math.max(0.1, Math.min(1, a.smoke.derate > 1 ? a.smoke.derate / 100 : a.smoke.derate)) : 0.8));
  let shownPlot = shown, plotRun = run;
  if (step) {
    result.step = { param: step.name, runs: runs.map((r, i) => {
      const sig: Record<string, unknown> = {}; for (const v of shown) { const w = findVector(r, v.name); if (w) sig[v.name] = r.kind === "op" ? (summarize(r, w) as any).value : summarize(r, w); }
      const m = measurements(r.info).results; return { [step!.name]: eng(step!.values[i]!), signals: sig, measurements: Object.keys(m).length ? m : undefined };
    }) };
    delete result.signals;
    // the first probe per run, resampled onto the first run's sweep
    if (run.kind !== "op" && shown.length) {
      const x = sweep.re; const lerp = (xs: number[], ys: number[], t: number) => { let lo = 0, hi = xs.length - 1; if (t <= xs[0]!) return ys[0]!; if (t >= xs[hi]!) return ys[hi]!; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (xs[mid]! <= t) lo = mid; else hi = mid; } return ys[lo]! + ((ys[hi]! - ys[lo]!) * (t - xs[lo]!)) / (xs[hi]! - xs[lo]! || 1); };
      const traces: Vector[] = []; runs.forEach((r, i) => { const w = findVector(r, shown[0]!.name); if (!w) return; const rx = r.vectors[0]!.re; const same = rx.length === x.length;
        traces.push({ name: `${w.name} ${step!.name}=${eng(step!.values[i]!)}`, type: w.type, re: same ? w.re : x.map((t) => lerp(rx, w.re, t)), im: same ? w.im : undefined }); });
      shownPlot = traces.slice(0, 20); plotRun = Object.assign({}, run, { vectors: [sweep, ...traces] });
    }
  }
  const svg = a.plot === false ? null : plotOf(plotRun, shownPlot, `${p.name}: ${lineOf.trim()}${step ? ` (step ${step.name})` : ""}`);
  return svg ? { result, svg } : { result };
}

/**
 * simulate mode "probe": the current in every wire segment of a net on a sheet, at one point of the run
 * (eeschema/sim/sim_probe.cpp on the schematic engine: the pins' currents from ngspice's vectors, Kirchhoff's law
 * over the net's wires, loops split by length).
 */
async function probeAnswer(p: Project, a: any, run: SimRun, analysis: string, est: Awaited<ReturnType<typeof estimateModels>> | null, estimated: Record<string, unknown> | null, warnings: string[]): Promise<Reply> {
  if (run.kind !== "op" && run.kind !== "tran" && run.kind !== "dc") throw new ToolError("mode probe reads currents of an .op, .tran or .dc run; an AC sweep's currents are complex.");
  if (!nodeSchEngineAvailable()) throw new ToolError("mode probe needs the schematic engine, which this server does not have.");
  let proj = est ? est.proj : null;
  if (!proj) { const pf = await engineProjectFiles(p); if (!pf.root) throw new ToolError("The project has no root schematic for the engine."); proj = { root: pf.root, files: pf.files }; }
  const at = vectorsAt(run, typeof a.at === "number" ? a.at : undefined);
  const r: any = await nodeSchEngineSim(proj, { op: "wire_currents", sheet: typeof a.sheet === "string" ? a.sheet : "", net: typeof a.net === "string" && a.net ? a.net : undefined,
    vectors: at.values, estimate: a.estimate === true, datasheets: est ? est.facts : {} });
  if (!r || typeof r.error === "string") throw new ToolError(`The wire currents could not be worked out: ${r ? r.error : "no engine"}.`);
  const segs: any[] = Array.isArray(r.segments) ? r.segments : [];
  const LIMIT = 300;
  const segments = segs.slice(0, LIMIT).map((x) => ({ wire: x.uuid, net: x.net, start: x.start, end: x.end, current: eng(x.current, "A"), current_a: x.current, dir: x.dir }));
  const nets: Record<string, unknown> = {};
  for (const [n, v] of Object.entries((r.nets || {}) as Record<string, any>)) {
    const mine = segs.filter((x) => x.net === n); const peak = mine.reduce((m, x) => Math.max(m, x.current), 0);
    nets[n] = { segments: mine.length, peak: eng(peak, "A"), off_sheet: eng(v.off_sheet || 0, "A"), unknown_pins: v.unknown_pins && v.unknown_pins.length ? v.unknown_pins : undefined, residual: v.residual > 1e-12 ? eng(v.residual, "A") : undefined };
  }
  return { result: { analysis, mode: "probe", at: at.at, sheet: a.sheet || "/", net: a.net || undefined, segments, more_segments: segs.length > LIMIT ? segs.length - LIMIT : undefined, nets, pin_currents: Object.keys(r.pins || {}).length,
    estimated: estimated || undefined, warnings: warnings.length ? warnings.slice(0, 12) : undefined,
    note: "current is |I| in the wire piece from start to end (mm, Y down); dir 1 flows start to end, -1 end to start. Pins with no current from ngspice (unknown_pins) and the net's labels, power symbols and sheet pins take what the other pins do not balance; loops split as wires of equal resistance per length would." } };
}

/**
 * simulate mode "states": every state a net can be in (common/analysis/net_states.cpp through the schematic engine's
 * jx_sim op net_states): each driver high or low, released (the pull-up, pull-down or divider it settles to, or
 * floating), an MCU GPIO's internal pulls, two drivers fighting (the short current), what each input reads, and the
 * range of an analog net.  Static: nothing is simulated.  Figures come from the datasheets (I/O facts where read) or
 * typical values of the pin's kind, and each state says which.
 */
async function statesAnswer(p: Project, a: any): Promise<Reply> {
  const nets: string[] = Array.isArray(a.nets) ? a.nets.filter((x: unknown) => typeof x === "string" && x).map(String) : [];
  if (typeof a.net === "string" && a.net) nets.unshift(a.net);
  if (!nets.length) throw new ToolError("mode states needs net: the net as the schematic names it (\"/SDA\", \"+3V3\") or a pin (\"U1:12\").");
  if (nets.length > 16) throw new ToolError("mode states answers at most 16 nets at a time.");
  if (!nodeSchEngineAvailable()) throw new ToolError("mode states needs the schematic engine, which this server does not have.");
  let proj: { root: string; files: Record<string, string> }, facts: Record<string, any> = {};
  const extra: Record<string, unknown> = {};
  if (a.datasheets === true) {
    const est = await estimateModels(p, true); proj = est.proj; facts = est.facts;
    if (est.read.length) extra.datasheets_read = est.read;
    if (est.failed.length) extra.datasheets_not_read = est.failed;
  } else {
    const pf = await engineProjectFiles(p); if (!pf.root) throw new ToolError("The project has no root schematic for the engine.");
    proj = { root: pf.root, files: pf.files };
  }
  const req: Record<string, unknown> = { op: "net_states", nets, datasheets: facts };
  if (typeof a.sheet === "string" && a.sheet) req.sheet = a.sheet;
  const r: any = await nodeSchEngineSim(proj, req as any);
  if (!r || typeof r.error === "string") {
    const why = r ? String(r.error) : "no engine";
    throw new ToolError(/unknown op/.test(why) ? "This server's schematic engine predates net states (jx_sim op net_states); it needs the rebuilt engine." : `The net states could not be worked out: ${why}.`);
  }
  const results: Record<string, any> = r.results || {};
  const out = nets.map((n) => {
    const x = results[n] || { error: "no answer" };
    if (typeof x.error === "string") return { net: n, error: x.error };
    return {
      net: x.net, role: x.role, notes: x.notes && x.notes.length ? x.notes : undefined,
      states: (x.states || []).map((s: any) => ({
        name: s.name, kind: s.kind,
        voltage: typeof s.voltage === "number" ? eng(s.voltage, "V") : s.kind === "floating" ? "floating" : "not known",
        range: typeof s.vmin === "number" && typeof s.vmax === "number" ? `${eng(s.vmin, "V")} to ${eng(s.vmax, "V")}` : undefined,
        currents: s.currents && s.currents.length ? s.currents.map((c: any) => ({ pin: c.pin, into_pin: eng(c.current, "A"), note: c.note })) : undefined,
        reads: s.readings && s.readings.length ? s.readings.map((q: any) => ({ pin: q.pin, label: q.label, reads: q.reads })) : undefined,
        conditions: s.conditions && s.conditions.length ? s.conditions : undefined,
        estimated: s.estimated || undefined, source: s.source,
      })),
    };
  });
  return { result: { mode: "states", nets: out, ...extra,
    note: "Static: no simulation was run. Each state is a DC solve of the net: drivers as their supply or 0 V behind their output resistance, resistors to rails, internal pulls. estimated states use typical figures (source says which): report them as estimates. Currents are into the pin (negative: the pin sources it)." } };
}

/**
 * simulate_em: the board's antenna or RF feed through openEMS on the server (src/em_sim.rs runs the solver; the model
 * is read out of the board here, web/domains/pcb/sim/em-model.ts).  Waits up to wait_s, else hands back the job.
 */
async function simulateEmTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = Object.assign({}, req.args || {}); delete a.project; delete a.document;
  return withDocument(req, (req.args && req.args.document) || "board", async (sess, doc) => {
    if (doc.type !== "pcb") throw new ToolError("simulate_em works on a board; name the board document.");
    const io = {
      post: (path: string, body: unknown) => post(path, body), get: (path: string) => api(path), del: (path: string) => api(path, { method: "DELETE" }),
      sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
      text: (s: string, x: number, y: number, size: number, anchor: "start" | "middle" | "end", fill: string) =>
        textPaths({ t: "text", x, y: y - size * 0.35, text: s, size, w: size * 0.12, color: fill, rot: 0, h: anchor === "start" ? "left" : anchor === "end" ? "right" : "center", v: "center" }, 0.6, "#ffffff"),
    };
    try {
      const out = await simulateEm({ doc, setup: sess.file, projectName: p.name } as any, sess.entry.docId, Object.assign({ wait_s: 120 }, a), io);
      if (out.touchstone) {
        // the Touchstone file: kept in the project (check_signal_integrity mode channel reads it by name) and as a download
        const ts = out.touchstone; let kept: string | undefined;
        if (req.canWrite && p.role === "editor") {
          const have = p.docs.find((d) => d.path === ts.name);
          try {
            if (have) { await writeTextDocument(conn, have.docId, ts.text, "Touchstone"); kept = have.path; }
            else { const made = await post(`/api/projects/${p.projectId}/docs`, { path: ts.name }); if (made && made.docId) { const r = await W.fetch(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: ts.text }); if (r.ok) { p.docs.push({ docId: made.docId, path: made.path || ts.name, docType: made.docType || "other" } as DocEntry); kept = made.path || ts.name; } } }
          } catch { kept = undefined; }
        }
        const link = await storeExport(p, ts.name, ts.text, a.__site);
        out.result.touchstone = { file: ts.name, in_project: kept, download: link.download, note: kept ? `check_signal_integrity mode "channel" with touchstone: "${kept}" builds the eye through it.` : "Give the person the download link." };
      }
      return out.svg ? { result: Object.assign({ document: sess.entry.path }, out.result), svg: out.svg } : { result: Object.assign({ document: sess.entry.path }, out.result) };
    } catch (e) { if (e instanceof EmError) throw new ToolError(e.message); throw e; }
  });
}

/**
 * The inputs an analysis needs, worked out from the design (pcbnew/analysis/design_inputs.cpp on the board engine, the
 * code the desktop and web dialogs run): the parts' power and limits, the rails' voltage, source, loads and current, the
 * DDR family, rate, controller and memories.  The parts' datasheets are fetched (the server's /api/datasheet/pdf) and
 * read for their power facts on the schematic engine (common/datasheet/datasheet_power.cpp); the facts are kept by
 * address for the life of this process.  Null when the board engine is not here.
 */
const dsPowerFacts = new Map<string, any>();
async function datasheetPowerFacts(sheets: any[]): Promise<{ facts: Record<string, any>; read: string[]; failed: string[] }> {
  const facts: Record<string, any> = {}; const read: string[] = []; const failed: string[] = [];
  if (!nodeSchEngineAvailable()) return { facts, read, failed: sheets.length ? ["the datasheet reader (schematic engine) is not on this server"] : [] };
  const one = async (sh: any): Promise<void> => {
    const key = `${sh.url}|${sh.mpn}|${sh.footprint}`;
    let f = dsPowerFacts.get(key);
    if (f === undefined) {
      f = { error: "could not be fetched" };
      const urls = /^http:\/\//i.test(sh.url) ? [String(sh.url).replace(/^http:/i, "https:"), sh.url] : [sh.url];
      for (const u of urls) {
        try {
          const resp = await W.fetch("/api/datasheet/pdf", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: u }) });
          if (!resp.ok) { f = { error: `could not be fetched (${resp.status})` }; continue; }
          const a = await nodeEngineDatasheet({ op: "power", mpn: sh.mpn, footprint: sh.footprint, pins: sh.pins }, new Uint8Array(await resp.arrayBuffer()));
          if (a && typeof (a as any).error !== "string") { f = a; break; }
          f = { error: a ? String((a as any).error) : "the reader did not start" };
        } catch (e) { f = { error: e instanceof Error ? e.message : String(e) }; }
      }
      dsPowerFacts.set(key, f);
    }
    if (f && typeof f.error !== "string") { for (const r of sh.refs || []) facts[r] = f; read.push((sh.refs || []).join(", ")); }
    else failed.push(`${(sh.refs || []).join(", ")}: ${f.error}`);
  };
  const queue = sheets.slice(0, 24);
  await Promise.all([0, 1, 2].map(async () => { for (let sh = queue.shift(); sh; sh = queue.shift()) await one(sh); }));
  return { facts, read, failed };
}
async function designInputsOf(sess: DocSession, doc: any, ed: any, request: Record<string, unknown>, datasheets = true): Promise<any | null> {
  if (!nodeEngineAvailable()) return null;
  const board = { pcb: engineBoardText(sess, doc), pro: ed && ed.proSettings ? ed.proSettings : null, dru: ed && ed.druText ? ed.druText : null };
  const first: any = await nodeEngineAnalysis(board, { kind: "design_inputs" });
  if (!first || typeof first.error === "string") return null;
  const ds = datasheets && Array.isArray(first.datasheets) && first.datasheets.length ? await datasheetPowerFacts(first.datasheets) : { facts: {}, read: [], failed: [] };
  const out: any = await nodeEngineAnalysis(board, { kind: "design_inputs", ...request, facts: ds.facts });
  if (!out || typeof out.error === "string") return null;
  out.datasheets_read = ds.read; if (ds.failed.length) out.datasheets_not_read = ds.failed;
  out.facts = ds.facts;
  return out;
}
/** The worked-out values the call left out, merged into its arguments; what was filled is listed for the answer. */
function fillArgs(a: any, d: any): any {
  if (!d || !d.filled) return null;
  const f = d.filled; const filled = f.auto_filled || {};
  for (const k of Object.keys(filled)) if (k !== "rate_from" && f[k] !== undefined && a[k] === undefined) a[k] = f[k];
  return { values: filled, datasheets_read: d.datasheets_read && d.datasheets_read.length ? d.datasheets_read : undefined, datasheets_not_read: d.datasheets_not_read, rate_from: filled.rate_from };
}

/**
 * simulate_power mode "thermal3d": the board and its parts solved in 3D (pcbnew/analysis/thermal_3d.cpp on the wasm
 * engine in this process, the code the desktop and the web dialog run).  The answer without its maps unless plot.
 */
async function thermal3dOf(sess: DocSession, doc: any, ed: any, a: any): Promise<Reply> {
  if (!nodeEngineAvailable()) throw new ToolError("The 3D thermal solver runs on the board engine, which this server does not have. Use mode \"thermal\" for the 2.5D map.");
  const rq: Record<string, unknown> = { kind: "thermal3d" };
  for (const k of ["powers", "rails", "limits", "heights", "packages", "die_fraction", "ambient_c", "airflow_ms", "airflow_dir", "orientation", "resolution", "bodies", "couple", "board_max_c",
    "heatsinks", "cold_plate", "clamps", "insulate", "sources", "coupling", "coupling_max", "section", "profile", "sweep", "cell", "plating"]) if (a[k] !== undefined) rq[k] = a[k];
  rq.maps = a.plot === true || a.map === true; rq.view = false;
  // the parts' power, limits and rail currents the call left out are worked out by the engine (FillAnalysisInputs),
  // with the parts' datasheets read first
  let auto: any;
  if (a.auto !== false) { const d = await designInputsOf(sess, doc, ed, { for: "thermal3d", ...rq }); if (d) { rq.facts = d.facts; auto = { values: d.filled && d.filled.auto_filled, datasheets_read: d.datasheets_read, datasheets_not_read: d.datasheets_not_read }; } }
  else rq.auto = false;
  const out = await nodeEngineAnalysis({ pcb: engineBoardText(sess, doc), pro: ed && ed.proSettings ? ed.proSettings : null, dru: ed && ed.druText ? ed.druText : null }, rq);
  if (!out) throw new ToolError("The board engine is not available on this server.");
  if (typeof out.error === "string") throw new ToolError(out.error);
  const result: any = Object.assign({ document: sess.entry.path }, out);
  delete result.auto_filled; if (auto && auto.values) result.auto_filled = auto;
  if (a.summary === true) { for (const k of ["maps", "coupling", "rails", "section", "profile"]) delete result[k]; if (Array.isArray(result.parts)) result.parts = result.parts.slice(0, typeof a.limit === "number" ? a.limit : 12); }
  else if (typeof a.limit === "number" && Array.isArray(result.parts)) result.parts = result.parts.slice(0, a.limit);
  return { result };
}

/**
 * simulate_power mode "point": one point of the board analysed through the stackup (pcbnew/analysis/point_probe.cpp
 * on the wasm engine in this process, the code the desktop's and the web's Point Analysis pane run): the item and net
 * there, the stackup and line, the DC voltage, drop and current, the copper's temperature, the signal path, a profile
 * along the net and the display rows.  Currents and powers left out come from the design and its datasheets (auto).
 */
async function pointProbeOf(sess: DocSession, doc: any, ed: any, a: any): Promise<Reply> {
  if (!nodeEngineAvailable()) throw new ToolError("Point analysis runs on the board engine, which this server does not have.");
  if (typeof a.x !== "number" || typeof a.y !== "number") throw new ToolError("mode \"point\" needs x and y, the point in mm (Y down) on the board.");
  const rq: Record<string, unknown> = { kind: "point_probe", x: a.x, y: a.y };
  for (const k of ["layer", "item", "net", "current", "analyses", "ambient_c", "loads", "source"]) if (a[k] !== undefined) rq[k] = a[k];
  rq.profile = a.profile !== false;
  let auto: any;
  if (a.auto !== false) { const { kind: _k, ...ask } = rq; const d = await designInputsOf(sess, doc, ed, { for: "point_probe", ...ask }); if (d) { rq.facts = d.facts; auto = { values: d.filled && d.filled.auto_filled, datasheets_read: d.datasheets_read, datasheets_not_read: d.datasheets_not_read }; } }
  else rq.auto = false;
  const out = await nodeEngineAnalysis({ pcb: engineBoardText(sess, doc), pro: ed && ed.proSettings ? ed.proSettings : null, dru: ed && ed.druText ? ed.druText : null }, rq);
  if (!out) throw new ToolError("The board engine is not available on this server.");
  if (typeof out.error === "string") throw new ToolError(out.error);
  const result: any = Object.assign({ document: sess.entry.path }, out);
  delete result.auto_filled; if (auto && auto.values && Object.keys(auto.values).length) result.auto_filled = auto;
  // the display rows repeat the structured blocks: a summary keeps the blocks, and the profile only as its ends
  if (a.summary === true) {
    delete result.values;
    if (result.profile && Array.isArray(result.profile.s_mm)) result.profile = { probe_s_mm: result.profile.probe_s_mm, samples: result.profile.s_mm.length, series: (result.profile.series || []).map((s: any) => ({ name: s.name, unit: s.unit, first: s.values && s.values[0], last: s.values && s.values[s.values.length - 1] })) };
  }
  return { result };
}

/** check_signal_integrity and simulate_power: sim/integrity-run.ts on the board as it stands (fills included). */
function integrityTool(which: "si" | "pi") {
  return async (req: Request): Promise<Reply> => {
    const p = needProject(req); const a = Object.assign({}, req.args || {}); delete a.project; delete a.document;
    return withDocument(req, (req.args && req.args.document) || "board", async (sess, doc, ed) => {
      if (doc.type !== "pcb") throw new ToolError(`${req.tool} works on a board; name the board document.`);
      if (which === "pi" && a.mode === "thermal3d") return thermal3dOf(sess, doc, ed, a);
      if (which === "pi" && a.mode === "point") return pointProbeOf(sess, doc, ed, a);
      if (which === "pi" && a.mode === "inputs") {
        const d = await designInputsOf(sess, doc, ed, {}, a.datasheets !== false);
        if (!d) throw new ToolError("The inputs are worked out on the board engine, which this server does not have.");
        delete d.facts; delete d.powers; delete d.limits; delete d.theta_jb;
        const lim = typeof a.limit === "number" ? a.limit : 40;
        if (Array.isArray(d.parts)) { d.more_parts = d.parts.length > lim ? d.parts.length - lim : undefined; d.parts = d.parts.slice(0, lim); }
        return { result: Object.assign({ document: sess.entry.path }, d) };
      }
      // the inputs the call left out, worked out from the design and the parts' datasheets ("auto": false: as given)
      let auto: any = null;
      const kind = which === "si" ? (a.mode === "ddr" ? "ddr_timing" : "") : a.mode === "thermal" ? "thermal" : a.mode === "ac" ? "pdn_ac" : "ir_drop";
      if (kind && a.auto !== false) {
        try {
          const ask: any = {}; for (const k of ["net", "powers", "rails", "limits", "theta_jb", "source", "loads", "current", "volts", "transient_a", "load", "family", "rate_mts", "controller", "memories"]) if (a[k] !== undefined) ask[k] = a[k];
          // a single-net DC drop with a current given shares it out as given
          if (kind === "ir_drop" && typeof a.current === "number") ask.loads = ask.loads || {};
          const d = await designInputsOf(sess, doc, ed, { for: kind, ...ask }, kind !== "ddr_timing");
          if (d) {
            // every supply net (no net named): each solved with its own source and loads
            if (kind === "ir_drop" && !a.net && Array.isArray(d.rails)) { a.__rails = d.rails; auto = { values: { loads: "per rail, from the parts on it" }, datasheets_read: d.datasheets_read, datasheets_not_read: d.datasheets_not_read }; }
            else auto = fillArgs(a, d);
          }
        } catch (e) { auto = { error: `the inputs could not be worked out: ${e instanceof Error ? e.message : String(e)}` }; }
      }
      try {
        if (which === "si" && ["waveform", "channel", "ddr"].includes(a.mode)) {
          // the project's IBIS, AMI and Touchstone files, for the pin models and the channel (read by name)
          const files: Record<string, string> = {}; let bytes = 0;
          for (const d of p.docs.filter((x: DocEntry) => /\.(ibs|ami|s\d+p)$/i.test(x.path)).slice(0, 24)) { try { const t = await readTextDocument(conn, d.docId); if (t !== null && (bytes += t.length) < 2e7) files[d.path] = t; } catch { /* left out */ } }
          a.__files = files;
        }
        const out: { result: any; svg?: string; svgs?: string[] } = which === "si" ? checkSignalIntegrity({ doc, setup: sess.file } as any, a) : simulatePower({ doc, setup: sess.file } as any, a);
        const result = shortSim(Object.assign({ document: sess.entry.path }, out.result), a);
        if (auto && (auto.error || (auto.values && Object.keys(auto.values).length))) result.auto_filled = auto;
        if (a.summary === true && a.plot !== true) { delete out.svg; delete out.svgs; if (result.map) delete result.map; }   // a summary is words; plot: true still draws the map
        return out.svgs && out.svgs.length ? { result, svgs: out.svgs } : out.svg ? { result, svg: out.svg } : { result };
      } catch (e) { if (e instanceof SiError || e instanceof IrError || e instanceof ThermalError || e instanceof TopologyError) throw new ToolError(e.message); throw e; }
    });
  };
}

async function undoChanges(req: Request): Promise<Reply> {
  const p = needProject(req); needWrite(req, p);
  const rec = req.args.__record as { docId: string; title: string; undo: UndoRecord & { rules?: any; domain?: string } };
  // a change one of the other domains' tools made is that domain's to take back
  const owner = rec.undo && rec.undo.domain ? DOMAIN_TOOLS.find((d) => d.domain === rec.undo.domain && d.undo) : undefined;
  if (owner) return owner.undo!(req);
  const entry = p.docs.find((d) => d.docId === rec.docId); if (!entry) throw new ToolError("The document of that change is no longer in the project.");
  return withDocument(req, entry.path, async (sess, doc) => {
    const k = K(); const blocked: string[] = [];
    for (const [id, was] of Object.entries(rec.undo.after || {})) {
      const it = doc.items.get(id);
      if (was === null) { if (it) blocked.push(`${it.ref || it.kind} was put back by someone since`); }
      else if (!it) blocked.push(`an item the change touched (${id.slice(0, 8)}) has been deleted since`);
      else if (k.serialize(it.node) !== was) blocked.push(`${it.ref || it.kind + " " + id.slice(0, 8)} has been edited since`);
      if (blocked.length >= 8) break;
    }
    const redo = req.tool === "redo_changes", word = redo ? "redone" : "undone";
    if (redo && doc.type === "pcb") requireSheetReview(req);
    if (blocked.length) throw new ToolError(`"${rec.title}" cannot be ${word} as a whole, because the design has moved on: ${blocked.join("; ")}. Nothing was changed. Make the correction as a new change instead.`);
    // what this call takes away is kept, so that the opposite tool can put it back
    let rulesNow: unknown;
    if (rec.undo.rules) {
      const pro = p.docs.find((d) => d.docType === "kicad_pro");
      if (pro) {
        const text = await projectFile(p, true); if (text) rulesNow = rulesBefore(text, proPaths(rec.undo.rules));
        const saved = await editProjectFile(conn, pro.docId, (j) => restoreRules(j, rec.undo.rules), "board rules"); proCache.set(pro.docId, { at: Date.now(), text: saved.text });
      }
    }
    // a set_constraints change: the rules file and the project file's net classes and minimums as they were
    const u: any = rec.undo; let druNow: unknown, proNow: unknown;
    if (u.dru) { const text = await readRulesDocument(conn, u.dru.docId).catch(() => ""); druNow = { docId: u.dru.docId, text }; await writeRulesDocument(conn, u.dru.docId, u.dru.text, "Constraints"); druCache.delete(u.dru.docId); }
    if (u.pro) {
      const pro = p.docs.find((d) => d.docType === "kicad_pro");
      if (pro) { proNow = proSections(await projectFile(p, true)); const saved = await editProjectFile(conn, pro.docId, (j) => restoreSections(j, u.pro), "Constraints"); proCache.set(pro.docId, { at: Date.now(), text: saved.text }); }
    }
    // an accepted MCAD proposal: the exchange baseline, sequence and inbox as they were (mcp/exchange-undo.ts)
    let mcadNow: unknown;
    if (u.mcad && typeof u.mcad === "object") {
      const pro = p.docs.find((d) => d.docType === "kicad_pro");
      if (pro) {
        const E = await import("./exchange-undo");
        const saved = await editProjectFile(conn, pro.docId, (j) => { mcadNow = E.restoreExchange(j, u.mcad); }, "MCAD exchange"); proCache.set(pro.docId, { at: Date.now(), text: saved.text });
      }
    }
    let back: UndoRecord = { inverse: [], after: {} };
    if (rec.undo.inverse && rec.undo.inverse.length) back = await sess.commit(rec.undo.inverse);
    return { result: { [word]: rec.title, document: entry.path, changes: (rec.undo.inverse || []).length, [redo ? "board_rules_set_again" : "board_rules_restored"]: rec.undo.rules ? true : undefined,
        [redo ? "mcad_baseline_set_again" : "mcad_baseline_restored"]: mcadNow ? true : undefined,
        note: redo ? "undo_changes takes it back again." : "redo_changes puts it back." },
      swap: Object.assign({}, back, rulesNow ? { rules: rulesNow } : {}, druNow ? { dru: druNow } : {}, proNow ? { pro: proNow } : {}, mcadNow ? { mcad: mcadNow } : {}) };
  });
}

// ---------------------------------------------------------------- run_python

declare const __dirname: string;
const PY_OUTPUT_MAX = 6000, PY_DEFAULT_S = 180, PY_MAX_S = 400;
/** The calls a script's kicad_harness makes, by the names the harness uses, and the tools that answer them. */
const HARNESS_CALLS: Record<string, string> = {
  overview: "get_design_overview", list_components: "list_components", get_component: "get_component", list_nets: "list_nets", get_geometry: "get_geometry", check_layout: "check_layout", review_design: "review_design",
  run_checks: "run_checks", get_board_info: "get_board_info", get_items: "get_items", find_datasheets: "find_datasheets", find_parts: "find_parts",
  get_library_part: "get_library_part", read_datasheet: "read_datasheet", highlight: "highlight", trace_net: "trace_net", simulate_em: "simulate_em",
  check_signal_integrity: "check_signal_integrity", simulate_power: "simulate_power", kicad_export: "kicad_export", drawings: "drawings", systems: "systems", harnesses: "harnesses", simulate: "simulate",
  releases: "releases", database_libraries: "database_libraries", requirements: "requirements", part_revisions: "part_revisions", design_blocks: "design_blocks", footprint_libraries: "footprint_libraries", pin_planning: "pin_planning",
  // board.fits(): fix_corners and the hand-via helpers lean on it; without it here they took every path as free (shorts at BGA balls)
  fits: "fits", hand_route: "hand_route",
};

interface ChangeRecord { docId: string; title: string; edits: string[]; undo: UndoRecord & { rules?: unknown } }

/** Several changes to one document as one: undone together, each item back to how it was before the first of them. */
function mergeRecords(title: string, recs: ChangeRecord[]): ChangeRecord[] {
  const byDoc = new Map<string, ChangeRecord[]>();
  for (const r of recs) { const l = byDoc.get(r.docId); if (l) l.push(r); else byDoc.set(r.docId, [r]); }
  const out: ChangeRecord[] = [];
  for (const [docId, list] of byDoc) {
    const after: Record<string, string | null> = {}; const first = new Map<string, any>(); let rules: unknown; const edits: string[] = [];
    for (const r of list) {
      // a record's inverse is in undo order; an item's state before the run is in the earliest record that touched it
      for (const c of r.undo.inverse) if (!first.has(c.id)) first.set(c.id, c);
      Object.assign(after, r.undo.after);
      if (rules === undefined && r.undo.rules) rules = r.undo.rules;
      for (const e of r.edits) if (edits.length < 200) edits.push(e);
    }
    const inverse: any[] = [];
    for (const [id, c] of first) {
      const here = after[id] !== null && after[id] !== undefined;
      if (c.kind === "REMOVED") { if (here) inverse.push(c); }                                   // made by the run: taken away again
      else inverse.push(Object.assign({}, c, { kind: here ? "MODIFIED" : "ADDED" }));              // there before: back as it was
    }
    for (const id of Object.keys(after)) if (!first.has(id)) delete after[id];
    out.push({ docId, title, edits, undo: Object.assign({ inverse, after }, rules ? { rules } : {}) });
  }
  return out;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6), tail = max - head;
  return `${text.slice(0, head)}\n... (${text.length - max} characters left out) ...\n${text.slice(text.length - tail)}`;
}

/**
 * Run a Python script that drives the design through kicad_harness.  The script runs in a locked-down process of
 * its own (web/domains/pcb/harness/sandbox.ts); each of its design calls comes back here and is run as the tool of that name,
 * so it reads the live document and its edits leave as ordinary ops, drawn step by step when `live`.
 */
async function runPython(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  if (typeof a.code !== "string" || !a.code.trim()) throw new ToolError("Give the script as `code`.");
  if (a.code.length > 200000) throw new ToolError("The script is too long (200,000 characters at most).");
  const runtime = String(process.env.KC_PYODIDE_DIR || ""); const fs = require("node:fs"), path = require("node:path");
  const program = path.join(__dirname, "harness-sandbox.js");
  if (!runtime || !fs.existsSync(path.join(runtime, "pyodide.asm.wasm")) || !fs.existsSync(program)) throw new ToolError("Python is not available on this server (its runtime is not built). The other tools work; use apply_changes instead.");
  const live = a.live !== false; const title = typeof a.title === "string" && a.title.trim() ? a.title.trim().slice(0, 120) : "Python script";
  const limit = Math.max(5, Math.min(PY_MAX_S, Number(a.timeout_s) || PY_DEFAULT_S)) * 1000;
  const records: ChangeRecord[] = []; let calls = 0;
  const sheetsMade: { docId: string; path: string }[] = []; scriptSheets = sheetsMade;
  /** The sub-sheet files of a run that is not kept (a dry run, a script that failed) leave the project with it. */
  const sheetsLeft: { document: string; why: string }[] = [];
  const dropSheets = async () => { scriptSheets = null; for (const m of sheetsMade.splice(0)) { staged.delete(m.docId); const why = await dropSheetFile(p, m.docId); if (why) { sheetsLeft.push({ document: m.path, why }); console.error("mcp host: sheet file not removed", m.path, why); } } };
  // Planned first, drawn after: while the script runs its edits stay in the host's copy of each document (it reads,
  // measures and checks them there), and the people watching see each document drawn once, live, at its final
  // places, when the script ends or calls project.publish().  plan: false sends each batch as it is made.
  // dry_run: the script runs on the host's copy only.  Nothing is drawn or stored; the answer is what the script
  // printed and how much it would change, so a design is tried, checked and corrected before anyone sees it.
  const dry = a.dry_run === true;
  const plan = dry || (live && a.plan !== false);
  const staged = new Map<string, { sess: DocSession; edits: string[] }>();
  const stage = (sess: DocSession) => { sess.beginStage(); if (!staged.has(sess.entry.docId)) staged.set(sess.entry.docId, { sess, edits: [] }); };
  const publish = async (): Promise<number> => {
    let n = 0; const alone = staged.size === 1;
    for (const [docId, st] of [...staged]) {
      staged.delete(docId);
      const undo = await st.sess.publishStage(live, alone);
      if (undo) { n += undo.inverse.length; records.push({ docId, title, edits: st.edits.slice(0, 200), undo }); }
    }
    return n;
  };
  const would: { document: string; items: number }[] = [];
  const drop = () => { for (const st of staged.values()) { const n = st.sess.dropStage(); if (n) would.push({ document: st.sess.entry.path, items: n }); } staged.clear(); };

  /** Items of a failed commit that could not be taken back (session.ts commit); the answer must say so. */
  let left = 0;
  const answer = async (tool: string, args: any): Promise<unknown> => {
    calls++; args = args || {};
    if (tool === "documents") return { project: p.name, documents: p.docs.filter(drawable).map((d) => ({ path: d.path, type: d.docType === "kicad_pcb" ? "board" : "schematic" })) };
    if (tool === "text") return withDocument(req, args.document, (sess, doc) => ({ document: sess.entry.path, text: sourceText(sess, doc) }));
    const sub: Request = Object.assign({}, req, { args });
    if (tool === "apply") {
      // a document the script has planned and not yet drawn is read as planned (a board synced from the sheet built two lines above)
      design.planned.doc = (id: string) => { const st = staged.get(id); return st ? st.sess.kdoc : null; };
      let r: any;
      try { r = await applyChanges(Object.assign(sub, { tool: "apply_changes", args: Object.assign({}, args, { title: args.title || title, dry_run: false }) }), live, plan ? stage : undefined); }
      catch (e) { const l = Number((e as any)?.left) || 0; if (l) left = l; throw e; }
      finally { design.planned.doc = null; }
      if (r.record) records.push(r.record as ChangeRecord);
      const res: any = r.result; const c = res && res.connectivity;
      const sheet = p.docs.find(d => d.path === res?.document && d.docType === "kicad_sch");
      if (sheet && res.changes && !req.pendingSheets?.includes(sheet.docId)) (req.pendingSheets ??= []).push(sheet.docId);
      if (res && res.staged) {
        const st = [...staged.values()].find((x) => x.sess.entry.path === res.document); if (st) for (const e of res.edits || []) if (st.edits.length < 200) st.edits.push(e);
        return Object.assign({}, res, { staged: undefined, connectivity: c && typeof c === "object" ? c.changed : undefined });
      }
      // the ids of the items this batch made, as the local workspace gives them: the harness takes a via or a text back by its id
      const added = r.record ? ((r.record as ChangeRecord).undo.inverse || []).filter((x: any) => x.kind === "REMOVED").map((x: any) => x.id).reverse() : [];
      return Object.assign({}, res, { added, connectivity: c && typeof c === "object" ? c.changed : undefined });
    }
    if (tool === "publish") return { drawn: dry ? 0 : await publish() };
    if (tool === "snapshot") return withDocument(req, "board", (sess, doc) => { const items: Record<string, string> = {}; for (const it of doc.items.values() as Iterable<any>) items[it.id] = W.KiCadCanvas.serialize(it.node); return { document: sess.entry.path, items }; });

    if (tool === "folded_view") return withDocument(req, "board", (sess, doc) => Object.assign({ document: sess.entry.path }, design.foldedPicture(doc, args)));
    if (tool === "render") return withDocument(req, args.document, (sess, doc) => ({ document: sess.entry.path, svg: renderPicture(doc, { ...(args.box ? { bbox: args.box, frame: false } : {}), ...(args.zones === false ? { zones: false } : {}), ...(Array.isArray(args.hide) ? { hidden: new Set(args.hide) } : {}), ...(args.copper_only ? { copperOnly: true, padNumbers: false } : {}) }) }));
    if (tool === "timing") return withDocument(req, "board", async (_sess, doc, ed) => ({ nets: W.PcbTools.timingVision.netTimings(doc, W.PcbTools.designSettings(ed.proSettings || null), ed.druText || null).map((t: any) => ({ net: t.net, state: t.state, value: t.value, unit: t.unit, min: t.min, max: t.max, margin: t.margin, rule: t.rule })) }));
    const name = HARNESS_CALLS[tool]; if (!name) throw new ToolError(`Unknown harness call ${tool}.`);
    sub.tool = name; const r = await TOOLS[name](sub);
    if ((name === "drawings" || name === "systems" || name === "harnesses") && r.result && typeof r.result === "object") return Object.assign({}, r.result, r.svg ? { svg: r.svg } : {}, r.svgs ? { svgs: r.svgs } : {});
    return name === "simulate_power" && r.svg && r.result && typeof r.result === "object" ? Object.assign({}, r.result, { svg: r.svg }) : r.result;
  };

  // Node 22.13 and later call the permission model --permission; before that it was --experimental-permission
  const permission = process.allowedNodeEnvironmentFlags && process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission";
  const flags = [permission, `--allow-fs-read=${runtime}`, `--allow-fs-read=${program}`, "--disallow-code-generation-from-strings", "--max-old-space-size=768", "--no-warnings"];
  const child = require("node:child_process").spawn(process.execPath, [...flags, program, runtime.replace(/\/*$/, "/")], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
  let errText = "";
  child.stderr.on("data", (d: any) => { if (errText.length < 4000) errText += String(d); });
  const started = Date.now();
  let chain: Promise<void> = Promise.resolve();
  const done: any = await new Promise((resolve) => {
    let settled = false;
    const finish = (v: any) => { if (settled) return; settled = true; clearTimeout(timer); try { child.kill("SIGKILL"); } catch { /* gone */ } resolve(v); };
    const timer = setTimeout(() => finish({ ok: false, error: `The script ran past its time limit of ${Math.round(limit / 1000)} s and was stopped.`, output: "" }), limit);
    const rl2 = require("node:readline").createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl2.on("line", (line: string) => {
      let msg: any; try { msg = JSON.parse(line); } catch { return; }
      if (msg && msg.done) { chain.then(() => finish(msg)); return; }
      if (!msg || typeof msg.call !== "string") return;
      chain = chain.then(async () => {
        if (settled) return; let out: any;
        try { out = { ok: true, result: await answer(msg.call, msg.args) }; }
        catch (e) { if (!(e instanceof ToolError)) console.error("mcp host: harness call failed", msg.call, e); out = { ok: false, error: e instanceof ToolError ? plain(e.message) : `The call failed: ${e instanceof Error ? e.message : String(e)}` }; }
        if (!settled) { try { child.stdin.write(JSON.stringify(out) + "\n"); } catch { /* the script is gone */ } }
      });
    });
    child.on("error", (e: any) => finish({ ok: false, error: `Python could not be started (${e && e.message}).`, output: "" }));
    child.on("exit", () => chain.then(() => finish({ ok: false, error: "The Python runtime stopped before the script finished" + (errText.trim() ? `: ${errText.trim().split("\n").slice(-2).join(" ")}` : "."), output: "" })));
    child.stdin.on("error", () => undefined);
    child.stdin.write(JSON.stringify({ code: a.code, dry }) + "\n");
  });

  // A script stopped at its time limit can have one call still at work (a route being drawn).  What that call does
  // is part of the script: it is waited for, so that it is taken back with the rest and not left behind unreported.
  try { await chain; } catch { /* each call answers its own error */ }
  if (done.ok && dry) {
    drop(); await dropSheets(); design.forgetDocs();
    // what could not be staged (the board's layer set-up, its rules in the project file) was applied: take it back
    let clean = true;
    try {
      for (const rec of mergeRecords(title, records).reverse()) {
        const entry = p.docs.find((d) => d.docId === rec.docId); if (!entry) continue;
        if (rec.undo.rules) { const pro = p.docs.find((d) => d.docType === "kicad_pro"); if (pro) { const saved = await editProjectFile(conn, pro.docId, (j) => restoreRules(j, rec.undo.rules as any), "board rules"); proCache.set(pro.docId, { at: Date.now(), text: saved.text }); } }
        if (rec.undo.inverse.length) await withDocument(req, entry.path, (sess) => sess.commit(rec.undo.inverse));
      }
    } catch (e) { clean = false; console.error("mcp host: dry run not taken back", e); }
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    return { result: { ok: true, dry_run: true, output: clip(String(done.output || "").trim(), PY_OUTPUT_MAX) || undefined, result: done.result, refused: Array.isArray(done.refused) && done.refused.length ? done.refused : undefined,
      notes: Array.isArray(done.notes) && done.notes.length ? done.notes : undefined, would_change: would,
      sheet_files_left: sheetsLeft.length ? sheetsLeft : undefined,
      design: clean ? "Dry run: nothing was changed and nobody saw it. When the output shows no errors and nothing refused, run the same script again without dry_run; it is then drawn once." : "Dry run, but the board set-up it changed could not all be taken back; read the design before going on.", calls, seconds } };
  }
  if (done.ok) {
    try { await publish(); }
    catch (e) { drop(); left = Number((e as any)?.left) || 0; Object.assign(done, { ok: false, error: `The finished drawing could not be sent: ${e instanceof Error ? plain(e.message) : String(e)}` }); }
  } else drop();
  if (!done.ok && a.keep_on_error !== true) await dropSheets();
  scriptSheets = null;
  design.forgetDocs();   // what was read of a document before the script drew on it is not kept for the next call
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  const output = clip(String(done.output || "").trim(), PY_OUTPUT_MAX) || undefined;
  const notes = Array.isArray(done.notes) && done.notes.length ? done.notes : undefined;
  if (!done.ok) {
    // a script that failed part way leaves nothing behind unless it was told to keep what it had done
    let kept = records.length > 0; let rolled: string | undefined;
    if (records.length && a.keep_on_error !== true) {
      try {
        for (const rec of mergeRecords(title, records).reverse()) {
          const entry = p.docs.find((d) => d.docId === rec.docId); if (!entry) continue;
          if (rec.undo.rules) { const pro = p.docs.find((d) => d.docType === "kicad_pro"); if (pro) { const saved = await editProjectFile(conn, pro.docId, (j) => restoreRules(j, rec.undo.rules as any), "board rules"); proCache.set(pro.docId, { at: Date.now(), text: saved.text }); } }
          if (rec.undo.inverse.length) await withDocument(req, entry.path, (sess) => sess.commit(rec.undo.inverse));
        }
        kept = false; rolled = "The edits the script had made before it failed were taken back: the design is as it was.";
      } catch (e) { console.error("mcp host: script edits not taken back", e); rolled = "The edits the script had made before it failed could not all be taken back; read the design before going on."; }
    }
    const where = typeof done.line === "number" ? ` (line ${done.line} of the script)` : "";
    // never "Nothing was changed" over a drawing that could not all be taken back
    const stuck = left > 0 ? `${left} item${left === 1 ? "" : "s"} the script had drawn could not be taken back and ${left === 1 ? "is" : "are"} still in the document; read the design before going on.`
      : left < 0 ? "Part of what the script drew may still be in the document (the server could not be read again); read the design before going on." : "";
    const res = { ok: false, error: `${done.error || "The script failed."}${where}`, output, notes, design: [rolled, stuck].filter(Boolean).join(" ") || (kept ? "The edits made before the failure were kept (keep_on_error)." : "Nothing was changed."), sheet_files_left: sheetsLeft.length ? sheetsLeft : undefined, seconds };
    return kept ? { result: res, records: mergeRecords(title, records) } : { result: res };
  }
  const merged = mergeRecords(title, records);
  const result = { ok: true, output, result: done.result, notes, changed: merged.map((r) => ({ document: (p.docs.find((d) => d.docId === r.docId) || { path: r.docId }).path, items: r.undo.inverse.length })), calls, seconds };
  return merged.length ? { result, records: merged } : { result };
}

// ---------------------------------------------------------------- reading as text and as a picture

const HEADER = ["version", "generator", "generator_version", "general", "paper", "layers", "setup", "uuid", "title_block"];
/** The document in KiCad's own format, as it stands now: the stored file's header with the live items. */
/**
 * The header of the stored file with what has changed since it was stored: the board sections (layer count, stackup,
 * thickness) and the page (Page Settings: paper and title block, which edits carry as document settings and the
 * document keeps as doc.paper / doc.titleBlock).  Without this, read_document and the engine read the page the file
 * had when it was last folded, not the one get_design_overview and render_view show.
 */
function liveHeader(k: any, base: any[], doc: any): any[] {
  const out: any[] = []; const bs = doc.boardSetup || {}; const r4 = (v: number): string => String(Math.round(Number(v) * 1e4) / 1e4);
  const paperNode = (): any => { const p = String(doc.paper || "A4"); const t = p === "User" && Array.isArray(doc.page) ? `(paper "User" ${r4(doc.page[0])} ${r4(doc.page[1])})` : `(paper "${p}"${doc.portrait ? " portrait" : ""})`; return k.parse(t); };
  const tb = doc.titleBlock && typeof doc.titleBlock === "object" ? doc.titleBlock : null;
  const tbNode = (): any => {
    const parts: string[] = [];
    for (const key of ["title", "date", "rev", "company"]) if (tb[key]) parts.push(`(${key} ${JSON.stringify(String(tb[key]))})`);
    for (let n = 1; n <= 9; n++) if (tb["comment" + n]) parts.push(`(comment ${n} ${JSON.stringify(String(tb["comment" + n]))})`);
    return parts.length ? k.parse(`(title_block ${parts.join(" ")})`) : null;
  };
  let paperDone = false, tbDone = false;
  for (const n of base.slice(1)) {
    if (!Array.isArray(n) || !HEADER.includes(n[0])) continue;
    if (n[0] === "paper" && doc.paper) { out.push(paperNode()); paperDone = true; continue; }
    if (n[0] === "title_block" && tb) { const t = tbNode(); if (t) out.push(t); tbDone = true; continue; }
    out.push((n[0] === "general" || n[0] === "layers" || n[0] === "setup") && bs[n[0]] ? bs[n[0]] : n);
  }
  // a page or title block the stored file did not have yet goes where KiCad writes it: after the uuid (or the generator lines)
  const at = (): number => { const i = out.findIndex((n) => Array.isArray(n) && (n[0] === "general" || n[0] === "layers" || n[0] === "setup")); return i < 0 ? out.length : i; };
  if (!paperDone && doc.paper) out.splice(at(), 0, paperNode());
  if (!tbDone && tb) { const t = tbNode(); if (t) { const pi = out.findIndex((n) => Array.isArray(n) && n[0] === "paper"); out.splice(pi < 0 ? at() : pi + 1, 0, t); } }
  return out;
}

function sourceText(sess: DocSession, doc: any): string {
  const k = K(); const base = k.parse(sess.file); const out: any[] = [base[0], ...liveHeader(k, base, doc)];
  if (doc.type === "sch") out.push(["lib_symbols", ...doc.lib.values()]);
  for (const it of doc.items.values()) out.push(it.node);
  if (doc.type === "sch") { const si = base.find((n: any) => Array.isArray(n) && n[0] === "sheet_instances"); if (si) out.push(si); }
  return k.serialize(out) + "\n";
}

async function readDocument(req: Request): Promise<Reply> {
  const a = req.args || {};
  return withDocument(req, a.document, (sess, doc) => {
    const text = sourceText(sess, doc); const offset = Math.max(0, Math.floor(Number(a.offset) || 0)); const max = Math.min(100000, Math.max(1000, Math.floor(Number(a.max_chars) || 40000)));
    const part = text.slice(offset, offset + max); const next = offset + part.length;
    return { result: { document: sess.entry.path, format: doc.type === "sch" ? "kicad_sch" : "kicad_pcb", total_chars: text.length, offset, text: part,
      next_offset: next < text.length ? next : undefined,
      note: next < text.length ? `Cut at ${max} characters; call again with offset ${next} for more. get_items with a filter is usually the better way to read part of a design.` : undefined } };
  });
}

async function renderView(req: Request): Promise<Reply> {
  const a = req.args || {};
  return withDocument(req, a.document, async (sess, doc) => {
    if (a.view === "folded") {   // the rigid-flex board folded at its bends, with its 3D body collisions
      if (doc.type !== "pcb") throw new ToolError("view folded is the board's.");
      const f = design.foldedPicture(doc, { yaw: typeof a.yaw === "number" ? a.yaw : undefined, pitch: typeof a.pitch === "number" ? a.pitch : undefined, width: typeof a.width_px === "number" ? a.width_px : undefined });
      return { svg: f.svg, result: { document: sess.entry.path, view: "folded", bends: f.bends, collisions: f.clashes.slice(0, 30).map((c) => c.text), warnings: f.warnings.length ? f.warnings : undefined,
        note: "Orthographic view of the board folded at its bend areas (the largest rigid piece stays flat); parts in red run into another part or the board. yaw and pitch turn the view (degrees)." } };
    }
    const k = K(); const opts: any = {}; let box: number[] | null = null; const em: Emphasis = {}; const result: any = { document: sess.entry.path };
    const pad = (b: number[]) => { const m = Math.max(doc.type === "sch" ? 12 : 4, 0.25 * Math.max(b[2] - b[0], b[3] - b[1])); return [b[0] - m, b[1] - m, b[2] + m, b[3] + m]; };
    if (Array.isArray(a.area) && a.area.length === 4 && a.area.every((v: unknown) => typeof v === "number" && isFinite(v as number))) box = [Math.min(a.area[0], a.area[2]), Math.min(a.area[1], a.area[3]), Math.max(a.area[0], a.area[2]), Math.max(a.area[1], a.area[3])];
    // parts, nets and items: the picture is cropped to them (unless an area says otherwise) and can make them stand out
    const scoped = (Array.isArray(a.refs) && a.refs.length) || (Array.isArray(a.nets) && a.nets.length) || (Array.isArray(a.ids) && a.ids.length);
    if (scoped) {
      const t = resolveTargets(doc, { refs: a.refs, nets: a.nets, ids: a.ids });
      if (!t.box) throw new ToolError(`Not on ${sess.entry.path}: ${t.missing.join(", ")}.`);
      if (t.missing.length) result.not_on_this_document = t.missing;
      if (!box) box = pad(t.box);
      const nets = Array.isArray(a.nets) && a.nets.length > 0;
      if (a.emphasize === undefined ? nets : a.emphasize === true) { em.dim = true; em.ids = new Set(t.ids); em.boxes = t.boxes.slice(0, 400); if (doc.type === "sch") em.segs = t.segs.slice(0, 600); result.emphasized = t.what; }
    }
    // what a person in the document is looking at, with their selection outlined and their cursor
    if (typeof a.view_of === "string" && a.view_of.trim()) {
      await settle(sess); const p = findPerson(sess, a.view_of);
      if (!p) { const here = Array.from(sess.peers.values()).filter((q) => q.user && q.user.client !== "mcp").map((q) => q.user.name || q.user.login); throw new ToolError(here.length ? `${a.view_of} does not have ${sess.entry.path} open. In it now: ${here.join(", ")}.` : `Nobody else has ${sess.entry.path} open right now, so there is no view to show.`); }
      const st = p.state || {}, IU = sess.IU, color = (p.user && p.user.color) || "#4477ee", name = p.user.name || p.user.login || "peer";
      if (!box && Array.isArray(st.viewport) && st.viewport.length >= 4 && st.viewport[2] > 0) box = [st.viewport[0] / IU, st.viewport[1] / IU, (st.viewport[0] + st.viewport[2]) / IU, (st.viewport[1] + st.viewport[3]) / IU];
      const sel: string[] = Array.isArray(st.selection) ? st.selection : []; em.boxes = em.boxes || [];
      for (const id of sel) { const b = doc.items.get(id)?.bbox; if (b) em.boxes.push([b[0], b[1], b[2], b[3], color]); }
      if (Array.isArray(st.cursor)) em.tags = [{ x: st.cursor[0] / IU, y: st.cursor[1] / IU, label: name, color }];
      if (typeof st.turn === "number" && isFinite(st.turn) && st.turn && typeof a.rotate !== "number") a.rotate = st.turn;   // their view is turned (View > Rotate View)
      result.view_of = name; result.their_selection = sel.length ? sel.map((id) => doc.items.get(id)).filter(Boolean).slice(0, 30).map((it: any) => it.ref || `${it.kind} ${it.id}`) : "nothing selected";
    }
    if (box) { if (box[2] - box[0] < 0.5 || box[3] - box[1] < 0.5) throw new ToolError("The area is too small to draw; give at least half a millimetre each way."); opts.bbox = box; opts.margin = 0; }
    if (doc.type === "pcb" && Array.isArray(a.layers) && a.layers.length) {
      const all: any[] = k.layerList(doc); const want = new Set(a.layers.map((l: unknown) => String(l).toLowerCase()));
      const unknown = Array.from(want).filter((w) => !all.some((l) => String(l.name).toLowerCase() === w));
      if (unknown.length) throw new ToolError(`Not layers of this board: ${unknown.join(", ")}. It has: ${all.map((l) => l.name).join(", ")}.`);
      opts.hidden = new Set(all.filter((l) => !want.has(String(l.name).toLowerCase())).map((l) => l.key));
    } else if (doc.type === "pcb") opts.hidden = new Set(Array.from(k.PCB_HIDDEN_DEFAULT || []));
    // the findings of the rules check, numbered on the picture in the order run_checks lists them
    if (a.violations === true) {
      const res: any = await design.runChecks({}); const rows: any[] = res.violations || []; const inBox = (m: any) => !box || (m.x >= box[0] && m.x <= box[2] && m.y >= box[1] && m.y <= box[3]);
      em.marks = []; const listed: any[] = [];
      rows.forEach((m, i) => { if (typeof m.x !== "number" || typeof m.y !== "number" || !inBox(m) || em.marks!.length >= 60) return; em.marks!.push({ x: m.x, y: m.y, label: String(i + 1), color: m.severity === "error" ? "#FF2A2A" : "#FFB000" }); listed.push({ n: i + 1, severity: m.severity, message: m.message, x: m.x, y: m.y, refs: m.refs && m.refs.length ? m.refs : undefined }); });
      result.violations = listed; result.violations_total = rows.length;
    }
    if (em.dim || (em.boxes && em.boxes.length) || (em.marks && em.marks.length) || (em.tags && em.tags.length)) opts.emphasis = em;
    let svg: string = renderPicture(doc, opts);
    const vb = /viewBox="([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+)"/.exec(svg);
    result.shown_mm = vb ? [Number(vb[1]), Number(vb[2]), Number(vb[1]) + Number(vb[3]), Number(vb[2]) + Number(vb[4])].map(r3) : box;
    result.note = "Coordinates in the image run from the top left of shown_mm, x to the right and y down, in millimetres.";
    // rotate: the board drawn turned, as View > Rotate View shows it (the design does not change)
    const turn = typeof a.rotate === "number" && isFinite(a.rotate) ? ((a.rotate % 360) + 360) % 360 : 0;
    if (turn && doc.type === "pcb") {
      svg = turnSvg(svg, turn, opts.background === undefined ? PCB_PICTURE_BG : opts.background);
      const sm = result.shown_mm as number[] | undefined;
      result.rotated = turn;
      result.note = `The picture is the area shown_mm turned ${r3(turn)} degrees counter-clockwise about its centre${sm ? ` (${r3((sm[0] + sm[2]) / 2)}, ${r3((sm[1] + sm[3]) / 2)})` : ""}, as View > Rotate View draws it; design coordinates are still millimetres with y down, before the turn.`;
    } else if (turn) throw new ToolError("rotate is for the board: a schematic sheet is not turned.");
    return { svg, result };
  });
}

/**
 * compare_versions: what changed in a document between a saved version (a named checkpoint, or any point of the
 * version history) and now, as the Compare window lists it, with a picture of the changed area: the document as
 * it is now with each change boxed in its colour, and on request the older version beside it.
 */
async function compareVersions(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  // a part studio or an assembly is compared by its own domain (web/domains/assembly/history/mcp.ts)
  const cad = DOMAIN_TOOLS.map((d) => d.tools.cad_compare_versions).find(Boolean);
  if (cad && typeof a.document === "string" && /\.(jasm|jpart)$/i.test(a.document.trim())) return (await cad(req as any)) as Reply;
  const rows: any[] = (await api(`/api/projects/${p.projectId}/versions`)).versions || [];
  return withDocument(req, a.document, async (sess, doc) => {
    const mine = rows.map((v) => ({ v, d: (v.docs || []).find((x: any) => x.docId === sess.entry.docId) })).filter((x) => x.d);
    const names = () => mine.filter((x) => x.v.name).slice(0, 12).map((x) => x.v.name);
    if (!mine.length) throw new ToolError(`${sess.entry.path} has no saved version to compare with yet. create_checkpoint saves one.`);
    let pick = mine[0];
    if (typeof a.with === "string" && a.with.trim() && !/^(last|latest|previous)$/i.test(a.with.trim())) {
      const q = a.with.trim().toLowerCase();
      const hit = mine.find((x) => String(x.v.name || "").toLowerCase() === q) || mine.find((x) => String(x.v.id) === q) || mine.find((x) => String(x.v.name || "").toLowerCase().includes(q));
      if (!hit) throw new ToolError(`There is no checkpoint "${a.with}" of ${sess.entry.path}. The named ones are: ${names().join(", ") || "(none)"}.`);
      pick = hit;
    } else if (/^(last|latest|previous)$/i.test(String(a.with || "").trim()) || a.with === undefined) {
      // the newest saved version that differs from now: the one a person means by "since the last checkpoint"
      pick = mine.find((x) => x.v.name) || mine[0];
    }
    const k = K(); const j = await api(`/api/docs/${sess.entry.docId}/at/${pick.d.seq}`);
    let old: any; try { old = k.parseDoc(j.file, sess.entry.docType); } catch { throw new ToolError("That version could not be read."); }
    for (const op of j.ops || []) for (const c of op.changes || []) { try { k.applyChange(old, c, sess.IU); } catch { /* an edit that does not replay leaves the item as the snapshot had it */ } }
    k.computeBBox(old);
    const diff = diffDocs(k, old, doc); const cap = Math.max(5, Math.min(200, Number(a.limit) || 60));
    const result: any = { document: sess.entry.path, compared_with: pick.v.name || `version of ${pick.v.createdAt}`, saved: pick.v.createdAt, by: pick.v.author || undefined,
      added: diff.counts.added, removed: diff.counts.removed, modified: diff.counts.modified,
      changes: diff.changes.slice(0, cap).map((c) => ({ change: c.category, what: c.label, detail: c.detail || undefined, ref: c.ref, net: c.net, box: c.bbox ? c.bbox.map(r3) : undefined })),
      truncated: diff.changes.length > cap ? `showing ${cap} of ${diff.changes.length}; raise limit or give an area` : undefined };
    if (!diff.changes.length) { result.note = "Nothing differs: the document is as that version left it."; return { result }; }
    if (a.picture === false) return { result };
    let box: number[] | null = Array.isArray(a.area) && a.area.length === 4 ? [Math.min(a.area[0], a.area[2]), Math.min(a.area[1], a.area[3]), Math.max(a.area[0], a.area[2]), Math.max(a.area[1], a.area[3])] : null;
    if (!box) { for (const c of diff.changes) { const b = c.bbox; if (b) box = box ? [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])] : b.slice(); }
      if (box) { const m = Math.max(doc.type === "sch" ? 8 : 3, 0.15 * Math.max(box[2] - box[0], box[3] - box[1])); box = [box[0] - m, box[1] - m, box[2] + m, box[3] + m]; } }
    const COLORS = { added: "#22C55E", removed: "#EF4444", modified: "#F59E0B" };
    const boxes = (cats: string[]) => diff.changes.filter((c) => c.bbox && cats.includes(c.category)).slice(0, 300).map((c) => [...(c.bbox as number[]), COLORS[c.category]]);
    const hidden = doc.type === "pcb" ? new Set(Array.from(k.PCB_HIDDEN_DEFAULT || [])) : undefined;
    const opts = (cats: string[]) => Object.assign({ hidden, emphasis: { boxes: boxes(cats) } }, box ? { bbox: box, margin: 0 } : {});
    sheetContext(old, sess.entry, p, await projectFile(p));
    const after = renderPicture(doc, opts(["added", "modified", "removed"]));
    result.picture = "The document as it is now. Green boxes: added. Amber: changed or moved. Red: where something was removed.";
    if (a.side_by_side === true) { result.picture = "Two pictures of the same area: first the saved version (red: removed since, amber: changed), then now (green: added, amber: changed)."; return { svgs: [renderPicture(old, opts(["removed", "modified"])), renderPicture(doc, opts(["added", "modified"]))], result }; }
    return { svg: after, result };
  });
}

/** run_checks library_drift: every symbol (schematic, all sheets) or footprint (board) against its library. */
async function libraryDriftReport(p: any, sess: any, doc: any): Promise<unknown> {
  const docs = p.docs as { docId: string; path: string }[];
  let rows: Drift.DriftRow[];
  try {
    if (doc.type === "sch") {
      const all = [doc];
      for (const d of p.docs.filter((x: any) => x.docType === "kicad_sch" && x.docId !== sess.entry.docId).slice(0, 60)) { try { all.push(await session(d).current()); } catch { /* a sheet that will not open is left out */ } }
      const syms = Drift.driftSymbolsOf(all);
      const look = await lookupLibraryItems({ symbols: syms.map((x) => String((x.node.find((c) => Array.isArray(c) && c[0] === "lib_id") as SNode | undefined || [])[1] || "")).filter(Boolean), footprints: [] }, docs);
      let parity = parityOf({}); try { parity = parityOf(((JSON.parse(await projectFile(p) || "{}") || {}).schematic) || {}); } catch { /* defaults */ }
      rows = Drift.symbolDrift(syms, look.symbols, parity);
    } else {
      const fps = Drift.driftFootprintsOf(doc);
      const look = await lookupLibraryItems({ symbols: [], footprints: fps.map((f) => String(f.node[1] || "")).filter((id) => id.includes(":")) }, docs);
      rows = Drift.footprintDrift(fps, look.footprints, (x, y) => W.PcbTools.footprintDiffLines(x, y, true));
    }
  } catch (e) { return { error: `The libraries could not be read (${String((e as Error).message || e).slice(0, 120)}).` }; }
  const bad = rows.filter((r) => r.status !== "same");
  return { summary: Drift.driftSummary(rows), items: bad.slice(0, 200).map((r) => ({ id: r.id, kind: r.kind, status: r.status, refs: r.refs, differences: r.lines })), truncated: bad.length > 200 || undefined,
    note: bad.length ? `Update them with Tools > Update ${doc.type === "sch" ? "Symbols" : "Footprints"} from Library in the editor, or leave a deliberate local change as it is.` : "Every item matches its library." };
}

/** get_bom: the bill of materials of the whole schematic (or of the board), priced and checked for stock. */
async function bomTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  // a cable harness's BOM (web/domains/pcb/system): connectors, terminals, cable and wire by length
  if (a.harness !== undefined) return { result: await harnessBomLines(p as any, a.harness, systemDeps(req)) };
  const name = a.document || (rootSchematic(p) || p.docs.find((d) => d.docType === "kicad_pcb") || { path: "" }).path;
  const entry = findDocument(p, name); const others: { name: string; doc: any }[] = [];
  // a schematic's parts are spread over its sheets: the other sheets are read as well
  if (entry.docType === "kicad_sch") for (const d of p.docs.filter((x) => x.docType === "kicad_sch" && x.docId !== entry.docId).slice(0, 40)) { try { others.push({ name: d.path, doc: await session(d).current() }); } catch { /* a sheet that will not open is left out */ } }
  return withDocument(req, entry.path, async (sess, doc, ed) => {
    // a design variant's BOM: each part as that variant shows it (its DNP, Exclude from BOM and field overrides)
    const reg = (() => { try { return [...VM.variantRegistry(JSON.parse(ed.proSettings || "{}")).keys()]; } catch { return []; } })();
    const v = typeof a.variant === "string" && a.variant && !VM.isDefaultVariant(a.variant) ? a.variant : "";
    if (v && !reg.includes(v)) throw new ToolError(`There is no design variant "${v}"${reg.length ? ` (the project has ${reg.join(", ")})` : " in this project"}.`);
    // compare_with: how that variant builds the design differently from `variant` (or the default)
    if (typeof a.compare_with === "string") {
      const w = VM.isDefaultVariant(a.compare_with) ? "" : a.compare_with;
      if (w && !reg.includes(w)) throw new ToolError(`There is no design variant "${w}"${reg.length ? ` (the project has ${reg.join(", ")})` : " in this project"}.`);
      const all = [doc, ...others.map((o) => o.doc)];
      const pick = (kind: string) => all.flatMap((d: any) => [...(d.items as Map<string, any>).values()].filter((it) => it.kind === kind).map((it) => it.node));
      const rows = VM.variantDiff(pick("symbol"), pick("footprint"), v, w, typeof doc.version === "number" ? doc.version : null);
      return { result: { document: sess.entry.path, variant: v || VM.DEFAULT_VARIANT_NAME, compare_with: w || VM.DEFAULT_VARIANT_NAME, variants: reg, parts_differing: rows.length, differences: rows.slice(0, 500), truncated: rows.length > 500 || undefined } };
    }
    const view = (d: any) => {
      if (!v) return d; const items = new Map();
      for (const [id, it] of d.items as Map<string, any>) items.set(id, it.kind === "symbol" ? Object.assign({}, it, { node: VM.symbolViewForVariant(it.node, v, null, d.version) }) : it.kind === "footprint" ? Object.assign({}, it, { node: VM.footprintViewForVariant(it.node, v) }) : it);
      return Object.assign(Object.create(d), { items });
    };
    const bom = await getBom(K(), view(doc), others.map((o) => ({ name: o.name, doc: view(o.doc) })), a, (path) => api(path), (path, body) => post(path, body)) as object;
    return { result: Object.assign({ document: sess.entry.path, variant: v || undefined, variants: reg.length ? reg : undefined }, bom) };
  });
}

/** What the drawings tool needs of this host: the board as the fabrication writers take it, and the server. */
function drawingDeps(req: Request): DrawingDeps {
  const p = needProject(req);
  return {
    conn: () => conn, site: req.args && req.args.__site ? String(req.args.__site) : conn.base,
    boardContext: () => withDocument(req, "board", async (sess, doc) => {
      let rigidFlex: unknown = null, embedded: unknown = undefined; try { const pro = await projectFile(p); rigidFlex = W.PcbTools.rigidFlex ? W.PcbTools.rigidFlex.rigidFlexModel(doc, pro) : null; embedded = W.PcbTools.embedded ? W.PcbTools.embedded.embeddedModel(doc, pro) : undefined; } catch { rigidFlex = null; }
      return { doc, setup: sess.file, projectName: p.name, rigidFlex, embedded };
    }),
    store: async (name, data) => {
      const r = await W.fetch(`/api/projects/${p.projectId}/exports?name=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: data });
      if (!r.ok) throw new ToolError("The PDF was written but could not be stored on the server. Try again."); return r.json();
    },
    // a drawing of a part studio or an assembly: the model as this host builds it (mechanical/mcp/drawing-model.ts)
    model: async (entry) => {
      const M = await import("../../mechanical/mcp/drawing-model");
      const bomTool = DOMAIN_TOOLS.map((d) => d.tools.cad_get_bom).find(Boolean);
      return (await M.drawingModelFor(req as any, entry, { bom: bomTool ? async (e) => (((await bomTool({ ...(req as any), tool: "cad_get_bom", args: { document: e.path } })).result as any).rows || []) : undefined })) as any;
    },
    create: async (path, text) => {
      // a drawing of a part studio or an assembly is a document type of its own (.jmdw, drawing/mech/format.ts)
      const docType = /\.jmdw$/i.test(path) ? "model_drawing" : "drawing";
      const made = await post(`/api/projects/${p.projectId}/docs`, { path, docType });
      await api(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: text });
      return { docId: made.docId, path: made.path || path, docType: made.docType || docType };
    },
  };
}
const drawingsCall = (req: Request): Promise<Reply> => drawingsTool(req as any, drawingDeps(req));

/** What the systems and harnesses tools need of this host: each board as it is now, and the server. */
function systemDeps(req: Request): SystemDeps {
  const p = needProject(req); const d = drawingDeps(req);
  return {
    conn: d.conn, site: d.site, store: d.store,
    boardFacts: async (e) => { const doc = await session(e as DocEntry).current(); return doc ? systemBoard(doc, e.path.replace(/^.*\//, "").replace(/\.kicad_pcb$/i, "")) : null; },
    create: async (path, text, docType) => {
      const made = await post(`/api/projects/${p.projectId}/docs`, { path, docType });
      await api(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: text });
      return { docId: made.docId, path: made.path || path, docType: made.docType || docType };
    },
  };
}
const systemsCall = (req: Request): Promise<Reply> => systemsTool(req as any, systemDeps(req)) as Promise<Reply>;
const harnessesCall = (req: Request): Promise<Reply> => harnessesTool(req as any, systemDeps(req)) as Promise<Reply>;

/**
 * export_fab: the fabrication package of the board (Gerbers, drill files, BOM and placement, as the fabricator
 * named by the preset takes them), built by the editor's own writers, stored with the project and handed back as
 * a link the person downloads.  The rules check is run first and its result reported with the files: a package
 * of a board with open connections or errors is still made, and says so.
 */
async function exportFab(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  return withDocument(req, "board", async (sess, doc, ed) => {
    const preset = ["jlcpcb", "pcbway", "kicad"].includes(a.preset) ? a.preset : "jlcpcb";
    const checks: any = await design.runChecks({}); const P = W.PcbTools;
    let open = 0; try { for (const n of P.netlist(doc).nets.values()) open += n.unconnected || 0; } catch { /* reported by the checks */ }
    let rigidFlex: unknown = null, embedded: unknown = undefined; try { const pro = await projectFile(p); rigidFlex = P.rigidFlex ? P.rigidFlex.rigidFlexModel(doc, pro) : null; embedded = P.embedded ? P.embedded.embeddedModel(doc, pro) : undefined; } catch { rigidFlex = null; }
    let ctx: any = { doc, setup: sess.file, projectName: p.name, rigidFlex, embedded };
    // panel: the package is made of the panel (Panelize, pcbnew/analysis/panelize.cpp on the engine; the older
    // pcb-tools/panelize.ts without one) instead of the single board
    let panel: any = null;
    if (a.panel !== undefined && a.panel !== false) {
      const o: any = a.panel === true ? {} : { ...a.panel };
      const pro = await projectFile(p), dru = await rulesFile(p);
      let viaEngine: any = null;
      if (nodeEngineAvailable()) {
        // the other boards of the panel, by document: their text as it stands now
        const boards: any[] = [{ name: baseName(sess.entry.path).replace(/\.kicad_pcb$/, ""), nx: o.nx ?? 2, ny: o.ny ?? 2, yinyang: !!o.yinyang }];
        for (const b of Array.isArray(o.boards) ? o.boards : []) {
          const entry = findDocument(p, b && b.document); if (entry.docType !== "kicad_pcb") throw new ToolError(`panel: ${entry.path} is not a board.`);
          const other = session(entry); const od = await other.current();
          boards.push({ name: baseName(entry.path).replace(/\.kicad_pcb$/, ""), nx: b.nx ?? 1, ny: b.ny ?? 1, yinyang: !!b.yinyang, text: entry.docId === sess.entry.docId ? undefined : engineBoardText(other, od) });
        }
        delete o.boards; delete o.nx; delete o.ny; delete o.yinyang;
        try { viaEngine = await nodeEngineAnalysis({ pcb: engineBoardText(sess, doc), pro, dru }, { kind: "panelize", ...o, boards, preview: false }); }
        catch (e) { throw new ToolError(`panel: ${e instanceof Error ? e.message : String(e)}`); }
        if (viaEngine && typeof viaEngine.error === "string") throw new ToolError(`panel: ${viaEngine.error}`);
      }
      if (viaEngine) panel = viaEngine;
      else {
        if (Array.isArray(o.boards) && o.boards.length) throw new ToolError("panel: several boards need the board engine, which this server does not have.");
        if (!P.panelize) throw new ToolError("the panelize tool is not loaded in this editor");
        try { panel = P.panelize.panelize(doc, typeof sess.file === "string" ? sess.file : null, o); }
        catch (e) { throw new ToolError(`panel: ${e instanceof Error ? e.message : String(e)}`); }
      }
      for (const c of panel.checks || []) panel.warnings.push(`Panel check, ${c.severity}: ${c.text}`);
      if (rigidFlex) panel.warnings.push("The board is rigid-flex: the panel carries the rigid stackup only.");
      ctx = { doc: K().parseDoc(panel.text, "kicad_pcb"), setup: panel.text, projectName: `${p.name}-panel`, rigidFlex: null };
    }
    const pkg = await buildPackage(ctx, { preset, includeBom: a.bom !== false, includePlacement: a.placement !== false });
    if (panel) { pkg.bundle.push({ name: `${pkg.name}.kicad_pcb`, data: panel.text, kind: "cad", note: "The panel as a KiCad board" } as any); pkg.files.push({ name: `${pkg.name}.kicad_pcb`, data: panel.text, kind: "cad", note: "The panel as a KiCad board" } as any); pkg.warnings.push(...panel.warnings); }
    const extra = await fabExtras(ctx, sess, pkg.name, Array.isArray(a.outputs) ? a.outputs.map(String) : [], req);
    for (const f of extra.files) { pkg.bundle.push(f as any); pkg.files.push(f as any); }
    pkg.warnings.push(...extra.warnings);
    // the fab's own rules: the package is for this fab, the rules check is against what the board's rules say
    const fabNow = appliedFab(ed.druText || "");
    if (!fabNow && preset !== "kicad") pkg.warnings.push(`The board's rules are not ${preset === "pcbway" ? "PCBWay" : "JLCPCB"}'s: the rules check above used the board's own minimums. set_constraints fab_process: "${preset === "pcbway" ? "pcbway" : (doc.copperLayers || 2) > 2 ? "jlcpcb-4" : "jlcpcb-2"}" applies the fab's capabilities, then run export_fab again.`);
    const zipped = await packageZip(pkg);
    let stored: any;
    try {
      const r = await W.fetch(`/api/projects/${p.projectId}/exports?name=${encodeURIComponent(zipped.name)}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: zipped.data });
      if (!r.ok) throw new Error(String(r.status)); stored = await r.json();
    } catch { throw new ToolError("The package was built but could not be stored on the server. Try again."); }
    const sm = pkg.summary;
    // Order (PCBWay): the fabrication ZIP sent to PCBWay's KiCad upload, which answers with a quote link (server/src/fab_quote.rs)
    let quote: unknown;
    if (a.quote === true || a.quote === "pcbway") {
      if (preset !== "pcbway") quote = "quote is PCBWay's: give preset \"pcbway\" with it.";
      else {
        try {
          const zip = await W.KiCadFab.pcbwayQuoteZip(ctx, pkg);
          const q = new URLSearchParams({ width: String(sm.width), height: String(sm.height), layers: String(sm.copperLayers) });
          const r = await W.fetch(`/api/fabrication/pcbway/quote?${q}`, { method: "POST", headers: { "content-type": "application/zip" }, body: zip });
          const body: any = await r.json().catch(() => null);
          quote = r.ok && body && body.url ? { pcbway: body.url, note: "PCBWay's order page with these files and the board's size and layers filled in; the person finishes the order there." } : `PCBWay did not give a quote link${body && body.message ? `: ${body.message}` : ""}. The package below can be uploaded on pcbway.com by hand.`;
        } catch (e) { quote = `The PCBWay upload failed (${e instanceof Error ? e.message : String(e)}). The package below can be uploaded on pcbway.com by hand.`; }
      }
    }
    // Share with Manufacturer: a link the fab opens without an account (server/src/fab_share.rs)
    let share: unknown;
    if (a.share === true || (a.share && typeof a.share === "object")) {
      const so = typeof a.share === "object" ? a.share : {};
      const q = new URLSearchParams({ name: zipped.name, days: String(Number(so.days) || 30), note: typeof so.note === "string" ? so.note : "",
        summary: JSON.stringify({ size: `${sm.width.toFixed(2)} × ${sm.height.toFixed(2)} mm`, copperLayers: sm.copperLayers, holes: sm.holes, slots: sm.slots, parts: sm.placed, bomLines: sm.bomLines, preset: pkg.preset.name }) });
      try {
        const r = await W.fetch(`/api/projects/${p.projectId}/fab-shares?${q}`, { method: "POST", headers: { "content-type": "application/zip" }, body: zipped.data });
        const body: any = await r.json().catch(() => null);
        share = r.ok && body ? { link: body.url.replace(/^https?:\/\/[^/]+/, a.__site || conn.base), expires: String(body.expiresAt).slice(0, 10), note: "Anyone with this link can open the board's summary and download the package without an account, until it expires. Revoke it in File > Fabrication Outputs > Share with Manufacturer." }
          : `The share link was not made${body && body.message ? `: ${body.message}` : ""}.`;
      } catch (e) { share = `The share link was not made (${e instanceof Error ? e.message : String(e)}).`; }
    }
    return { result: { document: sess.entry.path, preset: pkg.preset.id, quote, share, panel: panel ? { boards: panel.boards, board_mm: panel.board_size, panel_mm: [panel.width, panel.height], tabs: panel.tabs || undefined, mouse_bite_holes: panel.holes || undefined, v_scores: panel.vscores || undefined } : undefined, download: `${a.__site || conn.base}${stored.path}`, file: stored.name, size_kb: Math.round(stored.bytes / 102.4) / 10, kept_days: stored.keptDays,
      contains: pkg.files.filter((f) => f.note || !/-odb\//.test(f.name)).map((f) => (f.note ? `${f.name} (${f.note})` : f.name)),
      board: { width_mm: r3(sm.width), height_mm: r3(sm.height), copper_layers: sm.copperLayers, holes: sm.holes, slots: sm.slots || undefined, parts: sm.parts, placed: sm.placed, bom_lines: sm.bomLines },
      ready: checks.errors === 0 && open === 0 ? true : `Not ready to order: the design rule check has ${checks.errors} error${checks.errors === 1 ? "" : "s"} and ${open} connection${open === 1 ? " is" : "s are"} still open. The files describe the board as it is now.`,
      warnings: pkg.warnings.length ? pkg.warnings : undefined,
      note: "Give the person the download link: it opens for members of the project signed in to the site. Zone fills are plotted as stored; run a fill_zones edit first when the board changed since the last fill." } };
  });
}

/** What export_fab can add to the package, beside the Gerbers, drill files, BOM and placement. */
const FAB_EXTRAS = ["assembly_pdf", "drawings", "odb", "ipc2581", "ipc_d356", "step", "glb", "gencad", "idf", "specctra", "hyperlynx"];
/** The extra outputs of export_fab: the editor's own writers, and KiCad's exporters run by the server (kicad_jobs.rs). */
async function fabExtras(ctx: any, sess: DocSession, name: string, want: string[], req: Request): Promise<{ files: { name: string; data: Uint8Array | string; kind: string; note?: string }[]; warnings: string[] }> {
  const files: { name: string; data: Uint8Array | string; kind: string; note?: string }[] = [], warnings: string[] = [];
  const bad = want.filter((w) => !FAB_EXTRAS.includes(w)); if (bad.length) throw new ToolError(`Unknown output${bad.length > 1 ? "s" : ""} ${bad.join(", ")}. outputs takes: ${FAB_EXTRAS.join(", ")}.`);
  const F = W.KiCadFab; const has = (w: string) => want.includes(w);
  const run = async (w: string, fn: () => Promise<void> | void) => { try { await fn(); } catch (e) { warnings.push(`${w} could not be written: ${e instanceof Error ? e.message : String(e)}`); } };
  if (has("assembly_pdf")) await run("The assembly drawing", () => { files.push({ name: `${name}-assembly.pdf`, data: F.assemblyPdf(ctx), kind: "assembly", note: "Assembly drawing: one page per side, parts and parts tables" }); });
  // the board's Draftsman drawings (web/domains/pcb/drawing), each as a PDF; none yet: a fabrication + assembly drawing from the template
  if (has("drawings")) await run("The drawings", async () => {
    for (const f of await drawingPdfs(req.project!, ctx, drawingDeps(req))) files.push({ name: `${name}-${f.name}`, data: f.data, kind: "drawing", note: f.note });
  });
  if (has("ipc_d356")) await run("The IPC-D-356 netlist", () => { files.push({ name: `${name}.d356`, data: F.reports.d356(ctx, false), kind: "netlist", note: "IPC-D-356A netlist for the fab's electrical test" }); });
  if (has("ipc2581") && !files.some((f) => /IPC2581/.test(f.name))) await run("The IPC-2581 file", () => {
    const x = F.ipc2581(ctx, { rev: "C", inch: false, precision: 6, mode: "USERDEF", sections: new Set(F.ipc2581Sections.KEYS.split("")), anonymizeNets: false, omitRefDes: false, internalId: "", mpn: "MPN", mfg: "Manufacturer", distPn: "", dist: "", bomRev: "" });
    if (x.errors.length) throw new Error(x.errors.join("; ")); files.push({ name: `${name}-IPC2581.xml`, data: x.xml, kind: "cam", note: "IPC-2581C: the whole board in one file" }); warnings.push(...x.warnings.slice(0, 5));
  });
  if (has("odb")) await run("The ODB++ job", () => {
    const o = F.odb(ctx, {}); const top = `${name}-odb`;
    for (const e of F.archiveSources(top, o.dirs, o.files.map((f: any) => ({ path: f.path, data: f.text })))) files.push({ name: e.name, data: e.data, kind: "cam" });
    files.push({ name: `${top}/README.txt`, data: "ODB++ job as PCB_IO_ODBPP writes it. Zip or tar this folder for fabricators that want one archive.\n", kind: "cam", note: `ODB++ job (${o.files.length} files)` }); warnings.push(...o.warnings.slice(0, 5));
  });
  if (has("hyperlynx")) await run("The HyperLynx file", () => { files.push({ name: `${name}.hyp`, data: F.reports.hyperlynx(ctx, `${name}.hyp`), kind: "si", note: "HyperLynx board file for SI tools" }); });
  // KiCad's own exporters, on the server
  const jobs: [string, any, string, string][] = [["step", { job: "3d", format: "step", substModels: true }, `${name}.step`, "Board STEP with the parts' 3D models"], ["glb", { job: "3d", format: "glb", substModels: true }, `${name}.glb`, "Board GLB (3D) with the parts' models"],
    ["gencad", { job: "gencad" }, `${name}.cad`, "GenCAD"], ["idf", { job: "idf", units: "mm", origin: "drill" }, `${name}-idf.zip`, "IDFv3 board and library files"], ["specctra", { job: "specctra" }, `${name}.dsn`, "Specctra DSN for an outside autorouter"]];
  for (const [w, body, file, note] of jobs) if (has(w)) await run(note, async () => {
    const r = await W.fetch(`/api/docs/${sess.entry.docId}/kicad-job`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (r.status === 501) throw new Error("this server has no kicad-cli");
    if (!r.ok) { let m = ""; try { m = (await r.json()).message || ""; } catch { /* none */ } throw new Error(m || `the server answered ${r.status}`); }
    files.push({ name: file, data: new Uint8Array(await r.arrayBuffer()), kind: "cad", note });
  });
  return { files, warnings };
}

/** Who is in the project's documents right now: one document when named, else every sheet and the board. */
async function getSelection(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  if (typeof a.document === "string" && a.document.trim()) return withDocument(req, a.document, async (sess, doc) => ({ result: await people(sess, doc) }));
  const docs = p.docs.filter(drawable).slice(0, 16); const out: any[] = [];
  // joined together, so the wait for each document's people is spent once
  await Promise.all(docs.map((d) => session(d).current().catch(() => null)));
  for (const d of docs) { try { const r = await withDocument(req, d.path, (sess, doc) => people(sess, doc)); if (r.people.length) out.push({ document: r.document, people: r.people }); } catch { /* a document that would not open has nobody to report */ } }
  return { result: { project: p.name, documents: out, note: out.length ? "Coordinates are millimetres. Only documents somebody has open are listed." : "Nobody else has a document of this project open right now." } };
}

// ---------------------------------------------------------------- comments, checkpoints, projects

/** The document a comment is on: a sheet or the board, or any other document of the project (a part studio, an assembly). */
function commentDocument(p: Project, name: unknown): DocEntry {
  try { return findDocument(p, name); } catch (e) {
    const q = String(name).trim().toLowerCase(); const stem = (s: string) => s.replace(/\.[^./]+$/, ""); const others = p.docs.filter((d) => !drawable(d));
    const hit = others.find((d) => d.path.toLowerCase() === q || d.docId === q) || (() => { const m = others.filter((d) => [baseName(d.path).toLowerCase(), stem(baseName(d.path).toLowerCase())].includes(q)); return m.length === 1 ? m[0] : undefined; })();
    if (hit) return hit;
    throw new ToolError(`There is no document "${name}" in ${p.name}. Leave document out for the project as a whole, or name one of: ${p.docs.map((d) => d.path).join(", ") || "(none)"}.`);
  }
}
const given = (v: unknown): boolean => v !== undefined && v !== null && !(typeof v === "string" && !v.trim());

async function listComments(req: Request): Promise<Reply> {
  const p = needProject(req); const entry = given(req.args.document) ? commentDocument(p, req.args.document) : null;
  const all: any[] = (await api(entry ? `/api/docs/${entry.docId}/comments?all=true` : `/api/projects/${p.projectId}/comments`)).comments || [];
  const row = (c: any) => ({ id: c.id, author: c.authorLogin, text: c.body, at: c.createdAt });
  const taskOf = (c: any) => (c.task ? { task: { state: c.task.state, assignee: c.task.assignee || null, due: c.task.due || null } } : {});
  const wantTask = (c: any) => (!req.args.tasks || (c.task && (req.args.include_resolved || c.task.state !== "done"))) && (!req.args.assignee || (c.task && String(c.task.assignee || "").toLowerCase() === String(req.args.assignee).replace(/^@/, "").toLowerCase()));
  // what the thread is pinned to: a component (or other item) or a net; absent for a thread pinned to a place
  const pinned = (c: any) => (c.anchor ? (c.anchor.kind === "net" ? { net: c.anchor.label || c.anchor.id } : { on: c.anchor.label || "item" }) : {});
  // where it is: about all of the project or of its document, or a place on a sheet or the board in millimetres (a point of a 3D model in its own)
  const place = (c: any, d: DocEntry | null) => {
    if (!d) return { about: "the whole project" };
    if (c.anchor && c.anchor.kind === "document") return { about: "the whole document" };
    if (!drawable(d)) { const at = unpackPoint3(c.x, c.y); return Object.assign(pinned(c), at ? { point: at.map(r3) } : {}); }
    const IU = d.docType === "kicad_sch" ? 1e4 : 1e6; return Object.assign(pinned(c), { x: r3(c.x / IU), y: r3(c.y / IU) });
  };
  const threads = (list: any[], d: DocEntry | null) => list.filter((c) => !c.parentId).filter((c) => req.args.include_resolved || !c.resolved || (req.args.tasks && c.task)).filter(wantTask)
    .map((c) => Object.assign(row(c), entry || !d ? {} : { document: d.path }, place(c, d), taskOf(c), { resolved: !!c.resolved, replies: all.filter((r) => r.parentId === c.id).map(row) }));
  if (entry) { const on = threads(all, entry); return { result: { document: entry.path, count: on.length, comments: on } }; }
  // the project's own first, then document by document
  const whole = threads(all.filter((c) => c.projectId), null); const on = p.docs.flatMap((d) => threads(all.filter((c) => c.docId === d.docId), d));
  return { result: { project: p.name, count: whole.length + on.length, about_the_project: whole.length, comments: [...whole, ...on] } };
}

async function addComment(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  if (!req.canWrite) throw new ToolError("This connection was allowed to read only.");
  if (typeof a.text !== "string" || !a.text.trim()) throw new ToolError("text is required.");
  const entry = given(a.document) ? commentDocument(p, a.document) : null;
  if (given(a.reply_to)) {
    // a reply goes where its thread is, so the thread is enough; a document that is named has to be the thread's
    const c = await post(entry ? `/api/docs/${entry.docId}/comments` : `/api/projects/${p.projectId}/comments`, { body: a.text, parentId: Number(a.reply_to) }).catch((e) => {
      if (entry && /parentId must be/.test(String(e && e.message))) throw new ToolError(`Comment ${a.reply_to} does not start a thread on ${entry.path}. Leave document out: a reply goes where its thread is (list_comments without a document gives every thread).`);
      throw e;
    });
    const on = p.docs.find((d) => d.docId === c.docId);
    return { result: { id: c.id, reply_to: c.parentId, document: on ? on.path : undefined, about: c.projectId ? "the whole project" : undefined } };
  }
  const task = a.task && typeof a.task === "object" ? { assignee: a.task.assignee ?? undefined, state: a.task.state ?? undefined, due: a.task.due ?? undefined } : a.assignee !== undefined ? { assignee: String(a.assignee) } : undefined;
  const placed = ["ref", "net", "x", "y"].filter((k) => given(a[k]));
  if (!entry) {
    if (placed.length) throw new ToolError(`${placed.join(", ")} ${placed.length > 1 ? "are" : "is"} on a document: name it in document (${p.docs.filter(drawable).map((d) => d.path).join(", ") || "this project has no schematic or board"}), or leave ${placed.length > 1 ? "them" : "it"} out for a comment about the whole project.`);
    const c = await post(`/api/projects/${p.projectId}/comments`, { body: a.text, task });
    return { result: { id: c.id, about: "the whole project", task: c.task || undefined, note: "Pinned to nothing. Everyone in the project sees it under Project in the Comments panel, whichever document they have open." } };
  }
  if (!placed.length) {
    const c = await post(`/api/docs/${entry.docId}/comments`, { body: a.text, anchor: { kind: "document" }, task });
    return { result: { id: c.id, document: entry.path, about: "the whole document", task: c.task || undefined, note: `No place was given, so the comment is about ${entry.path} as a whole and has no pin.${drawable(entry) ? " ref, net, or x and y pin one to a place." : ""}` } };
  }
  if (!drawable(entry)) throw new ToolError(`${placed.join(", ")} ${placed.length > 1 ? "are" : "is"} a place on a schematic or a board, and ${entry.path} is neither. Leave ${placed.length > 1 ? "them" : "it"} out to comment on it as a whole.`);
  return withDocument(req, a.document, async (sess, doc) => {
    let x = a.x, y = a.y; let anchor: { kind: "item" | "net"; id: string; label: string; item?: string } | undefined;
    const mid = (it: any) => { const b = it.bbox; return b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : [it.x || 0, it.y || 0]; };
    if (typeof a.ref === "string" && a.ref) {
      const hit = design.findByRef(doc, a.ref)[0]; if (!hit) throw new ToolError(`There is no ${a.ref} on ${sess.entry.path}.`);
      [x, y] = mid(hit); anchor = { kind: "item", id: hit.id, label: hit.ref || a.ref };
    } else if (typeof a.net === "string" && a.net) {
      const on = netAnchorItem(doc, a.net); if (!on) throw new ToolError(`There is no net ${a.net} on ${sess.entry.path}. list_nets gives the names.`);
      if (typeof x !== "number" || typeof y !== "number") [x, y] = mid(on.item);
      anchor = { kind: "net", id: on.name, label: on.name, item: on.item.kind === "footprint" || on.item.kind === "symbol" ? undefined : on.item.id };
    }
    if (typeof x !== "number" || typeof y !== "number" || !isFinite(x) || !isFinite(y)) throw new ToolError("A place is x and y together, both numbers in millimetres. ref or net pin a comment to a component or a net, and with none of them it is about the whole document.");
    const c = await post(`/api/docs/${sess.entry.docId}/comments`, { body: a.text, x: Math.round(x * sess.IU), y: Math.round(y * sess.IU), anchor, task });
    return { result: { id: c.id, document: sess.entry.path, task: c.task || undefined, x: r3(x), y: r3(y), on: anchor && anchor.kind === "item" ? anchor.label : undefined, net: anchor && anchor.kind === "net" ? anchor.label : undefined } };
  });
}

/** An item of the document that is on the named net, with the net's name as the document spells it. */
function netAnchorItem(doc: any, name: string): { name: string; item: any } | null {
  const q = name.trim().toLowerCase().replace(/^\//, ""); const same = (n: string) => n.toLowerCase().replace(/^\//, "") === q;
  if (doc.type === "sch") {
    const net = design.schNets(doc).find((n) => same(n.name) || same(n.board) || n.labels.some(same)); if (!net) return null;
    const items = net.ids.map((id: string) => doc.items.get(id)).filter(Boolean);
    const item = items.find((it: any) => /label$/.test(it.kind)) || items.find((it: any) => it.kind === "wire") || items[0];
    return item ? { name: net.name, item } : null;
  }
  const k = design.K();
  for (const it of doc.items.values()) if ((it.kind === "segment" || it.kind === "arc" || it.kind === "via" || it.kind === "zone") && same(k.netNameOf(doc, it.node) || "")) return { name: k.netNameOf(doc, it.node), item: it };
  for (const it of doc.items.values()) if (it.kind === "footprint") for (const p of k.kids(it.node, "pad")) { const n = k.netNameOf(doc, p) || ""; if (n && same(n)) return { name: n, item: it }; }
  return null;
}

async function resolveComment(req: Request): Promise<Reply> {
  if (!req.canWrite) throw new ToolError("This connection was allowed to read only.");
  const a = req.args || {};
  // a task's assignee, state or due date (Altium's Tasks); without them the thread is resolved or reopened
  const t = a.task && typeof a.task === "object" ? a.task : null;
  const body: any = t ? { task: { assignee: t.assignee ?? undefined, state: t.state ?? undefined, due: t.due ?? undefined } } : a.clear_task === true ? { clearTask: true } : { resolved: a.resolved !== false };
  const c = await post(`/api/comments/${Number(a.comment_id)}`, body, "PATCH");
  return { result: { id: c.id, resolved: c.resolved, task: c.task || undefined } };
}

async function listCheckpoints(req: Request): Promise<Reply> {
  const p = needProject(req); const rows: any[] = (await api(`/api/projects/${p.projectId}/checkpoints`)).checkpoints || [];
  const by = new Map<string, { name: string; created: string; documents: string[] }>();
  for (const r of rows) { const g = by.get(r.name) || { name: r.name, created: r.createdAt, documents: [] as string[] }; g.documents.push(r.path); if (r.createdAt > g.created) g.created = r.createdAt; by.set(r.name, g); }
  return { result: { project: p.name, checkpoints: Array.from(by.values()).sort((a, b) => b.created.localeCompare(a.created)) } };
}

async function createCheckpoint(req: Request): Promise<Reply> {
  const p = needProject(req); needWrite(req, p);
  if (typeof req.args.name !== "string" || !req.args.name.trim()) throw new ToolError("name is required.");
  const r = await post(`/api/projects/${p.projectId}/checkpoints`, { name: req.args.name.trim() });
  return { result: { checkpoint: r.name, documents: (r.docs || []).map((d: any) => d.path),
    note: "As in the web editor, a checkpoint marks each document's most recent saved file; edits made since that save (by anyone, through any client) come after it in the history." } };
}

/** A file kept for download with the project's exports (the same store export_fab uses): its link. */
async function storeExport(p: Project, name: string, data: string | Uint8Array, site?: string): Promise<{ download: string; file: string }> {
  let stored: any;
  try {
    const r = await W.fetch(`/api/projects/${p.projectId}/exports?name=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: typeof data === "string" ? new TextEncoder().encode(data) : data });
    if (!r.ok) throw new Error(String(r.status)); stored = await r.json();
  } catch { throw new ToolError(`${name} was made but could not be stored on the server. Try again.`); }
  return { download: `${site || conn.base}${stored.path}`, file: stored.name };
}

/** The project's schematic and project files as the server holds them now (kicad_jobs.rs engine_files). */
async function engineProjectFiles(p: Project): Promise<{ root: string | null; files: Record<string, string> }> {
  const r = await W.fetch(`/api/projects/${p.projectId}/engine-files`);
  if (!r.ok) throw new ToolError(`The project's files could not be read (${r.status}).`);
  const body: any = await r.json(), files = body.files || {};
  const sheet = rootSchematic(p);
  const root = sheet ? fullPath(scope?.dir || "", sheet.path) : null;
  return { root: root && root in files ? root : null, files };
}
/** Library footprints by LIB_ID from the library service, as files "<nick>.pretty/<name>.kicad_mod" (the schematic jobs' pin maps). */
async function libraryFootprints(ids: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  await Promise.all(ids.map(async (id) => {
    const i = id.indexOf(":"); if (i <= 0) return;
    try {
      const r = await W.fetch(`/api/libs/footprints/${encodeURIComponent(id.slice(0, i))}/${encodeURIComponent(id.slice(i + 1))}`);
      if (!r.ok) return;
      const body: any = await r.json();
      if (body && typeof body.footprint === "string") out[`${id.slice(0, i)}.pretty/${id.slice(i + 1)}.kicad_mod`] = body.footprint;
    } catch { /* not in the libraries */ }
  }));
  return out;
}
/**
 * kicad_export: one of KiCad's own exporters on the design as it is now, run by KiCad's C++ compiled to
 * WebAssembly in this process (the code behind kicad-cli's `pcb export ...` and `sch export ...`), so the file is
 * the one the desktop writes.  One file comes back as a link; several as a zip.
 */
async function kicadExport(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  const format = String(a.format || "");
  const done = await runKicadExport(format, a, {
    schematic: async () => { const proj = await engineProjectFiles(p); return proj.root ? { root: proj.root, files: proj.files, footprints: libraryFootprints } : null; },
    board: () => withDocument(req, a.document || "board", async (sess, doc, ed) => {
      if (!doc || doc.type !== "pcb") throw new ToolError(`${format} is made from a board: name the board (document "board").`);
      try { await K().loadFontsFor(doc); } catch { /* text without its font is plotted in the stroke font */ }
      const fonts: [string, ArrayBuffer][] = [];
      try { for (const [face, , , held] of K().allFontData() as [string, boolean, boolean, { data: ArrayBuffer; bold: boolean; italic: boolean }][]) if (held && held.data) fonts.push([`${face}__${held.bold ? "b" : ""}${held.italic ? "i" : ""}.ttf`, held.data]); } catch { /* none */ }
      // drawing sheets the project file names, beside the board
      let files: Record<string, string> = {};
      try { const proj = await engineProjectFiles(p); for (const [path, text] of Object.entries(proj.files)) if (/\.kicad_wks$/.test(path)) files[baseName(path)] = text; } catch { files = {}; }
      return { path: sess.entry.path, pcb: engineBoardText(sess, doc), pro: ed.proSettings ?? null, dru: ed.druText || null, files, fonts };
    }),
  });
  const one = done.files.length === 1 ? done.files[0] : null;
  const name = one ? baseName(one.name) : `${done.stem}-${format}.zip`;
  const data = one ? one.data : await zipFiles(done.files.map((f) => ({ name: f.name, data: f.data })));
  const stored = await storeExport(p, name, data, a.__site);
  // a small text file is also given as text, so a netlist or a report can be read without the download
  let text: string | undefined;
  if (one && one.data.length <= 24000 && a.inline !== false) { try { text = new TextDecoder("utf-8", { fatal: true }).decode(one.data); } catch { text = undefined; } }
  return { result: { document: done.document, format, engine: "kicad", kicad_version: done.kicad, engine_build: done.build, download: stored.download, file: stored.file, size_kb: Math.max(1, Math.round(data.length / 1024)),
    contains: one ? undefined : done.files.map((f) => f.name), text, messages: done.messages.length ? done.messages : undefined,
    note: `${done.what}, written by KiCad's own exporter. Give the person the download link: it opens for members of the project signed in to the site.` } };
}

/**
 * mcad_exchange: File > Export > MCAD Exchange (IDX) and File > Import > IDX from MCAD.  The board goes to the
 * mechanical CAD side once as a baseline, then as proposals of what changed; a file from the MCAD side is the answer
 * to ours or its own proposal, whose changes are taken or rejected one by one.  The exchange's state is kept in the
 * project file (junction.mcad_exchange), as the editor keeps it.
 */
/** design_blocks: the project's design block libraries (Design Blocks pane): list, save a sheet / board or some of it as a block, delete one. */
function blockStore(req: Request, p: Project): DbStore {
  return {
    docs: () => p.docs,
    async read(docId) { const r = await W.fetch(`/api/docs/${docId}/content?v=${Date.now()}`); if (!r.ok) throw new ToolError(`A design block file could not be read (${r.status}).`); return r.text(); },
    async create(path, text) {
      const made = await post(`/api/projects/${p.projectId}/docs`, { path }); if (!made || !made.docId) return null;
      const r = await W.fetch(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: text }); if (!r.ok) return null;
      p.docs.push({ docId: made.docId, path: made.path || path, docType: made.docType || "lib_table" } as DocEntry); return made.docId;
    },
    write: (docId, text) => writeTextDocument(conn, docId, text, "Design block"),
    async remove(docId) { const r = await W.fetch(`/api/docs/${docId}`, { method: "DELETE" }); if (!r.ok) return false; const i = p.docs.findIndex((d) => d.docId === docId); if (i >= 0) p.docs.splice(i, 1); return true; },
    readOnly: () => !req.canWrite || p.role !== "editor",
  };
}
/** Record a design block's files as its next revision on the server (none when they equal the latest one). */
async function recordBlockRevision(p: Project, libs: Awaited<ReturnType<typeof blockLibs>>, id: { lib: string; name: string }, note: string, state: string): Promise<any> {
  const content = await blockRevisionContent(libs, id);
  return post(`/api/projects/${p.projectId}/revisions`, { kind: "block", item: `${id.lib}:${id.name}`, content, note, state });
}
async function designBlocksTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = Object.assign({}, req.args || {}); let action = String(a.action || "list"); const store = blockStore(req, p);
  const libs = await blockLibs(store);
  const dberr = async <T>(f: () => Promise<T>): Promise<T> => { try { return await f(); } catch (e) { if (e instanceof DbError) throw new ToolError(e.message); throw e; } };
  if (action === "list") {
    const q = typeof a.query === "string" ? a.query.trim().toLowerCase() : "";
    const out: any[] = [];
    for (const l of libs.libs()) {
      const blocks = (await libs.blocks(l.nick)).filter((b) => !q || [b.id.name, b.description, b.keywords].some((t) => t.toLowerCase().includes(q)));
      out.push({ library: l.nick, description: l.descr || undefined, path: l.path ?? l.uri, writable: libs.isWritable(l.nick), blocks: blocks.map((b) => ({ block: `${l.nick}:${b.id.name}`, description: b.description || undefined, keywords: b.keywords || undefined,
        fields: b.fields.length ? Object.fromEntries(b.fields) : undefined, schematic: !!b.schDoc, board: !!b.pcbDoc })) });
    }
    return { result: { libraries: out, note: out.length ? "Place one with apply_changes {op: \"place_design_block\", block, x, y} on a sheet or the board." : "The project has no design block library yet: save one with action save and create_library: true." } };
  }
  if (action === "revisions") {
    const q = new URLSearchParams({ kind: "block" }); if (a.block) q.set("item", String(a.block).trim());
    const rows: any[] = (await api(`/api/projects/${p.projectId}/revisions?${q}`)).revisions || [];
    return { result: { revisions: rows.map((r) => ({ block: r.item, revision: r.revision, state: r.state, note: r.note || undefined, author: r.author || undefined, at: r.createdAt })),
      note: rows.length ? "restore puts a revision's files back in the library; release marks one released (or obsolete with state)." : "No revisions yet: every save records one, and release records the block as it is now." } };
  }
  if (action === "library") {
    // ours: the Library (server/src/library.rs): the person's own blocks and their team's (mine), or everyone's
    // shared blocks with the starter set by Junction (community)
    const scope = a.scope === "mine" ? "mine" : "community";
    const q = new URLSearchParams({ scope, kind: "blocks", limit: String(Math.min(200, Math.max(1, Number(a.limit) || 40))) });
    if (typeof a.query === "string" && a.query.trim()) q.set("q", a.query.trim());
    const rows: any[] = (await api(`/api/library?${q}`)).items || [];
    return { result: { scope, blocks: rows.map((b) => ({ library_id: b.id, name: b.name, description: b.description || undefined, category: b.category || undefined, owner: b.official ? "Junction" : b.owner, official: b.official || undefined,
      visibility: b.visibility, parts: b.parts || undefined, schematic: b.has_sch, layout: b.has_pcb, license: b.license || undefined, uses: b.uses || undefined })),
      note: rows.length ? "add_from_library with library_id puts one in the project's design block library; place it on a sheet with apply_changes place_design_block, then update_from_schematic, then apply_block_layout gives its parts the block's routed layout." : scope === "mine" ? "Nothing in the person's Library yet: share saves a project block there." : "No block in the Library matches." } };
  }
  if (action === "public") {
    const q = new URLSearchParams(); if (typeof a.query === "string" && a.query.trim()) q.set("q", a.query.trim());
    const rows: any[] = (await api(`/api/public/design-blocks?${q}`)).blocks || [];
    return { result: { blocks: rows.map((b) => ({ public_id: b.id, name: b.name, description: b.description || undefined, keywords: b.keywords || undefined, owner: b.owner, license: b.license, uses: b.uses, schematic: b.has_sch, board: b.has_pcb })),
      note: rows.length ? "add_public with public_id and library copies one into the project; then place it with apply_changes op place_design_block." : "No public design block matches." } };
  }
  needWrite(req, p);
  if (action === "set_visibility") {
    const pid = String(a.library_id || a.public_id || ""); if (!pid) throw new ToolError("library_id names one of the person's Library blocks (action library with scope mine lists them).");
    const vis = String(a.visibility || ""); if (!["private", "team", "public"].includes(vis)) throw new ToolError("visibility is private, team or public.");
    if (vis === "public" && a.confirm !== true) throw new ToolError("Public makes the block visible to everyone, with the person's GitHub name on it: ask them first, then call again with confirm: true.");
    const r = await post(`/api/public/design-blocks/${encodeURIComponent(pid)}`, { visibility: vis, team_id: vis === "team" ? a.team_id || null : null }, "PATCH");
    return { result: { library_id: pid, visibility: r.visibility || vis, team_id: r.team_id || undefined } };
  }
  if (action === "add_from_library") { a.public_id = a.library_id || a.public_id; action = "add_public"; }
  if (action === "add_public" && !a.library && !libs.libs().some((l) => libs.isWritable(l.nick))) {
    // no project library yet: make "Blocks", as the editor's Use in Project does
    await addLibrary(store, "Blocks", "Design blocks of this project");
    return designBlocksTool(Object.assign({}, req, { args: Object.assign({}, a, { action: "add_public", library: "Blocks" }) }));
  }
  if (action === "add_public" && !a.library) a.library = (libs.libs().find((l) => libs.isWritable(l.nick)) || { nick: "" }).nick;
  if (action === "share" || action === "unshare" || action === "add_public") {
    // ours: the public gallery (server/src/public_blocks.rs, editor/public-blocks.ts)
    if (action === "unshare") { const pid = String(a.public_id || ""); if (!pid) throw new ToolError("public_id names the public block (action public lists them)."); await api(`/api/public/design-blocks/${encodeURIComponent(pid)}`, { method: "DELETE" }); return { result: { unshared: pid } }; }
    if (action === "add_public") {
      const pid = String(a.public_id || ""); if (!pid) throw new ToolError("public_id names the public block (action public lists them).");
      const lib = String(a.library || ""); if (!lib || !libs.library(lib)) throw new ToolError(`library must be one of the project's design block libraries${libs.libs().length ? ` (${libs.libs().map((l) => l.nick).join(", ")})` : "; save a block with create_library: true to make one"}.`);
      const full = await api(`/api/public/design-blocks/${encodeURIComponent(pid)}`);
      const name = typeof a.name === "string" && a.name.trim() ? a.name.trim() : full.name;
      if (libs.exists(lib, name) && a.overwrite !== true) throw new ToolError(`${lib}:${name} exists: pass overwrite: true or another name.`);
      await dberr(() => libs.save({ id: { lib, name }, description: full.description || "", keywords: full.keywords || "", fields: [["Library", pid], ["License", full.license], ["Shared by", full.official ? "Junction" : full.owner]] }, { sch: full.sch || undefined, pcb: full.pcb || undefined }));
      await api(`/api/public/design-blocks/${encodeURIComponent(pid)}/use`, { method: "POST" }).catch(() => undefined);
      return { result: { block: `${lib}:${name}`, license: full.license, owner: full.official ? "Junction" : full.owner, layout: !!full.pcb || undefined,
        note: `Place it on a sheet with apply_changes {op: "place_design_block", block: "${lib}:${name}", x, y}.${full.pcb ? " After update_from_schematic, apply_changes {op: \"apply_block_layout\", group} on the board gives its parts the block's routed layout." : ""}` } };
    }
    const id = parseDbLibId(String(a.block || "")); if (!id.lib || !id.name) throw new ToolError("block is \"library:name\".");
    const vis = a.visibility === "private" || a.visibility === "team" ? a.visibility : "public";
    if (vis === "public" && a.confirm !== true) throw new ToolError(`Sharing makes ${id.lib}:${id.name} public to everyone, with the person's GitHub name on it: ask them first, then call again with confirm: true (or visibility "private" puts it in their own Library only).`);
    if (vis === "team" && !a.team_id) throw new ToolError("team_id names the team (teams lists them).");
    const blk = await dberr(() => libs.load(id));
    const sch = blk.schDoc ? await libs.text(blk.schDoc) : null, pcb = blk.pcbDoc ? await libs.text(blk.pcbDoc) : null, meta = blk.jsonDoc ? await libs.text(blk.jsonDoc) : null;
    const r = await post("/api/public/design-blocks", { name: id.name, description: typeof a.description === "string" ? a.description : blk.description, keywords: blk.keywords, sch, pcb, meta, license: typeof a.license === "string" ? a.license : "CC-BY-4.0",
      visibility: vis, team_id: vis === "team" ? a.team_id : null });
    return { result: { shared: `${id.lib}:${id.name}`, library_id: r.id, public_id: r.id, visibility: r.visibility || vis, license: r.license, layout: !!pcb || undefined } };
  }
  if (action === "release" || action === "restore") {
    const id = parseDbLibId(String(a.block || "")); if (!id.lib || !id.name) throw new ToolError("block is \"library:name\".");
    const item = `${id.lib}:${id.name}`;
    if (action === "restore") {
      const rows: any[] = (await api(`/api/projects/${p.projectId}/revisions?kind=block&item=${encodeURIComponent(item)}`)).revisions || [];
      const want = a.revision === undefined ? null : Number(a.revision); const r = rows.find((x) => x.revision === want);
      if (!r) throw new ToolError(want === null ? "Say which revision to restore (revision: n); action revisions lists them." : `${item} has no revision ${want}${rows.length ? ` (it has ${rows.map((x) => x.revision).join(", ")})` : ""}.`);
      const full = await api(`/api/revisions/${r.id}`); const c = full.content || {};
      if (!libs.library(id.lib)) throw new ToolError(`There is no design block library "${id.lib}" to restore into.`);
      await dberr(() => libs.save({ id, description: c.description || "", keywords: c.keywords || "", fields: Array.isArray(c.fields) ? c.fields : [] }, { sch: c.sch || undefined, pcb: c.pcb || undefined }));
      const back = await recordBlockRevision(p, libs, id, `Restored revision ${want}`, "draft");
      return { result: { restored: item, from_revision: want, revision: back.revision } };
    }
    const st = a.state === "obsolete" ? "obsolete" : a.state === "draft" ? "draft" : "released";
    const r = await recordBlockRevision(p, libs, id, typeof a.note === "string" ? a.note : "", st);
    if (r.unchanged && r.state !== st) await post(`/api/revisions/${r.id}`, { state: st, note: typeof a.note === "string" && a.note ? a.note : undefined }, "PATCH");
    return { result: { block: item, revision: r.revision, state: st, unchanged: r.unchanged || undefined } };
  }
  if (action === "delete") {
    const id = parseDbLibId(String(a.block || "")); if (!id.lib || !id.name) throw new ToolError("block is \"library:name\".");
    if (a.confirm !== true) throw new ToolError(`Deleting ${a.block} removes its folder and files for everyone and cannot be undone here; pass confirm: true.`);
    await dberr(() => libs.remove(id)); return { result: { deleted: String(a.block) } };
  }
  if (action !== "save") throw new ToolError("action is list, save, delete, revisions, release, restore, library, add_from_library, share, set_visibility, public, add_public or unshare.");
  const nick = String(a.library || "").trim(); const name = String(a.name || "").trim();
  if (!nick || !name) throw new ToolError("library and name are required.");
  if (!libs.library(nick)) {
    if (a.create_library !== true) throw new ToolError(`There is no design block library "${nick}"${libs.libs().length ? ` (they are ${libs.libs().map((l) => l.nick).join(", ")})` : ""}; pass create_library: true to make it.`);
    await addLibrary(store, nick, typeof a.library_description === "string" ? a.library_description : "");
    return designBlocksTool(Object.assign({}, req, { args: Object.assign({}, a, { create_library: false }) }));
  }
  if (!libs.isWritable(nick)) throw new ToolError(`Design block library ${nick} is not a project library, so it cannot be written.`);
  const fieldsIn: [string, string][] = Object.entries(a.fields && typeof a.fields === "object" ? a.fields : {}).map(([k, v]) => [k, String(v)]);
  const checked = validateProperties(name, fieldsIn); if (checked.error) throw new ToolError(checked.error);
  const existing = libs.exists(nick, name);
  if (existing && a.overwrite !== true) throw new ToolError(`Design block ${nick}:${name} already exists; pass overwrite: true to replace it (Update Design Block).`);
  const files = await withDocument(req, a.document, (sess, doc) => {
    const scoped = (Array.isArray(a.refs) && a.refs.length) || (Array.isArray(a.ids) && a.ids.length);
    if (!scoped) return doc.type === "sch" ? { sch: sourceText(sess, doc) } : { pcb: sourceText(sess, doc) };
    const t = resolveTargets(doc, { refs: a.refs, ids: a.ids }); const items: any[] = t.ids.map((id: string) => doc.items.get(id)).filter(Boolean);
    if (!items.length) throw new ToolError("None of those refs or ids are in this document.");
    if (doc.type === "sch") return { sch: W.CollabTools.sch.clipboardText(doc, items, { wrap: true }), refs: [...new Set(items.filter((it: any) => it.kind === "symbol").map((it: any) => String(it.ref || "")).filter((r: string) => r && !r.startsWith("#")))] as string[] };
    return { pcb: W.PcbTools.clipboardText(doc, items.map((it) => it.id), [0, 0]) };
  });
  // Junction: a schematic block takes its board layout along (the parts' footprints, and the copper only they touch)
  let layout: { footprints: number; copper: number; missing: string[] } | undefined;
  const symRefs: string[] = (files as any).refs || []; delete (files as any).refs;
  if (files.sch && a.with_layout !== false && symRefs.length && p.docs.some((d) => /\.kicad_pcb$/.test(d.path))) {
    try {
      await withDocument(req, "board", (sess, bd) => {
        const pick = pickBlockLayout(bd, symRefs); if (!pick) return;
        (files as any).pcb = W.PcbTools.clipboardText(bd, pick.ids, pick.center);
        layout = { footprints: pick.footprints, copper: pick.copper, missing: pick.missing };
      });
    } catch (e) { if (a.with_layout === true) throw e; }
  }
  const prev = existing ? await dberr(() => libs.load({ lib: nick, name })) : null;
  await dberr(() => libs.save({ id: { lib: nick, name }, description: typeof a.description === "string" ? a.description : prev ? prev.description : "", keywords: typeof a.keywords === "string" ? a.keywords : prev ? prev.keywords : "",
    fields: fieldsIn.length ? checked.fields : prev ? prev.fields : [] }, files));
  const rev = await recordBlockRevision(p, libs, { lib: nick, name }, typeof a.note === "string" ? a.note : existing ? "Updated" : "Saved", "draft").catch(() => null);
  return { result: { saved: `${nick}:${name}`, folder: blockFolder(libs.library(nick)!.path || "", name), schematic: !!files.sch || undefined, board: !!files.pcb || undefined, layout, updated: existing || undefined, revision: rev ? rev.revision : undefined,
    note: `Place it with apply_changes {op: "place_design_block", block: "${nick}:${name}", x, y}.` } };
}

/** database_libraries: the project's .kicad_dbl parts databases (connected by the server) and the secrets they use. */
async function databaseLibrariesTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "list");
  const base = `/api/projects/${p.projectId}`;
  const dblib = typeof a.dblib === "string" && a.dblib ? `&dblib=${encodeURIComponent(a.dblib)}` : "";
  if (action === "list") {
    const r = await api(`${base}/dblibs`);
    return { result: { dblibs: r.dblibs, note: r.dblibs.length ? undefined : "The project has no .kicad_dbl file. Add one (KiCad's database library format; write passwords as ${secret:NAME}) and set the secret with action set_secret." } };
  }
  if (action === "search") {
    const q = String(a.query || "").trim(); if (q.length < 2) throw new ToolError("query is required (at least two characters, e.g. \"10k 0603\").");
    const lib = typeof a.library === "string" && a.library ? `&library=${encodeURIComponent(a.library)}` : "";
    return { result: await api(`${base}/dblibs/search?q=${encodeURIComponent(q)}&limit=${Math.min(200, Math.max(1, Number(a.limit) || 25))}${dblib}${lib}`) };
  }
  if (action === "part") {
    const id = String(a.id || "").trim(); if (!id) throw new ToolError("id is required: library:key (Resistors:R-0001).");
    const part = await api(`${base}/dblibs/part?id=${encodeURIComponent(id)}${dblib}`);
    return { result: Object.assign(part, { note: part.symbol ? `Place it with apply_changes add_symbol lib_id ${part.symbol}${part.footprints && part.footprints[0] ? `, footprint ${part.footprints[0]}` : ""} and the fields above.` : undefined }) };
  }
  if (action === "list_secrets") return { result: await api(`${base}/secrets`) };
  needWrite(req, p);
  if (action === "test") return { result: await post(`${base}/dblibs/test`, typeof a.dblib === "string" && a.dblib ? { dblib: a.dblib } : {}) };
  const name = String(a.name || "").trim();
  if (action === "set_secret") {
    if (!name || typeof a.value !== "string" || !a.value) throw new ToolError("name and value are required.");
    return { result: await post(`${base}/secrets/${encodeURIComponent(name)}`, { value: a.value }, "PUT") };
  }
  if (action === "delete_secret") { if (!name) throw new ToolError("name is required."); return { result: await api(`${base}/secrets/${encodeURIComponent(name)}`, { method: "DELETE" }) }; }
  throw new ToolError("action is list, search, part, test, list_secrets, set_secret or delete_secret.");
}

/** releases' webhook actions: release events posted to a PLM. */
async function releaseWebhooks(req: Request, p: Project, action: string): Promise<Reply> {
  const a = req.args || {};
  if (action === "webhooks") return { result: await api(`/api/projects/${p.projectId}/webhooks`) };
  needWrite(req, p);
  if (action === "add_webhook") {
    if (typeof a.url !== "string" || !a.url) throw new ToolError("url is required (https://...).");
    return { result: await post(`/api/projects/${p.projectId}/webhooks`, { url: a.url, name: typeof a.name === "string" ? a.name : "", events: Array.isArray(a.events) ? a.events : undefined, secret: typeof a.secret === "string" && a.secret ? a.secret : undefined }) };
  }
  const id = Number(a.webhook_id); if (!Number.isInteger(id)) throw new ToolError("webhook_id is required (from action webhooks).");
  if (action === "test_webhook") return { result: await post(`/api/webhooks/${id}/test`, {}) };
  if (action === "remove_webhook") return { result: await api(`/api/webhooks/${id}`, { method: "DELETE" }) };
  if (action === "update_webhook") return { result: await post(`/api/webhooks/${id}`, { enabled: typeof a.enabled === "boolean" ? a.enabled : undefined, url: a.url, name: a.name, events: a.events, secret: a.secret }, "PATCH") };
  throw new ToolError("Unknown webhook action.");
}

/** jira: the project's Jira link (server/src/jira.rs). */
async function jiraTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "list");
  const show = (l: any) => ({ key: l.key, summary: l.summary, status: l.status || undefined, url: l.url, comment_id: l.commentId ?? undefined });
  if (action === "list") {
    const j = await api(`/api/projects/${p.projectId}/jira`);
    return { result: { connected: j.connected, issues: (j.links || []).map(show),
      note: j.connected ? undefined : "Jira is not set up for this project: set the secrets JIRA_URL, JIRA_EMAIL and JIRA_API_TOKEN (database_libraries set_secret), and JIRA_PROJECT for the default project." } };
  }
  needWrite(req, p);
  if (action === "create") {
    if (typeof a.summary !== "string" || !a.summary.trim()) throw new ToolError("summary is the issue's one-line summary.");
    return { result: show(await post(`/api/projects/${p.projectId}/jira/issues`, { summary: a.summary, description: a.description || "", projectKey: a.project_key, issueType: a.issue_type, commentId: a.comment_id })) };
  }
  const key = String(a.key || "").trim(); if (!key) throw new ToolError("key is the issue key, ABC-123.");
  if (action === "link") return { result: show(await post(`/api/projects/${p.projectId}/jira/link`, { key, commentId: a.comment_id })) };
  if (action === "unlink") { await post(`/api/projects/${p.projectId}/jira/${encodeURIComponent(key)}`, undefined, "DELETE"); return { result: { unlinked: key } }; }
  throw new ToolError("action is list, create, link or unlink.");
}

/** releases: Project Releaser.  create runs ERC (root sheet) and DRC (board) first and keeps their counts with the release. */
async function releasesTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "list");
  const list = async () => ((await api(`/api/projects/${p.projectId}/releases`)).releases || []) as any[];
  const show = (r: any) => ({ revision: r.revision, state: r.state, notes: r.notes || undefined, checks: r.checks, version_id: r.versionId || undefined, fab_link: r.fabLink || undefined, author: r.author || undefined, at: r.createdAt });
  if (action === "list") { const rows = await list(); return { result: { releases: rows.map(show), note: rows.length ? undefined : "No releases yet: action create with a revision name releases the project as it is now." } }; }
  if (/webhook/.test(action)) return releaseWebhooks(req, p, action);
  needWrite(req, p);
  const rev = String(a.revision || "").trim(); if (!rev) throw new ToolError("revision is required (A, 1.0).");
  if (action === "obsolete") {
    const r = (await list()).find((x) => x.revision === rev); if (!r) throw new ToolError(`There is no release ${rev}.`);
    return { result: show(await post(`/api/releases/${r.id}`, { state: "obsolete" }, "PATCH")) };
  }
  if (action !== "create") throw new ToolError("action is list, create, obsolete, webhooks, add_webhook, update_webhook, test_webhook or remove_webhook.");
  const checks: Record<string, unknown> = {};
  if (a.skip_checks === true) checks.skipped = true;
  else {
    const runs: [string, string | undefined][] = [["erc", rootSchematic(p)?.path], ["drc", p.docs.find((d) => d.docType === "kicad_pcb")?.path]];
    for (const [k, path] of runs) {
      if (!path) continue;
      try { const r: any = await withDocument(req, path, async () => ({ result: await design.runChecks({}) })); const res = r.result || r; checks[k] = { errors: res.errors ?? 0, warnings: res.warnings ?? 0, document: path }; }
      catch (e) { checks[k] = { error: e instanceof Error ? e.message : String(e) }; }
    }
    const bad = Object.entries(checks).filter(([, v]: [string, any]) => v && v.errors > 0).map(([k, v]: [string, any]) => `${k.toUpperCase()} ${v.errors} error${v.errors === 1 ? "" : "s"}`);
    if (bad.length && a.allow_errors !== true) throw new ToolError(`Not released: ${bad.join(", ")}. Fix them (run_checks lists them), or pass allow_errors: true to release with them recorded.`);
  }
  const r = await post(`/api/projects/${p.projectId}/releases`, { revision: rev, notes: typeof a.notes === "string" ? a.notes : "", checks, fabToken: typeof a.fab_token === "string" && a.fab_token ? a.fab_token : undefined });
  return { result: Object.assign(show(r), { note: `Kept as the named version "Release ${rev}".` }) };
}

/**
 * part_libraries: the saved vendor part libraries (server/src/parts: /api/libraries) of the person and of the project,
 * as the browser's Part Libraries tab and the desktop's Tools > Part Libraries... use them.
 */
async function partLibrariesTool(req: Request): Promise<Reply> {
  const a = req.args || {}; const action = String(a.action || "list"); const p = req.project || null;
  const showItem = (it: any) => ({ id: it.id, vendor: it.vendor, vendor_id: it.vendor_id, mpn: it.mpn || undefined, manufacturer: it.manufacturer || undefined, package: it.package || undefined, stock: it.stock, note: it.note || undefined, has_cad: it.has_cad });
  const showLib = (l: any) => ({ id: l.id, name: l.name, nickname: l.nickname, project: l.project_name || undefined, can_edit: l.can_edit, parts: (l.items || []).map(showItem) });
  const libs = async () => ((await api(`/api/libraries${p ? `?project=${p.projectId}` : ""}`)).libraries || []) as any[];
  const find = async () => {
    const want = String(a.library || "").trim(); if (!want) throw new ToolError("library is required (its name or id).");
    const all = await libs(); const l = all.find((x) => x.id === want) || all.find((x) => String(x.name).toLowerCase() === want.toLowerCase());
    if (!l) throw new ToolError(`There is no part library "${want}"; list shows them.`); return l;
  };
  const needEdit = () => { if (!req.canWrite) throw new ToolError("This connection was allowed to read only. Reconnect it and tick \"Let it make changes\" to edit."); };
  if (action === "list") return { result: { libraries: (await libs()).map((l) => ({ id: l.id, name: l.name, parts: l.items, owner: l.mine ? "you" : l.owner_login, project: l.project_name || undefined, can_edit: l.can_edit, updated: l.updated_at })) } };
  if (action === "community") {
    const q = new URLSearchParams({ scope: "community", kind: "parts" }); if (typeof a.query === "string" && a.query.trim()) q.set("q", a.query.trim());
    const rows: any[] = (await api(`/api/library?${q}`)).items || [];
    return { result: { libraries: rows.map((l) => ({ library_id: l.id, name: l.name, description: l.description || undefined, owner: l.owner, parts: l.items, sample: l.sample, uses: l.uses || undefined })), note: rows.length ? "copy with library_id adds one to the person's own libraries." : "No public part library matches." } };
  }
  if (action === "copy") {
    needEdit(); const id = String(a.library_id || "").trim(); if (!id) throw new ToolError("library_id names a Community library (community lists them).");
    return { result: showLib(await post(`/api/libraries/${encodeURIComponent(id)}/copy`, {})) };
  }
  if (action === "show") return { result: showLib(await api(`/api/libraries/${(await find()).id}`)) };
  if (action === "export") { const l = await find(); return { result: { library: l.name, url: `/api/libraries/${l.id}/export.zip`, note: "A zip with the .kicad_sym symbol library, the .pretty footprints and the 3D models, for desktop KiCad." } }; }
  needEdit();
  if (action === "create") { const name = String(a.name || "").trim(); if (!name) throw new ToolError("name is required."); return { result: showLib(await post("/api/libraries", { name, project_id: a.share === true && p ? p.projectId : undefined })) }; }
  const l = await find();
  if (action === "rename") { const name = String(a.name || "").trim(); if (!name) throw new ToolError("name is required."); return { result: showLib(await post(`/api/libraries/${l.id}`, { name }, "PATCH")) }; }
  if (action === "share") { if (!p) throw new ToolError("share needs the project to share the library with."); return { result: showLib(await post(`/api/libraries/${l.id}`, { project_id: p.projectId }, "PATCH")) }; }
  if (action === "add") { if (!a.vendor || !a.id) throw new ToolError("vendor and id name the part (find_parts gives them: {vendor, id})."); return { result: showLib(await post(`/api/libraries/${l.id}/items`, { vendor: String(a.vendor), vendor_id: String(a.id) })) }; }
  if (action === "refresh") { const r = await post(`/api/libraries/${l.id}/refresh`, {}); return { result: { refreshed: r.refreshed, failed: r.failed, library: showLib(r.library) } }; }
  const item = async () => { const full = await api(`/api/libraries/${l.id}`); const want = String(a.item || a.id || ""); const it = (full.items || []).find((x: any) => x.id === want || x.vendor_id === want || x.mpn === want); if (!it) throw new ToolError(`${l.name} has no part ${want}; show lists them.`); return it; };
  if (action === "note") { const it = await item(); return { result: showLib(await post(`/api/libraries/${l.id}/items/${it.id}`, { note: String(a.note || "") }, "PATCH")) }; }
  if (action === "remove") { const it = await item(); return { result: showLib(await api(`/api/libraries/${l.id}/items/${it.id}`, { method: "DELETE" })) }; }
  if (action === "set_visibility") {
    const vis = String(a.visibility || ""); if (!["private", "team", "public"].includes(vis)) throw new ToolError("visibility is private, team or public.");
    if (vis === "public" && a.confirm !== true) throw new ToolError(`Public lists ${l.name} in the Community for everyone, with the person's GitHub name on it: ask them first, then call again with confirm: true.`);
    if (vis === "team" && !a.team_id) throw new ToolError("team_id names the team (teams lists them).");
    const r = await post(`/api/libraries/${l.id}`, { visibility: vis, team_id: vis === "team" ? a.team_id : null }, "PATCH");
    return { result: Object.assign(showLib(r), { visibility: r.visibility || vis }) };
  }
  if (action === "delete") { if (a.confirm !== true) throw new ToolError(`Deleting ${l.name} removes it for everyone who uses it; pass confirm: true.`); await api(`/api/libraries/${l.id}`, { method: "DELETE" }); return { result: { deleted: l.name } }; }
  throw new ToolError("action is list, show, export, create, rename, share, add, note, remove, refresh, delete, set_visibility, community or copy.");
}

/** requirements: requirements linked to the design, and their coverage against the design as it is now. */
async function requirementsTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "list");
  const all = async () => ((await api(`/api/projects/${p.projectId}/requirements`)).requirements || []) as any[];
  const show = (r: any) => ({ key: r.key, title: r.title, text: r.text || undefined, status: r.status, links: r.links, verification: r.verification || undefined, assertion: r.assertion || undefined, check: r.result ? (r.result.pass ? "pass" : "fail") : undefined, updated: r.updatedAt });
  const byKey = async (k: unknown) => { const key = String(k || "").trim(); if (!key) throw new ToolError("key is required (REQ-3)."); const r = (await all()).find((x) => x.key === key); if (!r) throw new ToolError(`There is no requirement ${key}.`); return r; };
  if (action === "list") return { result: { requirements: (await all()).map(show) } };
  if (action === "coverage") {
    const rows = await all(); const refs = new Set<string>(), nets = new Set<string>();
    for (const d of p.docs.filter((x) => x.docType === "kicad_pcb" || x.docType === "kicad_sch")) {
      try { await withDocument(req, d.path, async (_s, doc) => { for (const it of doc.items.values() as Iterable<any>) if (it.ref) refs.add(String(it.ref)); const nm: Map<number, string> | null = (doc as any).nets || null; if (nm) for (const n of nm.values()) if (n) nets.add(String(n)); return { result: null }; }); } catch { /* a file that does not open counts nothing */ }
    }
    const docs = new Set(p.docs.map((d) => d.path));
    const stale = (l: any) => (l.kind === "ref" && refs.size && !refs.has(l.target)) || (l.kind === "net" && nets.size && !nets.has(l.target) && !nets.has("/" + l.target)) || (l.kind === "document" && !docs.has(l.target));
    const unlinked = rows.filter((r) => !r.links.length).map((r) => r.key);
    const broken = rows.flatMap((r) => r.links.filter(stale).map((l: any) => ({ key: r.key, kind: l.kind, target: l.target })));
    const counts: Record<string, number> = { open: 0, met: 0, failed: 0, waived: 0 }; for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
    return { result: { requirements: rows.length, status: counts, linked: rows.length - unlinked.length, unlinked, broken_links: broken, not_met: rows.filter((r) => r.status === "open" || r.status === "failed").map((r) => r.key),
      note: rows.length ? `${rows.length - unlinked.length} of ${rows.length} linked to the design; ${counts.met + counts.waived} met or waived.` : "No requirements yet: action add makes one." } };
  }
  needWrite(req, p);
  const fields = (o: any) => { const out: any = {}; for (const k of ["title", "text", "status", "verification", "assertion"]) if (typeof a[k] === "string") out[k] = a[k]; return Object.assign(out, o); };
  if (action === "add") { if (typeof a.title !== "string" || !a.title.trim()) throw new ToolError("title is required."); return { result: show(await post(`/api/projects/${p.projectId}/requirements`, fields({ key: a.key || undefined, links: Array.isArray(a.links) ? a.links : undefined }))) }; }
  if (action === "import") {
    const parsed = parseRequirementsCsv(String(a.csv || "")); if (parsed.error) throw new ToolError(parsed.error);
    const have = new Map((await all()).map((r) => [r.key, r])); let added = 0, updated = 0; const errors: string[] = [];
    for (const q of parsed.rows) {
      try { if (q.key && have.has(q.key)) { await post(`/api/requirements/${have.get(q.key).id}`, { title: q.title, text: q.text, status: q.status, verification: q.verification }, "PATCH"); updated++; } else { await post(`/api/projects/${p.projectId}/requirements`, q); added++; } }
      catch (e) { errors.push(`${q.key || q.title}: ${e instanceof Error ? e.message : String(e)}`); }
    }
    return { result: { added, updated, errors: errors.length ? errors : undefined } };
  }
  const r = await byKey(a.key);
  if (action === "update") return { result: show(await post(`/api/requirements/${r.id}`, fields({}), "PATCH")) };
  if (action === "link" || action === "unlink") {
    if (!Array.isArray(a.links) || !a.links.length) throw new ToolError("links is a list of {kind, target}.");
    const same = (x: any, y: any) => x.kind === y.kind && x.target === y.target;
    const links = action === "link" ? r.links.concat(a.links.filter((l: any) => !r.links.some((x: any) => same(x, l)))) : r.links.filter((x: any) => !a.links.some((l: any) => same(x, l)));
    return { result: show(await post(`/api/requirements/${r.id}`, { links }, "PATCH")) };
  }
  if (action === "delete") { if (a.confirm !== true) throw new ToolError(`Deleting ${r.key} removes it for everyone; pass confirm: true.`); await api(`/api/requirements/${r.id}`, { method: "DELETE" }); return { result: { deleted: r.key } }; }
  throw new ToolError("action is list, add, update, link, unlink, delete, import or coverage.");
}

/** The text of a part in the project's own libraries (sym-lib-table / fp-lib-table ${KIPRJMOD} rows, else by file name). */
async function projectPartText(p: Project, kind: "symbol" | "footprint", id: string): Promise<{ text: string; document: string }> {
  const cut = id.indexOf(":"); if (cut <= 0) throw new ToolError("id is Library:Name."); const lib = id.slice(0, cut), name = id.slice(cut + 1);
  const read = async (d: DocEntry) => { const r = await W.fetch(`/api/docs/${d.docId}/content?v=${Date.now()}`); if (!r.ok) throw new ToolError(`${d.path} could not be read (${r.status}).`); return r.text(); };
  const table = p.docs.find((d) => d.path === (kind === "symbol" ? "sym-lib-table" : "fp-lib-table"));
  let path = ""; if (table) { const row = parseLibTable(await read(table)).find((r) => r.nickname === lib); if (row && row.uri.startsWith("${KIPRJMOD}/")) path = row.uri.slice(12); }
  if (kind === "symbol") {
    const d = p.docs.find((x) => (path ? x.path === path : x.path.replace(/^.*\//, "") === `${lib}.kicad_sym`)); if (!d) throw new ToolError(`${lib} is not one of this project's symbol libraries; only the project's own parts have revisions here.`);
    const t = symbolBlock(await read(d), name); if (!t) throw new ToolError(`${d.path} has no symbol ${name}.`); return { text: t, document: d.path };
  }
  const dir = path || `${lib}.pretty`; const d = p.docs.find((x) => x.path === `${dir}/${name}.kicad_mod` || x.path.endsWith(`/${dir}/${name}.kicad_mod`));
  if (!d) throw new ToolError(`${lib}:${name} is not a footprint in this project's libraries; only the project's own parts have revisions here.`);
  return { text: await read(d), document: d.path };
}

/** part_revisions: revisions of the project's library parts on the server, and where a part is used. */
async function partRevisionsTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "revisions"); const kind = a.kind === "footprint" ? "footprint" : "symbol";
  const id = typeof a.id === "string" ? a.id.trim() : "";
  if (action === "where_used") { if (!id) throw new ToolError("id is Library:Name."); return { result: await library.whereUsed(id, kind) }; }
  const rows = async () => { const q = new URLSearchParams({ kind }); if (id) q.set("item", id); return ((await api(`/api/projects/${p.projectId}/revisions?${q}`)).revisions || []) as any[]; };
  if (action === "revisions") { const r = await rows(); return { result: { revisions: r.map((x) => ({ id: x.item, revision: x.revision, state: x.state, note: x.note || undefined, author: x.author || undefined, at: x.createdAt })), note: r.length ? undefined : "No revisions yet: action release records the part as the library has it now." } }; }
  if (!id) throw new ToolError("id is Library:Name.");
  if (action === "restore") {
    const want = Number(a.revision); const r = (await rows()).find((x) => x.revision === want); if (!r) throw new ToolError(`${id} has no revision ${a.revision}.`);
    const full = await api(`/api/revisions/${r.id}`); return { result: { id, revision: want, state: r.state, text: full.content && full.content.text, note: "Nothing in the library changed: put this text back with the symbol or footprint editor (or as the library file's part) to restore it." } };
  }
  if (action !== "release") throw new ToolError("action is revisions, release, restore or where_used.");
  needWrite(req, p);
  const part = await projectPartText(p, kind, id); const st = a.state === "draft" ? "draft" : a.state === "obsolete" ? "obsolete" : "released";
  const r = await post(`/api/projects/${p.projectId}/revisions`, { kind, item: id, content: { text: part.text, document: part.document }, note: typeof a.note === "string" ? a.note : "", state: st });
  if (r.unchanged && r.state !== st) await post(`/api/revisions/${r.id}`, { state: st }, "PATCH");
  return { result: { id, revision: r.revision, state: st, unchanged: r.unchanged || undefined, document: part.document } };
}

/**
 * footprint_libraries: the project's footprint libraries (its .pretty folders and fp-lib-table rows), packed as one
 * file and back (tools/pcb-tools/packed-library.ts).  pack stores <Lib>.pretty.zip with the project's exports and
 * returns its download link; unpack takes a packed file (base64) and makes each footprint a document of the project.
 */
const b64encode = (u: Uint8Array): string => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const b64decode = (t: string): Uint8Array => { let s: string; try { s = atob(t.replace(/^data:[^,]*,/, "").replace(/\s+/g, "")); } catch { throw new ToolError("data is not base64."); } const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
async function footprintLibrariesTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "list");
  const read = async (d: DocEntry) => { const r = await W.fetch(`/api/docs/${d.docId}/content?v=${Date.now()}`); if (!r.ok) throw new ToolError(`${d.path} could not be read (${r.status}).`); return r.text(); };
  const table = p.docs.find((d) => d.path === "fp-lib-table");
  const rows = table ? parseLibTable(await read(table)) : [];
  // every library of the project: fp-lib-table's ${KIPRJMOD} rows, then any other .pretty folder
  const libs = new Map<string, { dir: string; inTable: boolean; descr: string }>();
  for (const r of rows) if (r.uri.startsWith("${KIPRJMOD}/")) libs.set(r.nickname, { dir: r.uri.slice(12).replace(/\/+$/, ""), inTable: true, descr: r.descr || "" });
  for (const d of p.docs) { const m = /^(.*?)([^/]+)\.pretty\/[^/]+\.kicad_mod$/i.exec(d.path); if (m && ![...libs.values()].some((l) => l.dir === m[1] + m[2] + ".pretty")) libs.set(m[2], { dir: m[1] + m[2] + ".pretty", inTable: false, descr: "" }); }
  const fpsOf = (dir: string) => p.docs.filter((d) => d.path.startsWith(dir + "/") && /\.kicad_mod$/i.test(d.path) && !d.path.slice(dir.length + 1).includes("/"));
  if (action === "list") {
    return { result: { libraries: [...libs].map(([nick, l]) => ({ library: nick, folder: l.dir, description: l.descr || undefined, in_table: l.inTable || undefined, footprints: fpsOf(l.dir).map((d) => d.path.slice(l.dir.length + 1).replace(/\.kicad_mod$/i, "")) })),
      note: libs.size ? "pack gives a library as one <Lib>.pretty.zip (unzipped, the .pretty folder KiCad reads); unpack brings one in." : "The project has no footprint library of its own yet." } };
  }
  if (action === "pack") {
    const nick = String(a.library || "").trim(); const l = libs.get(nick);
    if (!l) throw new ToolError(`${nick ? `"${nick}" is not` : "library names"} one of the project's footprint libraries${libs.size ? ` (${[...libs.keys()].join(", ")})` : ""}.`);
    const docs = fpsOf(l.dir); if (!docs.length) throw new ToolError(`${nick} has no footprints to pack.`);
    const fps = await Promise.all(docs.map(async (d) => ({ name: d.path.slice(l.dir.length + 1).replace(/\.kicad_mod$/i, ""), text: await read(d) })));
    const packed = await packLibrary(nick, fps);
    let stored: any;
    try {
      const r = await W.fetch(`/api/projects/${p.projectId}/exports?name=${encodeURIComponent(packed.fileName)}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: packed.bytes });
      if (!r.ok) throw new Error(String(r.status)); stored = await r.json();
    } catch { throw new ToolError("The library was packed but could not be stored on the server. Try again."); }
    return { result: { library: nick, footprints: packed.count, file: stored.name, download: `${a.__site || conn.base}${stored.path}`, size_kb: Math.round(stored.bytes / 102.4) / 10, kept_days: stored.keptDays,
      base64: a.include_data === true ? b64encode(packed.bytes) : undefined } };
  }
  if (action !== "unpack") throw new ToolError("action is list, pack or unpack.");
  needWrite(req, p);
  if (typeof a.data !== "string" || !a.data) throw new ToolError("data is the packed library (a .pretty.zip) as base64.");
  const fileName = typeof a.file_name === "string" && a.file_name ? a.file_name : "Imported.pretty.zip";
  let res: Awaited<ReturnType<typeof unpackLibrary>>;
  try { res = await unpackLibrary(b64decode(a.data), fileName, typeof a.library === "string" ? a.library : undefined); } catch (e) { throw new ToolError((e as Error).message); }
  if (!res.files.length) throw new ToolError(`${fileName} holds no KiCad footprints${res.skipped.length ? ` (${res.skipped.slice(0, 5).map((x) => `${x.name}: ${x.why}`).join("; ")})` : ""}.`);
  const added: string[] = [], existing: string[] = [], failed: string[] = [];
  for (const f of res.files) {
    if (p.docs.some((d) => d.path === f.path)) { existing.push(`${f.lib}:${f.name}`); continue; }
    try {
      const made = await post(`/api/projects/${p.projectId}/docs`, { path: f.path, docType: "footprint" }); if (!made || !made.docId) throw new Error("no document");
      const r = await W.fetch(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: f.text }); if (!r.ok) throw new Error(String(r.status));
      p.docs.push({ docId: made.docId, path: made.path || f.path, docType: "footprint" } as DocEntry); added.push(`${f.lib}:${f.name}`);
    } catch { failed.push(`${f.lib}:${f.name}`); }
  }
  // each library that is new gets its fp-lib-table row (the editor's importFootprintFiles does the same)
  const newRows = res.libraries.filter((nick) => !rows.some((r) => r.nickname === nick));
  if (newRows.length && added.length) {
    const text = formatLibTable(rows.concat(newRows.map((nick) => ({ nickname: nick, uri: "${KIPRJMOD}/" + nick + ".pretty", type: "KiCad", options: "", descr: "", enabled: true, visible: true }))), "fp_lib_table");
    let ok = false;
    if (table) ok = await writeTextDocument(conn, table.docId, text, "Footprint library table");
    else { const made = await post(`/api/projects/${p.projectId}/docs`, { path: "fp-lib-table" }).catch(() => null); if (made && made.docId) { const r = await W.fetch(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: text }); ok = r.ok; if (ok) p.docs.push({ docId: made.docId, path: made.path || "fp-lib-table", docType: made.docType || "lib_table" } as DocEntry); } }
    if (!ok) failed.push("fp-lib-table");
  }
  return { result: { libraries: res.libraries, added, existing: existing.length ? existing : undefined, failed: failed.length ? failed : undefined, skipped: res.skipped.length ? res.skipped : undefined,
    note: existing.length ? "Footprints that already exist were left as they are: delete or rename them first, or import the file in the Footprint Editor (File > Import > Packed Library), which replaces them." : undefined } };
}

/**
 * pin_planning: a device's pinout table (canvas/pin-planning.ts, the Symbol Editor's File > Import > Symbol from Pinout
 * CSV and the board's File > Import > Pad-to-Die Delays).  read lists the pins and pad delays the table holds; symbol
 * builds the symbol and, given a library, writes it into the project's <library>.kicad_sym (made, with its
 * sym-lib-table row, when missing).  The delays go onto a footprint's pads with apply_changes op pad_delays.
 */
async function pinPlanningTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "read");
  if (typeof a.csv !== "string" || !a.csv.trim()) throw new ToolError("csv is the pinout table's text (CSV, TSV or semicolon separated, with a header row).");
  const table = PP.readTable(a.csv); if (!table) throw new ToolError("The table has no pin column: the header needs Pin, Ball, Pin Number or Position.");
  const pins = PP.pinoutPins(table);
  if (action === "read") {
    const banks: Record<string, number> = {}; for (const x of pins) if (x.bank) banks[x.bank] = (banks[x.bank] || 0) + 1;
    const delays = PP.padDelays(table);
    return { result: { columns: table.header, pins: pins.length, banks: Object.keys(banks).length ? banks : undefined, with_signal: pins.filter((x) => x.signal).length, sample: pins.slice(0, 20), pad_delays: delays.length, delays_sample: delays.slice(0, 10) } };
  }
  if (action !== "symbol") throw new ToolError("action is read or symbol.");
  if (!pins.length) throw new ToolError("The table lists no pins.");
  const name = typeof a.name === "string" && a.name.trim() ? a.name.trim().replace(/[^\w.+-]+/g, "_") : "Device";
  const built = PP.symbolFromPinout(pins, { name, splitByBank: a.split_by_bank === true, onlyUsed: a.only_used === true, signalNames: a.signal_names === true, reference: typeof a.reference === "string" ? a.reference : "U", footprint: typeof a.footprint === "string" ? a.footprint : undefined, datasheet: typeof a.datasheet === "string" ? a.datasheet : undefined });
  // a big one-unit symbol is split into units by function (split_units, the Symbol Editor's automatic split)
  const split = await library.splitUnitsFor(built.text, a.split_units ?? "auto");
  built.text = split.text;
  const out: Record<string, unknown> = { name, units: split.units ? split.units.length : built.units, unit_names: split.units ? split.units.map((u) => u.name) : undefined, pins: built.pins, omitted: built.omitted || undefined };
  const lib = typeof a.library === "string" ? a.library.trim() : "";
  if (!lib) return { result: { ...out, symbol: built.text, note: "Pass library to write it into one of the project's symbol libraries." } };
  needWrite(req, p);
  const read = async (d: DocEntry) => { const r = await W.fetch(`/api/docs/${d.docId}/content?v=${Date.now()}`); if (!r.ok) throw new ToolError(`${d.path} could not be read (${r.status}).`); return r.text(); };
  const tableDoc = p.docs.find((d) => d.path === "sym-lib-table"); const rows = tableDoc ? parseLibTable(await read(tableDoc)) : [];
  const row = rows.find((r) => r.nickname === lib); const path = row && row.uri.startsWith("${KIPRJMOD}/") ? row.uri.slice(12) : `${lib}.kicad_sym`;
  if (row && !row.uri.startsWith("${KIPRJMOD}/")) throw new ToolError(`${lib} is not one of the project's own libraries.`);
  const have = p.docs.find((d) => d.path === path);
  if (have) {
    let text = await read(have); const old = symbolBlock(text, name);
    text = old ? text.replace(old, built.text) : text.replace(/\)\s*$/, `  ${built.text}\n)\n`);
    if (!(await writeTextDocument(conn, have.docId, text, "Symbol from Pinout"))) throw new ToolError(`${path} could not be written.`);
    out.replaced = old ? true : undefined;
  } else {
    const made = await post(`/api/projects/${p.projectId}/docs`, { path }); if (!made || !made.docId) throw new ToolError(`${path} could not be made.`);
    const r = await W.fetch(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: `(kicad_symbol_lib\n  (version 20241209)\n  (generator "junction")\n  ${built.text}\n)\n` });
    if (!r.ok) throw new ToolError(`${path} could not be written (${r.status}).`);
    p.docs.push({ docId: made.docId, path: made.path || path, docType: made.docType || "symbol_lib" } as DocEntry);
  }
  if (!row) {
    const text = formatLibTable(rows.concat([{ nickname: lib, uri: "${KIPRJMOD}/" + path, type: "KiCad", options: "", descr: "", enabled: true, visible: true }]), "sym_lib_table");
    if (tableDoc) await writeTextDocument(conn, tableDoc.docId, text, "Symbol library table");
    else { const made = await post(`/api/projects/${p.projectId}/docs`, { path: "sym-lib-table" }).catch(() => null); if (made && made.docId) { const r = await W.fetch(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: text }); if (r.ok) p.docs.push({ docId: made.docId, path: made.path || "sym-lib-table", docType: made.docType || "lib_table" } as DocEntry); } }
  }
  return { result: { ...out, id: `${lib}:${name}`, document: path } };
}

/**
 * split_symbol_units: the Symbol Editor's Edit > Split into Units (eeschema/symbol_split_units.cpp) on the schematic
 * engine here.  A big symbol (memory, FPGA, big MCU) is redrawn as units by function: memory data and command/address
 * per channel, FPGA banks, GPIO ports, buses, control, then power, ground and the unconnected pins.  Every pin keeps
 * its number, name, type, shape and alternates (the engine checks that before it answers).  With apply: true the
 * symbol is put back into its project symbol library.
 */
async function splitSymbolUnitsTool(req: Request): Promise<Reply> {
  const a = req.args || {};
  if (!nodeSchEngineAvailable()) throw new ToolError("Split into Units runs on KiCad's schematic engine, which is not available on this server.");
  const lib = typeof a.library === "string" ? a.library.trim() : ""; const name = typeof a.name === "string" ? a.name.trim() : "";
  let text = typeof a.symbol === "string" ? a.symbol : "";
  let have: DocEntry | null = null; let libText = ""; let old: string | null = null;
  const p = lib ? needProject(req) : null;
  const read = async (d: DocEntry) => { const r = await W.fetch(`/api/docs/${d.docId}/content?v=${Date.now()}`); if (!r.ok) throw new ToolError(`${d.path} could not be read (${r.status}).`); return r.text(); };
  if (lib) {
    if (!name) throw new ToolError("name is the symbol to split (its name in the library).");
    const tableDoc = p!.docs.find((d) => d.path === "sym-lib-table"); const rows = tableDoc ? parseLibTable(await read(tableDoc)) : [];
    const row = rows.find((r) => r.nickname === lib);
    if (row && !row.uri.startsWith("${KIPRJMOD}/")) throw new ToolError(`${lib} is not one of the project's own libraries.`);
    const path = row ? row.uri.slice(12) : `${lib}.kicad_sym`;
    have = p!.docs.find((d) => d.path === path) || null; if (!have) throw new ToolError(`The project has no symbol library ${lib} (${path}).`);
    libText = await read(have); old = symbolBlock(libText, name);
    if (!old) throw new ToolError(`${lib} has no symbol ${name}.`);
    const v = /\(version\s+(\d+)\)/.exec(libText);
    text = `(kicad_symbol_lib (version ${v ? v[1] : "20241209"}) (generator "junction")\n${old}\n)\n`;
  }
  if (!text.trim()) throw new ToolError("Give library and name (a symbol of a project library), or symbol (the symbol's or library's text).");
  const out: any = await nodeEngineDatasheet({ op: "split_units", symbol: text, name: lib ? name : (name || undefined), max_pins: typeof a.max_pins === "number" ? a.max_pins : 64, stack_power: a.stack_power === true });
  if (!out) throw new ToolError("The schematic engine did not start.");
  if (out.error) throw new ToolError(String(out.error));
  const result: Record<string, unknown> = { name: out.name, units: (out.units || []).map((u: any) => ({ unit: u.unit, name: u.name, pins: u.pins, numbers: a.list_pins === true ? u.numbers : undefined })), pins_checked: out.verified === true, notes: out.notes && out.notes.length ? out.notes : undefined };
  if (!lib || a.apply !== true) return { result: { ...result, symbol: lib ? undefined : out.symbol, note: lib ? "Nothing was changed: call again with apply: true to put the split symbol in the library." : "Put the symbol text into a library (or pass library and name with apply: true)." } };
  needWrite(req, p!);
  const next = libText.replace(old!, String(out.symbol).trim());
  if (!(await writeTextDocument(conn, have!.docId, next, "Split into Units"))) throw new ToolError(`${have!.path} could not be written.`);
  return { result: { ...result, id: `${lib}:${name}`, document: have!.path, applied: true, note: "Placed copies of this symbol in schematics keep their old drawing until they are updated from the library; then place the other units." } };
}

/**
 * import_gerbers: Gerber and drill files (and an IPC-D-356 netlist) into a new board of the project, as File > Import >
 * Gerber Files does (editor/pcbdialogs/gerber-import.ts): the server's kicad-cli gerber convert pcb
 * (gerbview/gerber_to_board.cpp) finds the layers, rebuilds the copper and gives it its nets.
 */
async function importGerbersTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; needWrite(req, p);
  const utf8b64 = (t: string): string => { const b = new TextEncoder().encode(t); let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
  if (!Array.isArray(a.files) || !a.files.length) throw new ToolError("files lists the Gerber and drill files: {name, content} (the file's text) or {name, data} (base64).");
  const files = a.files.map((f: any, i: number) => {
    if (!f || typeof f.name !== "string" || !f.name.trim()) throw new ToolError(`files[${i}] needs a name.`);
    if (typeof f.data === "string" && f.data.trim()) return { name: f.name, data: f.data.trim() };
    if (typeof f.content === "string") return { name: f.name, data: utf8b64(f.content) };
    throw new ToolError(`${f.name} needs content (its text) or data (base64).`);
  });
  const layers: Record<string, string> = {};
  if (a.layers && typeof a.layers === "object") for (const [k, v] of Object.entries(a.layers)) layers[k] = String(v);
  const body = { files, netlist: typeof a.netlist === "string" && a.netlist.trim() ? { name: "netlist.ipc", data: utf8b64(a.netlist) } : undefined, layers, name: typeof a.name === "string" ? a.name : undefined, dry_run: a.dry_run === true };
  const r = await post(`/api/projects/${p.projectId}/import/gerbers`, body);
  if (r && r.docId && r.path) p.docs.push({ docId: r.docId, path: r.path, docType: "kicad_pcb" } as DocEntry);
  return { result: { document: r.path || undefined, copper_layers: r.copper_layers, nets: r.nets, net_conflicts: r.net_conflicts || undefined, unplaced_test_points: r.unplaced_test_points || undefined, files: r.files,
    note: a.dry_run === true ? "Nothing was made; call again without dry_run to make the board." : `Made ${r.path}; open it with the other tools as document "${r.path}".` } };
}

/** git_sync: any git host over SSH or HTTPS, as File > Git Sync (SSH / Any Host) does (editor/git-remote.ts, src/git_remote.rs). */
async function gitSyncTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const base = `/api/projects/${p.projectId}/git-remote`;
  const action = String(a.action || "info");
  const link = (j: any) => j && j.linked ? { url: j.url, branch: j.branch, folder: j.subdir || "", auth: j.auth, public_key: j.publicKey || undefined, host_key_pinned: j.hostKeyPinned, linked_by: j.linkedBy || undefined, synced_at: j.syncedAt || undefined } : { linked: false };
  if (action === "info") { const j = await api(base); return { result: { ...link(j), note: j.linked ? undefined : "Not linked: action link with url (and auth) links it." } }; }
  if (action === "status") {
    const j = await post(`${base}/status`, {});
    return { result: { ...link(j), head: j.head, counts: j.counts, files: j.files, note: j.counts && j.counts.conflict ? "Files changed on both sides: pull merges them item by item, or resolve {path: online|remote|merge} picks a side." : undefined } };
  }
  needWrite(req, p);
  if (action === "link") {
    if (typeof a.url !== "string" || !a.url.trim()) throw new ToolError("url is the clone URL: git@host:path, ssh://... or https://...");
    const j = await post(base, { url: a.url, branch: a.branch || "", subdir: a.folder || "", auth: a.auth, username: a.username, token: a.token, new_key: a.new_key === true }, "PUT");
    return { result: { ...link(j), note: j.auth === "ssh" ? "Ask the person to add public_key to the repository as a deploy key (with write access to push), then call status." : "Call status to see what differs." } };
  }
  if (action === "unlink") { await api(base, { method: "DELETE" }); return { result: { linked: false } }; }
  if (action === "pull") {
    const j = await post(`${base}/pull`, { paths: Array.isArray(a.paths) ? a.paths : undefined, resolve: a.resolve && typeof a.resolve === "object" ? a.resolve : {} });
    return { result: { updated: j.updated, skipped: j.skipped, head: j.head, checkpoint: j.checkpoint || undefined } };
  }
  if (action === "push") {
    const j = await post(`${base}/push`, { paths: Array.isArray(a.paths) ? a.paths : undefined, message: typeof a.message === "string" ? a.message : undefined });
    return { result: { pushed: j.pushed, commit: j.commit, conflicts: j.conflicts || undefined, note: j.note } };
  }
  throw new ToolError("action is info, link, status, pull, push or unlink.");
}

/** teams: teams and the hosted Team plan (src/teams.rs, src/billing.rs, platform/teams). */
async function teamsTool(req: Request): Promise<Reply> {
  const a = req.args || {}; const action = String(a.action || "list");
  const findTeam = async (): Promise<any> => {
    const want = String(a.team || "").trim();
    if (!want) throw new ToolError("team is the team's id or exact name (list gives them).");
    const j = await api("/api/teams");
    const t = (j.teams || []).find((x: any) => x.id === want || x.name.toLowerCase() === want.toLowerCase());
    if (!t) throw new ToolError(`The person is in no team called "${want}". list shows their teams.`);
    return t;
  };
  const brief = (t: any) => ({ id: t.id, name: t.name, role: t.role, plan: t.plan, members: t.members, projects: t.projects });
  const findMember = (team: any): any => {
    const u = String(a.user || "").trim().replace(/^@/, "").toLowerCase();
    const m = (team.members || []).find((x: any) => String(x.id) === u || x.login.toLowerCase() === u);
    if (!m) throw new ToolError(`No member "${a.user}" in ${team.name}.`);
    return m;
  };
  if (action === "list") { const j = await api("/api/teams"); return { result: { teams: (j.teams || []).map(brief), note: (j.teams || []).length ? undefined : "The person is in no team yet: create makes one." } }; }
  if (action === "create") {
    if (typeof a.name !== "string" || !a.name.trim()) throw new ToolError("name is the team's name.");
    const j = await post("/api/teams", { name: a.name });
    return { result: { id: j.id, name: j.name, url: `/teams/${j.id}`, note: "The person owns it. invite adds people; move_project brings projects in." } };
  }
  const t = await findTeam();
  const full = async () => api(`/api/teams/${t.id}`);
  if (action === "get") {
    const j = await full();
    return { result: { id: j.id, name: j.name, my_role: j.myRole, member_role: j.memberRole, join_domain: j.joinDomain || undefined,
      members: j.members.map((m: any) => ({ id: m.id, login: m.login, role: m.role })),
      invites: j.invites.length ? j.invites.map((i: any) => ({ url: i.url, invitee: i.invitee || "anyone with the link", role: i.role, expires: i.expiresAt })) : undefined,
      projects: j.projects, billing: billingBrief(j.billing), url: `/teams/${j.id}` } };
  }
  if (action === "invite") {
    const j = await post(`/api/teams/${t.id}/invites`, { invitee: typeof a.invitee === "string" ? a.invitee : "", role: a.role || "member" });
    return { result: { url: j.url, role: j.role, invitee: j.invitee || "anyone with the link", note: "Give the link to the person invited; it lasts 14 days." } };
  }
  if (action === "set_role") { const m = findMember(await full()); await post(`/api/teams/${t.id}/members/${m.id}`, { role: a.role }, "PATCH"); return { result: { user: m.login, role: a.role } }; }
  if (action === "remove_member") { const m = findMember(await full()); await api(`/api/teams/${t.id}/members/${m.id}`, { method: "DELETE" }); return { result: { user: m.login, removed: true } }; }
  if (action === "settings") {
    const j = await post(`/api/teams/${t.id}`, { name: a.name, memberRole: a.member_role, joinDomain: a.join_domain }, "PATCH");
    return { result: { ok: j.ok } };
  }
  if (action === "move_project") {
    const want = String(a.which_project || "").trim();
    if (!want) throw new ToolError("which_project is the project's id or exact name.");
    const ps = (await api("/api/projects")).projects || [];
    const p = ps.find((x: any) => x.projectId === want || x.name.toLowerCase() === want.toLowerCase());
    if (!p) throw new ToolError(`The person has no project "${want}".`);
    const into = String(a.team).toLowerCase() === "none" ? null : t.id;
    await post(`/api/projects/${p.projectId}/team`, { teamId: into }, "PUT");
    return { result: { project: p.name, team: into ? t.name : null } };
  }
  if (action === "audit") {
    const q = new URLSearchParams({ days: String(Math.min(30, Math.max(1, Number(a.days) || 30))) });
    const j = await api(`/api/teams/${t.id}/audit?${q}`);
    return { result: { days: j.days, events: j.events.slice(0, 200).map((e: any) => ({ at: e.at, who: e.actor || "Junction", action: e.action, target: e.target || undefined, details: Object.keys(e.meta || {}).length ? e.meta : undefined })) } };
  }
  if (action === "billing") {
    const j = await full();
    if (!j.billing.enabled) return { result: { plan: "self-hosted", note: "This server has no billing: every team has everything, with no limits." } };
    let link: string | undefined;
    if (a.manage) link = (await post(`/api/teams/${t.id}/billing/portal`, {})).url;
    else if (a.interval) link = (await post(`/api/teams/${t.id}/billing/checkout`, { interval: a.interval })).url;
    return { result: { ...billingBrief(j.billing), link, note: link ? "Give the person this link to open: payment happens on the payment provider's page, never here." : undefined } };
  }
  throw new ToolError("action is list, get, create, invite, set_role, remove_member, move_project, settings, audit or billing.");
}

/** enterprise: the team's enterprise service through /enterprise/api (approvals, ECOs, part library, AVL; junction-enterprise). */
async function enterpriseTool(req: Request): Promise<Reply> {
  const a = req.args || {}; const action = String(a.action || "status");
  const ent = await api("/api/enterprise");
  if (action === "status") return { result: ent.enabled ? { installed: true, admin: ent.admin, admin_url: ent.adminUrl, licence: ent.licence || undefined } : { installed: false, note: "This server has no enterprise service; approvals, change orders, the part library and the vendor list are not available." } };
  if (!ent.enabled) throw new ToolError("This server has no enterprise service installed.");
  const enc = encodeURIComponent;
  const team = async (): Promise<any> => {
    const want = String(a.team || "").trim();
    if (!want) throw new ToolError("team is the team's id or exact name (the teams tool lists them).");
    const t = ((await api("/api/teams")).teams || []).find((x: any) => x.id === want || x.name.toLowerCase() === want.toLowerCase());
    if (!t) throw new ToolError(`The person is in no team called "${want}".`);
    return t;
  };
  const projectId = async (want: unknown): Promise<string> => {
    const w = String(want || "").trim();
    if (!w) throw new ToolError("which_project is the project's id or exact name.");
    if (/^[0-9a-f-]{36}$/i.test(w)) return w;
    const list = await api("/api/projects"); const all: any[] = Array.isArray(list) ? list : (list.projects || []);
    const p = all.find((x: any) => String(x.name).toLowerCase() === w.toLowerCase());
    if (!p) throw new ToolError(`No project called "${w}".`);
    return p.projectId || p.id;
  };
  const item = async (it: any) => ({ project: await projectId(it && it.project), from: String((it && it.from) || ""), to: String((it && it.to) || "") });
  switch (action) {
    case "approvals": { const j = await api("/enterprise/api/approvals"); return { result: { waiting_for_you: j.waiting, all: j.requests.slice(0, 50), unread: j.unread } }; }
    case "decide": {
      if (!a.id) throw new ToolError("id is the approval request's id (approvals lists them).");
      if (a.decision !== "approve" && a.decision !== "reject") throw new ToolError("decision is approve or reject.");
      return { result: await post(`/enterprise/api/approvals/${enc(String(a.id))}`, { decision: a.decision, comment: String(a.comment || "") }) };
    }
    case "ecos": { const t = await team(); return { result: { team: t.name, ...(await api(`/enterprise/api/eco?team=${t.id}`)) } }; }
    case "create_eco": {
      const t = await team();
      if (typeof a.title !== "string" || !a.title.trim()) throw new ToolError("title is the change order's title.");
      const items = Array.isArray(a.items) ? await Promise.all(a.items.map(item)) : [];
      return { result: await post("/enterprise/api/eco", { team: t.id, title: a.title, reason: String(a.reason || ""), parts: Array.isArray(a.parts) ? a.parts.map(String) : [], items, submit: !!a.submit }) };
    }
    case "eco_action": {
      const t = await team();
      if (!a.number) throw new ToolError("number is the change order, e.g. ECO-0003.");
      const act = String(a.eco_action || "");
      if (act !== "add_item" && act !== "submit") throw new ToolError("eco_action is add_item or submit.");
      return { result: await post(`/enterprise/api/eco/${enc(String(a.number))}`, { team: t.id, action: act, item: act === "add_item" ? await item(a.item) : undefined }) };
    }
    case "bom_diff": {
      const p = await projectId(a.which_project);
      return { result: await api(`/enterprise/api/bom/diff?project=${p}&from=${enc(String(a.from || ""))}&to=${enc(String(a.to || ""))}`) };
    }
    case "parts": {
      const t = await team(); const q = new URLSearchParams({ team: t.id });
      for (const k of ["query", "state", "ipn", "mpn"]) if (typeof a[k] === "string" && a[k]) q.set(k === "query" ? "q" : k, a[k]);
      return { result: await api(`/enterprise/api/parts?${q}`) };
    }
    case "part": { if (!a.id) throw new ToolError("id is the part's id (parts lists them)."); return { result: await api(`/enterprise/api/parts/${enc(String(a.id))}/where-used`) }; }
    case "create_part": {
      const t = await team();
      if (typeof a.ipn !== "string" || !a.ipn.trim()) throw new ToolError("ipn is the new part's internal part number.");
      return { result: await post("/enterprise/api/parts", { team: t.id, ipn: a.ipn, mpn: a.mpn || "", manufacturer: a.manufacturer || "", description: a.description || "", symbol: a.symbol || "", footprint: a.footprint || "", datasheet: a.datasheet || "", attributes: a.attributes || {} }) };
    }
    case "part_state": {
      if (!a.id || !a.state) throw new ToolError("id is the part's id and state is draft, active, nrnd or obsolete.");
      return { result: await post(`/enterprise/api/parts/${enc(String(a.id))}/state`, { state: a.state, reason: String(a.reason || "") }) };
    }
    case "avl_check": { const p = await projectId(a.which_project); return { result: await api(`/enterprise/api/avl/check?project=${p}`) }; }
  }
  throw new ToolError(`Unknown action "${action}".`);
}

/** team_integrations: a team's webhooks and org API tokens (src/teamhooks.rs, src/tokens.rs; Enterprise plan). */
async function teamIntegrationsTool(req: Request): Promise<Reply> {
  const a = req.args || {}; const action = String(a.action || "list");
  const want = String(a.team || "").trim();
  if (!want) throw new ToolError("team is the team's id or exact name (the teams tool lists them).");
  const teams = (await api("/api/teams")).teams || [];
  const t = teams.find((x: any) => x.id === want || x.name.toLowerCase() === want.toLowerCase());
  if (!t) throw new ToolError(`The person is in no team called "${want}". The teams tool lists their teams.`);
  const base = `/api/teams/${t.id}`;
  const needId = (): number => { const n = Number(a.id); if (!Number.isInteger(n) || n <= 0) throw new ToolError("id is the webhook's or token's id (list gives them)."); return n; };
  const hook = (h: any) => ({ id: h.id, name: h.name || undefined, url: h.url, events: h.events, enabled: h.enabled, disabled_reason: h.disabledReason || undefined,
    last: h.lastAt ? { at: h.lastAt, status: h.lastStatus, error: h.lastError || undefined } : undefined });
  const token = (k: any) => ({ id: k.id, name: k.name, scope: k.scope, prefix: k.prefix, bot: k.bot, created_by: k.createdBy, expires: k.expiresAt || undefined,
    last_used: k.lastUsedAt || undefined, revoked: k.revokedAt || undefined, expired: k.expired || undefined });
  if (action === "list") {
    const [h, k] = await Promise.all([api(`${base}/webhooks`), api(`${base}/tokens`)]);
    return { result: { team: t.name, webhooks: h.webhooks.map(hook), events: h.events, tokens: k.tokens.map(token) } };
  }
  if (action === "create_webhook") {
    if (typeof a.url !== "string" || !a.url.trim()) throw new ToolError("url is the https endpoint.");
    const j = await post(`${base}/webhooks`, { url: a.url, name: typeof a.name === "string" ? a.name : "", events: Array.isArray(a.events) ? a.events : undefined });
    return { result: { ...hook(j), secret: j.secret, note: "Give the person the secret for their endpoint to check X-Junction-Signature; it is not shown again." } };
  }
  if (action === "update_webhook") {
    const j = await post(`${base}/webhooks/${needId()}`, { url: a.url, name: a.name, events: Array.isArray(a.events) ? a.events : undefined, enabled: a.enabled, rotateSecret: !!a.rotate_secret }, "PATCH");
    return { result: { ...hook(j), secret: j.secret || undefined } };
  }
  if (action === "delete_webhook") { await api(`${base}/webhooks/${needId()}`, { method: "DELETE" }); return { result: { deleted: true } }; }
  if (action === "test_webhook") { const j = await post(`${base}/webhooks/${needId()}/test`, {}); return { result: { ok: j.ok, status: j.status, error: j.error || undefined, ms: j.durationMs } }; }
  if (action === "deliveries") {
    const j = await api(`${base}/webhooks/${needId()}/deliveries`);
    return { result: { deliveries: j.deliveries.slice(0, 30).map((d: any) => ({ id: d.id, event: d.event, status: d.status, attempts: d.attempts, http: d.lastStatus ?? undefined, error: d.lastError || undefined, at: d.createdAt, next_try: d.nextAttemptAt || undefined })) } };
  }
  if (action === "create_token") {
    if (typeof a.name !== "string" || !a.name.trim()) throw new ToolError("name says what the token is for (CI, PLM sync, ...).");
    const j = await post(`${base}/tokens`, { name: a.name, scope: a.scope || "read", expiresInDays: a.expires_in_days });
    return { result: { ...token(j), token: j.token, note: "Give the person this token now: it is not shown again. Send it as Authorization: Bearer <token>." } };
  }
  if (action === "revoke_token") { await api(`${base}/tokens/${needId()}`, { method: "DELETE" }); return { result: { revoked: true } }; }
  throw new ToolError("action is list, create_webhook, update_webhook, delete_webhook, test_webhook, deliveries, create_token or revoke_token.");
}

function billingBrief(b: any): any {
  if (!b || !b.enabled) return { plan: "self-hosted", limits: "none" };
  return { plan: b.plan, editor_seats: b.editorSeats, max_editors: b.maxEditors ?? undefined,
    credits: { monthly: b.credits.monthly, used: b.credits.used, extra: b.credits.extra || undefined, left: b.credits.left },
    subscription: b.subscription ? { status: b.subscription.status, interval: b.subscription.interval, seats: b.subscription.seats, renews: b.subscription.currentPeriodEnd, trial_ends: b.subscription.trialEnd || undefined, cancels: b.subscription.cancelAtPeriodEnd || undefined } : undefined };
}

/** ideas: the public ideas board (/ideas, platform/home/IdeasPage.tsx, src/ideas.rs). */
async function ideasTool(req: Request): Promise<Reply> {
  const a = req.args || {}; const action = String(a.action || "list");
  const brief = (i: any) => ({ id: i.id, title: i.title, status: i.status, area: i.area, votes: i.votes, voted: i.voted || undefined, comments: i.comments, author: i.author || undefined, created: i.createdAt, excerpt: i.body || undefined, url: `/ideas/${i.id}` });
  const needId = (): string => { const id = String(a.id || ""); if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ToolError("id is the idea's id (list gives them)."); return id; };
  if (action === "list") {
    const q = new URLSearchParams({ status: String(a.status || "all"), sort: String(a.sort || "top"), limit: String(Math.min(200, Math.max(1, Number(a.limit) || 30))) });
    if (a.area) q.set("area", String(a.area)); if (typeof a.query === "string" && a.query.trim()) q.set("q", a.query.trim());
    const j = await api(`/api/ideas?${q}`);
    return { result: { ideas: (j.ideas || []).map(brief), counts: j.counts, note: (j.ideas || []).length ? undefined : "No idea matches: submit can post one." } };
  }
  if (action === "get") {
    const j = await api(`/api/ideas/${needId()}`);
    return { result: { ...brief(j), description: j.body, status_note: j.statusNote || undefined, duplicate_of: j.duplicate || undefined,
      comments: (j.commentList || []).map((c: any) => ({ id: c.id, author: c.author, text: c.body, created: c.createdAt })) } };
  }
  if (action === "submit") {
    if (typeof a.title !== "string" || !a.title.trim()) throw new ToolError("title says what the idea is (8 to 140 characters).");
    const j = await post("/api/ideas", { title: a.title, body: typeof a.description === "string" ? a.description : "", area: a.area || "other" });
    return { result: { id: j.id, title: j.title, votes: j.votes, url: `/ideas/${j.id}`, note: "Posted with the person's vote." } };
  }
  if (action === "vote") { const j = await post(`/api/ideas/${needId()}/vote`, { vote: a.vote !== false }); return { result: { id: j.id, votes: j.votes, voted: j.voted } }; }
  if (action === "comment") {
    if (typeof a.text !== "string" || !a.text.trim()) throw new ToolError("text is the comment.");
    const id = needId(); await post(`/api/ideas/${id}/comments`, { body: a.text }); return { result: { id, commented: true } };
  }
  if (action === "set_status") {
    const id = needId(); const j = await post(`/api/ideas/${id}`, { status: a.status, status_note: typeof a.note === "string" ? a.note : undefined, duplicate_of: a.duplicate_of || undefined }, "PATCH");
    return { result: { id, status: j.status, status_note: j.statusNote || undefined } };
  }
  throw new ToolError("action is list, get, submit, vote, comment or set_status.");
}

/** crash_reports: the desktop app's crash reports, for administrators (src/crash_reports.rs, common/crash_log.cpp). */
async function crashReportsTool(req: Request): Promise<Reply> {
  const a = req.args || {}; const action = String(a.action || "list");
  const needBug = (): string => { const b = String(a.bug || ""); if (!/^[0-9a-f]{16}$/.test(b)) throw new ToolError("bug is the bug's fingerprint (list gives them)."); return b; };
  if (action === "list") {
    const q = new URLSearchParams({ limit: String(Math.min(500, Math.max(1, Number(a.limit) || 30))) });
    if (a.status && a.status !== "all") q.set("status", String(a.status));
    if (typeof a.version === "string" && a.version.trim()) q.set("version", a.version.trim());
    if (typeof a.query === "string" && a.query.trim()) q.set("q", a.query.trim());
    const j = await api(`/api/admin/crash-reports?${q}`);
    return { result: { reports: j.reports, reports_last_week: j.reportsLastWeek, bugs: (j.bugs || []).map((b: any) => ({ bug: b.bug, status: b.status, fatal: b.fatal, kind: b.kind, message: b.message,
      program: b.program || undefined, reports: b.reports, last_week: b.lastWeek, first_seen: b.firstSeen, last_seen: b.lastSeen, versions: b.versions, systems: b.systems,
      fixed_in: b.fixedIn || undefined, note: b.note || undefined })), note: (j.bugs || []).length ? undefined : "No crash reports match." } };
  }
  if (action === "get") {
    if (a.id !== undefined && a.id !== null && a.id !== "") {
      const j = await api(`/api/admin/crash-reports/${Number(a.id)}`);
      return { result: j };
    }
    const j = await api(`/api/admin/crash-reports/bugs/${needBug()}`);
    return { result: { bug: j.bug, status: j.status, note: j.note || undefined, fixed_in: j.fixedIn || undefined, latest: j.latest,
      reports: j.reports.map((r: any) => ({ id: r.id, version: r.version, os: r.os, program: r.program, received: r.received })) } };
  }
  if (action === "set_status") {
    const bug = needBug();
    if (!["open", "fixed", "ignored"].includes(String(a.status))) throw new ToolError("status is open, fixed or ignored.");
    const j = await post(`/api/admin/crash-reports/bugs/${bug}`, { status: a.status, note: typeof a.note === "string" ? a.note : undefined,
      fixed_in: typeof a.fixed_in === "string" ? a.fixed_in : undefined }, "PATCH");
    return { result: { bug, status: j.status, fixed_in: j.fixedIn || undefined, note: j.note || undefined } };
  }
  throw new ToolError("action is list, get or set_status.");
}

/** email_addresses: the site's email addresses through Cloudflare Email Routing, for administrators (src/email_routing.rs). */
async function emailAddressesTool(req: Request): Promise<Reply> {
  const a = req.args || {}; const action = String(a.action || "list");
  const needId = (): string => { const id = String(a.id || ""); if (!/^[0-9A-Za-z]{1,64}$/.test(id)) throw new ToolError("id is the address's or inbox's id (list gives them)."); return id; };
  const needTo = (): string => { const t = typeof a.forward_to === "string" ? a.forward_to.trim() : ""; if (!t) throw new ToolError("forward_to is the inbox mail goes to."); return t; };
  const verifyNote = (j: any, to: string): string | undefined => j && j.inboxVerified === false ? `Cloudflare mailed ${to} a verification link; nothing is forwarded there until it is clicked.` : undefined;
  if (action === "list") {
    const j = await api("/api/admin/email");
    if (!j.configured) return { result: { configured: false, domain: j.domain, note: "Email addresses need KC_CLOUDFLARE_API_TOKEN on the server (Docs > Email addresses)." } };
    return { result: { domain: j.domain, receiving: j.enabled, status: j.status, addresses: (j.routes || []).map((r: any) => ({ id: r.id, address: r.address, forward_to: r.forwardTo, action: r.action, enabled: r.enabled })),
      catch_all: { enabled: j.catchAll.enabled, action: j.catchAll.action, forward_to: j.catchAll.forwardTo }, inboxes: j.destinations,
      note: j.enabled ? undefined : "Email Routing is off, so no mail is received: call with action enable." } };
  }
  if (action === "enable") return { result: await post("/api/admin/email/enable", {}) };
  if (action === "create") {
    const address = typeof a.address === "string" ? a.address.trim() : ""; if (!address) throw new ToolError("address is the new address, such as hello.");
    const to = needTo(); const j = await post("/api/admin/email/routes", { address, forward_to: to, name: typeof a.name === "string" ? a.name : undefined });
    return { result: { address: j.route && j.route.address, id: j.route && j.route.id, forward_to: to, note: verifyNote(j, to) } };
  }
  if (action === "update") {
    const id = needId(); const body: any = {};
    if (typeof a.forward_to === "string" && a.forward_to.trim()) body.forward_to = a.forward_to.trim();
    if (typeof a.enabled === "boolean") body.enabled = a.enabled;
    if (!Object.keys(body).length) throw new ToolError("Give forward_to, enabled or both.");
    const j = await post(`/api/admin/email/routes/${id}`, body, "PATCH");
    return { result: { ...j.route, note: body.forward_to ? verifyNote(j, body.forward_to) : undefined } };
  }
  if (action === "delete") return { result: await api(`/api/admin/email/routes/${needId()}`, { method: "DELETE" }) };
  if (action === "catch_all") {
    if (typeof a.enabled !== "boolean") throw new ToolError("enabled is true (forward every other address to forward_to) or false (drop it).");
    const to = a.enabled ? needTo() : undefined;
    const j = await post("/api/admin/email/catch-all", { enabled: a.enabled, forward_to: to }, "PUT");
    return { result: { ...j.catchAll, note: to ? verifyNote(j, to) : undefined } };
  }
  if (action === "add_inbox") { const to = needTo(); const j = await post("/api/admin/email/destinations", { email: to }); return { result: { ...j, note: j.verified ? undefined : `Cloudflare mailed ${to} a verification link.` } }; }
  if (action === "remove_inbox") return { result: await api(`/api/admin/email/destinations/${needId()}`, { method: "DELETE" }) };
  throw new ToolError("action is list, enable, create, update, delete, catch_all, add_inbox or remove_inbox.");
}

/** footprint_wizard: the built-in IPC-7351B land pattern wizards of the Footprint Wizard (plugins/ipc7351.ts). */
async function footprintWizardTool(req: Request): Promise<Reply> {
  const a = req.args || {};
  const pagesOf = (out: any) => out.pages.map((pg: any) => ({ page: pg.name, parameters: pg.params.map((q: any) => ({ name: q.name, value: q.value, units: q.units, hint: q.hint || undefined })) }));
  if (!a.wizard) return { result: { wizards: IPC_WIZARDS.map((w) => { const out: any = ipcWizardCall(w.id, { op: "reset" }); return { wizard: w.id, name: w.name, description: w.description, pages: pagesOf(out) }; }),
    note: "Build one with wizard and values {parameter name: value} taken from the datasheet's package drawing (min / max dimensions)." } };
  const w = IPC_WIZARDS.find((x) => x.id === a.wizard || x.name === a.wizard); if (!w) throw new ToolError(`There is no wizard "${a.wizard}"; the wizards are ${IPC_WIZARDS.map((x) => x.id).join(", ")}.`);
  const base: any = ipcWizardCall(w.id, { op: "reset" }); const given = a.values && typeof a.values === "object" ? a.values as Record<string, unknown> : {};
  const known = new Set<string>(); const values = base.pages.map((pg: any) => pg.params.map((q: any) => { for (const key of [`${pg.name}/${q.name}`, q.name]) if (key in given) { known.add(key); return String(given[key]); } return q.value; }));
  const unknown = Object.keys(given).filter((k) => !known.has(k));
  if (unknown.length) throw new ToolError(`${w.name} has no parameter ${unknown.map((u) => `"${u}"`).join(", ")}; call footprint_wizard without wizard to list each wizard's parameters.`);
  const out: any = ipcWizardCall(w.id, { op: "build", values }); ipcWizardCall(w.id, { op: "reset" });
  if (!out.footprint) throw new ToolError(`The wizard did not build a footprint: ${out.messages || "check the values"}`);
  const fpName = (/\(footprint\s+"([^"]+)"/.exec(out.footprint) || [])[1] || w.id;
  const pads = (out.footprint.match(/\(pad\s/g) || []).length;
  const lib = typeof a.library === "string" && a.library.trim() ? a.library.trim() : "Wizard";
  return { result: { wizard: w.id, name: fpName, fpid: `${lib}:${fpName}`, pads, messages: out.messages || undefined, parameters: pagesOf(out), footprint: out.footprint,
    note: `Put it on the board by giving the symbol's Footprint field "${lib}:${fpName}" and passing footprints {"${lib}:${fpName}": footprint} to apply_changes update_from_schematic.` } };
}

/**
 * plan_routes: Route > Route Planner (editor/pcbdialogs/route-planner.ts, pcbnew/analysis/autoroute/ar_router_planner.cpp)
 * on the board engine here: the open connections' order, corridors, blockers, congestion and probe lines.  Nothing is laid.
 */
async function planRoutesTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  if (!nodeEngineAvailable()) throw new ToolError("The route planner runs on the board engine, which is not available on this server.");
  const rq: Record<string, unknown> = { kind: "route_plan", time_s: typeof a.time_s === "number" ? a.time_s : 6, max_rows: typeof a.max_rows === "number" ? a.max_rows : 60 };
  if (Array.isArray(a.nets)) rq.nets = a.nets.map(String);
  if (typeof a.ref === "string" && a.ref.trim()) rq.ref = a.ref.trim();
  if (a.box !== undefined) {
    if (!Array.isArray(a.box) || a.box.length !== 4 || !a.box.every((v: unknown) => typeof v === "number" && isFinite(v))) throw new ToolError("box is [x0, y0, x1, y1] in mm.");
    rq.box = a.box;
  }
  if (a.probes !== undefined) {
    if (!Array.isArray(a.probes)) throw new ToolError("probes is a list of {from: [x, y], to: [x, y], layer?, net?}.");
    rq.probes = a.probes;
  }
  return withDocument(req, a.document || "board", async (sess, doc) => {
    if (doc.type !== "pcb") throw new ToolError("plan_routes works on a board; name the board document.");
    const pro = await projectFile(p), dru = await rulesFile(p);
    const plan: any = await nodeEngineAnalysis({ pcb: engineBoardText(sess, doc), pro, dru }, rq);
    if (!plan) throw new ToolError("This server's board engine has no route planner yet; it comes with the next engine build.");
    if (plan.error) throw new ToolError(plan.error);
    const note = !plan.in_scope ? "Nothing to route in scope: every connection here is made."
      : plan.blocked && plan.blocked.length ? "Move or reroute what blocked lists first (or give those nets another layer), then route order from the top with route, route_bus or sketch_route edits in apply_changes, and call plan_routes again."
      : "Route order from the top with route, route_bus or sketch_route edits in apply_changes (a corridor's points are a good path), then call plan_routes again: what is routed drops out.";
    return { result: Object.assign({ document: sess.entry.path }, plan, { note }) };
  });
}

/**
 * main_paths: View > Main Path View (editor/pcbdialogs/main-paths.ts, pcbnew/analysis/main_paths.cpp) on the board
 * engine here: the connections between the main devices with the small parts folded away, or the supply rails.
 */
async function mainPathsTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  if (!nodeEngineAvailable()) throw new ToolError("Main Path View runs on the board engine, which is not available on this server.");
  const mode = a.mode === undefined ? "main" : String(a.mode);
  if (mode !== "main" && mode !== "power") throw new ToolError("mode is main or power.");
  const rq: Record<string, unknown> = { kind: "main_paths", mode, max_lines: typeof a.max_lines === "number" ? a.max_lines : 200 };
  if (typeof a.min_pads === "number") rq.min_pads = a.min_pads;
  if (typeof a.max_mm === "number") rq.max_mm = a.max_mm;
  if (Array.isArray(a.nets)) rq.nets = a.nets.map(String);
  return withDocument(req, a.document || "board", async (sess, doc) => {
    if (doc.type !== "pcb") throw new ToolError("main_paths works on a board; name the board document.");
    const pro = await projectFile(p), dru = await rulesFile(p);
    const r: any = await nodeEngineAnalysis({ pcb: engineBoardText(sess, doc), pro, dru }, rq);
    if (!r) throw new ToolError("This server's board engine has no Main Path View yet; it comes with the next engine build.");
    if (r.error) throw new ToolError(r.error);
    return { result: Object.assign({ document: sess.entry.path }, r) };
  });
}

/** The wire changes that move the footprints to placements (router/place.ts placementChanges, by id). */
function placementWireChanges(doc: any, placements: any[]): any[] {
  const k: any = design.K(), P: any = (globalThis as any).PcbTools; const out: any[] = [];
  const norm = (d: number): number => ((Math.round(d * 1e6) / 1e6) % 360 + 360) % 360;
  for (const pl of placements) {
    const it = doc.items.get(pl.id); if (!it || it.kind !== "footprint") continue;
    out.push(...P.transformChanges(doc, [it.id], (node: any) => {
      const layer = k.kid(node, "layer"); const back = !!layer && k.str(layer[1]) === "B.Cu"; let [x, y, rot] = k.atOf(node);
      if ((pl.side === "back") !== back) { P.flipNode(node, x, doc); [x, y, rot] = k.atOf(node); }
      const turn = norm(pl.rot - rot); if (turn) P.rotateNode(node, x, y, turn);
      if (Math.abs(pl.x - x) > 1e-9 || Math.abs(pl.y - y) > 1e-9) P.translateNode(node, pl.x - x, pl.y - y);
      return Math.abs(pl.x - x) > 1e-9 || Math.abs(pl.y - y) > 1e-9 || turn !== 0 || (pl.side === "back") !== back;
    }));
  }
  return out;
}

/**
 * layout_candidates: Tools > Layout Candidates (editor/pcbdialogs/layout-candidates.ts, pcbnew/analysis/layout_candidates.cpp)
 * on the board engine here.  find: Auto Place run several ways, each scored, with the board as it stands for
 * comparison.  apply: one candidate placed on the board (apply_changes move edits: undoable, can be proposed).
 * branches: the named candidates saved as branches of the project, each starting with that placement.
 * The same count, seed, spacing and parts give the same candidates, so a name from find means the same placement later.
 */
async function layoutCandidatesTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  if (!nodeEngineAvailable()) throw new ToolError("Layout Candidates runs on the board engine, which is not available on this server.");
  const mode = a.mode === undefined ? "find" : String(a.mode);
  if (!["find", "apply", "branches"].includes(mode)) throw new ToolError("mode is find, apply or branches.");
  if (mode !== "find") needWrite(req, p);
  // Apply goes through applyChanges. Branch creation writes the placement directly.
  if (mode === "branches") requireSheetReview(req);
  const rq: Record<string, unknown> = { kind: "layout_candidates", count: typeof a.count === "number" ? a.count : 4, seed: typeof a.seed === "number" ? a.seed : 1, preview: false };
  if (typeof a.spacing === "number") rq.spacing = a.spacing;
  if (Array.isArray(a.parts) && a.parts.length) rq.footprints = a.parts.map((x: unknown) => (typeof x === "string" ? { ref: x } : x));
  if (a.outline) rq.outline = a.outline;
  if (a.fit === true) rq.fit = true;
  if (typeof a.max_fill === "number") rq.maxFill = a.max_fill;
  if (a.weights && typeof a.weights === "object") rq.weights = a.weights;
  const names: string[] = (Array.isArray(a.candidates) ? a.candidates : a.candidate !== undefined ? [a.candidate] : []).map((x: unknown) => String(x).trim().toUpperCase().replace(/^LAYOUT\s+/, ""));
  if (mode !== "find" && !names.length) throw new ToolError(mode === "apply" ? "candidate is the name of the one to place (A, B, ...), from mode find." : "candidates is the list of names to save as branches ([\"A\", \"C\"]), from mode find.");
  if (mode === "apply" && names.length !== 1) throw new ToolError("apply places one candidate.");
  let moves: any[] | null = null, title = "";
  const out = await withDocument(req, a.document || "board", async (sess, doc) => {
    if (doc.type !== "pcb") throw new ToolError("layout_candidates works on a board; name the board document.");
    const pro = await projectFile(p), dru = await rulesFile(p);
    const r: any = await nodeEngineAnalysis({ pcb: engineBoardText(sess, doc), pro, dru }, rq);
    if (!r) throw new ToolError("This server's board engine has no Layout Candidates yet; it comes with the next engine build.");
    if (r.error) throw new ToolError(r.error);
    const list: any[] = r.candidates || [];
    const show = (c: any) => ({ candidate: c.name, rank: c.rank, score: c.score, cost: c.cost, choice: c.choice, seed: c.seed, spacing: c.spacing, metrics: c.metrics, groups: c.groups, moves: c.placements.length,
      placements: a.with_placements === true ? c.placements.map((m: any) => ({ ref: m.ref, x: m.x, y: m.y, rotation: m.rot, side: m.side })) : undefined });
    const byName = (n: string) => { const c = list.find((x) => x.name === n); if (!c) throw new ToolError(`There is no candidate ${n}; this run made ${list.map((x) => x.name).sort().join(", ")}.`); return c; };
    if (mode === "find") {
      return { result: { document: sess.entry.path, current: { score: r.current.score, cost: r.current.cost, metrics: r.current.metrics }, candidates: list.map(show), weights: r.weights,
        note: "Best first; lower cost is better and the best scores 100. metrics: ratsnest = mm left to route, crossings = connections that cross, peak = the busiest spot's routing demand over capacity (1 = full), overflow = percent of the board over capacity. mode apply with candidate places one; mode branches with candidates saves them as branches to route and compare (same count, seed, spacing and parts)." } };
    }
    if (mode === "apply") {
      const c = byName(names[0]); title = `Layout candidate ${c.name}`;
      moves = c.placements.map((m: any) => ({ op: "move", id: m.id, x: m.x, y: m.y, rotation: m.rot, side: m.side }));
      return { result: null };
    }
    const made: any[] = [];
    for (const n of names) {
      const c = byName(n); const changes = placementWireChanges(doc, c.placements);
      if (!changes.length) { made.push({ candidate: n, error: "it moves nothing" }); continue; }
      const m = c.metrics; let name = `Layout ${c.name}`, res: any = null, err = "";
      const description = `Layout candidate ${c.name} (${c.choice}): score ${c.score}, ${Math.round(m.ratsnest)} mm to route, ${m.crossings} crossings, busiest spot ${Math.round(m.peak * 100)} %, ${m.clashes} clashes.`;
      for (let i = 1; i < 30 && !res && !err; i++) {
        try { res = await post(`/api/projects/${p.projectId}/branches`, { name, description, edits: [{ docId: sess.entry.docId, changes }] }); }
        catch (e) { const msg = e instanceof Error ? e.message : String(e); if (/already a branch/i.test(msg)) name = `Layout ${c.name} (${i + 1})`; else err = msg; }
      }
      made.push(res ? { candidate: n, branch: name, project: res.projectId, score: c.score, metrics: c.metrics } : { candidate: n, error: err || "no free branch name" });
    }
    return { result: { document: sess.entry.path, branches: made, note: "Each branch is the project with that placement as its first edit. Work in one by passing its project id; compare_versions and the History pane's Branches merge the chosen one into main." } };
  });
  if (mode === "apply" && moves) return applyChanges(Object.assign({}, req, { tool: "apply_changes", args: { project: a.project, document: a.document || "board", title, edits: moves, propose: a.propose === true, dry_run: a.dry_run === true } }));
  return out as Reply;
}

/**
 * design_assertions: the checks requirements carry (Inspect > Requirements, pcbnew/analysis/design_assertions.cpp),
 * measured on the board engine here.  run keeps the outcome with each requirement (met / failed) unless the
 * connection is read-only; with strict it answers an error when one fails, so a CI job can gate on it.
 */
async function designAssertionsTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "list");
  const all = async () => ((await api(`/api/projects/${p.projectId}/requirements`)).requirements || []) as any[];
  const show = (r: any) => ({ key: r.key, title: r.title, status: r.status, assertion: r.assertion || "", result: r.result ? { pass: r.result.pass, at: r.result.at, lines: r.result.lines } : null });
  const engine = async (rq: Record<string, unknown>): Promise<any> => {
    if (!nodeEngineAvailable()) throw new ToolError("Assertions are measured by the board engine, which is not available on this server.");
    return withDocument(req, a.document || "board", async (sess, doc) => {
      if (doc.type !== "pcb") throw new ToolError("Assertions are measured on a board; name the board document.");
      const pro = await projectFile(p), dru = await rulesFile(p);
      const r: any = await nodeEngineAnalysis({ pcb: engineBoardText(sess, doc), pro, dru }, Object.assign({ kind: "design_assertions" }, rq));
      if (!r) throw new ToolError("This server's board engine has no design assertions yet; they come with the next engine build.");
      if (r.error) throw new ToolError(r.error);
      return Object.assign(r, { __doc: sess.entry.docId, __path: sess.entry.path });
    });
  };
  const SYNTAX = "One check per line: length NETS <= 50 mm | match NETS within 0.5 mm | impedance NETS [diff] 90 ohm +-10% | decap PARTS within 2 mm | ir_drop NET <= 3 % [at 1.5 A] [from U4] | vias NETS <= 2 | width NETS >= 0.5 mm | routed NETS | distance Y1 U1 <= 5 mm. Nets are names, globs (DDR_DQ*) or class:Name.";
  if (action === "list") return { result: { assertions: (await all()).filter((r) => r.assertion).map(show), syntax: SYNTAX } };
  if (action === "parse" || action === "try") {
    if (typeof a.assertion !== "string" || !a.assertion.trim()) throw new ToolError("assertion is the text to read. " + SYNTAX);
    if (action === "parse") { const r = await engine({ parse: a.assertion }); return { result: { lines: r.lines, errors: r.errors.length ? r.errors : undefined, syntax: r.errors.length ? SYNTAX : undefined } }; }
    const r = await engine({ assertions: [{ id: 0, text: a.assertion }] });   // measured, nothing kept
    return { result: { document: r.__path, pass: r.results.length ? r.results[0].pass : null, lines: r.results.length ? r.results[0].lines : [] } };
  }
  if (action === "run") {
    const rows = (await all()).filter((r) => r.assertion && (!a.key || r.key === String(a.key)));
    if (!rows.length) return { result: { passed: 0, failed: 0, results: [], note: a.key ? `Requirement ${a.key} has no assertion.` : "No requirement carries an assertion yet: action add or set gives one. " + SYNTAX } };
    const r = await engine({ assertions: rows.map((x) => ({ id: x.id, key: x.key, text: x.assertion })) });
    let kept = false;
    if (req.canWrite && p.role === "editor" && a.keep !== false) {
      try { await post(`/api/projects/${p.projectId}/requirements/results`, { docId: r.__doc, results: r.results.map((x: any) => ({ id: x.id, pass: x.pass, lines: x.lines })) }); kept = true; } catch { kept = false; }
    }
    const results = r.results.map((x: any) => ({ key: x.key, pass: x.pass, lines: x.lines.map((l: any) => ({ line: l.line, pass: l.pass, measured: l.measured, unit: l.unit || undefined, limit: l.limit, detail: l.detail, at: l.at, per: a.detail === true ? l.per : undefined })) }));
    const failing = results.filter((x: any) => !x.pass).map((x: any) => x.key);
    if (a.strict === true && failing.length) throw new ToolError(`ASSERTIONS_FAILED: ${failing.length} of ${results.length} fail (${failing.join(", ")}). ` + results.filter((x: any) => !x.pass).map((x: any) => { const l = x.lines.find((y: any) => !y.pass); return `${x.key}: ${l.line} - ${l.detail}`; }).join("; "));
    return { result: { document: r.__path, passed: r.passed, failed: r.failed, failing: failing.length ? failing : undefined, results, kept, note: kept ? "Kept with the requirements: each one's status is now met or failed (waived ones stay waived)." : undefined } };
  }
  needWrite(req, p);
  if (action === "add") {
    if (typeof a.title !== "string" || !a.title.trim()) throw new ToolError("title is required.");
    if (typeof a.assertion !== "string" || !a.assertion.trim()) throw new ToolError("assertion is required. " + SYNTAX);
    if (nodeEngineAvailable()) { const r = await engine({ parse: a.assertion }); if (r.errors.length) throw new ToolError(r.errors.map((e: any) => `"${e.line}": ${e.message}`).join(" ") + " " + SYNTAX); }
    return { result: show(await post(`/api/projects/${p.projectId}/requirements`, { key: a.key || undefined, title: a.title, text: typeof a.text === "string" ? a.text : "", assertion: a.assertion, verification: "analysis" })) };
  }
  const key = String(a.key || "").trim(); if (!key) throw new ToolError("key is required (REQ-3).");
  const row = (await all()).find((x) => x.key === key); if (!row) throw new ToolError(`There is no requirement ${key}.`);
  if (action === "set") {
    if (typeof a.assertion !== "string") throw new ToolError("assertion is the new text (empty removes it). " + SYNTAX);
    if (a.assertion.trim() && nodeEngineAvailable()) { const r = await engine({ parse: a.assertion }); if (r.errors.length) throw new ToolError(r.errors.map((e: any) => `"${e.line}": ${e.message}`).join(" ") + " " + SYNTAX); }
    return { result: show(await post(`/api/requirements/${row.id}`, { assertion: a.assertion }, "PATCH")) };
  }
  if (action === "remove") return { result: show(await post(`/api/requirements/${row.id}`, { assertion: "" }, "PATCH")) };
  throw new ToolError("action is list, run, try, parse, add, set or remove.");
}

/**
 * enclosure_from_board: Tools > Enclosure from Board (editor/pcbdialogs/enclosure.ts, pcbnew/analysis/enclosure.cpp) on the
 * board engine here.  The plan always; with format step or stl the case itself, built by the part studio's kernel
 * (the board-enclosure feature) and stored as a download; with part_studio a .jpart holding it in the project:
 * the same one on every call (mcp/enclosure-studio.ts), brought up to date (an undo record is left).  The part studio
 * holds the board, the enclosure with the plan's options and a Board fit check; the enclosure follows the board
 * (mechanical/board/enclosure-follow.ts), planned again by the engine here whenever a cad_ tool builds the studio.
 */
installEnclosurePlanner();
async function enclosureTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  if (!nodeEngineAvailable()) throw new ToolError("The enclosure planner runs on KiCad's board engine, which is not available on this server.");
  const format = String(a.format || "plan").toLowerCase().replace("stp", "step");
  if (!["plan", "step", "stl"].includes(format)) throw new ToolError("format is plan, step or stl.");
  if (a.part_studio === true && (!req.canWrite || p.role !== "editor")) throw new ToolError(!req.canWrite ? "This connection was allowed to read only, so it cannot add a part studio." : `This person can only view "${p.name}".`);
  const keys = ["wall", "floor", "gap", "topClearance", "bottomClearance", "minStandoff", "lip", "lipHeight", "lipClearance", "screw", "lidScrews", "openings", "openingClearance", "edgeReach", "vents", "ventWidth", "ventPitch", "skip"];
  const snake = (k: string): string => k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
  const options: Record<string, unknown> = {};
  const given = a.options && typeof a.options === "object" ? a.options : {};
  for (const k of keys) { const v = given[k] !== undefined ? given[k] : given[snake(k)] !== undefined ? given[snake(k)] : a[snake(k)]; if (v !== undefined) options[k] = v; }
  return withDocument(req, a.document || "board", async (sess, doc) => {
    if (doc.type !== "pcb") throw new ToolError("enclosure_from_board works on a board; name the board document.");
    const pro = await projectFile(p), dru = await rulesFile(p);
    const need = format !== "plan" || a.part_studio === true || a.recipe === true;
    const boardText = engineBoardText(sess, doc);
    const plan: any = await nodeEngineAnalysis({ pcb: boardText, pro, dru }, { kind: "enclosure", options, recipe: need });
    if (!plan) throw new ToolError("This server's board engine has no enclosure planner yet; it comes with the next engine build.");
    if (plan.error) throw new ToolError(plan.error);
    const stem = (sess.entry.path.split("/").pop() || "board").replace(/\.kicad_pcb$/, "") + "-enclosure";
    const out: any = { document: sess.entry.path, frame: plan.frame, size_mm: plan.size, z: plan.z, standoff_height: plan.standoffHeight, tallest: plan.tallest, holes: plan.holes, openings: plan.openings,
      vents: plan.vents, screws: plan.screws, warnings: plan.warnings, options: plan.options };
    if (a.recipe === true) out.bodies = plan.bodies;
    const params = { bodies: plan.bodies, bottom: plan.z.bottom, top: plan.z.top, printable: format === "stl", spread: format === "stl" ? Math.ceil(plan.size[0] + 10) : 0 };
    if (format !== "plan") {
      const M = await import("../../mechanical/mcp/api");
      const file = await M.featureModelFile([{ id: "enclosure", type: "board-enclosure", name: "Enclosure", suppressed: false, params: params as never }], format as "step" | "stl");
      const link = await storeExport(p, `${stem}.${format}`, file.data, a.__site);
      out.file = { name: link.file, format, parts: file.parts, download: link.download, size_kb: Math.round(file.data.length / 102.4) / 10,
        note: format === "stl" ? "Laid out to print: the base on its floor, the lid beside it turned over onto its top." : "Base and Lid as named parts, in the frame of the board's own STEP export (z = 0 at the board's back face)." };
    }
    if (a.part_studio === true) {
      const M = await import("../../mechanical/mcp/api"), A = await import("../../mechanical/api");
      // one part studio per board (or per `name`): a second call brings it up to date instead of adding another
      const S = await import("./enclosure-studio");
      const where = S.enclosureStudio(p.docs, stem, a.name);
      // which board the recipe was planned for: kept in the feature, so a version of the part studio says so
      const builtFor = { board: sess.entry.docId, path: sess.entry.path, seq: Number((sess as any).seq ?? (sess as any).lastSeq) || 0, fingerprint: A.fingerprint(boardText), at: new Date().toISOString() };
      const follows = "The enclosure in the part studio follows the board: it is planned again when the board's outline, mounting holes or parts change, in an open part studio and whenever a cad_ tool builds it. Its options (wall, gap, lip, vents, ...) are the feature's parameters (cad_edit_features). The Board fit feature there reports parts that run into the case or come too close (cad_get_features shows its note).";
      const fresh = A.enclosureParams(plan, sess.entry.docId, builtFor);
      let studioEntry: any = null, record: any;
      const updated = where.existing ? await M.setFeatureParamsByType(req as never, where.existing as never, "board-enclosure", fresh as never) : false;
      if (where.existing && updated) {
        studioEntry = where.existing;
        if (updated.changes) record = { docId: where.existing.docId, title: `Enclosure from board in ${where.existing.path}`, edits: ["replaced the enclosure's plan"], undo: { domain: "mechanical", inverse: updated.inverse } };
        out.part_studio = { path: where.existing.path, updated: true, note: `The enclosure in this part studio was replaced by the new plan (features added after it are rebuilt on it; undo_changes takes it back). ${follows} Give name to make a second enclosure beside it.` };
      } else {
        const path = where.existing ? S.freeEnclosurePath(p.docs, where.path) : where.path;
        const sorted = (v: unknown): string => Array.isArray(v) ? "[" + v.map(sorted).join(",") + "]" : v && typeof v === "object" ? "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + sorted((v as Record<string, unknown>)[k])).join(",") + "}" : JSON.stringify(v);
        const items = [...A.enclosureStudioItems(plan, sess.entry.docId, builtFor), { id: "studio", rollback: null, type: "studio", units: "mm" }].sort((x: any, y: any) => (x.id < y.id ? -1 : 1));
        const made = await M.createDocument(req as never, p as never, path, '{"junction":"part-studio","version":1,"items":[\n' + items.map(sorted).join(",\n") + "\n]}\n", "part-studio");
        studioEntry = made;
        // the new document is the change: undo_changes puts it in the project's trash, redo_changes brings it back (mechanical/mcp/model.ts undoDocuments)
        record = { docId: made.docId, title: `Enclosure from board: new part studio ${made.path}`, edits: [`made ${made.path}`], undo: { domain: "mechanical", inverse: [], created: [made.path] } };
        out.part_studio = { path: made.path, updated: false, note: `Open it in the editor with Mechanical CAD on; cad_export writes it as STEP, STL or 3MF, and the cad_ tools edit it; undo_changes takes the new part studio away again. ${follows}${where.existing ? ` ${where.existing.path} has no enclosure feature any more, so a new part studio was made.` : ""}` };
      }
      out.part_studio.built_for = { board: builtFor.path, change: builtFor.seq, fingerprint: builtFor.fingerprint };
      // the Board fit check of that part studio, on the board as it is now
      try {
        const st = M.studioOf(req as never, studioEntry as never), built = await st.regen(await st.doc());
        const fit = Object.values(((built.engine.state as any).extras || {})["board-fit"] || {})[0] as any;
        if (fit) out.part_studio.board_fit = { fits: !fit.findings.length, clearance_mm: fit.clearance, parts_checked: fit.parts, problems: fit.findings.slice(0, 20).map((x: any) => ({ part: x.part, body: x.body, problem: x.kind, distance_mm: x.distance, ...(x.overlap ? { overlap_mm3: x.overlap } : {}) })), tightest: fit.nearest };
        else out.part_studio.board_fit = { note: "This part studio has no Board fit feature (it was made before the check existed); add one with cad_edit_features { add: { type: \"board-fit\" } } after a Board feature." };
      } catch (e) { out.part_studio.board_fit = { note: `The fit could not be checked now: ${e instanceof Error ? e.message : String(e)} cad_get_features on the part studio shows the Board fit feature's note.` }; }
      if (record) out.__record = record;
    }
    out.summary = `Outside ${plan.size.map((v: number) => Math.round(v * 10) / 10).join(" x ")} mm; ${plan.holes.length} standoff${plan.holes.length === 1 ? "" : "s"} ${plan.standoffHeight} mm high; ${plan.openings.length} opening${plan.openings.length === 1 ? "" : "s"} (${plan.openings.map((o: any) => `${o.ref} ${o.side}`).join(", ") || "none"})${plan.screws.size ? `; ${plan.screws.count} x ${plan.screws.size} x ${plan.screws.length || "?"} mm screws` : ""}.`;
    const record = out.__record; delete out.__record;
    return record ? { result: out, record } : { result: out };
  });
}

/**
 * part_from_datasheet: New Symbol / Footprint from Datasheet (editor/datasheet.ts, common/datasheet/datasheet_part.cpp)
 * on the schematic engine here.  The server fetches the PDF; the engine reads its packages, dimension tables and pin
 * tables and builds the symbol (laid out as the symbol tidy does) and the IPC-7351B footprint for the chosen package.
 */
async function partFromDatasheetTool(req: Request): Promise<Reply> {
  const a = req.args || {};
  const url = String(a.url || "").trim();
  if (!/^https?:\/\//i.test(url)) throw new ToolError("part_from_datasheet needs the https address of the datasheet PDF (find_datasheets lists a design's links).");
  if (!nodeSchEngineAvailable()) throw new ToolError("The datasheet reader runs on KiCad's schematic engine, which is not available on this server.");
  let resp: Response;
  try { resp = await W.fetch("/api/datasheet/pdf", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }) }); }
  catch { throw new ToolError("The datasheet could not be fetched: the server could not be reached."); }
  if (!resp.ok) { let m = ""; try { const j: any = await resp.json(); m = j.message || j.error || ""; } catch { /* not JSON */ } throw new ToolError(m || `The datasheet could not be fetched (${resp.status}).`); }
  const pdf = new Uint8Array(await resp.arrayBuffer());
  const info: any = await nodeEngineDatasheet({ op: "read" }, pdf);
  if (!info) throw new ToolError("The datasheet reader did not start.");
  if (info.error) throw new ToolError(`This PDF could not be read: ${info.error}`);
  const packages = (info.packages || []) as any[]; const pinSets = (info.pinSets || []) as any[];
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
  let pk = info.package as number;
  if (typeof a.package === "string" && a.package.trim()) {
    const want = norm(a.package);
    pk = packages.findIndex((p) => norm(p.name) === want); if (pk < 0) pk = packages.findIndex((p) => norm(p.name).includes(want) || want.includes(norm(p.name)));
    if (pk < 0 && !a.wizard) throw new ToolError(`The datasheet has no package "${a.package}"; it has ${packages.map((p) => p.name).join(", ") || "none it could read"}. Give wizard and values to build the footprint yourself.`);
  }
  const pkg = pk >= 0 ? packages[pk] : null; const prop = pkg && pkg.proposal;
  let set = typeof a.pin_list === "number" ? a.pin_list : pkg && pkg.pinSet >= 0 ? pkg.pinSet : info.pinSet;
  if (typeof a.pin_list === "string") set = pinSets.findIndex((s) => norm(s.label).includes(norm(a.pin_list)));
  const pins = Array.isArray(a.pins) && a.pins.length ? a.pins.map((p: any) => ({ number: String(p.number), name: String(p.name || ""), etype: String(p.type || p.etype || "passive") }))
    : set >= 0 && pinSets[set] ? pinSets[set].pins.map((p: any) => ({ number: p.number, name: p.name, etype: p.etype })) : [];
  const wizard = typeof a.wizard === "string" && a.wizard ? a.wizard : prop ? prop.wizard : "";
  const given = a.values && typeof a.values === "object" ? a.values as Record<string, unknown> : {};
  const values: Record<string, string> = { ...(prop && prop.wizard === wizard ? prop.values : {}) }; for (const [k, v] of Object.entries(given)) values[k] = String(v);
  const lib = typeof a.library === "string" && a.library.trim() ? a.library.trim() : "Datasheet";
  const out: any = await nodeEngineDatasheet({ op: "build", name: String(a.name || info.part || "PART"), reference: String(a.reference || "U"), datasheet: url, description: String(a.description || ""),
    pins, footprint: wizard ? { wizard, values, extra: prop && prop.wizard === wizard ? prop.extra : {}, name: String(a.footprint_name || (prop && prop.footprintName) || "") } : undefined, footprintLibrary: lib });
  if (!out) throw new ToolError("The datasheet reader did not start.");
  if (out.error) throw new ToolError(String(out.error));
  const split = typeof out.symbol === "string" && out.symbol ? await library.splitUnitsFor(out.symbol, a.split_units ?? "auto") : null;
  if (split) out.symbol = split.text;
  const estimated = prop && prop.wizard === wizard ? (prop.estimated as string[]).filter((k) => !(k in given)) : [];
  return { result: {
    part: info.part, pages: info.pageCount,
    packages: packages.map((p, i) => ({ index: i, name: p.name, family: p.family, pins: p.pins, dimensions_page: p.dimsPage || undefined, chosen: i === pk || undefined })),
    pin_lists: pinSets.map((s, i) => ({ index: i, label: s.label, source: s.source, page: s.page, pins: s.pins.length, chosen: i === set || undefined })),
    pins: pins.length, wizard: wizard || undefined, values: wizard ? values : undefined, estimated: estimated.length ? estimated : undefined, notes: prop && prop.notes && prop.notes.length ? prop.notes : undefined,
    warnings: out.warnings && out.warnings.length ? out.warnings : undefined, messages: out.messages || undefined,
    symbol_name: out.symbolName || undefined, symbol: out.symbol || undefined, units: split && split.units ? split.units : undefined, fpid: out.footprintId || undefined, footprint: out.footprint || undefined,
    note: (estimated.length ? `Check the estimated values (${estimated.join(", ")}) against the datasheet's package drawing (read_datasheet, view_datasheet) and pass them in values. ` : "")
      + "Put the part in a design with apply_changes: the symbol text as a library symbol, footprints {fpid: footprint} to update_from_schematic." } };
}

/**
 * hdi: the board's HDI construction (pcb-tools/hdi.ts): report (structure, IPC-2226 type, the presses of its
 * sequential lamination with what is drilled after each, vias by span, via-in-pad), check (the HDI checks alone),
 * set (the settings, written to the project file under junction.hdi), fix_via_in_pad (fill and cap the vias in pads).
 */
async function hdiTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "report");
  return withDocument(req, "board", async (sess, doc, ed) => {
    const H = W.PcbTools && W.PcbTools.hdi; if (!H) throw new ToolError("The HDI tools are not loaded.");
    const pro = p.docs.find((d) => d.docType === "kicad_pro");
    const text = pro ? await projectFile(p, true) : null; let s = H.hdiSettings(text);
    const view = (st: any) => { const r = H.hdiReport(doc, st); return Object.assign({}, r, { settings: H.hdiJson(st) }); };
    const findings = (st: any) => H.hdiMarkers(doc, null, st).slice(0, 150).map((m: any) => ({ code: m.code, severity: m.severity, text: m.text, at: [r3(m.x), r3(m.y)], items: m.ids.length ? m.ids : undefined }));
    if (action === "report") return { result: Object.assign(view(s), { note: s.buildUp || s.anyLayer ? "The HDI checks also run with run_checks. set changes the structure or limits; fix_via_in_pad fills and caps vias in pads." : "The board is not set up as HDI (build_up 0): set build_up (layers laminated onto each side of the core) or any_layer to plan a sequential lamination and turn on the HDI checks." }) };
    if (action === "check") { const f = findings(s); return { result: { structure: H.hdiReport(doc, s).structure || "not HDI", problems: f, note: f.length ? "Each problem names the via (items) and where it is; highlight shows it to the person." : "No HDI problems." } }; }
    needWrite(req, p);
    if (action === "set") {
      if (!pro) throw new ToolError("This project has no .kicad_pro file to keep the HDI settings in.");
      const next = H.mergeHdi(s, a.settings && typeof a.settings === "object" ? a.settings : {});
      if (a.dry_run === true) return { result: Object.assign(view(next), { problems: findings(next), dry_run: true }) };
      requireSheetReview(req);
      const was = rulesBefore(text || "{}", [["junction", "hdi"]]);
      const saved = await editProjectFile(conn, pro.docId, (j) => setPath(j, ["junction", "hdi"], H.hdiJson(next)), "HDI settings"); proCache.set(pro.docId, { at: Date.now(), text: saved.text }); ed.proSettings = saved.text;
      s = next;
      return { result: Object.assign(view(s), { problems: findings(s) }), record: { docId: sess.entry.docId, title: "HDI settings", edits: ["HDI settings"], undo: { inverse: [], after: {}, rules: was } } };
    }
    if (action === "fix_via_in_pad") {
      const ch = H.viaInPadFixes(doc, s);
      if (!ch.length) return { result: { fixed: 0, note: "Every via in a pad is already filled as the settings ask." } };
      if (a.dry_run === true) return { result: { would_fix: ch.length, dry_run: true } };
      requireSheetReview(req);
      const undo = await sess.commit(ch);
      return { result: { fixed: ch.length, via_in_pad: s.viaInPad, note: "The vias in pads now carry (filling yes)" + (s.viaInPad === "filled" ? "" : " and (capping yes)") + ": the fabrication outputs mark them IPC-4761. undo_changes takes it back." },
        record: { docId: sess.entry.docId, title: "Fill and cap vias in pads", edits: [`${ch.length} vias filled`], undo } };
    }
    throw new ToolError("action is report, check, set or fix_via_in_pad.");
  });
}

/**
 * bom_export: the BOM for an ERP or a PLM (parts/bom-templates.ts): templates (the built-in ones and the project's,
 * junction.bom_templates), export (a template's file, stored with the project, as a download link), save_template /
 * delete_template, and push (to Arena or Duro, server/src/plm.rs; dry_run first, the default).
 */
async function bomExportTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "templates");
  const pro = p.docs.find((d) => d.docType === "kicad_pro");
  const text = pro ? await projectFile(p, true) : null;
  const list = templatesOf(text);
  const brief = (t: any) => ({ id: t.id, name: t.name, system: t.system || undefined, project: t.builtin ? undefined : true, delimiter: t.delimiter === "\t" ? "tab" : t.delimiter, per_ref: t.perRef || undefined, columns: t.columns.map((c: any) => `${c.header} = ${c.value}`), note: t.note });
  if (action === "templates") return { result: { templates: list.map(brief), tokens: "{line} {line10} {refs} {refs_space} {qty} {qty_total} {value} {footprint} {footprint_lib} {mpn} {manufacturer} {description} {datasheet} {ipn} {category} {vendor} {vendor_part} {field:NAME}; plain text is copied as is." } };
  if (action === "save_template" || action === "delete_template") {
    needWrite(req, p); if (!pro) throw new ToolError("This project has no .kicad_pro file to keep templates in.");
    const mine = list.filter((t: any) => !t.builtin);
    let next: any[];
    if (action === "save_template") { const t = cleanTemplate(a.template); if (!t) throw new ToolError("template needs a name and columns: [{header, value}] (value is text with {tokens}; see action templates)."); next = [...mine.filter((m: any) => m.id !== t.id), t]; }
    else { const id = String(a.template_id || ""); if (!mine.some((m: any) => m.id === id)) throw new ToolError(BUILTIN_TEMPLATES.some((b) => b.id === id) ? "Built-in templates cannot be deleted (save one with the same id to replace it in this project)." : `The project has no template ${id}.`); next = mine.filter((m: any) => m.id !== id); }
    const saved = await editProjectFile(conn, pro.docId, (j) => setPath(j, ["junction", "bom_templates"], next.map(templateJson)), "BOM templates"); proCache.set(pro.docId, { at: Date.now(), text: saved.text });
    return { result: { templates: templatesOf(saved.text).map(brief) } };
  }
  // the lines: every sheet of the schematic, or the board
  const name = a.document || (rootSchematic(p) || p.docs.find((d) => d.docType === "kicad_pcb") || { path: "" }).path;
  const entry = findDocument(p, name); const others: { name: string; doc: any }[] = [];
  if (entry.docType === "kicad_sch") for (const d of p.docs.filter((x) => x.docType === "kicad_sch" && x.docId !== entry.docId).slice(0, 40)) { try { others.push({ name: d.path, doc: await session(d).current() }); } catch { /* left out */ } }
  return withDocument(req, entry.path, async (_sess, doc) => {
    const lines = bomCollect(K(), doc, doc.type === "sch", others);
    if (!lines.length) throw new ToolError("The design has no parts on its BOM yet.");
    if (action === "export") {
      const t = list.find((x: any) => x.id === String(a.template || "erp-generic")); if (!t) throw new ToolError(`There is no template ${a.template}: action templates lists them.`);
      const boards = Math.max(1, Math.min(100000, Math.floor(Number(a.boards) || 1)));
      const file = renderTemplate(t, lines, boards); const ext = t.delimiter === "\t" ? "tsv" : "csv";
      const out = await storeExport(p, `${p.name.replace(/[^\w.-]+/g, "_")}-${t.id}.${ext}`, file, a.__site);
      return { result: Object.assign({ template: t.name, lines: lines.length, rows: file.split("\r\n").length - 2 }, out, { preview: file.split("\r\n").slice(0, 6).join("\n"), note: "Give the person the download link. The ERP's or PLM's import wizard maps the columns by header." }) };
    }
    if (action === "push") {
      needWrite(req, p);
      const system = String(a.system || ""); if (system !== "arena" && system !== "duro") throw new ToolError("system is arena or duro.");
      const r = await post(`/api/projects/${p.projectId}/plm/push`, { system, dry_run: a.dry_run !== false, create_missing: a.create_missing !== false, assembly: { number: String(a.assembly_number || ""), name: String(a.assembly_name || p.name), revision: String(a.revision || ""), description: String(a.description || "") }, lines: plmLines(lines) });
      return { result: Object.assign({}, r, { note: r.dry_run ? "Nothing was written: this is the plan. Show it to the person, and push again with dry_run: false when they agree." : "Written to the PLM." }) };
    }
    throw new ToolError("action is templates, export, save_template, delete_template or push.");
  });
}

// ---------------------------------------------------------------- the live link to Onshape (mcp/onshape-sync.ts)

const waitMs = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const boardPath = (p: Project, id: string): string => (p.docs.find((d) => d.docId === id) || { path: "another board" }).path;
/** What the steps of the link work with: this board, the exchange record in the project file, the server's endpoints. */
function onshapeEnv(p: Project, sess: DocSession, link: { id: string }): LinkEnv {
  const O = W.PcbTools.onshape, X = W.PcbTools.mcadIdx, at = `/api/projects/${p.projectId}/onshape/${link.id}`, pro = p.docs.find((d) => d.docType === "kicad_pro");
  return {
    O, X, doc: sess.entry.docId, boardName: (id) => boardPath(p, id), now: () => new Date(),
    board: async () => { const doc = await sess.current() as any, items: any[] = X.idxItems(doc, { heights: await boardHeights(doc) }); return { items, notes: items.some((i) => i.kind === "board") ? X.boardNotes(doc) : [], late: modelsLate() > 0 }; },
    exchange: async () => { const text = await projectFile(p, true); return X.exchangeState(text ? JSON.parse(text) : null); },
    keep: pro ? async (change) => {
      const saved = await editProjectFile(conn, pro.docId, (j) => { const next = change(X.exchangeState(j)); if (next) setPath(j, ["junction", "mcad_exchange"], next); }, "MCAD exchange"); proCache.set(pro.docId, { at: Date.now(), text: saved.text });
    } : null,
    load: () => api(`${at}/state`), save: async (state, rev, waiting) => (await post(`${at}/state`, { state, rev, waiting }, "PUT")).rev,
    read: (seq) => post(`${at}/read`, { seq }), write: (text, seq) => post(`${at}/data`, { text, seq }),
  };
}
const onshapeLink = async (p: Project, doc: string): Promise<Link | null> => (await api(`/api/projects/${p.projectId}/onshape?doc=${doc}`)).link;

/** mcad_exchange with action onshape: the live link of a board to an Onshape Part Studio. */
async function onshapeTool(req: Request, p: Project): Promise<Reply> {
  const a = req.args || {}, what = String(a.do || "status"), board = findDocument(p, a.document || "board"), all = `/api/projects/${p.projectId}/onshape`;
  if (board.docType !== "kicad_pcb") throw new ToolError(`${board.path} is not a board.`); if (what !== "status") needWrite(req, p);
  const S = await import("./onshape-sync"); let link = await onshapeLink(p, board.docId);
  const none = "This board has no link to Onshape yet. do: \"link\" makes one: in a new Onshape document, or in the one whose address you give as url.";
  // Onshape may take minutes to write the file, and the board is not needed for it
  if (what === "enclosure") { if (!link) throw new ToolError(none); const E = await import("../../assembly/mcp/onshape-enclosure"); return E.bringEnclosure(req as never, p as never, link as never, typeof a.tab === "string" ? a.tab : "", typeof a.type === "string" ? a.type : "") as Promise<Reply>; }
  // the options of the link, as the server names them
  const options = { auto: typeof a.auto === "boolean" ? a.auto : undefined, parts: typeof a.parts === "string" ? a.parts : undefined, minHeight: a.min_height === undefined ? undefined : Number(a.min_height), dailyCap: a.daily_cap === undefined ? undefined : Number(a.daily_cap) };
  return withDocument(req, board.docId, async (sess, doc) => {
    if (what === "link") {
      if (link) throw new ToolError(`This board is linked to Onshape already: ${link.url}. To link it to another document, remove that link first (do: "unlink").`);
      const name = baseName(board.path).replace(/\.kicad_pcb$/, ""); let start: { data: string; state: unknown; rough: boolean }; try { start = W.PcbTools.onshape.startLink(doc, { name, parts: options.parts, minHeight: options.minHeight, heights: await boardHeights(doc) }); } catch (e) { throw new ToolError((e as Error).message); }
      try { link = (await post(`${all}/link`, { docId: board.docId, name, target: typeof a.url === "string" && a.url.trim() ? { url: a.url.trim() } : { new: { public: a.public === true } }, data: start.data, state: start.state, rough: start.rough, options })).link as Link; }
      catch (e) { const code = (e as { code?: string }).code, m = (e as Error).message; throw code === "onshape_public_only" ? new ToolError(`${m} Ask the person, then call again with public: true or with the document's url.`) : code === "onshape_signin" ? new ToolError(`${m} The person does that in Junction: File > Export > MCAD Exchange, under Onshape.`) : e; }
      const first = await S.syncLink(onshapeEnv(p, sess, link)); return { result: { ...first, text: `The board is linked to Onshape: ${link.url}. ${first.text}`, url: link.url } };
    }
    if (!link) throw new ToolError(none);
    const env = onshapeEnv(p, sess, link);
    if (what === "status") return { result: await S.linkStatus(env) };
    if (what === "sync") return { result: await S.syncLink(env, { send: a.send !== false, check: a.check !== false }) };
    if (what === "options") {
      const was = link, now = (await post(`${all}/${link.id}`, options, "PATCH")).link as Link, other = now.parts !== was.parts || (now.parts === "tall" && now.minHeight !== was.minHeight);
      const text = `${now.auto ? "Changes on either side are brought over by themselves" : "Changes are brought over when somebody asks for it"}; ${now.parts === "all" ? "all parts go" : now.parts === "none" ? "no parts go" : `parts higher than ${now.minHeight} mm go`} to Onshape; at most ${now.dailyCap} calls a day.`;
      const r = other ? await S.syncLink(env) : null; return { result: { ...(r || {}), text: r ? `${text} ${r.text}` : text, auto: now.auto, parts: now.parts, min_height: now.minHeight, daily_cap: now.dailyCap } };
    }
    if (what === "unlink") {
      const tabs = a.tabs === "delete"; if (tabs && a.confirm !== true) throw new ToolError("This deletes the board's three tabs in Onshape, with everything modelled in its Part Studio. Ask the person, then call again with confirm: true.");
      const r = await api(`${all}/${link.id}?tabs=${tabs ? "delete" : "keep"}`, { method: "DELETE" }); return { result: { text: (r && r.note) || `The link to Onshape is removed. ${tabs ? "Its tabs are deleted there." : "Its tabs stay there as they are."}` } };
    }
    throw new ToolError("do is status, link, sync, options, enclosure or unlink.");
  });
}

/** import without idx, when what waits for review came from Onshape: list it, or take and turn down; Onshape hears the
 *  answer at once.  null when nothing waits, or another tool's proposal does. */
async function onshapeReview(req: Request, p: Project): Promise<Reply | null> {
  const a = req.args || {}, X = W.PcbTools && W.PcbTools.mcadIdx, text = X ? await projectFile(p, true) : null, box: IdxInbox | null = text ? X.exchangeState(JSON.parse(text)).inbox : null; if (!box || box.from !== "Onshape") return null;
  const board = findDocument(p, box.doc && p.docs.some((d) => d.docId === box.doc) ? box.doc : "board"); needWrite(req, p);
  if (a.document && findDocument(p, a.document).docId !== board.docId) throw new ToolError(`What waits for review now came from Onshape for ${board.path}: answer that first (document: "${board.path}").`);
  const S = await import("./onshape-sync"), link = await onshapeLink(p, board.docId);
  return withDocument(req, board.docId, async (sess, doc) => {
    const env = onshapeEnv(p, sess, link || { id: "" }), tell = async () => (link ? S.afterReview(env, waitMs) : "The board has no link to Onshape any more, so nothing was sent there.");
    const ps: any[] = X.proposalsFor(doc, X.readIdx(box.idx)), decide = a.decide && typeof a.decide === "object" ? a.decide as Record<string, unknown> : null;
    if (!ps.length) { await env.keep!((now) => (now.inbox && now.inbox.date === box.date ? { ...now, inbox: null } : null)); return { result: { from: "Onshape", board: board.path, proposals: [], note: "The board has these changes already.", text: await tell() } }; }
    if (!decide) return { result: { from: "Onshape", board: board.path, proposals: ps.map((q) => ({ id: q.id, kind: q.kind, item: q.itemKind, name: q.name, change: q.text, applicable: q.applicable, why_not: q.why || undefined })),
      note: "Nothing changed yet. Show the person these changes; call again with decide: {id: \"accept\" | \"reject\" | \"reject: why\"} (a change not named is rejected). Accepted ones change the board. A rejected part goes back to its place in Onshape too, and the people there read the reason on the Junction board feature." } };
    const other = Object.keys(decide).filter((k) => !ps.some((q) => q.id === k)); if (other.length) throw new ToolError(`The changes that wait for review are others now (${other.join(", ")} is not one of them). Call import again without decide to see them.`);
    const take = (q: any) => decide[q.id] === "accept" || decide[q.id] === true, why = (q: any) => { const v = decide[q.id]; return typeof v === "string" && v.startsWith("reject:") ? v.slice(7).trim() : ""; };
    if (ps.some(take)) requireSheetReview(req);
    if (link) await S.claimReview(env, box.date);
    const chosen = ps.filter(take), r = X.applyProposals(Object.assign(Object.create(Object.getPrototypeOf(doc)), doc, { items: new Map(doc.items) }), chosen), failed = new Map<string, string>(r.skipped.map((x: any) => [x.p.id, x.why]));
    const undo: UndoRecord = r.changes.length ? await sess.commit(r.changes) : { inverse: [], after: {} }, now = await sess.current();
    const decided = ps.map((q) => ({ p: q, accepted: take(q) && !failed.has(q.id), comment: take(q) ? failed.get(q.id) : why(q) || q.why || "Rejected in ECAD" }));
    let was: unknown = null, next: unknown = null; await env.keep!((x) => { if (!x.inbox || x.inbox.date !== box.date) return null; was = x; return (next = X.afterProposal(now, x, decided)); });
    // the review goes into the same change: undo_changes puts it up again together with the board (mcp/exchange-undo.ts)
    const mcad = was ? (await import("./exchange-undo")).exchangeBefore(was as never, next as never) : null;
    return { result: { took: decided.filter((d) => d.accepted).length, of: ps.length, board_changes: r.changes.length, failed: decided.filter((d) => take(d.p) && !d.accepted).map((d) => `${d.p.text}: ${d.comment}`), text: await tell(), note: "undo_changes takes the board changes back and puts the changes from Onshape up for review again." },
      record: r.changes.length ? { docId: sess.entry.docId, title: `Changes from Onshape (${chosen.length})`, edits: chosen.map((q) => q.text), undo: mcad ? Object.assign({}, undo, { mcad }) : undo } : undefined };
  });
}

/**
 * The board an exchange is about: the one `document` names, by its path or by its id (which an MCAD add-in keeps: a
 * rename does not change it), else the PCB's own.  The exchange is kept in the project file, so of several boards
 * beside one project file only the first (the one named like it) can have one.
 */
function exchangeBoard(p: Project, name: unknown): DocEntry {
  const boards = p.docs.filter((d) => d.docType === "kicad_pcb"); const main = pcbsOf(p.docs, p.name).map((x) => x.boards[0]).find(Boolean) || boards[0];
  if (!main) throw new ToolError(`${p.name} has no board any more.`);
  const q = typeof name === "string" ? name.trim().toLowerCase() : ""; if (!q || /^(board|pcb|the board)$/.test(q)) return main;
  const hit = boards.find((d) => d.docId === q || d.path.toLowerCase() === q) || boards.find((d) => baseName(d.path).toLowerCase() === q);
  if (!hit) throw new ToolError(`The board this was linked to is no longer in ${p.name}. The project has ${main.path}.`);
  if (hit.docId !== main.docId) throw new ToolError(`${hit.path} shares its project file with ${main.path}, which keeps the MCAD exchange. Give it a PCB of its own to exchange it.`);
  return hit;
}

async function mcadExchange(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "status");
  // the link to Onshape is a board's own (of several boards beside one project file, each can have one)
  if (action === "onshape") return onshapeTool(req, p);
  if (action === "import" && a.hold !== true && !(typeof a.idx === "string" && a.idx.trim())) { const r = await onshapeReview(req, p); if (r) return r; }
  const board = exchangeBoard(p, a.document);
  return withDocument(req, board.docId, async (sess, doc, ed) => {
    const X = W.PcbTools && W.PcbTools.mcadIdx; if (!X) throw new ToolError("The MCAD exchange is not loaded.");
    const pro = p.docs.find((d) => d.docType === "kicad_pro");
    const text = pro ? await projectFile(p, true) : null; const state = X.exchangeState(text ? JSON.parse(text) : null);
    const kept = (j: any) => JSON.stringify((j && j.junction && j.junction.mcad_exchange) || null); const was = kept(text ? JSON.parse(text) : null);
    // two people in the exchange at once: the second does not write over what the first agreed (`again` works its part out anew)
    const save = async (next: unknown, again?: (state: unknown) => unknown) => {
      if (!pro) throw new ToolError("This project has no .kicad_pro file to keep the exchange in.");
      const saved = await editProjectFile(conn, pro.docId, (j) => {
        if (kept(j) !== was) { if (!again) throw new ToolError("Somebody else used the MCAD exchange of this board at the same moment. Try again."); next = again(X.exchangeState(j)); }
        setPath(j, ["junction", "mcad_exchange"], next);
      }, "MCAD exchange"); proCache.set(pro.docId, { at: Date.now(), text: saved.text }); ed.proSettings = saved.text;
    };
    const items = (list: any[]) => list.slice(0, 60).map((i: any) => ({ kind: i.kind, name: i.name, x: i.x === undefined ? undefined : r3(i.x), y: i.y === undefined ? undefined : r3(i.y), height_estimated: i.heightGuess || undefined }));
    // the parts' heights come from their 3D models (ten seconds at most, then an estimate, which is said)
    const guessed = (list: any[]) => { const names = list.filter((i: any) => i.heightGuess && i.height > 0).map((i: any) => i.name); return names.length ? { count: names.length, parts: names.slice(0, 40), note: `Their height is an estimate from the package name (marked HEIGHT_ESTIMATED in the file). ${modelsLate() ? "Some 3D models were still being read: call again in a few seconds for the real heights." : "No 3D model of theirs could be read: give them a Height field in mm."}` } : undefined; };
    if (action === "status") {
      const b = state.baseline, pend = state.pending; const now = X.idxItems(doc, { heights: b ? await boardHeights(doc) : undefined }); const d = b ? X.diffItems(b.items, now) : null;
      const notes: string[] = X.boardNotes ? X.boardNotes(doc) : [];
      return { result: { board: { path: board.path, id: board.docId }, baseline: b ? { agreed: b.date, items: b.items.length } : null, waiting_for_answer_to: pend ? { file: pend.file, sent: pend.date, changes: pend.items.length + pend.removed.length } : undefined,
        since_baseline: d ? { changed: d.changed.map((c: any) => ({ kind: c.now.kind, name: c.now.name, what: c.what })), added: items(d.added), removed: items(d.removed) } : undefined,
        board_items: now.length, estimated_heights: b ? guessed(now) : undefined,
        not_sent: notes.length ? notes : undefined,
        // what was turned down of the last changes an add-in sent, for its next pull (sent = the inbox's date then)
        answer: state.reviewed ? { from: state.reviewed.from, sent: state.reviewed.date, decided: state.reviewed.decided.filter((d: any) => !d.accepted).map((d: any) => ({ key: d.key, name: d.name, accepted: false, comment: d.comment })) } : undefined,
        inbox: state.inbox ? { from: state.inbox.from, by: state.inbox.by, sent: state.inbox.date, file: state.inbox.file, changes: state.inbox.changes, note: `${state.inbox.from === "Onshape" ? "The link to Onshape" : "An MCAD add-in"} sent this proposal: import without idx lists its changes, then decide takes or rejects them.` } : undefined,
        note: b ? "send_changes sends what changed since the baseline as a proposal; import takes the MCAD side's file." : "No baseline yet: send_baseline sends the whole board once (outline, thickness, cutouts, holes, parts with place, side, outline and height, keep-outs)." } };
    }
    if (action === "get_baseline") {
      const open = !!state.baseline && state.baseline.items.some((i: any) => i.heightGuess);
      const r = X.agreedBaseline(state, { now: open ? X.idxItems(doc, { heights: await boardHeights(doc) }) : undefined }); if (!r) throw new ToolError("There is no baseline yet. Send the baseline first.");
      if (a.inline === true) return { result: { file: r.file, items: r.items.length, agreed: state.baseline.date, idx: r.xml } };
      return { result: Object.assign({ file: r.file, items: r.items.length, agreed: state.baseline.date }, await storeExport(p, r.file, r.xml, a.__site)) };
    }
    needWrite(req, p);
    if (action === "send_baseline" || action === "send_changes") {
      if (action === "send_changes" && !state.baseline) throw new ToolError("There is no baseline yet. Send the baseline first.");
      if (action === "send_baseline" && state.baseline && a.confirm !== true) throw new ToolError("A new baseline replaces the one the MCAD side has, and any proposal still waiting for an answer is dropped. Ask the person, then call again with confirm: true.");
      const o = { heights: await boardHeights(doc) }, r = action === "send_baseline" ? X.baselineExport(doc, state, o) : X.changesExport(doc, state, o);
      if (!r) throw new ToolError("Nothing has changed mechanically since the baseline.");
      const out = a.inline === true ? { file: r.file, idx: r.xml } : await storeExport(p, r.file, r.xml, a.__site); await save(r.state);
      return { result: Object.assign({ sent: r.file }, out, r.diff ? { changes: { changed: r.diff.changed.length, added: r.diff.added.length, removed: r.diff.removed.length } } : { items: r.items.length }, { estimated_heights: guessed(r.items || r.diff.added.concat(r.diff.changed.map((c: any) => c.now))) },
        { note: "Give the person the download link to import into the MCAD tool; its answer comes back with action import." }) };
    }
    if (action === "import") {
      const fromInbox = (typeof a.idx !== "string" || !a.idx.trim()) && !!state.inbox && a.hold !== true;
      const text: string = fromInbox ? state.inbox.idx : a.idx;
      if (typeof text !== "string" || !text.trim()) throw new ToolError(state.inbox ? "idx is the text of the IDX file from the MCAD side." : "idx is the text of the IDX file from the MCAD side (no MCAD add-in proposal is waiting).");
      let f: any; try { f = X.readIdx(text); } catch (e) { throw new ToolError(`The IDX file could not be read: ${e instanceof Error ? e.message : String(e)}`); }
      // the answer to our proposal: every change carries Accepted
      if (state.pending && f.kind === "changes" && f.changes.length && f.changes.every((c: any) => c.accepted !== undefined)) {
        const r = X.takeResponse(state, f); await save(r.state);
        return { result: { answer_to: state.pending.file, from: f.system || undefined, accepted: r.accepted, rejected: r.rejected,
          note: r.rejected.length ? "The board still has the rejected changes; they go out again with the next proposal unless they are undone." : undefined } };
      }
      const heights = await boardHeights(doc);
      const ps: any[] = X.proposalsFor(doc, f, state.baseline && state.baseline.items, { heights });
      if (a.hold === true) {
        // an MCAD add-in's proposal: kept in the project for someone here to review (File > Export > MCAD Exchange, or decide)
        if (f.kind === "changes" && f.changes.length && f.changes.every((c: any) => c.accepted !== undefined)) throw new ToolError("This file answers a proposal; import it without hold.");
        if (!ps.length) return { result: { held: false, proposals: [], note: "The MCAD side proposes nothing the board does not already have." } };
        const held = X.holdProposal(state, f, text, { file: typeof a.file === "string" && a.file ? a.file : undefined, by: (req.user && req.user.login) || undefined }); await save(held);
        return { result: { held: true, sent: held.inbox.date, proposals: ps.map((q) => ({ id: q.id, kind: q.kind, item: q.itemKind, name: q.name, change: q.text, applicable: q.applicable, why_not: q.why || undefined })),
          note: "Kept for review: the board's MCAD Exchange dialog (File > Export > MCAD Exchange) shows it, and import without idx with decide takes or rejects it." } };
      }
      if (!ps.length) {
        if (fromInbox) await save({ ...state, inbox: null });
        return { result: { proposals: [], note: "The MCAD side proposes nothing the board does not already have.", warnings: f.warnings.length ? f.warnings : undefined } };
      }
      const decide = a.decide && typeof a.decide === "object" ? a.decide as Record<string, unknown> : null;
      const rows = ps.map((q) => ({ id: q.id, kind: q.kind, item: q.itemKind, name: q.name, change: q.text, applicable: q.applicable, why_not: q.why || undefined }));
      if (!decide) return { result: { from: f.system || undefined, kind: f.kind, proposals: rows, warnings: f.warnings.length ? f.warnings : undefined,
        note: "Nothing changed yet. Show the person these changes; call again with the same idx (or, for a proposal an MCAD add-in sent, again without idx) and decide: {id: \"accept\" | \"reject\" | \"reject: why\"} (a change not named is rejected) to change the board and write the answer for the MCAD side." } };
      const take = (q: any) => { const v = decide[q.id]; return typeof v === "string" && v === "accept" || v === true; };
      const chosen = ps.filter((q) => take(q));
      const scratch = Object.assign(Object.create(Object.getPrototypeOf(doc)), doc, { items: new Map(doc.items) });
      const r = X.applyProposals(scratch, chosen); let undo: UndoRecord = { inverse: [], after: {} };
      if (r.changes.length) requireSheetReview(req);
      if (kept(JSON.parse(await projectFile(p, true) || "{}")) !== was) throw new ToolError("Somebody else answered or sent a proposal at the same moment. List the changes again, then decide.");
      if (r.changes.length) undo = await sess.commit(r.changes);
      const failed = new Set(r.skipped.map((x: any) => x.p.id));
      const reason = (q: any) => { const v = decide[q.id]; return typeof v === "string" && v.startsWith("reject:") ? v.slice(7).trim() : ""; };
      const decided = ps.map((q) => ({ p: q, accepted: take(q) && !failed.has(q.id), comment: !take(q) ? (reason(q) || q.why || "Rejected in ECAD") : failed.has(q.id) ? r.skipped.find((x: any) => x.p.id === q.id).why : undefined }));
      const now = await sess.current(); const next = X.afterProposal(now, state, decided, { heights });
      const resp = X.responseExport(f, decided, next.sequence); const out = a.inline === true ? { file: resp.file, idx: resp.xml } : await storeExport(p, resp.file, resp.xml, a.__site); await save(next, (s) => X.afterProposal(now, s, decided, { heights }));
      // the exchange state as it was goes into the same change, so that undo_changes takes the baseline back with the board (mcp/exchange-undo.ts)
      const mcadWas = (await import("./exchange-undo")).exchangeBefore(state as never, next as never);
      return { result: Object.assign({ took: decided.filter((d) => d.accepted).length, of: ps.length, board_changes: r.changes.length, response: resp.file }, out,
        { failed: r.skipped.filter((x: any) => chosen.includes(x.p)).map((x: any) => `${x.p.text}: ${x.why}`), note: "Give the person the response file's link for the MCAD side. undo_changes takes the board changes back, and the exchange baseline with them (the MCAD side has the response already: tell it)." }),
        record: r.changes.length ? { docId: sess.entry.docId, title: `MCAD proposal (${chosen.length} change${chosen.length === 1 ? "" : "s"})`, edits: chosen.map((q) => q.text), undo: mcadWas ? Object.assign({}, undo, { mcad: mcadWas }) : undo } : undefined };
    }
    throw new ToolError("action is status, get_baseline, send_baseline, send_changes, import or onshape.");
  });
}

/**
 * branches: the project's branches (the editor's Branches panel, server/src/versions.rs): list them, start one
 * (from the project now, or from a checkpoint), rename, delete, and merge one with the main line either way, with a
 * dry run that reports the conflicts first.  A branch is a project of its own: its project_id works in every tool.
 */
async function branchesTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {}; const action = String(a.action || "list");
  const list = async () => api(`/api/projects/${p.projectId}/branches`);
  const brief = (b: any) => ({ project_id: b.projectId, name: b.name, description: b.description || undefined, ahead: b.ahead, behind: b.behind, merged: b.mergedAt || undefined, created: b.createdAt, by: b.createdBy ? b.createdBy.login || b.createdBy.name : undefined, documents: (b.docs || []).map((d: any) => d.path) });
  const find = async (key: unknown) => {
    const all = await list(); const k = String(key || "");
    if (!k && all.current !== all.main.projectId) { const here = all.branches.find((b: any) => b.projectId === all.current); if (here) return { all, b: here }; }
    const b = all.branches.find((x: any) => x.projectId === k || (x.name || "").toLowerCase() === k.toLowerCase());
    if (!b) throw new ToolError(`There is no branch "${k}"${all.branches.length ? ` (the branches are ${all.branches.map((x: any) => x.name).join(", ")})` : "; create one first"}.`);
    return { all, b };
  };
  if (action === "list") {
    const all = await list();
    return { result: { project: p.name, main: { project_id: all.main.projectId, name: all.main.name }, current: all.current === all.main.projectId ? "main" : all.current, branches: all.branches.map(brief),
      note: "A branch is a copy of the project to try something without touching the main line; pass its project_id as project to work on it, and merge it back with action merge." } };
  }
  needWrite(req, p);
  if (action === "create") {
    if (typeof a.name !== "string" || !a.name.trim()) throw new ToolError("name is required.");
    let versionId: string | undefined;
    if (a.from_checkpoint !== undefined) {
      const rows: any[] = (await api(`/api/projects/${p.projectId}/checkpoints`)).checkpoints || [];
      const hit = rows.find((c) => c.id === a.from_checkpoint || c.name === a.from_checkpoint); if (!hit) throw new ToolError(`There is no checkpoint "${a.from_checkpoint}".`);
      versionId = hit.versionId || hit.id;
    }
    const r = await post(`/api/projects/${p.projectId}/branches`, { name: a.name.trim(), description: typeof a.description === "string" ? a.description : "", versionId });
    return { result: { created: r.name, project_id: r.projectId, note: "Work on the branch by passing project_id as project; merge it with action merge when it is ready." } };
  }
  const { all, b } = await find(a.branch);
  if (action === "rename" || action === "describe") {
    await post(`/api/projects/${all.main.projectId}/branches/${b.projectId}`, { name: typeof a.name === "string" ? a.name : undefined, description: typeof a.description === "string" ? a.description : undefined }, "PATCH");
    return { result: { branch: typeof a.name === "string" ? a.name : b.name, project_id: b.projectId } };
  }
  if (action === "delete") {
    if (a.confirm !== true) throw new ToolError(`Deleting branch "${b.name}" hides it (it is purged after 30 days). Ask the person, then call again with confirm: true.`);
    await api(`/api/projects/${all.main.projectId}/branches/${b.projectId}`, { method: "DELETE" });
    return { result: { deleted: b.name } };
  }
  if (action === "merge") {
    const direction = a.direction === "from_main" ? "from_main" : "into_main";
    const body: any = { direction, mode: a.mode === "replace" ? "replace" : "merge", prefer: a.prefer === "current" ? "current" : "incoming", choices: a.choices && typeof a.choices === "object" ? a.choices : {}, dryRun: a.dry_run === true };
    const r = await post(`/api/projects/${b.projectId}/merge`, body);
    return { result: Object.assign({ branch: b.name, direction, dry_run: a.dry_run === true || undefined }, r,
      { note: a.dry_run === true ? "Nothing was merged. Each conflict's id can be given in choices (incoming or current); call again without dry_run to merge." : undefined }) };
  }
  throw new ToolError("action is list, create, rename, describe, delete or merge.");
}

async function createProject(req: Request): Promise<Reply> {
  if (!req.canWrite) throw new ToolError("This connection was allowed to read only.");
  if (typeof req.args.name !== "string" || !req.args.name.trim()) throw new ToolError("name is required.");
  // a project with a KiCad project at its root: one schematic sheet and one board (the route's default is an empty project)
  const r = await post("/api/projects/blank", { name: req.args.name.trim(), template: "pcb", private: req.args.private === true });
  return { result: { project_id: r.projectId, name: r.name || req.args.name.trim(), documents: (r.docs || []).map((d: any) => d.path), url: `${req.args.__site || conn.base}/p/${r.projectId}/edit`,
    note: "An empty project: one schematic sheet and one board. Design it with run_python (sch.build for the schematic, then board.sync, autoplace and route), or edit by edit with apply_changes." } };
}

/**
 * create_pcb: another PCB in a project, a KiCad project in a folder of its own (<folder>/<name>/<name>.kicad_pro,
 * .kicad_sch, .kicad_pcb), as the Home tab's New PCB makes one; idempotent: the same name again returns the same
 * files (missing ones made), never "name 2".  action remove takes a PCB folder to the project's trash (only while
 * nothing in it was edited, unless force); list names the project's PCBs with their exact document paths.
 */
async function createPcbTool(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  const action = typeof a.action === "string" ? a.action : "create";
  const all: DocEntry[] = ((await api(`/api/projects/${p.projectId}`)).docs || []) as DocEntry[];
  const pcbOut = (x: Pcb<DocEntry>) => ({ pcb: x.dir || "(project root)", name: x.name, project_file: x.pro ? x.pro.path : null, schematic: x.schematic ? x.schematic.path : null, board: x.boards[0] ? x.boards[0].path : null,
    address: x.dir ? { schematic: `${x.dir}/schematic`, board: `${x.dir}/board` } : { schematic: "schematic", board: "board" } });
  if (action === "list") return { result: { project: p.name, pcbs: pcbsOf(all, p.name).map(pcbOut) } };
  if (action !== "create" && action !== "remove") throw new ToolError("action is create (default), list or remove.");
  if (typeof a.name !== "string" || !a.name.trim()) throw new ToolError("name is required: the PCB's name, which is also its folder's.");
  if (a.dry_run !== true) needWrite(req, p);
  const parent = typeof a.folder === "string" ? a.folder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") : "";
  if (action === "remove") {
    const dir = (parent ? parent + "/" : "") + a.name.trim();
    const r = await post(`/api/projects/${p.projectId}/docs/remove`, { folder: dir, dry_run: a.dry_run === true, untouched: a.force !== true, force: a.force === true, permanent: a.permanent === true, confirm: a.confirm === true });
    return { result: Object.assign({ pcb: dir }, r, a.dry_run === true ? { note: "Nothing was removed." } : { note: a.permanent === true ? "Deleted for good." : "Moved to the project's trash with its history: cad_trash restore with this batch brings it back." }) };
  }
  const r = await post(`/api/projects/${p.projectId}/pcbs`, { name: a.name, folder: parent, exact: true, dry_run: a.dry_run === true });
  const docs: any[] = r.docs || [];
  const of = (t: string) => { const d = docs.find((x) => x.docType === t); return d ? d.path : null; };
  const made = docs.filter((d) => !d.existing).map((d) => d.path);
  return { result: {
    pcb: r.dir, name: r.name, dry_run: a.dry_run === true || undefined,
    created: a.dry_run === true ? false : made.length > 0, already_existed: made.length === 0 ? true : undefined, would_create: a.dry_run === true ? made : undefined, made: a.dry_run === true ? undefined : made,
    documents: { project_file: of("kicad_pro"), schematic: of("kicad_sch"), board: of("kicad_pcb") },
    address: { schematic: `${r.dir}/schematic`, board: `${r.dir}/board` },
    note: `Pass document as "${r.dir}/schematic" or "${r.dir}/board" (or the exact paths above) to every design tool: each PCB of the project has its own references, nets and rules. Calling again with the same name returns these files. create_pcb action remove takes it back while it is untouched.`,
  } };
}

// ---------------------------------------------------------------- constraints: Constraint Manager, clearance matrix, net classes, fab rules

const CM = () => { const c = W.PcbTools && W.PcbTools.constraintManager; if (!c) throw new ToolError("The Constraint Manager is not available."); return c; };
const MOM_KEYS = ["width", "gap", "length"] as const;
const CM_FIELDS: Record<string, string> = { width: "width", clearance: "clearance", via_diameter: "viaDiameter", via_drill: "viaDrill", gap: "gap", uncoupled: "uncoupled", length: "length", length_unit: "lengthUnit", via_count: "viaCount", stub: "stub", phase: "phase", phase_unit: "phaseUnit", current: "current", temp_rise: "tempRise" };
const CLASS_KEYS = ["clearance", "track_width", "via_diameter", "via_drill", "diff_pair_width", "diff_pair_gap", "microvia_diameter", "microvia_drill"];
/** The parts of the project file set_constraints writes, as they were. */
function proSections(text: string | null): { net_settings: unknown; rules: unknown } {
  const pro = text ? JSON.parse(text) : {}; const ds = ((pro.board || {}).design_settings || {});
  return { net_settings: pro.net_settings === undefined ? null : JSON.parse(JSON.stringify(pro.net_settings)), rules: ds.rules === undefined ? null : JSON.parse(JSON.stringify(ds.rules)) };
}
function restoreSections(pro: any, was: { net_settings: unknown; rules: unknown }): void {
  if (was.net_settings === null) delete pro.net_settings; else pro.net_settings = JSON.parse(JSON.stringify(was.net_settings));
  const board = pro.board = pro.board || {}; const ds = board.design_settings = board.design_settings || {};
  if (was.rules === null) delete ds.rules; else ds.rules = JSON.parse(JSON.stringify(was.rules));
}
/** Store a rules file: the project's rules document, or a new one beside the board. Returns its docId. */
async function saveRules(p: Project, text: string, label: string): Promise<string> {
  const have = rulesDoc(p);
  if (have) { await writeRulesDocument(conn, have.docId, text, label); druCache.set(have.docId, { at: Date.now(), text }); return have.docId; }
  const board = p.docs.find((d) => d.docType === "kicad_pcb"); const path = board ? board.path.replace(/\.kicad_pcb$/i, ".kicad_dru") : "board.kicad_dru";
  const res = await post(`/api/projects/${p.projectId}/docs`, { path, docType: "design_rules" });
  if (!res.docId) throw new ToolError("The rules file could not be created.");
  const r = await W.fetch(`/api/docs/${res.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: text });
  if (!r.ok) throw new ToolError("The rules file could not be saved.");
  p.docs.push({ docId: res.docId, path, docType: "design_rules" } as DocEntry); druCache.set(res.docId, { at: Date.now(), text });
  return res.docId;
}
const momOut = (w: any) => (w ? { min: w.min ?? undefined, opt: w.opt ?? undefined, max: w.max ?? undefined } : undefined);
function cmObjectOut(o: any): any {
  const out: any = { kind: o.kind, name: o.kind === "pair" ? CM().pairLabel(o.name) : o.name };
  if (o.kind === "pair") { const [, P, N] = String(o.name).split("|"); out.nets = [P, N]; }
  for (const [k, f] of Object.entries(CM_FIELDS)) { const v = o[f]; if (v === undefined || v === null) continue; out[k] = (MOM_KEYS as readonly string[]).includes(f) ? momOut(v) : v; }
  return out;
}

/** get_constraints: everything the Constraint Manager, the clearance matrix and Fab Capabilities hold, with the board's actual figures. */
async function getConstraints(req: Request): Promise<Reply> {
  const p = needProject(req);
  return withDocument(req, "board", async (sess, doc, ed) => {
    const C = CM(); const P = W.PcbTools; const dru: string = ed.druText || ""; const model = C.pruneModel(C.readModel(dru));
    const s = P.designSettings(ed.proSettings || null); const act = C.boardActuals(doc, s);
    const pro = ed.proSettings ? JSON.parse(ed.proSettings) : {}; const ns = pro.net_settings || {};
    const r = (v: number) => Math.round(v * 1000) / 1000;
    const actualOf = (o: any): any => {
      if (o.kind === "net") { const a = act.net(o.name); return { length_mm: r(a.length), delay_ps: r(a.delay), vias: a.vias, routed: a.routed }; }
      if (o.kind === "pair") { const pr = act.pairs.find((x: any) => C.pairName(x) === o.name); return pr ? { length_mm: r(pr.actual.length), phase_mm: r(pr.actual.phase || 0), phase_ps: r(pr.actual.phaseDelay || 0), vias: pr.actual.vias, routed: pr.actual.routed } : undefined; }
      if (o.kind === "chain") { const c = act.chainRows.find((x: any) => x.name === o.name); return c ? { length_mm: r(c.actual.length), delay_ps: r(c.actual.delay), vias: c.actual.vias, topology: c.actual.status, longest_stub_mm: r(c.actual.maxStub || 0), nets: c.actual.nets, terminals: c.actual.terminals } : undefined; }
      return undefined;
    };
    const objects = model.objects.map((o: any) => {
      const out = cmObjectOut(o); const a = actualOf(o); if (a) out.actual = a;
      if (a && o.length) { const v = (o.lengthUnit === "ps" ? a.delay_ps : a.length_mm) ?? 0; const why = C.windowCheck(v, o.length, o.lengthUnit || "mm"); if (why) out.violation = why; }
      return out;
    });
    const groups = model.groups.map((g: any) => {
      let st: any = null; try { st = C.groupStatus(doc, act.ld, model, g, act.nets, act.chains); } catch { st = null; }
      return { name: g.name, tolerance: g.tolerance, unit: g.unit, target: g.target || { kind: "longest" }, members: g.members.map((m: any) => ({ kind: m.kind, name: m.kind === "pair" ? C.pairLabel(m.name) : m.name })),
        checked_by: st ? (st.native ? "KiCad skew rule (desktop DRC checks it too)" : "Junction's DRC") : undefined,
        status: st ? { ok: st.ok, target: r(st.target), target_from: st.targetFrom, missing: st.missing.length ? st.missing : undefined, members: st.entries.map((e: any) => ({ member: e.label, value: r(e.value), delta: r(e.delta), ok: e.ok })) } : undefined };
    });
    const applied = appliedFab(dru); const rules = ((pro.board || {}).design_settings || {}).rules || {};
    return { result: { document: sess.entry.path, rules_file: (rulesDoc(p) || { path: null }).path,
      net_classes: (ns.classes || []).map((c: any) => { const o: any = { name: c.name }; for (const k of CLASS_KEYS) if (typeof c[k] === "number") o[k] = c[k]; return o; }),
      net_class_patterns: (ns.netclass_patterns || []).map((x: any) => ({ pattern: x.pattern, net_class: x.netclass })),
      constraint_manager: { objects, groups },
      pairs_on_board: act.pairs.map((x: any) => ({ name: C.pairLabel(C.pairName(x)), nets: [x.P, x.N] })).slice(0, 60),
      chains_on_board: act.chainRows.map((c: any) => c.name).slice(0, 60),
      clearance_matrix: readMatrix(dru),
      fab: { applied: applied ? applied.id : null, minimums: capRows(applied || suggestProcess(doc.copperLayers || 2), rules).map((x) => ({ key: x.key, fab: x.value, board: x.current, board_allows_less: x.tighter || undefined })),
        processes: FAB_PROCESSES.map((f) => ({ id: f.id, name: f.name, url: f.url })) },
      custom_rules: design.customRulesSummary(dru),
      timing: P.timingVision ? P.timingVision.netTimings(doc, s, dru).map((t: any) => ({ net: t.net, state: t.state, value: t.value, unit: t.unit, min: t.min, max: t.max, margin: t.margin, rule: t.rule })) : undefined,
      rule_sets: P.ruleSets ? P.ruleSets.ruleSets(dru).filter((x: any) => x.kind !== "custom" || x.rules.length).map((x: any) => ({ name: x.name, kind: x.kind, enabled: x.enabled, rules: x.rules })) : undefined,
      stackup_source: (() => { const src = fabSourceOf((pro.junction || {}).fab_stackup); return src.mode === "manufacturer" && src.build ? { source: "manufacturer", vendor: src.build.vendor, type: src.build.type, stackup: src.build.id } : { source: "custom" }; })(),
      fab_stackups: fabStackups(req.args && req.args.fab_stackups),
      note: "Lengths mm, delays ps. set_constraints changes any of this; run_checks reports what breaks it. A manufacturer stackup is applied with apply_changes {op: set_stackup, fab_stackup: <id>}; stackup_source says whether the board uses one (Board Setup's Manufacturer / Custom choice)." } };
  });
}

/** get_constraints' fab_stackups: every fab's published stackups (Board Setup > Physical Stackup > Manufacturer stackups).
 *  Without a filter, what each fab offers per board type; with {vendor?, type?, layers?, search?}, the matching stackups. */
function fabStackups(filter: any): any {
  const types = BOARD_TYPES.map(([id]) => id);
  if (!filter || typeof filter !== "object") {
    return { checked: CHECKED, how: "Pass fab_stackups: {vendor?, type?, layers?, search?} to list the stackups, or {vendor, type} for the fab's order options (the Board Setup dropdowns: layers, thickness, outer/inner copper, residual copper, material, stackup) and the values each offers; apply one with apply_changes set_stackup fab_stackup (an id) or fab_options.",
      vendors: VENDORS.map((v) => ({ vendor: v.name, stackups: Object.fromEntries(types.map((t) => [t, FAB_STACKUPS.filter((b) => b.vendor === v.name && b.type === t).length]).filter(([, n]) => n)),
        pages: Object.fromEntries(Object.entries(v.pages).filter(([, u]) => u)), notes: v.notes, mask_colors: v.mask, silk_colors: v.silk, coverlay_colors: v.coverlay, stiffeners: v.stiffeners })) };
  }
  if (filter.type !== undefined && !types.includes(filter.type)) throw new ToolError(`fab_stackups type is one of ${types.join(", ")}`);
  const vendor = filter.vendor === undefined ? null : String(filter.vendor).toLowerCase(), words = String(filter.search || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (vendor && !VENDORS.some((v) => v.name.toLowerCase() === vendor)) throw new ToolError(`fab_stackups vendor is one of ${VENDORS.map((v) => v.name).join(", ")}`);
  const optionTree = filter.vendor !== undefined && filter.type !== undefined && filter.layers === undefined && !filter.search ? orderOptions(VENDORS.find((v) => v.name.toLowerCase() === vendor)!.name, filter.type) : undefined;
  const hits = FAB_STACKUPS.filter((b) => (!vendor || b.vendor.toLowerCase() === vendor) && (filter.type === undefined || b.type === filter.type)
    && (filter.layers === undefined || layerCount(b) === Number(filter.layers)) && words.every((w) => b.id.toLowerCase().includes(w)));
  const r = (v: number) => Math.round(v * 10000) / 10000;
  return { count: hits.length, stackups: hits.slice(0, 150).map((b) => ({ id: b.id, vendor: b.vendor, type: b.type, layers: layerCount(b), kicad_copper_layers: b.copper.length, nominal_mm: b.nominal, stack_mm: buildThickness(b),
    copper_mm: b.copper.map(r), coverlay_mm: b.coverlay ? b.coverlay.thickness : undefined, flex: b.flex ? { layers: b.flex.layers, core_mm: b.flex.core, coverlay_mm: b.flex.coverlay } : undefined,
    options: Object.fromEntries(OPTION_KEYS.filter(([k]) => k !== "build").map(([k]) => [k, buildOptions(b)[k][0]]).filter(([, x]) => x)),
    source: b.source, checked: b.checked, derived: b.derived })), truncated: hits.length > 150 || undefined, order_options: optionTree };
}
/** The order options of one fab and board type: every value each dropdown has across its stackups. */
function orderOptions(vendor: string, kind: BoardKind): any {
  const r = resolveFabOptions(vendor, kind, {});
  const out: Record<string, string[]> = {};
  for (const [k] of OPTION_KEYS) {
    if (k === "build") continue;
    const vals = [...new Set(r.builds.map((b) => buildOptions(b)[k]).sort((a, c) => a[1] - c[1]).map(([x]) => x))].filter(Boolean);
    if (vals.length) out[k] = vals;
  }
  return { options: out, how: "Each value is offered only with some values of the options before it (layers, thickness, outer, inner, residual, material); set_stackup fab_options resolves them to one stackup or says which are left to choose." };
}

/** A pair named as the Constraint Manager stores it (base|P|N), from its base name, either net, or the stored name. */
function resolvePair(C: any, names: string[], name: string): string {
  if (String(name).split("|").length === 3) return name;
  const pairs = C.boardPairs(names); const q = String(name).trim();
  const hit = pairs.find((x: any) => x.base === q || C.pairLabel(C.pairName(x)) === q || x.P === q || x.N === q);
  if (!hit) throw new ToolError(`There is no differential pair "${name}" on the board (a pair is two nets named …P/…N or …+/…-). pairs_on_board in get_constraints lists them.`);
  return C.pairName(hit);
}
function cmPatch(o: any, a: any): void {
  for (const [k, f] of Object.entries(CM_FIELDS)) {
    if (!(k in a)) continue; const v = a[k];
    if (v === null) { delete o[f]; continue; }
    if ((MOM_KEYS as readonly string[]).includes(f)) {
      const w = typeof v === "number" ? { max: v } : v; if (!w || typeof w !== "object") throw new ToolError(`${k} is a {min, opt, max} window in mm (length may be ps with length_unit ps).`);
      o[f] = { min: typeof w.min === "number" ? w.min : null, opt: typeof w.opt === "number" ? w.opt : null, max: typeof w.max === "number" ? w.max : null };
    } else if (f === "lengthUnit" || f === "phaseUnit") { if (v !== "mm" && v !== "ps") throw new ToolError(`${k} is mm or ps.`); o[f] = v; }
    else { if (typeof v !== "number" || !isFinite(v) || v < 0) throw new ToolError(f === "current" ? `${k} is the current in A` : f === "tempRise" ? `${k} is the allowed temperature rise in K` : `${k} must be a number (mm, or ps for a delay).`); o[f] = v; }
  }
}

/** set_constraints: write the Constraint Manager, net classes and their members, the clearance matrix and a fab process. */
async function setConstraints(req: Request): Promise<Reply> {
  const p = needProject(req); const a = req.args || {};
  if (!a.dry_run) needWrite(req, p);
  return withDocument(req, "board", async (sess, doc, ed) => {
    if (!a.dry_run && ed.viewOnly) throw new ToolError(`You have view-only access to ${p.name}.`);
    const C = CM(); const P = W.PcbTools; const pro = p.docs.find((d) => d.docType === "kicad_pro");
    const druBefore: string = (await rulesFile(p, true)) || ""; const proBefore = pro ? await projectFile(p, true) : null;
    const done: string[] = [];
    const names: string[] = [...new Set(((doc.nets || new Map()) as Map<number, string>).values())].filter(Boolean) as string[];
    const chainNames = new Set<string>(); try { for (const c of P.constraintManager.boardActuals(doc, P.designSettings(ed.proSettings || null)).chainRows) chainNames.add(c.name); } catch { /* no chains */ }
    // ---- the Constraint Manager model (.kicad_dru block)
    const model = C.pruneModel(C.readModel(druBefore));
    const objName = (kind: string, name: string): string => {
      if (kind === "pair") return resolvePair(C, names, name);
      if (kind === "net" && !names.includes(name)) throw new ToolError(`There is no net "${name}" on the board.`);
      if (kind === "chain" && !chainNames.has(name)) throw new ToolError(`There is no net chain "${name}" on the board (chains_on_board in get_constraints lists them).`);
      return name;
    };
    for (const o of Array.isArray(a.objects) ? a.objects : []) {
      if (!["class", "chain", "pair", "net"].includes(o.kind)) throw new ToolError("Each object needs kind: class, chain, pair or net.");
      const name = objName(o.kind, String(o.name || "")); let have = model.objects.find((x: any) => x.kind === o.kind && x.name === name);
      if (!have) { have = { kind: o.kind, name }; model.objects.push(have); }
      cmPatch(have, o); done.push(`Constraint Manager: ${o.kind} ${o.name} set`);
    }
    for (const o of Array.isArray(a.remove_objects) ? a.remove_objects : []) {
      const name = o.kind === "pair" ? resolvePair(C, names, String(o.name)) : String(o.name); const n = model.objects.length;
      model.objects = model.objects.filter((x: any) => !(x.kind === o.kind && x.name === name)); if (model.objects.length < n) done.push(`Constraint Manager: ${o.kind} ${o.name} removed`);
    }
    for (const g of Array.isArray(a.groups) ? a.groups : []) {
      if (!g || typeof g.name !== "string" || !g.name.trim()) throw new ToolError("Each match group needs a name.");
      let have = model.groups.find((x: any) => x.name === g.name);
      if (!have) { have = { name: g.name, members: [], tolerance: 0.1, unit: "mm" }; model.groups.push(have); }
      if (Array.isArray(g.members)) have.members = g.members.map((m: any) => { const mm = typeof m === "string" ? { kind: "net", name: m } : m; if (!["net", "pair", "chain"].includes(mm.kind)) throw new ToolError("A group member is a net, pair or chain."); return { kind: mm.kind, name: objName(mm.kind, String(mm.name)) }; });
      if (typeof g.tolerance === "number") have.tolerance = g.tolerance;
      if (g.unit === "mm" || g.unit === "ps") have.unit = g.unit;
      if (g.target !== undefined) {
        const t = g.target; if (t === null || t === "longest" || (t && t.kind === "longest")) delete have.target;
        else if (typeof t === "number" || (t && t.kind === "value")) have.target = { kind: "value", value: typeof t === "number" ? t : Number(t.value) };
        else if (typeof t === "string" || (t && t.kind === "member")) { const n = typeof t === "string" ? t : String(t.name); have.target = { kind: "member", name: n }; }
      }
      if (!have.members.length) throw new ToolError(`Match group ${g.name} has no members.`);
      done.push(`Match group ${g.name}: ${have.members.length} members, ±${have.tolerance} ${have.unit}`);
    }
    for (const n of Array.isArray(a.remove_groups) ? a.remove_groups : []) { const k = model.groups.length; model.groups = model.groups.filter((x: any) => x.name !== n); if (model.groups.length < k) done.push(`Match group ${n} removed`); }
    let dru = C.withModel(druBefore, C.pruneModel(model));
    // ---- Design Rule Sets: named blocks of the custom rules (pcb-tools/rule-sets.ts)
    for (const rs of Array.isArray(a.rule_sets) ? a.rule_sets : []) {
      if (!rs || typeof rs.set !== "string") throw new ToolError("Each rule_sets entry is {set, create?, rules?, rename?, enabled?, remove?}.");
      try { dru = P.ruleSets.editRuleSets(dru, { set: rs.set, create: rs.create === true, rules: Array.isArray(rs.rules) ? rs.rules.map(String) : undefined, rename: typeof rs.rename === "string" ? rs.rename : undefined, enabled: typeof rs.enabled === "boolean" ? rs.enabled : undefined, remove: rs.remove === true, dropRules: rs.drop_rules === true }); }
      catch (e) { throw new ToolError(e instanceof Error ? e.message : String(e)); }
      done.push(`Rule set ${rs.set}: ${rs.remove ? "removed" : [rs.create ? "created" : "", Array.isArray(rs.rules) ? `${rs.rules.length} rule${rs.rules.length === 1 ? "" : "s"} moved in` : "", typeof rs.rename === "string" ? `renamed ${rs.rename}` : "", rs.enabled === false ? "switched off" : rs.enabled === true ? "switched on" : ""].filter(Boolean).join(", ") || "unchanged"}`);
    }
    // ---- the clearance matrix
    if (a.clearance_matrix !== undefined) {
      const cells = new Map<string, MatrixCell>(); const key = (x: string, y: string) => [x, y].sort().join("\u0000");
      if (!a.clearance_matrix_replace) for (const c of readMatrix(dru)) cells.set(key(c.a, c.b), c);
      for (const c of Array.isArray(a.clearance_matrix) ? a.clearance_matrix : []) {
        if (typeof c.a !== "string" || typeof c.b !== "string") throw new ToolError("A clearance matrix cell is {a, b, mm} with two net class names.");
        if (!c.mm) cells.delete(key(c.a, c.b)); else cells.set(key(c.a, c.b), { a: c.a, b: c.b, mm: Number(c.mm) });
      }
      dru = withMatrix(dru, [...cells.values()]); done.push(`Clearance matrix: ${cells.size} cell${cells.size === 1 ? "" : "s"}`);
    }
    // ---- a fab process: its minimums into the project file, the rest as rules
    let fab: FabProcess | null | undefined;
    if (a.fab_process !== undefined) {
      if (a.fab_process === null || a.fab_process === "none") { fab = null; dru = withFabBlock(dru, null); done.push("Fab rules removed"); }
      else { fab = fabById(String(a.fab_process)); if (!fab) throw new ToolError(`There is no fab process "${a.fab_process}". The processes: ${FAB_PROCESSES.map((f) => f.id).join(", ")}.`);
        dru = withFabBlock(dru, fabRules(fab, typeof a.part_spacing === "number" ? { partSpacing: a.part_spacing } : null)); done.push(`Fab process ${fab.name} applied (minimums and rules)`); }
    }
    // ---- net classes and their members (.kicad_pro)
    const classes = Array.isArray(a.net_classes) ? a.net_classes : []; const assign = Array.isArray(a.assign) ? a.assign : []; const unassign = Array.isArray(a.unassign) ? a.unassign : [];
    const proChange = classes.length || assign.length || unassign.length || fab || (Array.isArray(a.remove_net_classes) && a.remove_net_classes.length);
    if (proChange && (!pro || !proBefore)) throw new ToolError("This project has no .kicad_pro file, so its net classes and minimums cannot be changed.");
    const mutatePro = (j: any) => {
      for (const c of classes) { if (!c || typeof c.name !== "string") throw new ToolError("A net class needs a name."); writeRules(j, { net_class: c.name });
        const cls = j.net_settings.classes.find((x: any) => x.name === c.name); for (const k of CLASS_KEYS) if (typeof c[k] === "number") cls[k] = c[k]; }
      const ns = j.net_settings = j.net_settings || { classes: [], meta: { version: 4 } };
      for (const n of Array.isArray(a.remove_net_classes) ? a.remove_net_classes : []) if (n !== "Default") { ns.classes = (ns.classes || []).filter((x: any) => x.name !== n); ns.netclass_patterns = (ns.netclass_patterns || []).filter((x: any) => x.netclass !== n); }
      if (assign.length || unassign.length) {
        const pats: any[] = ns.netclass_patterns = Array.isArray(ns.netclass_patterns) ? ns.netclass_patterns : [];
        for (const u of unassign) { const i = pats.findIndex((x) => x.pattern === (typeof u === "string" ? u : u.pattern)); if (i >= 0) pats.splice(i, 1); }
        for (const x of assign) {
          if (!x || typeof x.pattern !== "string" || typeof x.net_class !== "string") throw new ToolError("assign takes {pattern, net_class}: a net name or a wildcard pattern (DQ*, /USB_D?) and the class.");
          if (!(ns.classes || []).some((c: any) => c.name === x.net_class) && x.net_class !== "Default") throw new ToolError(`There is no net class "${x.net_class}"; add it under net_classes first.`);
          const i = pats.findIndex((y) => y.pattern === x.pattern); if (i >= 0) pats[i].netclass = x.net_class; else pats.push({ netclass: x.net_class, pattern: x.pattern });
        }
      }
      if (fab) { const ds = ((j.board = j.board || {}).design_settings = j.board.design_settings || {}); const rules = ds.rules = ds.rules || {}; for (const e of projectEdits(fab)) rules[e.path[e.path.length - 1]] = e.value; }
    };
    if (classes.length) done.push(`Net classes set: ${classes.map((c: any) => c.name).join(", ")}`);
    if (assign.length) done.push(`Assigned: ${assign.map((x: any) => `${x.pattern} → ${x.net_class}`).join(", ")}`);
    if (unassign.length) done.push(`Unassigned: ${unassign.map((x: any) => (typeof x === "string" ? x : x.pattern)).join(", ")}`);
    let proAfter = proBefore; if (proChange && proBefore) { const j = JSON.parse(proBefore); mutatePro(j); proAfter = JSON.stringify(j); }
    const tune: string[] = Array.isArray(a.tune_groups) ? a.tune_groups.map(String) : [];
    for (const n of tune) if (!C.pruneModel(C.readModel(dru)).groups.some((g: any) => g.name === n)) throw new ToolError(`There is no match group "${n}" to tune.`);
    if (!done.length && !tune.length) throw new ToolError("Nothing to change: pass objects, groups, net_classes, assign, clearance_matrix, fab_process, rule_sets or tune_groups.");
    // what the rules check says with the new rules
    const checkWith = (text: string, proText: string | null) => { const was = [ed.druText, ed.proSettings]; ed.druText = text; ed.proSettings = proText; try { const m = design.boardDrc(doc); return { errors: m.filter((x: any) => x.severity === "error").length, warnings: m.filter((x: any) => x.severity === "warning").length }; } catch { return undefined; } finally { [ed.druText, ed.proSettings] = was; } };
    const compiled = design.customRulesSummary(dru);
    if (compiled && Array.isArray(compiled.errors) && compiled.errors.length) throw new ToolError(`The rules would not compile: ${(compiled.errors as string[]).join("; ")}. Nothing was changed.`);
    if (a.dry_run) return { result: { applied: false, would: done.concat(tune.map((n: string) => `Tune Group ${n}`)), checks_before: checkWith(druBefore, proBefore), checks_after: checkWith(dru, proAfter), note: "Dry run: nothing was changed. Call again without dry_run to write it." } };
    // ---- write: the rules file, the project file, then the tuning patterns
    const undo: any = { inverse: [], after: {} };
    if (dru !== druBefore) { const docId = await saveRules(p, dru, "Constraints"); undo.dru = { docId, text: druBefore }; ed.druText = dru; }
    if (proChange && pro) { undo.pro = proSections(proBefore); const saved = await editProjectFile(conn, pro.docId, mutatePro, "Constraints"); proCache.set(pro.docId, { at: Date.now(), text: saved.text }); ed.proSettings = saved.text; }
    const tuned: any[] = [];
    for (const n of tune) {
      // Tune Match Group on a copy of the board; its patterns are then sent as one edit
      const scratch = Object.assign(Object.create(Object.getPrototypeOf(doc)), doc, { items: new Map(doc.items) }); let acc: any[] = [];
      const ctx: any = { doc: scratch, designSettings: ed.proSettings || null, customRules: dru, snap: (q: number[]) => q, requestRender: () => undefined, toast: () => undefined, setHighlight: () => undefined, setSelection: () => undefined,
        commit: (changes: any[]) => { for (const c of changes) K().applyChange(scratch, c, sess.IU); acc = P.foldChanges(acc, changes); } };
      let rep: any; try { rep = C.tuneGroup(ctx, n, C.pruneModel(C.readModel(dru))); } catch (e) { tuned.push({ group: n, error: e instanceof Error ? e.message : String(e) }); continue; }
      if (acc.length) { const u = await sess.commit(acc); undo.inverse = u.inverse.concat(undo.inverse); Object.assign(undo.after, u.after); }
      tuned.push({ group: n, patterns: rep.patterns, target: rep.target, target_from: rep.targetFrom, tolerance: rep.tolerance, unit: rep.unit, ok: rep.ok, members: rep.lines.map((l: any) => ({ member: l.member, before: l.before, after: l.after, ok: l.ok, note: l.note })) });
    }
    const after = checkWith(ed.druText || "", ed.proSettings || null);
    return { result: { applied: true, changed: done, tuned: tuned.length ? tuned : undefined, rules_file: (rulesDoc(p) || { path: null }).path, checks: after,
        note: "Written where the editor's Constraint Manager, Clearance Matrix and Fab Capabilities keep them (.kicad_dru blocks and the .kicad_pro net classes); everyone's DRC uses them now. undo_changes takes it back." },
      record: { docId: sess.entry.docId, title: a.title || "Constraints", edits: done, undo } };
  });
}

// ---------------------------------------------------------------- dispatch

const TOOLS: Record<string, (req: Request) => Promise<Reply>> = {
  get_design_overview: async (req) => {
    const p = needProject(req); const name = req.args.document || (rootSchematic(p) || p.docs.find((d) => d.docType === "kicad_pcb") || { path: "" }).path;
    if (!name) { W.CollabEditor = editorFor(req, p, null, null); try { return { result: design.overview() }; } finally { W.CollabEditor = null; } }
    return withDocument(req, name, () => { const o: any = design.overview(); delete o.selection; for (const d of o.documents || []) { d.described_below = d.open || undefined; delete d.open; } o.document = o.open_document; delete o.open_document; return { result: o }; });
  },
  list_components: (req) => withDocument(req, req.args.document, async () => ({ result: await design.listComponents(without(req.args)) })),
  get_component: (req) => withDocument(req, req.args.document, async () => ({ result: await design.getComponent(without(req.args) as any) })),
  list_nets: (req) => withDocument(req, req.args.document, async () => ({ result: await design.listNets(without(req.args)) })),
  // scope "system": the checks across the boards of a multi-board system (web/domains/pcb/system)
  run_checks: (req) => (req.args && req.args.scope === "system" ? systemsCall(Object.assign({}, req, { args: { action: "check", system: req.args.system } })) : withDocument(req, req.args.document, async (sess, doc, ed) => {
    const a = req.args || {}; const ex = Array.isArray(a.exclude) ? a.exclude : [], unex = Array.isArray(a.unexclude) ? a.unexclude : [];
    let record: any, changed: unknown;
    if (ex.length || unex.length) {
      // DRC dialog, Exclude this violation / Remove exclusion: the project's board.design_settings.drc_exclusions
      const p = needProject(req); needWrite(req, p); if (doc.type === "sch") throw new ToolError("Exclusions are for the board's DRC; open the board.");
      requireSheetReview(req);
      const pro = p.docs.find((d) => d.docType === "kicad_pro"); if (!pro) throw new ToolError("This project has no .kicad_pro file to keep exclusions in.");
      const text = await projectFile(p, true); if (!text) throw new ToolError("The project file could not be read.");
      const path = ["board", "design_settings", "drc_exclusions"]; const was = rulesBefore(text, [path]);
      const r = design.exclusionEdit(doc, W.PcbTools.projectExclusions(text), ex, unex);
      const saved = await editProjectFile(conn, pro.docId, (j) => setPath(j, path, r.entries), "DRC exclusions"); proCache.set(pro.docId, { at: Date.now(), text: saved.text }); ed.proSettings = saved.text;
      changed = { excluded: r.added.length ? r.added : undefined, brought_back: r.removed.length ? r.removed : undefined };
      record = { docId: sess.entry.docId, title: "DRC exclusions", edits: [...r.added.map((x) => `Exclude ${x}`), ...r.removed.map((x) => `Remove exclusion ${x}`)], undo: { inverse: [], after: {}, rules: was } };
    }
    const res: any = await design.runChecks({ engine: a.engine, dfa: a.dfa === true, footprints: a.footprints === true || Array.isArray(a.footprints) ? a.footprints : undefined, show_excluded: a.show_excluded === true, rule_set: typeof a.rule_set === "string" || Array.isArray(a.rule_set) ? a.rule_set : undefined, off_grid: a.off_grid, body_clearance: a.body_clearance });
    if (changed) res.exclusions_changed = changed;
    if (a.library_drift === true) res.library_drift = await libraryDriftReport(needProject(req), sess, doc);
    return { result: shortChecks(res, a), record };
  })),
  get_items: (req) => withDocument(req, req.args.document, async () => ({ result: await design.getItems(without(req.args)) })),
  fits: (req) => withDocument(req, req.args.document, async () => ({ result: await design.fitsCheck(without(req.args)) })),
  // hand routing by the numbers: streets, planar order, lanes, pour islands, a tune preview (design.handRoute, read-only)
  hand_route: (req) => withDocument(req, "board", async () => ({ result: await design.handRoute(without(req.args)) })),
  // Reuse a past layout (ai/layout-reuse.ts, pcbnew/analysis/layout_reuse.cpp): find lists, apply goes through apply_changes
  layout_reuse: (req) => layoutReuse(req),
  get_geometry: (req) => withDocument(req, req.args.document, async () => ({ result: await design.geometry({ silk: req.args.silk === true }) })),
  check_layout: checkSheetLayout,
  review_design: (req) => withDocument(req, req.args.document, async () => ({ result: await reviewDesign({ level: req.args.level, rule: req.args.rule, plan: req.args.plan, reliability: req.args.reliability }) })),
  find_datasheets: (req) => withDocument(req, req.args.document, async () => ({ result: await design.findDatasheets(without(req.args)) })),
  get_board_info: (req) => withDocument(req, "board", async (sess, doc) => {
    const info: any = await design.boardInfo();
    // the board, copper and exposed copper areas as KiCad's Board Statistics measures them (board_extras.cpp)
    if (info && typeof info === "object" && doc && doc.type === "pcb") {
      try {
        const p = needProject(req);
        const a = await nodeEngineAnalysis({ pcb: engineBoardText(sess, doc), pro: await projectFile(p), dru: await rulesFile(p) }, { kind: "board_areas" });
        if (a && typeof a.error !== "string") info.areas_mm2 = { board: a.board_area, front_copper: a.front_copper_area, back_copper: a.back_copper_area, front_exposed_copper: a.front_exposed_copper_area, back_exposed_copper: a.back_exposed_copper_area };
      } catch { /* the engine is optional here */ }
    }
    return { result: info };
  }),
  read_datasheet: async (req) => ({ result: await library.readDatasheet(req.args || {}) }),
  find_parts: async (req) => ({ result: await library.findParts(req.args || {}) }),
  get_library_part: async (req) => ({ result: await library.getLibraryPart(req.args || {}) }),
  apply_changes: (req) => applyChanges(req, req.args && req.args.live === true),
  run_python: runPython,
  undo_changes: undoChanges,
  redo_changes: undoChanges,
  read_document: readDocument,
  render_view: renderView,
  highlight: (req) => withDocument(req, req.args.document, async (sess, doc) => ({ result: await highlight(sess, doc, req.args || {}) })),
  get_selection: getSelection,
  compare_versions: compareVersions,
  get_bom: bomTool,
  hdi: hdiTool,
  bom_export: bomExportTool,
  export_fab: exportFab,
  kicad_export: kicadExport,
  drawings: drawingsCall,
  systems: systemsCall,
  harnesses: harnessesCall,
  get_constraints: getConstraints,
  set_constraints: setConstraints,
  list_proposals: listProposals,
  simulate,
  simulate_em: simulateEmTool,
  check_signal_integrity: integrityTool("si"),
  simulate_power: integrityTool("pi"),
  propose_fixes: proposeFixes,
  trace_net: (req) => withDocument(req, req.args.document, async (sess, doc) => {
    const res: any = traceNet(doc, sess.entry.path, req.args.net);
    if (req.args.highlight === true) res.highlight = await highlight(sess, doc, { nets: [req.args.net], note: req.args.note, seconds: req.args.seconds });
    return { result: res };
  }),
  list_comments: listComments,
  add_comment: addComment,
  resolve_comment: resolveComment,
  list_checkpoints: listCheckpoints,
  create_checkpoint: createCheckpoint,
  branches: branchesTool,
  mcad_exchange: mcadExchange,
  design_blocks: designBlocksTool,
  releases: releasesTool,
  jira: jiraTool,
  database_libraries: databaseLibrariesTool,
  requirements: requirementsTool,
  part_libraries: partLibrariesTool,
  part_revisions: partRevisionsTool,
  footprint_wizard: footprintWizardTool,
  part_from_datasheet: partFromDatasheetTool,
  enclosure_from_board: enclosureTool,
  plan_routes: planRoutesTool,
  main_paths: mainPathsTool,
  layout_candidates: layoutCandidatesTool,
  design_assertions: designAssertionsTool,
  footprint_libraries: footprintLibrariesTool,
  pin_planning: pinPlanningTool,
  split_symbol_units: splitSymbolUnitsTool,
  import_gerbers: importGerbersTool,
  git_sync: gitSyncTool,
  teams: teamsTool,
  team_integrations: teamIntegrationsTool,
  enterprise: enterpriseTool,
  ideas: ideasTool,
  crash_reports: crashReportsTool,
  email_addresses: emailAddressesTool,
  create_project: createProject,
  create_pcb: createPcbTool,
  // not a person's tool: the server folds a document's journal into a new stored file with it (src/compact.rs)
  fold_ops: async (req) => ({ result: foldOps(K(), String(req.args.docType), String(req.args.file), Array.isArray(req.args.ops) ? req.args.ops : []) }),
  repair_demo_ground: async (req) => ({ result: await repairDemoGround(K(), W.CollabTools.sch._, W.PcbTools, req.args.board, req.args.schematic, req.args.projectFile) }),
};

/** The PCB of each project the electronics tools last worked on, for calls that do not say which. */
const lastPcb = new Map<string, string>();

/**
 * A project may hold several PCBs, each a KiCad project in a folder of its own (web/platform/doctabs/pcbs.ts).
 * The electronics tools work on one at a time, exactly as the browser's editor does: before a tool runs, the
 * request's project is narrowed to the documents of ONE PCB, with paths relative to its folder, so "the board",
 * "the root sheet", the project file and the library tables it finds are that PCB's and no other's.
 *
 * Which PCB: the one `document` names (a path as get_project lists it, "Motor driver/Motor driver.kicad_sch"; or
 * the PCB's name in front of what a document may be called, "Motor driver/board"); a call that names none works on
 * the PCB this connection used last, else the first.  A project that is one PCB at its root is left as it is.
 * Returns what to tell the assistant when there was a choice.
 */
export function scopeToPcb(req: Request): { pcb: string; note: string } | null {
  const p = req.project; if (!p) return null;
  const pcbs = pcbsOf(p.docs, p.name);
  if (!pcbs.length || (pcbs.length === 1 && !pcbs[0].dir)) { if (req.args) delete req.args.pcb; return null; }      // one PCB at the root: nothing to choose
  const said = req.args && typeof req.args.document === "string" ? req.args.document.trim().replace(/\\/g, "/") : "";
  const lower = said.toLowerCase();
  let pcb: Pcb<DocEntry> | undefined, within: string | undefined;
  // `pcb` names the PCB outright (its name or folder, any letter case): a script that says which PCB it is for never
  // lands on another one because of what an earlier call worked on
  const askedPcb = req.args && typeof req.args.pcb === "string" ? req.args.pcb.trim().replace(/\\/g, "/").replace(/\/+$/, "") : "";
  if (req.args) delete req.args.pcb;
  const list = () => pcbs.map((x) => `"${x.name}"`).join(", ");
  if (askedPcb) {
    const a = askedPcb.toLowerCase();
    const hits = pcbs.filter((x) => x.name.toLowerCase() === a || (x.dir || "").toLowerCase() === a);
    if (hits.length !== 1) throw new ToolError(hits.length ? `pcb "${askedPcb}" names more than one PCB (${hits.map((x) => `"${x.dir}"`).join(", ")}); give its folder.` : `This project has no PCB "${askedPcb}". Its PCBs: ${list()}.`);
    pcb = hits[0];
    if (said) {
      const whole = p.docs.find((d) => d.docId === said || d.path.toLowerCase() === lower);
      const other = whole ? pcbOfDoc(pcbs, whole.docId) : undefined;
      if (other && other.key !== pcb.key) throw new ToolError(`document "${said}" is in PCB "${other.name}", not in "${pcb.name}" named by pcb. Name one PCB.`);
      within = whole && other ? relativePath(pcb.dir, whole.path) : said.replace(new RegExp(`^${(pcb.dir || pcb.name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`, "i"), "");
    }
  }
  if (!pcb && said) {
    const whole = p.docs.find((d) => d.docId === said || d.path.toLowerCase() === lower);
    if (whole) { pcb = pcbOfDoc(pcbs, whole.docId); if (pcb) within = relativePath(pcb.dir, whole.path); }
    // A folder called "Board" must not swallow document: "board". Use pcb: "Board"
    // or "Board/board" to choose that PCB explicitly.
    if (!pcb && !/^(board|pcb|the board|schematic|sch|root|the schematic)$/.test(lower)) {
      // "<PCB folder or name>/<what>", the longest that fits
      const fits = (x: Pcb<DocEntry>): string | null => [x.dir, x.name].filter(Boolean).map((n) => n.toLowerCase()).find((n) => lower === n || lower.startsWith(n + "/")) || null;
      pcb = pcbs.filter((x) => fits(x) !== null).sort((a, b) => fits(b)!.length - fits(a)!.length)[0];
      if (pcb) within = said.slice(fits(pcb)!.length).replace(/^\/+/, "");
    }
  }
  const named = !!pcb;
  // a script works on whatever PCB it finds: in a project of several it must say which, never inherit the last one used
  if (!pcb && req.tool === "run_python" && pcbs.length > 1)
    throw new ToolError(`This project has ${pcbs.length} PCBs: ${list()}. Say which one the script is for with pcb: "<PCB name>" (or a document path inside it); a script never works on the PCB an earlier call used.`);
  if (!pcb) pcb = pcbs.find((x) => x.key === lastPcb.get(p.projectId)) || pcbs[0];
  lastPcb.set(p.projectId, pcb.key);
  if (named) { if (within) req.args.document = within; else delete req.args.document; }
  req.project = { ...p, docs: scopedDocs(p.docs, pcbs, pcb) };
  scope = { projectId: p.projectId, dir: pcb.dir, pcbs };
  if (pcbs.length < 2) return { pcb: pcb.name, note: "" };
  return { pcb: pcb.name, note: `This project has ${pcbs.length} PCBs: ${pcbs.map((x) => `"${x.name}"`).join(", ")}. This call worked on "${pcb.name}"${named ? "" : " (none was named: the one used last, else the first)"}. Documents are named inside their PCB; to work on another, pass document as "<PCB name>/board", "<PCB name>/schematic" or "<PCB name>/<sheet>.kicad_sch".` };
}

async function handle(req: Request): Promise<any> {
  currentRun = typeof req.run === "string" ? req.run : "";
  // One person's calls may run in several of these processes (src/mcp_host.rs).  What outlives a call here is either
  // live (the documents held open) or handed over: the PCB used last, and word that another process has been at work
  // since, so that the short-lived copies of documents kept here may be older than what it changed.
  if (req.project && typeof req.lastPcb === "string") lastPcb.set(req.project.projectId, req.lastPcb);
  if (req.othersWorked) { design.forgetDocs(); proCache.clear(); druCache.clear(); }
  useFontProject(req.project ? req.project.projectId : "");
  conn = { base: req.base, token: req.token, agent: req.agent || "" };
  // Links a tool gives a person are on the site the client reached (the server's `site`), never on `base`, which
  // is this machine's own loopback address: every tool reads it as args.__site.
  if (req.site && req.args && typeof req.args === "object" && !req.args.__site) req.args.__site = req.site;
  // the electronics tools are this file's; every other domain brings its own table (web/domains/mcp-tools.ts)
  const tool = TOOLS[req.tool] || DOMAIN_TOOLS.map((d) => d.tools[req.tool]).find(Boolean);
  if (!tool) return { id: req.id, ok: false, error: `Unknown tool ${req.tool}.` };
  try {
    // the electronics tools see one PCB of the project; the other domains' tools see the whole project
    scope = null;
    // create_pcb works on the project's PCBs as a whole
    // the server names the board of an Onshape link by its id
    if (req.tool === "mcad_exchange" && req.args && typeof req.args.doc === "string" && !req.args.document) req.args.document = req.args.doc;
    const chosen = TOOLS[req.tool] && req.tool !== "create_pcb" ? scopeToPcb(req) : null;
    if (req.tool === "set_constraints" && !req.args?.dry_run) requireSheetReview(req);
    if (req.tool === "cad_move_board_part") req.beforeBoardWrite = id => requireSheetReview(req, id);
    announce(req);
    let r: Reply;
    try {
      r = await tool(req);
      if (req.tool === "apply_changes" || req.tool === "run_python") await verifyAppliedSheets(req, r);
    } finally { settleActivity(); }
    // the server draws the pictures without fonts: a plot's text goes as stroke-font paths
    if (r && typeof r.svg === "string") r.svg = svgTextToPaths(r.svg);
    if (r && Array.isArray(r.svgs)) r.svgs = r.svgs.map((x) => (typeof x === "string" ? svgTextToPaths(x) : x));
    if (chosen && r && r.result && typeof r.result === "object" && !Array.isArray(r.result)) {
      (r.result as Record<string, unknown>).pcb = chosen.pcb;
      if (chosen.note) (r.result as Record<string, unknown>).pcbs = chosen.note;
    }
    return Object.assign({ id: req.id, ok: true, lastPcb: chosen && req.project ? lastPcb.get(req.project.projectId) : undefined }, r);
  }
  catch (e) {
    const told = e instanceof ToolError || e instanceof McpToolError;
    if (!told) console.error("mcp host: tool failed", req.tool, e);
    return { id: req.id, ok: false, error: told ? plain((e as Error).message) : `The tool failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

let queue: Promise<void> = Promise.resolve(); let lastCall = Date.now(); let busy = 0;
const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  if (!line.trim()) return;
  let req: Request; try { req = JSON.parse(line); } catch { return; }
  busy++;
  queue = queue.then(() => handle(req)).then((out) => { process.stdout.write(JSON.stringify(out) + "\n"); }, (e) => { process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: String(e) }) + "\n"); })
    .then(() => { busy--; lastCall = Date.now(); });
});
rl.on("close", () => process.exit(0));

// Documents nobody asked about for a while are let go (the peer leaves the document), and so is the process.
const sweep = setInterval(() => {
  const now = Date.now();
  // never under a call that is still running (a long route holds its document without touching it), nor under a commit on its way
  if (!busy) for (const [id, s] of sessions) if (now - s.lastUsed > SESSION_IDLE_MS && !s.busy) { s.close(); sessions.delete(id); }
  for (const d of DOMAIN_TOOLS) if (d.sweep) d.sweep(SESSION_IDLE_MS);
  sweepDrawings(SESSION_IDLE_MS);
  sweepSystems(SESSION_IDLE_MS);
  if (!busy && now - lastCall > PROCESS_IDLE_MS) process.exit(0);
}, 30000);
if (typeof (sweep as any).unref === "function") (sweep as any).unref();
process.stdout.write(JSON.stringify({ ready: true }) + "\n");
