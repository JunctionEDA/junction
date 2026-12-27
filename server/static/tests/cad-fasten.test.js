// Node test for the fastener stack (assembly/model/fasten.ts and the `fasten` edit, assembly/mcp/fasten.ts), on the
// real kernel: two 5 mm plates with ⌀3.4 holes are measured, an M3 screw with washers and nut is chosen, inserted
// and mated at every like hole, coaxial and without overlap; a tapped blind hole takes a screw alone; a
// counterbore seats the head; parts with no hole are offered matching Hole features.
// Run: node server/static/tests/cad-fasten.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");
const K = load("domains/mechanical/kernel/index.ts");
const D = load("shared/itemdoc/itemdoc.ts");
const F = load("domains/assembly/document/format.ts");
const A = load("domains/assembly/mcp/model.ts");
const FA = load("domains/assembly/model/fasten.ts");
const FM = load("domains/assembly/mcp/fasten.ts");
const T = load("domains/assembly/core/transform.ts");
const E = load("domains/assembly/document/edits.ts");
const S = load("domains/mechanical/mcp/select.ts");
const MATES = load("domains/assembly/generated/mates.ts").MATES;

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
const circles = (list, p) => Object.fromEntries(list.flatMap(([x, y, r], i) => [[`${p}c${i}`, { type: "point", x, y }], [`${p}o${i}`, { type: "circle", center: `${p}c${i}`, r }]]));
const sketch = (id, entities, plane = { kind: "plane", plane: "top" }) => ({ id, type: "sketch", name: id, suppressed: false, params: { plane, sketch: { version: 1, entities, constraints: {} } } });
const extrude = (id, sk, depth, o = {}) => ({ id, type: "extrude", name: id, suppressed: false, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth, flip: false, targets: [], ...o } });
async function build(features, id) {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const r = await engine.regenerate(features, features.length);
  const bad = r.features.filter((f) => f.status === "error");
  assert.deepEqual(bad.map((f) => `${f.id}: ${f.message}`), [], "the part builds");
  const b = r.bodies.find((x) => x.id === id) || r.bodies[0];
  const out = { id: b.id, mesh: b.mesh, volume: k.volume(engine.state.bodies.find((x) => x.id === b.id).shape) };
  engine.dispose();
  return out;
}
const HOLES = [[5, 5], [35, 5], [35, 25], [5, 25]];
const near = (a, b, eps = 1e-3, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} is not ${b}`);

// hardware as the catalogue draws it (server/src/models3d/standard.rs): a screw's seat at the origin with the shank
// along -Z and the head above; a washer and a nut from z = 0 up; the nut's bore is the nominal diameter
const RINGS = {};   // what each piece is, for the overlap check: [inner radius, outer radius, z0, z1] in its own space
async function screw(d, dk, k, len) {
  RINGS[`screw${len}`] = [[0, dk / 2, 0, k], [0, d / 2, -len, 0]];
  return build([sketch("h", circles([[0, 0, dk / 2]], "h")), extrude("screw", "h", k), sketch("s", circles([[0, 0, d / 2]], "s")), extrude("shank", "s", len, { operation: "add", flip: true })], "screw");
}
async function ring(name, ri, ro, h) {
  RINGS[name] = [[ri, ro, 0, h]];
  return build([sketch("o", { ...circles([[0, 0, ro]], "o"), ...circles([[0, 0, ri]], "i") }), extrude(name, "o", h)], name);
}
let made;
async function parts() {
  if (made) return made;
  const plate = await build([sketch("s1", { ...rect(0, 0, 40, 30, "r"), ...circles(HOLES.map(([x, y]) => [x, y, 1.7]), "h") }), extrude("plate", "s1", 5)], "plate");
  // a plate 8 thick with ⌀3.4 holes counterbored ⌀6.5 x 3.4 from the top (drawn from z = -4.6 to 3.4)
  const cb = await build([sketch("s1", { ...rect(0, 0, 40, 30, "r"), ...circles(HOLES.map(([x, y]) => [x, y, 1.7]), "h") }), extrude("cb", "s1", 4.6, { flip: true }), sketch("s2", { ...rect(0, 0, 40, 30, "q"), ...circles(HOLES.map(([x, y]) => [x, y, 3.25]), "k") }), extrude("up", "s2", 3.4, { operation: "add" })], "cb");
  const solid = await build([sketch("s1", rect(0, 0, 40, 30, "r")), extrude("solid", "s1", 5)], "solid");
  made = {
    plate, cb, solid,
    screw12: await screw(3, 5.5, 3, 12), screw16: await screw(3, 5.5, 3, 16), screw10: await screw(3, 5.5, 3, 10), screw8: await screw(3, 5.5, 3, 8),
    washer: await ring("washer", 1.6, 3.5, 0.5), nut: await ring("nut", 1.5, 2.75, 2.4),
  };
  RINGS.washer = [[1.6, 3.5, 0, 0.5]]; RINGS.nut = [[1.5, 2.75, 0, 2.4]];
  return made;
}
const newDoc = () => D.parseItemDoc(F.newAssemblyText(), F.ASSEMBLY_KIND);
function world(m) {
  const geo = {
    pieces(source) { const x = m[source.docId]; return x && x.mesh ? { status: "ready", pieces: [{ id: x.id, name: x.id, mesh: x.mesh, local: null }] } : { status: "error", message: "no such studio", pieces: [] }; },
    assembly: () => null, studio: () => null,
  };
  return geo;
}
/** What the server's standard-parts search is to the host, for the test: "M3x12 socket head" and so on. */
function standard(text) {
  const s = /^M3x(\d+) socket head$/.exec(text);
  if (s) return { source: { kind: "part", docId: `screw${s[1]}`, body: "screw" }, name: text };
  if (text === "M3 washer") return { source: { kind: "part", docId: "washer", body: "washer" }, name: text };
  if (text === "M3 hex nut") return { source: { kind: "part", docId: "nut", body: "nut" }, name: text };
  return null;
}
function edit(doc, geo, list) {
  const inserts = new Map();
  list.forEach((e, n) => { if (e.op === "insert") { const o = e.part ? { source: { kind: "part", docId: e.part, body: e.part }, name: e.name || e.part } : standard(e.standard); assert.ok(o, `the catalogue has ${e.standard}`); inserts.set(n, { offers: [o] }); } });
  const plan = A.planAssemblyEdits(doc, list, { defs: MATES, geo, inserts });
  assert.deepEqual(plan.problems, [], "the edits are taken");
  D.applyChanges(doc, plan.changes);
  return plan;
}
/** Every instance's solid as rings about a vertical axis, in the assembly: [x, y, inner, outer, z0, z1]. */
function ringsOf(doc) {
  const out = [];
  for (const i of F.instancesOf(doc)) {
    const rings = RINGS[i.source.docId]; if (!rings) continue;
    const t = F.transformOf(i), o = T.apply(t, [0, 0, 0]), z = [t[2], t[6], t[10]];
    near(Math.abs(z[2]), 1, 1e-6, `${i.name} stands along the hole`);
    for (const [ri, ro, a, b] of rings) out.push({ name: i.name, what: i.source.docId, x: o[0], y: o[1], ri, ro, z0: Math.min(o[2] + z[2] * a, o[2] + z[2] * b), z1: Math.max(o[2] + z[2] * a, o[2] + z[2] * b) });
  }
  return out;
}
/** The volume two ring solids share (coaxial ones; rings on different axes here are far apart). */
function shared(a, b) {
  if (Math.hypot(a.x - b.x, a.y - b.y) > 1e-6) return Math.hypot(a.x - b.x, a.y - b.y) < a.ro + b.ro ? Infinity : 0;
  const h = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0), ro = Math.min(a.ro, b.ro), ri = Math.max(a.ri, b.ri);
  return h > 1e-6 && ro > ri + 1e-6 ? Math.PI * (ro * ro - ri * ri) * h : 0;
}
function noOverlap(doc, plates) {
  const rings = ringsOf(doc);
  // the plates round each hole: a ring from the bore out
  for (const [x, y] of HOLES) for (const p of plates) rings.push({ name: p.name, what: "plate", x, y, ri: p.bore, ro: p.ro || 4, z0: p.z0, z1: p.z1 });
  let worst = 0;
  for (let i = 0; i < rings.length; i++) for (let j = i + 1; j < rings.length; j++) {
    if (rings[i].name === rings[j].name) continue;
    const v = shared(rings[i], rings[j]);
    assert.ok(v < 1e-6, `${rings[i].name} and ${rings[j].name} overlap by ${v} mm3`);
    worst = Math.max(worst, v);
  }
  return rings;
}

/** two 40 × 30 × 5 plates, one on the other, four ⌀3.4 holes through both */
async function twoPlates() {
  const m = await parts(), doc = newDoc(), geo = world(m);
  edit(doc, geo, [{ op: "insert", part: "plate", name: "Base", fixed: true }, { op: "insert", part: "plate", name: "Cover", at: [0, 0, 5], fixed: true }]);
  return { m, doc, geo };
}
const PLATES = [{ name: "Base", bore: 1.7, z0: 0, z1: 5 }, { name: "Cover", bore: 1.7, z0: 5, z1: 10 }];

test("the stack of two 5 mm plates with ⌀3.4 holes is measured, and an M3 screw, washers and nut are chosen", async () => {
  const { doc, geo } = await twoPlates();
  const fp = FM.fastenParts(doc, geo);
  assert.equal(fp.length, 2);
  const got = FA.measureStack(fp, { point: [5, 5, 12], direction: [0, 0, -1] });
  assert.ok(got.stack, got.why);
  const s = got.stack;
  assert.deepEqual(s.layers.map((l) => l.name), ["Cover", "Base"]);
  s.layers.forEach((l) => { near(l.diameter, 3.4, 1e-3, "bore"); assert.equal(l.blind, false); });
  near(s.origin[2], 10, 1e-6); near(s.origin[0], 5, 1e-6); near(s.length, 10, 1e-6, "grip");
  assert.deepEqual(s.into.map((v) => Math.round(v)), [0, 0, -1]);
  assert.equal(s.occupied, false);
  assert.equal(FA.sizeForHole(3.4).hw.size, "M3"); assert.match(FA.sizeForHole(3.4).fit, /normal/);
  assert.equal(FA.sizeForHole(4.5).hw.size, "M4"); assert.equal(FA.sizeForTapDrill(2.5).size, "M3");
  // by rule: through the washers and all of the nut, 10 + 0.5 + 0.5 + 2.4 = 13.4, and screws are stocked 12 then 16
  const p = FA.proposeFastener(s).proposal;
  assert.equal(p.size, "M3"); assert.equal(p.screw, "M3x16 socket head"); assert.equal(p.washer, "M3 washer"); assert.equal(p.nut, "M3 hex nut"); assert.equal(p.nut_washer, "M3 washer");
  near(p.grip, 10, 1e-6); near(p.protrusion, 16 - 13.4, 1e-6, "past the nut"); assert.equal(p.tapped, false);
  // asked for 12: it holds 1.5 of the nut's 2.4 mm, and says so
  const q = FA.proposeFastener(s, { length: 12 }).proposal;
  assert.equal(q.screw, "M3x12 socket head"); near(q.engagement, 1, 1e-6, "nut engagement"); assert.match(q.notes.join(" "), /nut/);
  // without the washer under the nut a 12 reaches through nearly all of it; without both, 12 is the rule's own choice
  assert.equal(FA.proposeFastener(s, { nut_washer: false, washer: false }).proposal.screw, "M3x16 socket head");
  assert.match(FA.proposeFastener(s, { nut: false }).proposal.notes.join(" "), /nothing holds/, "a clearance hole with no nut holds nothing");
  // the other three holes are like this one
  const like = FA.likeStacks(fp, s);
  assert.equal(like.length, 3);
  assert.deepEqual(like.map((x) => [Math.round(x.origin[0]), Math.round(x.origin[1])]).sort(), [[35, 25], [35, 5], [5, 25]].sort());
});

test("fasten puts an M3x12 screw, washers and nut into all four holes, coaxial, seated and without overlap", async () => {
  const { doc, geo } = await twoPlates();
  const x = FM.expandOne({ op: "fasten", hole: { instance: "Cover", face: { hole: true, nearest: [5, 5, 8] } }, near: [5, 5, 20], length: 12 }, { doc, geo }, "f1_");
  assert.equal(x.problem, undefined);
  assert.equal(x.report.screw, "M3x12 socket head"); assert.equal(x.report.holes, 4); assert.equal(x.report.grip_mm, 10);
  assert.deepEqual(x.report.stack.map((l) => [l.instance, l.hole_mm]), [["Cover", 3.4], ["Base", 3.4]]);
  assert.equal(x.edits.filter((e) => e.op === "insert").length, 16); assert.equal(x.edits.filter((e) => e.op === "mate").length, 16);
  edit(doc, geo, x.edits);
  const read = A.assemblyJson(doc, MATES, geo);
  assert.equal(read.solve.ok, true, JSON.stringify(read.solve));
  assert.equal(read.solve.freedoms, 0);
  const rings = noOverlap(doc, PLATES);
  for (const [hx, hy] of HOLES) {
    const here = rings.filter((r) => r.what !== "plate" && Math.hypot(r.x - hx, r.y - hy) < 1e-4);
    const of = (what, n = 0) => here.filter((r) => r.what === what)[n];
    assert.equal(here.filter((r) => r.what === "screw12").length, 2, "one screw (head and shank) on this axis");
    const washers = here.filter((r) => r.what === "washer").sort((a, b) => b.z0 - a.z0);
    assert.equal(washers.length, 2);
    near(washers[0].z0, 10, 1e-4, "the washer lies on the cover"); near(washers[0].z1, 10.5, 1e-4);
    const head = here.find((r) => r.what === "screw12" && r.ro > 2), shank = here.find((r) => r.what === "screw12" && r.ro < 2);
    near(head.z0, 10.5, 1e-4, "the head sits on the washer"); near(shank.z0, -1.5, 1e-4, "the screw's end");
    near(washers[1].z1, 0, 1e-4, "the washer under the base"); near(washers[1].z0, -0.5, 1e-4);
    const nut = of("nut"); near(nut.z1, -0.5, 1e-4, "the nut is up against its washer"); near(nut.z0, -2.9, 1e-4);
  }
  // by rule (no length given) the screw is the M3x16, which comes out past the nut
  const again = await twoPlates();
  const y = FM.expandOne({ op: "fasten", at: [35, 25, 0], direction: [0, 0, -1] }, { doc: again.doc, geo: again.geo }, "f1_");
  assert.equal(y.problem, undefined); assert.equal(y.report.screw, "M3x16 socket head"); near(y.report.past_the_nut_mm, 2.6, 1e-6);
  edit(again.doc, again.geo, y.edits);
  assert.equal(A.assemblyJson(again.doc, MATES, again.geo).solve.ok, true);
  const r2 = noOverlap(again.doc, PLATES);
  near(Math.min(...r2.filter((r) => r.what === "screw16").map((r) => r.z0)), 10.5 - 16, 1e-4, "the M3x16's end");
  // the hole is taken now
  const z = FM.expandOne({ op: "fasten", at: [35, 25, 0], direction: [0, 0, -1] }, { doc: again.doc, geo: again.geo }, "f2_");
  assert.match(z.problem, /already/);
});

test("the head goes where it is asked: from below, only this hole, and upside down plates", async () => {
  const { doc, geo } = await twoPlates();
  const x = FM.expandOne({ op: "fasten", hole: { instance: "Base", edge: { type: "circle", nearest: [35, 5, 0] } }, all: false, length: 12 }, { doc, geo }, "f1_");
  assert.equal(x.problem, undefined);
  assert.equal(x.report.holes, 1); assert.deepEqual(x.report.stack.map((l) => l.instance), ["Base", "Cover"]);
  edit(doc, geo, x.edits);
  assert.equal(A.assemblyJson(doc, MATES, geo).solve.ok, true);
  const rings = noOverlap(doc, PLATES).filter((r) => r.what !== "plate");
  rings.forEach((r) => near(Math.hypot(r.x - 35, r.y - 5), 0, 1e-4, "on the hole's axis"));
  const head = rings.find((r) => r.what === "screw12" && r.ro > 2);
  near(head.z1, -0.5, 1e-4, "the head is under the base, on its washer");
  near(rings.find((r) => r.what === "nut").z0, 10.5, 1e-4, "the nut is on top");
});

test("a counterbore seats a socket head with no washer; a hole with no parts through it is refused with the Hole features to add", async () => {
  const m = await parts();
  {
    const doc = newDoc(), geo = world(m);
    edit(doc, geo, [{ op: "insert", part: "plate", name: "Base", fixed: true }, { op: "insert", part: "cb", name: "Top", at: [0, 0, 9.6], fixed: true }]);
    near(m.cb.volume, 40 * 30 * 8 - 4 * Math.PI * (1.7 * 1.7 * 4.6 + 3.25 * 3.25 * 3.4), 0.2, "the counterbored plate");
    const got = FA.measureStack(FM.fastenParts(doc, geo), { point: [5, 5, 13], direction: [0, 0, -1] });
    assert.ok(got.stack, got.why);
    const s = got.stack;
    assert.ok(s.layers[0].cbore, "the counterbore is seen"); near(s.layers[0].cbore.diameter, 6.5, 1e-3); near(s.layers[0].cbore.depth, 3.4, 1e-3);
    near(s.seat, 3.4, 1e-3);
    const p = FA.proposeFastener(s).proposal;
    assert.equal(p.head, "socket"); assert.equal(p.washer, null);
    // grip 13 - 3.4 = 9.6, + washer 0.5 + nut 2.4 = 12.5: M3x16
    near(p.grip, 9.6, 1e-3); assert.equal(p.screw, "M3x16 socket head");
    const x = FM.expandOne({ op: "fasten", at: [5, 5, 13] }, { doc, geo }, "f1_");
    assert.equal(x.problem, undefined);
    edit(doc, geo, x.edits);
    assert.equal(A.assemblyJson(doc, MATES, geo).solve.ok, true);
    const rings = noOverlap(doc, [{ name: "Base", bore: 1.7, z0: 0, z1: 5 }, { name: "Top", bore: 1.7, z0: 5, z1: 9.6 }, { name: "Top", bore: 3.25, z0: 9.6, z1: 13 }]);
    const head = rings.find((r) => r.what === "screw16" && r.ro > 2 && Math.hypot(r.x - 5, r.y - 5) < 1e-4);
    near(head.z0, 9.6, 1e-4, "the head sits on the counterbore's floor"); near(head.z1, 12.6, 1e-4, "and is below the surface");
  }
  // two solid plates: nothing to fasten, and the answer offers the holes
  const doc = newDoc(), geo = world(m);
  edit(doc, geo, [{ op: "insert", part: "solid", name: "Base", fixed: true }, { op: "insert", part: "solid", name: "Cover", at: [0, 0, 5], fixed: true }]);
  const fp = FM.fastenParts(doc, geo);
  const offer = FA.offerHoles(fp, [20, 15, 10], [0, 0, -1], "M3");
  assert.deepEqual(offer.offers.map((o) => [o.name, o.fit, o.thickness]), [["Cover", "normal", 5], ["Base", "tapped", 5]]);
  // positions are in each part's own space: the cover's top is its z = 5
  assert.deepEqual(offer.offers[0].at, [20, 15, 5]); assert.deepEqual(offer.offers[1].at, [20, 15, 5]);
  const hole = offer.offers[1].edits[1];
  assert.equal(hole.type, "hole"); assert.equal(hole.params.standard, "M3"); assert.equal(hole.params.fit, "tapped");
  assert.equal(offer.offers[0].edits[0].type, "point");
  assert.deepEqual(FA.offerHoles(fp, [20, 15, 10], [0, 0, -1], "M3", { tapped: false }).offers.map((o) => o.fit), ["normal", "normal"]);
  const x = FM.expandOne({ op: "fasten", at: [20, 15, 10], direction: [0, 0, -1], size: "M3" }, { doc, geo, path: (id) => `/parts/${id}.jpart` }, "f1_");
  assert.match(x.problem, /no hole/); assert.match(x.problem, /cad_edit_features/); assert.match(x.problem, /\/parts\/solid\.jpart/); assert.match(x.problem, /tapped/);
  assert.equal(x.edits.length, 0);
  assert.match(FM.expandOne({ op: "fasten", at: [20, 15, 10] }, { doc, geo }, "f").problem, /size/);
  assert.match(FM.expandOne({ op: "fasten", hole: { instance: "Nobody", face: "x" } }, { doc, geo }, "f").problem, /no instance/);
  assert.match(FM.expandOne({ op: "fasten", at: [1, 2, 3], lenght: 3 }, { doc, geo }, "f").problem, /lenght/);
});

test("the offered Hole features build in the part studio, and the stack they make takes a screw into the tapped hole", async () => {
  const m = await parts(), doc = newDoc(), geo = world(m);
  edit(doc, geo, [{ op: "insert", part: "solid", name: "Base", fixed: true }, { op: "insert", part: "solid", name: "Cover", at: [0, 0, 5], fixed: true }]);
  const offer = FA.offerHoles(FM.fastenParts(doc, geo), [20, 15, 10], [0, 0, -1], "M3");
  const k = await boot();
  const made = {};
  for (const o of offer.offers) {
    const engine = new K.RegenEngine(k, K.FEATURES);
    const base = [sketch("s1", rect(0, 0, 40, 30, "r")), extrude("solid", "s1", 5)];
    const ids = {};
    const add = o.edits.map((e, n) => { const id = `x${n}`; if (e.ref) ids[`$${e.ref}`] = id; return { id, type: e.type, name: e.name, suppressed: false, params: JSON.parse(JSON.stringify(e.params), (key, v) => (typeof v === "string" && ids[v] ? ids[v] : v)) }; });
    const def = K.FEATURES.find((f) => f.type === "hole");
    add[1].params = { ...(def.defaults ? def.defaults() : {}), ...add[1].params };
    const feats = [...base, ...add];
    const r = await engine.regenerate(feats, feats.length);
    assert.deepEqual(r.features.filter((f) => f.status === "error").map((f) => f.message), [], `${o.name}'s hole builds`);
    const body = engine.state.bodies.find((b) => b.id === "solid");
    made[o.name] = { mesh: r.bodies.find((b) => b.id === "solid").mesh, volume: k.volume(body.shape), threads: engine.state.extras["thread-attributes"] };
    engine.dispose();
  }
  near(made.Cover.volume, 40 * 30 * 5 - Math.PI * 1.7 * 1.7 * 5, 0.05, "a ⌀3.4 hole through the cover");
  near(made.Base.volume, 40 * 30 * 5 - Math.PI * 1.25 * 1.25 * 5, 0.05, "a ⌀2.5 tap drill through the base");
  // the two holed parts, stacked: an M3 into the tapped base
  const m2 = { ...m, cover2: { id: "solid", mesh: made.Cover.mesh }, base2: { id: "solid", mesh: made.Base.mesh } };
  const doc2 = newDoc(), geo2 = world(m2);
  const ins = (docId, name, at) => ({ op: "insert", part: docId, name, at, fixed: true });
  const inserts = new Map([[0, { offers: [{ source: { kind: "part", docId: "base2", body: "solid" }, name: "Base" }] }], [1, { offers: [{ source: { kind: "part", docId: "cover2", body: "solid" }, name: "Cover" }] }]]);
  const plan = A.planAssemblyEdits(doc2, [ins("base2", "Base", [0, 0, 0]), ins("cover2", "Cover", [0, 0, 5])], { defs: MATES, geo: geo2, inserts });
  assert.deepEqual(plan.problems, []); D.applyChanges(doc2, plan.changes);
  const x = FM.expandOne({ op: "fasten", at: [20, 15, 7] }, { doc: doc2, geo: geo2 }, "f1_");
  assert.equal(x.problem, undefined);
  assert.equal(x.report.tapped, true); assert.equal(x.report.nut, undefined); assert.equal(x.report.washer, "M3 washer");
  // 5 mm of cover and a washer, then up to 1.5 d = 4.5 of thread in a 5 mm base: M3x10 (4.5 in the thread)
  assert.equal(x.report.screw, "M3x10 socket head"); near(x.report.thread_engagement_mm, 4.5, 1e-6);
  assert.deepEqual(x.report.stack.map((l) => l.hole_mm), [3.4, 2.5]);
  assert.equal(x.edits.filter((e) => e.op === "insert").length, 2);
});

test("several fasten edits of one call are written out in turn, each on the assembly the edits before it leave", async () => {
  const { doc, geo } = await twoPlates();
  const list = [{ op: "rename", instance: "Cover", name: "Lid" }, { op: "fasten", hole: { instance: "Lid", face: { hole: true, nearest: [5, 5, 8] } }, all: false, length: 12 }, { op: "fasten", at: [35, 25, 12], all: false, length: 12 }];
  const stand = async (before) => {
    const copy = { ...doc, head: { ...doc.head }, items: new Map(doc.items) };
    const inserts = new Map();
    before.forEach((e, n) => { if (e.op === "insert") inserts.set(n, { offers: [standard(e.standard)] }); });
    const plan = A.planAssemblyEdits(copy, before, { defs: MATES, geo, inserts });
    if (plan.problems.length) return { doc: copy, geo, problems: plan.problems };
    D.applyChanges(copy, plan.changes);
    return { doc: copy, geo };
  };
  const out = await FM.expandFasten(list, stand);
  assert.deepEqual(out.problems, []);
  assert.equal(out.reports.length, 2);
  assert.equal(out.edits.filter((e) => e.op === "insert").length, 8);
  assert.equal(new Set(out.edits.filter((e) => e.op === "insert").map((e) => e.ref)).size, 8, "the refs of the two are apart");
  edit(doc, geo, out.edits);
  assert.equal(A.assemblyJson(doc, MATES, geo).solve.ok, true);
  noOverlap(doc, [{ name: "Base", bore: 1.7, z0: 0, z1: 5 }, { name: "Lid", bore: 1.7, z0: 5, z1: 10 }]);
  assert.match(FM.fastenPage(), /cad_edit_assembly/);
});

test("the editor's way: the plan's pieces say where each stands and the mate that holds it, without the planner", async () => {
  const { m, doc, geo } = await twoPlates();
  const parts = FM.fastenParts(doc, geo);
  // from below, sideways plates would do as well: here the head is asked on the base's side
  const stack = FA.measureStack(parts, { point: [35, 25, -1], direction: [0, 0, 1] }).stack;
  const proposal = FA.proposeFastener(stack, { length: 12 }).proposal;
  const plan = FA.planFasten(parts, [stack, ...FA.likeStacks(parts, stack)], proposal);
  assert.equal(plan.pieces.length, 16);
  for (const piece of plan.pieces) {
    const src = standard(piece.standard).source, mesh = m[src.docId].mesh;
    const made = E.insertInstances(doc, [{ source: src, name: piece.standard, transform: piece.transform }]);
    D.applyChanges(doc, made.changes);
    const edge = S.pickGeometry(mesh, "edge", { type: "circle", nearest: [0, 0, piece.zl] })[0].name;
    const mate = E.addMate(doc, { mateType: "fastened", name: piece.ref, a: { instance: piece.on.instance, ref: { kind: piece.on.kind, body: piece.on.body, name: piece.on.name }, ...(piece.on.flip ? { flip: true } : {}) }, b: { instance: made.items[0].id, ref: { kind: "edge", body: src.body, name: edge } }, params: { offset: piece.offset, rotation: 0 } });
    D.applyChanges(doc, mate.changes);
  }
  // where the plan stood them is where the mates hold them: nothing overlaps before or after the solve
  const before = noOverlap(doc, PLATES).filter((r) => r.what !== "plate");
  const read = A.assemblyJson(doc, MATES, geo);
  assert.equal(read.solve.ok, true); assert.equal(read.solve.freedoms, 0);
  const solved = A.solveAssembly(doc, MATES, geo);
  const head = before.find((r) => r.what === "screw12" && r.ro > 2 && Math.hypot(r.x - 35, r.y - 25) < 1e-6);
  near(head.z1, -0.5, 1e-6, "the head is under the base's washer"); near(head.z0, -3.5, 1e-6);
  // the mates turn a piece about its axis at most: its origin and its axis stay where the plan stood it
  for (const i of F.instancesOf(doc)) { const t = solved.transforms.get(i.id), was = F.transformOf(i); for (const k of [2, 3, 6, 7, 10, 11]) near(t[k], was[k], 1e-6, `${i.name} stays where the plan stood it`); }
});
