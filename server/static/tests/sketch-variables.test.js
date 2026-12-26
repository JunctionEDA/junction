// Node test for sketch dimensions that follow the part studio's variables, and for what an assistant's edits
// say about a sketch (web/domains/mechanical: sketch/expr.ts, document/variables.ts, document/inputs.ts,
// mcp/model.ts, mcp/sketch.ts).  The real solver runs here.
//
//   a dimension typed as "w * 2" is read with the variables, in the sketcher's reader and the document's;
//   changing the variable solves the sketches that use it, in the same change; a rename is carried in;
//   a sketch stored stale is solved again when the worker's input is made;
//   an assistant's edit that contradicts a dimension is refused and names it; a conflict names real constraints.
// Run: node server/static/tests/sketch-variables.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./sketch-load");

const L = load("domains/mechanical/sketch/solver/load.ts");
const X = load("domains/mechanical/sketch/expr.ts");
const V = load("domains/mechanical/document/variables.ts");
const U = load("domains/mechanical/document/units.ts");
const IN = load("domains/mechanical/document/inputs.ts");
const PA = load("domains/mechanical/document/parameters.ts");
const F = load("domains/mechanical/document/format.ts");
const I = load("shared/itemdoc/itemdoc.ts");
const M = load("domains/mechanical/mcp/model.ts");
const SK = load("domains/mechanical/mcp/sketch.ts");
const K = load("domains/mechanical/kernel/index.ts");

const emptyDoc = () => I.parseItemDoc(F.newPartStudioText(), "part-studio");
const apply = (doc, changes) => { I.applyChanges(doc, changes); return doc; };
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} is not ${b}`);
const lookup = (vars) => (name) => (name in vars ? { v: vars[name], dim: 1 } : undefined);
const sketchOf = (doc, name) => F.featuresOf(doc).find((f) => f.name === name).params.sketch;
const variable = (doc, name) => V.variablesOf(doc).find((v) => v.name === name);

/** The audit's sketch: a rough quadrilateral made a rectangle by constraints, its width the variable w. */
const PLATE = (width = "w") => ({ op: "add", type: "sketch", name: "S", plane: "front",
  shapes: [{ type: "polyline", closed: true, points: [[1, 1], [38, 2], [39, 22], [0, 19]] }],
  constraints: [{ type: "coincident", refs: ["p1", "$origin"] }, { type: "horizontal", refs: ["l1"] }, { type: "vertical", refs: ["l2"] },
    { type: "parallel", refs: ["l3", "l1"] }, { type: "perpendicular", refs: ["l4", "l1"] }, { type: "distance", refs: ["l1"], value: width }] });

async function plate(width) {
  const solver = await L.loadSolver();
  const doc = emptyDoc();
  apply(doc, M.planEdits(doc, K.FEATURES, [{ op: "set_variable", name: "w", value: 40 }], { solver }).changes);
  const plan = M.planEdits(doc, K.FEATURES, [PLATE(width)], { solver });
  assert.deepEqual(plan.problems, []);
  apply(doc, plan.changes);
  return { doc, solver };
}
const dimension = (sketch) => Object.entries(sketch.constraints).find(([, c]) => c.type === "distance");

test("the sketcher's reader knows variables when it is told them", () => {
  const vars = lookup({ w: 40, wall: 2.5 });
  assert.equal(X.evaluate("w*2", "length", 1, vars).value, 80);
  assert.equal(X.evaluate("#w / 4 + wall", "length", 1, vars).value, 12.5);
  assert.equal(X.evaluate("w + 1 in", "length", 1, vars).value, 65.4);
  assert.equal(X.evaluate("sqrt(w * 10)", "length", 1, vars).value, 20);
  assert.ok(X.evaluate("w*2", "length", 1, vars).isExpression);
  // a plain number carries no unit: it takes the unit of the place it is used in; a number of the document does not
  assert.equal(X.evaluate("n * 2", "length", 25.4, (name) => (name === "n" ? { v: 3, dim: 0 } : undefined)).value, 152.4);
  assert.equal(X.evaluate("w * 2", "length", 25.4, vars).value, 80);
  // without variables, and for a name that is none, it says so
  assert.throws(() => X.evaluate("w*2", "length"), /not something this understands/);
  assert.throws(() => X.evaluate("depth*2", "length", 1, vars), /no variable called "depth"/);
  // what it read before it reads as before
  assert.equal(X.evaluate("3/8 in + 2 mm", "length").value, 11.525);
  assert.equal(X.evaluate("pi/4 rad", "angle").value, 45);
  assert.equal(X.evaluate("6\"", "length").value, 152.4);
});

test("a dimension's text is worth the same in the sketch editor and in the parameters table", () => {
  const vars = lookup({ w: 40 });
  for (const [text, angle, factor] of [["w*2", false, 1], ["w / 4 + 2.5", false, 1], ["max(w, 10) + 1", false, 1], ["12,5", false, 1], ["2", false, 25.4], ["6\"", false, 1], ["w + 6\"", false, 1], ["5 thou", false, 1], ["90 / 4", true, 1], ["45°", true, 1]]) {
    const units = { length: factor === 25.4 ? "in" : "mm", angle: "deg", places: 3 };
    const field = U.parseField(text, angle ? "angle" : "length", units, vars);
    const typed = V.dimensionValue(text, angle, vars, factor);
    if (text === "5 thou") { near(typed, 0.127); continue; }   // a unit only the sketcher's reader knows
    assert.ok(field, `"${text}" is read as a field`);
    near(typed, field.value);
  }
  assert.equal(V.dimensionValue("w*2", false, vars), 80);
  assert.throws(() => V.dimensionValue("depth*2", false, vars), /no variable called/);
  assert.throws(() => V.dimensionValue("", false, vars), /Type a value/);
});

test("dimensions typed as expressions get the variables' values, and the sketch is solved with them", async () => {
  const { doc, solver } = await plate("w*2");
  const stored = sketchOf(doc, "S");
  const [id, d] = dimension(stored);
  assert.equal(d.expr, "w*2"); assert.equal(d.value, 80);
  near(stored.entities.p2.x, 80);
  // nothing to do while the variables are what the sketch was solved with
  assert.equal(V.dimensionValues(stored, lookup({ w: 40 })), stored);
  assert.equal(V.followVariables(stored, lookup({ w: 40 }), { length: 1, angle: 1 }, solver).state, "same");
  // another value: the dimension, then the shape
  const next = V.dimensionValues(stored, lookup({ w: 25 }));
  assert.equal(next.constraints[id].value, 50); assert.equal(next.constraints[id].expr, "w*2");
  assert.equal(next.entities, stored.entities, "the values alone move nothing");
  const f = V.followVariables(stored, lookup({ w: 25 }), { length: 1, angle: 1 }, solver);
  assert.equal(f.state, "solved");
  near(f.data.entities.p2.x, 50); near(f.data.entities.p3.x, 50); near(f.data.entities.p3.y, stored.entities.p3.y);
  // without a solver the sketch waits as it is; an expression with no value keeps the number it had
  assert.deepEqual(V.followVariables(stored, lookup({ w: 25 }), { length: 1, angle: 1 }, null), { data: stored, state: "waiting", conflicting: [] });
  assert.equal(V.dimensionValues(stored, lookup({})), stored);
  // a value a dimension cannot have (a length of nothing, a negative one) is not taken
  assert.equal(V.dimensionValues(stored, lookup({ w: -3 })), stored);
  // an expression that names no variable is worth what it was when it was typed, whatever the units are now
  const fixed = { ...stored, constraints: { ...stored.constraints, [id]: { ...d, expr: "1 + 1", value: 2 } } };
  assert.equal(V.dimensionValues(fixed, lookup({ w: 25 }), { length: 25.4, angle: 1 }), fixed);
});

test("changing a variable solves the sketches that use it, in the same change", async () => {
  const { doc, solver } = await plate("w");
  assert.deepEqual(V.usersOf(doc, "w"), [F.featuresOf(doc)[0].id], "the sketch is one of the variable's users");
  assert.ok(V.sketchesFollow(doc));
  const before = JSON.stringify(sketchOf(doc, "S"));
  const failed = [], waiting = [];
  const changes = V.setVariable(doc, variable(doc, "w").id, { expr: "50" }, { solver, failed, waiting });
  assert.deepEqual([failed, waiting], [[], []]);
  assert.deepEqual(changes.map((c) => c.typeName), ["variable", "feature"]);
  assert.ok(changes[1].props.every((p) => p.path[0] === "params" && p.path[1] === "sketch"), "one prop per entity or constraint that changed");
  apply(doc, changes);
  const s = sketchOf(doc, "S");
  assert.equal(dimension(s)[1].value, 50); assert.equal(dimension(s)[1].expr, "w");
  near(s.entities.p2.x, 50); near(s.entities.p3.x, 50); near(s.entities.p4.x, 0);
  assert.notEqual(JSON.stringify(s), before);
  // a rename is carried into the dimension's expression, and moves nothing
  apply(doc, V.setVariable(doc, variable(doc, "w").id, { name: "width" }, { solver }));
  assert.equal(dimension(sketchOf(doc, "S"))[1].expr, "width");
  near(sketchOf(doc, "S").entities.p2.x, 50);
  assert.deepEqual(V.usersOf(doc, "width").length, 1);
  // the same through the parameters table's edit of a variable row
  const row = PA.parameterRows(doc, () => undefined).find((r) => r.kind === "dimension");
  assert.equal(row.text, "width"); assert.equal(row.value, 50);
  const edit = PA.editParameter(doc, `v:${variable(doc, "width").id}`, "30 + 5", () => undefined, undefined, { solver });
  assert.ok(edit.ok);
  apply(doc, edit.changes);
  near(sketchOf(doc, "S").entities.p2.x, 35);
});

test("a value the sketch cannot be solved with: the variable changes, the sketch keeps its shape and is named", async () => {
  const solver = await L.loadSolver();
  const doc = emptyDoc();
  apply(doc, M.planEdits(doc, K.FEATURES, [{ op: "set_variable", name: "a", value: 4 }], { solver }).changes);
  // a triangle with sides 10, 3 and a: it closes only while a is between 7 and 13
  const made = M.planEdits(doc, K.FEATURES, [{ op: "add", type: "sketch", name: "T", shapes: [{ type: "polyline", closed: true, points: [[0, 0], [10, 0], [8, 2]] }],
    constraints: [{ type: "coincident", refs: ["p1", "$origin"] }, { type: "horizontal", refs: ["l1"] }, { type: "distance", refs: ["l1"], value: 10 }, { type: "distance", refs: ["l2"], value: 3 }, { type: "distance", refs: ["l3"], value: "a * 2" }] }], { solver });
  assert.deepEqual(made.problems, []);
  apply(doc, made.changes);
  const shape = JSON.stringify(sketchOf(doc, "T"));
  const failed = [];
  const changes = V.setVariable(doc, variable(doc, "a").id, { expr: "2" }, { solver, failed });
  assert.deepEqual(changes.map((c) => c.typeName), ["variable"], "the sketch is not touched");
  assert.equal(failed.length, 1); assert.equal(failed[0].feature, F.featuresOf(doc)[0].id);
  for (const id of failed[0].conflicting) assert.ok(id in sketchOf(doc, "T").constraints);
  // an assistant is refused, and told which sketch
  const plan = M.planEdits(doc, K.FEATURES, [{ op: "set_variable", name: "a", value: 2 }], { solver });
  assert.equal(plan.changes.length, 0);
  assert.match(plan.problems[0], /variable "a" = 2: sketch "T" cannot be solved with it.*Nothing was changed/);
  assert.equal(JSON.stringify(sketchOf(doc, "T")), shape);
  // and one it can be solved with goes through
  const fine = M.planEdits(doc, K.FEATURES, [{ op: "set_variable", name: "a", value: 5 }], { solver });
  assert.deepEqual(fine.problems, []);
  apply(doc, fine.changes);
  const s = sketchOf(doc, "T"), p = (id) => s.entities[id];
  near(Math.hypot(p("p3").x - p("p1").x, p("p3").y - p("p1").y), 10);
  near(Math.hypot(p("p3").x - p("p2").x, p("p3").y - p("p2").y), 3);
});

test("the audit's case: an assistant sets the variable, and the sketch and what is built from it follow", async () => {
  const { doc, solver } = await plate("w");
  apply(doc, M.planEdits(doc, K.FEATURES, [{ op: "add", type: "extrude", params: { profile: "S", depth: 2 } }], { solver }).changes);
  const plan = M.planEdits(doc, K.FEATURES, [{ op: "set_variable", name: "w", value: 50 }], { solver });
  assert.deepEqual(plan.problems, []);
  apply(doc, plan.changes);
  const s = sketchOf(doc, "S");
  assert.deepEqual([dimension(s)[1].expr, dimension(s)[1].value], ["w", 50]);
  near(s.entities.p2.x, 50); near(s.entities.p3.x, 50);
  // what the worker is given to build is that sketch
  const input = IN.studioInputs(doc, { solver });
  near(input.features[0].params.sketch.entities.p2.x, 50);
  // the variable list says the sketch uses it
  assert.equal(M.variablesJson(doc).find((v) => v.name === "w").used_by, 1);
});

test("a sketch stored with a value its expression no longer has is solved when the worker's input is made", async () => {
  const { doc, solver } = await plate("w");
  // the variable changed where no solver ran: the stored sketch is 40 wide and says w
  const stale = V.setVariable(doc, variable(doc, "w").id, { expr: "64" }, { solver: null });
  assert.deepEqual(stale.map((c) => c.typeName), ["variable"]);
  apply(doc, stale);
  near(sketchOf(doc, "S").entities.p2.x, 40);
  // with no solver the sketch is built as it is stored; with one it follows, and the document is not touched
  near(IN.studioInputs(doc, { solver: null }).features[0].params.sketch.entities.p2.x, 40);
  const input = IN.studioInputs(doc, { solver });
  near(input.features[0].params.sketch.entities.p2.x, 64); near(input.features[0].params.sketch.entities.p3.x, 64);
  assert.equal(dimension(input.features[0].params.sketch)[1].value, 64);
  near(sketchOf(doc, "S").entities.p2.x, 40);
  // an assistant's next edit of that sketch stores it solved with the variables of now
  const plan = M.planEdits(doc, K.FEATURES, [{ op: "set", feature: "S", constraints: [{ type: "distance", refs: ["l2"], value: 12 }] }], { solver });
  assert.deepEqual(plan.problems, []);
  apply(doc, plan.changes);
  const s = sketchOf(doc, "S");
  near(s.entities.p2.x, 64); near(s.entities.p3.y, 12);
  assert.equal(plan.sketches.S.fully_defined, true, JSON.stringify(plan.sketches.S));
});

test("an entity written against a dimension is refused and the dimension named; with its new value it goes through", async () => {
  const solver = await L.loadSolver();
  const doc = emptyDoc();
  apply(doc, M.planEdits(doc, K.FEATURES, [{ op: "add", type: "sketch", name: "C", define: true, shapes: [{ type: "circle", cx: 0, cy: 0, r: 5 }] }], { solver }).changes);
  const before = JSON.stringify(sketchOf(doc, "C"));
  const [dia] = Object.entries(sketchOf(doc, "C").constraints).find(([, c]) => c.type === "diameter");
  const bigger = { c1: { type: "circle", center: "p1", r: 6 } };
  const plan = M.planEdits(doc, K.FEATURES, [{ op: "set", feature: "C", entities: bigger }], { solver });
  assert.equal(plan.changes.length, 0);
  assert.match(plan.problems[0], new RegExp(`do not agree with what the sketch's constraints say \\(${dia}: diameter c1 = 10\\)\\. Nothing was changed: give the dimension its new value in the same edit \\(constraints: \\[\\{ id: "${dia}", value`));
  assert.equal(JSON.stringify(sketchOf(doc, "C")), before);
  // the dimension's new value in the same edit
  const both = M.planEdits(doc, K.FEATURES, [{ op: "set", feature: "C", entities: bigger, constraints: [{ id: dia, value: 12 }] }], { solver });
  assert.deepEqual(both.problems, []);
  apply(doc, both.changes);
  const s = sketchOf(doc, "C");
  assert.equal(s.entities.c1.r, 6); assert.equal(s.constraints[dia].value, 12);
  assert.equal(Object.keys(s.constraints).length, Object.keys(JSON.parse(before).constraints).length, "the dimension was changed, not added again");
  assert.equal(both.sketches.C.fully_defined, true);
  // a dimension's value alone moves the shape
  const alone = M.planEdits(doc, K.FEATURES, [{ op: "set", feature: "C", constraints: [{ id: dia, value: "4 * 2" }] }], { solver });
  assert.deepEqual(alone.problems, []);
  apply(doc, alone.changes);
  assert.equal(sketchOf(doc, "C").entities.c1.r, 4); assert.equal(sketchOf(doc, "C").constraints[dia].expr, "4 * 2");
  // what cannot be changed that way says why
  assert.match(M.planEdits(doc, K.FEATURES, [{ op: "set", feature: "C", constraints: [{ id: "d99", value: 3 }] }], { solver }).problems[0], /no constraint "d99" in the sketch/);
  assert.match(M.planEdits(doc, K.FEATURES, [{ op: "set", feature: "C", constraints: [{ id: dia }] }], { solver }).problems[0], /its new value/);
  // an entity that agrees with the constraints is taken as before (a construction flag moves nothing)
  const flag = M.planEdits(doc, K.FEATURES, [{ op: "set", feature: "C", entities: { c1: { type: "circle", center: "p1", r: 4, construction: true } } }], { solver });
  assert.deepEqual(flag.problems, []);
});

test("a sketch stored against its own dimension is not reported as fully defined", async () => {
  const solver = await L.loadSolver();
  const data = { version: 1, entities: { p1: { type: "point", x: 0, y: 0 }, c1: { type: "circle", center: "p1", r: 6 } },
    constraints: { k1: { type: "coincident", refs: [{ entity: "p1" }, { entity: "$origin" }] }, d2: { type: "diameter", refs: [{ entity: "c1" }], value: 10 } } };
  const r = SK.sketchReport(data, solver);
  assert.equal(r.report.freedoms, 0);
  assert.equal(r.report.fully_defined, false);
  assert.deepEqual(r.report.not_met, ["d2: diameter c1 = 10"]);
  assert.deepEqual(r.unmet, ["d2"]);
  // as the dimension says, it is
  const good = SK.sketchReport({ ...data, entities: { ...data.entities, c1: { ...data.entities.c1, r: 5 } } }, solver);
  assert.equal(good.report.fully_defined, true); assert.equal(good.report.not_met, undefined);
});

test("a conflict names constraints the reader can find: what each is, and which this edit would add", async () => {
  const solver = await L.loadSolver();
  const doc = emptyDoc();
  const made = M.planEdits(doc, K.FEATURES, [{ op: "add", type: "sketch", name: "S", shapes: [{ type: "circle", cx: 0, cy: 0, r: 5 }, { type: "circle", cx: 1, cy: 1, r: 9 }, { type: "line", x1: -10, y1: -15, x2: 12, y2: -14 }, { type: "line", x1: -5, y1: 12, x2: 14, y2: 9 }],
    constraints: [{ type: "fix", refs: ["p1"] }, { type: "concentric", refs: ["c1", "c2"] }, { type: "diameter", refs: ["c2"], value: 20 }, { type: "tangent", refs: ["l2", "c2"] }, { type: "horizontal", refs: ["l1"] }, { type: "distance", refs: ["l1"], value: 20 }] }], { solver });
  assert.deepEqual(made.problems, []);
  apply(doc, made.changes);
  const has = sketchOf(doc, "S").constraints;
  const [len] = Object.entries(has).find(([, c]) => c.type === "distance");
  const clash = M.planEdits(doc, K.FEATURES, [{ op: "set", feature: "S", constraints: [{ type: "vertical", refs: ["l1"] }] }], { solver });
  assert.equal(clash.changes.length, 0);
  assert.match(clash.problems[0], /constraints cannot all hold \((.*) conflict\)\. Nothing was changed/);
  const named = /cannot all hold \((.*) conflict\)/.exec(clash.problems[0])[1].split(/ and |, (?=[a-z]\d+: )/);
  assert.ok(named.length >= 2, clash.problems[0]);
  for (const text of named) {
    const id = text.split(":")[0];
    // every one named is a constraint of the sketch, or is said to be the one this edit adds
    if (id in has) assert.ok(!/new in this edit/.test(text), text); else assert.match(text, /^[kd]\d+: vertical l1 \[new in this edit\]$/);
  }
  assert.ok(named.includes(`${len}: distance l1 = 20`), clash.problems[0]);
  assert.ok(named.some((t) => /vertical l1 \[new in this edit\]/.test(t)), clash.problems[0]);
});
