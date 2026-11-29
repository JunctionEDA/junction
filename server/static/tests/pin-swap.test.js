// pin-swap.test.js — swap groups and Optimize Pin and Gate Swaps (pcb-tools/pin-swap.ts): the field's grammar, the
// swap group rule on Swap Pad Nets, the assignment (shortest connections, no crossings), gates, routed pads kept,
// and the commit.
// Run: node server/static/tests/pin-swap.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, pcb = globalThis.CollabTools.pcb;
const IU = 1e6, S = P.pinSwap;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); } }
const HEAD = `(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (25 "Edge.Cuts" user))`;
const board = (body) => K.parseDoc(`${HEAD}\n${body}\n)`, "kicad_pcb");
const PAD = (num, x, y, net) => `(pad "${num}" smd rect (at ${x} ${y}) (size 0.6 0.6) (layers "F.Cu") ${net ? `(net "${net}")` : ""} (uuid "p${num}-${x}-${y}"))`;
const FP = (id, ref, x, y, pads, extra = "") => `(footprint "Lib:U" (layer "F.Cu") (uuid "${id}") (at ${x} ${y})
    (property "Reference" "${ref}" (at 0 -2 0) (layer "F.SilkS") (uuid "${id}-r") (effects (font (size 1 1) (thickness 0.15))))
    ${extra} ${pads})`;
const GROUPS = (t) => `(property "Swap Groups" "${t}" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "sg-${Math.random().toString(36).slice(2)}") (effects (font (size 1 1) (thickness 0.15))))`;
const netsOf = (doc, id) => K.kids(doc.items.get(id).node, "pad").map((p) => { const n = K.kid(p, "net"); return n ? K.str(n[n.length - 1]) : ""; });
const commit = (doc, r) => { for (const c of r.changes) K.applyChange(doc, c, IU); };
const segsCross = (a, b, c, d) => { const o = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])); return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0; };

test("the field's grammar: names, ranges with prefixes, separators, and its problems", () => {
  const r = S.parseSwapGroups("IO: 1-4, 7; ADC: PA0-PA2\nRest: 9 10");
  assert.deepEqual(r.groups, [{ name: "IO", pins: ["1", "2", "3", "4", "7"] }, { name: "ADC", pins: ["PA0", "PA1", "PA2"] }, { name: "Rest", pins: ["9", "10"] }]);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(S.parseSwapGroups("5-3").groups, [{ name: "Group 1", pins: ["5", "4", "3"] }], "a range may run down; a group without a name is numbered");
  const bad = S.parseSwapGroups("A: 1, 2; B: 2, 3; C: 4");
  assert.deepEqual(bad.groups.map((g) => g.pins), [["1", "2"], ["3"]].filter((p) => p.length >= 2));
  assert.ok(bad.errors.some((e) => /Pin 2 is in both "A" and "B"/.test(e)));
  assert.ok(bad.errors.some((e) => /Group "C" has fewer than two pins/.test(e)));
});

test("Swap Pad Nets keeps to the footprint's swap groups; without the field it is KiCad's free swap", () => {
  const doc = board(FP("u1", "U1", 0, 0, PAD("1", 0, 0, "A") + PAD("2", 1, 0, "B") + PAD("3", 2, 0, "C"), GROUPS("IO: 1, 2")));
  assert.equal(P.swapNets.swapPadNetsPlan(doc, ["u1#0", "u1#1"]).label, "Swap Pad Nets");
  const refused = P.swapNets.swapPadNetsPlan(doc, ["u1#0", "u1#2"]);
  assert.match(refused.error, /U1: pads 1, 3 are not in one swap group \(1 in "IO", 3 in no swap group\)/);
  const free = board(FP("u1", "U1", 0, 0, PAD("1", 0, 0, "A") + PAD("2", 1, 0, "B") + PAD("3", 2, 0, "C")));
  assert.equal(P.swapNets.swapPadNetsPlan(free, ["u1#0", "u1#2"]).label, "Swap Pad Nets");
});

test("the assignment is the shortest one, and its connections no longer cross", () => {
  // U1's pins 1..4 on a row at y=0; the parts they go to sit above in the opposite order
  const pads = PAD("1", 0, 0, "N1") + PAD("2", 2, 0, "N2") + PAD("3", 4, 0, "N3") + PAD("4", 6, 0, "N4") + PAD("5", 8, 0, "GND");
  const others = [["r1", "N1", 6], ["r2", "N2", 4], ["r3", "N3", 2], ["r4", "N4", 0]].map(([id, n, x]) => FP(id, id.toUpperCase(), x, -10, PAD("1", 0, 0, n))).join("\n");
  const doc = board(FP("u1", "U1", 0, 0, pads, GROUPS("IO: 1-4")) + "\n" + others);
  const r = S.optimizeSwaps(doc, {});
  assert.ok(r.after < r.before - 1, `${r.before} -> ${r.after}`);
  assert.equal(r.moves.length, 4);
  commit(doc, S.optimizeSwapsChanges(doc, r));
  assert.deepEqual(netsOf(doc, "u1"), ["N4", "N3", "N2", "N1", "GND"], "each pin takes the net of the part straight above it; GND, outside the group, stays");
  // no two connections cross
  const seg = (n) => { const u = P.padsOf(doc.items.get("u1")).find((p) => p.net.name === n); const t = { N1: [6, -10], N2: [4, -10], N3: [2, -10], N4: [0, -10] }[n]; return [[u.x, u.y], t]; };
  const all = ["N1", "N2", "N3", "N4"].map(seg);
  for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) assert.ok(!segsCross(all[i][0], all[i][1], all[j][0], all[j][1]), `connections ${i} and ${j} cross`);
  assert.equal(S.optimizeSwaps(doc, {}).moves.length, 0, "already the best: nothing to do");
});

test("a routed pin keeps its net; the others still move among themselves", () => {
  const pads = PAD("1", 0, 0, "N1") + PAD("2", 2, 0, "N2") + PAD("3", 4, 0, "N3");
  const others = [["r1", "N1", 4], ["r2", "N2", 2], ["r3", "N3", 0]].map(([id, n, x]) => FP(id, id.toUpperCase(), x, -10, PAD("1", 0, 0, n))).join("\n");
  const doc = board(FP("u1", "U1", 0, 0, pads, GROUPS("IO: 1-3")) + "\n" + others + `\n(segment (start 2 0) (end 2 -10) (width 0.2) (layer "F.Cu") (net "N2") (uuid "t2"))`);
  const r = S.optimizeSwaps(doc, {});
  assert.deepEqual(r.summary[0].skipped, ["2"]);
  commit(doc, S.optimizeSwapsChanges(doc, r));
  assert.deepEqual(netsOf(doc, "u1"), ["N3", "N2", "N1"]);
});

test("gates: units of the same pin count trade nets as a whole when that is shorter", () => {
  const units = `(units (unit (name "A") (pins "1" "2")) (unit (name "B") (pins "3" "4")) (unit (name "C") (pins "5" "6" "7")))`;
  const pads = PAD("1", 0, 0, "A1") + PAD("2", 0, 1, "A2") + PAD("3", 10, 0, "B1") + PAD("4", 10, 1, "B2") + PAD("5", 5, 5, "V") + PAD("6", 6, 5, "G") + PAD("7", 7, 5, "X");
  // unit A's nets go to the right, unit B's to the left
  const others = [["r1", "A1", 20, 0], ["r2", "A2", 20, 1], ["r3", "B1", -10, 0], ["r4", "B2", -10, 1]].map(([id, n, x, y]) => FP(id, id.toUpperCase(), x, y, PAD("1", 0, 0, n))).join("\n");
  const doc = board(FP("u1", "U1", 0, 0, pads, units) + "\n" + others);
  const r = S.optimizeSwaps(doc, { pins: false });
  assert.equal(r.summary.length, 1); assert.equal(r.summary[0].kind, "gates");
  commit(doc, S.optimizeSwapsChanges(doc, r));
  assert.deepEqual(netsOf(doc, "u1"), ["B1", "B2", "A1", "A2", "V", "G", "X"]);
  assert.equal(S.optimizeSwaps(doc, { gates: false }).moves.length, 0, "no swap groups: no pin moves");
});

test("the Hungarian assignment is optimal on a random matrix", () => {
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let n = 1; n <= 6; n++) {
    const c = Array.from({ length: n }, () => Array.from({ length: n }, () => Math.round(rnd() * 100)));
    const a = S.assign(c), got = a.reduce((s, j, i) => s + c[i][j], 0);
    let best = Infinity; const perm = (p, used) => { if (p.length === n) { best = Math.min(best, p.reduce((s, j, i) => s + c[i][j], 0)); return; } for (let j = 0; j < n; j++) if (!used[j]) { used[j] = true; perm([...p, j], used); used[j] = false; } };
    perm([], []); assert.equal(got, best, `n=${n}`); assert.equal(new Set(a).size, n);
  }
});

test("problems in a footprint's field are listed", () => {
  const doc = board(FP("u1", "U1", 0, 0, PAD("1", 0, 0, "A") + PAD("2", 1, 0, "B"), GROUPS("IO: 1, 2, 9; X: 2")));
  const p = S.swapGroupProblems(doc).map((x) => x.message);
  assert.ok(p.some((m) => /names pads the footprint does not have \(9\)/.test(m)), p.join("\n"));
  assert.ok(p.some((m) => /Pin 2 is in both/.test(m)));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
