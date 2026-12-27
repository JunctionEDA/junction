// Node test for reuse in Mechanical CAD, on the real kernel: project-wide variables (document/project-variables.ts),
// the Derived feature (features/derived.ts with document/derived-sources.ts) and configurations
// (document/configurations.ts), all through `studioInputs`, the one way a part studio becomes worker input.
// Run: node server/static/tests/cad-reuse.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const server = path.join(__dirname, "..", "..");
const esbuild = require(path.join(server, "node_modules", "esbuild"));

execFileSync(process.execPath, [path.join(server, "scripts", "gen-cad-registry.mjs")]);
// one bundle, so that the modules share their state (which variables a document sees, which configuration is in view)
const web = (rel) => JSON.stringify(path.join(server, "web", ...rel.split("/")));
const entry = `
export * as K from ${web("domains/mechanical/kernel/index.ts")};
export * as I from ${web("shared/itemdoc/itemdoc.ts")};
export * as F from ${web("domains/mechanical/document/format.ts")};
export * as IN from ${web("domains/mechanical/document/inputs.ts")};
export * as V from ${web("domains/mechanical/document/variables.ts")};
export * as PV from ${web("domains/mechanical/document/project-variables.ts")};
export * as C from ${web("domains/mechanical/document/configurations.ts")};
export * as DS from ${web("domains/mechanical/document/derived-sources.ts")};
export * as SOLVER from ${web("domains/mechanical/sketch/solver/load.ts")};
export * as M from ${web("domains/mechanical/mcp/model.ts")};
export * as AF from ${web("domains/assembly/document/format.ts")};
export * as BOM from ${web("domains/assembly/services/bom.ts")};
export * as REF from ${web("domains/mechanical/mcp/reference.ts")};
`;
const bundle = esbuild.buildSync({ stdin: { contents: entry, resolveDir: server, loader: "ts" }, bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node", jsx: "automatic", define: { "import.meta.url": JSON.stringify(pathToFileURL(__filename).href) } });
const mod = { exports: {} }; new Function("module", "exports", "require", bundle.outputFiles[0].text)(mod, mod.exports, require);
const { K, I, F, IN, V, PV, C, DS, SOLVER, M, AF, BOM, REF } = mod.exports;

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
const rect = (x0, y0, x1, y1, p) => ({
  [`${p}1`]: { type: "point", x: x0, y: y0 }, [`${p}2`]: { type: "point", x: x1, y: y0 }, [`${p}3`]: { type: "point", x: x1, y: y1 }, [`${p}4`]: { type: "point", x: x0, y: y1 },
  [`${p}a`]: { type: "line", a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: "line", a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: "line", a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: "line", a: `${p}4`, b: `${p}1` },
});
const sketch = (id, order, entities, constraints = {}) => ({ id, type: "feature", featureType: "sketch", name: id, order, params: { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities, constraints } } });
const extrude = (id, order, sk, o = {}) => ({ id, type: "feature", featureType: "extrude", name: id, order, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth: 10, flip: false, targets: [], ...o } });
const studio = (items) => I.newItemDoc("part-studio", [{ id: "studio", type: "studio", units: "mm", rollback: null }, ...items]);
/** A 40 x 20 plate extruded `depth`. */
const plate = (depth = 10, more = []) => studio([sketch("s1", "A", rect(0, 0, 40, 20, "r")), extrude("e1", "B", "s1", { depth }), ...more]);
const apply = (doc, changes) => { I.applyChanges(doc, changes); return doc; };
async function build(doc, o = {}, engine) {
  const k = await boot(); engine = engine || new K.RegenEngine(k, K.FEATURES);
  const input = IN.studioInputs(doc, o);
  const result = await engine.regenerate(input.features, input.rollback);
  return { k, engine, result, input, volumes: engine.state.bodies.map((b) => k.volume(b.shape)), errors: result.features.filter((f) => f.status === "error").map((f) => f.message) };
}

/** A sketch "S": a rough quadrilateral made a rectangle at the origin by constraints, 20 high, its width a dimension. */
const RECT = (width) => ({ op: "add", type: "sketch", name: "S", plane: "top",
  shapes: [{ type: "polyline", closed: true, points: [[1, 1], [38, 2], [39, 22], [0, 19]] }],
  constraints: [{ type: "coincident", refs: ["p1", "$origin"] }, { type: "horizontal", refs: ["l1"] }, { type: "vertical", refs: ["l2"] },
    { type: "parallel", refs: ["l3", "l1"] }, { type: "perpendicular", refs: ["l4", "l1"] }, { type: "distance", refs: ["l1"], value: width }, { type: "distance", refs: ["l2"], value: 20 }] });

// ---------------------------------------------------------------- project variables

test("a project variable drives two part studios, a local one of the same name wins, and a change rebuilds both", async () => {
  let shell = [];
  const set = (name, expr, rename) => { const r = PV.setProjectVariable(shell, name, { expr, rename }); assert.ok(r.ok, r.error); const d = I.newItemDoc("project", shell); I.applyChanges(d, r.changes); shell = Array.from(d.items.values()); };
  set("thick", "5 mm"); set("double", "thick * 2");
  assert.deepEqual(PV.projectVariablesJson(shell).map((v) => [v.name, v.value]), [["thick", 5], ["double", 10]]);
  assert.equal(shell[0].type, "project-variable"); assert.match(shell[0].id, /^pvar:/);

  const a = plate(1), b = plate(1);
  a.items.get("e1").params.$expr = { depth: "thick" };
  b.items.get("e1").params.$expr = { depth: "double + 1 mm" };
  const bind = () => { for (const d of [a, b]) V.bindProjectVariables(d, V.projectVariablesOf(shell)); };
  bind();
  const ea = await build(a), eb = await build(b);
  near(ea.volumes[0], 40 * 20 * 5); near(eb.volumes[0], 40 * 20 * 11);

  // the project variable changes: both follow, and only the extrude is built again
  set("thick", "8 mm"); bind();
  const ea2 = await build(a, {}, ea.engine), eb2 = await build(b, {}, eb.engine);
  near(ea2.volumes[0], 40 * 20 * 8); near(eb2.volumes[0], 40 * 20 * 17);
  assert.equal(ea2.result.rebuiltFrom, 1);

  // a variable of the document hides the project's, and says so; the project's own values are not disturbed by it
  apply(a, V.addVariable(a, "thick", "3 mm").changes);
  const scope = V.variablesOf(a);
  assert.deepEqual(scope.map((v) => [v.name, !!v.project, !!v.shadowed]), [["thick", true, true], ["double", true, false], ["thick", false, false]]);
  const vv = V.variableValues(scope);
  assert.equal(vv.values.get("thick"), 3); assert.equal(vv.values.get("double"), 16, "double is thick * 2 of the project, not of the document");
  assert.equal(vv.errors.size, 0);
  near((await build(a, {}, ea.engine)).volumes[0], 40 * 20 * 3);
  assert.deepEqual(V.localVariablesOf(a).map((v) => v.name), ["thick"]);

  // edits are checked: a bad name, an expression with no value, a circle; a rename is carried into the others
  assert.equal(PV.setProjectVariable(shell, "mm", { expr: "1" }).ok, false);
  assert.match(PV.setProjectVariable(shell, "x", { expr: "nothing + 1" }).error, /no value/);
  assert.match(PV.setProjectVariable(shell, "thick", { expr: "double" }).error, /no value/);
  set("thick", undefined, "wall");
  assert.deepEqual(PV.projectVariablesJson(shell).map((v) => [v.name, v.expr]), [["wall", "8 mm"], ["double", "wall * 2"]]);
  const gone = PV.deleteProjectVariable(shell, "double"); assert.equal(gone.length, 1); assert.equal(gone[0].kind, "REMOVED");
  // a document nobody bound variables to sees none (and keeps its stored number)
  near((await build(plate(4))).volumes[0], 40 * 20 * 4);
});

test("a sketch dimension typed with a project variable is solved again when the variable changes", async () => {
  const solver = await SOLVER.loadSolver();
  const shell = (w) => [{ id: "pvar:1", type: "project-variable", name: "width", expr: `${w} mm`, order: "A" }];
  // a rectangle held at the origin, 20 high, its width a dimension that says "width" (drawn by the assistant's planner)
  const doc = studio([]);
  V.bindProjectVariables(doc, V.projectVariablesOf(shell(40)));
  const plan = M.planEdits(doc, K.FEATURES, [RECT("width"), { op: "add", type: "extrude", params: { profile: "S", depth: 10 } }], { solver });
  assert.deepEqual(plan.problems, []); apply(doc, plan.changes);
  const first = await build(doc, { solver });
  assert.deepEqual(first.errors, []);
  near(first.volumes[0], 40 * 20 * 10, 1e-4);
  V.bindProjectVariables(doc, V.projectVariablesOf(shell(60)));
  const second = await build(doc, { solver }, first.engine);
  assert.deepEqual(second.errors, []);
  near(second.volumes[0], 60 * 20 * 10, 1e-4);
});

// ---------------------------------------------------------------- derived

/** A feed that is handed its documents directly, as the page's is handed them by the socket. */
function feedOf(docs, self, changed = () => {}) {
  return new DS.DerivedFeed({ self, signedIn: false, changed, nameOf: (id) => id, open: (docId) => ({ doc: () => docs[docId] || null, failed: () => (docs[docId] ? null : "there is no such document"), close() {} }), filtersFor: () => ({ filters: [], pending: () => false, close() {} }) });
}
const derived = (id, order, source, o = {}) => ({ id, type: "feature", featureType: "derived", name: id, order, params: { source, parts: "", surfaces: false, sketches: "", references: "", x: 0, y: 0, z: 0, rx: 0, ry: 0, rz: 0, at: 0, ...o } });

test("a derived part follows its source's dimension, keeps its names, and later features keep their references", async () => {
  const docs = { src: plate(10) };
  // the derived plate, moved 100 along X, with a fillet-free cut referring to its top face by name
  const user = studio([
    derived("d1", "A", "src", { x: 100 }),
    { id: "s2", type: "feature", featureType: "sketch", name: "s2", order: "B", params: { plane: { kind: "face", ref: { kind: "face", body: "d1:e1", name: "d1:d(e1:end:ra)" } }, sketch: { version: 1, entities: { c: { type: "point", x: 105, y: 5 }, k: { type: "circle", center: "c", r: 2 } }, constraints: {} } } },
    extrude("cut", "C", "s2", { operation: "remove", depth: 3, flip: true }),
  ]);
  const feed = feedOf(docs, "user");
  const first = await build(user, { filters: [feed.filter] });
  assert.deepEqual(first.errors, []);
  assert.deepEqual(first.engine.state.bodies.map((b) => b.id), ["d1:e1"]);
  near(first.volumes[0], 40 * 20 * 10 - Math.PI * 4 * 3, 1e-5);
  const box = first.result.bodies[0].mesh.bbox;
  near(box[0], 100); near(box[3], 140); near(box[5], 10);
  const names = first.engine.state.bodies[0].topo.faces.map((f) => f.name);
  assert.ok(names.includes("d1:d(e1:side:ra)") && names.includes("d1:d(e1:start:ra)"), names.join(" "));

  // the source gets thicker: the derived part follows, the sketch is still on its top face (now at z = 25)
  docs.src.items.get("e1").params.depth = 25;
  const second = await build(user, { filters: [feed.filter] }, first.engine);
  assert.deepEqual(second.errors, []);
  assert.equal(second.result.rebuiltFrom, 0);
  near(second.volumes[0], 40 * 20 * 25 - Math.PI * 4 * 3, 1e-5);
  near(second.result.bodies[0].mesh.bbox[5], 25);
  assert.equal(second.engine.state.bodies[0].id, "d1:e1");
  // nothing changed in the source: nothing is built again
  const third = await build(user, { filters: [feed.filter] }, first.engine);
  assert.equal(third.result.rebuiltFrom, 3);
  first.engine.dispose();
});

test("derived: parts by name, a sketch and a plane brought in and used, a turn, and a source's own variables", async () => {
  const src = studio([
    sketch("s1", "A", rect(0, 0, 40, 20, "r")), extrude("e1", "B", "s1", { depth: 10, $expr: { depth: "h" } }),
    sketch("s2", "C", rect(50, 0, 60, 10, "q")), extrude("e2", "D", "s2", { depth: 5 }),
    { id: "p1", type: "feature", featureType: "plane", name: "Mid plane", order: "E", params: { ...K.FEATURES.find((f) => f.type === "plane").defaults(), method: "offset", ref: { kind: "plane", plane: "top" }, distance: 7 } },
    { id: "v1", type: "variable", name: "h", expr: "12 mm", order: "A" },
    { id: "parts", type: "parts", names: { e2: "Foot" }, props: {} },
  ]);
  const docs = { src };
  const only = studio([derived("d1", "A", "src", { parts: "Foot" })]);
  const one = await build(only, { filters: [feedOf(docs, "only").filter] });
  assert.deepEqual(one.errors, []);
  assert.deepEqual(one.engine.state.bodies.map((b) => [b.id, b.name]), [["d1:e2", "Foot"]]);
  near(one.volumes[0], 10 * 10 * 5);
  // every part, by default, with the source's variable applied (h = 12)
  const all = await build(studio([derived("d1", "A", "src")]), { filters: [feedOf(docs, "all").filter] });
  assert.deepEqual(all.volumes.map((v) => Math.round(v)), [40 * 20 * 12, 500]);
  // a sketch of the source, turned a quarter about X, extruded here
  const sk = studio([derived("d1", "A", "src", { parts: "none", sketches: "s1", references: "Mid plane", rx: 90 }), extrude("e9", "B", "d1", { depth: 4 })]);
  const got = await build(sk, { filters: [feedOf(docs, "sk").filter] });
  assert.deepEqual(got.errors, []);
  near(got.volumes[0], 40 * 20 * 4);
  const bb = got.result.bodies[0].mesh.bbox;
  near(bb[3] - bb[0], 40); near(bb[5] - bb[2], 20, 1e-5); near(Math.abs(bb[4] - bb[1]), 4, 1e-5);
  const datum = got.result.datums.find((d) => d.featureId === "d1");
  assert.ok(datum && datum.kind === "plane"); near(datum.frame.origin[1], -7, 1e-9);
  // what is asked for and is not there is said, with what there is
  const bad = await build(studio([derived("d1", "A", "src", { parts: "Lid" })]), { filters: [feedOf(docs, "bad").filter] });
  assert.match(bad.errors[0], /no part called “lid”.*Part 1, Foot/);
});

test("derived: a source not read yet says so, a missing one says why, and a circle is refused by name", async () => {
  const waiting = new DS.DerivedFeed({ self: "u", signedIn: false, changed() {}, open: () => ({ doc: () => null, failed: () => null, close() {} }), filtersFor: () => ({ filters: [], pending: () => false, close() {} }) });
  const u = studio([derived("d1", "A", "src")]);
  const w = await build(u, { filters: [waiting.filter] });
  assert.match(w.errors[0], /has not been read yet/); assert.equal(waiting.pending, true);
  const none = await build(u, { filters: [feedOf({}, "u").filter] });
  assert.match(none.errors[0], /cannot be read: there is no such document/);
  const self = await build(u, { filters: [feedOf({ src: u }, "src").filter] });
  assert.match(self.errors[0], /cannot derive from itself/);
  // a → b → a
  const a = studio([derived("da", "A", "b")]), b = studio([derived("db", "A", "a")]);
  const round = await build(a, { filters: [feedOf({ a, b }, "a").filter] });
  assert.match(round.errors[0], /source part studio failed|has no parts yet/);
  const inner = IN.studioInputs(a, { filters: [feedOf({ a, b }, "a").filter] }).features[0].params.$source.features[0].params.$sourceError;
  assert.match(inner, /circle: a → b → a/);
  // a chain is fine: c derives from b2, which derives from the plate
  const docs = { p: plate(6), b2: studio([derived("db", "A", "p", { z: 10 })]) };
  const c = await build(studio([derived("dc", "A", "b2", { z: 5 })]), { filters: [feedOf(docs, "c").filter] });
  assert.deepEqual(c.errors, []);
  assert.deepEqual(c.engine.state.bodies.map((x) => x.id), ["dc:db:e1"]);
  near(c.result.bodies[0].mesh.bbox[2], 15); near(c.volumes[0], 40 * 20 * 6);
});

// ---------------------------------------------------------------- configurations

/** A bracket: a plate with a rib; Size (Small | Large) sets the plate's depth and a variable, Ribs (checkbox) suppresses the rib. */
function bracket() {
  const doc = studio([
    sketch("s1", "A", rect(0, 0, 40, 20, "r")), extrude("e1", "B", "s1", { depth: 5 }),
    sketch("s2", "C", rect(0, 0, 4, 20, "q")), extrude("rib", "D", "s2", { depth: 20, $expr: { depth: "ribHeight" } }),
    { id: "v1", type: "variable", name: "ribHeight", expr: "20 mm", order: "A" },
  ]);
  const ok = (r) => { assert.ok(r.ok, r.error); apply(doc, r.changes); return r.id; };
  const size = ok(C.addConfigInput(doc, { name: "Size", kind: "list", options: ["Small", "Large"] }));
  const ribs = ok(C.addConfigInput(doc, { name: "Ribs", kind: "checkbox", default: true }));
  const [small, large] = C.optionsOf(doc.items.get(size)).map((o) => o.id);
  const depth = ok(C.configColumn(doc, size, { target: "param", feature: "e1", key: "depth" }));
  const height = ok(C.configColumn(doc, size, { target: "variable", variable: "v1" }));
  apply(doc, C.setConfigCell(doc, size, large, depth, 12));
  apply(doc, C.setConfigCell(doc, size, large, height, "ribHeight_unused * 0 + 30 mm".replace("ribHeight_unused * 0 + ", "")));
  const off = ok(C.configColumn(doc, ribs, { target: "suppress", feature: "rib" }));
  apply(doc, C.setConfigCell(doc, ribs, "false", off, true));
  return { doc, size, ribs, small, large };
}
const PLATE = 40 * 20, RIB = 4 * 20;

test("a bracket with configurations Small and Large builds different volumes; a checkbox suppresses a feature", async () => {
  const { doc, size, ribs, large } = bracket();
  const small = await build(doc, { configuration: {} });
  assert.deepEqual(small.errors, []);
  near(small.volumes[0] + small.volumes[1], PLATE * 5 + RIB * 20);
  const big = await build(doc, { configuration: { [size]: large } }, small.engine);
  near(big.volumes[0] + big.volumes[1], PLATE * 12 + RIB * 30);
  const bare = await build(doc, { configuration: { [size]: large, [ribs]: false } }, small.engine);
  assert.equal(bare.volumes.length, 1); near(bare.volumes[0], PLATE * 12);
  assert.equal(bare.result.features.find((f) => f.id === "rib").status, "suppressed");
  // the document itself was not changed by any of it
  assert.equal(doc.items.get("e1").params.depth, 5); assert.equal(doc.items.get("v1").expr, "20 mm");

  // choices in words, their keys and labels
  const p = C.parseChoice(doc, "Size=Large, Ribs=false");
  assert.deepEqual(p.errors, []); assert.deepEqual(p.choice, { [size]: large, [ribs]: false });
  assert.deepEqual(C.parseChoice(doc, { size: "large" }).choice, { [size]: large });
  assert.deepEqual(C.parseChoice(doc, "Large").choice, { [size]: large });
  assert.match(C.parseChoice(doc, "Size=Huge").errors[0], /no option "Huge".*Small, Large/);
  assert.match(C.parseChoice(doc, "Colour=red").errors[0], /Size \(Small \| Large\), Ribs \(true \| false\)/);
  assert.equal(C.choiceKey(doc, {}), ""); assert.equal(C.choiceKey(doc, { [ribs]: true }), "");
  assert.equal(C.choiceKey(doc, p.choice), [`${size}=${large}`, `${ribs}=false`].sort().join("&"));
  assert.equal(C.choiceLabel(doc, {}), "Small, Ribs"); assert.equal(C.choiceLabel(doc, p.choice), "Large");
  assert.deepEqual(C.minimalChoice(doc, { [size]: large, [ribs]: true }), { [size]: large });
  assert.equal(C.minimalChoice(doc, { [size]: "gone" }), null);

  // the configuration in view is this page's, not the document's: it is what studioInputs uses when none is named
  C.setViewConfiguration(doc, { [size]: large });
  near((await build(doc, {}, small.engine)).volumes[0], PLATE * 12);
  assert.equal(V.variableValues(V.variablesOf(doc)).values.get("ribHeight"), 30);
  assert.equal(V.variableValues(V.variablesOf(doc)).values.get("Size"), 2, "an input is a variable: the place of the chosen option");
  C.setViewConfiguration(doc, null);
  near((await build(doc, {}, small.engine)).volumes[0], PLATE * 5);
  small.engine.dispose();
});

test("configurations: a number input is a variable with a range, a sketch dimension is configured, and cells merge by path", async () => {
  const solver = await SOLVER.loadSolver();
  const doc = studio([]);
  const ok = (r) => { assert.ok(r.ok, r.error); apply(doc, r.changes); return r.id; };
  const len = ok(C.addConfigInput(doc, { name: "Length", kind: "number", min: 50, max: 200, default: 100 }));
  const plan = M.planEdits(doc, K.FEATURES, [RECT(40), { op: "add", type: "extrude", name: "E", params: { profile: "S", depth: "Length / 10" } }], { solver });
  assert.deepEqual(plan.problems, []); apply(doc, plan.changes);
  const s1 = F.featuresOf(doc).find((f) => f.name === "S"), e1 = F.featuresOf(doc).find((f) => f.name === "E");
  const wid = Object.entries(s1.params.sketch.constraints).find(([, c]) => c.type === "distance" && c.value === 40)[0];
  const width = ok(C.addConfigInput(doc, { name: "Width", kind: "list", options: ["Narrow", "Wide"] }));
  const wide = C.optionsOf(doc.items.get(width))[1].id;
  const col = ok(C.configColumn(doc, width, { target: "dimension", feature: s1.id, constraint: wid }));
  apply(doc, C.setConfigCell(doc, width, wide, col, 70));
  near((await build(doc, { configuration: {}, solver })).volumes[0], 40 * 20 * 10, 1e-4);
  near((await build(doc, { configuration: { [len]: 150 }, solver })).volumes[0], 40 * 20 * 15, 1e-4);
  near((await build(doc, { configuration: { [len]: 900 }, solver })).volumes[0], 40 * 20 * 20, 1e-4);   // held to its range
  const w = await build(doc, { configuration: { [width]: wide }, solver });
  assert.deepEqual(w.errors, []); near(w.volumes[0], 70 * 20 * 10, 1e-4);
  assert.match(C.parseChoice(doc, "Length=20").errors[0], /from 50 to 200/);
  assert.equal(C.configColumn(doc, len, { target: "suppress", feature: e1.id }).ok, false);
  // a column is made once; a cell is its own path; emptying a cell lets the document's value through
  assert.deepEqual(C.configColumn(doc, width, { target: "dimension", feature: s1.id, constraint: wid }), { ok: true, id: col, changes: [] });
  const narrow = C.optionsOf(doc.items.get(width))[0].id;
  const c1 = C.setConfigCell(doc, width, narrow, col, 30);
  assert.deepEqual(c1[0].props.map((p) => p.path), [["values", narrow]]);
  apply(doc, c1);
  assert.deepEqual(C.setConfigCell(doc, width, narrow, col, 35)[0].props.map((p) => p.path), [["values", narrow, col]]);
  assert.deepEqual(C.setConfigCell(doc, width, narrow, col, 30), []);
  apply(doc, C.setConfigCell(doc, width, narrow, col, null));
  near((await build(doc, { configuration: {}, solver })).volumes[0], 40 * 20 * 10, 1e-4);
  // options: renamed, added, the last one kept; deleting an option takes its row
  const added = ok(C.setConfigOption(doc, width, { name: "Widest" }));
  assert.equal(C.setConfigOption(doc, width, { name: "wide" }).ok, false);
  ok(C.setConfigOption(doc, width, { option: "Widest", name: "XL" }));
  assert.deepEqual(C.optionsOf(doc.items.get(width)).map((o) => o.name), ["Narrow", "Wide", "XL"]);
  ok(C.deleteConfigOption(doc, width, "Wide"));
  assert.equal(doc.items.get(width).values[wide], undefined);
  assert.ok(added);
  // what an assistant reads
  const json = C.configurationsJson(doc);
  assert.deepEqual(json[0], { name: "Length", kind: "number", variable: "Length", min: 50, max: 200, unit: "mm", default: 100 });
  assert.deepEqual(Object.keys(json[1].rows), ["Narrow", "XL"]);
  // a reader that knows nothing of configurations keeps the items
  const again = I.parseItemDoc(I.serializeItemDoc(doc), "part-studio");
  assert.deepEqual(C.configInputsOf(again).map((i) => i.name), ["Length", "Width"]);
});

test("a derived part takes a configuration of its source", async () => {
  const { doc, size, large } = bracket();
  const user = studio([derived("d1", "A", "src", { parts: "e1", configuration: { [size]: large } })]);
  const got = await build(user, { filters: [feedOf({ src: doc }, "user").filter] });
  assert.deepEqual(got.errors, []); near(got.volumes[0], PLATE * 12);
});

// ---------------------------------------------------------------- the assistant's edits, and assemblies

test("the assistant sets project variables and configures a part studio; a plan on the side sees what it set", async () => {
  const doc = plate(5);
  const projectItems = [{ id: "pvar:1", type: "project-variable", name: "wall", expr: "2 mm", order: "A" }];
  V.bindProjectVariables(doc, V.projectVariablesOf(projectItems));
  const plan = M.planEdits(doc, K.FEATURES, [
    { op: "set_variable", name: "plateT", value: "6 mm", project: true },
    { op: "set", feature: "e1", params: { depth: "plateT + wall" } },
    { op: "configure", input: "Size", options: ["Small", "Large"], set: { Large: { "e1.depth": "plateT * 2", "e1.suppressed": false } } },
    { op: "configure", input: "Lid", kind: "checkbox", set: { false: { "e1.suppressed": true } }, default: true },
  ], { projectItems });
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.project.length, 1); assert.equal(plan.project[0].kind, "ADDED"); assert.equal(plan.project[0].item.name, "plateT");
  assert.equal(plan.after.items.get("e1").params.depth, 8);
  // the plan's document is built with the project variable it added, in each configuration
  near((await build(plan.after, { configuration: {} })).volumes[0], 800 * 8);
  near((await build(plan.after, { configuration: C.parseChoice(plan.after, "Large").choice })).volumes[0], 800 * 12);
  assert.equal((await build(plan.after, { configuration: C.parseChoice(plan.after, "Lid=false").choice })).volumes.length, 0);
  apply(doc, plan.changes);
  assert.deepEqual(M.variablesJson(doc), []);
  assert.deepEqual(C.configurationsJson(doc).map((i) => [i.name, i.kind, i.default]), [["Size", "list", "Small"], ["Lid", "checkbox", true]]);
  // what is wrong is said with what there is
  const bad = (edits) => M.planEdits(doc, K.FEATURES, edits, { projectItems }).problems.join(" ");
  assert.match(bad([{ op: "configure", input: "Size", set: { Huge: { "e1.depth": 1 } } }]), /no option "Huge". It has: Small, Large/);
  assert.match(bad([{ op: "configure", input: "Size", set: { Large: { "e1.width": 1 } } }]), /has no parameter "width"/);
  assert.match(bad([{ op: "configure", input: "Size", set: { Large: { "#nope": 1 } } }]), /no variable "nope"/);
  assert.match(bad([{ op: "configure", input: "Size", kind: "number" }]), /kind cannot be changed/);
  assert.match(bad([{ op: "set_variable", name: "t", value: "missing * 2", project: true }]), /no value/);
  assert.match(bad([{ op: "delete_variable", name: "nope", project: true }]), /no project variable "nope".*wall/);
  assert.match(M.planEdits(doc, K.FEATURES, [{ op: "set_variable", name: "x", value: 1, project: true }]).problems[0], /cannot be reached/);
  // a local variable that hides a project one is marked
  apply(doc, M.planEdits(doc, K.FEATURES, [{ op: "set_variable", name: "wall", value: "3 mm" }], { projectItems }).changes);
  assert.deepEqual(M.variablesJson(doc), [{ name: "wall", expr: "3 mm", hides_project_variable: true, value: 3, used_by: 1 }]);
  assert.ok(M.EDIT_OPS.includes("configure"));
});

test("an assembly instance stores its part's configuration, and the bill of materials lists each configuration apart", () => {
  const inst = (id, source) => ({ id, type: "instance", name: id, order: id, source, transform: AF.IDENTITY.slice() });
  const small = { kind: "part", docId: "d1", body: "e1" }, large = { kind: "part", docId: "d1", body: "e1", configuration: { "cfg:a": "opt2" }, configurationName: "Large" };
  assert.equal(AF.configurationKey(small), ""); assert.equal(AF.configurationKey(large), "@cfg:a=opt2");
  assert.equal(AF.configurationOf({ ...small, configuration: {} }), null);
  assert.equal(AF.configurationName(large), "Large"); assert.equal(AF.configurationName(small), "");
  const rows = BOM.combinedBom({ instances: [inst("i1", small), inst("i2", large), inst("i3", large), inst("i4", small), inst("i5", small)], docs: [{ docId: "d1", path: "Bracket.jpart", docType: "part_studio" }], parts: { d1: { e1: { name: "Bracket" } } } });
  assert.deepEqual(rows.map((r) => [r.name, r.quantity, r.configuration, r.key]), [["Bracket", 3, undefined, "part:d1:e1"], ["Bracket (Large)", 2, "Large", "part:d1:e1@cfg:a=opt2"]]);
  assert.equal(BOM.bomRowJson(rows[1]).configuration, "Large");

  // an assembly's own configuration: an instance left out, and another's part in another configuration
  const doc = I.newItemDoc("assembly", [{ id: "assembly", type: "assembly", units: "mm" }, inst("i1", small), inst("i2", small)]);
  const ok = (r) => { assert.ok(r.ok, r.error); apply(doc, r.changes); return r.id; };
  const input = ok(C.addConfigInput(doc, { name: "Variant", kind: "list", options: ["Base", "Pro"] }));
  const pro = C.optionsOf(doc.items.get(input))[1].id;
  apply(doc, C.setConfigCell(doc, input, pro, ok(C.configColumn(doc, input, { target: "suppress", instance: "i1" })), true));
  apply(doc, C.setConfigCell(doc, input, pro, ok(C.configColumn(doc, input, { target: "configuration", instance: "i2" })), { "cfg:a": "opt2" }));
  assert.deepEqual(AF.configuredAssembly(doc, {}).instances.map((i) => [!!i.suppressed, AF.configurationKey(i.source)]), [[false, ""], [false, ""]]);
  assert.deepEqual(AF.configuredAssembly(doc, { [input]: pro }).instances.map((i) => [!!i.suppressed, AF.configurationKey(i.source)]), [[true, ""], [false, "@cfg:a=opt2"]]);
  assert.equal(AF.instancesOf(doc)[0].suppressed, undefined);
});

test("the assistant's catalogue names the new op, and the reuse page is there", () => {
  const tools = JSON.parse(fs.readFileSync(path.join(server, "web", "domains", "mechanical", "mcp", "tools.json"), "utf8"));
  const by = (n) => tools.find((t) => t.name === n).input_schema.properties;
  assert.deepEqual(by("cad_edit_features").edits.items.properties.op.enum, M.EDIT_OPS);
  for (const t of ["cad_get_bodies", "cad_export", "cad_render_view"]) assert.equal(by(t).configuration.type, "string", t);
  const page = REF.reference("reuse");
  for (const word of ["project: true", "derived", "configure", "configuration"]) assert.ok(page.includes(word), word);
});

// ---------------------------------------------------------------- a document built once (Compare, the enclosure studio)
test("a caller that builds once waits for its Derived sources, and for the sources of those: settledInput", async () => {
  // c derives from b2, which derives from the plate p; every document arrives a little after it is asked for, as from a socket
  const docs = { p: plate(10), b2: studio([derived("db", "A", "p")]) };
  const user = studio([derived("dc", "A", "b2", { x: 50 })]);
  const asked = [];
  const late = (self) => new DS.DerivedFeed({ self, signedIn: false, changed() {}, nameOf: (id) => id,
    open: (docId, changed) => { let doc = null; asked.push(docId); setTimeout(() => { doc = docs[docId] || null; changed(); }, 15); return { doc: () => doc, failed: () => null, close() {} }; },
    filtersFor: () => ({ filters: [], pending: () => false, close() {} }) });
  // built at once, as Compare and the enclosure studio used to: the source is not there yet, and the feature says so
  const cold = late("user");
  const first = await build(user, { filters: [cold.filter] });
  assert.equal(first.errors.length, 1); assert.match(first.errors[0], /read|wait|not/i);
  assert.equal(first.engine.state.bodies.length, 0);
  first.engine.dispose(); cold.close();
  // waited for: both levels have arrived, and the part is the plate, moved
  const feed = late("user");
  let made = 0;
  const input = await DS.settledInput([feed], () => { made++; return IN.studioInputs(user, { filters: [feed.filter] }); });
  assert.ok(made >= 2, "the input was made again once the sources had come");
  assert.ok(!feed.pending);
  assert.ok(asked.includes("b2") && asked.includes("p"));
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const r = await engine.regenerate(input.features, input.rollback);
  assert.deepEqual(r.features.filter((f) => f.status === "error").map((f) => f.message), []);
  assert.deepEqual(engine.state.bodies.map((b) => b.id), ["dc:db:e1"]);
  near(k.volume(engine.state.bodies[0].shape), 40 * 20 * 10, 1e-6);
  near(r.bodies[0].mesh.bbox[0], 50);
  engine.dispose(); feed.close();
  // nothing to wait for: the input is made once
  const still = feedOf(docs, "user"); made = 0;
  await DS.settledInput([still], () => { made++; return IN.studioInputs(plate(5), { filters: [still.filter] }); });
  assert.equal(made, 1);
});

module.exports = { mod: mod.exports, bracket, plate, studio, build, boot };
