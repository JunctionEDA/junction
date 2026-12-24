// node tools/wasm-engine/compare/cm-compare.cjs <board.kicad_pcb>... — the Constraint Manager of the C++ core
// (pcbnew/analysis/constraint_model.cpp, kind "constraint_manager", run by the native engine twin junction_engine)
// against the web editor's TypeScript (pcb-tools/constraint-manager.ts through static/pcb-tools.js).
//
// On every board, for a model made from its own nets, pairs and chains (widths, clearances, via sizes, gaps, length
// and delay windows, via counts, stubs, phases, currents, match groups native and not, against the longest, a member
// and a value):
//   model / rules / file   the pruned model, the KiCad rules and the .kicad_dru written around a user's rules: the
//                          same text, byte for byte
//   measured figures       every net's length (0.005 mm: a track end trimmed inside a round or oval pad is cut at
//                          each engine's own pad outline, which differ by up to 0.003 mm), delay (0.01 ps), vias
//                          and routed, or 2e-5 of a long net, which sums those over hundreds of pad ends; every
//                          pair's and chain's (topology status, trunk, longest stub, terminals)
//                          Known: demos/openair-max /Solar_module/FB{slash}VSET (0.047 mm) ends on U6's custom pad
//                          whose 0.01 mm anchor stands apart from its copper; KiCad cuts the track where it meets the
//                          far piece, the web only knows the largest piece and leaves it whole.
//   match groups           target, where it comes from, every member's value, delta and verdict, the missing members
//   markers                the checks KiCad's rules cannot say (groups, phases, currents): the same code, rule, text
//                          (numbers within 0.001) and items
//
//   JX_ENGINE_BIN   the native twin (default build/pcbnew/junction_engine)
"use strict";
const fs = require("fs"), path = require("path"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
require(path.join(ROOT, "server", "static", "kicad-canvas.js"));
require(path.join(ROOT, "server", "static", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, CM = P.constraintManager;
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");

function native(board, requests) {
  const lines = [JSON.stringify({ fn: "load", path: path.resolve(board) }), ...requests.map((r) => JSON.stringify({ fn: "analysis", request: r }))];
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  const o = p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
  if (o[0] !== "1") throw new Error("engine could not load " + board + ": " + o[0]);
  return o.slice(1).map((l) => JSON.parse(l));
}

let fails = 0, checks = 0;
const diff = (msg) => { fails++; if (fails < 200) console.log("    DIFF " + msg); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const LEN_TOL = 0.005;
// a net's total over many trimmed ends (GND: hundreds of pads) sums those few-micrometre differences
const lenTol = (v) => Math.max(LEN_TOL, 2e-5 * Math.abs(v));
const numless = (s) => s.replace(/-?\d+(\.\d+)?/g, "#");
function textSame(tag, a, b, tol) {
  checks++; if (a === b) return;
  const na = (a.match(/-?\d+(\.\d+)?/g) || []).map(Number), nb = (b.match(/-?\d+(\.\d+)?/g) || []).map(Number);
  if (numless(a) === numless(b) && na.length === nb.length && na.every((v, i) => Math.abs(v - nb[i]) <= tol)) return;
  diff(`${tag} text\n      ts  ${a}\n      c++ ${b}`);
}

/** A model that exercises every field from the board's own objects. */
function modelFor(A) {
  const nets = A.names.filter((n) => A.net(n).routed), objs = [], groups = [];
  const pick = (list, k) => list.slice(0, k);
  objs.push({ kind: "class", name: "Default", width: { min: 0.1, max: 2 }, gap: { min: 0.1 }, uncoupled: 5, current: 0.5, tempRise: 20 });
  for (const n of pick(nets, 6)) objs.push({ kind: "net", name: n, width: { min: 0.15, opt: 0.2 }, clearance: 0.2, viaDiameter: 0.5, viaDrill: 0.25, length: { min: 1, max: 40 }, viaCount: 2, current: 1.5 });
  if (nets[6]) objs.push({ kind: "net", name: nets[6], length: { min: 100, max: 300 }, lengthUnit: "ps" });
  for (const p of pick(A.pairs, 3)) objs.push({ kind: "pair", name: CM.pairName(p), gap: { opt: 0.15 }, uncoupled: 3, phase: 0.1, phaseUnit: "mm", length: { max: 60 } });
  if (A.pairs[3]) objs.push({ kind: "pair", name: CM.pairName(A.pairs[3]), phase: 2, phaseUnit: "ps" });
  for (const c of pick(A.chainRows, 2)) objs.push({ kind: "chain", name: c.name, length: { max: 50 }, stub: 1, viaDiameter: 9 /* pruned: no via size on a chain */ });
  if (nets.length >= 4) groups.push({ name: "Bus A", members: pick(nets, 4).map((n) => ({ kind: "net", name: n })), tolerance: 0.5, unit: "mm" });
  if (nets.length >= 8) groups.push({ name: "Bus B", members: nets.slice(4, 8).map((n) => ({ kind: "net", name: n })), tolerance: 5, unit: "ps", target: { kind: "member", name: nets[5] } });
  if (nets.length >= 10) groups.push({ name: "Fixed", members: nets.slice(8, 10).map((n) => ({ kind: "net", name: n })), tolerance: 1, unit: "mm", target: { kind: "value", value: 12.5 } });
  if (A.pairs.length >= 2) groups.push({ name: "Pairs", members: A.pairs.slice(0, 2).map((p) => ({ kind: "pair", name: CM.pairName(p) })), tolerance: 0.25, unit: "mm" });
  if (A.chainRows.length) groups.push({ name: "Chains", members: [{ kind: "chain", name: A.chainRows[0].name }, ...pick(nets, 1).map((n) => ({ kind: "net", name: n }))], tolerance: 0.1, unit: "mm" });
  groups.push({ name: "Ghost", members: [{ kind: "net", name: "NO_SUCH_NET" }], tolerance: 1, unit: "mm" });
  groups.push({ name: "Empty", members: [], tolerance: 1, unit: "mm" });
  return { v: 1, objects: objs, groups };
}

function compareBoard(board) {
  const text = fs.readFileSync(board, "utf8"), doc = K.parseDoc(text, "kicad_pcb");
  const pro = board.replace(/\.kicad_pcb$/, ".kicad_pro");
  const S = P.designSettings(fs.existsSync(pro) ? fs.readFileSync(pro, "utf8") : null);
  const A = CM.boardActuals(doc, S);
  const model = modelFor(A);
  const userRules = `(version 1)\n(rule "mine"\n\t(constraint clearance (min 0.3mm))\n\t(condition "A.NetClass == 'Power'"))\n`;
  const dru = CM.withModel(userRules, model);
  const reqs = [{ kind: "constraint_manager", dru: userRules, model }, { kind: "constraint_manager", dru }, { kind: "constraint_manager", dru, model: { v: 1, objects: [], groups: [] } }];
  const cpp = native(board, reqs);
  for (const c of cpp) if (c.error) { checks++; diff(`c++ error ${c.error}`); return; }
  const clean = CM.pruneModel(model);

  // model, rules, file
  checks++; if (JSON.stringify(sortKeys(clean)) !== JSON.stringify(sortKeys(cpp[0].model))) diff(`model\n      ts  ${JSON.stringify(clean).slice(0, 400)}\n      c++ ${JSON.stringify(cpp[0].model).slice(0, 400)}`);
  checks++; if (CM.modelRules(clean) !== cpp[0].rules) diff(`rules\n${CM.modelRules(clean)}\n---\n${cpp[0].rules}`);
  checks++; if (dru !== cpp[0].dru) diff(`file\n${dru}\n---\n${cpp[0].dru}`);
  checks++; if (JSON.stringify(sortKeys(CM.readModel(dru))) !== JSON.stringify(sortKeys(cpp[1].model))) diff("read model");
  checks++; if (CM.withModel(dru, { v: 1, objects: [], groups: [] }) !== cpp[2].dru) diff(`file without the model\n${CM.withModel(dru, { v: 1, objects: [], groups: [] })}\n---\n${cpp[2].dru}`);
  checks++; if (CM.withModel(dru, model) !== CM.withModel(cpp[0].dru, model)) diff("rewrite is not stable");

  // measured figures
  const c = cpp[0];
  checks++; if (JSON.stringify(A.names) !== JSON.stringify(c.nets.map((n) => n.name))) diff(`net names ${A.names.length} / ${c.nets.length}`);
  for (const n of c.nets) {
    const t = A.net(n.name); checks++;
    if (!near(t.length, n.length, lenTol(n.length)) || !near(t.delay, n.delay, 0.01) || t.vias !== n.vias || t.routed !== n.routed)
      diff(`net ${n.name}: ts ${t.length.toFixed(4)} mm ${t.delay.toFixed(2)} ps ${t.vias} vias ${t.routed}; c++ ${n.length.toFixed(4)} mm ${n.delay.toFixed(2)} ps ${n.vias} vias ${n.routed}`);
  }
  checks++; if (A.pairs.length !== c.pairs.length) diff(`pairs ${A.pairs.length} / ${c.pairs.length}`);
  A.pairs.forEach((p, i) => {
    const q = c.pairs[i]; checks++;
    if (!q || q.base !== p.base || q.P !== p.P || q.N !== p.N || !near(p.actual.length, q.length, LEN_TOL) || !near(p.actual.phase, q.phase, LEN_TOL) || !near(p.actual.phaseDelay, q.phaseDelay, 0.01))
      diff(`pair ${p.base}: ts ${JSON.stringify([p.P, p.N, p.actual.length, p.actual.phase])} c++ ${q && JSON.stringify([q.P, q.N, q.length, q.phase])}`);
  });
  checks++; if (A.chainRows.length !== c.chains.length) diff(`chains ${A.chainRows.length} / ${c.chains.length}`);
  A.chainRows.forEach((r, i) => {
    const q = c.chains[i]; checks++;
    if (!q || q.name !== r.name || q.status !== r.actual.status || !near(r.actual.length, q.length, LEN_TOL) || !near(r.actual.maxStub || 0, q.maxStub, LEN_TOL) || JSON.stringify(r.actual.nets) !== JSON.stringify(q.nets) || JSON.stringify(r.actual.terminals) !== JSON.stringify(q.terminals))
      diff(`chain ${r.name}: ts ${JSON.stringify([r.actual.status, r.actual.length, r.actual.maxStub, r.actual.nets, r.actual.terminals])} c++ ${q && JSON.stringify([q.status, q.length, q.maxStub, q.nets, q.terminals])}`);
  });

  // match groups
  clean.groups.forEach((g, i) => {
    const t = CM.groupStatus(doc, A.ld, clean, g, A.nets), q = c.groups[i]; checks++;
    if (!q || q.name !== g.name) { diff(`group ${g.name} missing in c++`); return; }
    const tol = g.unit === "ps" ? 0.01 : LEN_TOL;
    if (t.native !== q.native || t.ok !== q.ok || !near(t.target, q.target, tol) || t.targetFrom !== q.targetFrom || JSON.stringify(t.missing) !== JSON.stringify(q.missing) || t.entries.length !== q.entries.length) {
      diff(`group ${g.name}: ts ${JSON.stringify([t.native, t.ok, t.target, t.targetFrom, t.missing, t.entries.length])} c++ ${JSON.stringify([q.native, q.ok, q.target, q.targetFrom, q.missing, q.entries.length])}`); return;
    }
    t.entries.forEach((e, k) => { const f = q.entries[k]; checks++; if (e.label !== f.label || !near(e.value, f.value, tol) || !near(e.delta, f.delta, tol) || e.ok !== f.ok) diff(`group ${g.name} ${e.label}: ts ${e.value} ${e.ok} c++ ${f.label} ${f.value} ${f.ok}`); });
  });

  // markers
  const tm = CM.cmMarkers(doc, S, clean), cm = c.markers.slice();
  console.log(`  ${A.names.length} nets, ${A.pairs.length} pairs, ${A.chainRows.length} chains, ${clean.groups.length} groups; markers ts ${tm.length} / c++ ${cm.length}`);
  for (const m of tm) {
    checks++;
    const ids = new Set(m.kiids || []);
    const i = cm.findIndex((x) => x.code === m.code && x.rule === m.rule && (ids.size ? x.ids.some((id) => ids.has(id)) : true) && numless(x.text) === numless(m.message || m.text || ""));
    if (i < 0) { diff(`marker only in ts: ${m.code} ${m.rule} ${m.message || m.text}`); continue; }
    const x = cm.splice(i, 1)[0]; textSame(`marker ${m.rule}`, m.message || m.text, x.text, 0.001);
  }
  for (const x of cm) { checks++; diff(`marker only in c++: ${x.code} ${x.rule} ${x.text}`); }
}
const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v;

for (const board of process.argv.slice(2)) {
  console.log(board);
  try { compareBoard(board); } catch (e) { if (!/could not load/.test(e.message)) throw e; console.log(`  skipped: ${e.message}`); }
}
console.log(`\n${checks} checks, ${fails} differences`);
process.exit(fails ? 1 : 0);
