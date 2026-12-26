// Node test for sketch entities that follow the model (Use / Project, Intersection, Silhouette, Pierce:
// sketch/follow.ts), on the real OpenCascade kernel and the real constraint solver: a projected entity is
// worked out again from its source on every rebuild, the rest of the sketch is solved round it, features built
// on the sketch follow, a lost source is reported on the feature, old pinned copies stay as they are, and a
// board's outline is followed like any other edge.
// Run: node server/static/tests/sketch-follow.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { K, boot, pt, rect, sketch, extrude } = require("./sketch-kit.js");

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
const status = (r) => r.features.map((f) => f.status + (f.message ? ": " + f.message : ""));
const vol = (k, engine, id) => k.volume(engine.state.bodies.find((b) => b.id === id).shape);
const topEdge = (s) => ({ kind: "edge", body: "e1", name: `edge(e1:end:ra|e1:side:r${s})` });
/** an entity that follows a source, as an assistant writes it: a point until the first rebuild draws it */
const follow = (from, o = {}) => ({ type: "point", x: 0, y: 0, projected: true, from, ...o });
const plane = (id, o) => ({ id, type: "plane", name: id, suppressed: false, params: { method: "offset", ref: { kind: "face", body: "e1", name: "e1:end:ra" }, distance: 5, flip: false, points: [], faces: [], axis: null, angle: 45, curve: null, position: 0, cylinder: null, ...o } });
const block = (w, h = 20) => [sketch("s1", rect(0, 0, w, h, "r")), extrude("e1", "s1")];
const P = (data, id) => { const e = data.entities[id]; return [e.x, e.y]; };

async function engineWithSolver() {
  const k = await boot();
  K.setSolverLoader(K.loadSolver);
  return { k, engine: new K.RegenEngine(k, K.FEATURES) };
}

test("the top edges of a block projected onto an offset plane: the sketch, a hole dimensioned from them and the extrude follow the block's width", async () => {
  const { k, engine } = await engineWithSolver();
  // a circle 6 from the right edge and 5 from the front edge, Ø4
  const constraints = {
    d1: { type: "distance", refs: [{ entity: "ci", at: "center" }, { entity: "ub" }], value: 6 }, d2: { type: "distance", refs: [{ entity: "ci", at: "center" }, { entity: "ua" }], value: 5 }, d3: { type: "diameter", refs: [{ entity: "ci" }], value: 4 },
  };
  let s2 = sketch("s2", { ua: follow(topEdge("a")), ub: follow(topEdge("b")), uc: follow(topEdge("c")), ud: follow(topEdge("d")), cc: pt(34, 5), ci: { type: "circle", center: "cc", r: 2 } }, { kind: "datum", feature: "pl" }, constraints);
  const feats = (w) => [...block(w), plane("pl"), s2, extrude("e2", "s2", { depth: 3 })];
  let r = await engine.regenerate(feats(40), 5);
  assert.deepEqual(status(r), ["ok", "ok", "ok", "ok", "ok"]);
  let d = engine.state.sketches.s2.data;
  // each point became the line its edge is, under the same id, on the plane 5 above the block
  assert.equal(d.entities.ub.type, "line"); assert.equal(d.entities.ub.projected, true); assert.equal(d.entities.ub.pending, undefined);
  assert.deepEqual([P(d, d.entities.ub.a), P(d, d.entities.ub.b)].sort(), [[40, 0], [40, 20]]);
  near(engine.state.sketches.s2.frame.origin[2], 15);
  near(vol(k, engine, "e2"), (40 * 20 - Math.PI * 4) * 3);
  assert.ok(engine.state.bodies.find((b) => b.id === "e2").topo.faces.some((f) => f.name === "e2:side:ub"), "the side is named after the projected entity");
  // the document catches up (the sketcher stores what the kernel answers when the sketch is opened): from there on
  s2 = { ...s2, params: { ...s2.params, sketch: d } };
  for (const w of [70, 25, 300]) {
    r = await engine.regenerate(feats(w), 5);
    assert.deepEqual(status(r), ["ok", "ok", "ok", "ok", "ok"], `width ${w}`);
    d = engine.state.sketches.s2.data;
    assert.deepEqual([P(d, d.entities.ub.a), P(d, d.entities.ub.b)].sort((p, q) => p[1] - q[1]), [[w, 0], [w, 20]]);
    // the hole stays 6 inside the right edge (not 6 outside it): solved round what moved, on the side it was on
    near(d.entities.cc.x, w - 6, 1e-7); near(d.entities.cc.y, 5, 1e-7); near(d.entities.ci.r, 2, 1e-7);
    near(vol(k, engine, "e2"), (w * 20 - Math.PI * 4) * 3);
    assert.ok(engine.state.bodies.find((b) => b.id === "e2").topo.faces.some((f) => f.name === "e2:side:ub"));
  }
  // the page is sent the sketch as the model made it
  const view = r.sketches.find((s) => s.featureId === "s2");
  assert.equal(view.regions.length, 1);
  assert.ok(view.curves.some((c) => c.entity === "ub"));
});

test("the sketch-follow service answers what the rebuild does, for the sketcher to store", async () => {
  const { k, engine } = await engineWithSolver();
  const stale = { version: 1, entities: { ub: { type: "line", a: "p", b: "q", projected: true, from: topEdge("b") }, p: pt(40, 0), q: pt(40, 20), m: pt(40, 10) }, constraints: { k1: { type: "midpoint", refs: [{ entity: "m" }, { entity: "ub" }] } } };
  await engine.regenerate([...block(55, 30), sketch("s2", stale.entities, { kind: "plane", plane: "top" }, stale.constraints)], 3);
  const svc = K.SERVICES.find((s) => s.name === "sketch-follow");
  const ctx = { oc: k.oc, k, state: engine.state, before: (id) => engine.before(id), fail: (m) => new Error(m) };
  const a = await svc.run(ctx, { data: stale, frame: engine.state.sketches.s2.frame, feature: "s2" });
  assert.equal(a.changed, true); assert.deepEqual(a.lost, []); assert.equal(a.unsolved, false);
  assert.deepEqual([P(a.data, "p"), P(a.data, "q")].sort((x, y) => x[1] - y[1]), [[55, 0], [55, 30]]);
  near(a.data.entities.m.x, 55, 1e-7); near(a.data.entities.m.y, 15, 1e-7);   // the midpoint went with the line
  assert.deepEqual(engine.state.sketches.s2.data.entities, a.data.entities);
  // asked again with the answer, nothing has changed
  const again = await svc.run(ctx, { data: a.data, frame: engine.state.sketches.s2.frame, feature: "s2" });
  assert.equal(again.changed, false); assert.equal(again.data, a.data);
});

test("a source that is gone: the feature says so and keeps the entity where it was; one never drawn is taken out", async () => {
  const { engine } = await engineWithSolver();
  const ents = { ub: { type: "line", a: "p", b: "q", projected: true, from: topEdge("b") }, p: pt(40, 0), q: pt(40, 20), ghost: follow({ kind: "edge", body: "e1", name: "edge(no|such)" }, { pending: true }) };
  const r = await engine.regenerate([sketch("s1", { c: pt(0, 0), ra: { type: "circle", center: "c", r: 10 } }), extrude("e1", "s1"), sketch("s2", ents)], 3);
  assert.equal(r.features[2].status, "warning");
  assert.match(r.features[2].message, /line ub lost what it is projected from: the edge it was taken from no longer exists/);
  assert.match(r.features[2].message, /projected entity ghost lost/);
  const d = engine.state.sketches.s2.data;
  assert.deepEqual([P(d, "p"), P(d, "q")], [[40, 0], [40, 20]]);
  assert.equal(d.entities.ghost, undefined, "a point at the origin would be a hole position");
});

test("an old pinned copy (from, held by a fix, not projected) stays where it was drawn", async () => {
  const { engine } = await engineWithSolver();
  const ents = { l: { type: "line", a: "p", b: "q", from: topEdge("b") }, p: pt(40, 0), q: pt(40, 20) };
  const r = await engine.regenerate([...block(90), sketch("s2", ents, undefined, { k1: { type: "fix", refs: [{ entity: "l" }] } })], 3);
  assert.deepEqual(status(r), ["ok", "ok", "ok"]);
  assert.deepEqual(engine.state.sketches.s2.data.entities, ents);
});

test("what an edge is on the plane: a rim is a circle, or a line seen edge-on; a vertex is a point; a curve that changes kind keeps its id", async () => {
  const { engine } = await engineWithSolver();
  const cyl = [sketch("s1", { c: pt(10, 5), ra: { type: "circle", center: "c", r: 4 } }), extrude("e1", "s1", { depth: 12 })];
  await engine.regenerate(cyl, 2);
  const rim = { kind: "edge", body: "e1", name: engine.state.bodies[0].topo.edges.find((e) => /e1:end/.test(e.name)).name };
  const vertex = { kind: "vertex", body: "e1", name: engine.state.bodies[0].topo.vertices[0].name };
  let r = await engine.regenerate([...cyl, sketch("top", { u: follow(rim), v: follow(vertex) }), sketch("front", { u: follow(rim) }, { kind: "plane", plane: "front" })], 4);
  assert.deepEqual(status(r), ["ok", "ok", "ok", "ok"]);
  const top = engine.state.sketches.top.data, front = engine.state.sketches.front.data;
  assert.equal(top.entities.u.type, "circle"); near(top.entities.u.r, 4); assert.deepEqual(P(top, top.entities.u.center), [10, 5]);
  assert.equal(top.entities.v.type, "point"); near(Math.hypot(top.entities.v.x - 10, top.entities.v.y - 5), 4);
  assert.equal(front.entities.u.type, "line");
  const ends = [P(front, front.entities.u.a), P(front, front.entities.u.b)].sort((a, b) => a[0] - b[0]);
  near(ends[0][0], 6); near(ends[1][0], 14); near(ends[0][1], 12); near(ends[1][1], 12);
  // the same entity when the model changes so that its kind does: the id stays, the curve is replaced
  const stored = { ...top.entities };
  const F = K.follow, entities = { ...stored };
  const moved = F.placeCurve(entities, "u", { type: "ellipse", c: [10, 5], m: [14, 5], minor: 2, from: rim });
  assert.equal(moved, true);
  assert.equal(entities.u.type, "ellipse"); assert.equal(entities.u.center, stored.u.center); assert.equal(entities.u.projected, true); assert.deepEqual(entities.u.from, rim);
  assert.deepEqual(P({ entities }, entities.u.major), [14, 5]);
  // and back to a circle: the point the ellipse needed and the circle does not is gone
  F.placeCurve(entities, "u", { type: "circle", c: [10, 5], r: 4, from: rim });
  assert.deepEqual(Object.keys(entities).sort(), Object.keys(stored).sort());
});

test("Intersection, Silhouette and Pierce follow too", async () => {
  const { k, engine } = await engineWithSolver();
  // a block 40 x 20 x 10 and a plane through it, 4 behind the front plane: the cut is its 40 x 10 section
  const cutPlane = { id: "pl", type: "plane", name: "pl", suppressed: false, params: { method: "offset", ref: { kind: "plane", plane: "front" }, distance: 4, flip: true, points: [], faces: [], axis: null, angle: 45, curve: null, position: 0, cylinder: null } };
  const body = { kind: "face", body: "e1", name: "" };
  const cut = { c0: follow(body), c1: follow(body, { part: 1 }), c2: follow(body, { part: 2 }), c3: follow(body, { part: 3 }) };
  const feats = (w) => [...block(w), cutPlane, sketch("s2", cut, { kind: "datum", feature: "pl" }), extrude("e2", "s2", { depth: 2 })];
  let r = await engine.regenerate(feats(40), 5);
  assert.deepEqual(status(r), ["ok", "ok", "ok", "ok", "ok"]);
  assert.ok(Object.keys(cut).every((id) => engine.state.sketches.s2.data.entities[id].type === "line"));
  near(vol(k, engine, "e2"), 40 * 10 * 2);
  r = await engine.regenerate(feats(64), 5);
  assert.deepEqual(status(r), ["ok", "ok", "ok", "ok", "ok"]);
  near(vol(k, engine, "e2"), 64 * 10 * 2);

  // a cylinder standing on the top plane, seen from the front: two lines a diameter apart, as tall as it is
  const cyl = (rad) => [sketch("s1", { c: pt(10, 5), ra: { type: "circle", center: "c", r: rad } }), extrude("e1", "s1", { depth: 12 })];
  const wall = { kind: "face", body: "e1", name: "e1:side:ra" };
  const sil = sketch("s2", { a: follow(wall, { via: "silhouette" }), b: follow(wall, { via: "silhouette", part: 1 }) }, { kind: "plane", plane: "front" });
  for (const rad of [4, 7]) {
    r = await engine.regenerate([...cyl(rad), sil], 3);
    assert.deepEqual(status(r), ["ok", "ok", "ok"]);
    const d = engine.state.sketches.s2.data;
    const xs = ["a", "b"].map((id) => { const e = d.entities[id]; assert.equal(e.type, "line"); near(Math.abs(P(d, e.a)[1] - P(d, e.b)[1]), 12); near(P(d, e.a)[0], P(d, e.b)[0]); return P(d, e.a)[0]; }).sort((x, y) => x - y);
    near(xs[0], 10 - rad); near(xs[1], 10 + rad);
  }

  // a point held where an upright edge of the block passes through a plane above its base
  const upright = { kind: "edge", body: "e1", name: "edge(e1:side:ra|e1:side:rb)" };
  const mid = { id: "pl", type: "plane", name: "pl", suppressed: false, params: { method: "offset", ref: { kind: "plane", plane: "top" }, distance: 5, flip: false, points: [], faces: [], axis: null, angle: 45, curve: null, position: 0, cylinder: null } };
  const pierced = (stored) => sketch("s2", stored || { p: pt(1, 1), q: pt(3, 1), l: { type: "line", a: "p", b: "q" } }, { kind: "datum", feature: "pl" },
    { k1: { type: "pierce", refs: [{ entity: "p" }], from: upright, projected: true }, d1: { type: "distance", refs: [{ entity: "l" }], value: 2 }, h: { type: "horizontal", refs: [{ entity: "l" }] } });
  r = await engine.regenerate([...block(40), mid, pierced()], 4);
  assert.deepEqual(status(r), ["ok", "ok", "ok", "ok"]);
  let d = engine.state.sketches.s2.data;
  assert.deepEqual(P(d, "p"), [40, 0]); near(Math.abs(d.entities.q.x - 40), 2, 1e-7); near(d.entities.q.y, 0, 1e-7);
  near(d.constraints.k1.x, 40); near(d.constraints.k1.y, 0);
  r = await engine.regenerate([...block(52), mid, pierced(d.entities)], 4);
  d = engine.state.sketches.s2.data;
  assert.deepEqual(P(d, "p"), [52, 0]); near(Math.abs(d.entities.q.x - 52), 2, 1e-7);
  // a block too short to reach the plane: the pierce says so
  r = await engine.regenerate([sketch("s1", rect(0, 0, 40, 20, "r")), extrude("e1", "s1", { depth: 3 }), mid, pierced(d.entities)], 4);
  assert.equal(r.features[3].status, "warning"); assert.match(r.features[3].message, /pierce k1 lost the edge it follows/);
});

test("a board's outline, projected, follows the board", async () => {
  const { k, engine } = await engineWithSolver();
  const seg = (n, a, b) => ({ n, k: "l", a, b });
  const snapshot = (w) => ({ v: 1, thickness: 1.6, fallback: false, open: 0, skippedHoles: 0, holes: [], parts: [], outlines: [{ outer: [seg("e1", [100, 50], [100 + w, 50]), seg("e2", [100 + w, 50], [100 + w, 90]), seg("e3", [100 + w, 90], [100, 90]), seg("e4", [100, 90], [100, 50])], cuts: [] }] });
  const board = (w) => ({ id: "b1", type: "board-reference", name: "Board 1", suppressed: false, params: { board: "doc-1", plane: { kind: "plane", plane: "top" }, x: 0, y: 0, z: 0, angle: 0, flip: false, origin: [100, 50], minHole: 1.5, minHeight: 1.5, $board: snapshot(w) } });
  let r = await engine.regenerate([board(60)], 1);
  assert.deepEqual(status(r), ["ok"]);
  const lam = engine.state.bodies.find((b) => b.id === "b1:board");
  assert.ok(lam && lam.reference);
  // the edges round the laminate's lower face (the one on the plane, z = 0)
  const low = lam.topo.edges.filter((e) => k.withScope(() => k.sub(e.shape, "vertex").every((v) => Math.abs(k.vertexPoint(v)[2]) < 1e-9)));
  assert.equal(low.length, 4);
  const ents = {}; low.forEach((e, i) => { ents["u" + i] = follow({ kind: "edge", body: "b1:board", name: e.name }); });
  const feats = (w) => [board(w), sketch("s2", ents), extrude("e2", "s2", { depth: 2, flip: true })];
  for (const w of [60, 85]) {
    r = await engine.regenerate(feats(w), 3);
    assert.deepEqual(status(r), ["ok", "ok", "ok"], `board ${w} wide`);
    near(vol(k, engine, "e2"), w * 40 * 2);
  }
});
