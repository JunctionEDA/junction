// mcp/model-boxes.ts — how much room the parts' 3D models take up, for their heights in the exchange with mechanical CAD
// (tools/pcb-tools/mcad-heights.ts), in the headless host.
//
// Each model file is read by the 3D view's own OpenCascade build with the 3D view's settings, so the host and the page
// (ai/model-boxes.ts) give the same height, but in a worker thread: a big connector takes a second or two.  Only the box
// is kept, by the file's content, in this process and in the server's temporary folder, so that a file is read once and
// not once for every person and every call.
//
// Only a model of the part's own package counts (mcad-heights.ts samePackage).  Where KiCad's library has none, the
// server answers with another make's or with one it draws from the footprint: good enough to look at, not to build an
// enclosure round.
import { boxOfPoints, oddTurn, realHeights, samePackage, upOf, type ModelBox } from "../tools/pcb-tools/mcad-heights";
import { vendorPlaced, type ModelRef } from "../viewer3d/models";

declare const require: any;
declare const process: any;

/** The board's part heights from their 3D models, by footprint id; after `limitMs` the ones that are known by then (the
 *  rest are read on, for the next time).  Never fails: a part whose model cannot be had is not in the map. */
export async function boardHeights(doc: any, limitMs = 10000): Promise<Map<string, number>> {
  try { return await realHeights(doc, boxOf, { limitMs }); } catch { return new Map(); } finally { late = busy; }
}
let busy = 0, late = 0;
/** How many models were still being fetched or read when boardHeights answered last (they are read on, for the next time). */
export const modelsLate = (): number => late;

/** What is known of a model file: its content, and how the server says to place it (viewer3d/models.ts vendorPlaced). */
interface Known { hash: string; placed: Record<string, string> | null }
const files = new Map<string, Known | null>();                      // by address; null: there is no such model
const loading = new Map<string, Promise<{ known: Known; bytes: Uint8Array } | null>>();
const boxes = new Map<string, Promise<ModelBox | null>>();          // by content, placement and odd turn

async function boxOf(ref: ModelRef): Promise<ModelBox | null> { busy++; try { return await findBox(ref); } finally { busy--; } }
async function findBox(ref: ModelRef): Promise<ModelBox | null> {
  // a drawn model is not wanted here, so the server need not draw one
  const url = ref.source === "kicad" ? ref.url + "&generate=0" : ref.url;
  const have = files.get(url); if (have === null) return null;
  if (have) { const b = boxes.get(boxKey(have, ref)); if (b) return b; }
  let wait = loading.get(url);
  if (!wait) { wait = download(url, ref.name).finally(() => loading.delete(url)); loading.set(url, wait); }
  const file = await wait; if (!file) return null;
  const key = boxKey(file.known, ref); let b = boxes.get(key);
  if (!b) boxes.set(key, b = readBox(key, file.known, file.bytes, ref));
  return b;
}
const boxKey = (f: Known, ref: ModelRef): string => { const up = upOf(ref); return [f.hash, f.placed ? JSON.stringify(f.placed) : "", oddTurn(up) || f.placed ? up.map((v) => v.toFixed(6)).join() : ""].join("|"); };

async function download(url: string, name: string): Promise<{ known: Known; bytes: Uint8Array } | null> {
  const r = await fetch(url), gone = !r.ok || !samePackage(r.headers.get("x-model-match") || "", name, r.headers.get("x-model-replacement") || "");
  // a model kept in the project can be replaced or added at any time: its address says nothing about what is in it
  const fixed = !url.startsWith("/api/docs/");
  if (gone) { if (fixed && (r.ok || r.status === 404)) files.set(url, null); return null; }
  const bytes = new Uint8Array(await r.arrayBuffer());
  const placed = /[?&]placed=1(?:&|$)/.test(url) ? Object.fromEntries(["x-model-offset", "x-model-rotate"].map((k) => [k, r.headers.get(k) || ""])) : null;
  const known = { hash: require("node:crypto").createHash("sha256").update(bytes).digest("hex") as string, placed };
  if (fixed) files.set(url, known); return { known, bytes };
}

/** The box kept for this content, else the one OpenCascade reads from it (kept for the next time). */
async function readBox(key: string, f: Known, bytes: Uint8Array, ref: ModelRef): Promise<ModelBox | null> {
  const fs = require("node:fs/promises"), path = require("node:path"), dir = path.join(require("node:os").tmpdir(), "junction-model-boxes");
  const at = path.join(dir, require("node:crypto").createHash("sha256").update(key).digest("hex").slice(0, 40) + ".json");
  try { const b = JSON.parse(await fs.readFile(at, "utf8")); if ([...b.min, ...b.max, b.top].every((v) => typeof v === "number" && isFinite(v)) && b.min.length === 3 && b.max.length === 3) return own(b, ref, f); } catch { /* not read yet */ }
  const pos = await readPoints(bytes); if (!pos) return null;
  const none = new Float32Array(0), mesh = f.placed ? vendorPlaced({ pos, nrm: none, col: none, idx: new Uint32Array(0) }, { get: (k) => f.placed![k] || null }) : null;
  const box = boxOfPoints(mesh ? mesh.pos : pos, upOf(ref)); if (!box) return null;
  try { await fs.mkdir(dir, { recursive: true, mode: 0o700 }); const tmp = `${at}.${process.pid}`; await fs.writeFile(tmp, JSON.stringify(box)); await fs.rename(tmp, at); } catch { /* then it is read again next time */ }
  return own(box, ref, f);
}
/** The box serves every straight turn of the model; how far it reaches is only right for the turn it was measured in. */
const own = (b: ModelBox, ref: ModelRef, f: Known): ModelBox => (oddTurn(upOf(ref)) || f.placed ? b : { min: b.min, max: b.max });

// the settings are those of viewer3d/models.ts: a round part's top is a few micrometres off, in the page and here alike
const READER = `
const { parentPort, workerData } = require('node:worker_threads');
console.log = console.error = console.warn = () => {};
let ready = null;
parentPort.on('message', async (bytes) => {
  let pos = null;
  try {
    if (!ready) {
      const m = { exports: {} };
      new Function('module', 'exports', 'require', '__filename', '__dirname', workerData.js)(m, m.exports, require, '/occt-import-js.js', '/');
      ready = (typeof m.exports === 'function' ? m.exports : m.exports.default)({ wasmBinary: workerData.wasm, print() {}, printErr() {} });
    }
    const r = (await ready).ReadStepFile(bytes, { linearUnit: 'millimeter', linearDeflectionType: 'absolute_value', linearDeflection: 0.02, angularDeflection: 0.5 });
    if (r && r.success && r.meshes.length) {
      const parts = r.meshes.map((m) => m.attributes.position.array); let at = 0;
      pos = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
      for (const p of parts) { pos.set(p, at); at += p.length; }
    }
  } catch (e) { ready = null; }
  parentPort.postMessage(pos, pos ? [pos.buffer] : []);
});
`;
const queue: { bytes: Uint8Array; done(pos: Float32Array | null): void }[] = [];
let readers = 0, runtime: Promise<{ js: string; wasm: Uint8Array }> | null = null;

/** The points of a STEP file's solids (mm), or null when it cannot be read.  Small files first: at the time limit most parts are then known. */
function readPoints(bytes: Uint8Array): Promise<Float32Array | null> {
  return new Promise((done) => { queue.push({ bytes, done }); queue.sort((a, b) => a.bytes.length - b.bytes.length); start(); });
}
function start(): void {
  const os = require("node:os"), free = typeof process.availableMemory === "function" ? process.availableMemory() : os.freemem();
  // OpenCascade takes up to half a gigabyte for a big connector: a second one only where there is plenty of room
  if (!queue.length || readers >= (os.cpus().length >= 4 && free > 3e9 ? 2 : 1)) return;
  readers++;
  void work().then(() => true, () => false).then((ok) => { readers--; if (ok) start(); else if (!readers) for (const q of queue.splice(0)) q.done(null); });
}
/** One worker thread: it reads until nothing waits, and is then ended, which gives its memory back. */
async function work(): Promise<void> {
  const { Worker } = require("node:worker_threads"), env = await (runtime || (runtime = loadRuntime().catch((e) => { runtime = null; throw e; })));
  let w: any = null;
  try {
    for (let q = queue.shift(); q; q = queue.shift()) {
      const job = q;
      const at = w || (w = new Worker(READER, { eval: true, workerData: env, stdout: true, stderr: true }).on("error", () => {}));
      const pos = await new Promise<Float32Array | null | undefined>((ok) => {
        const end = (v: Float32Array | null | undefined): void => { clearTimeout(timer); at.off("message", end); at.off("exit", died); ok(v); }, died = (): void => end(undefined);
        const timer = setTimeout(died, 60000); at.on("message", end); at.on("exit", died); at.postMessage(job.bytes);
      });
      if (pos === undefined) { void w.terminate(); w = null; }   // stuck, or it ran out of memory: the next file gets a new one
      job.done(pos || null);
    }
  } finally { if (w) void w.terminate(); }
}
/** OpenCascade for this process: the server's runtime folder, else over the wire as in the page. */
async function loadRuntime(): Promise<{ js: string; wasm: Uint8Array }> {
  const dir = String(process.env.KC_PYODIDE_DIR || ""), fs = require("node:fs/promises"), path = require("node:path");
  try { if (dir) return { js: await fs.readFile(path.join(dir, "occt-import-js.js"), "utf8"), wasm: new Uint8Array(await fs.readFile(path.join(dir, "occt-import-js.wasm"))) }; } catch { /* asked of the server */ }
  const get = async (f: string): Promise<Response> => { const r = await fetch("/static/pyodide/" + f); if (!r.ok) throw new Error(`${f}: ${r.status}`); return r; };
  return { js: await (await get("occt-import-js.js")).text(), wasm: new Uint8Array(await (await get("occt-import-js.wasm")).arrayBuffer()) };
}
