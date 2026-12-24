// harness/cli — the design engine for KiCad files on disk, driven by the Python harness.
//
// `node static/dist/harness-engine.js` reads one JSON object per line on stdin and answers each on
// stdout.  It is the same code the web editor, the assistant and the MCP endpoint run (parsing,
// pins and nets, ERC and DRC, placement, the autorouter), working on a project folder instead of an
// online project, so a script behaves the same against a local file and a live document.
//
//   { id, op: "open", name, files: [absolute paths], libs?: [dirs], server?, token? }
//   { id, op: "call", tool, args }       the tools of workspace.ts
//   { id, op: "save" }                   write the changed files back
//
// KiCad's libraries are looked for in the project folder (Name.kicad_sym, Name.pretty), then in
// the given library folders and a KiCad installation on this computer, then on a KiCad
// Collaborative server when one is given, and last on gitlab.com/kicad/libraries (kept in a cache
// folder).  Nothing here talks to a model.

/* eslint-disable @typescript-eslint/no-explicit-any */
import "../mcp/env";
import "../canvas/index";
import "../canvas/newstroke-ext";   // the whole Newstroke table (a browser page fetches the rest as static/dist/newstroke-ext.js)
import "../../../../static/sch-tools.js";
import "../../../../static/pcb-tools.js";
import "../router/index";
import "../fab/index";
import { Workspace, ToolError, type Fetched } from "./workspace";

declare const process: any;
declare const __dirname: string;
declare function require(name: string): any;
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), cp = require("node:child_process");
const W = globalThis as any;
const K = (): any => W.KiCadCanvas;

interface Opened { ws: Workspace; root: string; libs: string[]; server: string; token: string }
let cur: Opened | null = null;

const SYM_ENV = ["KICAD_SYMBOL_DIR", "KICAD10_SYMBOL_DIR", "KICAD9_SYMBOL_DIR", "KICAD8_SYMBOL_DIR"], FP_ENV = ["KICAD_FOOTPRINT_DIR", "KICAD10_FOOTPRINT_DIR", "KICAD9_FOOTPRINT_DIR", "KICAD8_FOOTPRINT_DIR"];
const INSTALLS = ["/Applications/KiCad/KiCad.app/Contents/SharedSupport", "/usr/share/kicad", "/usr/local/share/kicad", "C:/Program Files/KiCad/10.0/share/kicad", "C:/Program Files/KiCad/9.0/share/kicad"];
function libDirs(kind: string): string[] {
  const out: string[] = []; if (cur) { out.push(cur.root); out.push(...cur.libs); }
  for (const e of kind === "symbol" ? SYM_ENV : FP_ENV) if (process.env[e]) out.push(process.env[e]);
  for (const d of INSTALLS) out.push(path.join(d, kind === "symbol" ? "symbols" : "footprints"));
  return out.filter((d, i) => out.indexOf(d) === i && fs.existsSync(d));
}
const cacheDir = () => { const d = process.env.KC_HARNESS_CACHE || path.join(os.homedir(), ".cache", "kicad-harness"); fs.mkdirSync(d, { recursive: true }); return d; };
const enc = (s: string) => encodeURIComponent(s);
const ok = (o: unknown): Fetched => ({ ok: true, status: 200, body: JSON.stringify(o) });
const miss = (message: string, status = 404): Fetched => ({ ok: false, status, body: JSON.stringify({ message }) });

/** GET through curl, so that the machine's proxy settings apply (Node's own fetch ignores them). */
function curl(url: string, headers: string[] = [], body?: string): Promise<{ status: number; body: string }> {
  const args = ["-sS", "-L", "-m", "60", "-w", "\n%{http_code}"]; for (const h of headers) args.push("-H", h);
  if (body !== undefined) args.push("-H", "content-type: application/json", "--data-binary", "@-");
  args.push(url);
  return new Promise((done) => {
    const p = cp.execFile("curl", args, { maxBuffer: 64 << 20 }, (err: any, out: string) => {
      if (err) return done({ status: 502, body: "" });
      const cut = out.lastIndexOf("\n"); done({ status: +out.slice(cut + 1) || 502, body: out.slice(0, cut) });
    });
    if (body !== undefined) { p.stdin.write(body); p.stdin.end(); }
  });
}

/** One symbol of a single-file library, as a library holding only it. */
function symbolFromFile(file: string, name: string): string | null {
  const k = K(); let root: any; try { root = k.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
  const node = root && k.kids(root, "symbol").find((s: any) => k.str(s[1]) === name);
  return node ? k.serialize(["kicad_symbol_lib", ["version", 20241209], ["generator", "kicad_harness"], node]) : null;
}
function localItem(kind: string, lib: string, name: string): string | null {
  for (const d of libDirs(kind)) {
    if (kind === "symbol") {
      const dir = path.join(d, lib + ".kicad_symdir", name + ".kicad_sym"); if (fs.existsSync(dir)) return fs.readFileSync(dir, "utf8");
      const file = path.join(d, lib + ".kicad_sym"); if (fs.existsSync(file) && fs.statSync(file).isFile()) { const s = symbolFromFile(file, name); if (s) return s; }
    } else { const f = path.join(d, lib + ".pretty", name + ".kicad_mod"); if (fs.existsSync(f)) return fs.readFileSync(f, "utf8"); }
  }
  return null;
}
function localList(kind: string, lib?: string): string[] | null {
  const out = new Set<string>(); let any = false;
  for (const d of libDirs(kind)) {
    let names: string[]; try { names = fs.readdirSync(d); } catch { continue; }
    if (!lib) { for (const n of names) { const m = kind === "symbol" ? /^(.*)\.kicad_sym(dir)?$/.exec(n) : /^(.*)\.pretty$/.exec(n); if (m) { out.add(m[1]); any = true; } } continue; }
    if (kind === "symbol") {
      const dir = path.join(d, lib + ".kicad_symdir"), file = path.join(d, lib + ".kicad_sym");
      if (fs.existsSync(dir)) { any = true; for (const n of fs.readdirSync(dir)) if (n.endsWith(".kicad_sym")) out.add(n.slice(0, -10)); }
      else if (fs.existsSync(file)) { any = true; const re = /^\s*\(symbol\s+"((?:[^"\\]|\\.)*)"/gm; const text = fs.readFileSync(file, "utf8"); let m; while ((m = re.exec(text))) if (!/_\d+_\d+$/.test(m[1])) out.add(m[1]); }
    } else { const dir = path.join(d, lib + ".pretty"); if (fs.existsSync(dir)) { any = true; for (const n of fs.readdirSync(dir)) if (n.endsWith(".kicad_mod")) out.add(n.slice(0, -10)); } }
  }
  return any ? Array.from(out).sort() : null;
}

/** The models of one of KiCad's 3D libraries: a KiCad installation's folder, else the library's repository (kept for later runs). */
async function modelList(lib: string): Promise<string[] | null> {
  const strip = (n: string) => n.replace(/\.(step|stp|wrl)$/i, "");
  const dirs = [process.env.KICAD10_3DMODEL_DIR, process.env.KICAD9_3DMODEL_DIR, process.env.KICAD8_3DMODEL_DIR, ...INSTALLS.map((d) => path.join(d, "3dmodels"))].filter((d): d is string => !!d);
  for (const d of dirs) { const dir = path.join(d, lib + ".3dshapes"); if (fs.existsSync(dir)) return Array.from(new Set<string>((fs.readdirSync(dir) as string[]).filter((n) => /\.(step|stp|wrl)$/i.test(n)).map(strip))).sort(); }
  const file = path.join(cacheDir(), "kicad-packages3D", lib + ".list.json");
  if (fs.existsSync(file)) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* read it again */ } }
  if (process.env.KC_HARNESS_OFFLINE === "1" || !/^[A-Za-z0-9_.+-]+$/.test(lib)) return null;
  const base = (process.env.KICAD_LIBS_URL || "https://gitlab.com").replace(/\/$/, ""); const names: string[] = [];
  for (let page = 1; page <= 30; page++) {
    const r = await curl(`${base}/api/v4/projects/kicad%2Flibraries%2Fkicad-packages3D/repository/tree?path=${enc(lib + ".3dshapes")}&ref=${enc(process.env.KICAD_LIBS_REF || "master")}&per_page=100&page=${page}`);
    if (r.status === 404) break; if (r.status !== 200) return null;
    let rows: any; try { rows = JSON.parse(r.body); } catch { return null; }
    if (!Array.isArray(rows) || !rows.length) break;
    for (const e of rows) if (e && typeof e.name === "string" && /\.(step|stp)$/i.test(e.name)) names.push(strip(e.name));
    if (rows.length < 100) break;
  }
  names.sort(); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(names));
  return names;
}

/** The closest model to `name` among one library's `items`: its base package, the plainest variant of it, or a part of the same family. */
function closestModel(name: string, items: string[]): [string, string] | null {
  const toks = (n: string) => n.toLowerCase().split("_").filter(Boolean); const want = toks(name); if (!want.length) return null;
  const telling = (t: string[]) => t.length >= 2 || /\d/.test(t[0]);
  let base: [number, string] | null = null, variant: [number, string] | null = null, similar: [number, number, string] | null = null;
  for (const n of items) {
    const have = toks(n); if (!have.length) continue;
    if (n.toLowerCase() === name.toLowerCase()) return [n, "same"];
    let common = 0; while (common < want.length && common < have.length && want[common] === have[common]) common++;
    if (common === have.length && have.length < want.length && telling(have)) { if (!base || have.length > base[0]) base = [have.length, n]; }
    else if (common === want.length && have.length > want.length && telling(want)) { if (!variant || have.length < variant[0]) variant = [have.length, n]; }
    else if (common >= 3 && common * 2 >= want.length) { const gap = Math.abs(have.length - want.length); if (!similar || common > similar[0] || (common === similar[0] && gap < similar[1])) similar = [common, gap, n]; }
  }
  return base ? [base[1], "base"] : variant ? [variant[1], "variant"] : similar ? [similar[2], "similar"] : null;
}

async function gitlab(kind: string, lib: string, name: string): Promise<string | null> {
  const repo = kind === "symbol" ? "kicad-symbols" : "kicad-footprints";
  const rel = kind === "symbol" ? `${lib}.kicad_symdir/${name}.kicad_sym` : `${lib}.pretty/${name}.kicad_mod`;
  const file = path.join(cacheDir(), repo, rel);
  if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
  if (process.env.KC_HARNESS_OFFLINE === "1") return null;
  const base = (process.env.KICAD_LIBS_URL || "https://gitlab.com").replace(/\/$/, "");
  const r = await curl(`${base}/kicad/libraries/${repo}/-/raw/${enc(process.env.KICAD_LIBS_REF || "master")}/${rel.split("/").map(enc).join("/")}`);
  if (r.status !== 200 || !/^\s*\((kicad_symbol_lib|footprint|module)/.test(r.body)) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, r.body);
  return r.body;
}

async function server(url: string, init?: { method?: string; body?: string }): Promise<Fetched | null> {
  if (!cur || !cur.server) return null;
  const r = await curl(cur.server.replace(/\/$/, "") + url, cur.token ? [`authorization: Bearer ${cur.token}`] : [], init && init.method === "POST" ? init.body || "{}" : undefined);
  return { ok: r.status >= 200 && r.status < 300, status: r.status, body: r.body || "{}" };
}

// ---------------------------------------------------------------- openEMS on this computer
// The same routes the server answers (src/em_sim.rs), run here: the runner (server/em/junction_em.py, or KC_EM_RUNNER)
// with KC_EM_PYTHON (default /opt/openEMS/venv/bin/python when it exists, else python3).
interface LocalEm { state: string; phase: string; progress: number; log: string[]; result?: unknown; error?: string; mesh?: unknown; endDb: number; peak: boolean; child?: any; started: number; ended?: number }
const ems = new Map<string, LocalEm>();
const emPython = () => process.env.KC_EM_PYTHON || (fs.existsSync("/opt/openEMS/venv/bin/python") ? "/opt/openEMS/venv/bin/python" : "python3");
const emRunner = () => process.env.KC_EM_RUNNER || [path.join(__dirname, "..", "..", "em", "junction_em.py"), path.join(__dirname, "..", "em", "junction_em.py")].find((p: string) => fs.existsSync(p)) || "";
let emProbe: boolean | null = null;
function emLocal(u: URL, method: string, body?: string): Fetched | null {
  if (u.pathname === "/api/em" && method === "GET") {
    if (emProbe === null) { try { cp.execFileSync(emPython(), ["-c", "import openEMS, CSXCAD"], { stdio: "ignore", timeout: 20000 }); emProbe = !!emRunner(); } catch { emProbe = false; } }
    return ok({ available: emProbe });
  }
  const start = /^\/api\/docs\/[^/]+\/em$/.exec(u.pathname);
  if (start && method === "POST") {
    let model: any; try { model = JSON.parse(body || "{}").model; } catch { return miss("bad model", 400); }
    const job = `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "junction-em-")); fs.writeFileSync(path.join(dir, "model.json"), JSON.stringify(model));
    const j: LocalEm = { state: "running", phase: "starting", progress: 0, log: [], endDb: model.quality === "draft" ? 30 : model.quality === "fine" ? 50 : 40, peak: false, started: Date.now() };
    const child = cp.spawn(emPython(), ["-I", emRunner(), path.join(dir, "model.json"), path.join(dir, "sim")], { cwd: dir, env: Object.assign({}, process.env, { PYTHONUNBUFFERED: "1", MPLBACKEND: "Agg" }), stdio: ["ignore", "pipe", "pipe"] });
    j.child = child;
    const line = (l: string) => {
      const t = l.trim(); if (!t) return; if (j.log.length > 40) j.log.shift(); j.log.push(t.slice(0, 300));
      const m = /^JEM (\w+) ?(.*)$/.exec(t);
      if (m) { if (m[1] === "phase") { j.phase = m[2]; j.progress = Math.max(j.progress, ({ model: 0.02, solve: 0.08, ports: 0.92, farfield: 0.95 } as any)[m[2]] || 0); } else if (m[1] === "mesh") { try { j.mesh = JSON.parse(m[2]); } catch { /* */ } } else if (m[1] === "error") { try { j.error = JSON.parse(m[2]); } catch { j.error = m[2]; } } return; }
      const e = /Timestep:.*\(\s*-?\s*([\d.]+)dB\)/.exec(t); if (e) { const db = +e[1]; if (db > 0.5) j.peak = true; if (j.peak) j.progress = Math.max(j.progress, 0.08 + 0.84 * Math.min(1, db / j.endDb)); }
    };
    for (const s of [child.stdout, child.stderr]) require("node:readline").createInterface({ input: s, crlfDelay: Infinity }).on("line", line);
    child.on("close", (code: number) => {
      j.ended = Date.now(); if (j.state === "cancelled") return;
      const res = path.join(dir, "sim", "result.json");
      if (code === 0 && fs.existsSync(res)) { j.state = "done"; j.progress = 1; j.phase = "done"; try { j.result = JSON.parse(fs.readFileSync(res, "utf8")); } catch { j.state = "failed"; j.error = "the result could not be read"; } }
      else { j.state = "failed"; j.error = j.error || j.log[j.log.length - 1] || `openEMS stopped (${code})`; }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* left for the system to clean */ }
    });
    ems.set(job, j);
    return ok({ job, queued: 0 });
  }
  const one = /^\/api\/em\/([^/]+)$/.exec(u.pathname);
  if (one) {
    const j = ems.get(one[1]); if (!j) return miss("no such simulation");
    if (method === "DELETE") { if (j.state === "running") { j.state = "cancelled"; try { j.child.kill("SIGKILL"); } catch { /* gone */ } } return ok({ job: one[1], stopping: true }); }
    return ok({ job: one[1], state: j.state, phase: j.phase, progress: j.progress, mesh: j.mesh, log: j.log.slice(-8), result: j.result, error: j.error, ran_s: Math.round(((j.ended || Date.now()) - j.started) / 1000) });
  }
  return null;
}

async function backend(url: string, init?: { method?: string; body?: string }): Promise<Fetched> {
  const u = new URL(url, "http://local"); const q = u.searchParams;
  if (/^\/api\/(em\b|docs\/[^/]+\/em$)/.test(u.pathname) && !(cur && cur.server && process.env.KC_EM_REMOTE === "1")) { const r = emLocal(u, (init && init.method) || "GET", init && init.body); if (r) return r; }
  if (u.pathname === "/api/kicad-lib/item") {
    const kind = q.get("kind") || "symbol", lib = q.get("lib") || "", name = q.get("name") || "";
    const here = localItem(kind, lib, name); if (here) return ok({ kind, library: lib, name, id: `${lib}:${name}`, sexpr: here });
    const s = await server(url); if (s && s.ok) return s;
    const g = await gitlab(kind, lib, name); if (g) return ok({ kind, library: lib, name, id: `${lib}:${name}`, sexpr: g });
    return miss(`${kind} ${lib}:${name} was not found in the project folder, a KiCad installation or KiCad's libraries.`);
  }
  if (u.pathname === "/api/kicad-lib/list") {
    const kind = q.get("kind") || "symbol", lib = q.get("lib") || undefined;
    if (kind === "model") { const items = lib ? await modelList(lib) : null; return items ? ok({ kind, library: lib, items }) : miss("KiCad's 3D model library could not be listed from here."); }
    const here = localList(kind, lib); if (here) return ok(lib ? { kind, library: lib, items: here } : { kind, libraries: here });
    const s = await server(url); if (s) return s;
    return miss("Listing KiCad's libraries needs a KiCad installation on this computer (set KICAD_SYMBOL_DIR and KICAD_FOOTPRINT_DIR) or a server.");
  }
  if (u.pathname === "/api/kicad-lib/model-match") {
    // the server knows every library; without one, the wanted model's own library is searched (kicadlib.rs pick_replacement)
    const lib = q.get("lib") || "", name = q.get("name") || "";
    const s = await server(url); if (s && (s.ok || s.status === 404)) return s;
    const items = await modelList(lib); if (!items) return miss(`3D model ${lib}/${name}: KiCad's 3D model library could not be listed from here.`, 502);
    if (items.includes(name)) return ok({ library: lib, name, match: "exact" });
    const hit = closestModel(name, items); return hit ? ok({ library: lib, name: hit[0], match: hit[1] }) : miss(`3D model ${lib}/${name}: not found.`);
  }
  if (u.pathname === "/api/kicad-lib/search") {
    const kind = q.get("kind") || "symbol"; const ws = (q.get("q") || "").toLowerCase().split(/\s+/).filter(Boolean);
    const libs = localList(kind);
    if (libs) { const items: string[] = []; for (const l of libs) for (const n of localList(kind, l) || []) { const id = `${l}:${n}`; if (ws.every((w) => id.toLowerCase().includes(w))) items.push(id); }
      return ok({ kind, items: items.slice(0, 60), total: items.length }); }
    const s = await server(url); if (s) return s;
    return miss("Searching KiCad's libraries needs a KiCad installation on this computer or a server.");
  }
  const s = await server(url, init); if (s) return s;
  return miss(u.pathname.startsWith("/api/ai/datasheet") ? "Reading a datasheet by address needs a server; give the harness the PDF file instead." : "This needs a Junction server (pass server= and token=).", 502);
}

async function handle(req: any): Promise<unknown> {
  if (req.op === "open") {
    const files: string[] = req.files || []; if (!files.length) throw new ToolError("No files to open.");
    const root = path.dirname(files[0]);
    cur = { ws: null as any, root, libs: req.libs || [], server: req.server || "", token: req.token || "" };
    cur.ws = new Workspace(req.name || path.basename(files[0]).replace(/\.kicad_\w+$/, ""), files.map((f) => ({ path: (() => { const r = path.relative(root, f).split(path.sep).join("/"); return !r || r.startsWith("..") ? path.basename(f) : r; })(), text: fs.readFileSync(f, "utf8") })), backend);
    return cur.ws.call("documents", {});
  }
  if (!cur) throw new ToolError("No project is open.");
  if (req.op === "call") return cur.ws.call(req.tool, req.args);
  if (req.op === "save") { const out = cur.ws.files(); for (const f of out) { fs.mkdirSync(path.dirname(path.join(cur.root, f.path)), { recursive: true }); fs.writeFileSync(path.join(cur.root, f.path), f.text); } return { written: out.map((f) => f.path) }; }
  throw new ToolError(`Unknown op ${req.op}.`);
}

let queue: Promise<void> = Promise.resolve();
const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  if (!line.trim()) return;
  let req: any; try { req = JSON.parse(line); } catch { return; }
  queue = queue.then(() => handle(req)).then((result) => { process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n"); },
    (e) => { if (!(e instanceof ToolError)) console.error("harness engine:", e); process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) }) + "\n"); });
});
rl.on("close", () => process.exit(0));
process.stdout.write(JSON.stringify({ ready: true }) + "\n");
