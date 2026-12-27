// Node test for the deeper solid and surface options of the mechanical domain, on the real OpenCascade build:
//   fillet: full round, conic and curvature-continuous sections, two radii, partial, tangent propagation off
//           (kernel/ops/blend-sections.ts), radii at picked vertices of a variable fillet;
//   sweep:  profile control (keep orientation, lock direction, guide), twist, scale, thin
//           (kernel/ops/sweep-sections.ts), a surface along a path with a corner;
//   loft:   guides, start and end conditions (kernel/ops/loft-sections.ts), a face and a point as profiles,
//           a picked region, a path, closed, thin, corner to corner;
//   curves: offset curve on a face, isoparametric curve, edit curve; fill with a guide curve;
//   analysis: draft, curvature, curvature comb, dihedral angle, thickness (inspect/analysis.ts, the
//           services/analysis-*.ts worker services, and the cad_check kinds of mcp/analysis-checks.ts).
// Run: node server/static/tests/cad-blends.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const server = path.join(__dirname, "..", "..");
const esbuild = require(path.join(server, "node_modules", "esbuild"));

execFileSync(process.execPath, [path.join(server, "scripts", "gen-cad-registry.mjs")]);
const bundleOf = (rel) => {
  const b = esbuild.buildSync({ entryPoints: [path.join(server, "web", "domains", "mechanical", ...rel.split("/"))], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" });
  const M = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(M, M.exports, require);
  return M.exports;
};
const K = bundleOf("kernel/index.ts");
const CHECKS = bundleOf("mcp/analysis-checks.ts");

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}

// ---- documents
const pt = (x, y) => ({ type: "point", x, y });
const polyline = (pts, p, closed = false) => {
  const out = {};
  pts.forEach((q, i) => { out[`${p}p${i}`] = pt(q[0], q[1]); });
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) out[`${p}${i + 1}`] = { type: "line", a: `${p}p${i}`, b: `${p}p${(i + 1) % pts.length}` };
  return out;
};
const rect = (x0, y0, x1, y1, p) => polyline([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], p, true);
const circle = (x, y, r, p) => ({ [`${p}c`]: pt(x, y), [`${p}1`]: { type: "circle", center: `${p}c`, r } });
const sketch = (id, entities, plane = "top") => ({ id, type: "sketch", name: id, suppressed: false, params: { plane: typeof plane === "string" ? { kind: "plane", plane } : plane, sketch: { version: 1, entities, constraints: {} } } });
const feature = (id, type, params) => ({ id, type, name: id, suppressed: false, params });
const extrude = (id, sk, o = {}) => feature(id, "extrude", { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth: 10, flip: false, targets: [], ...o });
const offsetPlane = (id, distance, plane = "top") => feature(id, "plane", { method: "offset", ref: { kind: "plane", plane }, distance });
const datum = (f) => ({ kind: "datum", feature: f });
const curve = (f, entity) => ({ kind: "sketch", feature: f, entity });
const face = (body, name) => ({ kind: "face", body, name });
const edge = (body, a, b) => ({ kind: "edge", body, name: `edge(${[a, b].sort().join("|")})` });
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);

async function build(features) {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const r = await engine.regenerate(features, features.length);
  const status = r.features.map((f) => f.status + (f.message ? ": " + f.message : ""));
  const last = () => engine.state.bodies[engine.state.bodies.length - 1];
  return { k, engine, r, status, body: (id) => engine.state.bodies.find((b) => b.id === id), last, vol: () => k.volume(last().shape), names: () => last().topo.faces.map((f) => f.name) };
}
const ok = (m) => assert.deepEqual(m.status, new Array(m.status.length).fill("ok"));
async function call(k, engine, name, args) {
  const mine = []; k.scope = mine;
  return Promise.resolve().then(() => K.SERVICES.find((s) => s.name === name).run({ oc: k.oc, k, state: engine.state, fail: (m) => new Error(m) }, args)).finally(() => { k.scope = null; for (const o of mine.reverse()) { try { o.delete(); } catch (e) { /* gone */ } } });
}
/** the drawn length of a reference curve */
const drawn = (m, id) => { const p = m.engine.state.datums[id].points; let s = 0; for (let i = 3; i < p.length; i += 3) { if (Number.isNaN(p[i]) || Number.isNaN(p[i - 3])) continue; s += Math.hypot(p[i] - p[i - 3], p[i + 1] - p[i - 2], p[i + 2] - p[i - 1]); } return s; };

// ---------------------------------------------------------------------------------------------------- fillet

const rib = () => [sketch("s", rect(0, 0, 40, 10, "r")), extrude("e", "s", { depth: 20 })];   // 40 long, 10 thick, 20 high
const TOP = "e:end:r1";

test("the new fillet options are fields of the feature (so the assistant's edits can set them)", () => {
  const keys = (type) => K.FEATURES.find((f) => f.type === type).schema.map((f) => f.key);
  for (const key of ["type", "side1", "centre", "side2", "section", "rho", "asymmetric", "radius2", "propagate", "partial", "partialStart", "partialEnd"]) assert.ok(keys("fillet").includes(key), key);
  for (const key of ["vertices", "vertexRadii"]) assert.ok(keys("variable-fillet").includes(key), key);
  for (const key of ["orientation", "lockDirection", "guide", "twist", "endScale", "thin", "thickness"]) assert.ok(keys("sweep").includes(key), key);
  for (const key of ["startFace", "endFace", "pick", "match", "closed", "guides", "path", "startCondition", "startMagnitude", "endCondition", "endMagnitude", "thin", "thickness"]) assert.ok(keys("loft").includes(key), key);
  for (const type of ["offset-curve", "iso-curve", "edit-curve"]) assert.ok(K.FEATURES.some((f) => f.type === type), type);
  // defaults leave every feature as it was: an edge fillet with the kernel's own builder
  const d = K.FEATURES.find((f) => f.type === "fillet").defaults();
  assert.equal(d.type, "edge"); assert.equal(d.section, "circular"); assert.equal(d.propagate, true); assert.equal(d.partial, false);
});

test("full round: the top of a 10 mm rib becomes a 5 mm half cylinder", async () => {
  const m = await build([...rib(), feature("f", "fillet", { type: "full", side1: [face("e", "e:side:r1")], centre: [face("e", TOP)], side2: [face("e", "e:side:r3")] })]);
  ok(m);
  // two corners of 5 × 5 less a quarter disc each, along 40 mm
  near(m.vol(), 8000 - 25 * (2 - Math.PI / 2) * 40, 1e-9);
  assert.ok(m.names().includes(`f:from(${TOP})`), m.names().join(" "));
  assert.ok(!m.names().includes(TOP), "the centre face is gone");
  assert.ok(m.k.sound(m.last().shape));
  // the rounding is a cylinder of radius 5
  const c = await call(m.k, m.engine, "analysis-curvature", {});
  const round = c.bodies[0].faces.find((f) => f.name === `f:from(${TOP})`);
  assert.equal(round.type, "cylinder"); near(round.minRadius, 5, 1e-6);
  // what is wrong is said
  const bad = await build([...rib(), feature("f", "fillet", { type: "full", side1: [face("e", "e:side:r1")], centre: [face("e", TOP)], side2: [face("e", "e:start:r1")] })]);
  assert.match(bad.status[2], /^error: /);
});

test("a full round between sides that are not parallel touches all three faces", async () => {
  // a wedge-shaped rib: 10 wide at the bottom, sides leaning in 5°, drafted about the top plane
  const sides = [face("e", "e:side:r1"), face("e", "e:side:r3")];
  const base = [...rib(), feature("d", "draft", { faces: sides, neutral: { kind: "plane", plane: "top" }, angle: 5, flip: false })];
  const before = await build(base); ok(before);
  const m = await build([...base, feature("f", "fillet", { type: "full", side1: [sides[0]], centre: [face("e", TOP)], side2: [sides[1]] })]);
  ok(m);
  assert.ok(m.vol() < before.vol() - 1 && m.k.sound(m.last().shape));
  // smooth where it meets both sides: no sharp edge between the rounding and a side
  const d = await call(m.k, m.engine, "analysis-dihedral", {});
  const joins = d.bodies[0].edges.filter((e) => e.faces.includes(`f:from(${TOP})`) && (e.faces.includes("e:side:r1") || e.faces.includes("e:side:r3")));
  assert.equal(joins.length, 2);
  for (const j of joins) assert.notEqual(j.continuity, "sharp", JSON.stringify(j));
});

test("fillet sections: conic by rho, two radii, curvature-continuous; exact volumes on a straight edge", async () => {
  const one = async (o) => { const m = await build([...rib(), feature("f", "fillet", { edges: [edge("e", TOP, "e:side:r1")], radius: 3, ...o })]); ok(m); assert.ok(m.k.sound(m.last().shape)); assert.equal(m.names().length, 7); return m; };
  // rho 0.5 is a parabola: it leaves a third of the 3 × 3 corner triangle
  near((await one({ section: "conic", rho: 0.5 })).vol(), 8000 - (4.5 / 3) * 40, 1e-9);
  // a higher rho keeps more of the corner
  assert.ok((await one({ section: "conic", rho: 0.8 })).vol() > (await one({ section: "conic", rho: 0.3 })).vol());
  // 3 on one face and 6 on the other: a quarter ellipse
  near((await one({ asymmetric: true, radius2: 6 })).vol(), 8000 - 18 * (1 - Math.PI / 4) * 40, 1e-7);
  // the same circular rounding as the kernel's own when only propagation is switched off
  const own = await build([...rib(), feature("f", "fillet", { edges: [edge("e", TOP, "e:side:r1")], radius: 3 })]);
  near((await one({ propagate: false })).vol(), own.vol(), 1e-7);
  // curvature-continuous: flat where it leaves the faces
  const m = await one({ section: "curvature" });
  assert.ok(m.names().includes(`f:from(${edge("e", TOP, "e:side:r1").name})`));
  const name = m.last().topo.edges.find((e) => e.name.includes("f:from") && e.name.includes("e:side:r1|")) || m.last().topo.edges.find((e) => e.name.includes("f:from") && e.name.includes("e:side:r1"));
  const d = await call(m.k, m.engine, "analysis-dihedral", { edge: { body: "e", name: name.name } });
  assert.equal(d.continuity, "curvature", JSON.stringify({ min: d.min, max: d.max, gap: d.maxCurvatureGap }));
  // the circular one is tangent only
  const c = await one({ propagate: false });
  const cn = c.last().topo.edges.find((e) => e.name === name.name);
  assert.equal((await call(c.k, c.engine, "analysis-dihedral", { edge: { body: "e", name: cn.name } })).continuity, "tangent");
});

test("a partial fillet rounds a stretch of the edge; an inside corner is filled", async () => {
  let m = await build([...rib(), feature("f", "fillet", { edges: [edge("e", TOP, "e:side:r1")], radius: 3, partial: true, partialStart: 25, partialEnd: 75 })]);
  ok(m);
  near(m.vol(), 8000 - 9 * (1 - Math.PI / 4) * 20, 1e-7);
  m = await build([...rib(), feature("f", "fillet", { edges: [edge("e", TOP, "e:side:r1")], radius: 3, partial: true, partialStart: 60, partialEnd: 40 })]);
  assert.match(m.status[2], /^error: .*end must come after/);
  // an L: the inside corner gains material
  const L = [sketch("s", polyline([[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]], "l", true)), extrude("e", "s", { depth: 10 })];
  m = await build([...L, feature("f", "fillet", { edges: [edge("e", "e:side:l3", "e:side:l4")], radius: 3, section: "conic", rho: 0.5 })]);
  ok(m);
  near(m.vol(), 5000 + 15, 1e-9);
});

test("section fillets on curved edges and along tangent chains", async () => {
  // the rim of a cylinder: the circular section built from sections agrees with the kernel's own fillet
  const cyl = [sketch("s", circle(0, 0, 10, "c")), extrude("e", "s", { depth: 10 })];
  const rim = [edge("e", "e:end:c1", "e:side:c1")];
  const own = await build([...cyl, feature("f", "fillet", { edges: rim, radius: 2 })]);
  let m = await build([...cyl, feature("f", "fillet", { edges: rim, radius: 2, propagate: false })]);
  ok(m); near(m.vol(), own.vol(), 1e-5); assert.ok(m.k.sound(m.last().shape));
  m = await build([...cyl, feature("f", "fillet", { edges: rim, radius: 2, section: "conic", rho: 0.6 })]);
  ok(m); assert.ok(m.vol() > own.vol() && m.vol() < Math.PI * 1000 && m.k.sound(m.last().shape));
  // a slab with rounded corners: one picked edge of the top takes the whole outline with it, or only itself
  const slab = [sketch("s", rect(0, 0, 40, 30, "r")), extrude("e", "s", { depth: 10 }),
    feature("v", "fillet", { edges: [["r1", "r2"], ["r2", "r3"], ["r3", "r4"], ["r1", "r4"]].map(([a, b]) => edge("e", `e:side:${a}`, `e:side:${b}`)), radius: 5 })];
  const start = await build(slab); ok(start);
  const pick = [edge("e", TOP, "e:side:r1")];
  const chain = await build([...slab, feature("f", "fillet", { edges: pick, radius: 2, section: "conic", rho: 0.5 })]);
  ok(chain); assert.ok(chain.k.sound(chain.last().shape));
  const alone = await build([...slab, feature("f", "fillet", { edges: pick, radius: 2, section: "conic", rho: 0.5, propagate: false })]);
  ok(alone);
  // the straight edge is 30 long, the outline 100 + 10π: the parabola takes a third of a 2 × 2 half square per mm
  near(start.vol() - alone.vol(), ((2 * 2) / 2 / 3) * 30, 1e-6);
  assert.ok(start.vol() - chain.vol() > 3 * (start.vol() - alone.vol()));
});

test("variable fillet: radii at picked vertices of the chain", async () => {
  const base = [sketch("s", rect(0, 0, 40, 30, "r")), extrude("e", "s", { depth: 10 }), feature("v", "fillet", { edges: [edge("e", "e:side:r1", "e:side:r2")], radius: 8 })];
  const b = (await build(base)).last();
  const e1 = b.topo.edges.find((e) => e.name.includes(TOP) && e.name.endsWith("e:side:r1)")).name;
  const vs = b.topo.vertices.filter((v) => v.name.includes(TOP) && v.name.includes("v:from")).map((v) => ({ kind: "vertex", body: "e", name: v.name }));
  assert.equal(vs.length, 2);
  const run = (o) => build([...base, feature("f", "variable-fillet", { edges: [{ kind: "edge", body: "e", name: e1 }], radius: 1, radius2: 1, between: "", swap: false, ...o })]);
  const flat = await run({}), big = await run({ vertices: vs, vertexRadii: "4, 4" }), small = await run({ vertices: vs, vertexRadii: "0.5 0.5" });
  ok(flat); ok(big); ok(small);
  assert.ok(big.vol() < flat.vol() - 5 && small.vol() > flat.vol() + 1, `${big.vol()} ${flat.vol()} ${small.vol()}`);
  assert.match((await run({ vertices: vs, vertexRadii: "4" })).status[3], /one radius for each point/);
});

// ----------------------------------------------------------------------------------------------------- sweep

const prof = () => sketch("prof", rect(-2, -1, 2, 1, "r"));
const up = () => sketch("path", polyline([[0, 0], [0, 20]], "l"), "front");
const arcPath = () => sketch("path", { c: pt(10, 0), a: pt(10, 10), b: pt(0, 0), l1: { type: "arc", center: "c", start: "a", end: "b" } }, "front");
const sweep = (o = {}) => feature("sw", "sweep", { profile: { sketch: "prof", regions: null }, path: [curve("path", "l1")], operation: "new", targets: [], ...o });

test("sweep: twist and scale along the path", async () => {
  let m = await build([prof(), up(), sweep({ twist: 90 })]);
  ok(m); near(m.vol(), 160, 1e-6);
  assert.deepEqual(m.names().sort(), ["sw:end:r1", "sw:side:r1", "sw:side:r2", "sw:side:r3", "sw:side:r4", "sw:start:r1"]);
  // the end face has turned a quarter: 4 wide along y now
  const bb = m.r.bodies[0].mesh.bbox;
  assert.ok(bb[4] - bb[1] > 4.2 && bb[3] - bb[0] > 4.2, "the corners sweep a circle wider than the profile");
  // twice the size at the end of a straight path: a frustum, exact
  m = await build([prof(), up(), sweep({ endScale: 2 })]);
  ok(m); near(m.vol(), (8 * 20 * (1 + 2 + 4)) / 3, 1e-9);
  m = await build([prof(), up(), sweep({ twist: 180, endScale: 0.5 })]);
  ok(m); near(m.vol(), (8 * 20 * (1 + 0.5 + 0.25)) / 3, 1e-6);
  // along an arc: a twist keeps the volume (Pappus), the profile starting at the path's far end or not
  m = await build([prof(), arcPath(), sweep({ twist: 90 })]);
  ok(m); near(m.vol(), 8 * (Math.PI / 2) * 10, 1e-6);
  assert.match((await build([prof(), up(), sweep({ endScale: 0 })])).status[2], /^error: .*scale/);
});

test("sweep: keep orientation, lock direction, follow a guide; thin", async () => {
  const plain = await build([prof(), arcPath(), sweep()]);
  ok(plain); near(plain.vol(), 8 * (Math.PI / 2) * 10, 1e-9);
  // kept parallel to where it started, the profile only rises 10: a sheared prism
  let m = await build([prof(), arcPath(), sweep({ orientation: "keep" })]);
  ok(m); near(m.vol(), 8 * 10, 1e-6);
  // turning only about the front plane's normal is what following this path does anyway
  m = await build([prof(), arcPath(), sweep({ orientation: "lock", lockDirection: [{ kind: "plane", plane: "front" }] })]);
  ok(m); near(m.vol(), plain.vol(), 1e-6);
  assert.match((await build([prof(), arcPath(), sweep({ orientation: "lock", lockDirection: [] })])).status[2], /^error: .*direction/);
  // a guide beside a straight path
  m = await build([prof(), up(), sketch("g", polyline([[5, 0], [5, 20]], "g"), "front"), sweep({ orientation: "guide", guide: [curve("g", "g1")] })]);
  ok(m); near(m.vol(), 160, 1e-9);
  // thin: a 0.5 wall round a 4 × 2 profile; the inside faces are named after the curves they are offset from
  m = await build([prof(), up(), sweep({ thin: true, thickness: 0.5 })]);
  ok(m); near(m.vol(), (8 - 3 * 1) * 20, 1e-9);
  for (const n of ["sw:side:r1", "sw:side:r1:inner", "sw:side:r3:inner", "sw:start:r1", "sw:end:r1"]) assert.ok(m.names().includes(n), n);
  m = await build([prof(), up(), sweep({ thin: true, thickness: 0.5, twist: 45 })]);
  ok(m); near(m.vol(), 100, 1e-6);
  assert.match((await build([prof(), up(), sweep({ thin: true, thickness: 3 })])).status[2], /^error: .*too thick/);
});

test("a surface swept along a path with a corner, rounded or sharp, and held in its orientation", async () => {
  const L = sketch("path", polyline([[0, 0], [0, 20], [15, 20]], "l"), "front");
  const open = sketch("prof", polyline([[0, -2], [0.5, 0], [0, 2]], "o"));
  for (const corners of ["round", "sharp"]) {
    const m = await build([open, L, sweep({ bodyType: "surface", corners })]);
    ok(m);
    assert.ok(m.last().sheet && m.k.sound(m.last().shape));
    assert.ok(m.names().every((n) => /^sw:side:o[12](~\d)?$/.test(n)), m.names().join(" "));
    assert.ok(m.names().length >= 4);
  }
  const m = await build([sketch("prof", polyline([[0, -2], [0, 2]], "o")), arcPath(), sweep({ bodyType: "surface", orientation: "keep" })]);
  ok(m); assert.ok(m.last().sheet);
});

// ------------------------------------------------------------------------------------------------------ loft

const loft = (o = {}) => feature("lo", "loft", { profiles: ["a", "b"], ruled: false, operation: "new", targets: [], ...o });
const A = () => sketch("a", circle(0, 0, 5, "c"));
const B = (r = 5, z = "p") => sketch("b", circle(0, 0, r, "c"), datum(z));
// an arc from (5, 0) through (8, 10) to (5, 20) in a vertical plane, on either side of the axis
const GCX = -61 / 6, GR = 8 - GCX;
const guide = (id, plane, sign) => sketch(id, { c: pt(sign * GCX, 10), s: pt(sign * 5, sign > 0 ? 0 : 20), e: pt(sign * 5, sign > 0 ? 20 : 0), g: { type: "arc", center: "c", start: "s", end: "e" } }, plane);

test("loft with guides: four arcs bulge a cylinder into a barrel of the guides' own shape", async () => {
  const plain = await build([offsetPlane("p", 20), A(), B(), loft()]);
  ok(plain); near(plain.vol(), Math.PI * 25 * 20, 1e-9);
  const gs = [guide("g1", "front", 1), guide("g2", "front", -1), guide("g3", "right", 1), guide("g4", "right", -1)];
  const m = await build([offsetPlane("p", 20), A(), B(), ...gs, loft({ guides: ["g1", "g2", "g3", "g4"].map((g) => curve(g, "g")) })]);
  ok(m);
  // every section is a circle of the guide's radius at that height
  let expect = 0;
  for (let i = 0; i < 20000; i++) { const z = (i + 0.5) / 1000, r = GCX + Math.sqrt(GR * GR - (z - 10) ** 2); expect += (Math.PI * r * r) / 1000; }
  near(m.vol(), expect, 1e-3);
  assert.ok(m.vol() > 2 * plain.vol());
  assert.deepEqual(m.names().sort(), ["lo:end", "lo:side:c1", "lo:start"]);
  assert.ok(m.k.sound(m.last().shape));
  // the widest section is 16 across
  const bb = m.r.bodies[0].mesh.bbox;
  near(bb[3] - bb[0], 16, 2e-3); near(bb[4] - bb[1], 16, 2e-3);
  // one guide swells every section alike; two swell it along their own plane more than across
  const one = await build([offsetPlane("p", 20), A(), B(), gs[0], loft({ guides: [curve("g1", "g")] })]);
  ok(one); assert.ok(one.vol() > plain.vol() * 1.5);
  // a guide that misses a profile says so
  const off = sketch("g1", polyline([[9, 0], [9, 20]], "g"), "front");
  assert.match((await build([offsetPlane("p", 20), A(), B(), off, loft({ guides: [curve("g1", "g1")] })])).status[4], /^error: A guide does not touch profile 1/);
});

test("loft start and end conditions: normal to the profile, with a magnitude; tangent to a face's neighbours", async () => {
  const cone = await build([offsetPlane("p", 20), A(), B(10), loft()]);
  ok(cone); near(cone.vol(), ((Math.PI * 20) / 3) * (25 + 50 + 100), 1e-9);
  // leaving the small circle square to it keeps the loft narrow for longer: less volume, more with more magnitude
  const n1 = await build([offsetPlane("p", 20), A(), B(10), loft({ startCondition: "normal" })]);
  const n3 = await build([offsetPlane("p", 20), A(), B(10), loft({ startCondition: "normal", startMagnitude: 3 })]);
  ok(n1); ok(n3);
  assert.ok(n1.vol() < cone.vol() - 50 && n3.vol() < n1.vol() - 50, `${cone.vol()} ${n1.vol()} ${n3.vol()}`);
  // the side leaves the start face at a right angle
  const d = await call(n1.k, n1.engine, "analysis-dihedral", { edge: { body: "lo", name: "edge(lo:side:c1|lo:start)" } });
  near(d.min, 90, 2e-3); near(d.max, 90, 2e-3);
  const d0 = await call(cone.k, cone.engine, "analysis-dihedral", { edge: { body: "lo", name: "edge(lo:side:c1|lo:start)" } });
  assert.ok(Math.abs(d0.min - 90) > 5);
  // a square to a circle keeps its corners, and the sides keep the square's curve names
  const sq = await build([offsetPlane("p", 20), sketch("a", rect(-5, -5, 5, 5, "r")), B(10), loft({ startCondition: "normal", endCondition: "normal" })]);
  ok(sq); assert.deepEqual(sq.names().sort(), ["lo:end", "lo:side:r1", "lo:side:r2", "lo:side:r3", "lo:side:r4", "lo:start"]);
  // from the top face of a block to a circle above it, joined: tangent carries the block's sides on
  const box = [sketch("s", rect(-5, -5, 5, 5, "r")), extrude("e", "s", { depth: 10 })];
  const top = face("e", "e:end:r1");
  const straight = await build([...box, offsetPlane("p", 30), B(3), loft({ profiles: ["b"], startFace: [top], operation: "add" })]);
  const tangent = await build([...box, offsetPlane("p", 30), B(3), loft({ profiles: ["b"], startFace: [top], startCondition: "tangent", operation: "add" })]);
  ok(straight); ok(tangent);
  assert.equal(straight.engine.state.bodies.length, 1);
  assert.ok(tangent.vol() > straight.vol() + 50 && straight.vol() > 1000 + 500);
  const side = tangent.last().topo.edges.filter((e) => e.name.includes("e:side:r1") && e.name.includes("lo:side"));
  assert.equal(side.length, 1);
  const t = await call(tangent.k, tangent.engine, "analysis-dihedral", { edge: { body: "e", name: side[0].name } });
  assert.ok(t.max < 0.5, `the loft leaves the block's side at ${t.max}°`);
  // tangent needs a face
  assert.match((await build([offsetPlane("p", 20), A(), B(10), loft({ startCondition: "tangent" })])).status[3], /needs a face/);
});

test("loft profiles: a point, a picked region, a path, closed, thin, corner to corner", async () => {
  // to a point: a cone
  let m = await build([A(), feature("pt", "point", { method: "coordinates", ref: null, x: 0, y: 0, z: 15 }), loft({ profiles: ["a", "pt"], ruled: true })]);
  ok(m); near(m.vol(), (Math.PI * 25 * 15) / 3, 1e-9);
  assert.match((await build([A(), feature("pt", "point", { method: "coordinates", ref: null, x: 0, y: 0, z: 15 }), offsetPlane("p", 20), B(), loft({ profiles: ["a", "pt", "b"] })])).status[4], /first or the last/);
  // a sketch with two regions: the one the picked curve is on
  m = await build([offsetPlane("p", 20), sketch("a", { ...circle(0, 0, 5, "c"), ...circle(30, 0, 2, "d") }), sketch("b", circle(30, 0, 2, "c"), datum("p")), loft({ pick: [curve("a", "d1")] })]);
  ok(m); near(m.vol(), Math.PI * 4 * 20, 1e-9);
  assert.ok(m.names().includes("lo:side:d1"));
  // along a quarter-circle path, from radius 3 to 1.5
  m = await build([sketch("a", circle(0, 0, 3, "c")), offsetPlane("p", 10, "right"), sketch("b", circle(0, 10, 1.5, "c"), datum("p")), arcPath(), loft({ path: [curve("path", "l1")] })]);
  ok(m); near(m.vol(), ((Math.PI * 5 * Math.PI) * (9 + 4.5 + 2.25)) / 3, 1e-3);
  // thin: a 1 mm wall
  m = await build([offsetPlane("p", 20), sketch("a", rect(-5, -5, 5, 5, "r")), sketch("b", rect(-5, -5, 5, 5, "r"), datum("p")), loft({ thin: true, thickness: 1, ruled: true })]);
  ok(m); near(m.vol(), (100 - 64) * 20, 1e-9);
  assert.ok(m.names().includes("lo:side:r1:inner"));
  // corner to corner refuses profiles that do not pair up, and lofts those that do as drawn
  assert.match((await build([offsetPlane("p", 20), sketch("a", rect(-5, -5, 5, 5, "r")), B(), loft({ match: "corners" })])).status[3], /as many curves/);
  m = await build([offsetPlane("p", 20), sketch("a", rect(-5, -5, 5, 5, "r")), sketch("b", rect(-3, -3, 3, 3, "r"), datum("p")), loft({ match: "corners", ruled: true })]);
  ok(m); near(m.vol(), (20 / 3) * (100 + 36 + 60), 1e-9);
  // closed: three squares about the Z axis, 120° apart, joined into a ring
  const ring = [0, 1, 2].flatMap((i) => [feature(`pl${i}`, "plane", { method: "angle", ref: { kind: "plane", plane: "front" }, axis: { kind: "plane", plane: "top" }, angle: 120 * i, distance: 0 }), sketch(`s${i}`, rect(-2, 18, 2, 22, "r"), datum(`pl${i}`))]);
  const open = await build([...ring, loft({ profiles: ["s0", "s1", "s2"], ruled: true })]);
  ok(open); assert.ok(open.names().includes("lo:start"));
  m = await build([...ring, loft({ profiles: ["s0", "s1", "s2"], ruled: true, closed: true })]);
  ok(m);
  assert.ok(!m.names().includes("lo:start") && !m.names().includes("lo:end"), "a closed loft has no ends");
  near(m.vol(), 1.5 * open.vol(), 1e-9);   // three equal stretches instead of two
  assert.ok(m.k.sound(m.last().shape));
  m = await build([...ring, loft({ profiles: ["s0", "s1", "s2"], closed: true })]);
  ok(m); assert.ok(m.vol() > 1600 && m.vol() < 16 * 2 * Math.PI * 20, `a smooth ring of ${m.vol()} mm³`);
  assert.match((await build([offsetPlane("p", 20), A(), B(), loft({ closed: true })])).status[3], /three or more/);
});

test("a surface lofted between two open curves follows a guide", async () => {
  const flat = await build([offsetPlane("p", 20), sketch("a", polyline([[-5, 0], [5, 0]], "l")), sketch("b", polyline([[-5, 0], [5, 0]], "l"), datum("p")), loft({ bodyType: "surface" })]);
  ok(flat);
  const m = await build([offsetPlane("p", 20), sketch("a", polyline([[-5, 0], [5, 0]], "l")), sketch("b", polyline([[-5, 0], [5, 0]], "l"), datum("p")), guide("g1", "front", 1), loft({ bodyType: "surface", guides: [curve("g1", "g")] })]);
  ok(m);
  assert.ok(m.last().sheet);
  const area = (x) => { const g = new x.k.oc.GProp_GProps(); x.k.oc.BRepGProp.SurfaceProperties(x.last().shape, g, false, false); const a = g.Mass(); g.delete(); return a; };
  near(area(flat), 200, 1e-9);
  assert.ok(area(m) > 230, `the guided sheet is ${area(m)} mm²`);
  near(m.r.bodies[0].mesh.bbox[3], 8, 2e-3);
});

test("fill follows a guide curve inside the loop", async () => {
  const sq = sketch("s", rect(-10, -10, 10, 10, "r"));
  // an arc over the square, from one side's middle to the other's, 3.03 high in the middle
  const arc = sketch("g", { c: pt(0, -15), a: pt(10, 0), b: pt(-10, 0), g: { type: "arc", center: "c", start: "a", end: "b" } }, "front");
  const fill = (guides) => feature("f", "fill", { edges: [curve("s", "r1")], continuity: "position", guides, merge: false });
  const flat = await build([sq, arc, fill([])]);
  ok(flat); near(flat.r.bodies[0].mesh.bbox[5], 0, 1e-9);
  const m = await build([sq, arc, fill([curve("g", "g")])]);
  ok(m); assert.ok(m.last().sheet);
  near(m.r.bodies[0].mesh.bbox[5], Math.hypot(10, 15) - 15, 5e-3);
  assert.deepEqual(m.names(), ["f:fill"]);
});

// ---------------------------------------------------------------------------------------------------- curves

test("offset curve on a face, isoparametric curves, edit curve", async () => {
  const cyl = [sketch("s", circle(0, 0, 10, "c")), extrude("e", "s", { depth: 20 })];
  const rim = edge("e", "e:end:c1", "e:side:c1"), side = face("e", "e:side:c1"), top = face("e", "e:end:c1");
  // the rim moved 5 down the side: a circle of the same radius at z = 15
  let m = await build([...cyl, feature("oc", "offset-curve", { curves: [rim], face: [side], distance: 5, flip: false })]);
  ok(m); near(drawn(m, "oc"), 2 * Math.PI * 10, 3e-3);
  const p = m.engine.state.datums.oc.points;
  for (let i = 0; i < p.length; i += 3) { near(p[i + 2], 15, 1e-6); near(Math.hypot(p[i], p[i + 1]), 10, 1e-5); }
  // and 4 into the top: a circle of radius 6
  m = await build([...cyl, feature("oc", "offset-curve", { curves: [rim], face: [top], distance: 4, flip: false })]);
  ok(m); near(drawn(m, "oc"), 2 * Math.PI * 6, 3e-3);
  // a curve that is not on the face is refused
  assert.match((await build([...cyl, sketch("l", polyline([[30, 0], [40, 0]], "l")), feature("oc", "offset-curve", { curves: [curve("l", "l1")], face: [side], distance: 1, flip: false })])).status[3], /does not lie on the face/);
  // the cylinder's two directions: along it (20 long) and round it
  m = await build([...cyl, feature("ic", "iso-curve", { face: [side], direction: "u", position: 25, count: 1 })]);
  ok(m); near(drawn(m, "ic"), 20, 1e-6);
  m = await build([...cyl, feature("ic", "iso-curve", { face: [side], direction: "v", position: 25, count: 3 })]);
  ok(m); near(drawn(m, "ic"), 3 * 2 * Math.PI * 10, 3e-3);
  // on the round top the curve is cut to the face: a diameter
  m = await build([...cyl, feature("ic", "iso-curve", { face: [top], direction: "u", position: 50, count: 1 })]);
  ok(m); near(drawn(m, "ic"), 20, 1e-4);
  // a line rebuilt through three points, the middle one lifted 5
  const line = sketch("l", polyline([[0, 0], [30, 0]], "l"));
  m = await build([line, feature("ec", "edit-curve", { curve: [curve("l", "l1")], points: 3, moves: "2: 0 0 5", planar: false, freeEnds: true })]);
  ok(m); assert.ok(drawn(m, "ec") > 31.5 && drawn(m, "ec") < 33);
  const q = m.engine.state.datums.ec.points; let high = 0; for (let i = 2; i < q.length; i += 3) high = Math.max(high, q[i]);
  near(high, 5, 1e-3);
  assert.match((await build([line, feature("ec", "edit-curve", { curve: [curve("l", "l1")], points: 3, moves: "9: 0 0 5", planar: false, freeEnds: true })])).status[1], /no point 9/);
  // a circle rebuilt through 12 points stays (nearly) the circle
  m = await build([...cyl, feature("ec", "edit-curve", { curve: [rim], points: 12, moves: "", planar: false, freeEnds: false })]);
  ok(m); near(drawn(m, "ec"), 2 * Math.PI * 10, 3e-3);
});

// -------------------------------------------------------------------------------------------------- analysis

test("draft analysis: a box drafted 5° reads 5° on its sides, per face and per vertex", async () => {
  const sides = ["r1", "r2", "r3", "r4"].map((n) => face("e", `e:side:${n}`));
  const m = await build([sketch("s", rect(0, 0, 20, 20, "r")), extrude("e", "s"), feature("d", "draft", { faces: sides, neutral: { kind: "plane", plane: "top" }, angle: 5, flip: false })]);
  ok(m);
  let r = await call(m.k, m.engine, "analysis-draft", { direction: "z", angle: 3, values: true });
  const b = r.bodies[0];
  assert.equal(b.body, "e"); assert.equal(b.rev, m.last().rev);
  for (const f of b.faces.filter((x) => x.name.includes(":side:"))) { near(Math.abs(f.min), 5, 1e-4); near(Math.abs(f.max), 5, 1e-4); assert.equal(f.min, f.max); }
  assert.equal(b.faces.find((f) => f.name === "e:end:r1").min, 90);
  assert.equal(b.faces.find((f) => f.name === "e:start:r1").max, -90);
  assert.equal(b.counts.low, 0); assert.equal(b.counts.split, 0);
  // one value per vertex of the body's own mesh
  assert.ok(b.values instanceof Float32Array);
  assert.equal(b.values.length, m.r.bodies[0].mesh.positions.length / 3);
  // asked for 6°, the sides fall short
  r = await call(m.k, m.engine, "analysis-draft", { direction: [0, 0, 2], angle: 6 });
  assert.equal(r.bodies[0].counts.low, 4);
  assert.deepEqual(r.direction, [0, 0, 1]);
  assert.equal(r.bodies[0].values, undefined);
  // pulled sideways the sides are split between the two halves, the top and bottom are walls
  r = await call(m.k, m.engine, "analysis-draft", { direction: "x", angle: 1 });
  assert.ok(r.bodies[0].faces.filter((f) => f.class === "low").length >= 2);
  // a round part: the wall of a cylinder pulled across its axis leans both ways
  const c = await build([sketch("s", circle(0, 0, 10, "c")), extrude("e", "s")]);
  r = await call(c.k, c.engine, "analysis-draft", { direction: "x" });
  assert.equal(r.bodies[0].faces.find((f) => f.name === "e:side:c1").class, "split");
  await assert.rejects(() => call(m.k, m.engine, "analysis-draft", { direction: "up" }), /direction/);
});

test("curvature, comb, dihedral and thickness as data", async () => {
  const m = await build([sketch("s", rect(0, 0, 20, 20, "r")), extrude("e", "s"), feature("f", "fillet", { edges: [edge("e", "e:side:r1", "e:side:r2")], radius: 3 })]);
  ok(m);
  const blend = "f:from(edge(e:side:r1|e:side:r2))";
  let r = await call(m.k, m.engine, "analysis-curvature", { kind: "radius", values: true });
  let b = r.bodies[0];
  near(b.minRadius, 3, 1e-6); assert.equal(b.face, blend);
  const f = b.faces.find((x) => x.name === blend);
  assert.equal(f.type, "cylinder"); near(f.mean[0], 1 / 6, 1e-6); near(f.gaussian[0], 0, 1e-9);   // convex: positive
  assert.equal(b.faces.find((x) => x.name === "e:end:r1").minRadius, null);
  assert.equal(b.values.length, m.r.bodies[0].mesh.positions.length / 3);
  assert.ok(Array.from(b.values).some((v) => Math.abs(v - 3) < 1e-4) && Array.from(b.values).some((v) => v === Infinity));
  // a hole is hollow: negative mean curvature
  const h = await build([sketch("s", rect(0, 0, 20, 20, "r")), extrude("e", "s"), sketch("c", circle(10, 10, 4, "c")), extrude("h", "c", { operation: "remove", depth: 30, endType: "symmetric" })]);
  ok(h);
  r = await call(h.k, h.engine, "analysis-curvature", { kind: "mean" });
  const wall = r.bodies[0].faces.find((x) => x.type === "cylinder");
  near(wall.mean[0], -1 / 8, 1e-6); near(wall.minRadius, 4, 1e-6);
  // a doubly curved face: Gaussian curvature of both signs on a loft that swells then necks
  const l = await build([offsetPlane("p", 20), A(), B(10), loft({ startCondition: "normal", endCondition: "normal" })]);
  r = await call(l.k, l.engine, "analysis-curvature", { kind: "gaussian", values: true });
  const s = r.bodies[0].faces.find((x) => x.name === "lo:side:c1");
  assert.equal(s.type, "bspline"); assert.ok(s.gaussian[0] < -1e-4 && s.gaussian[1] > 1e-4, JSON.stringify(s.gaussian));
  // the comb of the fillet's arc on the top face: curvature 1/3 all along, a quarter turn long
  const arc = m.last().topo.edges.find((e) => e.name === `edge(${[blend, "e:end:r1"].sort().join("|")})`);
  const comb = await call(m.k, m.engine, "analysis-comb", { edge: { body: "e", name: arc.name }, samples: 8 });
  assert.equal(comb.curvature.length, 9); assert.equal(comb.points.length, 27);
  for (const c of comb.curvature) near(c, 1 / 3, 1e-9);
  near(comb.minRadius, 3, 1e-9); near(comb.length, (Math.PI / 2) * 3, 1e-2);
  // the normals point at the arc's centre (17, 3)
  for (let i = 0; i < 9; i++) { near(comb.points[i * 3] + 3 * comb.normals[i * 3], 17, 1e-6); near(comb.points[i * 3 + 1] + 3 * comb.normals[i * 3 + 1], 3, 1e-6); }
  // a straight edge has no curvature
  const st = await call(m.k, m.engine, "analysis-comb", { edge: { body: "e", name: edge("e", "e:end:r1", "e:side:r3").name } });
  assert.equal(st.maxCurvature, 0); assert.equal(st.minRadius, null);
  // every edge: 13 sharp, 2 tangent (where the fillet meets its sides); inside and outside corners told apart
  let d = await call(m.k, m.engine, "analysis-dihedral", {});
  assert.deepEqual(d.bodies[0].counts, { sharp: 13, tangent: 2, curvature: 0 });
  assert.ok(d.bodies[0].edges.filter((e) => e.continuity === "sharp").every((e) => e.convex && Math.abs(e.max - 90) < 1e-3));
  const L = await build([sketch("s", polyline([[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]], "l", true)), extrude("e", "s", { depth: 10 })]);
  d = await call(L.k, L.engine, "analysis-dihedral", {});
  assert.deepEqual(d.bodies[0].edges.filter((e) => !e.convex).map((e) => e.name), ["edge(e:side:l3|e:side:l4)"]);
  // thickness: a 20 × 20 × 10 block is 10 at its thinnest; a 2 mm plate 2
  let t = await call(m.k, m.engine, "analysis-thickness", { values: true });
  near(t.bodies[0].min, 10, 1e-6);
  assert.equal(t.bodies[0].values.length, m.r.bodies[0].mesh.positions.length / 3);
  assert.equal(t.bodies[0].sampled, t.bodies[0].of);
  const plate = await build([sketch("s", rect(0, 0, 40, 30, "r")), extrude("e", "s", { depth: 2 })]);
  t = await call(plate.k, plate.engine, "analysis-thickness", {});
  near(t.bodies[0].min, 2, 1e-6);
});

test("the assistant's checks: draft, curvature and continuity as findings", async () => {
  const sides = ["r1", "r2", "r3", "r4"].map((n) => face("e", `e:side:${n}`));
  const m = await build([sketch("s", rect(0, 0, 20, 20, "r")), extrude("e", "s"), feature("d", "draft", { faces: sides, neutral: { kind: "plane", plane: "top" }, angle: 2, flip: false }),
    feature("f", "fillet", { edges: [edge("e", "e:side:r1", "e:side:r2")], radius: 1.5 })]);
  ok(m);
  assert.deepEqual(CHECKS.ANALYSIS_CHECKS, ["draft", "curvature", "continuity", "print", "cnc", "sheet"]);
  const parts = m.engine.state.bodies.map((b, i) => ({ name: "Part 1", body: b.id, mesh: m.r.bodies[i].mesh, shape: b.shape }));
  const run = (a, want) => {
    const out = {}, findings = [], mine = []; m.k.scope = mine;
    try { CHECKS.analysisChecks(m.k, parts, "body", a, want, out, findings, (t) => new Error(t)); } finally { m.k.scope = null; for (const o of mine.reverse()) { try { o.delete(); } catch (e) { /* gone */ } } }
    return { out, findings };
  };
  // without limits: numbers, no findings
  let r = run({}, ["draft", "curvature", "continuity"]);
  assert.deepEqual(r.findings, []);
  assert.equal(r.out.curvature[0].min_radius_mm, 1.5);
  assert.equal(r.out.curvature[0].tightest[0].surface, "cylinder");
  assert.equal(r.out.continuity[0].edges.tangent, 2);
  assert.ok(JSON.stringify(r.out).length < 2500, `the answer is ${JSON.stringify(r.out).length} characters`);
  // with limits: the sides lack draft, the fillet is too tight
  r = run({ min_draft: 3, min_radius: 2, pull_direction: "0,0,1" }, ["draft", "curvature"]);
  assert.equal(r.findings.filter((f) => /of draft, under the 3° asked for/.test(f)).length, 5);
  assert.equal(r.findings.filter((f) => /bends to a 1.5 mm radius/.test(f)).length, 1);
  r = run({ min_draft: 1 }, ["draft"]);
  assert.deepEqual(r.findings, []);
  // one edge in detail
  const arc = m.last().topo.edges.find((e) => e.name.includes("f:from") && e.name.includes("e:end:r1")).name;
  r = run({ edge: arc }, ["continuity"]);
  assert.equal(r.out.edge.edge, arc); assert.equal(r.out.edge.comb.length, 9); assert.equal(r.out.edge.continuity, "sharp"); assert.equal(r.out.edge.corner, "outside");
  near(r.out.edge.min_radius_mm, 1.5, 0.15);
  assert.throws(() => run({ edge: "nothing" }, ["draft"]), /exact name/);
  assert.throws(() => run({ pull_direction: "up" }, ["draft"]), /pull_direction/);
  // a crease: two faces 2° apart
  const crease = await build([sketch("s", polyline([[0, 0], [20, 0], [40, 0.7], [40, 10], [0, 10]], "c", true)), extrude("e", "s")]);
  ok(crease);
  const cp = crease.engine.state.bodies.map((b, i) => ({ name: "Part 1", body: b.id, mesh: crease.r.bodies[i].mesh, shape: b.shape }));
  const out = {}, findings = [], mine = []; crease.k.scope = mine;
  try { CHECKS.analysisChecks(crease.k, cp, "body", {}, ["continuity"], out, findings, (t) => new Error(t)); } finally { crease.k.scope = null; for (const o of mine.reverse()) { try { o.delete(); } catch (e) { /* gone */ } } }
  assert.equal(findings.length, 1); assert.match(findings[0], /nearly smooth, but a crease/);
  near(out.continuity[0].creases[0].angle_deg, 2.0045, 1e-3);
});
