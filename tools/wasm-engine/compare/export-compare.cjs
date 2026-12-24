// export-compare.cjs — KiCad's exporters on the wasm engines against a desktop build of the same source.
//
//   node export-compare.cjs <design-folder> <native-bin-folder> <work-folder> [job,job,…]
//
// <design-folder> holds one project: <name>.kicad_pcb and/or <name>.kicad_sch with its sheets, .kicad_pro,
// drawing sheet and rules.  <native-bin-folder> holds junction_engine and junction_sch_engine, or is the build tree (cmake
// -DJUNCTION_ENGINE_CLI=ON).  Every job below runs once on the wasm module (JX_ENGINE_DIR, as engine.cjs) and once
// on the native twin, each writing into its own folder under <work-folder>, and the files are compared byte for
// byte after the lines that carry the time of the run are blanked.  Exit 1 on a difference.
//
// JX_SIDES=a,b picks the two builds compared, from native (the twin), wasm (the module in Node) and host (the module in
// the desktop's engine host, tools/engine-host: JX_HOST=<junction-engine-host> JX_HOST_BUNDLE=<bundle folder>);
// the default is native,wasm.
//
// The jobs are the ones the editor, the MCP tool kicad_export and the Python harness run (pcbnew/wasm_engine/
// engine_jobs.cpp, eeschema/wasm_engine/sch_engine_main.cpp).
"use strict";
const fs = require("fs"), path = require("path"), cp = require("child_process");
const [, , designArg, binArg, workArg, onlyArg] = process.argv;
if (!designArg || !binArg || !workArg) { console.error("usage: export-compare.cjs <design-folder> <native-bin-folder> <work-folder> [jobs]"); process.exit(2); }
const design = path.resolve(designArg), bin = path.resolve(binArg), work = path.resolve(workArg);
const only = onlyArg ? new Set(onlyArg.split(",")) : null;
const SIDES = (process.env.JX_SIDES || "native,wasm").split(",");
const DIR = process.env.JX_ENGINE_DIR || path.join(__dirname, "..", "..", "..", "server", "static", "dist", "pyodide");

// ---------------------------------------------------------------- the jobs
/** [name, job, settings, output ("" = a folder of files)] */
const BOARD_JOBS = [
  ["gerbers", "gerbers", { use_board_plot_params: true }, ""],
  ["gerbers-layers", "gerbers", { layers_arg: "F.Cu,B.Cu,F.SilkS,Edge.Cuts", create_gerber_job_file: true }, ""],
  ["drill", "drill", { format: "excellon", units: "mm", generate_map: true, map_format: "gerberx2" }, ""],
  ["drill-gerber", "drill", { format: "gerber", generate_map: false }, ""],
  ["pos-csv", "pos", { format: "csv", units: "mm", side: "both" }, "pos.csv"],
  ["pos-ascii", "pos", { format: "ascii", units: "in", side: "front" }, "front.pos"],
  ["pos-gerber", "pos", { format: "gerber", side: "both", single_file: false, naked_filename: false }, ""],
  ["svg", "svg", { layers_arg: "F.Cu,Edge.Cuts", gen_mode: "multi" }, ""],
  ["dxf", "dxf", { layers_arg: "F.Cu,Edge.Cuts", gen_mode: "multi" }, ""],
  ["ps", "ps", { layers_arg: "F.Cu,Edge.Cuts", gen_mode: "multi" }, ""],
  ["pdf", "pdf", { layers_arg: "F.Cu,B.Cu,Edge.Cuts", pdf_gen_mode: "all-layers-one-file" }, "board.pdf"],
  ["ipc2581", "ipc2581", { version: "C" }, "board.xml"],
  ["ipcd356", "ipcd356", {}, "board.d356"],
  ["odb", "odb", { compression: "none" }, "odb"],
  ["gencad", "gencad", {}, "board.cad"],
  ["specctra", "specctra_dsn", {}, "board.dsn"],
  ["idf", "idf", { calculate_height_from_models: false }, "board.emn"],
  ["stats", "stats", { output_format: "json" }, "stats.json"],
  ["stackup", "stackup", {}, "stackup.csv"],
  ["downgrade", "downgrade", { target: "9.0", force: true }, "older.kicad_pcb"],
];
const SCH_JOBS = [
  ...["kicad", "xml", "orcadpcb2", "cadstar", "pads", "allegro", "spice"].map((f) => ["netlist-" + f, "netlist", { format: f }, "netlist." + f]),
  ["bom", "bom", {}, "bom.csv"],
  ["sch-svg", "plot_svg", {}, ""],
  ["sch-dxf", "plot_dxf", {}, ""],
  ["sch-ps", "plot_ps", {}, ""],
  ["sch-pdf", "plot_pdf", {}, "sch.pdf"],
  ["erc", "erc", { format: "json" }, "erc.json"],
];

// ---------------------------------------------------------------- files made comparable
const TEXT = /\.(gbr|g[a-z0-9]{2}|gbrjob|drl|csv|pos|svg|dxf|ps|xml|d356|cad|dsn|emn|emp|json|net|frp|asc|txt|cir|kicad_pcb|kicad_sch|rpt|[a-z]+)$/i;
/** Every id the design's own files carry: an item saved without one gets a new random id each time it is read. */
let designIds = null;
/** The lines that say when the file was made, and where the run kept its files. */
function normal(name, buf, roots) {
  if (/\.(kicad_pcb|kicad_sch)$/.test(name) && designIds) {
    return Buffer.from(buf.toString("utf8").replace(/\(uuid "([0-9a-f-]{36})"\)/g, (m, id) => designIds.has(id) ? m : "(uuid <new>)"), "utf8");
  }
  if (/\.pdf$/i.test(name)) {
    // a PDF's streams are deflated: compare its uncompressed length and page count, and the text outside streams
    let s = buf.toString("latin1").replace(/\/CreationDate \(D:[^)]*\)/g, "/CreationDate ()").replace(/\/ModDate \(D:[^)]*\)/g, "/ModDate ()").replace(/\/ID \[[^\]]*\]/g, "/ID []");
    for (const r of roots) s = s.split(r).join("<root>");
    return Buffer.from(s, "latin1");
  }
  if (!TEXT.test(name) && buf.subarray(0, 4096).includes(0)) return buf;   // a binary file is compared as it is
  let s = buf.toString("utf8");
  for (const r of roots) s = s.split(r).join("<root>");
  return Buffer.from(s
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d([+-]\d\d:?\d\d|Z)?/g, "<date>")
    .replace(/\b\d\d\/\d\d\/\d{4} \d\d:\d\d:\d\d\b/g, "<date>")
    .replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +\d+ \d\d:\d\d:\d\d \d{4}\b/g, "<date>")
    .replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d\d (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d\d:\d\d:\d\d( [AP]M)?( [A-Z]+)?\b/g, "<date>")
    .replace(/\b\d{8}T?\d{6}\b/g, "<date>")
    .replace(/\b\d{4}\/\d{1,2}\/\d{1,2}\.\d{1,2}:\d{1,2}:\d{1,2}\b/g, "<date>")   // IDF
    .replace(/\b\d{8}\.\d{6}\b/g, "<date>")                                      // ODB++
    .replace(/^\(pcb "?(<root>[^\s"]*)"?$/m, "(pcb $1")                              // Specctra quotes a path by its characters
    .replace(/^(%%CreationDate:|\(creation_date |# Created on |G04 Created by .* date ).*$/gm, "$1<date>")
    .replace(/\(tstamp [0-9A-Fa-f-]+\)/g, "(tstamp)"), "utf8");
}
function listFiles(dir, rel = "") {
  const out = []; if (!fs.existsSync(dir)) return out;
  for (const n of fs.readdirSync(dir).sort()) { const p = path.join(dir, n), r = rel ? rel + "/" + n : n; if (fs.statSync(p).isDirectory()) out.push(...listFiles(p, r)); else out.push(r); }
  return out;
}

// ---------------------------------------------------------------- the design
const names = fs.readdirSync(design);
const boardName = names.find((n) => /\.kicad_pcb$/.test(n) && !/^_autosave|-bak/.test(n)) || null;
const pro = names.find((n) => /\.kicad_pro$/.test(n)) || null;
const rootSch = (pro && names.includes(pro.replace(/\.kicad_pro$/, ".kicad_sch")) ? pro.replace(/\.kicad_pro$/, ".kicad_sch") : null)
  || (boardName && names.includes(boardName.replace(/\.kicad_pcb$/, ".kicad_sch")) ? boardName.replace(/\.kicad_pcb$/, ".kicad_sch") : null) || names.find((n) => /\.kicad_sch$/.test(n)) || null;
const projectFiles = listFiles(design).filter((f) => /\.(kicad_pcb|kicad_sch|kicad_pro|kicad_dru|kicad_wks|kicad_sym|kicad_mod|pro|lib|sp|cir|sub|mod)$|(^|\/)(fp|sym)-lib-table$/.test(f) && !/(^|\/)(_autosave|.*-backups)\//.test(f));

/** The native twin: one process, the requests as JSON lines, an answer line for each. */
function native(exe, cwd, requests) {
  const input = requests.map((r) => JSON.stringify({ fn: "job", request: r })).join("\n") + "\n";
  // a build tree keeps the two under pcbnew/ and eeschema/
  const at = [path.join(bin, exe), path.join(bin, "pcbnew", exe), path.join(bin, "eeschema", exe)].find((p) => fs.existsSync(p)) || path.join(bin, exe);
  const r = cp.spawnSync(at, [], { cwd, input, encoding: "utf8", maxBuffer: 1 << 28, env: Object.assign({}, process.env, { KICAD_CONFIG_HOME: path.join(work, "config-" + exe) }) });
  if (r.error) throw r.error;
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("{"));
  return requests.map((_, i) => { try { return JSON.parse(lines[i]); } catch (e) { return { ok: false, error: "no answer" + (r.stderr ? ": " + r.stderr.slice(-400) : "") }; } });
}

/** The desktop's engine host: the same requests, the design copied into the module's memory, the results copied out. */
function hosted(kind, requests, outDirs) {
  const exe = process.env.JX_HOST, bundle = process.env.JX_HOST_BUNDLE;
  if (!exe || !bundle) throw new Error("JX_HOST and JX_HOST_BUNDLE name the engine host and its bundle");
  const lines = [];
  for (let i = 0; i < requests.length; i++) {
    lines.push({ fn: "fs_rm", path: "/work" }, { fn: "fs_rm", path: "/out" }, { fn: "fs_import", path: "/work", from: src() }, { fn: "fs_mkdir", path: "/out" });
    lines.push({ fn: "job", request: requests[i] });
    lines.push({ fn: "fs_export", path: "/out", to: outDirs[i] });
  }
  const args = ["run", "--bundle", bundle, "--engine", kind === "board" ? "board" : "schematic", "--allow-read", src(), "--allow-write", path.join(work, "host")];
  if (process.env.JX_HOST_BUNDLED !== "0") args.push("--bundled");
  if (process.env.JX_HOST_CACHE) args.push("--cache", process.env.JX_HOST_CACHE);
  const r = cp.spawnSync(exe, args, { input: lines.map((l) => JSON.stringify(l)).join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.error) throw r.error;
  const out = r.stdout.split("\n").filter((l) => l.startsWith("{") || /^-?\d+$/.test(l));
  return requests.map((_, i) => { try { return JSON.parse(out[i * 6 + 4]); } catch (e) { return { ok: false, error: "no answer" + (r.stderr ? ": " + r.stderr.slice(-400) : "") }; } });
}
const src = () => path.join(work, "src");

async function wasmModule(js, factoryDir) {
  const make = require(path.join(factoryDir, js));
  const M = await make({ print: () => {}, printErr: (s) => { if (process.env.JX_VERBOSE) console.error("[engine]", s); } });
  M.FS.mkdirTree("/work"); M.FS.mkdirTree("/fonts");
  // JX_FONT_FILES=a.ttf:b.ttf — the font files the desktop side finds through fontconfig, for a design with outline fonts.
  // "Asked Face__00.otf=a.otf" stores a file under the name of the face the design asks for ("<face>__<bold><italic>"),
  // for when fontconfig on this machine substitutes another family for it.
  for (const f of (process.env.JX_FONT_FILES || "").split(":").filter(Boolean)) {
    const [name, file] = f.includes("=") ? f.split("=") : [path.basename(f), f];
    M.FS.writeFile("/fonts/" + name, fs.readFileSync(file));
  }
  if (!M.ccall("jx_init", "number", ["number"], [1])) throw new Error("engine init failed");
  if (M._jx_fonts_changed) M.ccall("jx_fonts_changed", null, [], []);
  return M;
}
function putTree(M, root) {
  for (const f of projectFiles) { const to = root + "/" + f; M.FS.mkdirTree(path.posix.dirname(to)); M.FS.writeFile(to, fs.readFileSync(path.join(design, f))); }
}
function takeTree(M, from, to) {
  if (!M.FS.analyzePath(from).exists) return;
  for (const n of M.FS.readdir(from)) {
    if (n === "." || n === "..") continue;
    const p = from + "/" + n;
    if (M.FS.isDir(M.FS.stat(p).mode)) takeTree(M, p, path.join(to, n)); else { fs.mkdirSync(to, { recursive: true }); fs.writeFileSync(path.join(to, n), M.FS.readFile(p)); }
  }
}
function wipe(M, dir) {
  if (!M.FS.analyzePath(dir).exists) return;
  for (const n of M.FS.readdir(dir)) { if (n === "." || n === "..") continue; const p = dir + "/" + n; if (M.FS.isDir(M.FS.stat(p).mode)) { wipe(M, p); M.FS.rmdir(p); } else M.FS.unlink(p); }
}

(async () => {
  fs.rmSync(work, { recursive: true, force: true }); fs.mkdirSync(work, { recursive: true });
  // the native twin works on a copy, so both sides start from the same files and neither writes into the design
  const src = path.join(work, "src");
  for (const f of projectFiles) { fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true }); fs.copyFileSync(path.join(design, f), path.join(src, f)); }
  designIds = new Set();
  for (const f of projectFiles) if (/\.(kicad_pcb|kicad_sch)$/.test(f)) for (const m of fs.readFileSync(path.join(design, f), "utf8").matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)) designIds.add(m[0]);
  let diff = 0, same = 0, failed = 0; const report = [];
  const sides = [];
  if (boardName && fs.existsSync(path.join(DIR, "junction-engine.js"))) sides.push({ kind: "board", jobs: BOARD_JOBS, input: boardName, exe: "junction_engine", js: "junction-engine.js" });
  if (rootSch && fs.existsSync(path.join(DIR, "junction-sch-engine.js"))) sides.push({ kind: "schematic", jobs: SCH_JOBS, input: rootSch, exe: "junction_sch_engine", js: "junction-sch-engine.js" });
  for (const side of sides) {
    const jobs = side.jobs.filter(([n]) => !only || only.has(n));
    if (!jobs.length) continue;
    const run = async (which) => {
      if (which === "native") {
        const nreq = jobs.map(([n, job, settings, output]) => { const out = path.join(work, "native", n); fs.mkdirSync(out, { recursive: true }); return { job, settings, input: path.join(src, side.input), output: output ? path.join(out, output) : out + "/", list: out }; });
        return native(side.exe, src, nreq);
      }
      const req = ([n, job, settings, output]) => ({ job, settings, input: "/work/" + side.input, output: output ? "/out/" + output : "/out/", list: "/out" });
      if (which === "host") {
        const dirs = jobs.map(([n]) => { const d = path.join(work, "host", n); fs.mkdirSync(d, { recursive: true }); return d; });
        return hosted(side.kind, jobs.map(req), dirs);
      }
      const M = await wasmModule(side.js, DIR);
      const wans = [];
      for (const j of jobs) {
        wipe(M, "/work"); putTree(M, "/work"); wipe(M, "/out"); M.FS.mkdirTree("/out");
        let a;
        try { a = JSON.parse(M.ccall("jx_job", "string", ["string"], [JSON.stringify(req(j))])); }
        catch (e) { a = { ok: false, error: String(e && e.message || e) }; }
        takeTree(M, "/out", path.join(work, "wasm", j[0])); wans.push(a);
      }
      return wans;
    };
    const nans = await run(SIDES[0]), wans = await run(SIDES[1]);
    jobs.forEach(([n], i) => {
      const nd = path.join(work, SIDES[0], n), wd = path.join(work, SIDES[1], n);
      const nf = listFiles(nd), wf = listFiles(wd);
      const a = nans[i] || {}, b = wans[i] || {};
      if (!a.ok && !b.ok && !nf.length && !wf.length) { failed++; report.push(`BOTH-FAIL ${side.kind} ${n}: ${SIDES[0]} ${a.error || "code " + a.code}; ${SIDES[1]} ${b.error || "code " + b.code}`); return; }
      const bad = [];
      if (!!a.ok !== !!b.ok || a.code !== b.code) bad.push(`exit ${SIDES[0]} ${a.code} ${a.error || ""} / ${SIDES[1]} ${b.code} ${b.error || ""}`);
      for (const f of new Set([...nf, ...wf])) {
        if (!nf.includes(f)) { bad.push(`${f}: only ${SIDES[1]}`); continue; }
        if (!wf.includes(f)) { bad.push(`${f}: only ${SIDES[0]}`); continue; }
        const x = normal(f, fs.readFileSync(path.join(nd, f)), [nd, src, "/out", "/work"]), y = normal(f, fs.readFileSync(path.join(wd, f)), [nd, src, "/out", "/work"]);
        if (!x.equals(y)) bad.push(`${f}: differs (${x.length} / ${y.length} bytes)`);
      }
      const msgs = (m) => (m.messages || []).map((l) => `${l.severity}\t${String(l.text).split(nd).join("<root>").split(src).join("<root>").replace(/\/out|\/work/g, "<root>")}`).join("\n");
      if (!bad.length && msgs(a) !== msgs(b)) bad.push("the messages differ");
      if (bad.length) { diff++; report.push(`DIFF ${side.kind} ${n} (${nf.length} files): ${bad.slice(0, 6).join("; ")}${bad.length > 6 ? ` and ${bad.length - 6} more` : ""}`); }
      else { same++; report.push(`IDENTICAL ${side.kind} ${n}: ${nf.length} file${nf.length === 1 ? "" : "s"}`); }
    });
  }
  for (const l of report) console.log(l);
  console.log(`${path.basename(design)}: ${same} identical, ${diff} different, ${failed} failed on both`);
  process.exit(diff ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
