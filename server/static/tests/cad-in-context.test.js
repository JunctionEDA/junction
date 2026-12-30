// Node test for Edit in context: the assembly's other parts placed around the edited one
// (web/domains/assembly/document/context.ts contextItems) and shown in its part studio as reference geometry
// (web/domains/mechanical/features/assembly-context.ts; its sources fed by document/derived-sources.ts).
// Run: node server/static/tests/cad-in-context.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");

const K = load("domains/mechanical/kernel/index.ts");
const C = load("domains/assembly/document/context.ts");
const I = load("shared/itemdoc/itemdoc.ts");
const F = load("domains/assembly/document/format.ts");
const D = load("domains/mechanical/document/derived-sources.ts");

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}
const rect = (x0, y0, x1, y1, p) => ({
  [`${p}1`]: { type: "point", x: x0, y: y0 }, [`${p}2`]: { type: "point", x: x1, y: y0 }, [`${p}3`]: { type: "point", x: x1, y: y1 }, [`${p}4`]: { type: "point", x: x0, y: y1 },
  [`${p}a`]: { type: "line", a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: "line", a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: "line", a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: "line", a: `${p}4`, b: `${p}1` },
});
const sketch = (id, entities, plane = { kind: "plane", plane: "top" }) => ({ id, type: "sketch", name: id, suppressed: false, params: { plane, sketch: { version: 1, entities, constraints: {} } } });
const extrude = (id, sk, o = {}) => ({ id, type: "extrude", name: id, suppressed: false, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth: 10, flip: false, targets: [], ...o } });
const inst = (id, name, source, transform, order) => ({ id, type: "instance", name, order, source, transform });
const T = (x, y, z) => [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z];

const asm = () => I.newItemDoc(F.ASSEMBLY_KIND, [
  { id: "assembly", type: "assembly", units: "mm" },
  inst("box", "Box <1>", { kind: "part", docId: "studioA", body: "e1" }, T(0, 0, 0), "a"),
  inst("lid", "Lid <1>", { kind: "part", docId: "studioB", body: "e1" }, T(0, 0, 20), "b"),
  inst("sub", "Hinge <1>", { kind: "assembly", docId: "asmH" }, T(50, 0, 0), "c"),
  inst("pcb", "Board <1>", { kind: "board", docId: "pcb1" }, T(0, 0, 5), "d"),
]);
const hinge = () => I.newItemDoc(F.ASSEMBLY_KIND, [{ id: "assembly", type: "assembly" }, inst("leaf", "Leaf <1>", { kind: "part", docId: "studioC", body: "e1" }, T(0, 10, 0), "a")]);

test("the other parts are placed in the lid's own space, through sub-assemblies", () => {
  const r = C.contextItems(asm(), "lid", (id) => (id === "asmH" ? hinge() : null));
  assert.deepEqual(r.items.map((i) => i.instance), ["box", "sub/leaf"]);
  assert.deepEqual(r.items[0].matrix, T(0, 0, -20));
  assert.deepEqual(r.items[1].matrix, T(50, 10, -20));
  assert.equal(r.items[1].name, "Hinge <1> / Leaf <1>");
  assert.ok(r.notes.some((n) => /board/.test(n)), r.notes.join(" "));
  assert.throws(() => C.contextItems(asm(), "sub", () => null), /Only a part/);
});

test("the context parts are reference bodies, pickable, and a lid feature can extrude up to the box", async () => {
  const k = await boot();
  const box = [sketch("s1", rect(0, 0, 40, 30, "b")), extrude("e1", "s1", { depth: 10 })];
  const { items } = C.contextItems(asm(), "lid", () => null);
  // the lid's studio: the context, then a plate at z = 0 (the lid sits 20 above the box), extruded down to the box's top
  const ctxFeature = { id: "ctx", type: "assembly-context", name: "Context", suppressed: false, params: { assembly: "asm1", assemblyName: "Assembly 1", instance: "lid", instanceName: "Lid <1>", items } };
  // the sources as the feed hands them over
  const feed = new D.DerivedFeed({ self: "studioB", signedIn: true, changed() {}, open: (docId) => ({ doc: () => (docId === "studioA" ? studioDoc(box) : null), failed: () => (docId === "studioA" ? null : "not found"), close() {} }), filtersFor: () => ({ filters: [], pending: () => false, close() {} }) });
  const fed = feed.filter([ctxFeature]);
  assert.ok(fed[0].params.$sources.studioA, "the box's studio is fed");
  const lid = [fed[0], sketch("s2", rect(5, 5, 35, 25, "l")), extrude("e2", "s2", { depth: 2 })];
  const engine = new K.RegenEngine(k, K.FEATURES);
  let r = await engine.regenerate(lid, lid.length);
  assert.ok(r.features.every((f) => f.status !== "error"), JSON.stringify(r.features));
  const ref = engine.state.bodies.find((b) => b.reference);
  assert.ok(ref, "the box is there as reference geometry");
  assert.equal(ref.name, "Box <1>");
  assert.ok(Math.abs(k.volume(ref.shape) - 40 * 30 * 10) < 1e-6);
  const top = ref.topo.faces.find((f) => Math.abs(k.centre(f.shape, "face")[2] + 10) < 1e-6);
  assert.ok(top && top.name.startsWith("ctx:box:d("), top && top.name);
  // a boss from the lid down to the box's top face: 10 mm (from z = 0 to z = -10)
  lid.push(sketch("s3", { c: { type: "point", x: 20, y: 15 }, h: { type: "circle", center: "c", r: 2 } }), extrude("e3", "s3", { operation: "add", endType: "upToFace", face: { kind: "face", body: ref.id, name: top.name }, flip: true }));
  r = await engine.regenerate(lid, lid.length);
  assert.ok(r.features.every((f) => f.status !== "error"), JSON.stringify(r.features));
  const own = engine.state.bodies.filter((b) => !b.reference);
  assert.equal(own.length, 1);
  assert.ok(Math.abs(k.volume(own[0].shape) - (30 * 20 * 2 + Math.PI * 4 * 10)) < 1e-3, String(k.volume(own[0].shape)));
  feed.close();
});

function studioDoc(features) {
  const S = load("domains/mechanical/document/format.ts");
  const doc = I.parseItemDoc(S.newPartStudioText(), S.PART_STUDIO_KIND);
  features.forEach((f, n) => doc.items.set(f.id, { ...f, type: "feature", featureType: f.type, order: String.fromCharCode(98 + n) }));
  return doc;
}
