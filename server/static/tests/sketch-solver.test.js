// Node test for the sketch constraint solver (web/domains/mechanical/sketch/solver): the real PlaneGCS build
// runs here, as it does in the page.  Each constraint type, dimensions, conflicts, degrees of freedom, dragging.
// Run: node server/static/tests/sketch-solver.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./sketch-load");

const L = load("domains/mechanical/sketch/solver/load.ts");
const R = load("domains/mechanical/sketch/refs.ts");

const pt = (x, y) => ({ type: "point", x, y });
const sketch = (entities, constraints = {}) => ({ version: 1, entities, constraints });
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} is not ${b}`);
const P = (r, id) => [r.data.entities[id].x, r.data.entities[id].y];

/** A rough quadrilateral: p1..p4 and l1..l4 round it, counter-clockwise from the lower left. */
const quad = () => ({
  p1: pt(1, 2), p2: pt(38, 3), p3: pt(41, 22), p4: pt(-2, 19),
  l1: { type: "line", a: "p1", b: "p2" }, l2: { type: "line", a: "p2", b: "p3" }, l3: { type: "line", a: "p3", b: "p4" }, l4: { type: "line", a: "p4", b: "p1" },
});
const rectConstraints = () => ({
  h1: { type: "horizontal", refs: [{ entity: "l1" }] }, v2: { type: "vertical", refs: [{ entity: "l2" }] },
  h3: { type: "horizontal", refs: [{ entity: "l3" }] }, v4: { type: "vertical", refs: [{ entity: "l4" }] },
});

test("a rectangle: horizontal and vertical, then dimensions and the origin make it fully constrained", async () => {
  const s = await L.loadSolver();
  let r = s.solve(sketch(quad(), rectConstraints()));
  assert.ok(r.ok);
  assert.equal(r.dof, 4);
  near(P(r, "p1")[1], P(r, "p2")[1]); near(P(r, "p2")[0], P(r, "p3")[0]); near(P(r, "p3")[1], P(r, "p4")[1]); near(P(r, "p4")[0], P(r, "p1")[0]);

  const k = { ...rectConstraints(),
    w: { type: "distance", refs: [{ entity: "l1" }], value: 60 },
    h: { type: "distance", refs: [{ entity: "p1" }, { entity: "p4" }], value: 25, axis: "y" },
    o: { type: "coincident", refs: [{ entity: "p1" }, { entity: "$origin" }] } };
  r = s.solve(sketch(quad(), k));
  assert.ok(r.ok);
  assert.equal(r.dof, 0);
  assert.deepEqual(P(r, "p1"), [0, 0]); assert.deepEqual(P(r, "p2"), [60, 0]); assert.deepEqual(P(r, "p3"), [60, 25]); assert.deepEqual(P(r, "p4"), [0, 25]);
  assert.equal(R.measure(r.data, k.w), 60);
  assert.equal(R.measure(r.data, k.h), 25);
  // every entity is settled
  assert.equal(s.defined(r.data, r.dof).size, 8);
});

test("which entities are settled when the sketch is not", async () => {
  const s = await L.loadSolver();
  const k = { ...rectConstraints(), o: { type: "coincident", refs: [{ entity: "p1" }, { entity: "$origin" }] }, w: { type: "distance", refs: [{ entity: "l1" }], value: 60 } };
  const r = s.solve(sketch(quad(), k));
  assert.equal(r.dof, 1);
  const d = s.defined(r.data, r.dof);
  assert.deepEqual(Array.from(d).sort(), ["l1", "p1", "p2"]);
});

test("conflicting and redundant constraints are named, and the sketch is left as it was", async () => {
  const s = await L.loadSolver();
  const k = { ...rectConstraints(), w: { type: "distance", refs: [{ entity: "l1" }], value: 60 }, w2: { type: "distance", refs: [{ entity: "l3" }], value: 50 } };
  const before = sketch(quad(), k);
  const r = s.solve(before);
  assert.equal(r.ok, false);
  assert.ok(r.conflicting.includes("w") && r.conflicting.includes("w2"), r.conflicting.join());
  assert.equal(r.data, before);
  const red = s.solve(sketch(quad(), { ...rectConstraints(), par: { type: "parallel", refs: [{ entity: "l1" }, { entity: "l3" }] } }));
  assert.ok(red.ok);
  assert.ok(red.redundant.length >= 1 && red.redundant.every((id) => ["par", "h1", "h3"].includes(id)), red.redundant.join());
});

test("parallel, perpendicular, equal, collinear, midpoint, symmetric", async () => {
  const s = await L.loadSolver();
  const e = { ...quad(), m: pt(15, 9), q1: pt(50, 0), q2: pt(70, 2), lq: { type: "line", a: "q1", b: "q2" } };
  const r = s.solve(sketch(e, {
    a: { type: "parallel", refs: [{ entity: "l1" }, { entity: "l3" }] },
    b: { type: "perpendicular", refs: [{ entity: "l1" }, { entity: "l2" }] },
    c: { type: "equal", refs: [{ entity: "l2" }, { entity: "l4" }] },
    d: { type: "midpoint", refs: [{ entity: "m" }, { entity: "l1" }] },
    f: { type: "collinear", refs: [{ entity: "l1" }, { entity: "lq" }] },
    g: { type: "symmetric", refs: [{ entity: "lq", at: "start" }, { entity: "lq", at: "end" }, { entity: "m" }] },
  }));
  assert.ok(r.ok);
  const v = (a, b) => { const p = P(r, a), q = P(r, b); return [q[0] - p[0], q[1] - p[1]]; };
  const cross = (u, w) => u[0] * w[1] - u[1] * w[0], dot = (u, w) => u[0] * w[0] + u[1] * w[1];
  near(cross(v("p1", "p2"), v("p3", "p4")), 0, 1e-5);
  near(dot(v("p1", "p2"), v("p2", "p3")), 0, 1e-5);
  near(Math.hypot(...v("p2", "p3")), Math.hypot(...v("p4", "p1")));
  near(P(r, "m")[0], (P(r, "p1")[0] + P(r, "p2")[0]) / 2); near(P(r, "m")[1], (P(r, "p1")[1] + P(r, "p2")[1]) / 2);
  near(cross(v("p1", "p2"), v("p1", "q1")), 0, 1e-5); near(cross(v("p1", "p2"), v("p1", "q2")), 0, 1e-5);
  near(P(r, "m")[0], (P(r, "q1")[0] + P(r, "q2")[0]) / 2); near(P(r, "m")[1], (P(r, "q1")[1] + P(r, "q2")[1]) / 2);
});

test("circles and arcs: radius, diameter, concentric, equal, point on curve, tangent", async () => {
  const s = await L.loadSolver();
  const e = {
    c1: pt(0, 0), c2: pt(30, 1), k1: { type: "circle", center: "c1", r: 5 }, k2: { type: "circle", center: "c2", r: 7 },
    a: pt(-20, 12), b: pt(40, 13), l: { type: "line", a: "a", b: "b" },
    ac: pt(60, 0), as: pt(70, 0), ae: pt(60, 10.5), arc: { type: "arc", center: "ac", start: "as", end: "ae" },
  };
  const r = s.solve(sketch(e, {
    d: { type: "diameter", refs: [{ entity: "k1" }], value: 24 },
    q: { type: "equal", refs: [{ entity: "k1" }, { entity: "k2" }] },
    t: { type: "tangent", refs: [{ entity: "l" }, { entity: "k1" }] },
    h: { type: "horizontal", refs: [{ entity: "l" }] },
    on: { type: "coincident", refs: [{ entity: "b" }, { entity: "k2" }] },
    ar: { type: "radius", refs: [{ entity: "arc" }], value: 8 },
    eq: { type: "equal", refs: [{ entity: "arc" }, { entity: "k2" }] },
  }));
  assert.equal(r.ok, false, "the arc cannot have radius 8 and equal a circle of radius 12");
  const k = {
    d: { type: "diameter", refs: [{ entity: "k1" }], value: 24 },
    q: { type: "equal", refs: [{ entity: "k1" }, { entity: "k2" }] },
    t: { type: "tangent", refs: [{ entity: "l" }, { entity: "k1" }] },
    h: { type: "horizontal", refs: [{ entity: "l" }] },
    on: { type: "coincident", refs: [{ entity: "b" }, { entity: "k2" }] },
    ar: { type: "radius", refs: [{ entity: "arc" }], value: 8 },
    cc: { type: "concentric", refs: [{ entity: "arc" }, { entity: "k2" }] },
  };
  const ok = s.solve(sketch(e, k));
  assert.ok(ok.ok);
  const E = ok.data.entities;
  near(E.k1.r, 12); near(E.k2.r, 12);
  near(Math.abs(E.a.y - E.c1.y), 12, 1e-5);
  near(Math.hypot(E.b.x - E.c2.x, E.b.y - E.c2.y), 12, 1e-5);
  near(Math.hypot(E.as.x - E.ac.x, E.as.y - E.ac.y), 8, 1e-5); near(Math.hypot(E.ae.x - E.ac.x, E.ae.y - E.ac.y), 8, 1e-5);
  near(E.ac.x, E.c2.x); near(E.ac.y, E.c2.y);
  assert.equal(R.measure(ok.data, k.d), 24);
});

test("a line and an arc that share an end stay tangent on the side they were drawn", async () => {
  const s = await L.loadSolver();
  // a line along +x that runs into an arc turning left (counter-clockwise), drawn a little off tangent
  const e = { a: pt(0, 0), b: pt(20, 0.6), c: pt(20.4, 10), en: pt(30, 10.3), l: { type: "line", a: "a", b: "b" }, arc: { type: "arc", center: "c", start: "b", end: "en" } };
  const r = s.solve(sketch(e, { t: { type: "tangent", refs: [{ entity: "l" }, { entity: "arc" }] }, f: { type: "fix", refs: [{ entity: "a" }] }, h: { type: "horizontal", refs: [{ entity: "l" }] } }));
  assert.ok(r.ok);
  const E = r.data.entities;
  near(E.b.y, 0); near(E.c.x, E.b.x, 1e-5);
  assert.ok(E.c.y > 5, "the centre stayed above the line");
  assert.ok(E.b.x > 10, "the line was not turned round");
});

test("an angle is the one at the corner, and keeps its side", async () => {
  const s = await L.loadSolver();
  const e = { o: pt(0, 0), a: pt(30, 0), b: pt(20, 18), l1: { type: "line", a: "o", b: "a" }, l2: { type: "line", a: "b", b: "o" } };
  const k = { f: { type: "fix", refs: [{ entity: "l1" }] }, ang: { type: "angle", refs: [{ entity: "l1" }, { entity: "l2" }], value: 30 }, len: { type: "distance", refs: [{ entity: "l2" }], value: 20 } };
  near(R.measure(sketch(e), k.ang), Math.atan2(18, 20) * 180 / Math.PI);
  const r = s.solve(sketch(e, k));
  assert.ok(r.ok); assert.equal(r.dof, 0);
  near(r.data.entities.b.x, 20 * Math.cos(Math.PI / 6), 1e-5); near(r.data.entities.b.y, 10, 1e-5);
});

test("dragging: a point follows the pointer as far as the constraints allow", async () => {
  const s = await L.loadSolver();
  const k = { ...rectConstraints(), o: { type: "coincident", refs: [{ entity: "p1" }, { entity: "$origin" }] }, w: { type: "distance", refs: [{ entity: "l1" }], value: 60 } };
  const start = s.solve(sketch(quad(), k)).data;
  const r = s.solve(start, { drag: [{ point: "p3", to: [90, 33] }] });
  assert.ok(r.ok);
  assert.deepEqual(P(r, "p3"), [60, 33]);   // x is held by the width, y is free
  assert.deepEqual(P(r, "p4"), [0, 33]);
  // a circle's rim drags its radius
  const c = s.solve(sketch({ c: pt(0, 0), k: { type: "circle", center: "c", r: 5 } }, { f: { type: "fix", refs: [{ entity: "c" }] } }), { drag: [{ curve: "k", radius: 9 }] });
  near(c.data.entities.k.r, 9);
  // a fixed point does not move
  const f = s.solve(sketch({ a: pt(3, 4) }, { f: { type: "fix", refs: [{ entity: "a" }] } }), { drag: [{ point: "a", to: [10, 10] }] });
  assert.deepEqual(P(f, "a"), [3, 4]);
});

test("a reference dimension, an unknown constraint and a constraint on something deleted are left out", async () => {
  const s = await L.loadSolver();
  const r = s.solve(sketch(quad(), {
    ref: { type: "distance", refs: [{ entity: "l1" }], value: 999, driving: false },
    odd: { type: "something-new", refs: [{ entity: "l1" }] },
    gone: { type: "horizontal", refs: [{ entity: "nope" }] },
  }));
  assert.ok(r.ok);
  assert.deepEqual(r.skipped.sort(), ["gone", "odd"]);
  assert.equal(r.dof, 8);
});

/** A pinned point with a circle on it, a second circle, and three loose lines a0-b0, a1-b1, a2-b2. */
const loose = (p2, c2r, ends) => {
  const e = { p1: pt(0, 0), c1: { type: "circle", center: "p1", r: 5 }, p2: pt(...p2), c2: { type: "circle", center: "p2", r: c2r } };
  ends.forEach(([ax, ay, bx, by], i) => { e["a" + i] = pt(ax, ay); e["b" + i] = pt(bx, by); e["l" + i] = { type: "line", a: "a" + i, b: "b" + i }; });
  return e;
};
const lengthOf = (r, l) => { const e = r.data.entities[l], a = P(r, e.a), b = P(r, e.b); return Math.hypot(b[0] - a[0], b[1] - a[1]); };

test("the nearest the solver gets is not a solution: the sketch fails and stays as it was", async () => {
  const s = await L.loadSolver();
  // l1 is to be both horizontal and vertical, which only a line of no length is.  The solver's first answer to
  // this moves the pinned point by 1.4 mm and leaves the circle 2.3 mm off its diameter; it used to be taken
  const before = sketch(loose([11.3, 19], 9, [[-10.6, 23.4, 18.9, -23.6], [-12, 16.2, 16.5, -9.1], [-16.7, 2.1, 11, 14.5]]), {
    k1: { type: "fix", refs: [{ entity: "p1" }] },
    k2: { type: "diameter", refs: [{ entity: "c2" }], value: 20 },
    k3: { type: "equal", refs: [{ entity: "l1" }, { entity: "l2" }] },
    k4: { type: "horizontal", refs: [{ entity: "l1" }] },
    k5: { type: "tangent", refs: [{ entity: "l2" }, { entity: "c2" }] },
    k6: { type: "vertical", refs: [{ entity: "l1" }] },
    k7: { type: "coincident", refs: [{ entity: "a2" }, { entity: "c1" }] },
  });
  const kept = JSON.stringify(before);
  const r = s.solve(before);
  assert.equal(r.ok, false);
  assert.equal(r.data, before, "the sketch that comes back is the one that went in");
  assert.equal(JSON.stringify(before), kept);
  // the two to blame are named: without either the sketch solves.  (Not the pin and the diameter, which are
  // what the solver's answer gave up.)
  assert.deepEqual(r.conflicting, ["k4", "k6"]);
});

test("lengths that make no triangle: no solution, all three dimensions named, nothing moved", async () => {
  const s = await L.loadSolver();
  const tri = sketch({ p1: pt(0, 0), p2: pt(10, 0), p3: pt(5, 8), l1: { type: "line", a: "p1", b: "p2" }, l2: { type: "line", a: "p2", b: "p3" }, l3: { type: "line", a: "p3", b: "p1" } },
    { d1: { type: "distance", refs: [{ entity: "l1" }], value: 10 }, d2: { type: "distance", refs: [{ entity: "l2" }], value: 3 }, d3: { type: "distance", refs: [{ entity: "l3" }], value: 4 } });
  const r = s.solve(tri);
  assert.equal(r.ok, false);
  assert.equal(r.data, tri);
  assert.deepEqual(r.conflicting, ["d1", "d2", "d3"]);
  // with a third side that reaches, it solves
  const fits = s.solve({ ...tri, constraints: { ...tri.constraints, d3: { ...tri.constraints.d3, value: 8 } } });
  assert.ok(fits.ok);
  near(R.measure(fits.data, tri.constraints.d2), 3); near(R.measure(fits.data, fits.data.constraints.d3), 8);
});

test("where a solution exists it is found, and it keeps the pinned point, the dimensions and every line's length", async () => {
  const s = await L.loadSolver();
  // the solver's first answer here moved the pinned point 5.9 mm and folded l0 to a point
  const k = {
    k1: { type: "fix", refs: [{ entity: "p1" }] },
    k2: { type: "concentric", refs: [{ entity: "c1" }, { entity: "c2" }] },
    k3: { type: "diameter", refs: [{ entity: "c2" }], value: 20 },
    k4: { type: "tangent", refs: [{ entity: "l2" }, { entity: "c2" }] },
    k5: { type: "tangent", refs: [{ entity: "l0" }, { entity: "c2" }] },
    k6: { type: "symmetric", refs: [{ entity: "a0" }, { entity: "b0" }, { entity: "l2" }] },
    k7: { type: "coincident", refs: [{ entity: "a2" }, { entity: "c2" }] },
  };
  const r = s.solve(sketch(loose([-22.9, -2.2], 4, [[9, -17.7, 4.3, 2.5], [22.1, 25.7, -21.8, -13.2], [21, -20.1, 22.6, -14.9]]), k));
  assert.ok(r.ok);
  assert.deepEqual(P(r, "p1"), [0, 0]);
  assert.deepEqual(P(r, "p2"), [0, 0]);
  near(r.data.entities.c2.r, 10);
  for (const l of ["l0", "l1", "l2"]) assert.ok(lengthOf(r, l) > 1, `${l} has a length (${lengthOf(r, l)})`);
  // symmetric about l2: l0 is square to it and its middle is on it
  const d0 = [P(r, "b0")[0] - P(r, "a0")[0], P(r, "b0")[1] - P(r, "a0")[1]], d2 = [P(r, "b2")[0] - P(r, "a2")[0], P(r, "b2")[1] - P(r, "a2")[1]];
  near((d0[0] * d2[0] + d0[1] * d2[1]) / (Math.hypot(...d0) * Math.hypot(...d2)), 0, 1e-6);
  assert.deepEqual(s.unmet(r.data), []);
});

test("a line is not folded to a point to make room for a constraint", async () => {
  const s = await L.loadSolver();
  // two ends of a line mirrored about a point, the line on another: every algorithm's own answer is q1 = q2
  const e = { ...quad(), m: pt(15, 9), q1: pt(50, 0), q2: pt(70, 2), lq: { type: "line", a: "q1", b: "q2" } };
  const r = s.solve(sketch(e, {
    d: { type: "midpoint", refs: [{ entity: "m" }, { entity: "l1" }] },
    f: { type: "collinear", refs: [{ entity: "l1" }, { entity: "lq" }] },
    g: { type: "symmetric", refs: [{ entity: "lq", at: "start" }, { entity: "lq", at: "end" }, { entity: "m" }] },
  }));
  assert.ok(r.ok);
  assert.ok(lengthOf(r, "lq") > 1, `lq is ${lengthOf(r, "lq")} long`);
  near(P(r, "m")[0], (P(r, "q1")[0] + P(r, "q2")[0]) / 2); near(P(r, "m")[1], (P(r, "q1")[1] + P(r, "q2")[1]) / 2);
});

test("unmet: the constraints a sketch written by hand does not meet as it stands", async () => {
  const s = await L.loadSolver();
  const k = { d1: { type: "diameter", refs: [{ entity: "c1" }], value: 10 }, k2: { type: "coincident", refs: [{ entity: "p1" }, { entity: "$origin" }] }, h: { type: "horizontal", refs: [{ entity: "l1" }] } };
  const e = (r, y) => ({ p1: pt(0, 0), c1: { type: "circle", center: "p1", r }, p2: pt(20, 0), p3: pt(40, y), l1: { type: "line", a: "p2", b: "p3" } });
  assert.deepEqual(s.unmet(sketch(e(5, 0), k)), []);
  assert.deepEqual(s.unmet(sketch(e(6, 0), k)), ["d1"]);
  assert.deepEqual(s.unmet(sketch(e(6, 3), k)), ["d1", "h"]);
  // a reference dimension asks for nothing
  assert.deepEqual(s.unmet(sketch(e(6, 0), { ...k, d1: { ...k.d1, driving: false } })), []);
});

test("a plate of fifty holes: 157 constraints, solved and timed", async () => {
  const s = await L.loadSolver();
  const e = { ...quad() }, k = { ...rectConstraints(), o: { type: "coincident", refs: [{ entity: "p1" }, { entity: "$origin" }] }, w: { type: "distance", refs: [{ entity: "l1" }], value: 200 }, h: { type: "distance", refs: [{ entity: "l2" }], value: 100 } };
  for (let i = 0; i < 50; i++) {
    e["c" + i] = pt(10 + (i % 10) * 18 + 0.3, 10 + Math.floor(i / 10) * 18 - 0.2); e["k" + i] = { type: "circle", center: "c" + i, r: 3 + (i % 3) * 0.1 };
    k["d" + i] = { type: "diameter", refs: [{ entity: "k" + i }], value: 6 };
    k["x" + i] = { type: "distance", refs: [{ entity: "p1" }, { entity: "c" + i }], value: 10 + (i % 10) * 18, axis: "x" };
    k["y" + i] = { type: "distance", refs: [{ entity: "p1" }, { entity: "c" + i }], value: 10 + Math.floor(i / 10) * 18, axis: "y" };
  }
  const r = s.solve(sketch(e, k));
  assert.ok(r.ok); assert.equal(r.dof, 0);
  near(r.data.entities.c37.x, 10 + 7 * 18); near(r.data.entities.c37.y, 10 + 3 * 18); near(r.data.entities.k37.r, 3);
  // one pass from the solved state is what a drag step costs (the time is printed, and only loosely checked:
  // the machine running the tests may be busy)
  const step = s.solve(r.data, { drag: [{ point: "p3", to: [205, 103] }] });
  assert.ok(step.ok);
  assert.ok(step.ms < 2000, `a drag step took ${step.ms} ms`);
  console.log(`    fifty holes, 157 constraints: ${r.ms.toFixed(1)} ms to solve from rough, ${step.ms.toFixed(1)} ms per drag step`);
});
