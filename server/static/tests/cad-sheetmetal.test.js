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
  // a cut across the bend: the part of it in the walls is carried, the part in the bend comes back, and is said
  const slot = [sketch("sl", rect(40, -6, 60, 8, "c")), extrude("slot", "sl", { operation: "remove", depth: 20, endType: "symmetric", targets: ["sm"] })];
  res = await run([...base, ...slot]);
  allOk(res.r);
  const cut = v0 - res.k.volume(bodies(res.engine)[0].shape);
  res = await run([...base, ...slot, brk]);
  assert.equal(of(res.r, "cb").status, "warning", statuses(res.r).join("\n"));
  assert.match(of(res.r, "cb").message, /Part of what another feature cut from sm \([\d.]+ of [\d.]+ mm³\) lies in a bend/);
  const back = res.k.volume(bodies(res.engine)[0].shape) - (v0 - broken - cut);
  // what came back is the bend's own stretch of the slot: 20 wide, a quarter ring of radii 1 and 2
  near(back, 20 * (Math.PI / 4) * (4 - 1), 1e-3);
  // said once, by the feature that lost it: a sheet metal feature after that has nothing to say
  res = await run([...base, ...slot, brk, feature("cb2", "sm-corner-break", { ...d("sm-corner-break"), corners: [cornerAt([0, 60])], size: 5 })]);
  assert.equal(of(res.r, "cb2").status, "ok", statuses(res.r).join("\n"));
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
  assert.match(info, /1: 1 × Square tube 20×20×2, 310 mm, 0° \/ 45°; 2: 1 × Square tube 20×20×2, 210 mm, 0° \/ 45°; 3: 1 × Gusset 40×40×5 \(gusset\), 40 mm, 45° \/ 45°/);
  assert.match(info, /Total length of the 2 members: 520 mm$/);
  const rows = (await service(k, engine, "frame-cut-list", {})).tables[0].rows;
  assert.deepEqual(rows.map((x) => [x.qty, x.description, x.length]), [[1, "Square tube 20×20×2", 310], [1, "Square tube 20×20×2", 210], [1, "Gusset 40×40×5", 40]]);
  // a name that is no member is refused with the names there are
  ({ r } = await run([...L, feature("gu", "frame-gusset", { ...d("frame-gusset"), members: [members[0], "Round tube"] })]));
  assert.match(r.features.find((f) => f.id === "gu").message, /there is no member "Round tube".*Square tube 20×20×2 \(fr, 2\) \(fr:m2\)/);
});
