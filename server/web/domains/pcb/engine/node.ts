// engine/node — KiCad's wasm engine inside a Node process: the MCP host and the design harness.
//
// The browser keeps one engine per open board and feeds it every edit (bridge.ts).  A tool call has no page to
// keep it in, so here the engine reads the board as it stands for the call, from its text, runs, and is let go
// after a short idle time.  The module is the same file the browser fetches (static/dist/pyodide).
/* eslint-disable @typescript-eslint/no-explicit-any */
import { clearDir, importProjectSteps, putFiles, runJob, type JobAnswer, type JobFile, type SchSimRequest } from "./jobfs";
declare const require: any; declare const __dirname: string; declare const process: any;

export interface NodeEngineInput {
  pcb: string; pro: string | null; dru: string | null;
  /** font files of the board's text: ["<face>__<b><i>.ttf", bytes] */
  fonts?: [string, ArrayBuffer | Uint8Array][];
  refill?: boolean; allTrackErrors?: boolean;
}
export interface NodeEngineResult { report: any; version: { abi: number; kicad: string; build?: string }; loadMs: number; fillMs: number; drcMs: number }

const ABI = 5, SCH_ABI = 1, IDLE_MS = 120000;
let held: Promise<any> | null = null, timer: any = 0;

function engineDir(): string | null {
  const fs = require("node:fs"), path = require("node:path");
  const tries = [process.env.JX_ENGINE_DIR, typeof __dirname === "string" ? path.join(__dirname, "pyodide") : "", process.env.KC_PYODIDE_DIR];
  for (const d of tries) if (d && fs.existsSync(path.join(d, "junction-engine.js")) && fs.existsSync(path.join(d, "junction-engine.wasm"))) return d;
  return null;
}
/** Whether this server was built with the engine. */
export function nodeEngineAvailable(): boolean { try { return engineDir() !== null; } catch { return false; } }

function open(): Promise<any> {
  if (!held) {
    const dir = engineDir(); if (!dir) return Promise.reject(new Error("no engine"));
    const path = require("node:path");
    held = (async () => {
      const make = require(path.join(dir, "junction-engine.js"));
      const M = await make({ print: () => undefined, printErr: () => undefined });
      M.FS.mkdirTree("/work"); M.FS.mkdirTree("/fonts");
      if (!M.ccall("jx_init", "number", ["number"], [1])) throw new Error("the engine did not start");
      const v = JSON.parse(M.ccall("jx_version", "string", [], []));
      if (v.abi !== ABI) throw new Error(`engine interface ${v.abi}, expected ${ABI}`);
      // the build name desktops see for the same engines (scripts/build-engine.mjs, the desktop bundle's version)
      try { const b = JSON.parse(require("node:fs").readFileSync(path.join(dir, "engine-build.json"), "utf8")); if (b && typeof b.version === "string") v.build = b.version; } catch { /* a build without the desktop bundle */ }
      M.jxVersion = v; M.jxFonts = new Set<string>();
      return M;
    })();
    held.catch(() => { held = null; });
  }
  clearTimeout(timer); timer = setTimeout(() => { held = null; }, IDLE_MS); if (timer && timer.unref) timer.unref();
  return held;
}

/** KiCad's DRC of a board given as text, as kicad-cli `pcb drc --format json --severity-all` reports it.  Null when there is no engine here. */
export async function nodeEngineDrc(input: NodeEngineInput): Promise<NodeEngineResult | null> {
  if (!nodeEngineAvailable()) return null;
  const M = await open(); const now = (): number => Date.now();
  let fresh = false;
  for (const [name, bytes] of input.fonts || []) {
    const n = name.replace(/[\/\\]/g, "_"); if (M.jxFonts.has(n)) continue;
    M.FS.writeFile("/fonts/" + n, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); M.jxFonts.add(n); fresh = true;
  }
  if (fresh) M.ccall("jx_fonts_changed", null, [], []);
  const put = (name: string, text: string | null): void => { const p = "/work/" + name; if (text === null) { if (M.FS.analyzePath(p).exists) M.FS.unlink(p); } else M.FS.writeFile(p, text); };
  put("board.kicad_pcb", input.pcb); put("board.kicad_pro", input.pro); put("board.kicad_dru", input.dru);
  let t = now();
  if (!M.ccall("jx_load", "number", ["string"], ["/work/board.kicad_pcb"])) throw new Error("the engine could not read the board");
  const loadMs = now() - t; t = now();
  if (input.refill) M.ccall("jx_fill", "string", ["number"], [1]);
  const fillMs = now() - t; t = now();
  M.ccall("jx_drc", "string", ["string", "number", "number"], ["/work/drc.json", input.allTrackErrors ? 1 : 0, 0]);
  const report = JSON.parse(M.FS.readFile("/work/drc.json", { encoding: "utf8" }));
  return { report, version: M.jxVersion, loadMs, fillMs, drcMs: now() - t };
}

/** What a routing call hands back: each command's answer, every change the router committed, and the ratsnest left. */
export interface NodeEngineRouteResult { answers: any[]; changes: any[]; ratsnest: { names: Record<string, string>; edges: number[]; unconnected: number }; version: { abi: number; kicad: string; build?: string } }
/**
 * KiCad's interactive router on a board given as text: the commands of pcbnew/router/pns_headless_session.cpp in
 * order ({ op: "path", points: [[x, y, layer?] …] } routes through points; start / move / fix / via / layer / drag
 * drive it step by step; lengths in nm).  A route still open after the last command is cancelled.  The changes
 * are the collaboration protocol's wire changes, for the caller to apply to its document.  Null when there is no
 * engine here.
 */
export async function nodeEngineRoute(input: { pcb: string; pro: string | null; dru: string | null }, commands: Record<string, unknown>[]): Promise<NodeEngineRouteResult | null> {
  if (!nodeEngineAvailable()) return null;
  const M = await open();
  const put = (name: string, text: string | null): void => { const p = "/work/" + name; if (text === null) { if (M.FS.analyzePath(p).exists) M.FS.unlink(p); } else M.FS.writeFile(p, text); };
  put("board.kicad_pcb", input.pcb); put("board.kicad_pro", input.pro); put("board.kicad_dru", input.dru);
  if (!M.ccall("jx_load", "number", ["string"], ["/work/board.kicad_pcb"])) throw new Error("the engine could not read the board");
  const answers: any[] = [], changes: any[] = [];
  const run = (cmd: Record<string, unknown>): any => { const a = JSON.parse(M.ccall("jx_route", "string", ["string"], [JSON.stringify(cmd)])); if (a && Array.isArray(a.changes)) changes.push(...a.changes); return a; };
  let last: any = null;
  for (const cmd of commands) { last = run(cmd); const brief = Object.assign({}, last); delete brief.preview; delete brief.changes; answers.push(brief); }
  if (last && last.state && last.state !== "idle") run({ op: "cancel" });
  const ratsnest = JSON.parse(M.ccall("jx_ratsnest", "string", [], []));
  return { answers, changes, ratsnest, version: M.jxVersion };
}
/**
 * A board analysis of pcbnew/analysis (analysis_json.h: thermal3d, sketch_route, ir_drop, …) on a board given as text, in this process:
 * the C++ the desktop and the web editor's engine run.  The answer as JSON (an { error } when the analysis refuses), or
 * null when there is no engine here.
 */
export async function nodeEngineAnalysis(input: { pcb: string; pro: string | null; dru: string | null }, request: Record<string, unknown>,
  job?: { event?(e: Record<string, unknown>): void; control?(): number }): Promise<any | null> {
  if (!nodeEngineAvailable()) return null;
  const M = await open();
  const kinds: unknown = M.jxVersion && M.jxVersion.analyses;
  if (!M._jx_analysis || (Array.isArray(kinds) && !kinds.includes(request.kind))) return null;   // a build without this kind
  const put = (name: string, text: string | null): void => { const p = "/work/" + name; if (text === null) { if (M.FS.analyzePath(p).exists) M.FS.unlink(p); } else M.FS.writeFile(p, text); };
  put("board.kicad_pcb", input.pcb); put("board.kicad_pro", input.pro); put("board.kicad_dru", input.dru);
  if (!M.ccall("jx_load", "number", ["string"], ["/work/board.kicad_pcb"])) throw new Error("the engine could not read the board");
  if (!job) return JSON.parse(M.ccall("jx_analysis", "string", ["string"], [JSON.stringify(request)]));
  // as a job (pcbnew/analysis/analysis_job.h): the analysis tells what it does and asks whether to go on (0), stop and keep (1) or cancel (2)
  const control = (): number => { try { return job.control ? job.control() | 0 : 0; } catch { return 0; } };
  M.jxJobEvent = (json: string): number => { try { if (job.event) job.event(JSON.parse(json)); } catch { /* a listener must not break the run */ } return control(); };
  M.jxJobControl = control;
  try { return JSON.parse(M.ccall("jx_analysis", "string", ["string"], [JSON.stringify(request)])); }
  finally { delete M.jxJobEvent; delete M.jxJobControl; }
}
/** KiCad's ratsnest of a board given as text (RN_NET edges in nm, by net code), or null. */
export async function nodeEngineRatsnest(input: { pcb: string; pro: string | null; dru: string | null }): Promise<NodeEngineRouteResult["ratsnest"] | null> {
  const r = await nodeEngineRoute(input, []); return r ? r.ratsnest : null;
}

/** What a job hands back: kicad-cli's exit code and messages, and the files the job wrote. */
export interface NodeEngineJobResult { answer: JobAnswer; files: JobFile[]; version: { abi: number; kicad: string; build?: string } }
function putFonts(M: any, fonts: [string, ArrayBuffer | Uint8Array][] | undefined): void {
  let fresh = false;
  for (const [name, bytes] of fonts || []) {
    const n = name.replace(/[\/\\]/g, "_"); if (M.jxFonts.has(n)) continue;
    M.FS.writeFile("/fonts/" + n, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); M.jxFonts.add(n); fresh = true;
  }
  if (fresh && M._jx_fonts_changed) M.ccall("jx_fonts_changed", null, [], []);
}
/**
 * One of KiCad's board jobs (pcbnew/wasm_engine/engine_jobs.cpp: "gerbers", "drill", "pos", "ipc2581", "odb",
 * "gencad", "specctra_dsn", "ipcd356", "svg", "pdf", "dxf", "stats", …) on a board given as text, with the settings a
 * jobset stores for it; `output` is the file or folder name the job writes under.  `files` are other files of the
 * project the job reads (a drawing sheet), by path beside the board.  Null when there is no engine here.
 */
export async function nodeEngineJob(input: { pcb: string; pro: string | null; dru: string | null; stem?: string; files?: Record<string, string>; fonts?: [string, ArrayBuffer | Uint8Array][] },
  job: string, settings: Record<string, unknown>, output = "", vars: Record<string, string> = {}): Promise<NodeEngineJobResult | null> {
  if (!nodeEngineAvailable()) return null;
  const M = await open(); putFonts(M, input.fonts);
  // the board under its own name: the job names its files after it
  const stem = (input.stem || "board").replace(/[\/\\]/g, "_"), dir = "/job";
  clearDir(M.FS, dir);
  const project: Record<string, string> = { ...(input.files || {}), [stem + ".kicad_pcb"]: input.pcb };
  if (input.pro !== null) project[stem + ".kicad_pro"] = input.pro;
  if (input.dru !== null) project[stem + ".kicad_dru"] = input.dru;
  putFiles(M.FS, dir, project);
  const run = (j: string): string => { const req = JSON.parse(j); req.input = `${dir}/${stem}.kicad_pcb`; return M.ccall("jx_job", "string", ["string"], [JSON.stringify(req)]); };
  const r = runJob(M.FS, run, { job, settings, output, vars });
  return { answer: r.answer, files: r.files, version: M.jxVersion };
}
/** A board file of another tool read by KiCad's importers ("pcb_import"): the .kicad_pcb and what else the import wrote. */
export async function nodeEngineImport(name: string, data: Uint8Array | string, settings: Record<string, unknown> = {}, output = ""): Promise<NodeEngineJobResult | null> {
  if (!nodeEngineAvailable()) return null;
  const M = await open();
  const r = runJob(M.FS, (j: string) => M.ccall("jx_job", "string", ["string"], [j]), { job: "pcb_import", settings, output, input: name }, { [name]: data });
  return { answer: r.answer, files: r.files, version: M.jxVersion };
}
/**
 * Tools > Update PCB from Schematic with KiCad's own updater on a board given as text: `netlist` is the schematic's
 * netlist in KiCad format, `libs` the footprint library files its new footprints come from, by path beside the
 * board.  The answer carries the updater's report and the wire changes it made.  Null when there is no engine here.
 */
export async function nodeEngineNetlistUpdate(input: { pcb: string; pro: string | null; dru: string | null }, netlist: string, options: Record<string, unknown> = {}, libs: Record<string, string> = {}): Promise<any | null> {
  if (!nodeEngineAvailable()) return null;
  const M = await open();
  const put = (name: string, text: string | null): void => { const p = "/work/" + name; if (text === null) { if (M.FS.analyzePath(p).exists) M.FS.unlink(p); } else M.FS.writeFile(p, text); };
  // the footprint library table is only read for a board that has a project file, so one without gets an empty one
  put("board.kicad_pcb", input.pcb); put("board.kicad_pro", input.pro ?? (Object.keys(libs).length ? "{}" : null)); put("board.kicad_dru", input.dru);
  put("fp-lib-table", null); putFiles(M.FS, "/work", libs);
  M.FS.writeFile("/work/update.net", netlist);
  if (!M.ccall("jx_load", "number", ["string"], ["/work/board.kicad_pcb"])) throw new Error("the engine could not read the board");
  return JSON.parse(M.ccall("jx_netlist", "string", ["string"], [JSON.stringify({ ...options, netlist: "/work/update.net" })]));
}

// ---- the schematic engine (eeschema/wasm_engine) ----
let schHeld: Promise<any> | null = null, schTimer: any = 0;
function schEngineDir(): string | null {
  const fs = require("node:fs"), path = require("node:path");
  const tries = [process.env.JX_ENGINE_DIR, typeof __dirname === "string" ? path.join(__dirname, "pyodide") : "", process.env.KC_PYODIDE_DIR];
  for (const d of tries) if (d && fs.existsSync(path.join(d, "junction-sch-engine.js")) && fs.existsSync(path.join(d, "junction-sch-engine.wasm"))) return d;
  return null;
}
/** Whether this server was built with the schematic engine. */
export function nodeSchEngineAvailable(): boolean { try { return schEngineDir() !== null; } catch { return false; } }
function schOpen(): Promise<any> {
  if (!schHeld) {
    const dir = schEngineDir(); if (!dir) return Promise.reject(new Error("no schematic engine"));
    const path = require("node:path");
    schHeld = (async () => {
      const make = require(path.join(dir, "junction-sch-engine.js"));
      const M = await make({ print: () => undefined, printErr: () => undefined });
      M.FS.mkdirTree("/work"); M.FS.mkdirTree("/fonts");
      if (!M.ccall("jx_init", "number", ["number"], [1])) throw new Error("the schematic engine did not start");
      const v = JSON.parse(M.ccall("jx_version", "string", [], []));
      if (v.abi !== SCH_ABI) throw new Error(`schematic engine interface ${v.abi}, expected ${SCH_ABI}`);
      try { const b = JSON.parse(require("node:fs").readFileSync(path.join(dir, "engine-build.json"), "utf8")); if (b && typeof b.version === "string") v.build = b.version; } catch { /* a build without the desktop bundle */ }
      M.jxVersion = v; M.jxFonts = new Set<string>();
      return M;
    })();
    schHeld.catch(() => { schHeld = null; });
  }
  clearTimeout(schTimer); schTimer = setTimeout(() => { schHeld = null; }, IDLE_MS); if (schTimer && schTimer.unref) schTimer.unref();
  return schHeld;
}
/**
 * One of KiCad's schematic jobs (eeschema/wasm_engine/sch_engine_main.cpp: "netlist", "bom", "plot_pdf",
 * "plot_svg", "plot_dxf", "plot_ps", "erc", "pythonbom") on a project given as its files by path, `root` being the
 * root sheet.  Null when there is no schematic engine here.
 */
export async function nodeSchEngineJob(project: { root: string; files: Record<string, string | Uint8Array>; fonts?: [string, ArrayBuffer | Uint8Array][]; footprints?: Record<string, string> | ((ids: string[]) => Promise<Record<string, string>>) },
  job: string, settings: Record<string, unknown>, output = "", vars: Record<string, string> = {}): Promise<NodeEngineJobResult | null> {
  if (!nodeSchEngineAvailable()) return null;
  const M = await schOpen(); putFonts(M, project.fonts);
  clearDir(M.FS, "/work"); putFiles(M.FS, "/work", project.files);
  // library footprints for the pin maps (sch_engine_main.cpp FP_HOST_DIR), by "<nick>.pretty/<name>.kicad_mod"
  clearDir(M.FS, "/jx-fp"); if (project.footprints && typeof project.footprints === "object") putFiles(M.FS, "/jx-fp", project.footprints);
  const run = (j: string): string => { const req = JSON.parse(j); req.input = "/work/" + project.root; return M.ccall("jx_job", "string", ["string"], [JSON.stringify(req)]); };
  const r = runJob(M.FS, run, { job, settings, output, vars });
  return { answer: r.answer, files: r.files, version: M.jxVersion };
}
/** The Symbol and Footprint from Datasheet wizard (bridge.ts engineDatasheet) on the schematic engine here.  Null without one. */
export async function nodeEngineDatasheet(request: Record<string, unknown>, pdf?: Uint8Array): Promise<Record<string, unknown> | null> {
  if (!nodeSchEngineAvailable()) return null;
  const M = await schOpen();
  const req = { ...request } as Record<string, unknown>;
  if (pdf) { M.FS.mkdirTree("/work"); M.FS.writeFile("/work/datasheet.pdf", pdf); req.pdf = "/work/datasheet.pdf"; }
  try { return JSON.parse(M.ccall("jx_datasheet", "string", ["string"], [JSON.stringify(req)])); }
  finally { if (pdf) M.FS.unlink("/work/datasheet.pdf"); }
}
/**
 * The simulator's shared core (jx_sim: estimated models, the SPICE netlist with them, the current in a net's wires;
 * jobfs.ts SchSimRequest) on a project given as its files by path, `root` being the root sheet.  Null when there is
 * no schematic engine here; { error } when the engine refused the request or predates jx_sim.
 */
export async function nodeSchEngineSim(project: { root: string; files: Record<string, string | Uint8Array> }, request: SchSimRequest): Promise<Record<string, any> | null> {
  if (!nodeSchEngineAvailable()) return null;
  const M = await schOpen();
  if (!M.jxVersion || !M.jxVersion.sim) return { error: "this server's schematic engine predates the simulator core (jx_sim)" };
  clearDir(M.FS, "/work"); putFiles(M.FS, "/work", project.files);
  return JSON.parse(M.ccall("jx_sim", "string", ["string"], [JSON.stringify({ ...request, input: "/work/" + project.root })]));
}
/** A schematic file of another tool read by KiCad's importers ("sch_import"). */
export async function nodeSchEngineImport(name: string, data: Uint8Array | string, settings: Record<string, unknown> = {}, output = ""): Promise<NodeEngineJobResult | null> {
  if (!nodeSchEngineAvailable()) return null;
  const M = await schOpen();
  clearDir(M.FS, "/work");
  const r = runJob(M.FS, (j: string) => M.ccall("jx_job", "string", ["string"], [j]), { job: "sch_import", settings, output, input: name }, { [name]: data });
  return { answer: r.answer, files: r.files, version: M.jxVersion };
}

/**
 * Non-KiCad board and/or schematic files made into one KiCad project (`kicad-cli import`) on the two engines: the
 * project file, the board(s), the schematic and their libraries, by path in the project.  `stem` names the project.
 * Null when either engine is missing here.
 */
export async function nodeEngineImportProject(inputs: Record<string, Uint8Array | string>, stem: string): Promise<NodeEngineJobResult | null> {
  if (!nodeEngineAvailable() || !nodeSchEngineAvailable()) return null;
  const M = await open(), S = await schOpen();
  const r = await importProjectSteps(Object.keys(inputs), stem.replace(/[\/\\]/g, "_"),
    async (request, outFiles) => runJob(M.FS, (j: string) => M.ccall("jx_job", "string", ["string"], [j]), request, inputs, outFiles),
    async (request) => {
      clearDir(S.FS, "/work");
      const run = (j: string): string => { const req = JSON.parse(j); if (req.project) req.project = "/out/" + req.project; return S.ccall("jx_job", "string", ["string"], [JSON.stringify(req)]); };
      return runJob(S.FS, run, request, inputs);
    });
  return { answer: r.answer, files: r.files, version: M.jxVersion };
}
