// Node test for what the mechanical domain reads in besides STEP and BREP, with the real OpenCascade build:
// mesh files (STL binary and ASCII, OBJ, 3MF) as bodies and converted to solids (features/import-mesh.ts,
// kernel/ops/exchange-meshread.ts, exchange-meshsolid.ts, exchange-unzip.ts), and DXF and SVG drawings into a
// sketch (sketch/import-dxf.ts, import-svg.ts, import-shapes.ts).
// Run: node server/static/tests/cad-exchange-import.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const server = path.join(__dirname, "..", "..");
const esbuild = require(path.join(server, "node_modules", "esbuild"));

execFileSync(process.execPath, [path.join(server, "scripts", "gen-cad-registry.mjs")]);
const entry = `export * from "./kernel/index"; export * as Mesh from "./kernel/ops/exchange-mesh"; export * as Read from "./kernel/ops/exchange-meshread";
export * as Solid from "./kernel/ops/exchange-meshsolid"; export * as Zip from "./kernel/ops/exchange-zip"; export * as Unzip from "./kernel/ops/exchange-unzip";
export * as Flat from "./kernel/ops/exchange-2d";
export * as Dxf from "./sketch/import-dxf"; export * as Svg from "./sketch/import-svg"; export * as Shapes from "./sketch/import-shapes";
export * as Planar from "./sketch/planar"; export * as Curves from "./sketch/curves"; export * as McpSketch from "./mcp/sketch";`;
const bundle = esbuild.buildSync({ stdin: { contents: entry, resolveDir: path.join(server, "web", "domains", "mechanical"), loader: "ts" }, bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" });
const M = { exports: {} }; new Function("module", "exports", "require", bundle.outputFiles[0].text)(M, M.exports, require);
const K = M.exports;

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")), print: () => {}, printErr: () => {} });
  kernel = new K.Kernel(oc);
  return kernel;
}
const files = new Map();
globalThis.__junctionProjectFile = (f) => files.get(f.docId) || null;

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
const service = (name) => K.SERVICES.find((s) => s.name === name);
const call = async (k, engine, name, args) => {
  const mine = []; k.scope = mine;
  try { return await service(name).run({ oc: k.oc, k, state: engine.state, fail: (m) => new Error(m) }, args); }
  finally { k.scope = null; for (const o of mine.reverse()) { try { o.delete(); } catch (e) { /* gone */ } } }
};
const facesOf = (k, shape) => k.withScope(() => k.sub(shape, "face").length);
const edgesOf = (k, shape) => k.withScope(() => k.sub(shape, "edge").length);

// ---------------------------------------------------------------- meshes to test with
/** a box from (x0, y0, z0), sides a × b × c, as an indexed mesh facing outward */
function box(a, b = a, c = a, x0 = 0, y0 = 0, z0 = 0, flip = false) {
  const P = [[0, 0, 0], [a, 0, 0], [a, b, 0], [0, b, 0], [0, 0, c], [a, 0, c], [a, b, c], [0, b, c]].map((p) => [p[0] + x0, p[1] + y0, p[2] + z0]);
  const F = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  return { name: "box", positions: Float32Array.from(P.flat()), indices: Uint32Array.from(F.flatMap((f) => (flip ? [f[0], f[2], f[1]] : f))) };
}
function join(...parts) {
  const positions = [], indices = [];
  for (const p of parts) { const base = positions.length / 3; positions.push(...p.positions); indices.push(...Array.from(p.indices, (i) => i + base)); }
  return { name: "mesh", positions: Float32Array.from(positions), indices: Uint32Array.from(indices) };
}
function sphere(n, r = 10) {
  const pos = [], idx = [];
  const at = (i, j) => (i === 0 ? 0 : i === n ? 1 + (n - 1) * 2 * n : 1 + (i - 1) * 2 * n + (j % (2 * n)));
  pos.push(0, 0, r);
  for (let i = 1; i < n; i++) for (let j = 0; j < 2 * n; j++) { const th = (Math.PI * i) / n, ph = (Math.PI * j) / n; pos.push(r * Math.sin(th) * Math.cos(ph), r * Math.sin(th) * Math.sin(ph), r * Math.cos(th)); }
  pos.push(0, 0, -r);
  for (let i = 0; i < n; i++) for (let j = 0; j < 2 * n; j++) {
    const a = at(i, j), b = at(i + 1, j), c = at(i + 1, j + 1), d = at(i, j + 1);
    if (i > 0) idx.push(a, b, d);
    if (i < n - 1) idx.push(b, c, d);
  }
  return { name: "sphere", positions: Float32Array.from(pos), indices: Uint32Array.from(idx) };
}
const objText = (m, quads = false) => {
  const out = ["# test", "o thing"];
  for (let i = 0; i < m.positions.length; i += 3) out.push(`v ${m.positions[i]} ${m.positions[i + 1]} ${m.positions[i + 2]}`);
  out.push("vn 0 0 1");
  for (let t = 0; t < m.indices.length; t += 3) out.push(`f ${m.indices[t] + 1}//1 ${m.indices[t + 1] + 1}//1 ${m.indices[t + 2] + 1}//1`);
  return new TextEncoder().encode(out.join("\n") + "\n");
};
const importMesh = (id, docId, o = {}) => ({ id, type: "import-mesh", name: id, suppressed: false, params: { file: { docId, path: `models/${docId}`, name: docId }, as: "mesh", unit: "file", scale: 1, split: "solids", ...o } });
const rect = (x0, y0, x1, y1, p) => ({
  [`${p}1`]: { type: "point", x: x0, y: y0 }, [`${p}2`]: { type: "point", x: x1, y: y0 }, [`${p}3`]: { type: "point", x: x1, y: y1 }, [`${p}4`]: { type: "point", x: x0, y: y1 },
  [`${p}a`]: { type: "line", a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: "line", a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: "line", a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: "line", a: `${p}4`, b: `${p}1` },
});
const sketch = (id, entities, plane = { kind: "plane", plane: "top" }) => ({ id, type: "sketch", name: id, suppressed: false, params: { plane, sketch: { version: 1, entities, constraints: {} } } });
const extrude = (id, sk, o = {}) => ({ id, type: "extrude", name: id, suppressed: false, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth: 10, flip: false, targets: [], ...o } });

// ---------------------------------------------------------------- reading mesh files (pure)
test("STL binary and ASCII, OBJ and 3MF read to the same welded cube", async () => {
  const cube = box(10);
  const check = (part, what) => {
    const w = K.Read.weld(part), s = K.Read.meshStats(w);
    assert.equal(s.triangles, 12, what); assert.equal(s.vertices, 8, what);
    assert.ok(s.closed && !s.openEdges && !s.badEdges, what);
    near(s.volume, 1000); near(s.area, 600);
    assert.deepEqual(Array.from(s.bbox), [0, 0, 0, 10, 10, 10]);
  };
  const bin = K.Mesh.writeStlBinary([cube]);
  assert.equal(K.Read.meshFormat("a.STL", bin), "stl");
  const fromBin = K.Read.parseStl(bin, "models/cube.stl");
  assert.equal(fromBin.name, "cube"); assert.equal(fromBin.positions.length, 108);
  check(fromBin, "binary STL");
  check(K.Read.parseStl(K.Mesh.writeStlAscii([cube]), "cube.stl"), "ASCII STL");
  // a binary file whose header begins with "solid" is still binary
  const sly = bin.slice(); sly.set(new TextEncoder().encode("solid made by a tool"), 0);
  check(K.Read.parseStl(sly, "sly.stl"), "binary STL that starts with solid");
  check(K.Read.parseObj(objText(cube), "cube.obj"), "OBJ");
  // quads, negative indices and texture/normal slots
  const quad = new TextEncoder().encode("v 0 0 0\nv 10 0 0\nv 10 10 0\nv 0 10 0\nvt 0 0\nf -4/1 -3/1 -2/1 -1/1\n");
  const q = K.Read.parseObj(quad, "q.obj");
  assert.equal(q.indices.length, 6); near(K.Read.meshStats(q).area, 100);
  assert.equal(K.Read.meshStats(q).openEdges, 4);
  const pack = await K.Mesh.write3mf([cube], "mm");
  assert.equal(K.Read.meshFormat("noext", pack.subarray(0, 64)), "3mf");
  const three = await K.Read.parse3mf(pack, "cube.3mf");
  assert.equal(three.unit, "mm"); assert.equal(three.parts.length, 1); assert.equal(three.parts[0].name, "box");
  check(three.parts[0], "3MF");
  // inches, and what is not a mesh
  const inch = await K.Read.parse3mf(await K.Mesh.write3mf([cube], "in", 1 / 25.4), "cube.3mf");
  assert.equal(inch.unit, "in"); near(K.Read.meshStats(K.Read.weld(K.Read.scaleMesh(inch.parts[0], 25.4))).volume, 1000, 1e-4);
  assert.throws(() => K.Read.parseStl(new Uint8Array(40), "x.stl"), /not an STL/);
  assert.throws(() => K.Read.parseObj(new TextEncoder().encode("v 0 0 0\n"), "x.obj"), /no faces/);
  await assert.rejects(K.Read.parse3mf(new Uint8Array(100), "x.3mf"), /not a ZIP/);
  assert.equal(K.Read.meshFormat("part.step", new TextEncoder().encode("ISO-10303-21;")), null);
});

test("a 3MF with components, transforms and a build of two items", async () => {
  const model = `<?xml version="1.0"?><model unit="centimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>
<object id="1" name="unit" type="model"><mesh><vertices>${Array.from({ length: 8 }, (_, i) => { const p = box(1).positions; return `<vertex x="${p[i * 3]}" y="${p[i * 3 + 1]}" z="${p[i * 3 + 2]}"/>`; }).join("")}</vertices>
<triangles>${Array.from({ length: 12 }, (_, t) => { const x = box(1).indices; return `<triangle v1="${x[t * 3]}" v2="${x[t * 3 + 1]}" v3="${x[t * 3 + 2]}"/>`; }).join("")}</triangles></mesh></object>
<object id="2" name="pair" type="model"><components><component objectid="1"/><component objectid="1" transform="1 0 0 0 1 0 0 0 1 5 0 0"/></components></object>
</resources><build><item objectid="2"/><item objectid="1" transform="2 0 0 0 2 0 0 0 2 0 10 0"/></build></model>`;
  const pack = await K.Zip.zip([{ name: "3D/3dmodel.model", data: new TextEncoder().encode(model) }]);
  const names = (await K.Unzip.unzip(pack)).map((e) => e.name);
  assert.deepEqual(names, ["3D/3dmodel.model"]);
  const f = await K.Read.parse3mf(pack, "two.3mf");
  assert.equal(f.unit, "cm"); assert.deepEqual(f.parts.map((p) => p.name), ["pair", "unit"]);
  const pair = K.Read.meshStats(K.Read.weld(f.parts[0])), big = K.Read.meshStats(K.Read.weld(f.parts[1]));
  assert.equal(pair.triangles, 24); near(pair.volume, 2); assert.deepEqual(Array.from(pair.bbox), [0, 0, 0, 6, 1, 1]);
  near(big.volume, 8); assert.deepEqual(Array.from(big.bbox), [0, 10, 0, 2, 12, 2]);
});

// ---------------------------------------------------------------- meshes as bodies
test("the import-mesh feature is registered and hidden from the toolbar", () => {
  const f = K.FEATURES.find((x) => x.type === "import-mesh");
  assert.ok(f && f.toolbar === false);
  assert.deepEqual(f.defaults(), { file: null, as: "mesh", unit: "file", scale: 1, split: "solids" });
});

test("a cube STL: a mesh body of 12 faces with volume a³, and a solid of 6 faces when converted", async () => {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  for (const [id, data] of [["cube-bin.stl", K.Mesh.writeStlBinary([box(10)])], ["cube-ascii.stl", K.Mesh.writeStlAscii([box(10)])], ["cube.obj", objText(box(10))], ["cube.3mf", await K.Mesh.write3mf([box(10)], "mm")]]) {
    files.set(id, data);
    let r = await engine.regenerate([importMesh("m", id)], 1);
    assert.equal(r.features[0].status, "ok", `${id}: ${r.features[0].message}`);
    assert.match(r.features[0].info, /12 triangles · 10 × 10 × 10 mm · closed · 1000 mm³ · 600 mm²/);
    assert.equal(engine.state.bodies.length, 1);
    let b = engine.state.bodies[0];
    assert.ok(!b.sheet, `${id}: a closed mesh is a solid`);
    assert.equal(facesOf(k, b.shape), 12); near(k.volume(b.shape), 1000);
    assert.equal(b.topo.faces[0].name, "m:s1:f1"); assert.equal(b.topo.edges.length, 18); assert.equal(b.topo.vertices.length, 8);
    assert.deepEqual(r.bodies[0].mesh.bbox.map((v) => Math.round(v * 1e6) / 1e6), [0, 0, 0, 10, 10, 10]);
    // Convert to solid
    r = await engine.regenerate([importMesh("m", id, { as: "solid" })], 1);
    assert.equal(r.features[0].status, "ok", `${id}: ${r.features[0].message}`);
    b = engine.state.bodies[0];
    assert.equal(facesOf(k, b.shape), 6, `${id}: flat faces are merged`); assert.equal(edgesOf(k, b.shape), 12);
    near(k.volume(b.shape), 1000); assert.ok(k.sound(b.shape));
  }
});

test("unit and scale; the measure, mass and export services work on a mesh body", async () => {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  files.set("inch.stl", K.Mesh.writeStlBinary([box(1)]));
  let r = await engine.regenerate([importMesh("m", "inch.stl", { unit: "in", scale: 2 })], 1);
  assert.equal(r.features[0].status, "ok", r.features[0].message);
  near(k.volume(engine.state.bodies[0].shape), Math.pow(50.8, 3), 1e-5);
  files.set("cube.stl", K.Mesh.writeStlBinary([box(10)]));
  r = await engine.regenerate([importMesh("m", "cube.stl")], 1);
  const mass = await call(k, engine, "mass-properties", {});
  near(mass.volume ?? mass.total?.volume ?? mass.bodies?.[0]?.volume, 1000);
  // out again as STEP (exact facets) and STL
  const step = await call(k, engine, "export-step", { format: "step" });
  assert.match(new TextDecoder().decode(step.data.subarray(0, 20)), /^ISO-10303-21;/);
  const stl = await call(k, engine, "export-mesh", { format: "stl", resolution: "coarse" });
  near(K.Mesh.meshVolume(K.Mesh.readStl(stl.data)), 1000, 1e-5);
  assert.equal(stl.triangles, 12);
  // bad values say so
  r = await engine.regenerate([importMesh("m", "cube.stl", { scale: 0 })], 1);
  assert.equal(r.features[0].status, "error"); assert.match(r.features[0].message, /scale/);
  files.set("junk.stl", new TextEncoder().encode("hello"));
  r = await engine.regenerate([importMesh("m", "junk.stl")], 1);
  assert.equal(r.features[0].status, "error"); assert.match(r.features[0].message, /not an STL/);
});

test("a mesh body is cut by a later feature, and a later feature can sketch on its face", async () => {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  files.set("cube.stl", K.Mesh.writeStlBinary([box(10)]));
  for (const as of ["mesh", "solid"]) {
    const r = await engine.regenerate([
      importMesh("m", "cube.stl", { as }),
      sketch("s", { c: { type: "point", x: 5, y: 5 }, h: { type: "circle", center: "c", r: 2 } }),
      extrude("cut", "s", { operation: "remove", depth: 10, targets: [] }),
    ], 3);
    assert.deepEqual(r.features.map((f) => f.status), ["ok", "ok", "ok"], JSON.stringify(r.features.map((f) => f.message)));
    assert.equal(engine.state.bodies.length, 1);
    near(k.volume(engine.state.bodies[0].shape), 1000 - Math.PI * 4 * 10, 1e-6);
  }
});

test("open meshes are surfaces, separate pieces are separate bodies, cavities are cavities", async () => {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  // a cube with its top missing
  const open = box(10); open.indices = open.indices.slice(0, 6).length ? Uint32Array.from([...open.indices.slice(0, 6), ...open.indices.slice(12)]) : open.indices;
  files.set("open.stl", K.Mesh.writeStlBinary([open]));
  let r = await engine.regenerate([importMesh("m", "open.stl")], 1);
  assert.equal(r.features[0].status, "warning"); assert.match(r.features[0].message, /not closed: it is a surface/);
  assert.match(r.features[0].info, /10 triangles .* open \(4 open edges\)/);
  assert.equal(engine.state.bodies.length, 1); assert.ok(engine.state.bodies[0].sheet);
  r = await engine.regenerate([importMesh("m", "open.stl", { as: "solid" })], 1);
  assert.equal(r.features[0].status, "error"); assert.match(r.features[0].message, /not closed \(4 open edges\)/);
  // two cubes apart: two bodies, or one
  files.set("two.stl", K.Mesh.writeStlBinary([join(box(10), box(5, 5, 5, 20, 0, 0))]));
  r = await engine.regenerate([importMesh("m", "two.stl")], 1);
  assert.equal(r.features[0].status, "ok", r.features[0].message);
  assert.deepEqual(engine.state.bodies.map((b) => b.id), ["m:s1", "m:s2"]);
  assert.deepEqual(engine.state.bodies.map((b) => Math.round(k.volume(b.shape))).sort((a, b) => a - b), [125, 1000]);
  assert.deepEqual(engine.state.bodies.map((b) => b.name), ["two 1", "two 2"]);
  r = await engine.regenerate([importMesh("m", "two.stl", { split: "one" })], 1);
  assert.equal(engine.state.bodies.length, 1); near(k.volume(engine.state.bodies[0].shape), 1125);
  // a cube with a cubic hollow inside (the inner skin faces inward)
  files.set("hollow.stl", K.Mesh.writeStlBinary([join(box(10), box(4, 4, 4, 3, 3, 3, true))]));
  r = await engine.regenerate([importMesh("m", "hollow.stl", { as: "solid" })], 1);
  assert.equal(r.features[0].status, "ok", r.features[0].message);
  assert.equal(engine.state.bodies.length, 1); near(k.volume(engine.state.bodies[0].shape), 1000 - 64);
  assert.equal(facesOf(k, engine.state.bodies[0].shape), 12);
  // a mesh wound inside out comes in the right way round
  files.set("inside-out.stl", K.Mesh.writeStlBinary([box(10, 10, 10, 0, 0, 0, true)]));
  r = await engine.regenerate([importMesh("m", "inside-out.stl")], 1);
  assert.equal(r.features[0].status, "ok", r.features[0].message); near(k.volume(engine.state.bodies[0].shape), 1000);
});

test("a round mesh of a few thousand triangles; one that is too large says what to do", async () => {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const ball = sphere(24);
  files.set("ball.stl", K.Mesh.writeStlBinary([ball]));
  const t0 = Date.now();
  const r = await engine.regenerate([importMesh("m", "ball.stl")], 1);
  assert.equal(r.features[0].status, "ok", r.features[0].message);
  const b = engine.state.bodies[0];
  assert.equal(facesOf(k, b.shape), ball.indices.length / 3);
  near(k.volume(b.shape), K.Read.meshStats(ball).volume, 1e-5);
  assert.ok(k.volume(b.shape) > 0.97 * (4 / 3) * Math.PI * 1000);
  console.log(`# a sphere of ${ball.indices.length / 3} triangles as a body: ${Date.now() - t0} ms`);
  // too large: refused before the kernel sees it
  const n = K.Solid.MAX_FACETS + 1;
  const big = new Uint8Array(84 + n * 50); new DataView(big.buffer).setUint32(80, n, true);
  const v = new DataView(big.buffer);
  for (let t = 0; t < n; t++) { const o = 84 + t * 50 + 12; v.setFloat32(o + 12, 1, true); v.setFloat32(o + 28, 1, true); v.setFloat32(o + 8, t, true); v.setFloat32(o + 20, t, true); v.setFloat32(o + 32, t, true); }
  files.set("big.stl", big);
  const r2 = await engine.regenerate([importMesh("m", "big.stl")], 1);
  assert.equal(r2.features[0].status, "error"); assert.match(r2.features[0].message, /60,001 triangles.*up to 60,000.*Decimat/);
});

test("a mesh over the limit is brought in reduced when asked: vertex clustering gets under the target, keeps the outline, and the feature says what it did", async () => {
  const ball = sphere(130, 50), n = ball.indices.length / 3;
  assert.ok(n > K.Solid.MAX_FACETS, `${n} triangles`);
  const welded = K.Read.weld(ball);
  // the reader's own step: as fine as the target allows, no triangle twice, none without area
  const r = K.Read.reduceMesh(welded, 5000);
  assert.deepEqual([r.from, r.to === r.mesh.indices.length / 3], [n, true]);
  assert.ok(r.to <= 5000 && r.to > 2500, `${r.to} triangles: under the target and not far under`);
  assert.ok(r.cell > 0 && r.cell < 10, `cubes of ${r.cell} mm on a ball of 100`);
  const seen = new Set();
  for (let t = 0; t < r.mesh.indices.length; t += 3) { const tri = Array.from(r.mesh.indices.subarray(t, t + 3)); assert.equal(new Set(tri).size, 3); const key = tri.sort((a, b) => a - b).join(","); assert.ok(!seen.has(key)); seen.add(key); }
  const st = K.Read.meshStats(r.mesh), full = K.Read.meshStats(welded);
  for (let i = 0; i < 6; i++) assert.ok(Math.abs(st.bbox[i] - full.bbox[i]) < r.cell, "the outline is within one cube");
  assert.ok(st.area > 0.9 * full.area && st.area < 1.1 * full.area, `area ${st.area} of ${full.area}`);
  // a mesh within the target is handed back untouched
  const same = K.Read.reduceMesh(welded, n);
  assert.ok(same.mesh === welded && same.cell === 0 && same.to === n);
  // the feature: refused as before without the option (and the sentence names it), brought in with it
  files.set("fine.stl", K.Mesh.writeStlBinary([ball]));
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  let out = await engine.regenerate([importMesh("m", "fine.stl")], 1);
  assert.equal(out.features[0].status, "error"); assert.match(out.features[0].message, /Reduce a large mesh/);
  const t0 = Date.now();
  out = await engine.regenerate([importMesh("m", "fine.stl", { reduce: true, split: "one" })], 1);
  assert.notEqual(out.features[0].status, "error", out.features[0].message);
  const faces = engine.state.bodies.reduce((t, b) => t + facesOf(k, b.shape), 0);
  assert.ok(faces <= K.Solid.MAX_FACETS && faces > 20000, `${faces} faces`);
  const said = JSON.stringify(out.features[0]);
  assert.match(said, new RegExp(`Reduced from ${n.toLocaleString("en-US")} to [\\d,]+ triangles.*corners nearer than about [\\d.]+ mm were merged`));
  console.log(`# ${n} triangles reduced to ${faces} and made a body: ${Date.now() - t0} ms`);
  // a file within the limit is not touched by the option
  files.set("ball.stl", K.Mesh.writeStlBinary([sphere(24)]));
  out = await engine.regenerate([importMesh("m", "ball.stl", { reduce: true })], 1);
  assert.equal(out.features[0].status, "ok", out.features[0].message);
  assert.equal(facesOf(k, engine.state.bodies[0].shape), sphere(24).indices.length / 3);
  engine.dispose();
});

// ---------------------------------------------------------------- DXF and SVG into a sketch
const dxf = (entities, header = "") => `0\nSECTION\n2\nHEADER\n${header}0\nENDSEC\n0\nSECTION\n2\nENTITIES\n${entities}0\nENDSEC\n0\nEOF\n`;
const idMaker = () => { const n = {}; return (p) => p + (n[p] = (n[p] || 0) + 1); };
const sketchOf = (shapes) => { const made = K.Shapes.sketchEntities(shapes, idMaker()); return { made, data: { version: 1, entities: made.entities, constraints: {} } }; };
const regionsOf = (data) => K.Planar.findRegions(data);
const typesOf = (entities) => Object.values(entities).filter((e) => e.type !== "point").map((e) => e.type).sort();

test("a DXF rectangle is four lines that close one region, in the file's unit", () => {
  const lw = "0\nLWPOLYLINE\n8\n0\n90\n4\n70\n1\n10\n0\n20\n0\n10\n2\n20\n0\n10\n2\n20\n1\n10\n0\n20\n1\n";
  const d = K.Dxf.readDxf(dxf(lw, "9\n$INSUNITS\n70\n1\n"));
  assert.equal(d.unitMm, 25.4); assert.equal(d.unitName, "inches");
  assert.deepEqual(d.shapes.map((s) => s.kind), ["line", "line", "line", "line"]);
  const { made, data } = sketchOf(K.Shapes.placeShapes(d.shapes, { unitMm: d.unitMm }));
  assert.deepEqual(made.counts, { line: 4 }); assert.equal(made.points.length, 4, "the corners are shared");
  const xs = made.points.map((p) => made.entities[p].x), ys = made.points.map((p) => made.entities[p].y);
  near(Math.max(...xs), 50.8); near(Math.max(...ys), 25.4); near(Math.min(...xs), 0);
  const regions = regionsOf(data);
  assert.equal(regions.regions ? regions.regions.length : regions.length, 1);
  assert.equal(K.Shapes.countsText(made.counts), "4 lines");
  // four separate LINE entities close as well, and scale and anchor place them
  const lines = [[0, 0, 40, 0], [40, 0, 40, 20], [40, 20, 0, 20], [0, 20, 0, 0]].map((l) => `0\nLINE\n10\n${l[0]}\n20\n${l[1]}\n11\n${l[2]}\n21\n${l[3]}\n`).join("");
  const d2 = K.Dxf.readDxf(dxf(lines));
  assert.equal(d2.unitMm, null);
  const placed = K.Shapes.placeShapes(d2.shapes, { scale: 0.5, anchor: "center", x: 100, y: 0 });
  assert.deepEqual(K.Shapes.shapesBox(placed), [90, -5, 110, 5]);
  assert.equal(sketchOf(placed).made.points.length, 4);
});

test("DXF circles, arcs, bulges, ellipses, splines, blocks; what is left out is counted", () => {
  const text = dxf([
    "0\nCIRCLE\n10\n5\n20\n5\n40\n2\n",
    "0\nARC\n10\n0\n20\n0\n40\n10\n50\n0\n51\n90\n",
    // a slot: two lines and two half circles by bulge 1
    "0\nLWPOLYLINE\n90\n4\n70\n1\n10\n0\n20\n20\n10\n10\n20\n20\n42\n1\n10\n10\n20\n24\n10\n0\n20\n24\n42\n1\n",
    "0\nELLIPSE\n10\n30\n20\n0\n11\n4\n21\n0\n40\n0.5\n41\n0\n42\n6.283185307179586\n",
    "0\nELLIPSE\n10\n30\n20\n10\n11\n4\n21\n0\n40\n0.5\n41\n0\n42\n1.5707963267948966\n",
    // a clamped cubic B-spline of 5 poles (two Bézier spans)
    "0\nSPLINE\n70\n8\n71\n3\n72\n9\n73\n5\n40\n0\n40\n0\n40\n0\n40\n0\n40\n1\n40\n2\n40\n2\n40\n2\n40\n2\n10\n0\n20\n40\n10\n2\n20\n44\n10\n5\n20\n38\n10\n8\n20\n44\n10\n10\n20\n40\n",
    "0\nTEXT\n10\n0\n20\n0\n40\n2\n1\nhello\n", "0\nDIMENSION\n",
  ].join(""));
  const d = K.Dxf.readDxf(text);
  assert.deepEqual(d.skipped, { TEXT: 1, DIMENSION: 1 }); assert.equal(K.Shapes.skippedText(d.skipped), "1 DIMENSION and 1 TEXT");
  assert.deepEqual(d.shapes.map((s) => s.kind), ["circle", "arc", "line", "arc", "line", "arc", "ellipse", "ellipse", "bezier", "bezier"]);
  const { made, data } = sketchOf(d.shapes);
  assert.deepEqual(made.counts, { circle: 1, arc: 3, line: 2, ellipse: 1, ellipticalArc: 1, bspline: 2 });
  // the slot's arcs: radius 2, centred on its ends, and the slot is a closed region (with the circle: two)
  const slotArcs = d.shapes.filter((s) => s.kind === "arc" && Math.abs(s.r - 2) < 1e-9);
  assert.deepEqual(slotArcs.map((s) => s.c.map((v) => Math.round(v * 1e6) / 1e6)), [[10, 22], [0, 22]]);
  const found = regionsOf(data); const regions = found.regions || found;
  assert.ok(regions.length >= 3, `the circle, the slot and the ellipse are regions (${regions.length})`);
  // the Bézier spans are the spline: compare points of both
  const poles = [[0, 40], [2, 44], [5, 38], [8, 44], [10, 40]], knots = [0, 0, 0, 0, 1, 2, 2, 2, 2];
  const whole = { degree: 3, poles, weights: null, knots };
  const spans = d.shapes.filter((s) => s.kind === "bezier");
  spans.forEach((b, i) => {
    assert.equal(b.poles.length, 4);
    const bez = { degree: 3, poles: b.poles, weights: null, knots: [0, 0, 0, 0, 1, 1, 1, 1] };
    for (const t of [0, 0.25, 0.5, 0.75, 1]) { const p = K.Curves.nurbsAt(bez, t), q = K.Curves.nurbsAt(whole, i + t); near(p[0], q[0], 1e-9); near(p[1], q[1], 1e-9); }
  });
  assert.deepEqual(spans[0].poles[3], spans[1].poles[0]);
  // a block inserted twice, the second turned a quarter and doubled
  const withBlock = `0\nSECTION\n2\nBLOCKS\n0\nBLOCK\n2\nTAB\n10\n0\n20\n0\n0\nLINE\n10\n0\n20\n0\n11\n3\n21\n0\n0\nCIRCLE\n10\n3\n20\n0\n40\n1\n0\nENDBLK\n0\nENDSEC\n0\nSECTION\n2\nENTITIES\n0\nINSERT\n2\nTAB\n10\n10\n20\n10\n0\nINSERT\n2\nTAB\n10\n0\n20\n0\n41\n2\n42\n2\n50\n90\n0\nENDSEC\n0\nEOF\n`;
  const b = K.Dxf.readDxf(withBlock).shapes;
  assert.deepEqual(b.map((s) => s.kind), ["line", "circle", "line", "circle"]);
  assert.deepEqual(b[1].c, [13, 10]); near(b[3].c[0], 0, 1e-9); near(b[3].c[1], 6); near(b[3].r, 2);
  assert.throws(() => K.Dxf.readDxf("hello"), /not a DXF/);
  assert.throws(() => K.Dxf.readDxf(dxf("0\nTEXT\n1\nx\n")), /nothing a sketch can take/);
});

test("what Junction writes as DXF and SVG reads back as the same sketch", () => {
  const drawing = { curves: [{ kind: "line", a: [0, 0], b: [30, 0] }, { kind: "line", a: [30, 0], b: [30, 10] }, { kind: "arc", c: [20, 10], r: 10, start: 0, end: Math.PI / 2 }, { kind: "line", a: [20, 20], b: [0, 20] }, { kind: "line", a: [0, 20], b: [0, 0] }, { kind: "circle", c: [10, 10], r: 4 }] };
  for (const [format, read] of [["dxf", (t) => K.Dxf.readDxf(t)], ["svg", (t) => K.Svg.readSvg(t)]]) {
    const text = format === "dxf" ? K.Flat.writeDxf(drawing, "mm") : K.Flat.writeSvg(drawing, "mm");
    assert.equal(K.Svg.drawingFormat("x", text), format);
    const d = read(text);
    near(d.unitMm, 1, 1e-9);
    const placed = K.Shapes.placeShapes(d.shapes, { unitMm: d.unitMm, anchor: "corner" });
    const box = K.Shapes.shapesBox(placed).map((v) => Math.round(v * 1e4) / 1e4);
    assert.deepEqual(box, [0, 0, 30, 20], format);
    const { made, data } = sketchOf(placed);
    assert.equal(made.counts.circle, 1, format); assert.equal(made.counts.arc, 1, format); assert.equal(made.counts.line, 4, format);
    const arc = Object.values(made.entities).find((e) => e.type === "arc");
    const P = (id) => [made.entities[id].x, made.entities[id].y];
    // counter-clockwise from (30, 10) to (20, 20) about (20, 10): not turned inside out by SVG's Y pointing down
    near(P(arc.center)[0], 20, 1e-4); near(P(arc.center)[1], 10, 1e-4); near(P(arc.start)[0], 30, 1e-4); near(P(arc.start)[1], 10, 1e-4); near(P(arc.end)[0], 20, 1e-4); near(P(arc.end)[1], 20, 1e-4);
    const found = regionsOf(data);
    assert.ok(found.regions.some((r) => r.holes.length === 1) && !found.open.length, `${format}: the outline is closed, with the circle as its hole`);
  }
});

test("SVG paths, shapes and transforms", () => {
  const svg = `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="50mm" viewBox="0 0 200 100">
  <defs><path d="M0 0L5 5"/></defs><!-- <rect width="9" height="9"/> -->
  <g transform="translate(20 10)"><rect x="0" y="0" width="40" height="20"/><rect x="60" y="0" width="40" height="20" rx="5"/></g>
  <circle cx="20" cy="80" r="10" transform="scale(2 1)"/>
  <path d="M 100,60 c 10,-20 30,-20 40,0 q 10 10 20 0 t 20 0 z"/>
  <polygon points="150,10 190,10 170,40"/><text x="0" y="0">no</text><use href="#a"/></svg>`;
  const d = K.Svg.readSvg(svg);
  near(d.unitMm, 0.5); assert.deepEqual(d.skipped, { text: 1, use: 1 });
  const placed = K.Shapes.placeShapes(d.shapes, { unitMm: d.unitMm });
  const { made } = sketchOf(placed);
  // rect: 4 lines; rounded rect: 4 lines + 4 arcs; stretched circle: 4 rational Béziers; path: 1 cubic, 2 quadratics, 1 closing line; polygon: 3 lines
  assert.deepEqual(made.counts, { line: 12, arc: 4, bspline: 7 });
  const rational = Object.values(made.entities).filter((e) => e.type === "bspline" && e.weights);
  assert.equal(rational.length, 4); assert.ok(rational.every((e) => e.degree === 2 && Math.abs(e.weights[1] - Math.SQRT1_2) < 1e-9));
  // the first rect: user (20, 10)-(60, 30), Y turned over in a 100 high box, half a millimetre a unit
  const first = placed.slice(0, 4).flatMap((s) => [s.a, s.b]);
  assert.deepEqual([Math.min(...first.map((p) => p[0])), Math.min(...first.map((p) => p[1])), Math.max(...first.map((p) => p[0])), Math.max(...first.map((p) => p[1]))], [10, 35, 30, 45]);
  // the corner arcs of the rounded rect have radius 2.5 mm
  assert.ok(placed.filter((s) => s.kind === "arc").every((s) => Math.abs(s.r - 2.5) < 1e-9));
  assert.deepEqual(K.Svg.parseTransform("translate(5,6) rotate(90)").map((v) => Math.round(v * 1e9) / 1e9), [0, 1, -1, 0, 5, 6]);
  // an arc flag pair written without spaces, and a full relative path
  const arcs = K.Svg.pathShapes("M0 0a5 5 0 0110 0");
  assert.equal(arcs.length, 1); assert.equal(arcs[0].kind, "arc"); near(arcs[0].r, 5); near(arcs[0].c[0], 5); near(arcs[0].c[1], 0, 1e-9);
  assert.throws(() => K.Svg.readSvg("<html></html>"), /not an SVG/);
});

test("the assistant's sketch shapes take a DXF or an SVG as text", () => {
  const out = {}, problems = [];
  const lines = [[0, 0, 40, 0], [40, 0, 40, 20], [40, 20, 0, 20], [0, 20, 0, 0]].map((l) => `0\nLINE\n10\n${l[0]}\n20\n${l[1]}\n11\n${l[2]}\n21\n${l[3]}\n`).join("");
  assert.equal(K.McpSketch.extraShape({ type: "dxf", content: dxf(lines), unit: "cm", anchor: "center" }, "shape 1", idMaker(), out, problems), true);
  assert.deepEqual(problems, []);
  assert.deepEqual(typesOf(out), ["line", "line", "line", "line"]);
  const pts = Object.values(out).filter((e) => e.type === "point");
  assert.equal(pts.length, 4); assert.deepEqual([...new Set(pts.map((p) => Math.abs(p.x)))], [200]); assert.deepEqual([...new Set(pts.map((p) => Math.abs(p.y)))], [100]);
  const out2 = {};
  K.McpSketch.extraShape({ type: "svg", content: '<svg viewBox="0 0 10 10" width="10mm"><circle cx="5" cy="5" r="2"/></svg>' }, "shape 2", idMaker(), out2, problems);
  assert.deepEqual(typesOf(out2), ["circle"]);
  K.McpSketch.extraShape({ type: "dxf" }, "shape 3", idMaker(), {}, problems);
  K.McpSketch.extraShape({ type: "svg", content: "nope" }, "shape 4", idMaker(), {}, problems);
  assert.equal(problems.length, 2); assert.match(problems[0], /needs content/); assert.match(problems[1], /not an SVG/);
  assert.ok(K.McpSketch.SHAPE_TYPES.includes("dxf") && K.McpSketch.SHAPE_TYPES.includes("svg"));
});

// ---------------------------------------------------------------- an assembly's parts as one file
test("placed solids are written as one STEP with names and colours, as STL in a unit, and say what was not sent", async () => {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  await engine.regenerate([sketch("s", rect(0, 0, 10, 10, "r")), extrude("e", "s")], 2);
  const brep = (await call(k, engine, "body-brep", { bodies: null })).bodies[0].brep;
  const at = (x) => [1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0];
  const parts = [{ key: "cube", brep, transform: at(0), name: "Block", color: [0.8, 0.2, 0.1] }, { key: "cube", transform: at(30), name: "Block" }];
  const step = await call(k, engine, "export-placed", { parts, format: "step", schema: "AP242" });
  assert.equal(step.parts, 2);
  const text = new TextDecoder().decode(step.data);
  assert.match(text, /PRODUCT\('Block'/); assert.match(text, /PRODUCT\('Block \(2\)'/); assert.match(text, /COLOUR_RGB\('',0\.8\d*,0\.(19|2)\d*,0\.(09|1)\d*\)/); assert.match(text, /AP242/);
  const stl = await call(k, engine, "export-placed", { parts: parts.map((p) => ({ ...p, brep: undefined })), format: "stl", unit: "cm", resolution: "coarse" });
  const mesh = K.Read.weld(K.Read.parseStl(stl.data, "a.stl")), stats = K.Read.meshStats(mesh);
  assert.equal(stl.triangles, 24); near(stats.volume, 2, 1e-5);
  assert.deepEqual(Array.from(stats.bbox).map((v) => Math.round(v * 1e5) / 1e5), [0, 0, 0, 4, 1, 1]);
  const glb = await call(k, engine, "export-placed", { parts, format: "glb" });
  assert.equal(new TextDecoder().decode(glb.data.subarray(0, 4)), "glTF");
  const three = await K.Read.parse3mf((await call(k, engine, "export-placed", { parts, format: "3mf", unit: "in" })).data, "a.3mf");
  assert.equal(three.unit, "in"); assert.deepEqual(three.parts.map((p) => p.name), ["Block", "Block (2)"]);
  const none = await call(k, engine, "export-placed", { parts: [{ key: "never-sent", transform: at(0), name: "x" }], format: "step" });
  assert.deepEqual(none.missing, ["never-sent"]);
  await assert.rejects(call(k, engine, "export-placed", { parts: [], format: "step" }), /nothing to export/);
});
