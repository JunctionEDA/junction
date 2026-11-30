// engine/node — KiCad's wasm engine inside a Node process: the MCP host and the design harness.
//
// The browser keeps one engine per open board and feeds it every edit (bridge.ts).  A tool call has no page to
// keep it in, so here the engine reads the board as it stands for the call, from its text, runs, and is let go
// after a short idle time.  The module is the same file the browser fetches (static/dist/pyodide).
/* eslint-disable @typescript-eslint/no-explicit-any */
declare const require: any; declare const __dirname: string; declare const process: any;

export interface NodeEngineInput {
  pcb: string; pro: string | null; dru: string | null;
  /** font files of the board's text: ["<face>__<b><i>.ttf", bytes] */
  fonts?: [string, ArrayBuffer | Uint8Array][];
  refill?: boolean; allTrackErrors?: boolean;
}
export interface NodeEngineResult { report: any; version: { abi: number; kicad: string }; loadMs: number; fillMs: number; drcMs: number }

const ABI = 1, IDLE_MS = 120000;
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
