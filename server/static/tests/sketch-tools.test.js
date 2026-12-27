// Node test for the sketch tools and relations added with the 2026-12 sketcher audit, on the real constraint
// solver (PlaneGCS) and the real kernel: chamfer, a slot round a line or an arc, offsets that stay offsets,
// patterns that stay patterns, transform with scale, the arc length and edge-to-edge dimensions, quadrant,
// per-entity definedness, and all of it through an assistant's sketch edit (mcp/sketch.ts `tools`).
// Run: node server/static/tests/sketch-tools.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { K, boot, pt, rect } = require("./sketch-kit.js");

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
const D = (entities, constraints = {}) => new K.Draft({ version: 1, entities, constraints });
const xy = (data, id) => [data.entities[id].x, data.entities[id].y];
const radius = (data, id) => { const e = data.entities[id]; if (e.type === "circle") return e.r; const c = xy(data, e.center), s = xy(data, e.start); return Math.hypot(s[0] - c[0], s[1] - c[1]); };
const of = (data, type) => Object.keys(data.entities).filter((id) => data.entities[id].type === type);
const fix = (...ids) => Object.fromEntries(ids.map((id) => ["f_" + id, { type: "fix", refs: [{ entity: id }] }]));
let solver;
const solved = async (data) => { solver = solver || await K.loadSolver(); const r = solver.solve(data); assert.ok(r.ok, `the sketch solves (${r.conflicting.join()})`); return r; };
/** the area a sketch encloses, by its regions' polygons (curves are finely sampled) */
const area = (data) => K.findRegions(data).regions.reduce((sum, r) => { const a = (poly) => Math.abs(poly.reduce((s, p, i) => { const q = poly[(i + 1) % poly.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2); return sum + a(r.outer.polygon) - r.holes.reduce((h, x) => h + a(x.polygon), 0); }, 0);

test("chamfer: a straight cut with a dimension each way, which resizes it", async () => {
  const d = D(rect(0, 0, 40, 20, "r"), { ...fix("r1", "r3"), h: { type: "horizontal", refs: [{ entity: "ra" }] }, v: { type: "vertical", refs: [{ entity: "rb" }] }, h2: { type: "horizontal", refs: [{ entity: "rc" }] }, v2: { type: "vertical", refs: [{ entity: "rd" }] } });
  assert.equal(K.ops.chamfer(d, "r2", 5, 3), null);
  let r = await solved(d.data);
  assert.equal(r.dof, 0, "the chamfered rectangle is still fully defined");
  assert.equal(of(r.data, "line").length, 5);
  near(area(r.data), 40 * 20 - (5 * 3) / 2, 1e-9);
  // the corner is still there for dimensions to reach, and each setback is a dimension
  assert.deepEqual(xy(r.data, "r2"), [40, 0]);
  const dims = Object.entries(d.data.constraints).filter(([, c]) => c.type === "distance");
  assert.deepEqual(dims.map(([, c]) => c.value).sort(), [3, 5]);
  const [five] = dims.find(([, c]) => c.value === 5);
  r = await solved({ ...r.data, constraints: { ...r.data.constraints, [five]: { ...r.data.constraints[five], value: 8 } } });
  near(area(r.data), 40 * 20 - (8 * 3) / 2, 1e-9);
  assert.match(K.ops.chamfer(D(rect(0, 0, 4, 4, "r")), "r2", 5), /too large/);
  assert.match(K.ops.chamfer(D(rect(0, 0, 4, 4, "r")), "ra", 1), /corner/);
});

test("a slot round a line and round an arc: one region, the curve its construction centre line, one width dimension", async () => {
  let d = D({ a: pt(0, 0), b: pt(30, 10), l: { type: "line", a: "a", b: "b" } }, fix("l"));
  assert.equal(K.ops.slotAround(d, "l", 6), null);
  let r = await solved(d.data);
  assert.equal(r.dof, 0); assert.equal(d.data.entities.l.construction, true);
  const len = Math.hypot(30, 10);
  near(area(r.data), len * 6 + Math.PI * 9, 2e-3);   // (the regions' polygons sample each arc: the kernel test below has the exact volume)
  for (const id of of(r.data, "arc")) near(radius(r.data, id), 3, 1e-9);
  let wid = Object.keys(d.data.constraints).find((id) => d.data.constraints[id].type === "distance");
  r = await solved({ ...r.data, constraints: { ...r.data.constraints, [wid]: { ...r.data.constraints[wid], value: 10 } } });
  near(area(r.data), len * 10 + Math.PI * 25, 2e-3);
  for (const id of of(r.data, "arc")) near(radius(r.data, id), 5, 1e-7);

  // a quarter arc of radius 20: the slot is an annular sector with round ends
  d = D({ c: pt(0, 0), s: pt(20, 0), e: pt(0, 20), a: { type: "arc", center: "c", start: "s", end: "e" } }, fix("c", "s", "e"));
  assert.equal(K.ops.slotAround(d, "a", 6), null);
  r = await solved(d.data);
  assert.equal(r.dof, 0);
  near(area(r.data), (Math.PI / 2) * 20 * 6 + Math.PI * 9, 2e-3);
  assert.deepEqual(of(r.data, "arc").map((id) => radius(r.data, id).toFixed(6)).sort(), ["17.000000", "20.000000", "23.000000", "3.000000", "3.000000"]);
  wid = Object.keys(d.data.constraints).find((id) => d.data.constraints[id].type === "distance");
  near(K.refs.measure(r.data, d.data.constraints[wid]), 6, 1e-9);
  r = await solved({ ...r.data, constraints: { ...r.data.constraints, [wid]: { ...r.data.constraints[wid], value: 3 } } });
  near(area(r.data), (Math.PI / 2) * 20 * 3 + Math.PI * 2.25, 2e-3);
  assert.deepEqual(of(r.data, "arc").map((id) => radius(r.data, id).toFixed(6)).sort(), ["1.500000", "1.500000", "18.500000", "20.000000", "21.500000"]);
  assert.match(K.ops.slotAround(D({ c: pt(0, 0), s: pt(2, 0), e: pt(0, 2), a: { type: "arc", center: "c", start: "s", end: "e" } }), "a", 6), /too wide/);
});

test("an offset stays an offset: a circle's copy keeps its gap when the circle is resized", async () => {
  const d = D({ c: pt(0, 0), k: { type: "circle", center: "c", r: 10 } }, { ...fix("c"), dia: { type: "diameter", refs: [{ entity: "k" }], value: 20 } });
  assert.equal(K.ops.offset(d, ["k"], 2, [30, 0]), null);
  let r = await solved(d.data);
  const copy = of(r.data, "circle").find((id) => id !== "k");
  assert.equal(r.dof, 0); near(r.data.entities[copy].r, 12);
  r = await solved({ ...r.data, constraints: { ...r.data.constraints, dia: { ...r.data.constraints.dia, value: 30 } } });
  near(r.data.entities.k.r, 15, 1e-7); near(r.data.entities[copy].r, 17, 1e-7);
  // inward
  const inner = D({ c: pt(0, 0), k: { type: "circle", center: "c", r: 10 } });
  assert.equal(K.ops.offset(inner, ["k"], 2, [1, 0]), null);
  near(inner.data.entities[of(inner.data, "circle").find((id) => id !== "k")].r, 8);
});

test("a linear pattern stays a pattern: the copies follow the original, and the count and step can be changed", async () => {
  const d = D({ c: pt(5, 5), k: { type: "circle", center: "c", r: 2 } });
  const made = K.pattern.linearPattern(d, ["k"], 4, 10, 0);
  assert.equal(typeof made.id, "string");
  let r = await solved(d.data);
  assert.equal(r.dof, 3, "the three copies add no freedom: the original's place and radius are all there is");
  assert.deepEqual(r.redundant, []);
  // pin the original somewhere else, with another radius
  r = await solved({ ...r.data, entities: { ...r.data.entities, c: pt(7, 9) }, constraints: { ...r.data.constraints, ...fix("c"), rr: { type: "radius", refs: [{ entity: "k" }], value: 3 } } });
  assert.equal(r.dof, 0);
  const places = (data) => of(data, "circle").map((id) => [...xy(data, data.entities[id].center), data.entities[id].r].map((v) => Math.round(v * 1e6) / 1e6).join()).sort();
  assert.deepEqual(places(r.data), ["17,9,3", "27,9,3", "37,9,3", "7,9,3"]);
  // six instances, 8 apart upwards
  const e = new K.Draft(r.data);
  assert.equal(K.pattern.editPattern(e, made.id, { count: 6, dx: 0, dy: 8 }), null);
  r = await solved(e.data);
  assert.equal(r.dof, 0);
  assert.deepEqual(places(r.data), ["7,17,3", "7,25,3", "7,33,3", "7,41,3", "7,49,3", "7,9,3"]);
  // only the step: the copies keep their ids
  const ids = of(r.data, "circle").sort(), f = new K.Draft(r.data);
  assert.equal(K.pattern.editPattern(f, made.id, { dy: 5 }), null);
  r = await solved(f.data);
  assert.deepEqual(of(r.data, "circle").sort(), ids);
  assert.deepEqual(places(r.data), ["7,14,3", "7,19,3", "7,24,3", "7,29,3", "7,34,3", "7,9,3"]);
  // a copy somebody deleted is left out, and the rest still follow
  const g = new K.Draft(r.data); g.remove([ids.find((id) => id !== "k")]);
  r = await solved(g.data);
  assert.equal(of(r.data, "circle").length, 5); assert.equal(r.dof, 0);
  assert.match(K.pattern.linearPattern(D({ c: pt(0, 0) }), ["c"], 1, 5, 0), /2 to 360/);
  assert.match(K.pattern.linearPattern(D({ c: pt(0, 0) }), ["c"], 3, 0, 0), /no length/);
});

test("a circular pattern stays a pattern, half turns included", async () => {
  const d = D(rect(10, -1, 14, 1, "q"), { ...fix("q1", "q3"), h: { type: "horizontal", refs: [{ entity: "qa" }] }, v: { type: "vertical", refs: [{ entity: "qb" }] }, h2: { type: "horizontal", refs: [{ entity: "qc" }] }, v2: { type: "vertical", refs: [{ entity: "qd" }] } });
  const made = K.pattern.circularPattern(d, ["qa", "qb", "qc", "qd"], 6, "$origin", 60);
  let r = await solved(d.data);
  assert.equal(r.dof, 0); assert.deepEqual(r.redundant, []);
  assert.equal(K.findRegions(r.data).regions.length, 6);
  near(area(r.data), 6 * 8, 1e-9);
  const copies = d.data.constraints[made.id].map.q1;
  assert.equal(copies.length, 5);
  copies.forEach((id, i) => { const t = ((i + 1) * 60 * Math.PI) / 180, p = xy(r.data, id); near(p[0], 10 * Math.cos(t) + Math.sin(t), 1e-7); near(p[1], 10 * Math.sin(t) - Math.cos(t), 1e-7); });
  // the original grows: so does every copy
  const big = { ...r.data, entities: { ...r.data.entities, q3: pt(18, 3) } };
  r = await solved(big);
  near(area(r.data), 6 * 8 * 4, 1e-7);
  // another angle
  const e = new K.Draft(r.data);
  assert.equal(K.pattern.editPattern(e, made.id, { angle: 45 }), null);
  r = await solved(e.data);
  copies.forEach((id, i) => { const t = ((i + 1) * 45 * Math.PI) / 180, p = xy(r.data, id); near(p[0], 10 * Math.cos(t) + Math.sin(t), 1e-7); near(p[1], 10 * Math.sin(t) - Math.cos(t), 1e-7); });
  // about a point of the sketch, which is not copied onto itself
  const about = D({ o: pt(5, 5), c: pt(9, 5), k: { type: "circle", center: "c", r: 1 } }, fix("o", "c"));
  const m2 = K.pattern.circularPattern(about, ["k"], 4, "o", 90);
  r = await solved(about.data);
  assert.deepEqual(about.data.constraints[m2.id].map.c.map((id) => xy(r.data, id).map((v) => Math.round(v * 1e6) / 1e6).join()), ["5,9", "1,5", "5,1"]);
});

test("transform: move, turn, scale and copy", async () => {
  const d = D({ ...rect(0, 0, 10, 4, "r"), c: pt(5, 2), k: { type: "circle", center: "c", r: 1 } }, { w: { type: "distance", refs: [{ entity: "ra" }], value: 10 }, rr: { type: "radius", refs: [{ entity: "k" }], value: 1 } });
  const ids = ["ra", "rb", "rc", "rd", "k"];
  const r = K.transform.transformEntities(d, ids, { move: [30, 0], rotate: 90, scale: 2, about: [40, 0], copy: true });
  assert.ok(r.map);
  const k2 = r.map.get("k"), ra2 = r.map.get("ra");
  near(d.data.entities[k2].r, 2);
  // (5, 2) moved to (35, 2), then turned a quarter and doubled about (40, 0): (40 − 4, 0 − 10)
  assert.deepEqual(xy(d.data, d.data.entities[k2].center), [36, -10]);
  assert.deepEqual(xy(d.data, "c"), [5, 2], "the original stays");
  // the copy's own dimensions are scaled with it; the original's are not
  const copied = Object.values(d.data.constraints).filter((c) => c.refs.some((x) => x.entity === ra2 || x.entity === k2));
  assert.deepEqual(copied.map((c) => c.value).sort((a, b) => a - b), [2, 20]);
  assert.equal(d.data.constraints.w.value, 10);
  const s = await solved(d.data);
  near(area(s.data), 40 - Math.PI + (160 - Math.PI * 4), 2e-3);
  assert.match(K.transform.transformEntities(d, ids, { scale: 0 }), /more than zero/);
});

test("dimensions: arc length, and to the edge of a circle (nearest, farthest, inside, to a line, to a point); reference dimensions drive nothing", async () => {
  const base = { c1: pt(0, 0), k1: { type: "circle", center: "c1", r: 5 }, c2: pt(30, 0), k2: { type: "circle", center: "c2", r: 3 } };
  const held = { ...fix("c1"), r1: { type: "radius", refs: [{ entity: "k1" }], value: 5 }, r2: { type: "radius", refs: [{ entity: "k2" }], value: 3 }, h: { type: "horizontal", refs: [{ entity: "c1" }, { entity: "c2" }] } };
  const gap = (o) => ({ type: "distance", refs: [{ entity: "k1" }, { entity: "k2" }], ...o });
  let r = await solved({ version: 1, entities: base, constraints: { ...held, g: gap({ value: 10 }) } });
  assert.equal(r.dof, 0); near(r.data.entities.c2.x, 18, 1e-7);
  near(K.refs.measure(r.data, gap({})), 10, 1e-7); near(K.refs.measure(r.data, gap({ mode: "max" })), 26, 1e-7);
  r = await solved({ version: 1, entities: base, constraints: { ...held, g: gap({ value: 50, mode: "max" }) } });
  near(r.data.entities.c2.x, 42, 1e-7);
  // from the centre is still what `at: "center"` says
  r = await solved({ version: 1, entities: base, constraints: { ...held, g: { type: "distance", refs: [{ entity: "k1", at: "center" }, { entity: "k2", at: "center" }], value: 12 } } });
  near(r.data.entities.c2.x, 12, 1e-7);
  // one circle inside the other: the gap between the rims on the near side
  const nest = { c1: pt(0, 0), k1: { type: "circle", center: "c1", r: 10 }, c2: pt(2, 0), k2: { type: "circle", center: "c2", r: 3 } };
  near(K.refs.measure({ version: 1, entities: nest, constraints: {} }, gap({})), 5);
  r = await solved({ version: 1, entities: nest, constraints: { ...fix("c1"), r1: { type: "radius", refs: [{ entity: "k1" }], value: 10 }, r2: { type: "radius", refs: [{ entity: "k2" }], value: 3 }, h: { type: "horizontal", refs: [{ entity: "c1" }, { entity: "c2" }] }, g: gap({ value: 1 }) } });
  near(r.data.entities.c2.x, 6, 1e-7);
  // to a line and to a point
  const more = { ...base, a: pt(-20, 12), b: pt(20, 12), l: { type: "line", a: "a", b: "b" }, p: pt(0, -9) };
  r = await solved({ version: 1, entities: more, constraints: { ...fix("c1", "a", "p"), hl: { type: "horizontal", refs: [{ entity: "l" }] }, ll: { type: "distance", refs: [{ entity: "l" }], value: 40 }, g1: { type: "distance", refs: [{ entity: "k1" }, { entity: "l" }], value: 4 }, g2: { type: "distance", refs: [{ entity: "p" }, { entity: "k2" }], value: 14, mode: "max" }, v: { type: "vertical", refs: [{ entity: "p" }, { entity: "c2" }] }, r2: { type: "radius", refs: [{ entity: "k2" }], value: 3 } } });
  near(r.data.entities.k1.r, 8, 1e-7);          // 12 to the line, 4 short of it
  near(r.data.entities.c2.x, 0, 1e-7); near(Math.abs(r.data.entities.c2.y + 9) + 3, 14, 1e-7);   // the far edge of k2 is 14 from p
  // arc length: a quarter of radius 10 made 20 long keeps its start and centre and swings its end
  const arc = { p: pt(0, 0), s: pt(10, 0), e: pt(0, 10), a: { type: "arc", center: "p", start: "s", end: "e" } };
  r = await solved({ version: 1, entities: arc, constraints: { ...fix("p", "s"), al: { type: "arclength", refs: [{ entity: "a" }], value: 20 } } });
  assert.equal(r.dof, 0);
  near(r.data.entities.e.x, 10 * Math.cos(2), 1e-6); near(r.data.entities.e.y, 10 * Math.sin(2), 1e-6);
  near(K.refs.measure(r.data, { type: "arclength", refs: [{ entity: "a" }] }), 20, 1e-7);
  assert.equal(K.refs.isDimension({ type: "arclength", refs: [] }), true);
  // a reference (driven) dimension is measured, not enforced
  r = await solved({ version: 1, entities: arc, constraints: { ...fix("p", "s", "e"), al: { type: "arclength", refs: [{ entity: "a" }], value: 99, driving: false } } });
  near(K.refs.measure(r.data, r.data.constraints.al), 5 * Math.PI, 1e-9);
  assert.deepEqual(solver.unmet(r.data), []);
});

test("quadrant: a point on a circle, level with its centre or straight above it", async () => {
  const ents = { c: pt(0, 0), k: { type: "circle", center: "c", r: 10 }, p: pt(9, 2), q: pt(-1, 8) };
  const r = await solved({ version: 1, entities: ents, constraints: { ...fix("c"), rr: { type: "radius", refs: [{ entity: "k" }], value: 10 }, a: { type: "quadrant", refs: [{ entity: "p" }, { entity: "k" }] }, b: { type: "quadrant", refs: [{ entity: "q" }, { entity: "k" }] } } });
  assert.equal(r.dof, 0);
  near(r.data.entities.p.x, 10, 1e-7); near(r.data.entities.p.y, 0, 1e-7);
  near(r.data.entities.q.x, 0, 1e-7); near(r.data.entities.q.y, 10, 1e-7);
});

test("how each entity stands: fully defined, under-defined, over-defined", async () => {
  solver = solver || await K.loadSolver();
  const ents = { ...rect(0, 0, 40, 20, "r"), c: pt(60, 10), k: { type: "circle", center: "c", r: 4 } };
  const cons = { ...fix("r1"), h: { type: "horizontal", refs: [{ entity: "ra" }] }, v: { type: "vertical", refs: [{ entity: "rb" }] }, h2: { type: "horizontal", refs: [{ entity: "rc" }] }, v2: { type: "vertical", refs: [{ entity: "rd" }] }, w: { type: "distance", refs: [{ entity: "ra" }], value: 40 }, t: { type: "distance", refs: [{ entity: "rb" }], value: 20 } };
  let s = solver.definedness({ version: 1, entities: ents, constraints: cons });
  assert.equal(s.ok, true); assert.equal(s.dof, 3);
  for (const id of ["r1", "r2", "r3", "r4", "ra", "rb", "rc", "rd"]) assert.equal(s.states[id], "full", id);
  assert.equal(s.states.c, "under"); assert.equal(s.states.k, "under");
  // the same width said twice, and a height that fights the first
  s = solver.definedness({ version: 1, entities: ents, constraints: { ...cons, w2: { type: "distance", refs: [{ entity: "rc" }], value: 40 }, t2: { type: "distance", refs: [{ entity: "rd" }], value: 25 } } });
  assert.equal(s.ok, false);
  assert.ok(s.conflicting.includes("t2") || s.conflicting.includes("t"), s.conflicting.join());
  assert.ok(["rb", "rd"].some((id) => s.states[id] === "over"), JSON.stringify(s.states));
  // a projected entity is held by the model: it is fully defined with no constraint on it
  s = solver.definedness({ version: 1, entities: { a: pt(0, 0), b: pt(10, 0), l: { type: "line", a: "a", b: "b", projected: true, from: { kind: "edge", body: "x", name: "y" } }, p: pt(5, 5) }, constraints: {} });
  assert.equal(s.dof, 2); assert.equal(s.states.l, "full"); assert.equal(s.states.a, "full"); assert.equal(s.states.p, "under");
});

// ---------------------------------------------------------------- through an assistant's sketch edit, on the kernel

const emptyDoc = () => K.itemdoc.parseItemDoc(K.format.newPartStudioText(), "part-studio");
/** Plan edits with the solver running and apply them; the plan comes back for its report. */
async function edit(doc, edits) {
  solver = solver || await K.loadSolver();
  const plan = K.mcp.planEdits(doc, K.FEATURES, edits, { solver });
  assert.deepEqual(plan.problems, []);
  K.itemdoc.applyChanges(doc, plan.changes);
  return plan;
}
async function build(doc) {
  const k = await boot();
  K.setSolverLoader(K.loadSolver);
  const engine = new K.RegenEngine(k, K.FEATURES), input = K.inputs.studioInputs(doc);
  const result = await engine.regenerate(input.features, input.rollback);
  const names = K.format.featuresOf(doc);
  const status = Object.fromEntries(result.features.map((r) => [names.find((f) => f.id === r.id).name, r.status + (r.message ? ": " + r.message : "")]));
  return { k, engine, status, volume: (name) => { const f = names.find((x) => x.name === name); return k.volume(engine.state.bodies.find((b) => b.createdBy === f.id).shape); }, id: (name) => names.find((x) => x.name === name).id };
}

test("an assistant's sketch tools: fillet, chamfer, slot, patterns and offset, built by the kernel with exact volumes", async () => {
  const doc = emptyDoc();
  const plan = await edit(doc, [
    { op: "add", type: "sketch", name: "Plate", ref: "s", plane: "top", shapes: [{ type: "rectangle", x1: 0, y1: 0, x2: 60, y2: 40 }, { type: "circle", cx: 10, cy: 10, r: 2 }, { type: "line", x1: 20, y1: 30, x2: 40, y2: 30 }], define: true,
      tools: [
        { tool: "fillet", corner: "p3", radius: 5 }, { tool: "chamfer", corner: "p1", distance: 4 },
        { tool: "linear_pattern", ids: ["c1"], count: 4, dx: 12, dy: 0 },
        { tool: "slot", curve: "l5", width: 6 },
      ] },
    { op: "add", type: "extrude", name: "Body", params: { profile: "$s", depth: 2 } },
  ]);
  const report = plan.sketches.Plate;
  assert.equal(report.tools.length, 4);
  assert.match(report.tools[0], /^fillet: a1 \| .*radius/); assert.match(report.tools[2], /^linear_pattern: c2 c3 c4 \| constraints k\d+ \(pattern\)/);
  // define held the rectangle, the first circle and the line; the tools' own constraints hold everything they made
  assert.equal(report.fully_defined, true, JSON.stringify(report));
  assert.equal(report.under_defined, undefined);
  const b = await build(doc);
  assert.equal(b.status.Plate, "ok"); assert.equal(b.status.Body, "ok");
  const area = 60 * 40 - (25 - (Math.PI * 25) / 4) - 8 - 4 * Math.PI * 4 - (20 * 6 + Math.PI * 9);
  near(b.volume("Body"), area * 2, 1e-9);

  // the pattern is edited afterwards: six holes 8 apart; and the fillet is resized through its dimension
  const sk = K.format.featuresOf(doc).find((f) => f.name === "Plate").params.sketch;
  const pat = Object.keys(sk.constraints).find((id) => sk.constraints[id].type === "pattern");
  const rad = Object.keys(sk.constraints).find((id) => sk.constraints[id].type === "radius");
  const p2 = await edit(doc, [{ op: "set", feature: "Plate", tools: [{ tool: "edit_pattern", id: pat, count: 6, dx: 8 }], constraints: [{ id: rad, value: 8 }] }]);
  assert.match(p2.sketches.Plate.tools[0], /^edit_pattern: /);
  const b2 = await build(doc);
  assert.equal(b2.status.Body, "ok");
  near(b2.volume("Body"), (60 * 40 - (64 - (Math.PI * 64) / 4) - 8 - 6 * Math.PI * 4 - (20 * 6 + Math.PI * 9)) * 2, 1e-9);
});

test("an assistant projects a block's top edges into a sketch, cuts a pocket offset from them, and the pocket follows the block", async () => {
  const doc = emptyDoc();
  await edit(doc, [
    { op: "add", type: "sketch", name: "Base", ref: "s", plane: "top", shapes: [{ type: "rectangle", x1: 0, y1: 0, x2: 60, y2: 40 }], define: true },
    { op: "add", type: "extrude", name: "Block", ref: "b", params: { profile: "$s", depth: 20 } },
  ]);
  let b = await build(doc);
  const body = b.id("Block"), top = { kind: "face", body, name: `${body}:end:l1` };
  const edge = (l) => ({ kind: "edge", body, name: `edge(${body}:end:l1|${body}:side:${l})` });
  for (const l of ["l1", "l2", "l3", "l4"]) assert.ok(b.engine.state.bodies[0].topo.edges.some((e) => e.name === edge(l).name), edge(l).name);
  // the four top edges as construction, a rectangle 5 inside them held by dimensions to the projected lines
  const plan = await edit(doc, [
    { op: "add", type: "sketch", name: "Pocket", ref: "p", plane: top,
      shapes: [{ type: "rectangle", x1: 5, y1: 5, x2: 55, y2: 35 }],
      tools: [{ tool: "project", refs: ["l1", "l2", "l3", "l4"].map(edge), ids: ["front", "right", "back", "left"], construction: true }],
      constraints: [
        { type: "horizontal", refs: ["l1"] }, { type: "vertical", refs: ["l2"] }, { type: "horizontal", refs: ["l3"] }, { type: "vertical", refs: ["l4"] },
        { type: "distance", refs: ["p1", "front"], value: 5 }, { type: "distance", refs: ["p1", "left"], value: 5 }, { type: "distance", refs: ["p3", "back"], value: 5 }, { type: "distance", refs: ["p3", "right"], value: 5 },
      ] },
    { op: "add", type: "extrude", name: "Cut", params: { profile: "$p", depth: 3, operation: "remove", flip: true } },
  ]);
  assert.equal(plan.sketches.Pocket.following, 4);
  assert.match(plan.sketches.Pocket.tools[0], /^project: front right back left/);
  b = await build(doc);
  assert.equal(b.status.Pocket, "ok"); assert.equal(b.status.Cut, "ok");
  near(b.k.volume(b.engine.state.bodies[0].shape), 60 * 40 * 20 - 50 * 30 * 3, 1e-9);
  const pocket = b.engine.state.sketches[b.id("Pocket")].data;
  assert.equal(pocket.entities.right.type, "line"); assert.equal(pocket.entities.right.construction, true);
  assert.equal(solver.definedness(pocket).dof, 0, "the pocket is fully defined by the block's edges");

  // the block is made 90 x 50 through its own dimensions: the pocket is 80 x 40, still 5 inside every edge
  const base = K.format.featuresOf(doc).find((f) => f.name === "Base").params.sketch;
  const dims = Object.keys(base.constraints).filter((id) => base.constraints[id].type === "distance" && base.constraints[id].refs.length === 1);
  const wide = dims.find((id) => base.constraints[id].value === 60), deep = dims.find((id) => base.constraints[id].value === 40);
  await edit(doc, [{ op: "set", feature: "Base", constraints: [{ id: wide, value: 90 }, { id: deep, value: 50 }] }]);
  b = await build(doc);
  assert.equal(b.status.Pocket, "ok"); assert.equal(b.status.Cut, "ok");
  near(b.k.volume(b.engine.state.bodies[0].shape), 90 * 50 * 20 - 80 * 40 * 3, 1e-9);

  // the source goes (the block becomes a cylinder): the sketch says which entities lost it
  await edit(doc, [{ op: "set", feature: "Base", shapes: [{ type: "polygon", points: [[0, 0], [60, 0], [0, 40]] }] }]);
  b = await build(doc);
  assert.match(b.status.Pocket, /^warning: The projected entity left lost what it is projected from: the edge it was taken from no longer exists/);
});

test("the shapes and constraints an assistant gained, and the page that describes the tools", async () => {
  solver = solver || await K.loadSolver();
  const made = K.mcp.shapesToEntities([
    { type: "arc", through: [[10, 0], [0, 10], [-10, 0]] }, { type: "arc", through: [[-10, 0], [0, 10], [10, 0]] },
    { type: "arc_slot", cx: 0, cy: 0, r: 20, start: 0, end: 90, width: 6 }, { type: "conic", x1: 0, y1: 0, ax: 5, ay: 8, x2: 10, y2: 0, rho: 0.6 },
  ]);
  assert.deepEqual(made.problems, []);
  // both arcs are the upper half circle, stored counter-clockwise whichever way their points were given
  for (const id of ["a1", "a2"]) { const a = made.entities[id]; assert.deepEqual([xy(made, a.center), xy(made, a.start), xy(made, a.end)].map((p) => p.map((v) => Math.round(v * 1e9) / 1e9 + 0)), [[0, 0], [10, 0], [-10, 0]]); }
  assert.equal(made.shapes[2].curves.length, 4); assert.equal(made.entities[made.shapes[3].curves[0]].type, "conic");
  assert.equal(K.findRegions({ version: 1, entities: Object.fromEntries(Object.entries(made.entities).filter(([id]) => made.shapes[2].points.includes(id) || made.shapes[2].curves.includes(id))), constraints: {} }).regions.length, 1);
  assert.match(K.mcp.shapesToEntities([{ type: "arc", through: [[0, 0], [1, 1], [2, 2]] }]).problems[0], /one line/);

  const data = { version: 1, entities: { c: pt(0, 0), k: { type: "circle", center: "c", r: 5 }, c2: pt(20, 0), k2: { type: "circle", center: "c2", r: 3 }, p: pt(1, 1) }, constraints: {} };
  const problems = [];
  const more = K.mcpSketch.userConstraints(data, [
    { type: "distance", refs: ["k", "k2"], value: 9, mode: "max" }, { type: "quadrant", refs: ["p", "k"] },
    { type: "pierce", refs: ["p"], from: { kind: "edge", body: "b", name: "edge(x|y)" } }, { type: "distance", refs: ["c", "c2"], value: 3, driving: false },
  ], Number, problems);
  assert.deepEqual(problems, []);
  const list = Object.values(more);
  assert.equal(list[0].mode, "max"); assert.equal(list[2].projected, true); assert.deepEqual(list[2].from, { kind: "edge", body: "b", name: "edge(x|y)" }); assert.equal(list[3].driving, false);
  K.mcpSketch.userConstraints(data, [{ type: "pierce", refs: ["p"] }], Number, problems);
  assert.match(problems[0], /pierce needs from/);

  // tools say what is wrong, and change nothing when one fails
  const bad = K.mcpSketch.sketchTools(data, [{ tool: "construction", ids: ["k"] }, { tool: "fillet", corner: "p", radius: 2 }], K.mcp.shapesToEntities);
  assert.match(bad.problems[0], /tool 2 \(fillet\): Click a corner where two lines meet/); assert.equal(bad.data, data);
  assert.match(K.mcpSketch.sketchTools(data, [{ tool: "weld" }], K.mcp.shapesToEntities).problems[0], /needs a tool \(add, delete/);
  assert.match(K.mcpSketch.sketchTools(data, [{ tool: "project", refs: [{ kind: "face", body: "b", name: "f" }] }], K.mcp.shapesToEntities).problems[0], /project needs refs/);
  const ok = K.mcpSketch.sketchTools(data, [
    { tool: "add", shapes: [{ type: "line", x1: 0, y1: 10, x2: 10, y2: 10 }] }, { tool: "mirror", ids: ["k2"], about: "l1" },
    { tool: "transform", ids: ["k"], move: [0, -20], copy: true }, { tool: "circular_pattern", ids: ["k2"], count: 3, angle: 120 },
    { tool: "silhouette", ref: { kind: "face", body: "b", name: "f" } }, { tool: "intersect", body: "b", count: 2 }, { tool: "delete", ids: ["p"] },
  ], K.mcp.shapesToEntities);
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.done.length, 7);
  assert.equal(Object.values(ok.data.entities).filter((e) => e.type === "circle").length, 6);
  assert.equal(Object.values(ok.data.entities).filter((e) => e.projected === true && e.pending === true).length, 4);
  assert.equal(ok.data.entities.p, undefined);
  const r = K.mcpSketch.sketchReport(ok.data, solver).report;
  assert.equal(r.following, 4); assert.ok(r.under_defined.includes("k"), JSON.stringify(r));

  // the report names what conflicts
  const over = K.mcpSketch.sketchReport({ version: 1, entities: rect(0, 0, 10, 5, "r"), constraints: { a: { type: "distance", refs: [{ entity: "ra" }], value: 10 }, b: { type: "distance", refs: [{ entity: "r1" }, { entity: "r2" }], value: 12 } } }, solver).report;
  assert.ok(over.over_defined && over.over_defined.some((id) => ["ra", "r1", "r2"].includes(id)), JSON.stringify(over));

  const page = K.reference.reference("sketch-tools");
  assert.ok(page.length > 1500 && page.length < 6000, `the page is ${page.length} characters`);
  for (const t of K.mcpSketch.SKETCH_TOOLS) assert.ok(page.includes(`"${t}"`), `the page describes ${t}`);
  assert.ok(K.reference.reference("sketch").includes("sketch-tools"));
  for (const t of ["normal", "curvature", "quadrant", "pierce", "arclength"]) assert.ok(K.mcpSketch.CONSTRAINT_TYPES.includes(t));
});
