// Node test for sheet metal and frames as an AI assistant reaches them over MCP (web/domains/mechanical/mcp):
// every option of the sheet metal and frame features is a parameter in the feature's schema, so the catalogue
// documents it and an edit sets it; the sheet metal table is rows of data.  Driven below the network, on the
// real kernel.
// Run: node server/static/tests/cad-sm-frames-mcp.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");

const M = load("domains/mechanical/mcp/model.ts");
const C = load("domains/mechanical/mcp/catalog.ts");
const K = load("domains/mechanical/kernel/index.ts");
const F = load("domains/mechanical/document/format.ts");
const IN = load("domains/mechanical/document/inputs.ts");
const I = load("shared/itemdoc/itemdoc.ts");

const emptyDoc = () => I.parseItemDoc(F.newPartStudioText(), "part-studio");
const apply = (doc, plan) => { assert.ok(!plan.error, plan.error); assert.deepEqual(plan.problems || [], []); I.applyChanges(doc, plan.changes); return doc; };
let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}
async function build(doc) {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const input = IN.studioInputs(doc);
  const result = await engine.regenerate(input.features, input.rollback);
  const bodies = engine.state.bodies.map((b) => ({ id: b.id, name: b.name, createdBy: b.createdBy, mesh: result.bodies.find((r) => r.id === b.id).mesh }));
  const features = F.featuresOf(doc);
  return { k, engine, result, bodies, features, failed: result.features.filter((r) => r.status === "error").map((r) => ({ name: features.find((f) => f.id === r.id).name, message: r.message || "" })) };
}
const staged = (doc, edits, o = {}) => M.planStaged(doc, K.FEATURES, edits, o, async (d) => { const b = await build(d); return { bodies: b.bodies, failed: b.failed }; });
const service = (b, name, args) => K.SERVICES.find((s) => s.name === name).run({ oc: b.k.oc, k: b.k, state: b.engine.state, fail: (m) => new K.FeatureError(m) }, args);
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
const statusOf = (b, name) => { const f = b.features.find((x) => x.name === name); return b.result.features.find((r) => r.id === f.id); };

test("the catalogue documents the sheet metal and frame options: each is a parameter with its values", () => {
  const doc = (type) => C.featureCatalog(K.FEATURES, { type }).result.feature_types[0];
  const keys = (type) => doc(type).parameters.map((p) => p.key || p.name);
  const has = (type, list) => { const k = keys(type); for (const x of list) assert.ok(k.includes(x), `${type} has no ${x}: ${k.join(" ")}`); };
  has("sm-model", ["method", "allowance", "bendAllowance", "bendDeduction", "material", "rolledK", "rollBottom", "rollTop", "rollHeight", "rollSweep", "cornerType", "cornerSizing", "cornerSize"]);
  has("sm-flange", ["alignment", "lengthType", "upTo", "upToOffset", "angleType", "alignTo", "offset", "start", "end", "mitre", "mitreStart", "mitreEnd"]);
  has("sm-hem", ["hemType", "offset", "start", "end"]);
  has("sm-jog", ["line", "offset", "angle", "fixed"]);
  has("sm-table", ["models", "table"]);
  has("sm-finish", ["check", "minRadius", "minFlange"]);
  has("frame", ["family", "size_square_tube", "size_t_slot", "profileSketch", "profileName", "align", "angle", "mirror", "corner", "flipCorner", "material", "tag"]);
  has("frame-gusset", ["shape", "lengthB", "position", "tag"]);
  has("frame-end-cap", ["offset", "tag"]);
  has("frame-cut-list", ["tags"]);
  const text = JSON.stringify(doc("sm-table"));
  assert.match(text, /rows/);   // how to give the rows as data is said with the parameter
  const frame = JSON.stringify(doc("frame"));
  for (const word of ["HSS2x2x1/8", "HEB200", "W8x18", "45x90", "Pipe2SCH40", "cope", "custom"]) assert.ok(frame.includes(word), word);
  // every new type is found by a search, under its family
  for (const [q, type] of [["jog", "sm-jog"], ["bend table", "sm-table"]]) assert.ok(C.featureCatalog(K.FEATURES, { query: q }).result.feature_types.some((f) => f.type === type), q);
});

test("over MCP: a rolled cone; a tray with mitred flanges, its bend table edited as rows; a coped frame with its cut list", async () => {
  // a cone
  let doc = emptyDoc();
  apply(doc, await staged(doc, [{ op: "add", type: "sm-model", name: "Cone", params: { method: "roll", thickness: 1.5, rollBottom: 120, rollTop: 60, rollHeight: 80, rollSweep: 360, rolledK: 0.5, gap: 0.5 } }]));
  let b = await build(doc);
  assert.deepEqual(b.failed, []);
  let flat = (await service(b, "sm-flat-pattern", { dxf: true })).models[0].pieces[0];
  const alpha = Math.atan2(30, 80), n0 = 60 + 0.75 * Math.cos(alpha), n1 = 30 + 0.75 * Math.cos(alpha);
  const arcs = flat.curves.filter((c) => c.kind === "arc").sort((x, y) => x.r - y.r);
  near(arcs[1].r, n0 / Math.sin(alpha), 1e-9);
  // open at a seam: the short arc is the small end's neutral circumference less the gap
  near(arcs[0].r * (arcs[0].end - arcs[0].start), 2 * Math.PI * n1 - 0.5, 1e-9);

  // a tray: a plate, flanges on all four edges leaning in, mitred; material from a table
  doc = emptyDoc();
  apply(doc, await staged(doc, [
    { op: "add", type: "sketch", ref: "s", plane: "top", shapes: [{ type: "rectangle", x1: 0, y1: 0, x2: 120, y2: 80 }] },
    { op: "add", type: "sm-model", ref: "m", name: "Tray", params: { profile: "$s", thickness: 1, radius: 1, allowance: "material", material: "aluminium-soft" } },
    { op: "add", type: "sm-flange", name: "Walls", params: { edges: [{ kind: "face", body: "$m", pick: { type: "plane", normal: "-y" } }, { kind: "face", body: "$m", pick: { type: "plane", normal: "+x" } }, { kind: "face", body: "$m", pick: { type: "plane", normal: "+y" } }, { kind: "face", body: "$m", pick: { type: "plane", normal: "-x" } }], length: 15, angle: 120, mitre: "auto" } },
  ]));
  b = await build(doc);
  assert.deepEqual(b.failed, []);
  flat = (await service(b, "sm-flat-pattern", {})).models[0].pieces[0];
  assert.equal(flat.bends.length, 4);
  for (const x of flat.bends) near(x.k, 0.33);   // radius ÷ thickness = 1: the soft row
  assert.equal(flat.overlap, 0);
  const t = 1, strips = flat.bends.reduce((n, x) => n + x.allowance * x.length, 0);
  const parts = (flat.area - strips) * t + flat.bends.reduce((n, x) => n + ((x.angle * Math.PI) / 360) * ((x.radius + t) ** 2 - x.radius ** 2) * x.length, 0);
  near(b.k.volume(b.engine.state.bodies[0].shape), parts, 1e-6);   // nothing runs into anything
  // the table: one bend a larger radius, one a rip
  const ids = flat.bends.map((x) => x.id);
  apply(doc, await staged(doc, [{ op: "add", type: "sm-table", name: "Table", params: { rows: [{ bend: ids[0], radius: 2.5, kFactor: 0.42 }, { bend: ids[2], joint: "rip" }] } }]));
  b = await build(doc);
  assert.deepEqual(b.failed, []);
  const told = statusOf(b, "Table");
  assert.match(told.info, new RegExp(`${ids[0].replace(".", "\\.")}: 120° (up|down), radius 2\\.5, K 0\\.42`));
  assert.match(told.info, new RegExp(`${ids[2].replace(".", "\\.")} is a rip`));
  const pieces = (await service(b, "sm-flat-pattern", {})).models[0].pieces;
  assert.equal(pieces.length, 2);
  // a parameter that is not one is refused with the ones there are
  const bad = await staged(doc, [{ op: "add", type: "sm-flange", params: { edges: [], miter: "auto" } }]);
  assert.match(bad.problems[0], /sm-flange has no parameter "miter".*mitre/);

  // a frame of inch tube with coped corners, tagged, and its cut list
  doc = emptyDoc();
  apply(doc, await staged(doc, [
    { op: "add", type: "sketch", ref: "p", plane: "top", shapes: [{ type: "line", x1: 0, y1: 0, x2: 400, y2: 0 }, { type: "line", x1: 400, y1: 0, x2: 400, y2: 250 }] },
    { op: "add", type: "frame", name: "Rails", params: { path: [{ kind: "sketch", feature: "$p", entity: "l1" }], family: "round-tube", size_round_tube: "Pipe1SCH40", corner: "cope", tag: "rails" } },
    { op: "add", type: "frame-cut-list", name: "Cuts", params: {} },
  ], {}));
  b = await build(doc);
  assert.deepEqual(b.failed, [], JSON.stringify(b.failed));
  const cuts = (await service(b, "frame-cut-list", { csv: true })).tables[0];
  assert.deepEqual(cuts.rows.map((r) => [r.description, r.tag, r.end1 === "cope" || r.end2 === "cope"]), [["Pipe 1 SCH 40", "rails", false], ["Pipe 1 SCH 40", "rails", true]]);
  assert.match(statusOf(b, "Cuts").info, /Pipe 1 SCH 40 \[rails\].*cope.*Total mass: [\d.]+ kg/);
  assert.ok(cuts.totals.mass > 1.5 && cuts.totals.mass < 1.8, String(cuts.totals.mass));   // 0.65 m of 1 in schedule 40 pipe: 2.5 kg/m
});
