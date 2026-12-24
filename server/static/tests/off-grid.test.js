// off-grid.test.js — Edit > Align to Grid and Inspect > Off-Grid Items (web/domains/pcb/tools/pcb-tools/off-grid.ts):
// what the finder lists (footprints, vias, track ends not on a pad or via), Fix moving shared track ends together,
// and the board action on a selection.
// Run: node server/static/tests/off-grid.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, pcb = globalThis.CollabTools.pcb, OG = P.offGrid;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); } }
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg || ""} ${a} vs ${b}`);

const FP = (id, ref, at, pads) => `(footprint "T:R" (layer "F.Cu") (uuid "${id}") (at ${at})
    (property "Reference" "${ref}" (at 0 -3 0) (layer "F.SilkS") (uuid "${id}ref"))
    ${pads.map((p, i) => `(pad "${i + 1}" smd rect (at ${p}) (size 0.6 0.6) (layers "F.Cu") (net 1 "N") (uuid "${id}p${i}"))`).join(" ")})`;
const SEG = (id, a, b) => `(segment (start ${a}) (end ${b}) (width 0.2) (layer "F.Cu") (net 1) (uuid "${id}"))`;
const VIA = (id, at) => `(via (at ${at}) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (uuid "${id}"))`;
const board = (body) => K.parseDoc(`(kicad_pcb (version 20260728) (generator "pcbnew") (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (25 "Edge.Cuts" user)) (net 0 "") (net 1 "N") ${body})`, "kicad_pcb");
const at = (doc, id) => K.atOf(doc.items.get(id).node).slice(0, 2);
const ptOf = (doc, id, key) => { const c = K.kid(doc.items.get(id).node, key); return [K.num(c[1]), K.num(c[2])]; };
const apply = (doc, ch) => { for (const c of ch) K.applyChange(doc, c, 1e6); };

console.log("off-grid finder");
test("lists a footprint and a via off the grid, not the ones on it", () => {
  const doc = board(FP("A", "R1", "10.13 10", ["-1 0"]) + FP("B", "R2", "20 20", ["-1 0"]) + VIA("v1", "5.02 5") + VIA("v2", "6 6"));
  const r = OG.offGridReport(doc, { grid: 0.5 });
  assert.deepEqual(r.rows.map((x) => x.id), ["A", "v1"]);
  close(r.rows[0].dx, -0.13, "R1 is 0.13 right of the grid line");
});
test("a track end on a pad or a via is not listed; a free off-grid end is, once for a shared point", () => {
  const doc = board(FP("A", "R1", "10.13 10", ["-1 0"]) + SEG("s1", "9.13 10", "12.07 10") + SEG("s2", "12.07 10", "12.07 14") + VIA("v", "12.07 14"));
  const r = OG.offGridReport(doc, { grid: 0.5, footprints: false, vias: false });
  assert.equal(r.rows.length, 1, JSON.stringify(r.rows)); assert.equal(r.rows[0].kind, "track_end"); close(r.rows[0].x, 12.07);
});
test("the tolerance and the grid origin are honoured", () => {
  const doc = board(FP("A", "R1", "10.0004 10", ["-1 0"]));
  assert.equal(OG.offGridReport(doc, { grid: 0.5 }).rows.length, 0, "0.0004 mm is within the default 0.001 tolerance");
  assert.equal(OG.offGridReport(doc, { grid: 0.5, tolerance: 0.0001 }).rows.length, 1);
  const d2 = board(FP("A", "R1", "10.1 10.1", ["-1 0"]));
  assert.equal(OG.offGridReport(d2, { grid: 0.5, origin: [0.1, 0.1] }).rows.length, 0, "on the grid counted from (0.1, 0.1)");
});
test("Fix moves the footprint and the shared track end together; the track keeps its other end", () => {
  const doc = board(FP("A", "R1", "10.13 10", ["-1 0"]) + SEG("s1", "8 8", "12.07 10") + SEG("s2", "12.07 10", "15 10"));
  const r = OG.offGridReport(doc, { grid: 0.5 });
  apply(doc, OG.fixOffGridChanges(doc, r.rows, { grid: 0.5 }));
  assert.deepEqual(at(doc, "A"), [10, 10]);
  assert.deepEqual(ptOf(doc, "s1", "end"), [12, 10]); assert.deepEqual(ptOf(doc, "s2", "start"), [12, 10], "still meet");
  assert.deepEqual(ptOf(doc, "s1", "start"), [8, 8]); assert.deepEqual(ptOf(doc, "s2", "end"), [15, 10]);
  assert.equal(OG.offGridReport(doc, { grid: 0.5 }).rows.length, 0);
});

console.log("Align to Grid");
test("selected footprints and tracks go onto the grid; tracks point by point", () => {
  const doc = board(FP("A", "R1", "10.13 9.8", ["-1 0"]) + SEG("s1", "1.1 1.1", "3.3 1.1"));
  apply(doc, OG.alignToGridChanges(doc, ["A", "s1"], { grid: [0.5, 0.25] }));
  assert.deepEqual(at(doc, "A"), [10, 9.75]); assert.deepEqual(ptOf(doc, "s1", "start"), [1, 1]); assert.deepEqual(ptOf(doc, "s1", "end"), [3.5, 1]);
});
test("the board action uses the editor's grid and makes one undo step", () => {
  const doc = board(FP("A", "R1", "10.13 10", ["-1 0"]) + FP("B", "R2", "20.4 20", ["-1 0"]));
  const labels = [];
  const ctx = { K, doc, IU: 1e6, isSch: false, zoom: 1, pxPerMm: 20, gridPitch: 0.5, gridPitchY: 0.5, snapOn: true, selected: null, items: [], viewOnly: false, live: true, selection: new Set(), cursor: [0, 0], activeLayer: "F.Cu",
    snap: (p) => p, worldMm: () => [0, 0], requestRender() {}, applyLocal() {}, setSelected() {}, setSelection(l) { ctx.selection = new Set(l); }, setHighlight() {},
    commit(changes, label) { labels.push(label); for (const c of changes) K.applyChange(doc, c, 1e6); pcb.onDocChanged(ctx); }, toast() {}, setTool(t) { pcb.onActivate(t, ctx); } };
  pcb.onDocChanged(ctx); pcb.onActivate("select", ctx);
  P.state.sel = new Set(["A", "B"]); ctx.selection = new Set(["A", "B"]);
  P.runAction("alignToGrid", ctx);
  assert.deepEqual(at(doc, "A"), [10, 10]); assert.deepEqual(at(doc, "B"), [20.5, 20]); assert.deepEqual(labels, ["Align to Grid"]);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
