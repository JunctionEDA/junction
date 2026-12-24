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
//   printed electronics     every crossing (place, layers, nets, items, patch size, covered) and the patches, at two
//                           margins, with a dielectric layer drawn over half the crossings; the dfa
//                           crossover_dielectric findings
//   design rule sets        the sets of a rules file, the text checked for a set, and a run of edits (create, move,
//                           switch off and on, rename, delete, bad requests): the same file or the same error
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
  const reqs = [{}, { partToEdge: 2 }, { fiducials: false, twoSided: false, printed: { layer: "User.1", margin: 0.5 } }];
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


const near4 = (a, b) => Math.abs(a - b) <= 1.01e-4;
function printedCompare(board, doc) {
  // a copy with dielectric drawn over every other open crossing (rectangles, one polygon, one circle, one zone), so
  // covered crossings are compared too
  const open = P.printed.crossovers(doc, { layer: "User.1", margin: 0.5 });
  if (open.length && !board.includes("jx-printed-")) {
    const r = (v) => Math.round(v * 1e4) / 1e4; const add = [];
    open.filter((c, i) => i % 2 === 0).slice(0, 400).forEach((c, i) => {
      const h = c.half + 0.05, x0 = r(c.x - h), y0 = r(c.y - h), x1 = r(c.x + h), y1 = r(c.y + h);
      if (i % 4 === 1) add.push(`(gr_poly (pts (xy ${x0} ${y0}) (xy ${x1} ${y0}) (xy ${x1} ${y1}) (xy ${x0} ${y1})) (stroke (width 0) (type solid)) (fill yes) (layer "User.1"))`);
      else if (i % 4 === 2) add.push(`(gr_circle (center ${r(c.x)} ${r(c.y)}) (end ${r(c.x + h * 1.5)} ${r(c.y)}) (stroke (width 0) (type solid)) (fill yes) (layer "User.1"))`);
      else if (i % 4 === 3) add.push(`(zone (net 0) (net_name "") (layer "User.1") (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.25) (fill (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy ${x0} ${y0}) (xy ${x1} ${y0}) (xy ${x1} ${y1}) (xy ${x0} ${y1}))))`);
      else add.push(`(gr_rect (start ${x0} ${y0}) (end ${x1} ${y1}) (stroke (width 0) (type solid)) (fill yes) (layer "User.1"))`);
    });
    const text = fs.readFileSync(board, "utf8"); const cut = text.lastIndexOf(")");
    const copy = path.join(os.tmpdir(), "jx-printed-" + path.basename(board));
    fs.writeFileSync(copy, text.slice(0, cut) + "\n" + add.join("\n") + "\n)\n");
    const doc2 = K.parseDoc(fs.readFileSync(copy, "utf8"), "kicad_pcb");
    console.log(`  with ${add.length} dielectric shapes: ${P.printed.crossovers(doc2, { layer: "User.1", margin: 0.5 }).filter((c) => c.covered).length} covered in ts`);
    printedCompare(copy, doc2);
  }
  for (const o of [{ layer: "User.1", margin: 0.5 }, { layer: "User.1", margin: 0 }]) {
    const ts = P.printed.crossovers(doc, o), c = native(board, [Object.assign({ kind: "printed" }, o)])[0];
    const tag = `printed ${JSON.stringify(o)}`;
    if (c.error) { checks++; diff(`${tag} c++ error ${c.error}`); return; }
    console.log(`  ${tag}: ${ts.length} / ${c.crossings.length} crossings`);
    const key = (x) => `${[...x.ids].sort().join(",")}`;
    const cm = new Map(c.crossings.map((x) => [key(x), x]));
    checks++; if (ts.length !== c.crossings.length) diff(`${tag} count ${ts.length} / ${c.crossings.length}`);
    for (const x of ts) {
      checks++; const y = cm.get(key(x));
      if (!y) { diff(`${tag} only in ts ${x.ids.join(",")} at ${x.x},${x.y}`); continue; }
      if (!near4(x.x, y.x) || !near4(x.y, y.y) || x.half !== y.half || x.covered !== y.covered || x.layers.join() !== y.layers.join() || x.nets.join() !== y.nets.join())
        diff(`${tag} ${x.ids.join(",")}\n      ts  ${JSON.stringify(x)}\n      c++ ${JSON.stringify(y)}`);
    }
    const tp = P.printed.dielectricPatchNodes(doc, o).nodes.map((n) => { const st = n.find((q) => q[0] === "start"), en = n.find((q) => q[0] === "end"); return [st[1], st[2], en[1], en[2]]; });
    checks++; if (tp.length !== c.patches.length || tp.some((b, i) => b.some((v, j) => !near4(v, c.patches[i][j])))) diff(`${tag} patches\n      ts  ${JSON.stringify(tp).slice(0, 400)}\n      c++ ${JSON.stringify(c.patches).slice(0, 400)}`);
  }
}

function ruleSetsCompare(board) {
  const A = P.ruleSets;
  const files = [
    "",
    "(version 1)\n(rule \"a\"\n\t(constraint clearance (min 0.3mm))\n\t(condition \"A.NetClass == 'HV'\"))\n\n(rule b (constraint track_width (min 0.2mm)))\n# a comment with (rule \"fake\")\n(rule \"q \\\"x\\\" (y)\" (constraint hole_size (min 0.2mm)))\n",
    "(version 1)\n(rule \"keep\" (constraint clearance (min 0.2mm)))\n\n# --- Junction rule set: begin USB ---\n(rule \"USB: gap\" (constraint diff_pair_gap (opt 0.15mm)))\n# --- Junction rule set: end USB ---\n\n# --- Junction rule set: begin Off ---\n#~ (rule \"off one\"\n#~ \t(constraint clearance (min 1mm)))\n# --- Junction rule set: end Off ---\n\n# --- Junction clearance matrix: begin (written by Clearance Matrix) ---\n(rule \"matrix: Default-HV\" (constraint clearance (min 1.5mm)) (condition \"A.NetClass == 'Default' && B.NetClass == 'HV'\"))\n# --- Junction clearance matrix: end ---\n# --- Junction constraint manager: begin (written by Constraint Manager; edit there, not here) ---\n# cm-model {\"objects\":[]}\n(rule \"cm: w\" (constraint track_width (opt 0.2mm)))\n# --- Junction constraint manager: end ---\n# --- Junction rule set: begin Open\n(rule \"never closed\" (constraint clearance (min 0.1mm)))\n",
  ];
  const edits = [
    { set: "USB 2", create: true }, { set: "USB 2", rules: ["a", "keep"] }, { set: "USB 2", enabled: false }, { set: "USB", rules: ["a"] },
    { set: "USB 2", enabled: true }, { set: "USB 2", rename: "Power" }, { set: "Power", rename: "USB" }, { set: "Off", enabled: true },
    { set: "Custom rules", rules: ["USB: gap"] }, { set: "Off", remove: true }, { set: "Clearance Matrix", rules: ["a"] }, { set: "Nope", rules: ["missing rule"] },
    { set: "Bad#name", create: true }, { set: "Custom rules", rename: "x" }, { set: "USB", remove: true, dropRules: true }, { set: "Ghost" }, { set: "Fab Capabilities", create: true },
  ];
  let n = 0;
  for (const f0 of files) {
    let f = f0;
    for (const e of [null, ...edits]) {
      const names = A.ruleSets(f).map((s) => s.name);
      const req = { kind: "rule_sets", dru: f, names: names.slice(0, 2) };
      if (e) req.edit = e;
      const c = native(board, [req])[0]; n++;
      const tag = `rule_sets ${JSON.stringify(e)}`;
      let tsNext = null, tsErr = null;
      if (e) { try { tsNext = A.editRuleSets(f, e); } catch (err) { tsErr = err.message; } }
      const tsSets = A.ruleSets(tsNext !== null ? tsNext : f).map((s) => ({ name: s.name, kind: s.kind, enabled: s.enabled, rules: s.rules, body: s.body }));
      checks++; if (JSON.stringify(sortKeys(tsSets)) !== JSON.stringify(sortKeys(c.sets))) diff(`${tag} sets\n      ts  ${JSON.stringify(tsSets).slice(0, 300)}\n      c++ ${JSON.stringify(c.sets).slice(0, 300)}`);
      checks++; if (A.ruleSetText(f, names.slice(0, 2)) !== c.set_text) diff(`${tag} set text\n${A.ruleSetText(f, names.slice(0, 2)).slice(0, 300)}---\n${String(c.set_text).slice(0, 300)}`);
      if (e) {
        checks++;
        if ((tsErr || null) !== (c.edit_error || null)) diff(`${tag} error\n      ts  ${tsErr}\n      c++ ${c.edit_error}`);
        else if (tsNext !== null && tsNext !== c.dru) diff(`${tag} file\n${tsNext.slice(0, 300)}---\n${String(c.dru).slice(0, 300)}`);
        if (tsNext !== null) f = tsNext;
      }
    }
  }
  console.log(`  design rule sets: ${n} files and edits compared`);
}

const ONLY = process.env.ONLY || "";   // dfa, grid, rel, rules, printed or sets
let first = true;
for (const board of process.argv.slice(2)) {
  console.log(board);
  const doc = K.parseDoc(fs.readFileSync(board, "utf8"), "kicad_pcb");
  try {
    if (!ONLY || ONLY === "dfa") dfaCompare(board, doc);
    if (!ONLY || ONLY === "grid") gridCompare(board, doc);
    if (!ONLY || ONLY === "rel") relCompare(board, doc);
    if ((!ONLY && first) || ONLY === "rules") rulesCompare(board);
    if (!ONLY || ONLY === "printed") printedCompare(board, doc);
    if ((!ONLY && first) || ONLY === "sets") ruleSetsCompare(board);
    first = false;
  } catch (e) { if (!/could not load/.test(e.message)) throw e; console.log(`  skipped: ${e.message}`); }
}
console.log(`\n${checks} checks, ${fails} differences`);
process.exit(fails ? 1 : 0);
