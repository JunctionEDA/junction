// engine/sch-worker.ts — KiCad's own schematic engine (C++ compiled to wasm, eeschema/wasm_engine) in a web worker.
//
// The schematic half of worker.ts.  It holds no open document: a "job" message brings the project's files as they
// are now (every sheet, the .kicad_pro, the symbol library table and libraries the job needs) and one of KiCad's
// schematic jobs to run on them — the netlist in any of its formats, the bill of materials, a plot, ERC, an import
// from another tool — and is answered with the files the job wrote.  The job is run by EESCHEMA_JOBS_HANDLER, the
// code kicad-cli runs, so the netlist made here is the netlist the desktop makes.
//
// A "sim" message runs the simulator's shared core (jx_sim) on the project's files the same way.
//
// Messages are { id, t, ... } and every one is answered with { id, ok, ... }; they run strictly in order.
import { clearDir, putFiles, runJob, type EngineFS } from "./jobfs";
declare function importScripts(...urls: string[]): void;
interface SchEngineModule { ccall(name: string, ret: string | null, argTypes: string[], args: unknown[]): unknown; FS: EngineFS }
declare const JunctionSchEngine: (o: Record<string, unknown>) => Promise<SchEngineModule>;

/** The interface version this worker speaks (SCH_ENGINE_ABI in sch_engine_main.cpp). */
const ABI = 1;
let M: SchEngineModule | null = null;
let booting: Promise<SchEngineModule> | null = null;

function boot(base: string, v: string): Promise<SchEngineModule> {
  if (!booting) {
    booting = (async () => {
      const q = v ? "?v=" + encodeURIComponent(v) : "";
      importScripts(base + "junction-sch-engine.js" + q);
      const m = await JunctionSchEngine({ locateFile: (f: string) => base + f + q, print: () => { /* quiet */ }, printErr: (s: string) => { if (/error|assert/i.test(s)) console.warn("[sch engine]", s); } });
      m.FS.mkdirTree("/fonts"); m.FS.mkdirTree("/work");
      if (!m.ccall("jx_init", "number", ["number"], [1])) throw new Error("the schematic engine did not start");
      const ver = JSON.parse(String(m.ccall("jx_version", "string", [], []))) as { abi: number; datasheet?: boolean };
      if (ver.abi !== ABI) throw new Error(`schematic engine interface ${ver.abi}, expected ${ABI}`);
      M = m; return m;
    })();
    booting.catch(() => { booting = null; });
  }
  return booting;
}

type Msg = { id: number; t: string; base?: string; v?: string; pdf?: ArrayBuffer; project?: Record<string, string | ArrayBuffer>; fonts?: Record<string, ArrayBuffer>; request?: Record<string, unknown>; inputs?: Record<string, string | ArrayBuffer>; footprints?: Record<string, string> };

async function handle(d: Msg): Promise<Record<string, unknown>> {
  if (d.t === "boot") { await boot(d.base || "/static/pyodide/", d.v || ""); return { version: JSON.parse(String(M!.ccall("jx_version", "string", [], []))) }; }
  if (!M) throw new Error("the schematic engine is not started");
  const m = M;
  if (d.t === "job") {
    // the project as it is now, under /work (a request's "root" names the root schematic there)
    clearDir(m.FS, "/work"); putFiles(m.FS, "/work", d.project);
    for (const [n, bytes] of Object.entries(d.fonts || {})) m.FS.writeFile("/fonts/" + n.replace(/[\/\\]/g, "_"), new Uint8Array(bytes));
    if (d.fonts && Object.keys(d.fonts).length) m.ccall("jx_fonts_changed", null, [], []);
    // library footprints the host fetched for pin maps (sch_engine_main.cpp FP_HOST_DIR): kept for later jobs
    putFiles(m.FS, "/jx-fp", d.footprints);
    const request = { ...(d.request || {}) } as Record<string, unknown>;
    // "project": the project file of a project import, beside the output
    if (typeof request.project === "string" && request.project) request.project = "/out/" + request.project;
    const run = (j: string): string => {
      // "root": a file of the project; "input": a file handed in for this job alone (an import)
      const req = JSON.parse(j) as Record<string, unknown>;
      if (typeof req.root === "string" && req.root) { req.input = "/work/" + req.root; delete req.root; }
      return String(m.ccall("jx_job", "string", ["string"], [JSON.stringify(req)]));
    };
    const r = runJob(m.FS, run, request, d.inputs);
    return { answer: r.answer, files: r.files, transfer: r.files.map((f) => f.data.buffer) };
  }
  if (d.t === "sim") {
    // the simulator's shared core (jx_sim): estimated models, the SPICE netlist, the current in a net's wires
    clearDir(m.FS, "/work"); putFiles(m.FS, "/work", d.project); putFiles(m.FS, "/jx-fp", d.footprints);
    const request = { ...(d.request || {}) } as Record<string, unknown>;
    if (typeof request.root === "string" && request.root) { request.input = "/work/" + request.root; delete request.root; }
    let text: string;
    try { text = String(m.ccall("jx_sim", "string", ["string"], [JSON.stringify(request)])); }
    catch (e) { throw new Error("this schematic engine has no simulator core (jx_sim): " + String((e as Error).message || e)); }
    return { answer: JSON.parse(text) };
  }
  if (d.t === "datasheet") {
    // the Symbol and Footprint from Datasheet wizard (common/datasheet/datasheet_part.h): read a PDF, build a part
    const request = { ...(d.request || {}) } as Record<string, unknown>;
    if (d.pdf) { m.FS.mkdirTree("/work"); m.FS.writeFile("/work/datasheet.pdf", new Uint8Array(d.pdf)); request.pdf = "/work/datasheet.pdf"; }
    const answer = JSON.parse(String(m.ccall("jx_datasheet", "string", ["string"], [JSON.stringify(request)])));
    if (d.pdf) m.FS.unlink("/work/datasheet.pdf");
    return { answer };
  }
  throw new Error("unknown message " + d.t);
}

let chain: Promise<void> = Promise.resolve();
if (typeof self !== "undefined" && typeof (self as unknown as { importScripts?: unknown }).importScripts === "function") {
  self.onmessage = (ev: MessageEvent) => {
    const d = ev.data as Msg;
    chain = chain.then(async () => {
      try {
        const r = await handle(d), transfer = (r.transfer as Transferable[] | undefined) || []; delete r.transfer;
        (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage({ id: d.id, ok: true, ...r }, transfer);
      } catch (e) { (self as unknown as { postMessage(m: unknown): void }).postMessage({ id: d.id, ok: false, error: String((e as Error).message || e) }); }
    });
  };
}
