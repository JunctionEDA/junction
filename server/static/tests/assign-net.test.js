// assign-net.test.js — Route > Assign Net by Clicking (web/domains/pcb/tools/pcb-tools/assign-net.ts): what takes a
// net, the (net …) written in the board's own form (zones keep net_name), and the interactive tool (net from the
// selection or a click, then a click per item, Escape to stop).
// Run: node server/static/tests/assign-net.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, pcb = globalThis.CollabTools.pcb, A = P.assignNet;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); } }
const head = (v) => `(kicad_pcb (version ${v}) (generator "pcbnew") (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))`;
const codeBoard = (body) => K.parseDoc(`${head(20240108)} (net 0 "") (net 1 "GND") (net 2 "VCC") ${body})`, "kicad_pcb");
const nameBoard = (body) => K.parseDoc(`${head(20260728)} ${body})`, "kicad_pcb");
const netAtom = (doc, id) => K.kid(doc.items.get(id).node, "net").slice(1);
const apply = (doc, ch) => { for (const c of ch) K.applyChange(doc, c, 1e6); };

console.log("assign net");
test("tracks, vias, zones and copper shapes take a net; silkscreen, footprints and rule areas do not", () => {
  const doc = codeBoard(`(segment (start 0 0) (end 5 0) (width 0.2) (layer "F.Cu") (net 1) (uuid "t"))
    (via (at 1 1) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 0) (uuid "v"))
    (gr_rect (start 0 0) (end 1 1) (stroke (width 0.1) (type solid)) (fill no) (layer "F.Cu") (uuid "cu"))
    (gr_rect (start 0 0) (end 1 1) (stroke (width 0.1) (type solid)) (fill no) (layer "F.SilkS") (uuid "silk"))`);
  assert.ok(A.takesNet(doc.items.get("t"))); assert.ok(A.takesNet(doc.items.get("v"))); assert.ok(A.takesNet(doc.items.get("cu")));
  assert.ok(!A.takesNet(doc.items.get("silk")));
});
test("a code-style board gets (net <code>); a by-name board gets (net \"name\")", () => {
  const d1 = codeBoard(`(via (at 1 1) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 0) (uuid "v"))`);
  apply(d1, A.assignNetChanges(d1, ["v"], A.boardNetByName(d1, "VCC"))); assert.deepEqual(netAtom(d1, "v"), [2]);
  const d2 = nameBoard(`(segment (start 0 0) (end 5 0) (width 0.2) (layer "F.Cu") (net "GND") (uuid "a")) (segment (start 0 1) (end 5 1) (width 0.2) (layer "F.Cu") (net "SIG") (uuid "b"))`);
  apply(d2, A.assignNetChanges(d2, ["b"], A.boardNetByName(d2, "GND"))); assert.deepEqual(netAtom(d2, "b"), ["GND"]);
  assert.equal(A.boardNetByName(d2, "NOPE"), null);
});
test("an item written by hand gets its net in the board's form: (net \"GND\") on a numbered board, a zone's net_name", () => {
  const doc = codeBoard("");
  const z = A.normalizeNet(doc, K.parse(`(zone (net "VCC") (layer "F.Cu") (uuid "z") (polygon (pts (xy 0 0) (xy 5 0) (xy 5 5))))`));
  assert.deepEqual(K.kid(z.node, "net").slice(1), [2]); assert.equal(K.str(K.kid(z.node, "net_name")[1]), "VCC");
  const z2 = A.normalizeNet(doc, K.parse(`(zone (net 0) (net_name "GND") (layer "F.Cu") (uuid "z2") (polygon (pts (xy 0 0) (xy 5 0) (xy 5 5))))`));
  assert.deepEqual(K.kid(z2.node, "net").slice(1), [1]);
  const t = A.normalizeNet(doc, K.parse(`(segment (start 0 0) (end 1 0) (width 0.2) (layer "F.Cu") (net "GND") (uuid "t"))`));
  assert.deepEqual(K.kid(t.node, "net").slice(1), [1]);
  assert.ok(A.normalizeNet(doc, K.parse(`(segment (start 0 0) (end 1 0) (width 0.2) (layer "F.Cu") (net "NOPE") (uuid "t"))`)).error);
  const nb = nameBoard(`(segment (start 0 0) (end 5 0) (width 0.2) (layer "F.Cu") (net "GND") (uuid "a"))`);
  const z3 = A.normalizeNet(nb, K.parse(`(zone (net 0) (net_name "GND") (layer "F.Cu") (uuid "z3") (polygon (pts (xy 0 0) (xy 5 0) (xy 5 5))))`));
  assert.deepEqual(K.kid(z3.node, "net").slice(1), ["GND"]);
  const silk = K.parse(`(gr_line (start 0 0) (end 1 0) (layer "F.SilkS") (uuid "s"))`); assert.equal(A.normalizeNet(nb, silk).node, silk);
});
test("a zone keeps its net_name in step; an item already on the net is skipped", () => {
  const doc = codeBoard(`(zone (net 1) (net_name "GND") (layer "F.Cu") (uuid "z") (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.2) (fill (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy 0 0) (xy 5 0) (xy 5 5))))`);
  apply(doc, A.assignNetChanges(doc, ["z"], A.boardNetByName(doc, "VCC")));
  assert.deepEqual(netAtom(doc, "z"), [2]); assert.equal(K.str(K.kid(doc.items.get("z").node, "net_name")[1]), "VCC");
  assert.equal(A.assignNetChanges(doc, ["z"], A.boardNetByName(doc, "VCC")).length, 0);
});
test("the tool: the selection's net, then one undo step per clicked item, Escape stops", () => {
  const doc = codeBoard(`(segment (start 0 0) (end 5 0) (width 0.2) (layer "F.Cu") (net 1) (uuid "src"))
    (segment (start 0 3) (end 5 3) (width 0.2) (layer "F.Cu") (net 2) (uuid "a")) (via (at 10 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 0) (uuid "v"))`);
  const labels = []; let tool = "select";
  const ctx = { K, doc, IU: 1e6, isSch: false, zoom: 1, pxPerMm: 20, gridPitch: 0.5, snapOn: true, selected: null, items: [], viewOnly: false, live: true, selection: new Set(), cursor: [0, 0], activeLayer: "F.Cu",
    snap: (p) => p, worldMm: () => [0, 0], requestRender() {}, applyLocal() {}, setSelected() {}, setSelection(l) { ctx.selection = new Set(l); }, setHighlight() {},
    commit(changes, label) { labels.push(label); for (const c of changes) K.applyChange(doc, c, 1e6); pcb.onDocChanged(ctx); }, toast() {}, setTool(t) { tool = t; pcb.onActivate(t, ctx); } };
  pcb.onDocChanged(ctx); pcb.onActivate("select", ctx);
  P.state.sel = new Set(["src"]);
  P.runAction("assignNetTool", ctx);
  assert.equal(tool, "pickitem"); assert.ok(P.state.pick && /GND/.test(P.state.pick.prompt));
  P.state.pick.done(doc.items.get("a"), [2, 3]); assert.deepEqual(netAtom(doc, "a"), [1]);
  assert.ok(P.state.pick, "still picking"); P.state.pick.done(doc.items.get("v"), [10, 10]); assert.deepEqual(netAtom(doc, "v"), [1]);
  assert.deepEqual(labels, ["Assign Net GND", "Assign Net GND"]);
  P.state.pick.done(null); assert.equal(P.state.assignNet, null);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
