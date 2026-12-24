// smart-guides.test.js — Figma-style smart guides (web/domains/pcb/tools/smart-guides.ts): the solver (pins / pads,
// edges, centres, courtyards, equal spacing, distance readouts, the accept hook), the one-shot align / distribute
// offsets, and the moves of the board editor (pads line up, Shift turns it off) and the schematic editor (pins line
// up and never leave the 1.27 mm grid).
// Run: node server/static/tests/smart-guides.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, pcb = globalThis.CollabTools.pcb, G = P.smartGuides;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); } }
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg || ""} ${a} vs ${b}`);

console.log("smart guides: solver");
test("edges: a left edge within range snaps onto the other box's left edge, with a guide through both", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 5] }]);
  const r = g.solve({ box: [0, 20, 6, 24] }, { raw: [0.3, 0], fallback: [0.5, 0], threshold: 0.5 });
  assert.deepEqual(r.snapped, [true, false]); close(r.delta[0], 0); close(r.delta[1], 0, "y keeps the fallback");
  const l = r.lines.find((x) => x.axis === "x" && Math.abs(x.at) < 1e-9); assert.ok(l, "a vertical guide at x = 0");
  assert.ok(l.from <= 0 && l.to >= 24, "it spans both boxes");
});
test("out of range: the fallback (grid) offset is kept and nothing is drawn", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 5] }]);
  const r = g.solve({ box: [0, 20, 6, 24] }, { raw: [3, 0], fallback: [3.25, 0], threshold: 0.5 });
  assert.deepEqual(r.snapped, [false, false]); close(r.delta[0], 3.25); assert.equal(r.lines.length, 0);
});
test("centres line up with centres; the nearest match wins", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 5] }]);
  const r = g.solve({ box: [0, 20, 4, 24] }, { raw: [3.1, 0], fallback: [3.1, 0], threshold: 0.5 });
  close(r.delta[0], 3, "box centre 2 + 3 = 5 = target centre"); assert.equal(r.how[0], "center");
});
test("points: pads / pins line up with other pads / pins, not with edges", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 2], points: [[3.3, 1], [7.7, 1]] }], { edges: false, centers: false });
  const r = g.solve({ box: [0, 10, 2, 12], points: [[1, 11]] }, { raw: [6.6, 0], fallback: [6.6, 0], threshold: 0.3 });
  close(r.delta[0], 6.7, "the moving pad lands on x = 7.7"); assert.equal(r.how[0], "point");
  const l = r.lines.find((x) => x.axis === "x"); assert.equal(l.kind, "point"); assert.equal(l.marks.length, 2, "a cross on both points");
});
test("courtyards: courtyard edges line up (board)", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 4, 2], courtyard: [-0.5, -0.5, 4.5, 2.5] }], { edges: false, centers: false });
  const r = g.solve({ box: [0, 10, 2, 12], courtyard: [-0.25, 9.75, 2.25, 12.25] }, { raw: [-0.1, 0], fallback: [0, 0], threshold: 0.3 });
  close(r.delta[0], -0.25); assert.equal(r.how[0], "courtyard");
});
test("equal spacing: centred between two neighbours, both gaps measured", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 2, 2] }, { id: "b", box: [10, 0, 12, 2] }], { edges: false, centers: false });
  const r = g.solve({ box: [0, 0, 2, 2] }, { raw: [4.8, 0], fallback: [4.8, 0], threshold: 0.5 });
  close(r.delta[0], 5, "gaps of 3 and 3"); assert.equal(r.how[0], "spacing");
  const gaps = r.gaps.filter((x) => x.kind === "spacing"); assert.equal(gaps.length, 2); for (const x of gaps) close(x.value, 3);
});
test("equal spacing: the gap after the last neighbour copies the row's gap", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 2, 2] }, { id: "b", box: [5, 0, 7, 2] }], { edges: false, centers: false });
  const r = g.solve({ box: [0, 0, 2, 2] }, { raw: [9.8, 0], fallback: [9.8, 0], threshold: 0.5 });
  close(r.delta[0], 10, "gap 3 after b"); assert.ok(r.gaps.filter((x) => Math.abs(x.value - 3) < 1e-6).length >= 2, "the copied gap and the original");
});
test("distances: the gap to an aligned neighbour is measured", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 5] }]);
  const r = g.solve({ box: [0, 20, 6, 24] }, { raw: [0.2, 0], fallback: [0, 0], threshold: 0.5 });
  const d = r.gaps.find((x) => x.kind === "distance"); assert.ok(d); close(d.value, 15);
  const off = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 5] }], { distances: false }).solve({ box: [0, 20, 6, 24] }, { raw: [0.2, 0], fallback: [0, 0], threshold: 0.5 });
  assert.equal(off.gaps.length, 0);
});
test("accept: a refused offset is skipped for the next match", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0.1, 0, 10, 5] }, { id: "b", box: [-0.3, 30, 4, 34] }], { centers: false });
  const r = g.solve({ box: [0, 20, 6, 24] }, { raw: [0, 0], fallback: [0, 0], threshold: 0.5, accept: (ax, off) => Math.abs(off - 0.1) > 1e-6 });
  close(r.delta[0], -0.3);
});
test("disabled: nothing", () => {
  const r = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 5] }], { enabled: false }).solve({ box: [0, 20, 6, 24] }, { raw: [0.2, 0], fallback: [0, 0], threshold: 0.5 });
  assert.deepEqual(r.snapped, [false, false]);
});
test("alignOffsets: left / centre / pins / distribute", () => {
  const items = [{ id: "a", box: [0, 0, 4, 2], points: [[1, 1]] }, { id: "b", box: [3, 5, 5, 7], points: [[4.2, 6]] }, { id: "c", box: [20, 10, 22, 12] }];
  assert.deepEqual(G.alignOffsets(items, "left").get("b"), [-3, 0]);
  assert.deepEqual(G.alignOffsets(items, "center_y").get("b"), [0, -5]);
  const p = G.alignOffsets(items.slice(0, 2), "pins_x").get("b"); close(p[0], -3.2);
  const d = G.alignOffsets([{ id: "a", box: [0, 0, 2, 2] }, { id: "b", box: [3, 0, 5, 2] }, { id: "c", box: [10, 0, 12, 2] }], "distribute_x");
  assert.deepEqual(d.get("b"), [2, 0], "gaps 3 and 3");
});

console.log("smart guides: board move");
const FP = (id, ref, at, pads) => `(footprint "T:R" (layer "F.Cu") (uuid "${id}") (at ${at})
    (property "Reference" "${ref}" (at 0 -3 0) (layer "F.SilkS") (uuid "${id}ref"))
    (fp_rect (start -2 -1) (end 2 1) (stroke (width 0.05) (type default)) (fill no) (layer "F.CrtYd") (uuid "${id}cy"))
    ${pads.map((p, i) => `(pad "${i + 1}" smd rect (at ${p}) (size 0.6 0.6) (layers "F.Cu") (uuid "${id}p${i}"))`).join(" ")})`;
const board = (body) => K.parseDoc(`(kicad_pcb (version 20260728) (generator "pcbnew") (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (39 "F.CrtYd" user) (25 "Edge.Cuts" user)) ${body})`, "kicad_pcb");
function fakeCtx(doc) {
  const ctx = {
    K, doc, IU: 1e6, isSch: false, zoom: 1, pxPerMm: 20, gridPitch: 0.5, snapOn: true, selected: null, items: [], viewOnly: false, live: true, selection: new Set(), cursor: [0, 0], activeLayer: "F.Cu",
    snap: (p) => p.map((v) => Math.round(v / 0.5) * 0.5), worldMm: () => [0, 0], requestRender() {}, applyLocal() {}, setSelected() {}, setSelection(l) { ctx.selection = new Set(l); }, setHighlight() {},
    commit(changes) { for (const c of changes) K.applyChange(doc, c, 1e6); pcb.onDocChanged(ctx); }, toast() {}, setTool(t) { pcb.onActivate(t, ctx); },
  };
  pcb.onDocChanged(ctx); pcb.onActivate("select", ctx); return ctx;
}
const at = (doc, id) => K.atOf(doc.items.get(id).node).slice(0, 2);
function moveFp(ctx, id, to, mods) {
  P.state.sel = new Set([id]); ctx.selection = new Set([id]);
  pcb.moveFromReference(ctx, [id], at(ctx.doc, id));
  P.selectMoveTo(ctx, to, mods || { shiftKey: false, ctrlKey: false, metaKey: false });
  const smart = P.state.move && P.state.move.smart; P.finishSelectMove(ctx, true); return smart;
}
test("a footprint's pad lines up with another footprint's pad off the grid", () => {
  P.state.smartGuides = { enabled: true, edges: false, centers: false, courtyard: false, spacing: false };
  const doc2 = board(FP("A", "R1", "10.13 10", ["-1 0", "1 0"]) + FP("B", "R2", "20 20", ["-1 0", "1 0"])); const ctx2 = fakeCtx(doc2);
  const s2 = moveFp(ctx2, "B", [10.1, 20]);   // grid gives 10.0; A's pads are at 9.13 / 11.13, B's at x-1 / x+1: 10.13 lines both up
  assert.ok(s2 && s2.snapped[0], "a guide held x"); close(at(doc2, "B")[0], 10.13, "pads line up"); close(at(doc2, "B")[1], 20, "y on the grid");
});
test("Shift: no guides, the grid alone", () => {
  P.state.smartGuides = { enabled: true };
  const doc = board(FP("A", "R1", "10.13 10", ["-1 0", "1 0"]) + FP("B", "R2", "20 20", ["-1 0", "1 0"])); const ctx = fakeCtx(doc);
  const s = moveFp(ctx, "B", [10.1, 20], { shiftKey: true, ctrlKey: false, metaKey: false });
  assert.ok(!s); close(at(doc, "B")[0], 10);
});
test("off until the preferences turn it on (the KiCad parity tests move without it)", () => {
  P.state.smartGuides = null;
  const doc = board(FP("A", "R1", "10.13 10", ["-1 0", "1 0"]) + FP("B", "R2", "20 20", ["-1 0", "1 0"])); const ctx = fakeCtx(doc);
  moveFp(ctx, "B", [10.1, 20]); close(at(doc, "B")[0], 10);
});
test("the board outline's edge guides a footprint", () => {
  P.state.smartGuides = { enabled: true, points: false, courtyard: false, centers: false };
  const doc = board(`(gr_rect (start 0.13 0) (end 40 30) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))` + FP("B", "R2", "20 20", ["-1 0", "1 0"])); const ctx = fakeCtx(doc);
  moveFp(ctx, "B", [2.0, 20]);   // the footprint box (pads and courtyard) starts 2 left of its origin
  close(at(doc, "B")[0], 2.13, "left edge on the outline");
});
test("multi-select: the selection's box lines up", () => {
  P.state.smartGuides = { enabled: true, points: false, courtyard: false, centers: false, spacing: false };
  const doc = board(FP("A", "R1", "10.13 40", ["-1 0", "1 0"]) + FP("B", "R2", "20 20", ["-1 0", "1 0"]) + FP("C", "R3", "30 20", ["-1 0", "1 0"])); const ctx = fakeCtx(doc);
  P.state.sel = new Set(["B", "C"]); ctx.selection = new Set(["B", "C"]);
  pcb.moveFromReference(ctx, ["B", "C"], [20, 20]);
  P.selectMoveTo(ctx, [10.1, 20], { shiftKey: false, ctrlKey: false, metaKey: false }); P.finishSelectMove(ctx, true);
  close(at(doc, "B")[0], 10.13); close(at(doc, "C")[0], 20.13, "C moved with it");
});

console.log("smart guides: schematic move");
require(path.join(__dirname, "..", "sch-tools.js"));
const sch = globalThis.CollabTools.sch, _ = sch._;
const LIB = `(lib_symbols (symbol "Device:R" (pin_numbers (hide yes)) (pin_names (offset 0)) (exclude_from_sim no) (in_bom yes) (on_board yes)
      (property "Reference" "R" (at 2.032 0 90) (effects (font (size 1.27 1.27)))) (property "Value" "R" (at 0 0 90) (effects (font (size 1.27 1.27))))
      (symbol "R_0_1" (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none))))
      (symbol "R_1_1" (pin passive line (at 0 3.81 270) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27))))))))`;
const R = (id, x, y) => `(symbol (lib_id "Device:R") (at ${x} ${y} 0) (unit 1) (exclude_from_sim no) (in_bom yes) (on_board yes) (dnp no) (uuid "${id}")
    (property "Reference" "${id}" (at ${x + 2} ${y} 0) (effects (font (size 1.27 1.27)))) (property "Value" "10k" (at ${x + 2} ${y + 2} 0) (effects (font (size 1.27 1.27))))
    (pin "1" (uuid "${id}p1")) (pin "2" (uuid "${id}p2")) (instances (project "t" (path "/root" (reference "${id}") (unit 1)))))`;
const RECT = (id, a, b) => `(rectangle (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (stroke (width 0) (type default)) (fill (type none)) (uuid "${id}"))`;
function openSch(body) {
  const doc = K.parseDoc('(kicad_sch (version 20250114) (generator "t") (uuid "root") (paper "A4") ' + LIB + " " + body + ")");
  const c = { K, doc, IU: 1e4, isSch: true, zoom: 1, pxPerMm: 4, gridPitch: 1.27, snapOn: true, selected: null, items: [], viewOnly: false, live: true, stage: null,
    snap: (mm) => [K.snap(mm[0], 1.27), K.snap(mm[1], 1.27)], selection: new Set(), cursor: null, setSelected() {}, setSelection() {},
    commit(changes) { for (const ch of changes) K.applyChange(doc, ch, 1e4); }, requestRender() {}, toast() {}, setTool(t) { sch.onActivate(t, c); } };
  sch.onDocChanged(c); sch.state.sel = null; sch.state.selEnds = null; sch.setDragMode(c, "move");
  return { doc, c };
}
const sat = (doc, id) => K.kid(doc.items.get(id).node, "at").slice(1, 3).map(Number);
test("schematic: a symbol's pins line up with another symbol's pins, on the grid", () => {
  sch.state.smartGuides = { enabled: true, edges: false, centers: false, spacing: false };
  const { doc, c } = openSch(R("R1", 25.4, 50.8) + R("R2", 76.2, 101.6));
  assert.ok(_.beginDrag(c, doc.items.get("R2"), [76.2, 101.6], true)); _.moveDrag(c, [26.0, 80.01], {});
  assert.ok(sch.state.drag.smart && sch.state.drag.smart.snapped[0], "a pin guide holds x"); _.endDrag(c, true);
  assert.deepEqual(sat(doc, "R2"), [25.4, 80.01]);
});
test("schematic: an off-grid edge is refused, the pins stay on the 1.27 mm grid", () => {
  sch.state.smartGuides = { enabled: true, points: false, centers: false, spacing: false };
  const { doc, c } = openSch(RECT("box", [30.1, 10], [60, 20]) + R("R2", 76.2, 101.6));
  // R2's body left edge is 1.016 + 0.127 left of its pins: lining it up with x = 30.1 would put the pins off the grid
  assert.ok(_.beginDrag(c, doc.items.get("R2"), [76.2, 101.6], true)); _.moveDrag(c, [31.2, 80.01], {}); _.endDrag(c, true);
  const x = sat(doc, "R2")[0]; assert.ok(Math.abs(x / 1.27 - Math.round(x / 1.27)) < 1e-6, "pin x " + x + " on grid");
});

console.log("smart guides: the Figma write-up");
test("the snap distance is 8 screen px by default (Figma's), whatever the zoom", () => {
  assert.equal(G.SMART_GUIDE_DEFAULTS.thresholdPx, 8); assert.equal(G.smartGuideSettings({}).thresholdPx, 8);
});
test("geometry: a shape's corner lines up with another shape's corner, not with a box edge", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 10], vertices: [[3.3, 7]] }], { edges: false, centers: false });
  const r = g.solve({ box: [0, 20, 2, 22], vertices: [[1, 20]] }, { raw: [2.2, 0], fallback: [2.2, 0], threshold: 0.3 });
  close(r.delta[0], 2.3); assert.equal(r.how[0], "vertex"); assert.equal(r.lines[0].marks.length, 2);
  const off = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 10], vertices: [[3.3, 7]] }], { edges: false, centers: false, geometry: false });
  assert.ok(!off.solve({ box: [0, 20, 2, 22], vertices: [[1, 20]] }, { raw: [2.2, 0], fallback: [2.2, 0], threshold: 0.3 }).snapped[0], "geometry off");
});
test("a dragged handle (edit point) lines up with edges, centres, pins and corners alike", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 4], points: [[13, 2]] }]);
  const r = g.solve({ box: [0, 0, 0, 0], handle: [0, 0] }, { raw: [9.9, 20], fallback: [10, 20], threshold: 0.3 });
  close(r.delta[0], 10, "onto the right edge"); assert.equal(r.how[0], "edge");
  const p = g.solve({ box: [0, 0, 0, 0], handle: [0, 0] }, { raw: [12.8, 30], fallback: [13, 30], threshold: 0.3 });
  close(p.delta[0], 13, "onto the pin"); assert.equal(p.gaps.length, 0, "no distance labels for a handle");
});
test("an axis-locked move snaps along its free axis only", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 5] }]);
  const r = g.solve({ box: [0, 20, 6, 24] }, { raw: [0.3, 0.2], fallback: [0.3, 0.2], threshold: 0.5, only: 1 });
  assert.equal(r.snapped[0], false); close(r.delta[0], 0.3, "x keeps the fallback");
});
test("debug: show all candidates lists every box and point in view, even when nothing snaps", () => {
  const g = new G.SmartGuides([{ id: "a", box: [0, 0, 10, 5], points: [[1, 1]], vertices: [[2, 2]] }], { showCandidates: true });
  const r = g.solve({ box: [50, 50, 52, 52] }, { raw: [0, 0], fallback: [0, 0], threshold: 0.5 });
  assert.ok(r.candidates); assert.equal(r.candidates.boxes.length, 1); assert.equal(r.candidates.points.length, 2);
});
test("distribute by left edges, by centres and align as a group", () => {
  const items = [{ id: "a", box: [0, 0, 2, 2] }, { id: "b", box: [3, 0, 9, 2] }, { id: "c", box: [10, 0, 11, 2] }];
  const l = G.alignOffsets(items, "distribute_left"); close(l.get("b")[0], 2, "left edges 0, 5, 10");
  const r = G.alignOffsets(items, "distribute_right"); close(r.get("b")[0], -2.5, "right edges 2, 6.5, 11");
  const gr = G.alignOffsets(items, "group_right", null, [0, 0, 20, 20]); close(gr.get("a")[0], 9); close(gr.get("c")[0], 9, "all move together");
  const gc = G.alignOffsets(items, "group_center_y", null, [0, 0, 20, 20]); close(gc.get("b")[1], 9);
});
test("board: Distribute Left Edges and Align Selection to Board Right", () => {
  const doc = board(`(gr_rect (start 0 0) (end 60 40) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))` + FP("A", "R1", "10 10", ["-1 0", "1 0"]) + FP("B", "R2", "17 10", ["-1 0", "1 0"]) + FP("C", "R3", "30 10", ["-1 0", "1 0"]));
  const ctx = fakeCtx(doc);
  ctx.commit(P.alignModeChanges(doc, ["A", "B", "C"], "distribute_left")); close(at(doc, "B")[0], 20);
  ctx.commit(P.alignModeChanges(doc, ["A", "B", "C"], "group_right")); close(at(doc, "C")[0], 58, "right edge (pads + courtyard, 2 right of the origin) on the outline"); close(at(doc, "A")[0], 38);
});
test("board: a measurement between two footprints is an orthogonal dimension across the gap", () => {
  const doc = board(FP("A", "R1", "10 10", ["-1 0", "1 0"]) + FP("B", "R2", "20 10", ["-1 0", "1 0"]));
  const n = P.measureBetweenNode(doc, ["A", "B"], "Cmts.User"); assert.ok(n);
  assert.equal(K.str(K.kid(n, "type")[1]), "orthogonal");
  const pts = K.kids(K.kid(n, "pts"), "xy"); close(K.num(pts[0][1]), 12.025); close(K.num(pts[1][1]), 17.975, "from A's right edge to B's left edge");
});
test("board: an edit-point drag lines up with the box edges around it", () => {
  P.state.smartGuides = { enabled: true };
  const doc = board(FP("A", "R1", "10.13 10", ["-1 0", "1 0"])); const ctx = fakeCtx(doc);
  const p = P.smartMove.smartPointFrame(ctx, "none", [12.2, 30], [12, 30], {});
  close(p[0], 12.155, "the handle onto A's right edge (courtyard and its line)"); P.state.smartPoint = null;
});
test("midpoints: a part centres between two vias in a row, and the halves are measured", () => {
  const g = new G.SmartGuides([{ id: "v1", box: [9.7, 19.7, 10.3, 20.3], points: [[10, 20]] }, { id: "v2", box: [15.7, 19.7, 16.3, 20.3], points: [[16, 20]] }], { edges: false, spacing: false });
  const r = g.solve({ box: [0, 0, 2, 1] }, { raw: [11.8, 14], fallback: [11.8, 14], threshold: 0.4 });   // centre 12.8 -> 13
  assert.equal(r.how[0], "midpoint"); close(r.delta[0], 12);
  assert.equal(r.gaps.length, 2); close(r.gaps[0].value, 3); close(r.gaps[1].value, 3);
  const off = new G.SmartGuides([{ id: "v1", box: [9.7, 19.7, 10.3, 20.3], points: [[10, 20]] }, { id: "v2", box: [15.7, 19.7, 16.3, 20.3], points: [[16, 20]] }], { edges: false, spacing: false, midpoints: false });
  assert.notEqual(off.solve({ box: [0, 0, 2, 1] }, { raw: [11.8, 14], fallback: [11.8, 14], threshold: 0.4 }).how[0], "midpoint");
});
test("midpoints: two points that are not in a row give no midpoint", () => {
  const g = new G.SmartGuides([{ id: "v1", box: [9.7, 19.7, 10.3, 20.3], points: [[10, 20]] }, { id: "v2", box: [15.7, 24.7, 16.3, 25.3], points: [[16, 25]] }], { edges: false, spacing: false, centers: false });
  assert.ok(!g.solve({ box: [0, 0, 2, 1] }, { raw: [11.8, 14], fallback: [11.8, 14], threshold: 0.4 }).snapped[0]);
});
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
