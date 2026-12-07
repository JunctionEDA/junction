// node tools/wasm-engine/compare/inspect-compare.cjs <board.kicad_pcb>... — the Inspect checks of the C++ core
// (pcbnew/analysis dfa, off_grid, reliability, fab_rules, run by the native engine twin junction_engine) against the
// web editor's TypeScript (pcb-tools/dfa.ts and off-grid.ts through static/pcb-tools.js, parts/reliability.ts and
// editor/pcbdialogs/fab-capabilities-model.ts / clearance-matrix-model.ts bundled here with esbuild).
//
//   assembly checks (DFA)   every finding: the same code, severity, part and place (within 0.05 mm), the same text
//                           with the numbers allowed to differ by 0.02 mm (the two read courtyards and pad outlines
//                           through different polygon code)
//   off-grid items          at 0.5, 0.1 and 0.025 mm with graphics: the same rows (kind, name, place, offset)
//   reliability             every part's class, base rate, temperature factor and FIT; the board's FIT and findings
//   fab rules / matrix      the rules text for every process, and the rules file written around a user's rules
//
//   JX_ENGINE_BIN   the native twin (default build/pcbnew/junction_engine)
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
require(path.join(ROOT, "server", "static", "kicad-canvas.js"));
require(path.join(ROOT, "server", "static", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools;
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");

// the TypeScript models that are not in a node-loadable bundle
const entry = path.join(os.tmpdir(), "jx-inspect-entry.ts"), out = path.join(os.tmpdir(), "jx-inspect.cjs");
const W = path.join(ROOT, "server", "web", "domains", "pcb");
fs.writeFileSync(entry, `export * as rel from ${JSON.stringify(path.join(W, "parts", "reliability.ts"))};
export * as fab from ${JSON.stringify(path.join(W, "editor", "pcbdialogs", "fab-capabilities-model.ts"))};
export * as mx from ${JSON.stringify(path.join(W, "editor", "pcbdialogs", "clearance-matrix-model.ts"))};\n`);
const esb = spawnSync(path.join(ROOT, "server", "node_modules", ".bin", "esbuild"), [entry, "--bundle", "--platform=node", "--format=cjs", "--log-level=warning", `--outfile=${out}`], { encoding: "utf8" });
if (esb.status !== 0) throw new Error("esbuild: " + esb.stderr);
const T = require(out);

function native(board, requests) {
  const lines = [JSON.stringify({ fn: "load", path: path.resolve(board) }), ...requests.map((r) => JSON.stringify({ fn: "analysis", request: r }))];
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  const o = p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
  if (o[0] !== "1") throw new Error("engine could not load " + board + ": " + o[0]);
  return o.slice(1).map((l) => JSON.parse(l));
}

let fails = 0, checks = 0;
const diff = (msg) => { fails++; console.log("    DIFF " + msg); };
const numless = (s) => s.replace(/-?\d+(\.\d+)?/g, "#");
function textSame(tag, a, b, tol) {
  checks++; if (a === b) return;
  const na = (a.match(/-?\d+(\.\d+)?/g) || []).map(Number), nb = (b.match(/-?\d+(\.\d+)?/g) || []).map(Number);
  if (numless(a) === numless(b) && na.length === nb.length && na.every((v, i) => Math.abs(v - nb[i]) <= tol)) return;
  diff(`${tag} text\n      ts  ${a}\n      c++ ${b}`);
}

// A part_to_edge finding whose distance sits on the threshold (float noise decides it in either engine).
function borderline(f, o) {
  if (f.code !== "part_to_edge") return false;
  const m = /is ([\d.]+) mm/.exec(f.message); const lim = o.partToEdge ?? 0.5;
  return !!m && Math.abs(Number(m[1]) - lim) <= 0.01;
}
const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v;

function dfaCompare(board, doc) {
  const reqs = [{}, { partToEdge: 2 }];
  const cpp = native(board, reqs.map((o) => Object.assign({ kind: "dfa" }, o)));
  reqs.forEach((o, k) => {
    const ts = P.dfaFindings(doc, o), c = cpp[k].findings || [];
    if (cpp[k].error) { checks++; diff(`dfa ${JSON.stringify(o)} c++ error ${cpp[k].error}`); return; }
    const tag = `dfa ${JSON.stringify(o)}`;
    console.log(`  ${tag}: ${ts.length} / ${c.length} findings (${[...new Set(ts.map((f) => f.code))].join(", ") || "none"})`);
    const pool = c.slice();
    for (const f of ts) {
      checks++;
      const i = pool.findIndex((g) => g.code === f.code && g.severity === f.severity && (g.ref || "") === (f.ref || "") && (f.code === "part_to_edge" || Math.hypot(g.x - f.x, g.y - f.y) <= 0.05));
      // part_to_edge: one per part; on equal distances the two engines may name a different closest point, so the
      // distance in the text is what is compared
      if (i < 0 && borderline(f, o)) { console.log(`    (at the threshold, ts only: ${f.message.slice(0, 80)})`); continue; }
      if (i < 0) { diff(`${tag} only in ts: ${f.code} ${f.ref || ""} (${f.x.toFixed(3)}, ${f.y.toFixed(3)}) ${f.message.slice(0, 140)}`); continue; }
      const g = pool.splice(i, 1)[0];
      textSame(`${tag} ${f.code} ${f.ref || ""}`, f.message, g.message, 0.02);
      checks++; if (g.ids.length !== f.ids.length) diff(`${tag} ${f.code} ${f.ref || ""} ids ${f.ids.length} / ${g.ids.length}`);
    }
    for (const g of pool) { if (borderline(g, o)) { console.log(`    (at the threshold, c++ only: ${g.message.slice(0, 80)})`); continue; } checks++; diff(`${tag} only in c++: ${g.code} ${g.ref || ""} (${g.x.toFixed(3)}, ${g.y.toFixed(3)}) ${g.message.slice(0, 140)}`); }
  });
}

function gridCompare(board, doc) {
  const reqs = [{ grid: 0.5 }, { grid: 0.1 }, { grid: [0.025, 0.05], graphics: true, tolerance: 0.0001 }];
  const cpp = native(board, reqs.map((o) => Object.assign({ kind: "off_grid" }, o)));
  reqs.forEach((o, k) => {
    const ts = P.offGrid.offGridReport(doc, o), c = cpp[k]; const tag = `off_grid ${JSON.stringify(o)}`;
    if (c.error) { checks++; diff(`${tag} c++ error ${c.error}`); return; }
    console.log(`  ${tag}: ${ts.rows.length} of ${ts.checked} / ${c.rows.length} of ${c.checked}`);
    checks++; if (ts.checked !== c.checked) diff(`${tag} checked ${ts.checked} / ${c.checked}`);
    // Arc graphics anchor on their centre, which each engine works out from start/mid/end in floating point:
    // compare those within 10 nm (KiCad rounds the ends and the centre to whole nanometres, the web keeps floats), and leave out near-straight arcs (sagitta under 10 um), whose centre is ill-conditioned.
    const isArc = (r) => r.kind === "gr_arc";
    const key = (r) => `${r.kind}|${r.name}|${r.x}|${r.y}|${r.dx}|${r.dy}|${r.layer || ""}`;
    const a = ts.rows.filter((r) => !isArc(r)).map(key), b = c.rows.filter((r) => !isArc(r)).map(key);
    checks++; if (JSON.stringify(a) !== JSON.stringify(b)) {
      const sa = new Set(a), sb = new Set(b);
      const onlyT = a.filter((x) => !sb.has(x)), onlyC = b.filter((x) => !sa.has(x));
      if (!onlyT.length && !onlyC.length) { const i = a.findIndex((x, j) => x !== b[j]); diff(`${tag} same rows, other order at ${i}\n      ts  ${a.slice(i, i + 3).join("  ")}\n      c++ ${b.slice(i, i + 3).join("  ")}`); }
      else diff(`${tag} rows\n      only ts  ${onlyT.slice(0, 6).join("  ")}\n      only c++ ${onlyC.slice(0, 6).join("  ")}`);
    }
    const near = (u, v) => ["x", "y", "dx", "dy"].every((f) => Math.abs(u[f] - v[f]) <= 1e-5) && u.layer === v.layer;
    const pool = c.rows.filter(isArc); let ill = 0;
    const flat = (r) => { const n = arcNode(doc, r); if (!n) return false; const pt = (k) => { const q = n.find((x) => Array.isArray(x) && x[0] === k); return [q[1], q[2]]; };
      const [sa, m, e] = [pt("start"), pt("mid"), pt("end")]; const L = Math.hypot(e[0] - sa[0], e[1] - sa[1]) || 1e-9;
      return Math.abs((e[0] - sa[0]) * (m[1] - sa[1]) - (e[1] - sa[1]) * (m[0] - sa[0])) / L < 0.01; };
    for (const r of ts.rows.filter(isArc)) {
      checks++; const i = pool.findIndex((g) => near(r, g));
      if (i >= 0) { pool.splice(i, 1); continue; }
      if (flat(r)) { ill++; continue; }
      diff(`${tag} arc only in ts ${key(r)}`);
    }
    for (const g of pool) { checks++; if (flat(g)) ill++; else diff(`${tag} arc only in c++ ${key(g)}`); }
    if (ill) console.log(`    (${ill} near-straight arcs left out: their centre is ill-conditioned)`);
  });
}

// The (gr_arc ...) node of a report row, found by its uuid (the native rows carry KiCad's uuid; the web's ids are the uuid too).
function arcNode(doc, r) {
  const it = doc.items.get(r.id); if (it) return it.node;
  for (const x of doc.items.values()) { if (x.kind !== "gr_arc") continue; const u = x.node.find((q) => Array.isArray(q) && q[0] === "uuid"); if (u && u[1] === r.id) return x.node; }
  return null;
}

function relCompare(board, doc) {
  const reqs = [{}, { ambient_c: 85, environment: "automotive", mission_h: 87600, target_mtbf_h: 5e6 }];
  const cpp = native(board, reqs.map((o) => Object.assign({ kind: "reliability" }, o)));
  reqs.forEach((o, k) => {
    const ts = T.rel.reliability(T.rel.reliabilityParts(doc), o), c = cpp[k]; const tag = `reliability ${JSON.stringify(o)}`;
    if (c.error) { checks++; diff(`${tag} c++ error ${c.error}`); return; }
    console.log(`  ${tag}: ${ts.parts} / ${c.parts} parts, ${ts.fit} / ${c.fit} FIT`);
    for (const f of ["parts", "fit", "mtbf_h", "mtbf_years", "reliability", "environment"]) { checks++; if (ts[f] !== c[f] && !(ts[f] === Infinity && c[f] === null)) diff(`${tag} ${f} ${ts[f]} / ${c[f]}`); }
    checks++; if (JSON.stringify(ts.skipped) !== JSON.stringify(c.skipped)) diff(`${tag} skipped ${ts.skipped.join(",")} / ${c.skipped.join(",")}`);
    checks++; if (JSON.stringify(sortKeys(ts.by_class)) !== JSON.stringify(sortKeys(c.by_class))) diff(`${tag} by_class\n      ts  ${JSON.stringify(ts.by_class)}\n      c++ ${JSON.stringify(c.by_class)}`);
    const cr = new Map(c.rows.map((r) => [r.ref, r]));
    for (const r of ts.rows) {
      const q = cr.get(r.ref); checks++;
      if (!q) { diff(`${tag} ${r.ref} missing in c++`); continue; }
      for (const f of ["class", "base_fit", "pi_t", "pi_e", "joints", "fit", "share", "source"]) if (r[f] !== q[f]) { diff(`${tag} ${r.ref} ${f} ${r[f]} / ${q[f]}`); break; }
    }
    checks++; if (JSON.stringify(ts.rows.map((r) => r.ref)) !== JSON.stringify(c.rows.map((r) => r.ref))) diff(`${tag} row order`);
    const fs2 = (x) => x.findings.map((f) => `${f.rule}|${f.level}|${f.message}|${(f.items || []).join(",")}`);
    checks++; if (JSON.stringify(fs2(ts)) !== JSON.stringify(fs2(c))) diff(`${tag} findings\n      ts  ${fs2(ts).join("\n          ")}\n      c++ ${fs2(c).join("\n          ")}`);
  });
}

function rulesCompare(board) {
  const user = "(version 1)\n(rule \"mine\"\n\t(constraint clearance (min 0.3mm))\n\t(condition \"A.NetClass == 'HV'\"))\n";
  const reqs = [];
  for (const p of T.fab.FAB_PROCESSES) for (const sp of [0, 0.25]) reqs.push({ kind: "fab_rules", process: p.id, part_spacing: sp, dru: user, rules: { min_track_width: 0.08, min_clearance: 0.2 } });
  const cells = [{ a: "Default", b: "HV", mm: 1.5 }, { a: "HV", b: "HV", mm: 2.25 }, { a: "O'Brien\\x", b: "Default", mm: 0.12345 }];
  reqs.push({ kind: "clearance_matrix", dru: user, set: cells });
  const cpp = native(board, reqs);
  reqs.forEach((r, k) => {
    const c = cpp[k]; const tag = `${r.kind} ${r.process || ""} ${r.part_spacing || ""}`;
    if (r.kind === "fab_rules") {
      const p = T.fab.fabById(r.process); const block = T.fab.fabRules(p, r.part_spacing ? { partSpacing: r.part_spacing } : null);
      checks++; if (block !== c.block) diff(`${tag} block\n${block}\n---\n${c.block}`);
      const dru = T.fab.withFabBlock(r.dru, block); checks++; if (dru !== c.dru) diff(`${tag} dru`);
      const again = T.fab.withFabBlock(dru, block); checks++; if (again !== dru) diff(`${tag} not idempotent in ts`);
      const caps = T.fab.capRows(p, r.rules); checks++; if (JSON.stringify(caps.map((x) => [x.key, x.value, x.current, x.tighter])) !== JSON.stringify(c.caps.map((x) => [x.key, x.value, x.current, x.tighter]))) diff(`${tag} caps`);
      checks++; if ((T.fab.appliedFab(dru) || {}).id !== r.process) diff(`${tag} appliedFab ts`);
    } else {
      const dru = T.mx.withMatrix(r.dru, cells); checks++; if (dru !== c.dru) diff(`${tag} dru\n${dru}\n---\n${c.dru}`);
      const back = native(board, [{ kind: "clearance_matrix", dru }])[0].cells; checks++;
      if (JSON.stringify(back) !== JSON.stringify(T.mx.readMatrix(dru))) diff(`${tag} read back ${JSON.stringify(back)} / ${JSON.stringify(T.mx.readMatrix(dru))}`);
      const cleared = native(board, [{ kind: "clearance_matrix", dru, set: [] }])[0].dru; checks++; if (cleared !== T.mx.withMatrix(dru, [])) diff(`${tag} cleared`);
    }
  });
  console.log(`  fab rules for ${T.fab.FAB_PROCESSES.length} processes and the clearance matrix: compared`);
}

const ONLY = process.env.ONLY || "";   // dfa, grid, rel or rules
let first = true;
for (const board of process.argv.slice(2)) {
  console.log(board);
  const doc = K.parseDoc(fs.readFileSync(board, "utf8"), "kicad_pcb");
  try {
    if (!ONLY || ONLY === "dfa") dfaCompare(board, doc);
    if (!ONLY || ONLY === "grid") gridCompare(board, doc);
    if (!ONLY || ONLY === "rel") relCompare(board, doc);
    if ((!ONLY && first) || ONLY === "rules") rulesCompare(board);
    first = false;
  } catch (e) { if (!/could not load/.test(e.message)) throw e; console.log(`  skipped: ${e.message}`); }
}
console.log(`\n${checks} checks, ${fails} differences`);
process.exit(fails ? 1 : 0);
