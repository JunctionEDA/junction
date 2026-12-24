// snap-inference.test.js — KiCad parity of the snap inference (libs/snap/snap_inference.cpp SNAP_INFERENCE_PROVIDER,
// snap_manifold.h, snap_resolver.cpp's solve over circle / arc manifolds) and its wiring in PCB_GRID_HELPER::ResolveSnap
// (angle branches, a point edit's fixed leg and stationary points, tangent / normal contacts, alignment and equal
// spacing with their dimension brackets, the preference defaults) and SHAPE_ELLIPSE's intersections.
// Run: node server/static/tests/snap-inference.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, pcb = globalThis.CollabTools.pcb;
const R = P.snapResolver, I = P.snapInference, G = P.snapGeom, GH = P.gridHelper;
const IU = 1e6, mm = (v) => Math.round(v * IU);

let passed = 0, failed = 0;
function test(name, fn) {
  try { P.state.snapItem = null; P.state.snapInference = null; GH.clearSnapFeedback(); GH.setAngleRestriction(null, 0); GH.setPointEditProfile(false); GH.setStationarySelfGeometry([], []); GH.setSuppressedSnapSubtypes([]); fn(); passed++; console.log("  ok   " + name); }
  catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); }
}
const near = (a, b, tol, msg) => assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) <= tol, `${msg || ""} ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
function fakeCtx(doc) {
  const ctx = {
    K, doc, IU, isSch: false, zoom: 1, pxPerMm: 10, gridPitch: 0.25, snapOn: false, selected: null, items: [], viewOnly: false, live: true, selection: new Set(), cursor: [0, 0], activeLayer: "F.Cu",
    snap: (p) => p.map((v) => Math.round(v / 0.25) * 0.25), worldMm: () => [0, 0], requestRender() {}, applyLocal() {}, setSelected() {}, setSelection() {}, setHighlight() {},
    commit() {}, toast() {}, setTool(t) { pcb.onActivate(t, ctx); },
  };
  pcb.onDocChanged(ctx); pcb.onActivate("select", ctx); P.state.snapAllLayers = true;
  return ctx;
}
const boardOf = (body) => K.parseDoc(`(kicad_pcb (version 20260728) (generator "pcbnew") (layers (0 "F.Cu" signal) (40 "Dwgs.User" user)) ${body})`, "kicad_pcb");
const rect = (id, x1, y1, x2, y2) => `(gr_rect (start ${x1} ${y1}) (end ${x2} ${y2}) (stroke (width 0.1) (type solid)) (fill no) (layer "Dwgs.User") (uuid "${id}"))`;

test("SNAP_INFERENCE_SETTINGS defaults: object geometry and construction on, tangent / normal and alignment off", () => {
  const s = GH.snapInferenceSettings();
  assert.deepEqual([s.objectGeometry, s.constructionExtensions, s.tangentNormal, s.alignmentDistribution], [true, true, false, false]);
});

test("CollectTangentNormal: both tangents and both normals from the fixed leg, each with its snap line guide", () => {
  const p = new I.SnapInferenceProvider();
  p.addPath({ id: R.snapId("ITEM_GEOMETRY", "c1", 5, 0), geometry: { t: "circle", c: [0, 0], r: mm(10) } });
  const ctx = { profile: "POINT_EDIT", sourcePoint: [mm(5), mm(8.6)], stationarySourceLeg: [mm(20), 0], stationarySelfFeatures: [], movingFeatures: [] };
  const c = p.collectTangentNormal(ctx, mm(30), true, true);
  const tan = c.filter((x) => x.relation === "TANGENT"), nor = c.filter((x) => x.relation === "NORMAL");
  assert.equal(tan.length, 2); assert.equal(nor.length, 2);
  near(tan[0].origin, [mm(5), mm(8.660254)], 2, "tangent point: r^2 / d along the leg, r sqrt(d^2 - r^2) / d across");
  near(nor[0].origin, [mm(10), 0], 1); near(nor[1].origin, [mm(-10), 0], 1);
  assert.deepEqual(tan[0].guides[0].start, [mm(20), 0]); assert.equal(tan[0].guides[0].style, "SNAP_LINE");
  assert.equal(tan[0].subtype, "TANGENT_NORMAL");
  // only within the radius of the source
  assert.equal(p.collectTangentNormal(ctx, mm(1), true, false).length, 1);
});

test("CollectObjectGeometry: points on the paths and the crossings of two of them", () => {
  const p = new I.SnapInferenceProvider();
  p.addPath({ id: R.snapId("ITEM_GEOMETRY", "a", 6, 0), geometry: { t: "seg", a: [0, 0], b: [mm(30), mm(30)] } });
  p.addPath({ id: R.snapId("ITEM_GEOMETRY", "b", 6, 0), geometry: { t: "seg", a: [mm(5), mm(15)], b: [mm(25), mm(-5)] } });
  const c = p.collectObjectGeometry({ profile: "PICKER", sourcePoint: [mm(10.4), mm(10.1)] }, mm(2));
  const x = c.find((q) => q.subtype === "INTERSECTION"); assert.ok(x, "the crossing"); assert.deepEqual(x.origin, [mm(10), mm(10)]);
  assert.equal(c.filter((q) => q.subtype === "FINITE_MANIFOLD").length, 2);
});

test("CollectAlignment and CollectEqualSpacing: the edges line up, the gap is matched with two dimension brackets", () => {
  const p = new I.SnapInferenceProvider();
  p.addBounds({ id: R.snapId("ITEM_GEOMETRY", "A"), bounds: [0, 0, mm(10), mm(10)], parent: "board" });
  p.addBounds({ id: R.snapId("ITEM_GEOMETRY", "B"), bounds: [mm(30), 0, mm(40), mm(10)], parent: "board" });
  const ctx = { profile: "RIGID_PLACEMENT", sourcePoint: [mm(20.3), mm(5.2)], movingReferencePoint: [mm(55), mm(5)], movingBounds: [mm(50), 0, mm(60), mm(10)] };
  const al = p.collectAlignment(ctx, mm(1));
  assert.ok(al.some((c) => c.relation === "BBOX_ALIGNMENT" && c.origin[1] === mm(5)), "top on top: the source's y back to 5");
  const eq = p.collectEqualSpacing(ctx, mm(1));
  const mid = eq.find((c) => c.id.startsWith("EQUAL_GAP_X")); assert.ok(mid, "the middle of the gap");
  assert.equal(mid.origin[0], mm(20)); assert.equal(mid.guides.length, 2);
  assert.ok(mid.guides.every((g) => g.style === "DIMENSION_BRACKET"));
  assert.deepEqual(mid.guides.map((g) => [g.start[0], g.end[0]]), [[mm(10), mm(15)], [mm(25), mm(30)]]);
});

test("SNAP_RESOLVER::solve: a circle manifold with a line, and two circles", () => {
  const ctx = { sourcePoint: [mm(9), mm(1)] };
  let r = R.resolveSnap([R.circleCandidate("c", R.TIER.OBJECT, "FINITE_MANIFOLD", { center: [0, 0], radius: mm(10) }, 0.1),
    R.lineCandidate("l", R.TIER.OBJECT, "FINITE_MANIFOLD", [0, 0], [1, 0], 0.2)], ctx);
  near(r.position, [mm(10), 0], 2, "the crossing nearest the source");
  r = R.resolveSnap([R.circleCandidate("c1", R.TIER.OBJECT, "FINITE_MANIFOLD", { center: [0, 0], radius: mm(10) }, 0.1),
    R.circleCandidate("c2", R.TIER.OBJECT, "FINITE_MANIFOLD", { center: [mm(10), 0], radius: mm(10) }, 0.2)], { sourcePoint: [mm(5), mm(9)] });
  near(r.position, [mm(5), mm(8.660254)], 2, "the upper crossing of the two circles");
  assert.equal(r.remainingDof, 0);
});

test("SHAPE_ELLIPSE intersections: with a line, rotated, and an elliptical arc", () => {
  const e = G.snapEllipse([0, 0], mm(10), mm(5), 0);
  let q = G.intersectGeom(e, { t: "line", a: [mm(-20), 0], b: [mm(20), 0] }).sort((a, b) => a[0] - b[0]);
  assert.equal(q.length, 2); near(q[0], [mm(-10), 0], 2); near(q[1], [mm(10), 0], 2);
  q = G.intersectGeom(G.snapEllipse([0, 0], mm(10), mm(5), 90), { t: "line", a: [mm(-20), 0], b: [mm(20), 0] });
  assert.ok(q.some((x) => Math.abs(x[0] - mm(5)) <= 2), "rotated: the minor axis lies along x");
  q = G.intersectGeom(G.snapEllipse([0, 0], mm(10), mm(5), 0, 0, 90), { t: "line", a: [mm(-20), 0], b: [mm(20), 0] });
  assert.equal(q.length, 1, "the arc from 0 to 90 degrees keeps one crossing");
  near(G.nearestPointOn(e, [mm(12), 0]), [mm(10), 0], 2);
});

test("ResolveSnap: the angle restriction snaps to the bracketing branch out of its origin", () => {
  const ctx = fakeCtx(boardOf(""));
  GH.setAngleRestriction([0, 0], 45);
  const s = P.snapCursor(ctx, [10, 9.6], null, {});
  near(s.p, [9.8, 9.8], 1e-5, "the 45 degree branch");
  assert.ok(s.result.accepted.some((id) => id.startsWith("ANGLE_BRANCH|")));
  assert.ok(GH.gridHelperState().retainedAngleBranch, "retainAcceptedSnaps keeps the branch");
});

test("ResolveSnap point edit: the stationary corner of the edited shape and the fixed leg", () => {
  const doc = boardOf(`(gr_line (start 20 0) (end 30 10) (stroke (width 0.1) (type solid)) (layer "Dwgs.User") (uuid "L"))`);
  const ctx = fakeCtx(doc);
  GH.setPointEditProfile(true); GH.setStationarySelfGeometry([[40, 40]], []);
  let s = P.snapCursor(ctx, [40.4, 40.2], new Set(["L"]), {});
  assert.deepEqual(s.p, [40, 40]); assert.ok(s.result.accepted[0].startsWith("SELF_POINT|"));
  // the dragged end sits under the cursor (the item follows the drag), so the far end is the fixed leg
  doc.items.get("L").node.find((n) => Array.isArray(n) && n[0] === "end").splice(1, 2, 20.9, 0.6);
  s = P.snapCursor(ctx, [20.5, 0.3], new Set(["L"]), {});
  assert.deepEqual(s.p, [20, 0], "the fixed leg (the far end from the dragged one)");
  assert.ok(s.result.accepted[0].startsWith("SELF_ENDPOINT|"));
});

test("ResolveSnap tangent / normal: dragging a line's end onto the tangent of a circle, with its guide", () => {
  const doc = boardOf(`(gr_circle (center 0 0) (end 10 0) (stroke (width 0.1) (type solid)) (fill no) (layer "Dwgs.User") (uuid "C"))
    (gr_line (start 20 0) (end 6 9) (stroke (width 0.1) (type solid)) (layer "Dwgs.User") (uuid "L"))`);
  const ctx = fakeCtx(doc); GH.setPointEditProfile(true);
  let s = P.snapCursor(ctx, [5.3, 8.4], new Set(["L"]), {});
  assert.ok(!s.result.accepted.some((id) => id.startsWith("TANGENT|")), "off by default");
  P.state.snapInference = { tangentNormal: true }; P.state.snapItem = null;
  s = P.snapCursor(ctx, [5.3, 8.4], new Set(["L"]), {});
  near(s.p, [5, 8.660254], 2e-6, "the tangent point"); assert.ok(s.result.accepted[0].startsWith("TANGENT|"));
  assert.equal(s.result.guides[0].style, "SNAP_LINE");
});

test("ResolveSnap alignment and distribution: a moved rectangle centred in the gap, brackets drawn, cleared after", () => {
  const doc = boardOf(rect("A", 0, 0, 10, 10) + rect("B", 30, 0, 40, 10) + rect("M", 50, 0, 60, 10));
  const ctx = fakeCtx(doc);
  let s = P.snapCursor(ctx, [20.3, 5.2], new Set(["M"]), {}, null, null, [55, 5]);
  assert.deepEqual(s.p, [20.3, 5.2], "off by default: the cursor");
  P.state.snapInference = { alignmentDistribution: true }; P.state.snapItem = null;
  s = P.snapCursor(ctx, [20.3, 5.2], new Set(["M"]), {}, null, null, [55, 5]);
  near(s.p, [20, 5], 1e-6, "x in the middle of the gap, y with the tops lined up");
  const br = GH.gridHelperState().dimensionBrackets; assert.equal(br.length, 2, "the two equal gaps");
  GH.clearSnapFeedback(); assert.equal(GH.gridHelperState().dimensionBrackets.length, 0);
});

test("suppressed subtypes: Trim's frame drops the crossings", () => {
  const doc = boardOf(`(gr_line (start 0 0) (end 30 30) (stroke (width 0.1) (type solid)) (layer "Dwgs.User") (uuid "d1"))
    (gr_line (start 5 15) (end 25 -5) (stroke (width 0.1) (type solid)) (layer "Dwgs.User") (uuid "d2"))`);
  const ctx = fakeCtx(doc); ctx.pxPerMm = 20;
  GH.setSuppressedSnapSubtypes(["INTERSECTION", "CONSTRUCTED_POINT"]);
  const s = P.snapCursor(ctx, [10.4, 10.1], null, {});
  assert.notDeepEqual(s.p, [10, 10]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
