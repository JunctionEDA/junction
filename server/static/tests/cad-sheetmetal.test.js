// Node test for sheet metal (web/domains/mechanical/features/sm-*.ts, kernel/ops/sheetmetal*.ts) and frames
// (features/frame*.ts, kernel/ops/frame*.ts) in the part studio.  The real OpenCascade build runs here.
// Run: node server/static/tests/cad-sheetmetal.test.js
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
const polyline = (pts, p) => {
  const e = {};
  pts.forEach((q, i) => { e[`${p}${i}`] = { type: "point", x: q[0], y: q[1] }; if (i) e[`${p}l${i}`] = { type: "line", a: `${p}${i - 1}`, b: `${p}${i}` }; });
  return e;
};
const top = { kind: "plane", plane: "top" }, front = { kind: "plane", plane: "front" };
const sketch = (id, entities, plane = top) => ({ id, type: "sketch", name: id, suppressed: false, params: { plane, sketch: { version: 1, entities, constraints: {} } } });
const extrude = (id, sk, o = {}) => ({ id, type: "extrude", name: id, suppressed: false, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth: 10, flip: false, targets: [], ...o } });
const feature = (id, type, params) => ({ id, type, name: id, suppressed: false, params });
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
const statuses = (r) => r.features.map((f) => `${f.id}:${f.status}${f.message ? " (" + f.message + ")" : ""}`);
const allOk = (r) => assert.ok(r.features.every((f) => f.status === "ok"), statuses(r).join("\n"));

async function run(features) {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const r = await engine.regenerate(features, features.length);
  return { k, engine, r };
}
const state = (engine) => engine.entries[engine.entries.length - 1].state;
const bodies = (engine) => state(engine).bodies;
async function service(k, engine, name, args) {
  const def = K.SERVICES.find((s) => s.name === name);
  return def.run({ oc: k.oc, k, state: state(engine), fail: (m) => new K.FeatureError(m) }, args);
}
const smDefaults = (o) => ({ ...K.FEATURES.find((f) => f.type === "sm-model").defaults(), ...o });
/** A 100 × 60 plate, 1 mm thick, bend radius 1. */
const plate = () => [sketch("s1", rect(0, 0, 100, 60, "p")), feature("sm", "sm-model", smDefaults({ profile: { sketch: "s1", regions: null } }))];

test("sheet metal model: thicken a sketch region", async () => {
  const { k, engine, r } = await run(plate());
  allOk(r);
  assert.equal(bodies(engine).length, 1);
  near(k.volume(bodies(engine)[0].shape), 6000);
  const flat = await service(k, engine, "sm-flat-pattern", {});
  assert.equal(flat.models.length, 1);
  near(flat.models[0].pieces[0].area, 6000);
});

test("sheet metal model: extrude sketch lines into walls joined by bends", async () => {
  const { k, engine, r } = await run([
    sketch("s1", polyline([[0, 0], [50, 0], [50, 30]], "u"), top),
    feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "ul1" }], depth: 20, thickness: 2, radius: 2 })),
  ]);
  allOk(r);
  assert.equal(bodies(engine).length, 1);
  assert.equal(k.solids(bodies(engine)[0].shape).length, 1);
  const flat = await service(k, engine, "sm-flat-pattern", {});
  const piece = flat.models[0].pieces[0];
  assert.equal(piece.bends.length, 1);
  near(piece.bends[0].angle, 90, 1e-6);
});

test("sheet metal model: convert a box with its top excluded into a tray", async () => {
  const { k, engine, r } = await run([
    sketch("s1", rect(0, 0, 60, 40, "b")), extrude("e1", "s1", { depth: 20 }),
    feature("sm", "sm-model", smDefaults({ method: "convert", parts: ["e1"], exclude: [{ kind: "face", body: "e1", name: "e1:end:ba" }], thickness: 1, radius: 1 })),
  ]);
  allOk(r);
  assert.equal(bodies(engine).length, 1);
  const flat = await service(k, engine, "sm-flat-pattern", {});
  assert.equal(flat.models[0].pieces.length, 1);
  assert.equal(flat.models[0].pieces[0].bends.length, 4);
});

/** The names of a body's faces that start with a prefix. */
const facesOf = (engine, prefix) => bodies(engine)[0].topo.faces.map((f) => f.name).filter((n) => n.startsWith(prefix));
/** An edge of the plate's top face along its side face at y = 0 (the 100 mm edge): picked as its side face. */
const sideFace = (engine, angle) => ({ kind: "face", body: bodies(engine)[0].id, name: facesOf(engine, "sm:").find((n) => n.includes(`:side@${angle}:`)) });

test("flange: a 90° wall on an edge, its bend in the flat pattern with the right allowance", async () => {
  let { engine } = await run(plate());
  const edge = sideFace(engine, -90);
  assert.ok(edge.name, facesOf(engine, "sm:").join(" "));
  const res = await run([...plate(), feature("fl", "sm-flange", { ...K.FEATURES.find((f) => f.type === "sm-flange").defaults(), edges: [edge], length: 20 })]);
  allOk(res.r);
  const k = res.k; engine = res.engine;
  assert.equal(k.solids(bodies(engine)[0].shape).length, 1);
  const bb = res.r.bodies[0].mesh.bbox;
  near(bb[5] - bb[2], 20, 1e-3);   // 20 to the outside corner
  const flat = await service(k, engine, "sm-flat-pattern", { dxf: true });
  const piece = flat.models[0].pieces[0];
  assert.equal(piece.bends.length, 1);
  const ba = (Math.PI / 2) * (1 + 0.45 * 1);
  near(piece.bends[0].allowance, ba, 1e-6);
  // outer setback 2 off the plate, flange flat 18: developed = 60 - 2 + ba + 18
  near(piece.bbox[3] - piece.bbox[1], 60 - 2 + ba + 18, 1e-3);
  assert.match(piece.dxf, /BEND_UP|BEND_DOWN/);
  assert.match(piece.dxf, /EOF\n$/);
});

test("flange on all four edges: the corners are relieved and nothing overlaps", async () => {
  let { engine } = await run(plate());
  const edges = [-90, 0, 90, 180].map((a) => sideFace(engine, a));
  const res = await run([...plate(), feature("fl", "sm-flange", { ...K.FEATURES.find((f) => f.type === "sm-flange").defaults(), edges, length: 15 })]);
  allOk(res.r);
  engine = res.engine;
  const k = res.k, body = bodies(engine)[0];
  assert.equal(k.solids(body.shape).length, 1);
  const flat = await service(k, engine, "sm-flat-pattern", {});
  assert.equal(flat.models[0].pieces[0].bends.length, 4);
  // the solid's volume equals the flat pattern's area times the thickness, less nothing (no overlap): within the bends' K-factor difference
  const v = k.volume(body.shape), a = flat.models[0].pieces[0].area;
  assert.ok(Math.abs(v - a) / a < 0.02, `${v} vs ${a}`);
});

test("hem, tab, bend, rip, form, corner break, finish", async () => {
  let { engine } = await run(plate());
  const e0 = sideFace(engine, -90), e1 = sideFace(engine, 90);
  const d = (t) => K.FEATURES.find((f) => f.type === t).defaults();
  const feats = [
    ...plate(),
    feature("hem", "sm-hem", { ...d("sm-hem"), edges: [e0] }),
    sketch("tabs", rect(30, 60, 50, 70, "t"), top),
    feature("tab", "sm-tab", { profile: { sketch: "tabs", regions: null } }),
    sketch("bl", polyline([[70, -5], [70, 80]], "b"), top),
    feature("bend", "sm-bend", { ...d("sm-bend"), line: [{ kind: "sketch", feature: "bl", entity: "bl1" }], angle: 45 }),
    sketch("fp", { q: { type: "point", x: 20, y: 30 } }, top),
    feature("form", "sm-form", { ...d("sm-form"), points: [{ kind: "sketch", feature: "fp", entity: "q" }] }),
    sketch("rl", polyline([[40, -5], [40, 80]], "r"), top),
    feature("rip", "sm-rip", { ...d("sm-rip"), lines: [{ kind: "sketch", feature: "rl", entity: "rl1" }] }),
    feature("fin", "sm-finish", { models: [] }),
  ];
  const res = await run(feats);
  allOk(res.r);
  engine = res.engine;
  const flat = await service(res.k, engine, "sm-flat-pattern", {});
  const m = flat.models[0];
  assert.equal(m.finished, true);
  assert.equal(m.pieces.length, 2);   // the rip cut the plate in two
  assert.equal(m.pieces.reduce((n, p) => n + p.bends.length, 0), 2);   // the hem and the bend
  assert.equal(m.pieces.reduce((n, p) => n + p.forms.length, 0), 1);
  assert.equal(bodies(engine).length, 2);
});

test("modify joint, make joint, corner, bend relief", async () => {
  let { engine } = await run(plate());
  const d = (t) => K.FEATURES.find((f) => f.type === t).defaults();
  const e0 = sideFace(engine, -90), e1 = sideFace(engine, 0);
  const base = [...plate(), feature("fl", "sm-flange", { ...d("sm-flange"), edges: [e0, e1], length: 15 })];
  let res = await run(base);
  allOk(res.r);
  const bendFace = (eng) => ({ kind: "face", body: bodies(eng)[0].id, name: facesOf(eng, "sm:fl.").find((n) => n.endsWith(":in")) });
  const flatOf = async (r) => (await service(r.k, r.engine, "sm-flat-pattern", {})).models[0].pieces;
  // a rip in place of one bend: two pieces in the flat pattern
  const bf = bendFace(res.engine);
  res = await run([...base, feature("mj", "sm-modify-joint", { ...d("sm-modify-joint"), bends: [bf], jointType: "rip" })]);
  allOk(res.r);
  assert.equal((await flatOf(res)).length, 2);
  // a larger radius instead
  res = await run([...base, feature("mj", "sm-modify-joint", { ...d("sm-modify-joint"), bends: [bf], jointType: "bend", useModelRadius: false, radius: 4 })]);
  allOk(res.r);
  assert.ok((await flatOf(res))[0].bends.some((b) => Math.abs(b.radius - 4) < 1e-9));
  // the corner where the two flanges meet, closed
  const v = bodies(res.engine)[0].topo.vertices;
  const corner = v.map((x) => ({ x, p: res.k.vertexPoint(x.shape) })).filter((o) => Math.abs(o.p[2]) < 1e-6).sort((a, b) => (a.p[0] - 100) ** 2 + a.p[1] ** 2 - ((b.p[0] - 100) ** 2 + b.p[1] ** 2))[0];
  res = await run([...base, feature("co", "sm-corner", { ...d("sm-corner"), corners: [{ kind: "vertex", body: "sm", name: corner.x.name }], cornerType: "round" })]);
  allOk(res.r);
  // make joint: two walls of an extruded L, ripped, then joined again
  res = await run([
    sketch("s1", polyline([[0, 0], [50, 0], [50, 30]], "u"), top),
    feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "ul1" }], depth: 20 })),
  ]);
  const rip = { kind: "face", body: bodies(res.engine)[0].id, name: facesOf(res.engine, "sm:").find((n) => n.endsWith(":in")) };
  assert.ok(rip.name);
  res = await run([
    sketch("s1", polyline([[0, 0], [50, 0], [50, 30]], "u"), top),
    feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "ul1" }], depth: 20 })),
    feature("mj", "sm-modify-joint", { ...d("sm-modify-joint"), bends: [rip], jointType: "rip", close: false }),
  ]);
  allOk(res.r);
  assert.equal((await flatOf(res)).length, 2);
});

test("make joint: two walls thickened apart, joined by a bend into one part", async () => {
    let res = await run([
    sketch("s1", polyline([[0, 0], [50, 0], [50, 30]], "u"), top),
    feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "ul1" }], depth: 20 })),
  ]);
  const d = (t) => K.FEATURES.find((f) => f.type === t).defaults();
  const bend = { kind: "face", body: bodies(res.engine)[0].id, name: facesOf(res.engine, "sm:").find((n) => n.endsWith(":in")) };
  const ripped = [
    sketch("s1", polyline([[0, 0], [50, 0], [50, 30]], "u"), top),
    feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "ul1" }], depth: 20, gap: 0 })),
    feature("mj", "sm-modify-joint", { ...d("sm-modify-joint"), bends: [bend], jointType: "rip", close: true }),
  ];
  res = await run(ripped);
  allOk(res.r);
  assert.equal(bodies(res.engine).length, 2);
  const all = bodies(res.engine).flatMap((b) => b.topo.faces.map((f) => ({ body: b.id, name: f.name })));
  const end = all.find((f) => /:sm\.w1:side@0:/.test(f.name));
  assert.ok(end, all.map((f) => f.name).join(" "));
  res = await run([...ripped, feature("jn", "sm-joint", { ...d("sm-joint"), edges: [{ kind: "face", ...end }] })]);
  allOk(res.r);
  assert.equal(bodies(res.engine).length, 1);
});

test("bend relief and corner break on a flange kept back from the edge's ends", async () => {
  let { engine } = await run(plate());
  const d = (t) => K.FEATURES.find((f) => f.type === t).defaults();
  const base = [...plate(), feature("fl", "sm-flange", { ...d("sm-flange"), edges: [sideFace(engine, -90)], offset: true, start: 10, end: 10 })];
  let res = await run(base);
  allOk(res.r);
  const v0 = res.k.volume(bodies(res.engine)[0].shape);
  const vx = bodies(res.engine)[0].topo.vertices.map((x) => ({ x, p: res.k.vertexPoint(x.shape) })).filter((o) => Math.abs(o.p[2] - 1) < 1e-6);
  const nearest = (q) => vx.slice().sort((a, b) => Math.hypot(a.p[0] - q[0], a.p[1] - q[1]) - Math.hypot(b.p[0] - q[0], b.p[1] - q[1]))[0].x.name;
  res = await run([...base, feature("br", "sm-bend-relief", { ...d("sm-bend-relief"), ends: [{ kind: "vertex", body: "sm", name: nearest([10, 3]) }], reliefType: "rectangle", width: 3, depth: 4 })]);
  allOk(res.r);
  assert.ok(res.k.volume(bodies(res.engine)[0].shape) < v0 - 1e-3);
  res = await run([...base, feature("cb", "sm-corner-break", { ...d("sm-corner-break"), corners: [{ kind: "vertex", body: "sm", name: nearest([100, 60]) }], size: 5 })]);
  allOk(res.r);
  near(res.k.volume(bodies(res.engine)[0].shape), v0 - (25 - Math.PI * 25 / 4), 1e-6);
});

test("flat pattern service: what it makes in the kernel is freed when the answer is ready", async () => {
  const { k, engine, r } = await run([...plate(), feature("fl", "sm-flange", { ...K.FEATURES.find((f) => f.type === "sm-flange").defaults(), edges: [sideFace((await run(plate())).engine, -90)], length: 20 })]);
  allOk(r);
  // every shape the service gets from a move or a union, as the kernel hands it over
  const made = [], spied = [];
  for (const cls of ["BRepBuilderAPI_Transform", "BRepAlgoAPI_Fuse"]) {
    const proto = k.oc[cls].prototype, own = Object.prototype.hasOwnProperty.call(proto, "Shape"), orig = proto.Shape;
    proto.Shape = function (...a) { const s = orig.apply(this, a); made.push(s); return s; };
    spied.push(() => { if (own) proto.Shape = orig; else delete proto.Shape; });
  }
  let flat;
  try { flat = await service(k, engine, "sm-flat-pattern", { dxf: true }); } finally { spied.forEach((undo) => undo()); }
  assert.equal(flat.models[0].pieces[0].bends.length, 1);
  assert.ok(made.length >= 4, `${made.length} shapes were made`);   // two walls moved, a bend strip, their union
  assert.equal(made.filter((s) => !s.isDeleted()).length, 0, "nothing the service made is left in the kernel");
  // and the model's own walls are untouched: the same answer again
  const again = await service(k, engine, "sm-flat-pattern", {});
  near(again.models[0].pieces[0].area, flat.models[0].pieces[0].area, 1e-12);
});

test("ordinary features on a sheet metal part: what the next sheet metal feature cannot keep, it says", async () => {
  const d = (t) => K.FEATURES.find((f) => f.type === t).defaults();
  const first = await run(plate());
  const base = [...plate(), feature("fl", "sm-flange", { ...d("sm-flange"), edges: [sideFace(first.engine, -90)], length: 20 })];
  let res = await run(base);
  allOk(res.r);
  const v0 = res.k.volume(bodies(res.engine)[0].shape);
  const vx = bodies(res.engine)[0].topo.vertices.map((x) => ({ x, p: res.k.vertexPoint(x.shape) })).filter((o) => Math.abs(o.p[2] - 1) < 1e-6);
  const cornerAt = (q) => ({ kind: "vertex", body: "sm", name: vx.slice().sort((a, b) => Math.hypot(a.p[0] - q[0], a.p[1] - q[1]) - Math.hypot(b.p[0] - q[0], b.p[1] - q[1]))[0].x.name });
  const brk = feature("cb", "sm-corner-break", { ...d("sm-corner-break"), corners: [cornerAt([100, 60])], size: 5 });
  const broken = 25 - Math.PI * 25 / 4;   // what a 5 mm fillet takes off a square corner of 1 mm sheet
  const of = (r, id) => r.features.find((f) => f.id === id);
  // a hole through a wall is carried: no note, and it is still there afterwards
  res = await run([...base, sketch("h", { hc: { type: "point", x: 50, y: 30 }, h: { type: "circle", center: "hc", r: 4 } }), extrude("hole", "h", { operation: "remove", depth: 5, endType: "symmetric", targets: ["sm"] }), brk]);
  allOk(res.r);
  near(res.k.volume(bodies(res.engine)[0].shape), v0 - Math.PI * 16 - broken, 1e-6);
  // a boss added on the plate is not sheet metal: it is gone after the next sheet metal feature, which says so
  const boss = [sketch("bs", { bc: { type: "point", x: 50, y: 30 }, b: { type: "circle", center: "bc", r: 5 } }), extrude("boss", "bs", { operation: "add", depth: 6, targets: ["sm"] })];
  res = await run([...base, ...boss]);
  allOk(res.r);
  near(res.k.volume(bodies(res.engine)[0].shape), v0 + Math.PI * 25 * 5, 1e-6);   // 6 high from the plate's bottom: 5 above its top
  res = await run([...base, ...boss, brk]);
  assert.equal(of(res.r, "cb").status, "warning", statuses(res.r).join("\n"));
  assert.match(of(res.r, "cb").message, /Material another feature added to sm \(392\.7 mm³\) is not part of the sheet metal part/);
  near(res.k.volume(bodies(res.engine)[0].shape), v0 - broken, 1e-6);
  // a cut across the bend is carried whole: the walls lose their part, the bend keeps what was cut out of it, and
  // the flat pattern has the slot across the bend's strip (20 wide: 6 of the plate, the bend's allowance, 8 of the flange)
  const slot = [sketch("sl", rect(40, -6, 60, 8, "c")), extrude("slot", "sl", { operation: "remove", depth: 20, endType: "symmetric", targets: ["sm"] })];
  res = await run([...base, ...slot]);
  allOk(res.r);
  const cut = v0 - res.k.volume(bodies(res.engine)[0].shape);
  const flat0 = (await service(res.k, res.engine, "sm-flat-pattern", {})).models[0].pieces[0];
  res = await run([...base, ...slot, brk]);
  assert.equal(of(res.r, "cb").status, "ok", statuses(res.r).join("\n"));
  near(res.k.volume(bodies(res.engine)[0].shape), v0 - broken - cut, 1e-6);
  assert.equal(res.k.solids(bodies(res.engine)[0].shape).length, 1);
  const flat1 = (await service(res.k, res.engine, "sm-flat-pattern", {})).models[0].pieces[0];
  const ba = (Math.PI / 2) * 1.45;
  near(flat0.area - (flat1.area + broken), 20 * (6 + ba + 8), 1e-3);
  // and it stays through the sheet metal features after that
  res = await run([...base, ...slot, brk, feature("cb2", "sm-corner-break", { ...d("sm-corner-break"), corners: [cornerAt([0, 60])], size: 5 })]);
  assert.equal(of(res.r, "cb2").status, "ok", statuses(res.r).join("\n"));
  near(res.k.volume(bodies(res.engine)[0].shape), v0 - 2 * broken - cut, 1e-6);
  // a pocket that does not go through the sheet is not sheet metal: it comes back, and that is said
  const pocket = [sketch("pk", rect(40, 20, 60, 40, "k")), extrude("pocket", "pk", { operation: "remove", depth: 0.5, targets: ["sm"] })];
  res = await run([...base, ...pocket]);
  allOk(res.r);
  const dug = v0 - res.k.volume(bodies(res.engine)[0].shape);
  assert.ok(dug > 1, String(dug));
  res = await run([...base, ...pocket, brk]);
  assert.equal(of(res.r, "cb").status, "warning", statuses(res.r).join("\n"));
  assert.match(of(res.r, "cb").message, /does not go through the sheet/);
  near(res.k.volume(bodies(res.engine)[0].shape), v0 - broken, 1e-6);
});

test("rip: the larger piece keeps the part there was, whichever wall the model started from", async () => {
  const d = (t) => K.FEATURES.find((f) => f.type === t).defaults();
  // the first wall (the one the model is rooted at) is the short one
  const L = [sketch("s1", polyline([[0, 0], [20, 0], [20, 60]], "u"), top), feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "ul1" }], depth: 20 }))];
  let res = await run(L);
  allOk(res.r);
  const bend = { kind: "face", body: "sm", name: facesOf(res.engine, "sm:").find((n) => n.endsWith(":in")) };
  for (const rip of [feature("rip", "sm-rip", { ...d("sm-rip"), method: "joint", bends: [bend] }), feature("rip", "sm-modify-joint", { ...d("sm-modify-joint"), bends: [bend], jointType: "rip" })]) {
    res = await run([...L, rip]);
    allOk(res.r);
    assert.equal(bodies(res.engine).length, 2);
    const model = bodies(res.engine).find((b) => b.id === "sm"), other = bodies(res.engine).find((b) => b.id !== "sm");
    assert.ok(model && other, bodies(res.engine).map((b) => b.id).join(" "));
    assert.ok(res.k.volume(model.shape) > 1100 && res.k.volume(other.shape) < 420, `${rip.type}: the model's part is ${res.k.volume(model.shape)} mm³, the new one ${res.k.volume(other.shape)}`);
    assert.ok(model.topo.faces.some((f) => f.name.startsWith("sm:sm.w2:")) && other.topo.faces.every((f) => f.name.startsWith("sm:sm.w1:")));
  }
  // a plate ripped along a line off centre: the wide half is still the model's part
  res = await run([...plate(), sketch("rl", polyline([[70, -5], [70, 80]], "r"), top), feature("rip", "sm-rip", { ...d("sm-rip"), lines: [{ kind: "sketch", feature: "rl", entity: "rl1" }] })]);
  allOk(res.r);
  near(res.k.volume(bodies(res.engine).find((b) => b.id === "sm").shape), 60 * (70 - 0.1), 1e-6);
});

test("make joint: walls a rip left a gap apart are closed up to the corner and bent, from two edges or one", async () => {
  const d = (t) => K.FEATURES.find((f) => f.type === t).defaults();
  const L = [sketch("s1", polyline([[0, 0], [50, 0], [50, 30]], "u"), top), feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "ul1" }], depth: 20 }))];
  let res = await run(L);
  allOk(res.r);
  const whole = res.k.volume(bodies(res.engine)[0].shape);
  const bend = { kind: "face", body: "sm", name: facesOf(res.engine, "sm:").find((n) => n.endsWith(":in")) };
  const ripped = [...L, feature("rip", "sm-rip", { ...d("sm-rip"), method: "joint", bends: [bend] })];   // the model's own gap, 0.2
  res = await run(ripped);
  allOk(res.r);
  assert.equal(bodies(res.engine).length, 2);
  // of each part, the upright edge nearest the corner at (50, 0): the two edges that run side by side along it
  const upright = (b) => b.topo.edges.map((e) => ({ e, v: res.k.sub(e.shape, "vertex").map((x) => res.k.vertexPoint(x)) }))
    .filter((o) => o.v.length === 2 && Math.hypot(o.v[0][0] - o.v[1][0], o.v[0][1] - o.v[1][1]) < 1e-9 && Math.abs(o.v[0][2] - o.v[1][2]) > 19)
    .sort((x, y) => Math.hypot(x.v[0][0] - 50, x.v[0][1]) - Math.hypot(y.v[0][0] - 50, y.v[0][1]))[0];
  const picks = bodies(res.engine).map((b) => { const o = upright(b); return { ref: { kind: "edge", body: b.id, name: o.e.name }, gap: Math.hypot(o.v[0][0] - 50, o.v[0][1]) }; });
  // (they are apart: neither is on the corner line, so the edges do not lie on one line)
  assert.ok(picks.every((x) => x.gap > 0.05 && x.gap < 3), picks.map((x) => x.gap).join(" "));
  for (const edges of [picks.map((x) => x.ref), [picks[0].ref], [picks[1].ref]]) {
    res = await run([...ripped, feature("jn", "sm-joint", { ...d("sm-joint"), edges })]);
    allOk(res.r);
    assert.equal(bodies(res.engine).length, 1, `${edges.length} edges picked`);
    near(res.k.volume(bodies(res.engine)[0].shape), whole, 1e-6);   // the part as it was before the rip
    const piece = (await service(res.k, res.engine, "sm-flat-pattern", {})).models[0].pieces;
    assert.equal(piece.length, 1);
    assert.equal(piece[0].bends.length, 1);
    near(piece[0].bends[0].angle, 90, 1e-6); near(piece[0].bends[0].radius, 1, 1e-9);
  }
  // its own radius; and a rip instead of a bend leaves the two parts, the minimal gap apart
  res = await run([...ripped, feature("jn", "sm-joint", { ...d("sm-joint"), edges: picks.map((x) => x.ref), useModelRadius: false, radius: 3 })]);
  allOk(res.r);
  near((await service(res.k, res.engine, "sm-flat-pattern", {})).models[0].pieces[0].bends[0].radius, 3, 1e-9);
  res = await run([...ripped, feature("jn", "sm-joint", { ...d("sm-joint"), edges: picks.map((x) => x.ref), jointType: "rip" })]);
  allOk(res.r);
  assert.equal(bodies(res.engine).length, 2);
  // two edges of one wall, and an edge that runs across the corner, are refused with what to pick
  const far = bodies(res.engine)[0].topo.edges.find((e) => { const v = res.k.sub(e.shape, "vertex").map((x) => res.k.vertexPoint(x)); return v.length === 2 && Math.abs(v[0][2] - v[1][2]) < 1e-9 && Math.hypot(v[0][0] - v[1][0], v[0][1] - v[1][1]) > 10; });
  res = await run([...ripped, feature("jn", "sm-joint", { ...d("sm-joint"), edges: [{ kind: "edge", body: bodies(res.engine)[0].id, name: far.name }, picks[1].ref] })]);
  assert.match(res.r.features.find((f) => f.id === "jn").message, /one straight edge of each wall|Both edges are on one wall/);
});

test("convert: a part with many faces is converted with each edge's faces looked up once", async () => {
  // a 60 × 40 × 20 box, its top open: five walls, eight edges between walls, four bends and four ripped corners
  const { k, engine, r } = await run([
    sketch("s1", rect(0, 0, 60, 40, "b")), extrude("e1", "s1", { depth: 20 }),
    feature("sm", "sm-model", smDefaults({ method: "convert", parts: ["e1"], exclude: [{ kind: "face", body: "e1", name: "e1:end:ba" }], thickness: 1, radius: 1 })),
  ]);
  allOk(r);
  const piece = (await service(k, engine, "sm-flat-pattern", {})).models[0].pieces;
  assert.equal(piece.length, 1);
  assert.equal(piece[0].bends.length, 4);
  for (const b of piece[0].bends) near(b.angle, 90, 1e-6);
  assert.deepEqual(piece[0].bends.map((b) => Math.round(b.length)).sort((a, b) => a - b), [36, 36, 56, 56]);
});

// ---------------------------------------------------------------- frames

const frameDefaults = (o) => ({ ...K.FEATURES.find((f) => f.type === "frame").defaults(), ...o });
const box200 = () => [sketch("fs", rect(0, 0, 200, 100, "f"), top), feature("fr", "frame", frameDefaults({ path: [{ kind: "sketch", feature: "fs", entity: "fa" }] }))];
const frameItems = (engine) => state(engine).extras.frame;

test("frame: a square tube around a rectangle, mitred", async () => {
  const { k, engine, r } = await run(box200());
  allOk(r);
  const bs = bodies(engine);
  assert.equal(bs.length, 4);
  near(bs.reduce((v, b) => v + k.volume(b.shape), 0), 144 * 600, 1e-6);
  const items = Object.values(frameItems(engine));
  assert.deepEqual(items.map((i) => Math.round(i.length)).sort((a, b) => a - b), [120, 120, 220, 220]);
  for (const it of items) { near(it.angles[0], 45, 1e-6); near(it.angles[1], 45, 1e-6); }
  assert.ok(bs[0].topo.faces.some((f) => f.name.endsWith(":start")));
});

test("frame: butt corners, every profile family", async () => {
  let { k, engine, r } = await run([sketch("fs", rect(0, 0, 200, 100, "f"), top), feature("fr", "frame", frameDefaults({ path: [{ kind: "sketch", feature: "fs", entity: "fa" }], corner: "butt" }))]);
  allOk(r);
  near(bodies(engine).reduce((v, b) => v + k.volume(b.shape), 0), 144 * 600, 1e-6);
  const lens = Object.values(frameItems(engine)).map((i) => Math.round(i.length)).sort((a, b) => a - b);
  assert.deepEqual(lens, [80, 100, 200, 220]);
  for (const [family, size] of [["rect-tube", "40x20x2"], ["round-tube", "33.7x3.2"], ["angle", "30x30x3"], ["channel", "UPN80"], ["i-beam", "IPE100"], ["t-slot", "30"]]) {
    ({ k, engine, r } = await run([sketch("fs", polyline([[0, 0], [300, 0], [300, 200]], "f"), top), feature("fr", "frame", frameDefaults({ path: [{ kind: "sketch", feature: "fs", entity: "fl1" }], family, [`size_${family.replace(/-/g, "_")}`]: size }))]));
    allOk(r);
    assert.equal(bodies(engine).length, 2, family);
    for (const b of bodies(engine)) assert.equal(k.solids(b.shape).length, 1, family);
  }
});

test("trim, gusset, end cap and the cut list", async () => {
  const d = (t) => K.FEATURES.find((f) => f.type === t).defaults();
  const L = [sketch("fs", polyline([[0, 0], [300, 0], [300, 200]], "f"), top), feature("fr", "frame", frameDefaults({ path: [{ kind: "sketch", feature: "fs", entity: "fl1" }] }))];
  let { k, engine, r } = await run(L);
  allOk(r);
  const ids = bodies(engine).map((b) => b.id);
  const startOf = (id) => bodies(engine).find((b) => b.id === id).topo.faces.find((f) => f.name.endsWith(":start"));
  const free = ids.map((id) => ({ id, f: startOf(id) || bodies(engine).find((b) => b.id === id).topo.faces.find((f) => f.name.endsWith(":end")) }));
  // a block over the far end of the y member trims it back to y = 150
  const feats = [
    ...L,
    feature("gu", "frame-gusset", { ...d("frame-gusset"), members: ids }),
    feature("ec", "frame-end-cap", { ...d("frame-end-cap"), faces: free.filter((x) => x.f).slice(0, 1).map((x) => ({ kind: "face", body: x.id, name: x.f.name })) }),
    sketch("blk", rect(280, 150, 320, 260, "k"), top), extrude("cutter", "blk", { depth: 30, endType: "symmetric" }),
    feature("tr", "frame-trim", { ...d("frame-trim"), members: ids, tools: ["cutter"] }),
    feature("cl", "frame-cut-list", { frames: [] }),
  ];
  ({ k, engine, r } = await run(feats));
  allOk(r);
  const after = frameItems(engine);
  const lens = Object.values(after).filter((i) => i.kind === "member").map((i) => Math.round(i.length)).sort((a, b) => a - b);
  assert.deepEqual(lens, [160, 310]);   // the y member, 210 long point to long point, trimmed back to y = 150
  const gusset = bodies(engine).find((b) => b.id === "gu");
  near(k.volume(gusset.shape), (40 * 40 / 2 - 5 * 5 / 2) * 5, 1e-6);
  const out = await service(k, engine, "frame-cut-list", { csv: true });
  assert.equal(out.tables.length, 1);
  const rows = out.tables[0].rows;
  assert.deepEqual(rows.map((x) => x.kind), ["member", "member", "gusset", "end cap"]);
  assert.match(out.tables[0].csv, /^Item,Qty,Description,Type,Length \(mm\)/);
  assert.match(out.tables[0].csv, /Square tube 20×20×2/);
});

test("frame: an arc member's ends are named start and end, and a mirrored member's too", async () => {
  const arc = { c: { type: "point", x: 0, y: 0 }, s: { type: "point", x: 100, y: 0 }, e: { type: "point", x: 0, y: 100 }, a: { type: "arc", center: "c", start: "s", end: "e" } };
  let { k, engine, r } = await run([sketch("fs", arc, top), feature("fr", "frame", frameDefaults({ path: [{ kind: "sketch", feature: "fs", entity: "a" }] }))]);
  allOk(r);
  assert.equal(bodies(engine).length, 1);
  const ends = (b) => b.topo.faces.filter((f) => /:(start|end)(~\d+)?$/.test(f.name)).map((f) => ({ name: f.name.replace(/^.*:/, ""), at: k.centre(f.shape, "face") }));
  let e = ends(bodies(engine)[0]);
  assert.deepEqual(e.map((x) => x.name).sort(), ["end", "start"]);
  // a quarter turn from one end of the arc to the other: each name is on the end face at that end of the arc
  const item = Object.values(frameItems(engine))[0], seg = [[100, 0, 0], [0, 100, 0]];
  const gap = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  const start = e.find((x) => x.name === "start").at, end = e.find((x) => x.name === "end").at;
  assert.ok(Math.min(gap(start, seg[0]), gap(start, seg[1])) < 1e-6 && Math.min(gap(end, seg[0]), gap(end, seg[1])) < 1e-6, `${start} ${end}`);
  near(gap(start, end), 100 * Math.SQRT2, 1e-9);
  near(item.length, (Math.PI / 2) * 100, 1e-6);
  // every other face is a side: the four walls of the tube outside and inside
  assert.equal(bodies(engine)[0].topo.faces.filter((f) => /:side@/.test(f.name)).length, 8);
  // a mirrored profile runs its own axis backwards: its far end is still the end
  ({ k, engine, r } = await run([sketch("fs", polyline([[0, 0], [300, 0]], "f"), top), feature("fr", "frame", frameDefaults({ path: [{ kind: "sketch", feature: "fs", entity: "fl1" }], mirror: true, family: "angle" }))]));
  allOk(r);
  e = ends(bodies(engine)[0]);
  assert.deepEqual(e.map((x) => x.name).sort(), ["end", "start"]);
  near(Math.abs(e.find((x) => x.name === "end").at[0] - e.find((x) => x.name === "start").at[0]), 300, 1e-9);
});

test("gusset: members given by their part names; the cut list's table is in what the feature reports", async () => {
  const d = (t) => K.FEATURES.find((f) => f.type === t).defaults();
  const L = [sketch("fs", polyline([[0, 0], [300, 0], [300, 200]], "f"), top), feature("fr", "frame", frameDefaults({ path: [{ kind: "sketch", feature: "fs", entity: "fl1" }] }))];
  let { k, engine, r } = await run(L);
  allOk(r);
  const members = bodies(engine).map((b) => b.name);
  assert.deepEqual(members, ["Square tube 20×20×2 (fr, 1)", "Square tube 20×20×2 (fr, 2)"]);
  ({ k, engine, r } = await run([...L, feature("gu", "frame-gusset", { ...d("frame-gusset"), members }), feature("cl", "frame-cut-list", { frames: [] })]));
  allOk(r);
  near(k.volume(bodies(engine).find((b) => b.id === "gu").shape), (40 * 40 / 2 - 5 * 5 / 2) * 5, 1e-6);
  // the same table the panel shows: 310 and 210 long point to long point, mitred at the corner they share
  const info = r.features.find((f) => f.id === "cl").info;
  assert.match(info, /^Cut list, 3 rows/);
  assert.match(info, /1: 1 × Square tube 20×20×2, 310 mm, 0° \/ 45°, 0\.339 kg; 2: 1 × Square tube 20×20×2, 210 mm, 0° \/ 45°, 0\.226 kg; 3: 1 × Gusset 40×40×5 \(gusset\), 40 mm, 45° \/ 45°, 0\.031 kg\. Total length of the 2 members: 520 mm\. Total mass: 0\.596 kg/);
  assert.match(info, /Total length of the 2 members: 520 mm\. Total mass: 0\.596 kg$/);
  const rows = (await service(k, engine, "frame-cut-list", {})).tables[0].rows;
  assert.deepEqual(rows.map((x) => [x.qty, x.description, x.length]), [[1, "Square tube 20×20×2", 310], [1, "Square tube 20×20×2", 210], [1, "Gusset 40×40×5", 40]]);
  // a name that is no member is refused with the names there are
  ({ r } = await run([...L, feature("gu", "frame-gusset", { ...d("frame-gusset"), members: [members[0], "Round tube"] })]));
  assert.match(r.features.find((f) => f.id === "gu").message, /there is no member "Round tube".*Square tube 20×20×2 \(fr, 2\) \(fr:m2\)/);
});

// ---------------------------------------------------------------- deeper sheet metal: allowance, rolled walls
const dflt = (t) => K.FEATURES.find((f) => f.type === t).defaults();
const flatOf = async (res) => (await service(res.k, res.engine, "sm-flat-pattern", { dxf: true })).models[0].pieces;
const arcEnts = (p, c, a, b) => ({ [`${p}c`]: { type: "point", x: c[0], y: c[1] }, [`${p}s`]: { type: "point", x: a[0], y: a[1] }, [`${p}e`]: { type: "point", x: b[0], y: b[1] }, [`${p}`]: { type: "arc", center: `${p}c`, start: `${p}s`, end: `${p}e` } });

test("bend allowance, bend deduction and a material table give the K-factor; the flat length is the flats plus the allowance", async () => {
  const L = (o) => [sketch("s1", polyline([[0, 0], [50, 0], [50, 30]], "u"), top), feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "ul1" }], depth: 20, thickness: 2, radius: 3, ...o }))];
  // the sketch is the outside of the sheet or its inside: either way the flat is the two flats plus the bend's allowance
  const expect = async (o, k) => {
    const res = await run(L(o));
    allOk(res.r);
    const piece = (await flatOf(res))[0], b = piece.bends[0];
    near(b.k, k, 1e-9);
    const ba = (Math.PI / 2) * (3 + k * 2);
    near(b.allowance, ba, 1e-9);
    near(b.deduction, 2 * (3 + 2) - ba, 1e-9);
    const long = Math.max(piece.bbox[2] - piece.bbox[0], piece.bbox[3] - piece.bbox[1]);
    // each wall loses its setback at the corner: the outside setback (5) when the sketch is the outside, the inside one (3) otherwise
    const flats = [80 - 2 * 5, 80 - 2 * 3].map((f) => f + ba);
    assert.ok(flats.some((f) => Math.abs(long - f) < 1e-6), `${long} is neither of ${flats}`);
    return res;
  };
  await expect({ kFactor: 0.4 }, 0.4);
  await expect({ allowance: "allowance", bendAllowance: 6 }, (6 / (Math.PI / 2) - 3) / 2);
  await expect({ allowance: "deduction", bendDeduction: 4 }, ((10 - 4) / (Math.PI / 2) - 3) / 2);
  await expect({ allowance: "material", material: "steel-stainless" }, 0.45);   // r/t = 1.5
  await expect({ allowance: "material", material: "aluminium-soft", radius: 3, thickness: 2 }, 0.4);
  // an allowance no neutral axis inside the sheet can give is refused, with the range that can be
  const bad = await run(L({ allowance: "allowance", bendAllowance: 20 }));
  assert.match(bad.r.features[1].message, /neutral axis outside the sheet.*between 4\.712 and 7\.854 mm/);
});

test("extrude with arcs: a tangent arc is the bend; an arc alone is a rolled wall that unrolls to its length at the neutral radius", async () => {
  // line, quarter arc of radius 10 (the sketch is the outside of 2 mm sheet), line
  let res = await run([
    sketch("s1", { ...polyline([[0, 0], [40, 0]], "a"), ...arcEnts("r", [40, 10], [40, 0], [50, 10]), ...polyline([[50, 10], [50, 40]], "b") }, top),
    feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "al1" }], depth: 20, thickness: 2, radius: 1, kFactor: 0.4 })),
  ]);
  allOk(res.r);
  let pieces = await flatOf(res);
  assert.equal(pieces.length, 1);
  assert.equal(pieces[0].bends.length, 1);
  const b = pieces[0].bends[0];
  near(b.angle, 90, 1e-9);
  assert.ok(Math.abs(b.radius - 8) < 1e-9 || Math.abs(b.radius - 10) < 1e-9, String(b.radius));
  const long = Math.max(pieces[0].bbox[2] - pieces[0].bbox[0], pieces[0].bbox[3] - pieces[0].bbox[1]);
  near(long, 40 + 30 + (Math.PI / 2) * (b.radius + 0.4 * 2), 1e-9);
  assert.equal(res.k.solids(bodies(res.engine)[0].shape).length, 1);
  // the solid: two flats and a quarter ring, 20 deep
  near(res.k.volume(bodies(res.engine)[0].shape), 20 * (40 * 2 + 30 * 2 + (Math.PI / 4) * ((b.radius + 2) ** 2 - b.radius ** 2)), 1e-6);
  // an arc that is not tangent to its line is refused
  res = await run([
    sketch("s1", { ...polyline([[0, 0], [40, 0]], "a"), ...arcEnts("r", [45, 10], [40, 0], [55, 5]) }, top),
    feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "al1" }], depth: 20 })),
  ]);
  assert.match(res.r.features[1].message, /must be tangent/);

  // a 300° arc of radius 25 alone: a rolled cylinder, open at a seam
  const a0 = (30 * Math.PI) / 180, R = 25, t = 1.5, kf = 0.42;
  for (const flip of [false, true]) {
    res = await run([
      sketch("s1", arcEnts("r", [0, 0], [R * Math.cos(a0), R * Math.sin(a0)], [R * Math.cos(-a0), R * Math.sin(-a0)]), top),
      feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "r" }], depth: 40, thickness: t, rolledK: kf, flip })),
    ]);
    allOk(res.r);
    pieces = await flatOf(res);
    assert.equal(pieces.length, 1);
    const inner = pieces[0].bends[0].radius;
    assert.ok(Math.abs(inner - R) < 1e-9 || Math.abs(inner - (R - t)) < 1e-9, String(inner));
    const w = Math.max(pieces[0].bbox[2] - pieces[0].bbox[0], pieces[0].bbox[3] - pieces[0].bbox[1]);
    // the developed length is the arc at the neutral radius: 300° of (inside radius + K·t)
    near(w, ((300 * Math.PI) / 180) * (inner + kf * t), 1e-9);
    near(Math.min(pieces[0].bbox[2] - pieces[0].bbox[0], pieces[0].bbox[3] - pieces[0].bbox[1]), 40, 1e-9);
    near(pieces[0].area, w * 40, 1e-6);
    assert.equal(res.k.solids(bodies(res.engine)[0].shape).length, 1);
    // the solid is 300° of a tube, to within the seed flat (0.02 mm wide)
    near(res.k.volume(bodies(res.engine)[0].shape), 40 * ((300 * Math.PI) / 360) * ((inner + t) ** 2 - inner ** 2), 1e-4);
  }
  // a whole circle is opened at a seam the minimal gap wide
  res = await run([
    sketch("s1", { c: { type: "point", x: 0, y: 0 }, o: { type: "circle", center: "c", r: 20 } }, top),
    feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "o" }], depth: 30, thickness: 1, rolledK: 0.5, gap: 0.4 })),
  ]);
  allOk(res.r);
  pieces = await flatOf(res);
  const inner = pieces[0].bends[0].radius;
  near(Math.max(pieces[0].bbox[2] - pieces[0].bbox[0], pieces[0].bbox[3] - pieces[0].bbox[1]), (2 * Math.PI - 0.4 / 20) * (inner + 0.5), 1e-9);
  // a hole drilled through the rolled wall stays, in the solid and in the flat pattern
  const v0 = res.k.volume(bodies(res.engine)[0].shape), area0 = pieces[0].area;
  res = await run([
    sketch("s1", { c: { type: "point", x: 0, y: 0 }, o: { type: "circle", center: "c", r: 20 } }, top),
    feature("sm", "sm-model", smDefaults({ method: "extrude", lines: [{ kind: "sketch", feature: "s1", entity: "o" }], depth: 30, thickness: 1, rolledK: 0.5, gap: 0.4 })),
    sketch("h", { hc: { type: "point", x: 0, y: 15 }, h: { type: "circle", center: "hc", r: 4 } }, front),
    extrude("hole", "h", { operation: "remove", depth: 30, targets: ["sm"] }),
    feature("fin", "sm-finish", { models: [] }),
  ]);
  allOk(res.r);
  pieces = await flatOf(res);
  const lost = v0 - res.k.volume(bodies(res.engine)[0].shape);
  assert.ok(lost > 40 && lost < 60, String(lost));   // about π·4²·1
  // in the flat the hole is an oval a little wider than 8 across the roll (it was drilled straight, not square to the wall)
  const hole = area0 - pieces[0].area;
  assert.ok(hole > Math.PI * 16 * 0.999 && hole < Math.PI * 16 * 1.05, String(hole));
  assert.match(pieces[0].dxf, /CUT_INNER/);
});

/** What a sheet metal body's volume would be if nothing of it ran into anything else: its walls and its bends added up. */
const partsVolume = (piece, t) => {
  const strips = piece.bends.reduce((n, b) => n + b.allowance * b.length, 0);
  return (piece.area - strips) * t + piece.bends.reduce((n, b) => n + ((b.angle * Math.PI) / 360) * ((b.radius + t) ** 2 - b.radius ** 2) * b.length, 0);
};

test("flange: up to a plane or a point, aligned to a face or a line, partial width, mitre angles", async () => {
  let { engine } = await run(plate());
  const edge = sideFace(engine, -90);
  const fl = (o) => [...plate(), sketch("ref", { ...polyline([[0, 0], [30, 40]], "d"), q: { type: "point", x: 10, y: 33 } }, { kind: "plane", plane: "right" }), feature("fl", "sm-flange", { ...dflt("sm-flange"), edges: [edge], ...o })];
  // up to a point 33 above the origin (the right plane's y is Z): the flange's tip is level with it
  let res = await run(fl({ lengthType: "upTo", upTo: { kind: "sketch", feature: "ref", entity: "q" } }));
  allOk(res.r);
  let bb = res.r.bodies[0].mesh.bbox;
  near(bb[5], 33, 1e-6);
  // 5 short of it
  res = await run(fl({ lengthType: "upTo", upTo: { kind: "sketch", feature: "ref", entity: "q" }, upToOffset: -5 }));
  allOk(res.r);
  near(res.r.bodies[0].mesh.bbox[5], 28, 1e-6);
  // up to a plane the flange cannot reach is refused
  res = await run(fl({ lengthType: "upTo", upTo: { kind: "plane", plane: "front" } }));
  assert.match(res.r.features[3].message, /parallel to that plane|does not reach/);
  // aligned to a sketch line that rises 40 in 30 (53.13° from the plate's plane): the flange leans by that
  res = await run(fl({ angleType: "align", alignTo: { kind: "sketch", feature: "ref", entity: "dl1" }, length: 30, measure: "flat" }));
  allOk(res.r);
  let piece = (await flatOf(res))[0];
  const lean = (Math.atan2(40, 30) * 180) / Math.PI;
  assert.ok(Math.abs(piece.bends[0].angle - lean) < 1e-6 || Math.abs(piece.bends[0].angle - (180 - lean)) < 1e-6, String(piece.bends[0].angle));
  // the flat is the sum of the flats and the allowance, whatever the angle
  const a = (piece.bends[0].angle * Math.PI) / 180, sb = a > Math.PI / 2 ? 2 : 2 * Math.tan(a / 2);   // outer alignment: the plate is cut back by the outside setback (radius + thickness past 90°)
  near(piece.bbox[3] - piece.bbox[1], 60 - sb + a * 1.45 + 30, 1e-6);
  // a partial flange: 20 in from one end and 30 from the other, relieved at both ends
  res = await run(fl({ offset: true, start: 20, end: 30 }));
  allOk(res.r);
  piece = (await flatOf(res))[0];
  near(piece.bends[0].length, 50, 1e-9);
  // mitre angles: the flange is a trapezoid, 45° at one end and square at the other
  res = await run(fl({ mitre: "angle", mitreStart: 45, mitreEnd: 0, length: 20, measure: "flat" }));
  allOk(res.r);
  piece = (await flatOf(res))[0];
  const square = 100 * 60 - 100 * 2 + 100 * piece.bends[0].allowance + 100 * 20;
  near(piece.area, square - 20 * 20 / 2, 1e-6);
});

test("flange: flanges that lean in over the plate run into each other unless they are mitred", async () => {
  const { engine } = await run(plate());
  const edges = [-90, 0, 90, 180].map((a) => sideFace(engine, a));
  const tray = (o) => [...plate(), feature("fl", "sm-flange", { ...dflt("sm-flange"), edges, length: 18, angle: 135, ...o })];
  let res = await run(tray({}));
  let piece = (await flatOf(res))[0];
  const clash = partsVolume(piece, 1) - res.k.volume(bodies(res.engine)[0].shape);
  assert.ok(clash > 5, `square ends should overlap: ${clash}`);
  res = await run(tray({ mitre: "auto" }));
  allOk(res.r);
  piece = (await flatOf(res))[0];
  assert.equal(piece.bends.length, 4);
  assert.equal(res.k.solids(bodies(res.engine)[0].shape).length, 1);
  // nothing overlaps: the body is exactly its walls and bends added up
  near(res.k.volume(bodies(res.engine)[0].shape), partsVolume(piece, 1), 1e-6);
  assert.equal(piece.overlap, 0);
  // flanges that lean out (60°) are grown to close the corners: more flange than with square ends, still no overlap
  const out = await run(tray({ angle: 60, mitre: "none" })), outM = await run(tray({ angle: 60, mitre: "auto" }));
  allOk(outM.r);
  const p0 = (await flatOf(out))[0], p1 = (await flatOf(outM))[0];
  assert.ok(p1.area > p0.area + 50, `${p1.area} vs ${p0.area}`);
  near(outM.k.volume(bodies(outM.engine)[0].shape), partsVolume(p1, 1), 1e-6);
});

test("jog: two opposite bends move the far side by the offset and keep the sheet's length", async () => {
  const jog = (o) => [...plate(), sketch("jl", polyline([[60, -5], [60, 80]], "j"), top), feature("jog", "sm-jog", { ...dflt("sm-jog"), line: [{ kind: "sketch", feature: "jl", entity: "jl1" }], ...o })];
  for (const [offset, angle] of [[8, 90], [5, 45], [3, 30]]) {
    const res = await run(jog({ offset, angle }));
    allOk(res.r);
    const bb = res.r.bodies[0].mesh.bbox;
    near(bb[5] - bb[2], offset + 1, 1e-6);   // the offset, and the sheet's thickness
    const piece = (await flatOf(res))[0];
    assert.equal(piece.bends.length, 2);
    assert.notEqual(piece.bends[0].up, piece.bends[1].up);
    // the flat pattern is the plate as it was
    near(piece.bbox[2] - piece.bbox[0], 100, 1e-6); near(piece.bbox[3] - piece.bbox[1], 60, 1e-6); near(piece.area, 6000, 1e-6);
    // flats plus allowances: 100 = the two outer flats + the flat between the bends + two allowances, and the part is that much shorter in x
    const th = (angle * Math.PI) / 180, R = 1.5, between = (offset - 2 * R * (1 - Math.cos(th))) / Math.sin(th), ba = th * 1.45;
    const shorter = between + 2 * ba - (between * Math.cos(th) + 2 * R * Math.sin(th));
    near(bb[3] - bb[0], 100 - shorter, 1e-6);
    assert.equal(res.k.solids(bodies(res.engine)[0].shape).length, 1);
  }
  // an offset the two bends cannot make is refused, with the least that can be
  const bad = await run(jog({ offset: 2, angle: 90 }));
  assert.match(bad.r.features[3].message, /too small.*the least is 3\.000 mm/);
});

test("sheet metal table: a bend's radius and K-factor of its own, a bend made a rip and back; the table is in what the feature reports", async () => {
  const { engine } = await run(plate());
  const base = [...plate(), feature("fl", "sm-flange", { ...dflt("sm-flange"), edges: [sideFace(engine, -90), sideFace(engine, 90)], length: 15 })];
  let res = await run([...base, feature("tb", "sm-table", { ...dflt("sm-table") })]);
  allOk(res.r);
  const told = res.r.features.find((f) => f.id === "tb").info;
  const ids = (await flatOf(res))[0].bends.map((b) => b.id);
  assert.equal(ids.length, 2);
  for (const id of ids) assert.ok(String(told).includes(id), `${told} does not name ${id}`);
  // as data
  res = await run([...base, feature("tb", "sm-table", { ...dflt("sm-table"), rows: [{ bend: ids[0], radius: 3, kFactor: 0.38 }] })]);
  allOk(res.r);
  let bends = (await flatOf(res))[0].bends;
  const b0 = bends.find((b) => b.id === ids[0]), b1 = bends.find((b) => b.id === ids[1]);
  near(b0.radius, 3); near(b0.k, 0.38); near(b0.allowance, (Math.PI / 2) * (3 + 0.38), 1e-9);
  near(b1.radius, 1); near(b1.k, 0.45);
  // as text; the second bend a rip: two flat pieces
  res = await run([...base, feature("tb", "sm-table", { ...dflt("sm-table"), table: `${ids[0]} radius=2 k=0.4\n${ids[1]} rip` })]);
  allOk(res.r);
  let pieces = await flatOf(res);
  assert.equal(pieces.length, 2);
  near(pieces.flatMap((x) => x.bends)[0].radius, 2);
  // and back: without the row the bend is a bend again
  res = await run([...base, feature("tb", "sm-table", { ...dflt("sm-table"), table: `${ids[0]} radius=2 k=0.4` })]);
  pieces = await flatOf(res);
  assert.equal(pieces.length, 1);
  assert.equal(pieces[0].bends.length, 2);
  // a row for a bend there is not says which there are
  res = await run([...base, feature("tb", "sm-table", { ...dflt("sm-table"), rows: [{ bend: "nope.b9", radius: 2 }] })]);
  assert.match(res.r.features.find((f) => f.id === "tb").message, new RegExp(`no bend "nope\\.b9".*${ids[0].replace(".", "\\.")}`));
});

test("flat pattern DXF: bend lines by direction on their own layers, holes apart from the outline, the bend table as text", async () => {
  const { engine } = await run(plate());
  const res = await run([...plate(), feature("fl", "sm-flange", { ...dflt("sm-flange"), edges: [sideFace(engine, -90)], length: 15 }), feature("fl2", "sm-flange", { ...dflt("sm-flange"), edges: [sideFace(engine, 90)], length: 15, flip: true }),
    sketch("h", { hc: { type: "point", x: 50, y: 30 }, h: { type: "circle", center: "hc", r: 4 } }), extrude("hole", "h", { operation: "remove", depth: 5, endType: "symmetric", targets: ["sm"] }), feature("fin", "sm-finish", { models: [] })]);
  allOk(res.r);
  const piece = (await flatOf(res))[0], dxf = piece.dxf;
  const ents = dxf.slice(dxf.indexOf("ENTITIES"));
  const on = (layer) => ents.split("\n0\n").filter((e) => new RegExp(`\\n8\\n${layer}\\n`).test("\n" + e + "\n")).length;
  assert.equal(on("BEND_UP"), 1); assert.equal(on("BEND_DOWN"), 1);
  assert.equal(on("CUT_INNER"), 1);   // the hole, a circle
  assert.ok(on("CUT") >= 4);
  assert.equal(on("BEND_EXTENT"), 0);
  // two bend numbers on the part, a title, a heading and a row for each bend
  assert.equal(on("BEND_TABLE"), 2 + 2 + 2);
  assert.match(dxf, /B1 +(UP|DOWN) +90 +1 +0\.45 +2\.2777 +1\.7223/);
  assert.match(dxf, /T 1 mm/);
  // the lines each bend lies between, when asked for; no table when not wanted
  const flat = await service(res.k, res.engine, "sm-flat-pattern", { dxf: true, extents: true, table: false });
  const d2 = flat.models[0].pieces[0].dxf, e2 = d2.slice(d2.indexOf("ENTITIES"));
  assert.equal(e2.split("\n8\nBEND_EXTENT\n").length - 1, 4);
  assert.equal(e2.split("\n8\nBEND_TABLE\n").length - 1, 0);
  // the bend table as data: direction, angle, radius, allowance, deduction, and the walls each bend joins
  for (const b of piece.bends) { near(b.deduction, 2 * 2 - b.allowance, 1e-9); assert.equal(b.walls.length, 2); assert.equal(b.extent.length, 2); }
});

test("finish: the shop check says a flat pattern that overlaps, a tight bend, a short flange and a hole by a bend", async () => {
  const { engine } = await run(plate());
  // flanges on two adjacent edges, both 30 long, lying flat they cross at the corner when the corner is not relieved... a hem folded back over a flange does
  let res = await run([...plate(), feature("fl", "sm-flange", { ...dflt("sm-flange"), edges: [sideFace(engine, -90)], length: 3, useModelRadius: false, radius: 0.2 }),
    sketch("h", { hc: { type: "point", x: 50, y: 4.5 }, h: { type: "circle", center: "hc", r: 1.5 } }), extrude("hole", "h", { operation: "remove", depth: 5, endType: "symmetric", targets: ["sm"] }),
    feature("fin", "sm-finish", { ...dflt("sm-finish") })]);
  const fin = res.r.features.find((f) => f.id === "fin");
  assert.equal(fin.status, "warning", statuses(res.r).join("\n"));
  assert.match(fin.message, /1 bend has an inside radius under 0\.5 × the thickness/);
  assert.match(fin.message, /long beside the bend fl\.b\d+: under the bend radius \+ 2\.5 × the thickness \(2\.7 mm\)/);
  assert.match(fin.message, /A hole in the wall .* is 1\.8 mm from the bend/);
  // with the check off, or nothing wrong, it is quiet
  res = await run([...plate(), feature("fl", "sm-flange", { ...dflt("sm-flange"), edges: [sideFace(engine, -90)], length: 20 }), feature("fin", "sm-finish", { ...dflt("sm-finish") })]);
  allOk(res.r);
});

test("roll: a cone and a cylinder unroll exactly at the neutral radius", async () => {
  const roll = (o) => [feature("sm", "sm-model", smDefaults({ method: "roll", thickness: 2, ...o }))];
  // a cylinder, inside diameter 80, 50 high, rolled 270°
  let res = await run(roll({ rollBottom: 80, rollTop: 80, rollHeight: 50, rollSweep: 270, rolledK: 0.4 }));
  allOk(res.r);
  let piece = (await flatOf(res))[0];
  near(piece.bbox[2] - piece.bbox[0], ((270 * Math.PI) / 180) * (40 + 0.4 * 2), 1e-9);
  near(piece.bbox[3] - piece.bbox[1], 50, 1e-9);
  near(res.k.volume(bodies(res.engine)[0].shape), 50 * (270 / 360) * Math.PI * (42 ** 2 - 40 ** 2), 1e-6);
  // all the way round: open by the minimal gap at the neutral radius
  res = await run(roll({ rollBottom: 80, rollTop: 80, rollHeight: 50, rollSweep: 360, rolledK: 0.5, gap: 0.3 }));
  allOk(res.r);
  piece = (await flatOf(res))[0];
  near(piece.bbox[2] - piece.bbox[0], 2 * Math.PI * 41 - 0.3, 1e-9);
  // a cone, inside diameters 100 and 40, 40 high (half-angle 36.87°, slant 50), rolled 300°
  res = await run(roll({ rollBottom: 100, rollTop: 40, rollHeight: 40, rollSweep: 300, rolledK: 0.5 }));
  allOk(res.r);
  piece = (await flatOf(res))[0];
  const sin = 30 / 50, cos = 40 / 50, n0 = 50 + 0.5 * 2 * cos, n1 = 20 + 0.5 * 2 * cos, phi = ((300 * Math.PI) / 180) * sin;
  // a sector of a ring about the apex: its radii are the neutral radii over sin(half-angle), its arcs the neutral circumferences
  const arcs = piece.curves.filter((c) => c.kind === "arc").sort((a, b) => a.r - b.r);
  assert.equal(arcs.length, 2);
  near(arcs[1].r, n0 / sin, 1e-9); near(arcs[0].r, n1 / sin, 1e-9);
  near(arcs[1].r - arcs[0].r, 50, 1e-9);   // the slant length
  for (const [arc, nr] of [[arcs[1], n0], [arcs[0], n1]]) near(arc.r * (arc.end - arc.start), ((300 * Math.PI) / 180) * nr, 1e-9);
  near(piece.area, (phi / 2) * ((n0 / sin) ** 2 - (n1 / sin) ** 2), 1e-9);
  // the solid: by Pappus, the wall's section (50 × 2) swept round at its centroid's radius
  near(res.k.volume(bodies(res.engine)[0].shape), 100 * ((300 * Math.PI) / 180) * (35 + cos), 1e-6);
  assert.equal(res.k.solids(bodies(res.engine)[0].shape).length, 1);
  const names = bodies(res.engine)[0].topo.faces.map((f) => f.name).sort();
  assert.deepEqual(names, ["sm:sm.r1:bottom", "sm:sm.r1:in", "sm:sm.r1:out", "sm:sm.r1:seam-end", "sm:sm.r1:seam-start", "sm:sm.r1:top"]);
  assert.match(piece.dxf, /\nARC\n/);
  // outside diameters, and a cone that would close to a point is refused
  res = await run(roll({ rollBottom: 100, rollTop: 100, rollHeight: 20, rollSweep: 180, rollMeasure: "outside", rolledK: 0.5 }));
  near((await flatOf(res))[0].bbox[2] - (await flatOf(res))[0].bbox[0], Math.PI * 49, 1e-9);
  res = await run(roll({ rollBottom: 60, rollTop: 0.05, rollHeight: 40 }));
  assert.match(res.r.features[0].message, /cannot be rolled to a point/);
});

test("hem: closed (pressed flat) and partial", async () => {
  const { engine } = await run(plate());
  let res = await run([...plate(), feature("hem", "sm-hem", { ...dflt("sm-hem"), edges: [sideFace(engine, -90)], hemType: "closed", length: 8 })]);
  allOk(res.r);
  let piece = (await flatOf(res))[0];
  near(piece.bends[0].angle, 180); near(piece.bends[0].radius, 0.01);
  // folded flat on the plate: two sheets and the 0.02 between them
  const bb = res.r.bodies[0].mesh.bbox;
  near(bb[5] - bb[2], 2.02, 1e-6);
  res = await run([...plate(), feature("hem", "sm-hem", { ...dflt("sm-hem"), edges: [sideFace(engine, -90)], offset: true, start: 10, end: 25 })]);
  allOk(res.r);
  piece = (await flatOf(res))[0];
  near(piece.bends[0].length, 65, 1e-9);
});

// ---------------------------------------------------------------- deeper frames: library, custom profiles, cope, cut list
const Lpath = () => sketch("fs", polyline([[0, 0], [300, 0], [300, 200]], "f"), top);
const frameOn = (o) => feature("fr", "frame", frameDefaults({ path: [{ kind: "sketch", feature: "fs", entity: "fl1" }], ...o }));
const sizeParam = (family, size) => ({ family, [`size_${family.replace(/-/g, "_")}`]: size });

test("frame library: every size of every family is a section that can be swept; metric and inch sections have their handbook areas", async () => {
  const k = await boot();
  // the library's own functions (kernel/ops/frame.ts), bundled apart: they take the kernel they are given
  const fb = esbuild.buildSync({ entryPoints: [path.join(server, "web", "domains", "mechanical", "kernel", "ops", "frame.ts")], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" });
  const FM = { exports: {} }; new Function("module", "exports", "require", fb.outputFiles[0].text)(FM, FM.exports, require);
  const made = [];
  const keep = (x) => { made.push(x); return x; };
  const area = (f) => { const g = new k.oc.GProp_GProps(); k.oc.BRepGProp.SurfaceProperties(f, g, false, false); const v = g.Mass(); g.delete(); return v; };
  const frame = K.FEATURES.find((f) => f.type === "frame");
  const families = frame.schema.find((f) => f.key === "family").options.map((o) => o.value).filter((v) => v !== "custom");
  assert.deepEqual(families, ["square-tube", "rect-tube", "round-tube", "angle", "channel", "i-beam", "t-slot", "flat-bar", "round-bar", "square-bar"]);
  let count = 0;
  const areas = {};
  for (const family of families) {
    const sizes = frame.schema.find((f) => f.key === `size_${family.replace(/-/g, "_")}`).options.map((o) => o.value);
    assert.ok(sizes.length >= 7, `${family}: ${sizes.length}`);
    for (const size of sizes) {
      const face = FM.exports.profileFace(k, FM.exports.profileDef(family, size), keep);
      const a = area(face);
      assert.ok(a > 1, `${family} ${size}: ${a}`);
      areas[`${family}:${size}`] = a;
      count++;
    }
  }
  assert.ok(count >= 150, String(count));
  // sharp-cornered sections against the handbook (cm² → mm²): within the root radii a rolled section has
  const close = (id, book, tol) => assert.ok(Math.abs(areas[id] - book) / book < tol, `${id}: ${areas[id]} vs ${book}`);
  near(areas["square-tube:40x40x3"], 40 * 40 - 34 * 34, 1e-9);
  near(areas["round-tube:48.3x3.6"], Math.PI * (24.15 ** 2 - 20.55 ** 2), 1e-6);
  close("i-beam:IPE200", 2848, 0.06); close("i-beam:HEB200", 7808, 0.04); close("channel:UPN100", 1350, 0.06);
  close("i-beam:W8x18", 5.26 * 645.16, 0.04); close("channel:C6x8.2", 2.39 * 645.16, 0.06); close("angle:L2x2x1/4", 0.944 * 645.16, 0.03);
  near(areas["square-tube:HSS2x2x1/4"], 25.4 * 25.4 * (4 - 2.25), 1e-6);
  near(areas["round-tube:Pipe2SCH40"], Math.PI * 25.4 * 25.4 * ((2.375 / 2) ** 2 - (2.375 / 2 - 0.154) ** 2), 1e-3);
  // the double T-slot sections: twice the single one's slots on the long sides, one web between the two bores
  assert.ok(areas["t-slot:40x80"] > 1.9 * areas["t-slot:40"] && areas["t-slot:40x80"] < 2.4 * areas["t-slot:40"], `${areas["t-slot:40x80"]} vs ${areas["t-slot:40"]}`);
  for (const o of made) { try { o.delete(); } catch (e) { /* gone */ } }
  // and swept: an inch tube, an HEB beam and a 45 series extrusion along an L, mitred
  for (const [family, size, label] of [["square-tube", "HSS2x2x1/8", "HSS 2×2×1/8"], ["i-beam", "HEB120", "I-beam HEB120"], ["t-slot", "45x90", "T-slot 45×90 series"], ["flat-bar", "40x5", "Flat bar 40×5"], ["round-bar", "20", "Round bar 20"]]) {
    const { k: kk, engine, r } = await run([Lpath(), frameOn(sizeParam(family, size))]);
    allOk(r);
    assert.equal(bodies(engine).length, 2, family);
    for (const b of bodies(engine)) assert.equal(kk.solids(b.shape).length, 1, `${family} ${size}`);
    assert.equal(Object.values(frameItems(engine))[0].label, label);
    // mitred at the corner on the path: the two members together are the section swept along the path's 500 mm
    near(bodies(engine).reduce((v, b) => v + kk.volume(b.shape), 0), areas[`${family}:${size}`] * 500, 1e-6);
  }
});

test("frame: a custom profile from a sketch, centred on its box or placed by the sketch's origin", async () => {
  // a 30 × 20 box section with a 2 wall, drawn off to one side of the sketch's origin
  const prof = sketch("pf", { ...rect(10, 5, 40, 25, "o"), ...rect(12, 7, 38, 23, "i") }, front);
  // (the inner outline is the hole of the outer one: the sketch has one region, the wall)
  let { k, engine, r } = await run([prof, sketch("fs", polyline([[0, 0], [300, 0]], "f"), top), frameOn({ family: "custom", profileSketch: { sketch: "pf", regions: null } })]);
  allOk(r);
  near(k.volume(bodies(engine)[0].shape), (600 - 26 * 16) * 300, 1e-6);
  assert.equal(k.solids(bodies(engine)[0].shape).length, 1);
  let bb = r.bodies[0].mesh.bbox;
  // centred on the path: the section's box is 30 × 20 about the line y = 0, z = 0 (which way round depends on the path's frame)
  near(bb[1] + bb[4], 0, 1e-6); near(bb[2] + bb[5], 0, 1e-6);
  near((bb[4] - bb[1]) * (bb[5] - bb[2]), 600, 1e-6);
  const item = Object.values(frameItems(engine))[0];
  near(item.length, 300); near(item.half[0] * item.half[1], 150, 1e-9);
  // placed by the sketch's origin: the box is off the path by where it was drawn (its centre 25, 15 from the origin)
  ({ k, engine, r } = await run([prof, sketch("fs", polyline([[0, 0], [300, 0]], "f"), top), frameOn({ family: "custom", profileSketch: { sketch: "pf", regions: null }, align: "origin" })]));
  allOk(r);
  bb = r.bodies[0].mesh.bbox;
  const off = [Math.abs(bb[1] + bb[4]) / 2, Math.abs(bb[2] + bb[5]) / 2].sort((a, b) => a - b);
  near(off[0], 15, 1e-6); near(off[1], 25, 1e-6);
  // two regions apart are not one profile
  ({ r } = await run([sketch("pf", { ...rect(0, 0, 10, 10, "o"), ...rect(20, 0, 30, 10, "i") }, front), sketch("fs", polyline([[0, 0], [300, 0]], "f"), top), frameOn({ family: "custom", profileSketch: { sketch: "pf", regions: null } })]));
  assert.match(r.features[2].message, /regions must touch/);
});

test("frame: a coped corner: a round tube cut to the saddle that fits the tube it meets", async () => {
  const R = 24.15, ri = 20.55;
  const { k, engine, r } = await run([Lpath(), frameOn({ ...sizeParam("round-tube", "48.3x3.6"), corner: "cope" })]);
  allOk(r);
  const [through, coped] = bodies(engine);
  // the first runs through, past the corner by the other's radius
  near(k.volume(through.shape), Math.PI * (R * R - ri * ri) * (300 + R), 1e-6);
  // the second: a tube from the corner, less what of it lies inside the first one's outside cylinder.  Of two
  // cylinders that cross square, radii a ≤ R, the common part on one side is ∫ 2·√(a²−z²)·√(R²−z²) dz over −a…a
  const common = (a) => { const N = 20000; let s = 0; for (let i = 0; i <= N; i++) { const th = -Math.PI / 2 + (Math.PI * i) / N, z = a * Math.sin(th), w = i === 0 || i === N ? 1 : i % 2 ? 4 : 2; s += w * 2 * a * Math.cos(th) * Math.sqrt(Math.max(0, R * R - z * z)) * a * Math.cos(th); } return (s * Math.PI) / N / 3; };
  near(common(R), (8 * R ** 3) / 3, 1e-6);
  const want = Math.PI * (R * R - ri * ri) * 200 - (common(R) - common(ri));
  near(k.volume(coped.shape), want, 5e-5);
  assert.equal(k.solids(coped.shape).length, 1);
  // nothing of the coped tube is inside the through tube's outside, and they touch
  const items = frameItems(engine);
  assert.deepEqual(items[coped.id].ends, ["cope", "square"]);
  assert.deepEqual(items[through.id].ends, ["square", "square"]);
  // its length in the cut list is to the saddle's longest points: the tube's whole 200 (the saddle's horns reach the first tube's axis plane)
  near(items[coped.id].length, 200, 1e-6);
  // flipped: the later member runs through and the first is coped
  const flipped = await run([Lpath(), frameOn({ ...sizeParam("round-tube", "48.3x3.6"), corner: "cope", flipCorner: true })]);
  allOk(flipped.r);
  assert.deepEqual(frameItems(flipped.engine)[bodies(flipped.engine)[0].id].ends, ["square", "cope"]);
  near(flipped.k.volume(bodies(flipped.engine)[1].shape), Math.PI * (R * R - ri * ri) * (200 + R), 1e-6);
  // a square tube coped to a square tube is a butt joint: the same volume as butted
  const sq = await run([Lpath(), frameOn({ corner: "cope" })]), bt = await run([Lpath(), frameOn({ corner: "butt" })]);
  allOk(sq.r);
  near(bodies(sq.engine).reduce((v, b) => v + sq.k.volume(b.shape), 0), bodies(bt.engine).reduce((v, b) => v + bt.k.volume(b.shape), 0), 1e-6);
  // Trim to a part marks that end coped too
  const tr = await run([Lpath(), frameOn({ ...sizeParam("round-tube", "48.3x3.6"), corner: "none" }), sketch("blk", rect(280, 150, 320, 260, "k"), top), extrude("cutter", "blk", { depth: 60, endType: "symmetric" }),
    feature("tr", "frame-trim", { ...dflt("frame-trim"), members: ["fr.m2"].map((x) => bodies(sq.engine)[1].id), tools: ["cutter"] })]);
  allOk(tr.r);
  assert.deepEqual(frameItems(tr.engine)[bodies(tr.engine)[1].id].ends, ["square", "cope"]);
});

test("gusset shapes and positions, end cap offsets, and the cut list's masses, tags and totals", async () => {
  const L = [Lpath(), frameOn({ tag: "base" })];
  let { k, engine, r } = await run(L);
  const ids = bodies(engine).map((b) => b.id);
  const endFace = (id) => { const b = bodies(engine).find((x) => x.id === id), f = b.topo.faces.find((x) => /:(start|end)$/.test(x.name) && Math.abs(k.faceFrame(x.shape).normal[2]) < 0.5 && (Math.abs(k.centre(x.shape, "face")[0]) < 1e-6 || Math.abs(k.centre(x.shape, "face")[1] - 200) < 1e-6)); return { kind: "face", body: id, name: f.name }; };
  const feats = [
    ...L,
    // a rectangular plate 60 along the first member and 40 along the second, its outer corner chamfered 10, flush with the tubes' front
    feature("gu", "frame-gusset", { ...dflt("frame-gusset"), members: ids, shape: "rectangle", length: 60, lengthB: 40, thickness: 4, chamfer: 10, position: "front", tag: "plates" }),
    // a cap 3 larger than the tube all round, and a plug with 0.5 clearance in the other tube
    feature("ec", "frame-end-cap", { ...dflt("frame-end-cap"), faces: [endFace(ids[0])], thickness: 3, offset: 3 }),
    feature("ei", "frame-end-cap", { ...dflt("frame-end-cap"), faces: [endFace(ids[1])], capType: "internal", thickness: 5, inset: 2, offset: 0.5 }),
    feature("cl", "frame-cut-list", { ...dflt("frame-cut-list") }),
  ];
  ({ k, engine, r } = await run(feats));
  allOk(r);
  const body = (id) => { const b = bodies(engine).find((x) => x.id === id || x.id.startsWith(id + ".") || x.id.startsWith(id + ":") || x.createdBy === id); assert.ok(b, `${id}: ${bodies(engine).map((x) => x.id).join(" ")}; ${statuses(r).join(" ")}`); return b; };
  near(k.volume(body("gu").shape), (60 * 40 - 50) * 4, 1e-6);
  // flush with the front: the plate's far face is the tubes' side face (z = 10 or z = -10)
  const gz = r.bodies.find((b) => b.id === body("gu").id).mesh.bbox;
  assert.ok(Math.abs(gz[5] - 10) < 1e-6 || Math.abs(gz[2] + 10) < 1e-6, `${gz[2]}..${gz[5]}`);
  near(gz[5] - gz[2], 4, 1e-6);
  near(k.volume(body("ec").shape), 26 * 26 * 3, 1e-6);
  near(k.volume(body("ei").shape), 15 * 15 * 5, 1e-6);
  // (the CSV is the rows under one heading line; with `totals` it ends with a line of totals)
  assert.equal((await service(k, engine, "frame-cut-list", { csv: true })).tables[0].csv.trim().split("\n").length, 6);
  const out = await service(k, engine, "frame-cut-list", { csv: true, totals: true });
  const t = out.tables[0];
  assert.deepEqual(t.rows.map((x) => [x.kind, x.tag]), [["member", "base"], ["member", "base"], ["gusset", "plates"], ["end cap", ""], ["end cap", ""]]);
  // masses from the parts' own volumes: steel at 7.85 g/cm³
  for (const row of t.rows) near(row.totalMass, row.qty * row.mass, 1e-9);
  near(t.rows[2].mass, (60 * 40 - 50) * 4 * 7.85e-6, 1e-3);
  near(t.totals.length, 310 + 210, 1e-9);
  near(t.totals.mass, bodies(engine).reduce((m, b) => m + k.volume(b.shape) * 7.85e-6, 0), 2e-3);
  assert.equal(t.totals.parts, 5); assert.equal(t.totals.members, 2);
  assert.deepEqual(t.stock.map((x) => [x.description, x.tag, x.qty, x.length]), [["Square tube 20×20×2", "base", 2, 520]]);
  const lines = t.csv.trim().split("\n");
  assert.equal(lines[0], "Item,Qty,Description,Type,Length (mm),Angle 1 (deg),Angle 2 (deg),Parts,End 1,End 2,Mass each (kg),Total length (mm),Total mass (kg),Tag");
  assert.match(lines[1], /^1,1,Square tube 20×20×2,member,310,0,45,.*,square,mitre,0\.339,310,0\.339,base$/);
  assert.match(lines[lines.length - 1], /^Total,5,2 members,,,,,,,,,520,[\d.]+,$/);
  // only one tag; and aluminium weighs less
  ({ k, engine, r } = await run([...feats.slice(0, -1), feature("cl", "frame-cut-list", { ...dflt("frame-cut-list"), tags: "plates" })]));
  allOk(r);
  assert.deepEqual((await service(k, engine, "frame-cut-list", {})).tables[0].rows.map((x) => x.kind), ["gusset"]);
  ({ r } = await run([...feats.slice(0, -1), feature("cl", "frame-cut-list", { ...dflt("frame-cut-list"), tags: "nope" })]));
  assert.match(r.features.find((f) => f.id === "cl").message, /No frame part has the tag "nope"\. The tags in use: base, plates/);
  ({ k, engine, r } = await run([Lpath(), frameOn({ material: "aluminium" }), feature("cl", "frame-cut-list", { ...dflt("frame-cut-list") })]));
  near((await service(k, engine, "frame-cut-list", {})).tables[0].rows[0].mass, 0.339 * 2.7 / 7.85, 2e-3);
});

test("an edit in the bend table writes a row of a Sheet metal table, adding the feature when there is none (ui/bend-table.ts)", () => {
  const { load } = require("./cad-load");
  const B = load("domains/mechanical/ui/bend-table.ts");
  const D = load("shared/itemdoc/itemdoc.ts"), F = load("domains/mechanical/document/format.ts");
  // rows: a radius, then a K-factor; rip clears both; bend again leaves nothing, and the row goes
  let rows = B.patchRows([], "fl.b1", { radius: 2 });
  assert.deepEqual(rows, [{ bend: "fl.b1", radius: 2 }]);
  rows = B.patchRows(rows, "fl.b1", { kFactor: 0.4 });
  assert.deepEqual(rows, [{ bend: "fl.b1", radius: 2, kFactor: 0.4 }]);
  rows = B.patchRows(rows, "fl.b1", { joint: "rip", close: false });
  assert.deepEqual(rows, [{ bend: "fl.b1", joint: "rip", close: false }]);
  assert.deepEqual(B.patchRows(rows, "fl.b1", { joint: null, close: null }), []);
  assert.equal(B.bendFeature("fl.b12"), "fl");
  assert.ok(B.nameOfBend("sm:fl.b1:in", "fl.b1") && !B.nameOfBend("sm:fl.b11:in", "fl.b1"));

  const item = (id, featureType, order, params = {}) => ({ id, type: "feature", featureType, name: id, order, params });
  const docOf = (features) => { const d = D.parseItemDoc(F.newPartStudioText(), F.PART_STUDIO_KIND); for (const f of features) d.items.set(f.id, f); return d; };
  // no table: one is added after the last sheet metal feature, before Finish
  let doc = docOf([item("sk", "sketch", "a"), item("sm", "sm-model", "b"), item("fl", "sm-flange", "c"), item("fin", "sm-finish", "d"), item("ex", "extrude", "e")]);
  let c = B.bendRowChanges(doc, "fl.b1", { radius: 3 }, () => "t1");
  assert.equal(c.length, 1); assert.equal(c[0].kind, "ADDED");
  assert.equal(c[0].item.featureType, "sm-table"); assert.equal(c[0].item.name, "Sheet metal table 1");
  assert.deepEqual(c[0].item.params.rows, [{ bend: "fl.b1", radius: 3 }]);
  assert.ok(c[0].item.order > "c" && c[0].item.order < "d", c[0].item.order);
  // a table after the flange takes the row; a second row for the same bend changes it
  doc = docOf([item("sm", "sm-model", "b"), item("fl", "sm-flange", "c"), item("t", "sm-table", "c5", { models: [], rows: [{ bend: "fl.b1", radius: 3 }], table: "" })]);
  c = B.bendRowChanges(doc, "fl.b1", { kFactor: 0.3 });
  assert.equal(c[0].kind, "MODIFIED");
  c = B.bendRowChanges(doc, "fl.b2", { joint: "rip" });
  assert.equal(c[0].id, "t");
  // a table above the feature that made the bend cannot hold its row: a new one comes
  doc = docOf([item("sm", "sm-model", "b"), item("t", "sm-table", "b5", { models: [], rows: [], table: "" }), item("fl", "sm-flange", "c")]);
  c = B.bendRowChanges(doc, "fl.b1", { radius: 1 }, () => "t2");
  assert.equal(c[0].kind, "ADDED"); assert.equal(c[0].id, "t2");
  assert.equal(B.rowFor([item("t", "sm-table", "x", { rows: [{ bend: "fl.b1", radius: 1 }] })], "fl.b1").row.radius, 1);
});
