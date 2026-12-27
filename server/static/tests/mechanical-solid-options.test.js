// Node test for the deeper options of the solid features (web/domains/mechanical/features): Hole (single
// locations, start from the part, up to next / face, the standards tables, tapped holes with their thread data,
// callouts), External thread, Extrude (up to vertex / part, offsets, start offset and start face, a direction,
// thin walls from open curves, a second direction with an end of its own), Revolve (thin, two angles, up to
// face), Split (by a surface, by sketch curves), Split face, Boolean offset, Shell and Draft.  The real
// OpenCascade build runs here, and every option is checked by volume or by where a face ends up.
// Run: node server/static/tests/mechanical-solid-options.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const server = path.join(__dirname, "..", "..");
const esbuild = require(path.join(server, "node_modules", "esbuild"));

execFileSync(process.execPath, [path.join(server, "scripts", "gen-cad-registry.mjs")]);
const bundle = esbuild.buildSync({ entryPoints: [path.join(server, "web", "domains", "mechanical", "kernel", "index.ts")], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" });
const M = { exports: {} }; new Function("module", "exports", "require", bundle.outputFiles[0].text)(M, M.exports, require);
const K = M.exports;
const { load } = require("./cad-load");
const STD = load("domains/mechanical/features/_hole-standards.ts");

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}

// ---- document helpers
const rect = (x0, y0, x1, y1, p) => ({
  [`${p}1`]: { type: "point", x: x0, y: y0 }, [`${p}2`]: { type: "point", x: x1, y: y0 }, [`${p}3`]: { type: "point", x: x1, y: y1 }, [`${p}4`]: { type: "point", x: x0, y: y1 },
  [`${p}a`]: { type: "line", a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: "line", a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: "line", a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: "line", a: `${p}4`, b: `${p}1` },
});
const circle = (x, y, r, p) => ({ [`${p}c`]: { type: "point", x, y }, [p]: { type: "circle", center: `${p}c`, r } });
const top = { kind: "plane", plane: "top" };
const onFace = (body, name) => ({ kind: "face", ref: { kind: "face", body, name } });
const face = (body, name) => ({ kind: "face", body, name });
const sketch = (id, entities, plane = top) => ({ id, type: "sketch", name: id, suppressed: false, params: { plane, sketch: { version: 1, entities, constraints: {} } } });
const feat = (type, id, params) => ({ id, type, name: id, suppressed: false, params });
const defaults = (type) => K.FEATURES.find((f) => f.type === type).defaults();
const extrude = (id, sk, o = {}) => feat("extrude", id, { ...defaults("extrude"), profile: { sketch: sk, regions: null }, ...o });
const hole = (id, sk, o = {}) => feat("hole", id, { ...defaults("hole"), points: sk ? { sketch: sk, regions: null } : null, ...o });
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
const okAll = (r) => assert.ok(r.features.every((f) => f.status === "ok"), JSON.stringify(r.features.filter((f) => f.status !== "ok")));
const body = (engine, id) => { const b = engine.state.bodies.find((x) => x.id === id); assert.ok(b, `body ${id} among ${engine.state.bodies.map((x) => x.id)}`); return b; };
const vol = (k, engine, id) => k.volume(id ? body(engine, id).shape : engine.state.bodies[0].shape);
const names = (engine, id) => body(engine, id).topo.faces.map((f) => f.name).sort();
const faceAt = (k, engine, id, name) => { const f = body(engine, id).topo.faces.find((x) => x.name === name); assert.ok(f, `${name} in ${names(engine, id).join(", ")}`); return k.centre(f.shape, "face"); };
const box = (k, shape) => { const b = new k.oc.Bnd_Box(); k.oc.BRepBndLib.Add(shape, b, false); const o = [b.GetXMin(), b.GetYMin(), b.GetZMin(), b.GetXMax(), b.GetYMax(), b.GetZMax()]; b.delete(); return o; };
const unique = (engine) => { for (const b of engine.state.bodies) for (const g of ["faces", "edges", "vertices"]) assert.equal(new Set(b.topo[g].map((x) => x.name)).size, b.topo[g].length, `${g} names are unique in ${b.id}`); };
async function run(doc, n = doc.length) {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const r = await engine.regenerate(doc, n);
  return { k, engine, r };
}
async function call(k, engine, name, args) {
  const svc = K.SERVICES.find((s) => s.name === name);
  assert.ok(svc, `service ${name}`);
  const mine = []; k.scope = mine;
  try { return JSON.parse(JSON.stringify(await svc.run({ oc: k.oc, k, state: engine.state, fail: (m) => new Error(m) }, args))); }
  finally { k.scope = null; for (const o of mine.reverse()) { try { o.delete(); } catch (e) { /* gone */ } } }
}
// a 40 × 20 × 10 block on the Top plane: e1
const block = () => [sketch("s1", rect(0, 0, 40, 20, "r")), extrude("e1", "s1")];
const R = 1.7, PI = Math.PI;   // an M3 normal clearance hole is ∅3.4

// ---------------------------------------------------------------- the tables
test("hole standards: ISO coarse and fine M1 … M64, UNC, UNF, NPT, BSPP; fits, tap drills, callouts", () => {
  const S = STD.HOLE_SERIES;
  assert.deepEqual(Object.keys(S), ["iso", "isoFine", "unc", "unf", "npt", "bspp"]);
  assert.equal(S.iso.sizes[0].id, "M1"); assert.equal(S.iso.sizes[S.iso.sizes.length - 1].id, "M64");
  assert.equal(S.isoFine.sizes[0].id, "M1×0.2"); assert.equal(S.isoFine.sizes[S.isoFine.sizes.length - 1].id, "M64×4");
  const of = (s, id) => { const z = S[s].sizes.find((x) => x.id === id); assert.ok(z, id); return z; };
  // the nine sizes the feature had before keep their numbers exactly
  assert.deepEqual([of("iso", "M3").tap, of("iso", "M3").clearance, of("iso", "M3").cbore, of("iso", "M3").csink], [2.5, [3.2, 3.4, 3.6], [6.5, 3.3], 6.9]);
  assert.deepEqual([of("iso", "M12").tap, of("iso", "M12").clearance, of("iso", "M12").cbore, of("iso", "M12").csink], [10.2, [13, 13.5, 14.5], [20, 13], 27.3]);
  assert.deepEqual([of("iso", "M64").pitch, of("iso", "M64").tap, of("iso", "M64").clearance], [6, 58, [66, 70, 74]]);
  near(of("isoFine", "M10×1").tap, 9); near(of("isoFine", "M10×1").pitch, 1);
  near(of("unc", "1/4-20 UNC").d, 6.35); near(of("unc", "1/4-20 UNC").pitch, 1.27); near(of("unc", "1/4-20 UNC").tap, 5.11); near(of("unc", "1/4-20 UNC").clearance[1], 7.14);
  near(of("unf", "#10-32 UNF").tap, 4.04); assert.equal(of("unf", "#10-32 UNF").csinkAngle, 82);
  near(of("npt", "1/8-27 NPT").tap, 8.43); assert.equal(of("npt", "1/8-27 NPT").clearance, null); near(of("npt", "1/8-27 NPT").taper, 1 / 32);
  near(of("bspp", "G 1/4").d, 13.157); near(of("bspp", "G 1/4").tap, 11.8);
  for (const s of Object.values(S)) for (const z of s.sizes) {
    assert.ok(z.tap > 0 && z.tap < z.d, `${z.id}: the tap drill is under the major diameter`);
    if (!s.pipe) assert.ok(z.d - z.tap < 1.6 * z.pitch, `${z.id}: the tap drill leaves a thread`);
    if (z.clearance) assert.ok(z.d < z.clearance[0] && z.clearance[0] <= z.clearance[1] && z.clearance[1] <= z.clearance[2], `${z.id}: clearances grow`);
    assert.ok(z.cbore[0] > (z.clearance ? z.clearance[2] : z.tap) && z.csink > (z.clearance ? z.clearance[1] : z.tap), `${z.id}: the head seat is wider than the hole`);
  }
  assert.equal(new Set(Object.values(S).flatMap((s) => s.sizes.map((z) => z.id))).size, Object.values(S).reduce((n, s) => n + s.sizes.length, 0), "size ids are unique across the series");
  // parameters stored before there were series still mean what they did
  assert.equal(STD.seriesOf({ standard: "M3" }), "iso"); assert.equal(STD.seriesOf({ standard: "custom" }), "custom"); assert.equal(STD.seriesOf({ series: "unc", standard: "custom" }), "unc");
  assert.equal(STD.holeCallout({ count: 4, kind: "cbore", diameter: 3.4, depth: null, cboreDiameter: 6, cboreDepth: 3.4 }), "4x ∅3.4 THRU ⌴ ∅6 ↧3.4");
  assert.equal(STD.holeCallout({ count: 1, kind: "csink", diameter: 3.4, depth: 8, csinkDiameter: 6.9, csinkAngle: 90 }), "∅3.4 ↧8 ⌵ ∅6.9 × 90°");
  assert.equal(STD.threadCallout("M6", "6H", 12), "M6 - 6H ↧12");
});

test("the Hole dialog has the new parameters, and the assistant is told of them", () => {
  const def = K.FEATURES.find((f) => f.type === "hole"), keys = def.schema.map((f) => f.key);
  for (const key of ["points", "locations", "direction", "startFrom", "series", "standard", "size_isoFine", "size_unc", "size_unf", "size_npt", "size_bspp", "fit", "endType", "endFace", "threadFull", "threadDepth", "threadClass", "threadStyle", "leftHand"]) assert.ok(keys.includes(key), key);
  assert.deepEqual(def.schema.find((f) => f.key === "endType").options.map((o) => o.value), ["through", "blind", "upToNext", "upToFace"]);
  // what cad_feature_types { type: "hole" } answers: every parameter with what it stores, and an example
  const cat = load("domains/mechanical/mcp/catalog.ts");
  const doc = cat.typeDoc(def);
  const told = doc.parameters.map((f) => f.key);
  for (const key of ["locations", "direction", "startFrom", "series", "size_unc", "size_npt", "endFace", "threadDepth", "threadClass", "threadStyle"]) assert.ok(told.includes(key), key);
  assert.equal(doc.defaults.startFrom, "part"); assert.equal(doc.defaults.series, "iso");
  assert.ok(doc.parameters.find((f) => f.key === "size_unc").options.some((o) => (o.value || o) === "1/4-20 UNC"), "the sizes are listed");
  for (const t of ["external-thread", "split-face", "extrude", "revolve", "split", "boolean", "shell", "draft"]) {
    const d = K.FEATURES.find((f) => f.type === t);
    assert.ok(d, t);
    const out = cat.typeDoc(d);
    // every default has a field that describes it, so an edit by the assistant is checked against the schema
    for (const key of Object.keys(d.defaults())) assert.ok(out.parameters.some((f) => f.key === key), `${t}.${key}`);
  }
  for (const [t, keys] of [["extrude", ["vertex", "upBody", "endOffset", "startType", "startOffset", "startFace", "directionType", "direction", "secondFace", "secondVertex", "thickness2"]],
    ["revolve", ["angle2", "upTo", "thin", "thickness", "thinSide"]], ["split", ["splitWith", "tools", "sketch", "keepTools"]], ["boolean", ["offset"]], ["shell", ["otherFaces", "otherThickness"]], ["draft", ["both"]]]) {
    const have = K.FEATURES.find((f) => f.type === t).schema.map((f) => f.key);
    for (const key of keys) assert.ok(have.includes(key), `${t}.${key}`);
  }
});

// ---------------------------------------------------------------- Hole
test("hole: starts on the part's face nearest each point; counterbore sits on the surface", async () => {
  // the sketch is on the Top plane, under the block: a hole "from the part" starts on the block's top face
  const pts = sketch("hp", { a: { type: "point", x: 10, y: 10 }, b: { type: "point", x: 30, y: 10 } });
  let { k, engine, r } = await run([...block(), pts, hole("h", "hp", { holeType: "cbore", endType: "blind", depth: 5, tipAngle: 180 })]);
  okAll(r); unique(engine);
  near(vol(k, engine), 8000 - 2 * (PI * R * R * 5 + PI * (3.25 * 3.25 - R * R) * 3.3), 1e-5);
  near(faceAt(k, engine, "e1", "h:a:cbore-floor")[2], 10 - 3.3); near(faceAt(k, engine, "e1", "h:a:floor")[2], 5);
  assert.equal(r.features[3].info, "2x ∅3.4 ↧5 ⌴ ∅6.5 ↧3.3");
  // from the sketch plane the same holes start under the block and drill away from it: nothing is removed
  ({ k, engine, r } = await run([...block(), pts, hole("h", "hp", { startFrom: "sketch", endType: "blind", depth: 5 })]));
  assert.equal(r.features[3].status, "warning"); near(vol(k, engine), 8000);
  // a stored hole without the new keys is what it always was: from the sketch plane, ISO coarse
  ({ k, engine, r } = await run([...block(), sketch("hq", { a: { type: "point", x: 10, y: 10 } }, onFace("e1", "e1:end:ra")),
    feat("hole", "h", { points: { sketch: "hq", regions: null }, holeType: "simple", standard: "M3", fit: "normal", diameter: 3.4, cboreDiameter: 6.5, cboreDepth: 3.3, csinkDiameter: 6.9, csinkAngle: 90, endType: "through", depth: 10, tipAngle: 118, flip: false, targets: [] })]));
  okAll(r); near(vol(k, engine), 8000 - PI * R * R * 10, 1e-5);
});

test("hole: single locations (a sketch point, a vertex, a round edge, a mate connector) and a direction", async () => {
  const base = [...block(), sketch("sb", circle(30, 10, 4, "k"), onFace("e1", "e1:end:ra")), extrude("boss", "sb", { operation: "add", depth: 5 }),
    sketch("hp", { a: { type: "point", x: 5, y: 5 }, b: { type: "point", x: 5, y: 15 } }, onFace("e1", "e1:end:ra"))];
  let { k, engine, r } = await run(base);
  okAll(r);
  const b = body(engine, "e1");
  const vertex = b.topo.vertices.find((v) => { const p = k.vertexPoint(v.shape); return Math.abs(p[0] - 40) + Math.abs(p[1] - 20) + Math.abs(p[2] - 10) < 1e-6; });
  const rim = b.topo.edges.find((e) => { const c = k.centre(e.shape, "edge"); return Math.abs(c[0] - 30) + Math.abs(c[1] - 10) + Math.abs(c[2] - 15) < 1e-6; });
  assert.ok(vertex && rim, "the corner and the boss's rim");
  const mate = feat("mate-connector", "mc", { origin: face("e1", "e1:side:ra"), between: null, flip: false, turn: 0, x: 0, y: 0, z: 0 });
  ({ k, engine, r } = await run([...base, mate, hole("h", null, {
    locations: [{ kind: "sketch", feature: "hp", entity: "a" }, { kind: "vertex", body: "e1", name: vertex.name }, { kind: "edge", body: "e1", name: rim.name }, { kind: "datum", feature: "mc" }],
    direction: face("e1", "e1:end:ra"), standard: "custom", diameter: 2, endType: "blind", depth: 4, tipAngle: 180,
  })]));
  okAll(r); unique(engine);
  // only point a of the sketch (not b); the vertex hole is a quarter in the material; the rim's hole goes down the boss; the connector's into the side
  const one = PI * 4;
  near(vol(k, engine), 8000 + PI * 16 * 5 - one - one / 4 - one - one, 1e-5);
  assert.ok(names(engine, "e1").includes("h:a:wall") && !names(engine, "e1").includes("h:b:wall"));
  near(faceAt(k, engine, "e1", "h:a:floor")[2], 6);
  const info = (await call(k, engine, "thread-attributes", {})).holes[0];
  assert.equal(info.count, 4); assert.equal(info.callout, "4x ∅2 ↧4");
  const rimHole = info.holes.find((h) => Math.abs(h.at[0] - 30) < 1e-6 && Math.abs(h.at[2] - 15) < 1e-6);
  assert.deepEqual(rimHole.dir.map((v) => Math.round(v)), [0, 0, -1], "a round edge drills along its axis into the material");
  // a vertex without a direction says what to pick
  ({ r } = await run([...base, hole("h", null, { locations: [{ kind: "vertex", body: "e1", name: vertex.name }] })]));
  assert.match(r.features[5].message, /needs a direction/);
});

test("hole: up to next goes through the first wall only; up to face stops at a picked face", async () => {
  // a slab 20 above the block: a hole from the slab's top, up to next, leaves the block alone
  const doc = [...block(), extrude("slab", "s1", { startType: "offset", startOffset: 30, depth: 5 }), sketch("hp", { a: { type: "point", x: 10, y: 10 } }, onFace("slab", "slab:end:ra"))];
  let { k, engine, r } = await run([...doc, hole("h", "hp", { endType: "upToNext" })]);
  okAll(r);
  near(vol(k, engine, "slab"), 4000 - PI * R * R * 5, 1e-5); near(vol(k, engine, "e1"), 8000);
  ({ k, engine, r } = await run([...doc, hole("h", "hp", { endType: "through" })]));
  near(vol(k, engine, "e1"), 8000 - PI * R * R * 10, 1e-5);
  // up to the block's top face: through the slab and no further (the face's plane is 20 below the slab)
  ({ k, engine, r } = await run([...doc, hole("h", "hp", { endType: "upToFace", endFace: face("e1", "e1:end:ra"), tipAngle: 180 })]));
  okAll(r); near(vol(k, engine, "slab"), 4000 - PI * R * R * 5, 1e-5); near(vol(k, engine, "e1"), 8000);
  assert.equal(r.features[4].info, "∅3.4 ↧25");
  // up to a face inside the part: a second body's top at z = 4 stops a hole drilled from z = 10
  const low = [...block(), sketch("s4", rect(50, 0, 60, 10, "q")), extrude("e4", "s4", { depth: 4 }), sketch("hp", { a: { type: "point", x: 10, y: 10 } }, onFace("e1", "e1:end:ra"))];
  ({ k, engine, r } = await run([...low, hole("h", "hp", { endType: "upToFace", endFace: face("e4", "e4:end:qa"), tipAngle: 180 })]));
  okAll(r); near(vol(k, engine, "e1"), 8000 - PI * R * R * 6, 1e-5); near(faceAt(k, engine, "e1", "h:a:floor")[2], 4);
  ({ r } = await run([...low, hole("h", "hp", { endType: "upToFace", endFace: null })]));
  assert.match(r.features[5].message, /Pick the face/);
});

test("hole: tapped holes carry the thread (designation, pitch, depth, class), drawn cosmetic or modelled; inch and pipe sizes", async () => {
  const doc = [...block(), sketch("hp", { a: { type: "point", x: 10, y: 10 }, b: { type: "point", x: 30, y: 10 } }, onFace("e1", "e1:end:ra"))];
  let { k, engine, r } = await run([...doc, hole("h", "hp", { standard: "M6", fit: "tapped", endType: "blind", depth: 9, tipAngle: 180, threadFull: false, threadDepth: 6 })]);
  okAll(r); unique(engine);
  near(vol(k, engine), 8000 - 2 * PI * 2.5 * 2.5 * 9, 1e-5);
  assert.equal(r.features[3].info, "2x ∅5 ↧9 M6 - 6H ↧6");
  let out = await call(k, engine, "thread-attributes", {});
  assert.equal(out.threads.length, 2);
  const t = out.threads.find((x) => x.key === "h:a");
  assert.deepEqual([t.face, t.body, t.internal, t.designation, t.standard, t.major, t.pitch, t.class, t.depth, t.tapDrill, t.modelled, t.hand, t.callout], ["h:a:wall", "e1", true, "M6", "iso", 6, 1, "6H", 6, 5, false, "right", "M6 - 6H ↧6"]);
  near(t.at[2], 10); assert.deepEqual(t.dir.map((v) => Math.round(v)), [0, 0, -1]);
  // the cosmetic thread is the feature's reference curve: a helix on the wall, 6 deep
  const curve = engine.state.datums.h;
  assert.ok(curve && curve.kind === "curve" && curve.points.length > 300);
  const zs = curve.points.filter((_, i) => i % 3 === 2 && !Number.isNaN(curve.points[i]));
  near(Math.max(...zs), 10, 1e-4); near(Math.min(...zs), 4, 1e-4);
  // not drawn: the data alone
  ({ k, engine, r } = await run([...doc, hole("h", "hp", { standard: "M6", fit: "tapped", threadStyle: "none", threadClass: "6G" })]));
  okAll(r); assert.ok(!engine.state.datums.h);
  out = await call(k, engine, "thread-attributes", {});
  assert.deepEqual([out.threads[0].depth, out.threads[0].class, out.threads[0].callout], [null, "6G", "M6 - 6G THRU"]);
  // a clearance hole carries no thread
  ({ k, engine, r } = await run([...doc, hole("h", "hp", { standard: "M6" })]));
  assert.equal((await call(k, engine, "thread-attributes", {})).threads.length, 0);
  // modelled: real helical faces, opened up beyond the tap drill; the attribute moves to the crest
  ({ k, engine, r } = await run([...doc, hole("h", "hp", { standard: "M6", fit: "tapped", threadStyle: "modelled" })]));
  okAll(r); unique(engine);
  const plain = 8000 - 2 * PI * 2.5 * 2.5 * 10, v = vol(k, engine);
  assert.ok(v < plain - 20 && v > 8000 - 2 * PI * 3 * 3 * 10, `a modelled M6 removes more than its tap drill and less than its major diameter: ${v}`);
  assert.ok(names(engine, "e1").includes("h:a:crest") && names(engine, "e1").includes("h:b:flank"));
  out = await call(k, engine, "thread-attributes", {});
  assert.deepEqual(out.threads.map((x) => [x.face, x.modelled]), [["h:a:crest", true], ["h:b:crest", true]]);
  // unified and pipe sizes
  ({ k, engine, r } = await run([...doc, hole("h", "hp", { series: "unc", size_unc: "1/4-20 UNC", fit: "tapped" })]));
  okAll(r); near(vol(k, engine), 8000 - 2 * PI * 2.555 * 2.555 * 10, 1e-5);
  out = await call(k, engine, "thread-attributes", {});
  assert.deepEqual([out.threads[0].designation, out.threads[0].class, out.threads[0].tpi], ["1/4-20 UNC", "2B", 20]);
  ({ k, engine, r } = await run([...doc, hole("h", "hp", { series: "unc", size_unc: "1/4-20 UNC", fit: "loose" })]));
  near(vol(k, engine), 8000 - 2 * PI * (7.54 / 2) ** 2 * 10, 1e-5);
  ({ k, engine, r } = await run([...doc, hole("h", "hp", { series: "npt", size_npt: "1/8-27 NPT" })]));
  okAll(r); near(vol(k, engine), 8000 - 2 * PI * (8.43 / 2) ** 2 * 10, 1e-5);
  out = await call(k, engine, "thread-attributes", {});
  assert.deepEqual([out.threads[0].designation, out.threads[0].depth, out.threads[0].tpi], ["1/8-27 NPT", 6.7, 27]);
  ({ r } = await run([...doc, hole("h", "hp", { series: "bspp", size_bspp: "G 9/9" })]));
  assert.match(r.features[3].message, /has no G 9\/9/);
});

// ---------------------------------------------------------------- External thread
test("external thread: fits the shaft, carries the thread, cosmetic or modelled", async () => {
  const doc = [sketch("s1", circle(0, 0, 4, "k")), extrude("e1", "s1", { depth: 30 })];
  const thread = (o = {}) => feat("external-thread", "t", { ...defaults("external-thread"), face: face("e1", "e1:side:k"), ...o });
  let { k, engine, r } = await run([...doc, thread({ full: false, length: 12 })]);
  okAll(r); near(vol(k, engine), PI * 16 * 30, 1e-5);
  let out = await call(k, engine, "thread-attributes", {});
  const t = out.threads[0];
  assert.deepEqual([t.face, t.body, t.internal, t.designation, t.pitch, t.class, t.depth, t.modelled, t.callout], ["e1:side:k", "e1", false, "M8", 1.25, "6g", 12, false, "M8 - 6g ↧12"]);
  assert.ok(engine.state.datums.t && engine.state.datums.t.kind === "curve");
  ({ k, engine, r } = await run([...doc, thread({ series: "isoFine", size_isoFine: "M8×1", threadStyle: "modelled" })]));
  okAll(r); unique(engine);
  const v = vol(k, engine);
  assert.ok(v < PI * 16 * 30 - 30 && v > PI * (4 - 0.62) ** 2 * 30, `a modelled thread takes the grooves off the shaft: ${v}`);
  assert.ok(names(engine, "e1").includes("t:crest"));
  out = await call(k, engine, "thread-attributes", {});
  assert.deepEqual([out.threads[0].face, out.threads[0].designation, out.threads[0].depth], ["t:crest", "M8×1", null]);
  // an inch series fits the nearest size (5/16 in is 7.94 mm); a shaft no size is near says so
  ({ k, engine, r } = await run([...doc, thread({ series: "unc" })]));
  okAll(r); assert.equal(r.features[2].info, "5/16-18 UNC - 2A");
  ({ r } = await run([sketch("s1", circle(0, 0, 4.6, "k")), extrude("e1", "s1", { depth: 30 }), thread({ series: "iso" })]));
  assert.match(r.features[2].message, /No ISO metric coarse size has a diameter near 9.2 mm/);
});

// ---------------------------------------------------------------- Extrude
test("extrude: up to vertex, up to part, an offset on the end, a start offset, a start face", async () => {
  // e1 is 10 high; a tower e2 beside it is 25 high; a 5 × 5 pad next to them
  const base = [...block(), sketch("s2", rect(50, 0, 60, 10, "q")), extrude("e2", "s2", { depth: 25 }), sketch("sp", { p: { type: "point", x: 55, y: 5 } }, onFace("e2", "e2:end:qa")), sketch("s3", rect(70, 0, 75, 5, "t"))];
  let { k, engine, r } = await run([...base, extrude("x", "s3", { endType: "upToVertex", vertex: { kind: "sketch", feature: "sp", entity: "p" } })]);
  okAll(r); unique(engine); near(vol(k, engine, "x"), 25 * 25);
  assert.ok(names(engine, "x").includes("x:end:ta"), "the trimmed end is the end cap");
  ({ k, engine, r } = await run([...base, extrude("x", "s3", { endType: "upToVertex", vertex: { kind: "sketch", feature: "sp", entity: "p" }, endOffset: -5 })]));
  near(vol(k, engine, "x"), 25 * 20);
  ({ k, engine, r } = await run([...base, extrude("x", "s3", { endType: "upToFace", face: face("e2", "e2:end:qa"), endOffset: 3 })]));
  okAll(r); near(vol(k, engine, "x"), 25 * 28);
  // a start offset: the slab floats 30 above the sketch; depth is measured from there
  ({ k, engine, r } = await run([...block(), extrude("slab", "s1", { startType: "offset", startOffset: 30, depth: 5 })]));
  okAll(r); near(vol(k, engine, "slab"), 4000);
  assert.deepEqual([box(k, body(engine, "slab").shape)[2], box(k, body(engine, "slab").shape)[5]].map((v) => Math.round(v * 1e6) / 1e6), [30, 35]);
  // up to part: a pad under the slab stops at it (and 2 short of it with an offset)
  const under = [...block(), extrude("slab", "s1", { startType: "offset", startOffset: 30, depth: 5 }), sketch("s3", rect(5, 5, 10, 10, "t"), onFace("e1", "e1:end:ra"))];
  ({ k, engine, r } = await run([...under, extrude("x", "s3", { endType: "upToBody", upBody: ["slab"] })]));
  okAll(r); near(vol(k, engine, "x"), 25 * 20);
  ({ k, engine, r } = await run([...under, extrude("x", "s3", { endType: "upToBody", upBody: ["slab"], endOffset: -2 })]));
  okAll(r); near(vol(k, engine, "x"), 25 * 18);
  ({ r } = await run([...under, extrude("x", "s3", { endType: "upToBody", upBody: [] })]));
  assert.match(r.features[4].message, /Pick the part/);
  // start from a face: the pad drawn on the Top plane starts on the block's top
  ({ k, engine, r } = await run([...block(), sketch("s3", rect(5, 5, 10, 10, "t")), extrude("x", "s3", { startType: "face", startFace: face("e1", "e1:end:ra"), depth: 5 })]));
  okAll(r); near(vol(k, engine, "x"), 125);
  assert.deepEqual([box(k, body(engine, "x").shape)[2], box(k, body(engine, "x").shape)[5]].map((v) => Math.round(v * 1e6) / 1e6), [10, 15]);
});

test("extrude: along a picked direction; a second direction with an end of its own", async () => {
  // a line at 45° in the Front plane (x, z): the pad leans along it; the depth is measured along the line
  const lean = sketch("sd", { d1: { type: "point", x: 0, y: 0 }, d2: { type: "point", x: 10, y: 10 }, dl: { type: "line", a: "d1", b: "d2", construction: true } }, { kind: "plane", plane: "front" });
  let { k, engine, r } = await run([sketch("s3", rect(0, 0, 5, 5, "t")), lean, extrude("x", "s3", { directionType: "along", direction: { kind: "sketch", feature: "sd", entity: "dl" }, depth: 10 * Math.SQRT2 })]);
  okAll(r); unique(engine); near(vol(k, engine, "x"), 250, 1e-5);
  const b = box(k, body(engine, "x").shape).map((v) => Math.round(v * 1e4) / 1e4 + 0);
  assert.deepEqual([b[2], b[5], b[0], b[3]], [0, 10, 0, 15]);
  ({ r } = await run([sketch("s3", rect(0, 0, 5, 5, "t")), extrude("x", "s3", { directionType: "along", direction: { kind: "sketch", feature: "s3", entity: "ta" } })]));
  assert.match(r.features[1].message, /lies in the profile's plane/);
  // second direction up to a face: 4 up, and down to the bottom of a pit 7 deep
  const pit = [sketch("s2", rect(50, 0, 60, 10, "q")), extrude("e2", "s2", { depth: 7, flip: true }), sketch("s3", rect(70, 0, 75, 5, "t"))];
  ({ k, engine, r } = await run([...pit, extrude("x", "s3", { depth: 4, second: true, secondType: "upToFace", secondFace: face("e2", "e2:end:qa") })]));
  okAll(r); unique(engine); near(vol(k, engine, "x"), 25 * 11);
  assert.deepEqual([box(k, body(engine, "x").shape)[2], box(k, body(engine, "x").shape)[5]].map((v) => Math.round(v * 1e6) / 1e6), [-7, 4]);
  assert.ok(names(engine, "x").includes("x:start:ta") && names(engine, "x").includes("x:end:ta") && names(engine, "x").includes("x:side:ta"));
  assert.equal(names(engine, "x").length, 6, "the sides are whole faces, not split at the sketch");
});

test("extrude: thin walls from open curves (one side, mid-plane, two sides) and two-sided walls on a closed outline", async () => {
  const line = { a: { type: "point", x: 0, y: 0 }, b: { type: "point", x: 20, y: 0 }, l: { type: "line", a: "a", b: "b" } };
  let { k, engine, r } = await run([sketch("s", line), extrude("x", "s", { thin: true, thickness: 2, thinSide: "both" })]);
  okAll(r); unique(engine); near(vol(k, engine, "x"), 400);
  let b = box(k, body(engine, "x").shape).map((v) => Math.round(v * 1e6) / 1e6);
  assert.deepEqual([b[1], b[4]], [-1, 1]);
  assert.deepEqual(names(engine, "x"), ["x:end:open.l", "x:side:l:end1", "x:side:l:end2", "x:side:l:inner", "x:side:l:outer", "x:start:open.l"]);
  ({ k, engine, r } = await run([sketch("s", line), extrude("x", "s", { thin: true, thickness: 1, thinSide: "two", thickness2: 2 })]));
  okAll(r); near(vol(k, engine, "x"), 600);
  b = box(k, body(engine, "x").shape).map((v) => Math.round(v * 1e6) / 1e6);
  assert.deepEqual([b[1], b[4]], [-1, 2], "inside is the right of the line as drawn, outside its left");
  ({ k, engine, r } = await run([sketch("s", line), extrude("x", "s", { thin: true, thickness: 2, thinSide: "inside" })]));
  okAll(r); near(vol(k, engine, "x"), 400);
  assert.deepEqual(names(engine, "x"), ["x:end:open.l", "x:side:l", "x:side:l:end1", "x:side:l:end2", "x:side:l:inner", "x:start:open.l"]);
  // an L: the wall turns the corner with a mitre
  const ell = { ...line, c: { type: "point", x: 20, y: 20 }, m: { type: "line", a: "b", b: "c" } };
  ({ k, engine, r } = await run([sketch("s", ell), extrude("x", "s", { thin: true, thickness: 2, thinSide: "outside" })]));
  okAll(r); unique(engine); near(vol(k, engine, "x"), (40 * 2 - 4) * 10, 1e-5);
  assert.ok(names(engine, "x").includes("x:side:l:outer") && names(engine, "x").includes("x:side:m:outer") && names(engine, "x").includes("x:side:m"));
  // without Thin wall an open sketch is still refused
  ({ r } = await run([sketch("s", line), extrude("x", "s")]));
  assert.match(r.features[1].message, /no closed region/);
  // a closed outline, 1 inside and 2 outside: a 14 square with an 8 square hole
  ({ k, engine, r } = await run([sketch("s", rect(0, 0, 10, 10, "r")), extrude("x", "s", { thin: true, thickness: 1, thinSide: "two", thickness2: 2 })]));
  okAll(r); unique(engine); near(vol(k, engine, "x"), (196 - 64) * 10, 1e-5);
});

// ---------------------------------------------------------------- Revolve
test("revolve: two angles, up to a point, thin walls (closed outline, open curve)", async () => {
  const prof = sketch("s", rect(5, 0, 10, 10, "r"));
  const revolve = (o = {}) => feat("revolve", "v", { ...defaults("revolve"), profile: { sketch: "s", regions: null }, axisType: "y", ...o });
  const full = PI * (100 - 25) * 10;
  let { k, engine, r } = await run([prof, revolve()]);
  okAll(r); near(vol(k, engine, "v"), full, 1e-5);
  ({ k, engine, r } = await run([prof, revolve({ endType: "two", angle: 60, angle2: 30 })]));
  okAll(r); unique(engine); near(vol(k, engine, "v"), full / 4, 1e-5);
  assert.ok(names(engine, "v").includes("v:start:ra") && names(engine, "v").includes("v:end:ra"));
  // 60° one way and 30° the other: the solid reaches further on one side of the sketch plane than the other
  const b = box(k, body(engine, "v").shape);
  near(Math.max(Math.abs(b[2]), Math.abs(b[5])), 10 * Math.sin(PI / 3), 1e-4); near(Math.min(Math.abs(b[2]), Math.abs(b[5])), 10 * Math.sin(PI / 6), 1e-4);
  ({ r } = await run([prof, revolve({ endType: "two", angle: 60, angle2: 0 })]));
  assert.match(r.features[1].message, /second angle/);
  // up to a point a quarter turn away: a quarter one way round, three quarters the other
  const target = sketch("sp", { p: { type: "point", x: 0, y: 7 } }, { kind: "plane", plane: "right" });
  const upTo = { kind: "sketch", feature: "sp", entity: "p" };
  ({ k, engine, r } = await run([prof, target, revolve({ endType: "upTo", upTo })]));
  okAll(r); const one = vol(k, engine, "v");
  ({ k, engine, r } = await run([prof, target, revolve({ endType: "upTo", upTo, flip: true })]));
  okAll(r); const other = vol(k, engine, "v");
  near(one + other, full, 1e-5); near(Math.min(one, other), full / 4, 1e-5);
  ({ r } = await run([prof, target, revolve({ endType: "upTo", upTo: null })]));
  assert.match(r.features[2].message, /Pick the face, vertex or point/);
  // thin: a full turn of a closed outline is a closed hollow; a part turn is an open channel
  const inner = PI * (81 - 36) * 8;
  ({ k, engine, r } = await run([prof, revolve({ thin: true, thickness: 1 })]));
  okAll(r); unique(engine); near(vol(k, engine, "v"), full - inner, 1e-4);
  ({ k, engine, r } = await run([prof, revolve({ endType: "angle", angle: 90, thin: true, thickness: 1 })]));
  okAll(r); unique(engine); near(vol(k, engine, "v"), (full - inner) / 4, 1e-4);
  assert.ok(names(engine, "v").includes("v:side:rb:inner") && names(engine, "v").includes("v:side:rb"));
  // an open line parallel to the axis, 1 thick about itself: a tube
  const line = sketch("s", { a: { type: "point", x: 5, y: 0 }, b: { type: "point", x: 5, y: 10 }, l: { type: "line", a: "a", b: "b" } });
  ({ k, engine, r } = await run([line, revolve({ thin: true, thickness: 1, thinSide: "both" })]));
  okAll(r); unique(engine); near(vol(k, engine, "v"), PI * (5.5 * 5.5 - 4.5 * 4.5) * 10, 1e-5);
  assert.ok(names(engine, "v").includes("v:side:l:inner") && names(engine, "v").includes("v:side:l:outer"));
});

// ---------------------------------------------------------------- Split, Split face
test("split: by a surface and by a sketch's curves, keeping both sides or one", async () => {
  const cutLine = { a: { type: "point", x: 10, y: -5 }, b: { type: "point", x: 10, y: 25 }, l: { type: "line", a: "a", b: "b" } };
  const sheet = [sketch("sl", cutLine), extrude("sf", "sl", { bodyType: "surface", endType: "symmetric", depth: 40 })];
  const split = (o = {}) => feat("split", "sp", { ...defaults("split"), ...o });
  let { k, engine, r } = await run([...block(), ...sheet, split({ splitWith: "surface", tools: ["sf"] })]);
  okAll(r); unique(engine);
  const solids = engine.state.bodies.filter((b) => !b.sheet);
  assert.deepEqual(solids.map((b) => Math.round(k.volume(b.shape))).sort((a, b) => a - b), [2000, 6000]);
  assert.ok(solids.every((b) => b.topo.faces.some((f) => f.name === "sp:cut")), "each piece has the cut face");
  assert.ok(engine.state.bodies.some((b) => b.id === "sf"), "the surface stays");
  ({ k, engine, r } = await run([...block(), ...sheet, split({ splitWith: "surface", tools: ["sf"], keep: "front", keepTools: false })]));
  okAll(r); assert.equal(engine.state.bodies.length, 1);
  const kept = vol(k, engine);
  ({ k, engine, r } = await run([...block(), ...sheet, split({ splitWith: "surface", tools: ["sf"], keep: "back", keepTools: false })]));
  near(kept + vol(k, engine), 8000, 1e-5); assert.ok(Math.round(kept) === 2000 || Math.round(kept) === 6000);
  // a surface that stops inside the part does not split it, and the message says what to do
  ({ r } = await run([...block(), sketch("sl", cutLine), extrude("sf", "sl", { bodyType: "surface", depth: 5 }), split({ splitWith: "surface", tools: ["sf"] })]));
  assert.match(r.features[4].message, /does not pass right through/);
  // a sketch line across the block, and a closed circle (a plug and the plate round it)
  const slant = sketch("sk", { a: { type: "point", x: 10, y: -5 }, b: { type: "point", x: 25, y: 25 }, l: { type: "line", a: "a", b: "b" } });
  ({ k, engine, r } = await run([...block(), slant, split({ splitWith: "sketch", sketch: { sketch: "sk", regions: null } })]));
  okAll(r); unique(engine);
  assert.deepEqual(engine.state.bodies.map((b) => Math.round(k.volume(b.shape))).sort((a, b) => a - b), [3500, 4500]);
  const ring = sketch("sk", circle(20, 10, 4, "k"));
  const plug = PI * 16 * 10;
  ({ k, engine, r } = await run([...block(), ring, split({ splitWith: "sketch", sketch: { sketch: "sk", regions: null }, keep: "front" })]));
  okAll(r); assert.equal(engine.state.bodies.length, 1); const a = vol(k, engine);
  ({ k, engine, r } = await run([...block(), ring, split({ splitWith: "sketch", sketch: { sketch: "sk", regions: null }, keep: "back" })]));
  okAll(r); assert.equal(engine.state.bodies.length, 1); const b = vol(k, engine);
  near(Math.min(a, b), plug, 1e-5); near(a + b, 8000, 1e-5);
  // the plane split is what it was
  ({ k, engine, r } = await run([sketch("s1", rect(-10, 0, 30, 20, "r")), extrude("e1", "s1"), feat("split", "sp", { plane: { kind: "plane", plane: "right" }, bodies: [], keep: "both" })]));
  okAll(r); assert.deepEqual(engine.state.bodies.map((x) => Math.round(k.volume(x.shape))).sort((p, q) => p - q), [2000, 6000]);
});

test("split face: a sketch line, a closed curve or a plane divides the picked faces only; the new faces have names later features use", async () => {
  const slant = sketch("sk", { a: { type: "point", x: 10, y: -5 }, b: { type: "point", x: 25, y: 25 }, l: { type: "line", a: "a", b: "b" } });
  const sf = (o = {}) => feat("split-face", "sf", { ...defaults("split-face"), faces: [face("e1", "e1:end:ra")], sketch: { sketch: "sk", regions: null }, ...o });
  let { k, engine, r } = await run([...block(), slant, sf()]);
  okAll(r); unique(engine);
  assert.equal(engine.state.bodies.length, 1); near(vol(k, engine), 8000);
  assert.deepEqual(names(engine, "e1"), ["e1:end:ra", "e1:end:ra~2", "e1:side:ra", "e1:side:rb", "e1:side:rc", "e1:side:rd", "e1:start:ra"]);
  // the line crosses the whole block, but only the top was asked for: the bottom and the sides are whole (12 edges + the line + 2 split edges)
  assert.equal(body(engine, "e1").topo.edges.length, 15); assert.equal(body(engine, "e1").topo.vertices.length, 10);
  // each piece is a face of its own: a pad on one of them
  ({ k, engine, r } = await run([...block(), slant, sf(), extrude("pad", null, { profile: { sketch: null, regions: null, faces: [face("e1", "e1:end:ra~2")] }, operation: "add", depth: 2 })]));
  okAll(r); const added = vol(k, engine) - 8000;
  assert.ok(Math.abs(added - 700) < 1e-4 || Math.abs(added - 900) < 1e-4, `the pad stands on one piece of the top: ${added}`);
  // the names hold when the block grows
  const taller = [sketch("s1", rect(0, 0, 40, 20, "r")), extrude("e1", "s1", { depth: 14 })];
  ({ k, engine, r } = await run([...taller, slant, sf(), extrude("pad", null, { profile: { sketch: null, regions: null, faces: [face("e1", "e1:end:ra~2")] }, operation: "add", depth: 2 })]));
  okAll(r); near(vol(k, engine) - 11200, added, 1e-4);
  // a closed curve: a disc on the face
  ({ k, engine, r } = await run([...block(), sketch("sk", circle(20, 10, 4, "k")), sf()]));
  okAll(r); unique(engine); near(vol(k, engine), 8000); assert.equal(names(engine, "e1").length, 7);
  const disc = body(engine, "e1").topo.faces.filter((f) => f.name.startsWith("e1:end:ra")).map((f) => { const g = new k.oc.GProp_GProps(); k.oc.BRepGProp.SurfaceProperties(f.shape, g, false, false); const m = g.Mass(); g.delete(); return m; }).sort((p, q) => p - q);
  near(disc[0], PI * 16, 1e-5); near(disc[1], 800 - PI * 16, 1e-5);
  // a plane, two faces picked
  const wide = [sketch("s1", rect(-10, 0, 30, 20, "r")), extrude("e1", "s1")];
  ({ k, engine, r } = await run([...wide, sf({ faces: [face("e1", "e1:end:ra"), face("e1", "e1:side:ra")], splitWith: "plane", plane: { kind: "plane", plane: "right" } })]));
  okAll(r); unique(engine); near(vol(k, engine), 8000);
  assert.deepEqual(names(engine, "e1"), ["e1:end:ra", "e1:end:ra~2", "e1:side:ra", "e1:side:ra~2", "e1:side:rb", "e1:side:rc", "e1:side:rd", "e1:start:ra"]);
  // a curve that misses the faces says so
  ({ r } = await run([...block(), sketch("sk", { a: { type: "point", x: 60, y: 0 }, b: { type: "point", x: 60, y: 20 }, l: { type: "line", a: "a", b: "b" } }), sf()]));
  assert.match(r.features[3].message, /do not divide the picked faces/);
});

// ---------------------------------------------------------------- Boolean, Shell, Draft
test("boolean: subtract with an offset leaves a clearance all round the tool", async () => {
  const doc = [...block(), sketch("s2", rect(10, 5, 20, 15, "q")), extrude("tool", "s2")];
  const bool = (o = {}) => feat("boolean", "b", { ...defaults("boolean"), operation: "subtract", targets: ["e1"], tools: ["tool"], ...o });
  let { k, engine, r } = await run([...doc, bool()]);
  okAll(r); near(vol(k, engine, "e1"), 7000); assert.equal(engine.state.bodies.length, 1);
  ({ k, engine, r } = await run([...doc, bool({ offset: 1, keepTools: true })]));
  okAll(r); unique(engine); near(vol(k, engine, "e1"), 8000 - 12 * 12 * 10, 1e-5); near(vol(k, engine, "tool"), 1000);
  assert.ok(names(engine, "e1").includes("b:from(tool:side:qa)"), names(engine, "e1").join(", "));
  ({ k, engine, r } = await run([...doc, bool({ offset: -1 })]));
  okAll(r); near(vol(k, engine, "e1"), 8000 - 8 * 8 * 8, 1e-5);
});

test("shell: a face with another thickness (a thicker or thinner floor)", async () => {
  const shell = (o = {}) => feat("shell", "sh", { ...defaults("shell"), faces: [face("e1", "e1:end:ra")], thickness: 1, ...o });
  let { k, engine, r } = await run([...block(), shell()]);
  okAll(r); near(vol(k, engine), 8000 - 38 * 18 * 9, 1e-5);
  ({ k, engine, r } = await run([...block(), shell({ otherFaces: [face("e1", "e1:start:ra")], otherThickness: 3 })]));
  okAll(r); unique(engine); near(vol(k, engine), 8000 - 38 * 18 * 7, 1e-5);
  near(faceAt(k, engine, "e1", "sh:from(e1:start:ra)")[2], 3);
  ({ k, engine, r } = await run([...block(), shell({ otherFaces: [face("e1", "e1:start:ra")], otherThickness: 0.5 })]));
  okAll(r); unique(engine); near(vol(k, engine), 8000 - 38 * 18 * 9.5, 1e-5);
  near(faceAt(k, engine, "e1", "sh:from(e1:start:ra)")[2], 0.5);
  // a side wall 2.5 thick
  ({ k, engine, r } = await run([...block(), shell({ otherFaces: [face("e1", "e1:side:rd")], otherThickness: 2.5 })]));
  okAll(r); near(vol(k, engine), 8000 - 36.5 * 18 * 9, 1e-5);
});

test("draft: the angle goes to 89° in the dialog as in the check; both sides of a parting plane", async () => {
  const def = K.FEATURES.find((f) => f.type === "draft");
  assert.equal(def.schema.find((f) => f.key === "angle").max, 89);
  const doc = [sketch("s1", rect(0, 0, 40, 20, "r")), extrude("e1", "s1", { endType: "symmetric", depth: 10 })];
  const sides = ["ra", "rb", "rc", "rd"].map((s) => face("e1", `e1:side:${s}`));
  const draft = (o = {}) => feat("draft", "d", { ...defaults("draft"), faces: sides, neutral: { kind: "plane", plane: "top" }, angle: 10, ...o });
  const d = 5 * Math.tan((10 * PI) / 180);
  const half = (5 / 6) * (800 + 4 * (40 - d) * (20 - d) + (40 - 2 * d) * (20 - 2 * d));
  let { k, engine, r } = await run([...doc, draft({ both: true })]);
  okAll(r); unique(engine); near(vol(k, engine), 2 * half, 1e-5);
  assert.ok(names(engine, "e1").includes("e1:side:ra") && names(engine, "e1").includes("e1:side:ra~2"));
  assert.equal(names(engine, "e1").length, 10);
  // one way: the whole part narrows towards +z; a steep angle is accepted up to 89°
  ({ k, engine, r } = await run([...doc, draft({ angle: 60 })]));
  okAll(r); assert.ok(vol(k, engine) > 0);
  ({ r } = await run([...doc, draft({ angle: 89.5 })]));
  assert.match(r.features[2].message, /between 0° and 89°/);
});

// ---------------------------------------------------------------- Circular pattern
test("circular pattern: an angle of more than a turn is a whole turn shared evenly", async () => {
  const doc = [sketch("s1", circle(10, 0, 2, "k")), extrude("e1", "s1", { depth: 5 }),
    feat("circular-pattern", "cp", { of: "bodies", features: [], bodies: ["e1"], axis: { kind: "plane", plane: "top" }, count: 4, angle: 720, equal: true, flip: false, skip: "" })];
  const { k, engine, r } = await run(doc);
  okAll(r); assert.equal(engine.state.bodies.length, 4);
  const b = engine.state.bodies.map((x) => box(k, x.shape));
  near(Math.min(...b.map((x) => x[0])), -12, 1e-5); near(Math.max(...b.map((x) => x[3])), 12, 1e-5); near(Math.min(...b.map((x) => x[1])), -12, 1e-5); near(Math.max(...b.map((x) => x[4])), 12, 1e-5);
});

// ---------------------------------------------------------------- what a feature makes on the way is released
test("wrap, and text round a cylinder: the cylinder they are laid on and their flat curves are released when the feature is built, again and again", async () => {
  const k = await boot();
  // every handle these features make for themselves, as it is made
  const made = [], restore = [];
  for (const name of ["Geom_CylindricalSurface", "Geom2d_Line", "Geom2d_BSplineCurve"]) {
    const Real = k.oc[name];
    k.oc[name] = function (...a) { const o = new Real(...a); made.push({ name, o }); return o; };
    restore.push(() => { k.oc[name] = Real; });
  }
  try {
    const cyl = [sketch("s", circle(0, 0, 10, "c")), extrude("e", "s", { depth: 30 })];
    const tangent = feat("plane", "pl", { ...defaults("plane"), method: "offset", ref: { kind: "plane", plane: "right" }, distance: 10 });
    const onPlane = { kind: "datum", feature: "pl" };
    const probe = await run([...cyl, tangent, sketch("sr", rect(0, 0, 1, 1, "r"), onPlane)]);
    const f = probe.r.sketches.find((x) => x.featureId === "sr").frame;
    const uv = (p) => [0, 1].map((i) => { const a = i ? f.y : f.x; return (p[0] - f.origin[0]) * a[0] + (p[1] - f.origin[1]) * a[1] + (p[2] - f.origin[2]) * a[2]; });
    const p0 = uv([10, -3, 10]), p1 = uv([10, 3, 18]);
    // a rectangle 6 round the cylinder by 8 along it: its straight edges are lines on the cylinder
    const sk = sketch("sr", rect(Math.min(p0[0], p1[0]), Math.min(p0[1], p1[1]), Math.max(p0[0], p1[0]), Math.max(p0[1], p1[1]), "r"), onPlane);
    const wrap = (depth) => feat("wrap", "w", { profile: { sketch: "sr", regions: null }, face: face("e", "e:side:c"), result: "emboss", depth });
    const engine = new K.RegenEngine(k, K.FEATURES);
    const CYL = PI * 100 * 30;
    for (const depth of [1, 2, 1.5]) {
      made.length = 0;
      const r = await engine.regenerate([...cyl, tangent, sk, wrap(depth)], 5);
      okAll(r);
      const R1 = 10 + depth, area = 0.5 * 0.6 * (R1 * R1 - 100) * 8;
      near(vol(k, engine) - CYL, area, 1e-3);
      const kinds = new Set(made.map((m) => m.name));
      assert.ok(kinds.has("Geom_CylindricalSurface") && kinds.has("Geom2d_Line"), `made: ${Array.from(kinds).join(", ")}`);
      const alive = made.filter((m) => !m.o.isDeleted()).map((m) => m.name);
      assert.deepEqual(alive, [], `depth ${depth}: every handle the feature made for itself is released`);
    }
    engine.dispose();
    // text round a cylinder (a custom feature's letters: B-spline curves on two cylinders)
    const text = (t) => feat("cf-geo-text", "t", { ...defaults("cf-geo-text"), target: face("e1", "e1:side:c"), height: 8, text: t });
    const post = [sketch("s1", circle(0, 0, 20, "c")), extrude("e1", "s1", { depth: 60 })];
    const eng2 = new K.RegenEngine(k, K.FEATURES);
    for (const t of ["AB", "ABC"]) {
      made.length = 0;
      const r = await eng2.regenerate([...post, text(t)], 3);
      okAll(r);
      assert.ok(vol(k, eng2) > PI * 400 * 60 + 1, "the letters stand out of the post");
      assert.equal(made.filter((m) => m.name === "Geom_CylindricalSurface").length, 2, "one cylinder under the letters and one over them");
      assert.ok(made.some((m) => m.name === "Geom2d_BSplineCurve"));
      assert.deepEqual(made.filter((m) => !m.o.isDeleted()).map((m) => m.name), [], `"${t}": released`);
    }
    eng2.dispose();
  } finally { for (const fn of restore) fn(); }
});

// ---------------------------------------------------------------- default part names
test("a part keeps its default name: when an earlier part is deleted or merged away, when its feature is suppressed, and no two parts get one name", async () => {
  const at = (id, x) => sketch(id, rect(x, 0, x + 10, 10, id));
  const part = (id, sk, o = {}) => extrude(id, sk, { operation: "new", depth: 5, ...o });
  const doc = () => [at("sa", 0), part("a", "sa"), at("sb", 20), part("b", "sb"), at("sc", 40), part("c", "sc")];
  const names = (engine) => engine.state.bodies.map((b) => `${b.id}=${b.name}`);
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  let r = await engine.regenerate(doc(), 6);
  okAll(r); assert.deepEqual(names(engine), ["a=Part 1", "b=Part 2", "c=Part 3"]);
  // the first part's feature suppressed: the others are still called what they were (they were renumbered to Part 1 and Part 2)
  const off = doc(); off[1] = { ...off[1], suppressed: true };
  r = await engine.regenerate(off, 6);
  assert.deepEqual(names(engine), ["b=Part 2", "c=Part 3"]);
  r = await engine.regenerate(doc(), 6);
  assert.deepEqual(names(engine), ["a=Part 1", "b=Part 2", "c=Part 3"], "and back");
  // it fails instead (no such sketch): the same
  const broken = doc(); broken[1] = part("a", "nothing");
  r = await engine.regenerate(broken, 6);
  assert.equal(r.features[1].status, "error"); assert.deepEqual(names(engine), ["b=Part 2", "c=Part 3"]);
  // a part deleted by a later feature: what is made after it does not take its name
  const del = feat("delete-body", "del", { ...defaults("delete-body"), bodies: ["a"] });
  r = await engine.regenerate([...doc().slice(0, 4), del, at("sc", 40), part("c", "sc"), at("sd", 60), part("d", "sd")], 9);
  okAll(r); assert.deepEqual(names(engine), ["b=Part 2", "c=Part 3", "d=Part 4"]);
  assert.equal(new Set(engine.state.bodies.map((b) => b.name)).size, 3, "no name twice");
  // two parts joined into one: the part made afterwards is not given the name of the one that remains
  const overlap = [at("sa", 0), part("a", "sa"), at("sb", 5), part("b", "sb"), feat("boolean", "u", { ...defaults("boolean"), operation: "union", targets: ["a", "b"] }), at("sc", 40), part("c", "sc")];
  r = await engine.regenerate(overlap, 7);
  okAll(r);
  assert.equal(engine.state.bodies.length, 2); assert.equal(engine.state.bodies[1].name, "Part 3");
  assert.notEqual(engine.state.bodies[0].name, engine.state.bodies[1].name);
  // a surface and a part are counted apart, as they were; a feature that adds to a part makes no name
  r = await engine.regenerate([at("sa", 0), part("a", "sa"), at("sb", 5), extrude("b", "sb", { operation: "add", depth: 8 }), at("sc", 40), part("c", "sc")], 6);
  okAll(r); assert.deepEqual(names(engine), ["a=Part 1", "c=Part 2"]);
  engine.dispose();
});


// ---------------------------------------------------------------- threads of patterned holes
test("a patterned or mirrored tapped hole is still a tapped hole: each copy carries the thread under its own face, in its own place", async () => {
  const doc = [...block(), sketch("hp", { a: { type: "point", x: 5, y: 10 } }, onFace("e1", "e1:end:ra")),
    hole("h", "hp", { standard: "M4", fit: "tapped", endType: "blind", depth: 8, tipAngle: 180, threadFull: false, threadDepth: 6, threadStyle: "none" })];
  const lp = feat("linear-pattern", "lp", { ...defaults("linear-pattern"), of: "features", features: ["h"], direction: { kind: "plane", plane: "right" }, spacing: 10, count: 3, skip: "2" });
  let { k, engine, r } = await run([...doc, lp]);
  okAll(r);
  let out = await call(k, engine, "thread-attributes", {});
  assert.deepEqual(out.threads.map((t) => t.key).sort(), ["h:a", "lp:i3.1:h:a"], "the seed and the third hole; the second is skipped");
  const copy = out.threads.find((t) => t.key === "lp:i3.1:h:a"), seed = out.threads.find((t) => t.key === "h:a");
  assert.deepEqual([copy.feature, copy.face, copy.body, copy.designation, copy.pitch, copy.depth, copy.hand, copy.callout], ["h", "lp:i3.1:h:a:wall", "e1", "M4", 0.7, 6, "right", seed.callout]);
  near(copy.at[0], seed.at[0] + 20); near(copy.at[1], seed.at[1]); near(copy.at[2], seed.at[2]);
  assert.deepEqual(copy.dir.map((v) => Math.round(v)), [0, 0, -1]);
  // the pattern rolled back: the copies' threads are gone with it
  r = await engine.regenerate([...doc, lp], 4);
  assert.equal((await call(k, engine, "thread-attributes", {})).threads.length, 1);
  // mirrored: the copy is a left-hand thread
  const mirror = feat("mirror", "m", { ...defaults("mirror"), of: "features", features: ["h"], plane: { kind: "plane", plane: "right" } });
  ({ k, engine, r } = await run([...doc.slice(0, 2), sketch("hp", { a: { type: "point", x: 5, y: 10 } }, onFace("e1", "e1:end:ra")), sketch("s9", rect(-40, 0, 0, 20, "w")), extrude("e9", "s9", { operation: "add" }), doc[3], mirror]));
  okAll(r);
  out = await call(k, engine, "thread-attributes", {});
  assert.deepEqual(out.threads.map((t) => `${t.key} ${t.hand}`).sort(), ["h:a right", "m:m:h:a left"]);
  // whole bodies copied: the threads on them go along
  const bodies = feat("linear-pattern", "lb", { ...defaults("linear-pattern"), of: "bodies", bodies: ["e1"], merge: false, direction: { kind: "plane", plane: "front" }, spacing: 50, count: 2 });
  ({ k, engine, r } = await run([...doc, bodies]));
  okAll(r);
  out = await call(k, engine, "thread-attributes", {});
  assert.equal(out.threads.length, 2);
  const onCopy = out.threads.find((t) => t.key === "lb:i2.1:h:a");
  assert.ok(onCopy && onCopy.body !== "e1"); near(Math.abs(onCopy.at[1] - seed.at[1]), 50);
});
