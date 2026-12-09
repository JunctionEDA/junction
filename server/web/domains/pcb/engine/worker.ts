// engine/worker.ts — KiCad's own board engine (C++ compiled to wasm, pcbnew/wasm_engine) in a web worker.
//
// The worker holds one BOARD.  The page loads it once from file text ("load") and then sends every change the
// document takes ("apply": the same wire changes a collaboration op carries), so the board here follows the
// document item by item.  "fill" and "drc" run KiCad's zone filler and DRC engine on it and answer with what the
// desktop would: the zones as whole-item changes, and kicad-cli's JSON report.  "route" runs one command of the
// interactive router (pcbnew/router/pns_headless_session: KiCad's PNS router with ROUTER_TOOL's steps as calls) and
// "ratsnest" answers with the board's unrouted connections, "drag_ratsnest" with the ratsnest of items being moved;
// "route" also runs Route Selected, the length tuner and generator regeneration ({ op: "routeSelected" | "tune" |
// "regenerate" }).  "teardrops" rebuilds or removes the board's teardrops.  "job" runs one of KiCad's board jobs (the work behind
// kicad-cli's exports and imports: Gerbers, drill files, placement, IPC-2581, ODB++, GenCAD, Specctra, an import from
// another tool) and answers with the files it wrote; "netlist" is Tools > Update PCB from Schematic.
//
// Messages are { id, t, ... } and every one is answered with { id, ok, ... }; they run strictly in order.
import { putFiles, runJob, type EngineFS } from "./jobfs";
declare function importScripts(...urls: string[]): void;
interface EngineModule {
  ccall(name: string, ret: string | null, argTypes: string[], args: unknown[]): unknown;
  FS: EngineFS;
}
declare const JunctionEngine: (o: Record<string, unknown>) => Promise<EngineModule>;

/** The interface version this worker speaks (ENGINE_ABI in engine_main.cpp). */
const ABI = 5;
const BOARD = "/work/board.kicad_pcb";
let M: EngineModule | null = null;
let booting: Promise<EngineModule> | null = null;
let loaded = false;

function boot(base: string, v: string): Promise<EngineModule> {
  if (!booting) {
    booting = (async () => {
      const q = v ? "?v=" + encodeURIComponent(v) : "";   // the build's hash: the files are cached for a day under it
      importScripts(base + "junction-engine.js" + q);
      const m = await JunctionEngine({ locateFile: (f: string) => base + f + q, print: () => { /* quiet */ }, printErr: (s: string) => { if (/error|assert/i.test(s)) console.warn("[engine]", s); } });
      m.FS.mkdirTree("/fonts"); m.FS.mkdirTree("/work");
      if (!m.ccall("jx_init", "number", ["number"], [1])) throw new Error("the engine did not start");
      const ver = JSON.parse(String(m.ccall("jx_version", "string", [], []))) as { abi: number; kicad: string; analyses?: string[] };
      if (ver.abi !== ABI) throw new Error(`engine interface ${ver.abi}, expected ${ABI}`);
      M = m; return m;
    })();
    booting.catch(() => { booting = null; });
  }
  return booting;
}

const str = (name: string, types: string[] = [], args: unknown[] = []): string => String(M!.ccall(name, "string", types, args));
function writeFiles(files: Record<string, string | null> | undefined): void {
  for (const [name, text] of Object.entries(files || {})) {
    const p = "/work/" + name;
    if (text === null) { if (M!.FS.analyzePath(p).exists) M!.FS.unlink(p); } else M!.FS.writeFile(p, text);
  }
}
/** Font files into the folder the engine looks fonts up in (common/font/fontconfig.cpp), named "<face>__<b><i>.ttf". */
function writeFonts(fonts: Record<string, ArrayBuffer> | undefined): void {
  const names = Object.keys(fonts || {}); if (!names.length) return;
  for (const n of names) M!.FS.writeFile("/fonts/" + n.replace(/[\/\\]/g, "_"), new Uint8Array(fonts![n]));
  M!.ccall("jx_fonts_changed", null, [], []);
}
function load(): void {
  loaded = !!M!.ccall("jx_load", "number", ["string"], [BOARD]);
  if (!loaded) throw new Error("the engine could not read the board");
}

type Msg = { id: number; t: string; base?: string; v?: string; files?: Record<string, string | null>; fonts?: Record<string, ArrayBuffer>; changes?: unknown[]; header?: Record<string, string>; allTrackErrors?: boolean; units?: string; ids?: string[]; cmd?: Record<string, unknown>;
  request?: Record<string, unknown>; inputs?: Record<string, string | ArrayBuffer>; outFiles?: Record<string, string | ArrayBuffer | Uint8Array>; netlist?: string; libs?: Record<string, string>; local?: boolean; teardrops?: boolean };

async function handle(d: Msg): Promise<Record<string, unknown>> {
  if (d.t === "boot") { await boot(d.base || "/static/pyodide/", d.v || ""); return { version: JSON.parse(str("jx_version")) }; }
  if (!M) throw new Error("the engine is not started");
  switch (d.t) {
    case "load": {   // files: board.kicad_pcb, board.kicad_pro, board.kicad_dru (null removes one)
      writeFonts(d.fonts);
      const t0 = performance.now(); writeFiles(d.files); load();
      return { ms: performance.now() - t0, counts: JSON.parse(str("jx_counts")) };
    }
    case "reload": {   // the board as the engine holds it, read again with new project files beside it
      if (!loaded) throw new Error("no board is loaded");
      const t0 = performance.now();
      if (!M.ccall("jx_save", "number", ["string"], [BOARD])) throw new Error("the engine could not write the board");
      writeFiles(d.files);
      if (d.header) { M.FS.writeFile(BOARD, withSections(M.FS.readFile(BOARD, { encoding: "utf8" }), d.header)); }
      load();
      return { ms: performance.now() - t0, counts: JSON.parse(str("jx_counts")) };
    }
    case "fonts": {   // font files that arrived after the board: its texts are read again in them
      if (!loaded) throw new Error("no board is loaded");
      const t0 = performance.now();
      if (!M.ccall("jx_save", "number", ["string"], [BOARD])) throw new Error("the engine could not write the board");
      writeFonts(d.fonts); load();
      return { ms: performance.now() - t0 };
    }
    case "apply": {
      if (!loaded) throw new Error("no board is loaded");
      // a local edit (the person's own) rebuilds the teardrops of the copper it touches and answers with them
      const arg = d.local ? { changes: d.changes || [], local: true } : d.changes || [];
      return JSON.parse(str("jx_apply", ["string"], [JSON.stringify(arg)])) as Record<string, unknown>;
    }
    case "route": {   // one router command: start / move / fix / via / layer / drag / … (see pns_headless_session.cpp)
      if (!loaded) throw new Error("no board is loaded");
      return { answer: JSON.parse(str("jx_route", ["string"], [JSON.stringify(d.cmd || {})])) };
    }
    case "ratsnest": {
      if (!loaded) throw new Error("no board is loaded");
      return { ratsnest: JSON.parse(str("jx_ratsnest")) };
    }
    case "drag_ratsnest": {   // { ids, dx, dy } or { end: true }
      if (!loaded) throw new Error("no board is loaded");
      return { ratsnest: JSON.parse(str("jx_drag_ratsnest", ["string"], [JSON.stringify(d.request || {})])) };
    }
    case "teardrops": {   // { op: "rebuild" | "remove" }
      if (!loaded) throw new Error("no board is loaded");
      return { answer: JSON.parse(str("jx_teardrops", ["string"], [JSON.stringify(d.request || {})])) };
    }
    case "analysis": {   // a board analysis in pcbnew/analysis (analysis_json.h): the C++ the desktop runs, same request and answer as the TS engines
      if (!loaded) throw new Error("no board is loaded");
      const job = (d as unknown as { job?: { stop?: string; cancel?: string } }).job;
      if (!job) return { answer: JSON.parse(str("jx_analysis", ["string"], [JSON.stringify(d.request || {})])) };
      // The analysis as a job (pcbnew/analysis/analysis_job.h): what it tells is posted to the page as { id, event }
      // while it computes, and the page's Stop and Cancel reach it although this thread is busy: the page holds two
      // object URLs and revokes one, which a synchronous read here sees at once (no shared memory, so no special
      // page headers).  Where the URLs cannot be read from a worker, the page is told (ready.control false) and
      // gives up waiting instead.
      const post = (event: unknown) => (self as unknown as { postMessage(m: unknown): void }).postMessage({ id: d.id, event });
      const gone = (url: string): boolean => { try { const x = new XMLHttpRequest(); x.open("GET", url, false); x.send(); return !(x.status === 200 || (x.status === 0 && !!x.responseText)); } catch (e) { return true; } };
      const can = !!job.stop && !!job.cancel && !gone(job.stop) && !gone(job.cancel);
      const control = (): number => !can ? 0 : gone(job.cancel!) ? 2 : gone(job.stop!) ? 1 : 0;
      const mod = M as unknown as { jxJobEvent?: (json: string) => number; jxJobControl?: () => number };
      post({ type: "ready", control: can });
      mod.jxJobEvent = (json: string) => { try { post(JSON.parse(json)); } catch (e) { /* a bad event is skipped */ } return control(); };
      mod.jxJobControl = control;
      try { return { answer: JSON.parse(str("jx_analysis", ["string"], [JSON.stringify(d.request || {})])) }; }
      finally { delete mod.jxJobEvent; delete mod.jxJobControl; }
    }
    case "counts": return { counts: JSON.parse(str("jx_counts")) };
    case "item": return { sexpr: str("jx_item", ["string"], [d.ids && d.ids[0] || ""]) };
    case "fill": {
      if (!loaded) throw new Error("no board is loaded");
      // teardrops: rebuild them first, as Fill All Zones does on the desktop (they come back with the zones)
      const summary = JSON.parse(str("jx_fill", ["number"], [d.teardrops ? 1 : 0])) as Record<string, unknown>;
      return { summary, changes: JSON.parse(str("jx_zone_changes")) };
    }
    case "drc": {
      if (!loaded) throw new Error("no board is loaded");
      const u = d.units === "in" ? 1 : d.units === "mil" ? 2 : 0;
      const summary = JSON.parse(str("jx_drc", ["string", "number", "number"], ["/work/drc.json", d.allTrackErrors ? 1 : 0, u])) as Record<string, unknown>;
      return { summary, report: JSON.parse(M.FS.readFile("/work/drc.json", { encoding: "utf8" })) };
    }
    case "job": {   // one board job on the board as it is now (or on the input file the request names)
      const r = runJob(M.FS, (j) => str("jx_job", ["string"], [j]), d.request || {}, d.inputs, d.outFiles);
      if (loaded && r.answer.reloaded === false) { loaded = false; throw new Error("the engine could not read its board back after the job"); }
      return { answer: r.answer, files: r.files, transfer: r.files.map((f) => f.data.buffer) };
    }
    case "netlist": {   // Update PCB from Schematic: the netlist text, the footprint libraries it needs, the options
      if (!loaded) throw new Error("no board is loaded");
      M.FS.writeFile("/work/update.net", d.netlist || "");
      if (d.libs && Object.keys(d.libs).length) {
        // new library files: the project's footprint library table is read with the board, so the board is read again
        if (!M.ccall("jx_save", "number", ["string"], [BOARD])) throw new Error("the engine could not write the board");
        // the table is only read for a board that has a project file, so a board without one gets an empty one
        if (!M.FS.analyzePath("/work/board.kicad_pro").exists) M.FS.writeFile("/work/board.kicad_pro", "{}");
        putFiles(M.FS, "/work", d.libs); load();
      }
      return { answer: JSON.parse(str("jx_netlist", ["string"], [JSON.stringify({ ...(d.request || {}), netlist: "/work/update.net" })])) };
    }
    case "save": {
      if (!M.ccall("jx_save", "number", ["string"], ["/work/out.kicad_pcb"])) throw new Error("the engine could not write the board");
      return { text: M.FS.readFile("/work/out.kicad_pcb", { encoding: "utf8" }) };
    }
  }
  throw new Error("unknown message " + d.t);
}

/** `text` with its top-level sections named in `sections` ("setup", "layers", "general") replaced by the given text. */
export function withSections(text: string, sections: Record<string, string>): string {
  let out = text;
  for (const [name, body] of Object.entries(sections)) {
    const span = topLevelSection(out, name);
    if (span) out = out.slice(0, span[0]) + body + out.slice(span[1]);
  }
  return out;
}
/** The [start, end) of the top-level `(name …)` list of a board file, or null. */
export function topLevelSection(text: string, name: string): [number, number] | null {
  let depth = 0, inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inStr) { if (c === 92) i++; else if (c === 34) inStr = false; continue; }
    if (c === 34) { inStr = true; continue; }
    if (c === 40) {
      depth++;
      if (depth === 2 && text.startsWith(name, i + 1) && /[\s)]/.test(text[i + 1 + name.length] || "")) {
        let d = 0, s = false;
        for (let j = i; j < text.length; j++) {
          const k = text.charCodeAt(j);
          if (s) { if (k === 92) j++; else if (k === 34) s = false; continue; }
          if (k === 34) s = true; else if (k === 40) d++; else if (k === 41 && --d === 0) return [i, j + 1];
        }
        return null;
      }
    } else if (c === 41) depth--;
  }
  return null;
}

let chain: Promise<void> = Promise.resolve();
if (typeof self !== "undefined" && typeof (self as unknown as { importScripts?: unknown }).importScripts === "function") {
  self.onmessage = (ev: MessageEvent) => {
    const d = ev.data as Msg;
    chain = chain.then(async () => {
      try {
        const r = await handle(d), transfer = (r.transfer as Transferable[] | undefined) || []; delete r.transfer;
        (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage({ id: d.id, ok: true, ...r }, transfer);
      }
      catch (e) { (self as unknown as { postMessage(m: unknown): void }).postMessage({ id: d.id, ok: false, error: String((e as Error).message || e) }); }
    });
  };
}
