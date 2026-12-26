// Node test for the assembly's model layer with the real kernel: implicit mate connectors inferred from a part's
// tessellation (connectors/infer.ts), the document edits (document/edits.ts), and the path from a document to
// the solver and back (model/problem.ts), including an assembly following a part that is rebuilt.
// Run: node server/static/tests/assembly-model.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");
const K = load("domains/mechanical/kernel/index.ts");
const D = load("shared/itemdoc/itemdoc.ts");
const F = load("domains/assembly/document/format.ts");
const E = load("domains/assembly/document/edits.ts");
const C = load("domains/assembly/connectors/infer.ts");
const P = load("domains/assembly/model/problem.ts");
const M = load("domains/assembly/solver/math.ts");
const G = load("domains/assembly/generated/page.ts");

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
const sketch = (id, entities) => ({ id, type: "sketch", name: id, suppressed: false, params: { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities, constraints: {} } } });
const extrude = (id, sk, depth) => ({ id, type: "extrude", name: id, suppressed: false, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth, flip: false, targets: [] } });
/** a 100 × 60 box with a ⌀6 hole at (10, 10), and a 100 × 60 × 5 lid; `height` is the box's */
async function build(features) { const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES); const r = await engine.regenerate(features, features.length); const out = {}; for (const b of r.bodies) out[b.id] = b.mesh; engine.dispose(); return out; }
const box = (height) => build([sketch("s1", { ...rect(0, 0, 100, 60, "r"), hc: { type: "point", x: 10, y: 10 }, hole: { type: "circle", center: "hc", r: 3 } }), extrude("box", "s1", height)]);
const lid = () => build([sketch("s2", rect(0, 0, 100, 60, "q")), extrude("lid", "s2", 5)]);
const nearV = (a, b, eps = 1e-4, what = "") => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) <= eps, `${what}[${i}] ${v} is not ${b[i]}`));

test("implicit connectors: a flat face, a hole, a circular edge, a straight edge, a vertex", async () => {
  const mesh = (await box(40)).box;
  const top = C.connectorOf(mesh, { kind: "face", name: "box:end:ra" });
  assert.equal(top.surface, "plane"); nearV(top.o, [50, 30, 40]); nearV(top.z, [0, 0, 1]);
  nearV(M.cross(top.x, top.y), top.z, 1e-9, "right-handed");
  const bottom = C.connectorOf(mesh, { kind: "face", name: "box:start:ra" });
  nearV(bottom.z, [0, 0, -1], 1e-6, "the outward normal"); nearV(bottom.o, [50, 30, 0]);
  const hole = C.connectorOf(mesh, { kind: "face", name: "box:side:hole" });
  assert.equal(hole.surface, "cylinder"); assert.ok(Math.abs(hole.radius - 3) < 1e-4, `radius ${hole.radius}`);
  nearV(hole.o, [10, 10, 20]); nearV(hole.z, [0, 0, 1]);
  const rim = C.connectorOf(mesh, { kind: "edge", name: "edge(box:end:ra|box:side:hole)" });
  assert.equal(rim.surface, "circle"); nearV(rim.o, [10, 10, 40]); nearV(rim.z, [0, 0, 1]); assert.ok(Math.abs(rim.radius - 3) < 1e-4);
  const back = C.connectorOf(mesh, { kind: "edge", name: "edge(box:end:ra|box:side:rc)" });
  assert.equal(back.surface, "line"); nearV(back.o, [50, 60, 40]); nearV(back.z, [1, 0, 0]);
  const corner = C.connectorOf(mesh, { kind: "vertex", name: "vertex(box:end:ra|box:side:ra|box:side:rb)" });
  assert.equal(corner.surface, "point"); nearV(corner.o, [100, 0, 40]);
  assert.equal(C.connectorOf(mesh, { kind: "face", name: "no-such-face" }), null);
  assert.equal(C.connectorOf(mesh, { kind: "face", name: "box:end:ra" }), top, "cached per mesh");
  assert.match(C.describeConnector(hole, "face"), /Cylinder ⌀6/);
});

const part = (docId, body) => ({ kind: "part", docId, body });
function assembly() {
  const doc = D.parseItemDoc(F.newAssemblyText(), F.ASSEMBLY_KIND);
  const commit = (changes) => D.applyChanges(doc, changes);
  return { doc, commit };
}

test("edits: insert, names, flags, groups, copies, positions, and a delete that takes the mates with it", () => {
  const { doc, commit } = assembly();
  const ins = E.insertInstances(doc, [{ source: part("d1", "box"), name: "Box" }, { source: part("d2", "lid"), name: "Lid" }, { source: part("d2", "lid"), name: "Lid" }]);
  commit(ins.changes);
  assert.deepEqual(F.instancesOf(doc).map((i) => i.name), ["Box", "Lid", "Lid 2"]);
  const [b, l1, l2] = ins.items.map((i) => i.id);
  commit(E.setFixed(doc, [b], true)); commit(E.setHidden(doc, [l2], true)); commit(E.setSuppressed(doc, [l2], true)); commit(E.renameItem(doc, l1, "  Cover "));
  assert.deepEqual([doc.items.get(b).fixed, doc.items.get(l2).hidden, doc.items.get(l2).suppressed, doc.items.get(l1).name], [true, true, true, "Cover"]);
  commit(E.setHidden(doc, [l2], false));
  assert.equal("hidden" in doc.items.get(l2), false, "a cleared flag is removed, not stored as false");
  const mate = E.addMate(doc, { mateType: "revolute", name: "Hinge", a: { instance: b, ref: { kind: "edge", body: "box", name: "e" } }, b: { instance: l1, ref: { kind: "edge", body: "lid", name: "f" } }, params: {} });
  commit(mate.changes);
  commit(E.updateMate(doc, mate.item.id, { params: { limits: true, angleMin: -90, angleMax: 0 } }));
  assert.equal(F.matesOf(doc)[0].params.angleMin, -90);
  // placements: only what changed is written, and numbers are rounded to a nanometre
  const t = F.IDENTITY.slice(); t[3] = 12.3456789012345; t[0] = 1 - 1e-13;
  const changes = E.setTransforms(doc, new Map([[l1, t], [b, F.IDENTITY]]));
  assert.equal(changes.length, 1); commit(changes);
  assert.deepEqual(doc.items.get(l1).transform.slice(0, 4), [1, 0, 0, 12.345678901]);
  assert.equal(E.setTransforms(doc, new Map([[l1, t]])).length, 0, "the same placement again changes nothing");
  // groups
  const g = E.groupInstances(doc, [l1, l2]); commit(g.changes);
  assert.equal(E.groupsOf(doc)[0].name, "Group 1"); assert.equal(doc.items.get(l2).group, g.group.id);
  // copies in a row
  const copies = E.copyInstances(doc, [l1], 3, [0, 0, 10]); commit(copies.changes);
  assert.deepEqual(copies.items.map((i) => [i.name, i.transform[11]]), [["Cover 2", 10], ["Cover 3", 20], ["Cover 4", 30]]);
  // a named position, then delete the lid: the mate and the saved placement go with it; the group stays
  const pos = E.savePosition(doc, new Map([[l1, t], [l2, F.IDENTITY]])); commit(pos.changes);
  commit(E.deleteItems(doc, [l1]));
  assert.equal(F.matesOf(doc).length, 0); assert.equal(doc.items.has(l1), false);
  assert.deepEqual(Object.keys(E.positionsOf(doc)[0].transforms), [l2]);
  commit(E.deleteItems(doc, [g.group.id]));
  assert.equal(E.groupsOf(doc).length, 0); assert.equal("group" in doc.items.get(l2), false, "ungrouped, not deleted");
});

test("a lid hinged on a box from real geometry; the assembly follows when the box is made taller", async () => {
  const lidMesh = (await lid()).lid;
  let boxMesh = (await box(40)).box;
  const { doc, commit } = assembly();
  const ins = E.insertInstances(doc, [{ source: part("d1", "box"), name: "Box", fixed: true }, { source: part("d2", "lid"), name: "Lid", transform: [1, 0, 0, 150, 0, 1, 0, 20, 0, 0, 1, 80] }]);
  commit(ins.changes);
  const [b, l] = ins.items.map((i) => i.id);
  const geometry = { frame: (inst, ref) => C.connectorOf(inst.id === b ? boxMesh : lidMesh, ref) };
  // the hinge: the box's back top edge to the lid's back bottom edge
  const hinge = E.addMate(doc, { mateType: "revolute", name: "Hinge", params: { ...G.MATES.find((m) => m.type === "revolute").defaults(), limits: true, angleMin: -110, angleMax: 0 },
    a: { instance: b, ref: { kind: "edge", body: "box", name: "edge(box:end:ra|box:side:rc)" } }, b: { instance: l, ref: { kind: "edge", body: "lid", name: "edge(lid:side:qc|lid:start:qa)" } } });
  commit(hinge.changes);
  const run = (opts) => { const p = P.buildProblem(F.instancesOf(doc), F.matesOf(doc), new Map(), G.MATES, geometry); return P.solveProblem(p, { analyze: true, reach: P.reachOf(p.mates), ...opts }); };
  let s = run({ seed: hinge.item.id });
  assert.equal(s.result.ok, true); assert.equal(s.mates.get(hinge.item.id).state, "ok"); assert.equal(s.result.dof, 1);
  nearV(s.result.poses.get(l).p, [0, 0, 40], 1e-4, "the lid sits on the box");
  assert.ok(Math.abs(s.mates.get(hinge.item.id).values.angle) < 1e-3, "closed");
  commit(E.setTransforms(doc, new Map([[l, M.transformOf(s.result.poses.get(l))]])));
  // open the lid 40° and store that: the placements, and the mate's value with them
  s = run({ drives: [{ mate: hinge.item.id, key: "angle", value: (-40 * Math.PI) / 180 }] });
  commit(E.setTransforms(doc, new Map([[l, M.transformOf(s.result.poses.get(l))]])));
  const problem = P.buildProblem(F.instancesOf(doc), F.matesOf(doc), new Map(), G.MATES, geometry);
  const values = P.measureMates(problem, s.result.poses);
  const stored = E.setMateValues(doc, values);
  assert.equal(stored.length, 1); commit(stored);
  assert.ok(Math.abs(F.matesOf(doc)[0].values.angle + 40) < 1e-5, JSON.stringify(F.matesOf(doc)[0].values));
  assert.equal(E.setMateValues(doc, values).length, 0, "the same values again change nothing");
  // the box grows from 40 to 65 in its part studio: the same names, new geometry
  boxMesh = (await box(65)).box;
  s = run({});
  assert.equal(s.result.ok, true);
  assert.ok(s.result.iterations > 0, "the stored placement no longer satisfies the hinge");
  // what the editor does then: aim at the stored value, so the lid keeps its angle and only rises
  s = run({ drives: [{ mate: hinge.item.id, key: "angle", value: (F.matesOf(doc)[0].values.angle * Math.PI) / 180 }] });
  assert.equal(s.result.ok, true);
  assert.ok(Math.abs(s.mates.get(hinge.item.id).values.angle + 40) < 1e-4);
  nearV(M.applyPose(s.result.poses.get(l), [50, 60, 0]), [50, 60, 65], 1e-4, "the hinge line went up with the box");
  s = run({ drives: [{ mate: hinge.item.id, key: "angle", value: 0 }] });
  nearV(s.result.poses.get(l).p, [0, 0, 65], 1e-4, "closed, the lid sits on the taller box");
  commit(E.setTransforms(doc, new Map([[l, M.transformOf(s.result.poses.get(l))]])));
  // the edge is removed upstream (here: a mate that names geometry that is not there)
  commit(E.updateMate(doc, hinge.item.id, { a: { instance: b, ref: { kind: "edge", body: "box", name: "edge(gone)" } } }));
  s = run({});
  assert.equal(s.mates.get(hinge.item.id).state, "error"); assert.match(s.mates.get(hinge.item.id).message, /no longer exists/);
  assert.equal(s.result.dof, 6, "the lid is free again");
  // a suppressed instance makes its mates inactive; an unknown mate type is kept and not enforced
  commit(E.updateMate(doc, hinge.item.id, { a: { instance: b, ref: { kind: "edge", body: "box", name: "edge(box:end:ra|box:side:rc)" } } }));
  commit(E.setSuppressed(doc, [l], true));
  assert.equal(run({}).mates.get(hinge.item.id).state, "inactive");
  commit(E.setSuppressed(doc, [l], false)); commit(E.updateMate(doc, hinge.item.id, { mateType: "from-the-future" }));
  assert.equal(run({}).mates.get(hinge.item.id).state, "unknown-type");
});

test("an explicit connector is its geometry's frame, flipped, moved and turned", async () => {
  const boxMesh = (await box(40)).box;
  const { doc, commit } = assembly();
  const ins = E.insertInstances(doc, [{ source: part("d1", "box"), name: "Box" }]); commit(ins.changes);
  const c = E.addConnector(doc, { instance: ins.items[0].id, ref: { kind: "face", body: "box", name: "box:end:ra" }, offset: [10, 0, 5], flip: true }); commit(c.changes);
  const geometry = { frame: (_i, ref) => C.connectorOf(boxMesh, ref) };
  const f = P.endFrame({ instance: ins.items[0].id, ref: c.item.ref, connector: c.item.id }, ins.items[0], new Map([[c.item.id, c.item]]), geometry);
  nearV(f.z, [0, 0, -1], 1e-9, "flipped"); nearV(f.o, [60, 30, 35], 1e-4, "moved along its own (flipped) axes");
  assert.equal(P.endFrame({ instance: "x", ref: c.item.ref, connector: "gone" }, ins.items[0], new Map(), geometry), null);
});

// ---------------------------------------------------------------- the assistant's edits (mcp/model.ts), on real geometry
const A = load("domains/assembly/mcp/model.ts");
const X = load("domains/assembly/document/extras.ts");
const MATES = load("domains/assembly/generated/mates.ts").MATES;
const circle = (id, x, y, r) => ({ [`${id}c`]: { type: "point", x, y }, [id]: { type: "circle", center: `${id}c`, r } });
let shopParts = null;
/** a 100 × 60 × 6 plate with four ⌀6 holes, a 20 × 15 × 10 block and a ⌀6 × 12 pin, as an assistant's geometry */
async function shop() {
  if (!shopParts) {
    const plate = (await build([sketch("p1", { ...rect(0, 0, 100, 60, "r"), ...circle("h1", 10, 10, 3), ...circle("h2", 90, 10, 3), ...circle("h3", 10, 50, 3), ...circle("h4", 90, 50, 3) }), extrude("plate", "p1", 6)])).plate;
    const block = (await build([sketch("b1", rect(0, 0, 20, 15, "k")), extrude("blk", "b1", 10)])).blk;
    const pin = (await build([sketch("c1", circle("pc", 0, 0, 3)), extrude("pin", "c1", 12)])).pin;
    shopParts = { plate: { id: "plate", name: "Plate", mesh: plate }, block: { id: "blk", name: "Block", mesh: block }, pin: { id: "pin", name: "Pin", mesh: pin } };
  }
  const geo = { pieces: (s) => (shopParts[s.docId] ? { status: "ready", pieces: [{ ...shopParts[s.docId], local: null }] } : { status: "error", message: "gone", pieces: [] }) };
  const offer = (docId) => ({ offers: [{ source: { kind: "part", docId, body: shopParts[docId].id }, name: shopParts[docId].name }] });
  const doc = D.parseItemDoc(F.newAssemblyText(), "assembly");
  /** plan the edits and apply them; `inserts` names the part of each insert or replace edit by its index */
  const plan = (edits, inserts = {}) => A.planAssemblyEdits(doc, edits, { defs: MATES, geo, inserts: new Map(Object.entries(inserts).map(([k, v]) => [Number(k), offer(v)])) });
  const go = (edits, inserts) => { const p = plan(edits, inserts); assert.deepEqual(p.problems, []); D.applyChanges(doc, p.changes); return p; };
  const read = (o) => A.assemblyJson(doc, MATES, geo, o);
  const at = (name) => { const i = F.instancesOf(doc).find((x) => x.name === name); return F.transformOf(i); };
  const point = (name, v) => M.applyPose(M.poseOf(at(name)), v);
  return { doc, geo, plan, go, read, at, point, parts: shopParts };
}
const hole = (x, y) => ({ hole: true, diameter: 6, nearest: [x, y, 3] });

test("assistant: a Parallel mate turns the part where it stands; a ball-mated part turns the way it is told", async () => {
  const { doc, go, read, point, parts } = await shop();
  go([{ op: "insert", part: "Plate", fixed: true }, { op: "insert", part: "Block", at: [100, 100, 30], rotate: { axis: "x", angle: 37 } }], { 0: "plate", 1: "block" });
  const before = point("Block", [10, 7.5, 5]);
  const p = go([{ op: "mate", type: "parallel", a: { instance: "Plate", face: "top" }, b: { instance: "Block", face: { type: "plane", nearest: [110, 100, 42.5] }, flip: false } }]);
  assert.match(p.done[0], /added parallel mate/);
  nearV(point("Block", [10, 7.5, 5]), before, 1e-3, "the block's middle is where it was: it was not carried onto the plate");
  let row = read().instances[1];
  assert.equal(row.rotation, undefined, "its tilt is gone: the two faces are parallel");
  assert.equal(row.freedoms, 4); assert.equal(read().mates[0].state, "ok");
  // a ball joint, corner on corner; then the block is turned 30° about x: it IS turned 30° about x, and the corner holds
  go([{ op: "delete", mate: "Parallel 1" }, { op: "mate", type: "ball", name: "Ball", a: { instance: "Plate", vertex: { nearest: [100, 60, 6] } }, b: { instance: "Block", vertex: { nearest: [100, 100, 30] } } }]);
  const corner = C.connectorOf(parts.block.mesh, F.matesOf(doc)[0].b.ref).o;
  nearV(point("Block", corner), [100, 60, 6], 1e-5, "the block's corner is on the plate's");
  go([{ op: "move", instance: "Block", rotate: { axis: "x", angle: 30 } }]);
  row = read().instances[1];
  assert.deepEqual(row.rotation, { axis: [1, 0, 0], angle: 30 }, "the rotation asked for, not another the solver found nearer");
  nearV(point("Block", corner), [100, 60, 6], 1e-5, "and the ball joint still holds");
  assert.equal(read().mates[0].state, "ok"); assert.equal(row.freedoms, 3);
});

test("assistant: a Width mate takes two faces a side; a connector's unknown key is refused", async () => {
  const { go, plan, read, point } = await shop();
  go([{ op: "insert", part: "Plate", fixed: true }, { op: "insert", part: "Block", at: [70, 80, 30] }], { 0: "plate", 1: "block" });
  // one face a side is not a Width mate, and the edit says how to give two
  const one = plan([{ op: "mate", type: "width", a: { instance: "Plate", face: "front" }, b: { instance: "Block", face: "front" } }]);
  assert.equal(one.changes.length, 0); assert.match(one.problems[0], /a width mate needs two faces on each side: a: \{ instance, faces: \[<face>, <face>\] \}/);
  const odd = plan([{ op: "mate", type: "width", a: { instance: "Plate", face: "front", walls: ["front", "back"] }, b: { instance: "Block", faces: ["front", "back"] } }]);
  assert.match(odd.problems[0], /a has no key "walls"/);
  assert.match(plan([{ op: "mate", type: "width", a: { instance: "Plate", faces: ["front"] }, b: { instance: "Block", faces: ["front", "back"] } }]).problems[0], /a\.faces is two faces of Plate/);
  assert.match(plan([{ op: "mate", type: "width", a: { instance: "Plate", faces: ["front", "front"] }, b: { instance: "Block", faces: ["front", "back"] } }]).problems[0], /the two faces are the same face/);
  // the block centred between the plate's front and back (y 0 and 60): its middle goes to y 30, and nowhere else
  const p = go([{ op: "mate", type: "width", name: "Centred", a: { instance: "Plate", faces: ["front", "back"] }, b: { instance: "Block", faces: ["front", "back"] } }]);
  assert.match(p.done[0], /added width mate "Centred": Plate \(middle of two faces\) to Block \(middle of two faces\)/);
  assert.ok(Math.abs(point("Block", [10, 7.5, 5])[1] - 30) < 1e-5, "the block's middle is half-way between the two walls");
  go([{ op: "move", instance: "Block", by: [25, 9, 12] }]);
  nearV(point("Block", [10, 7.5, 5]).slice(1), [30, 15], 1e-5, "it slides along the slot and lifts, and stays centred");
  const r = read();
  assert.equal(r.mates[0].state, "ok"); assert.equal(r.instances[1].freedoms, 3);
  assert.equal(r.mates[0].a.faces.length, 2, "the readback names both faces of each side");
  assert.equal(read({ compact: true }).mates[0].b.faces, 2);
  assert.match(A.mateTypesText(MATES, () => ({})), /- width: Width\..*TWO faces of its instance, a: \{ instance, faces:/);
});

test("assistant: relations between mates, added, read back, driven, changed and refused with a reason", async () => {
  const { go, plan, read } = await shop();
  go([
    { op: "insert", part: "Plate", fixed: true }, { op: "insert", part: "Pin", ref: "p1", at: [0, 0, 40] }, { op: "insert", part: "Pin", ref: "p2", at: [40, 0, 40] }, { op: "insert", part: "Pin", name: "Bolt", at: [80, 0, 40] }, { op: "insert", part: "Block", at: [30, 20, 6] },
    { op: "mate", type: "revolute", name: "Big", a: { instance: "Plate", face: hole(10, 10) }, b: { instance: "$p1", face: { type: "cylinder" } } },
    { op: "mate", type: "revolute", name: "Small", a: { instance: "Plate", face: hole(90, 10) }, b: { instance: "$p2", face: { type: "cylinder" } } },
    { op: "mate", type: "slider", name: "Slide", a: { instance: "Plate", face: "right" }, b: { instance: "Block", face: "right", flip: false } },
    { op: "mate", type: "cylindrical", name: "Thread", a: { instance: "Plate", face: hole(10, 50) }, b: { instance: "Bolt", face: { type: "cylinder" } } },
  ], { 0: "plate", 1: "pin", 2: "pin", 3: "pin", 4: "block" });
  assert.equal(read().solve.freedoms, 5);
  const p = go([
    { op: "relation", type: "gear", name: "Gears", ref: "g", a: "Small", b: "Big", params: { ratio: 2 } },
    { op: "relation", type: "rack and pinion", a: "Slide", b: "Big", params: { travel: 36 } },
    { op: "relation", type: "screw", a: "Thread", params: { pitch: 2 } },
    { op: "drive", mate: "Big", value: 30 },
  ]);
  assert.match(p.done[0], /added gear relation "Gears": Small angle to Big angle, 2 : 1, reversed/);
  assert.match(p.done[1], /added rack and pinion relation "Rack and pinion 1": Slide distance to Big angle, 36 mm per turn/);
  assert.match(p.done[2], /added screw relation "Screw 1": Thread distance to Thread angle, 2 mm per turn/);
  let r = read();
  assert.equal(r.solve.ok, true); assert.equal(r.solve.freedoms, 2, "three relations took three freedoms");
  assert.deepEqual(r.relations.map((x) => [x.name, x.type, x.a, x.b, x.state]), [["Gears", "gear", "Small.angle", "Big.angle", "ok"], ["Rack and pinion 1", "rack", "Slide.distance", "Big.angle", "ok"], ["Screw 1", "screw", "Thread.distance", "Thread.angle", "ok"]]);
  assert.deepEqual(r.relations[0].params, { ratio: 2, reverse: true }); assert.equal(r.relations[0].ratio, "2 : 1, reversed");
  const value = (name, key) => read().mates.find((m) => m.name === name).values[key];
  assert.ok(Math.abs(value("Big", "angle") - 30) < 1e-3); assert.ok(Math.abs(value("Small", "angle") + 60) < 1e-2, `the small gear went twice as far, the other way (${value("Small", "angle")})`);
  assert.ok(Math.abs(value("Slide", "distance") - (36 * 30) / 360) < 1e-2, `the rack moved 3 mm (${value("Slide", "distance")})`);
  // changed, suppressed, renamed and deleted like anything else in the list
  go([{ op: "relation", relation: "Gears", params: { ratio: 3, reverse: false }, name: "Train" }, { op: "suppress", relation: "Screw 1" }, { op: "rename", relation: "Rack and pinion 1", name: "Rack" }]);
  r = read();
  assert.deepEqual(r.relations.map((x) => [x.name, x.state]), [["Train", "ok"], ["Rack", "ok"], ["Screw 1", "suppressed"]]);
  assert.equal(r.relations[0].ratio, "3 : 1"); assert.equal(r.solve.freedoms, 3);
  go([{ op: "delete", relation: "Rack" }]);
  assert.equal(read().relations.length, 2);
  // refused with what to give instead
  const bad = plan([
    { op: "relation", type: "belt", a: "Big", b: "Small" }, { op: "relation", type: "gear", a: "Slide", b: "Big" }, { op: "relation", type: "gear", a: "Big", b: "Big" },
    { op: "relation", type: "gear", a: "Big", b: "Small", params: { teeth: 12 } }, { op: "relation", relation: "Nope", params: {} }, { op: "relation", type: "linear", a: "Slide" },
  ]);
  assert.equal(bad.changes.length, 0);
  assert.match(bad.problems[0], /unknown relation type "belt"\. The types are: gear \(gear\), rack \(rack and pinion\), screw \(screw\), linear \(linear\)/);
  assert.match(bad.problems[1], /a: a gear relation needs a mate that turns here \(.*revolute.*\); "Slide" is a slider mate with distance/);
  assert.match(bad.problems[2], /ties two different values/);
  assert.match(bad.problems[3], /a gear relation has no parameter "teeth"\. Its parameters are: ratio, reverse/);
  assert.match(bad.problems[4], /there is no relation "Nope"\. The relations are: Train, Screw 1/);
  assert.match(bad.problems[5], /mate is required/);
});

test("assistant: groups, patterns, Replicate, named positions, folders, Replace and exploded views", async () => {
  const { doc, go, plan, read, point } = await shop();
  go([
    { op: "insert", part: "Plate", fixed: true }, { op: "insert", part: "Pin", ref: "pin", at: [0, 0, 40] }, { op: "insert", part: "Block", ref: "blk", at: [40, 20, 6] }, { op: "insert", part: "Block", ref: "b2", at: [40, 40, 6] },
    { op: "mate", type: "fastened", name: "In hole", a: { instance: "Plate", edge: { type: "circle", diameter: 6, nearest: [10, 10, 6] } }, b: { instance: "$pin", edge: { type: "circle", nearest: [0, 0, 52] } } },
  ], { 0: "plate", 1: "pin", 2: "block", 3: "block" });
  // Replicate: the pin goes in the three other holes, each copy with its own mate
  const rep = go([{ op: "replicate", instance: "Pin" }]);
  assert.match(rep.done[0], /replicated "Pin" by "In hole": 3 copies on Plate, each with its mate \("Pin 2", "Pin 3", "Pin 4"\)/);
  let r = read();
  assert.deepEqual(r.mates.map((m) => [m.name, m.state]), [["In hole", "ok"], ["Fastened 1", "ok"], ["Fastened 2", "ok"], ["Fastened 3", "ok"]]);
  const spots = ["Pin", "Pin 2", "Pin 3", "Pin 4"].map((n) => point(n, [0, 0, 0]).slice(0, 2).map((v) => Math.round(v))).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  assert.deepEqual(spots, [[10, 10], [10, 50], [90, 10], [90, 50]], "one pin in each hole");
  // a seed with two mates that could be replicated is asked which, and takes the one named
  go([{ op: "insert", part: "Pin", name: "Peg", at: [50, 30, 40] }, { op: "mate", type: "cylindrical", name: "Peg axis", a: { instance: "Plate", face: hole(90, 10) }, b: { instance: "Peg", face: { type: "cylinder" } } },
    { op: "mate", type: "planar", name: "Peg seat", a: { instance: "Plate", edge: { type: "circle", diameter: 6, nearest: [90, 10, 6] } }, b: { instance: "Peg", edge: { type: "circle", nearest: [90, 10, 0] } } }], { 0: "pin" });
  const which = plan([{ op: "replicate", instance: "Peg" }]);
  assert.match(which.problems[0], /"Peg" has 2 mates that could be replicated \("Peg axis": 3 more on Plate; "Peg seat": 3 more on Plate\): say which with mate/);
  assert.match(plan([{ op: "replicate", instance: "Block" }]).problems[0], /nothing to replicate: "Block" needs a mate on a round edge or a hole/);
  assert.match(go([{ op: "replicate", instance: "Peg", mate: "Peg axis" }]).done[0], /replicated "Peg" by "Peg axis": 3 copies/);
  go([{ op: "delete", instance: "Peg 2" }, { op: "delete", instance: "Peg 3" }, { op: "delete", instance: "Peg 4" }, { op: "delete", instance: "Peg" }]);

  // a rigid group: the two blocks move as one
  const g = go([{ op: "group", instances: ["Block", "Block 2"], name: "Pair" }]);
  assert.match(g.done[0], /grouped "Block", "Block 2" as "Pair": they move as one/);
  go([{ op: "move", instance: "Block", by: [5, 0, 10] }]);
  nearV(point("Block 2", [0, 0, 0]), [45, 40, 16], 1e-5, "the other block of the group came with it");
  assert.deepEqual(read().groups.map((x) => [x.name, x.instances]), [["Pair", ["Block", "Block 2"]]]);
  assert.match(plan([{ op: "group", instances: ["Block"] }]).problems[0], /instances is a list of 2 or more instances/);

  // a linear pattern whose copies follow their seed, then changed; a circular one about an axis
  const lin = go([{ op: "pattern", type: "linear", instances: ["Block"], count: 3, step: [0, 0, 20], name: "Stack", ref: "st" }, { op: "rename", pattern: "$st", name: "Stack" }, { op: "move", instance: "Block", by: [1, 0, 0] }]);
  assert.match(lin.done[0], /added linear pattern "Stack" of "Block": 2 copies that follow it \("Block 3", "Block 4"\)/);
  nearV(point("Block 4", [0, 0, 0]), [46, 20, 56], 1e-5, "the second copy is two steps up from the seed, and moved with it");
  go([{ op: "pattern", pattern: "Stack", count: 2, spacing: 30 }]);
  r = read();
  assert.deepEqual(r.patterns.map((x) => [x.name, x.type, x.instances, x.count, x.spacing, x.copies]), [["Stack", "linear", ["Block"], 2, 30, ["Block 3"]]]);
  assert.equal(r.instances.find((i) => i.name === "Block 3").copy_of, "Block (Stack)");
  nearV(point("Block 3", [0, 0, 0]), [46, 20, 46], 1e-5);
  const circ = go([{ op: "pattern", type: "circular", instances: ["Pin"], count: 4, axis: "z", about: [50, 30, 0] }]);
  assert.match(circ.done[0], /added circular pattern "Circular pattern 1" of "Pin": 3 copies/);
  assert.equal(read().patterns[1].angle, 90, "a full turn shared evenly when no angle is given");
  nearV(point(F.instancesOf(doc).filter((i) => i.pattern)[1].name, [0, 0, 0]).slice(0, 2), [70, -10], 1e-4, "a quarter turn about (50, 30)");
  assert.match(plan([{ op: "pattern", type: "linear", instances: ["Block 3"], count: 2, step: [5, 0, 0] }]).problems[0], /a copy of a pattern cannot be the seed of another/);
  assert.match(plan([{ op: "pattern", type: "spiral", instances: ["Block"], count: 2 }]).problems[0], /type is "linear" .* or "circular"/);
  go([{ op: "pattern", pattern: "Circular pattern 1", dissolve: true }, { op: "delete", pattern: "Stack" }]);
  assert.equal(read().patterns, undefined); assert.equal(F.instancesOf(doc).some((i) => i.name === "Block 3"), false, "a deleted pattern takes its copies; a dissolved one leaves them");

  // a named position: kept, the parts moved away, and gone back to
  go([{ op: "delete", group: "Pair" }, { op: "position", name: "Home" }]);
  assert.deepEqual(read().positions.map((x) => x.name), ["Home"]);
  const home = point("Block", [0, 0, 0]);
  go([{ op: "move", instance: "Block", by: [0, 0, 50] }]);
  assert.match(go([{ op: "position", position: "Home" }]).done[0], /moved \d+ instances to position "Home"/);
  nearV(point("Block", [0, 0, 0]), home, 1e-9);
  assert.match(plan([{ op: "position", name: "home" }]).problems[0], /there is a position "home" already/);
  assert.match(plan([{ op: "position" }]).problems[0], /give name to keep where the parts stand now/);
  assert.match(plan([{ op: "suppress", position: "Home" }]).problems[0], /a named position, a folder or an exploded view cannot/);

  // folders of the list
  go([{ op: "folder", name: "Hardware", instances: ["Pin", "Pin 2"] }, { op: "folder", name: "hardware", instances: ["Pin 3"] }, { op: "folder", name: "Empty" }]);
  assert.deepEqual(read().folders.map((x) => [x.name, x.instances]), [["Hardware", ["Pin", "Pin 2", "Pin 3"]], ["Empty", []]]);
  assert.equal(read().instances.find((i) => i.name === "Pin 2").folder, "Hardware");
  go([{ op: "folder", instances: ["Pin 2"], remove: true }, { op: "delete", folder: "Empty" }, { op: "rename", folder: "Hardware", name: "Pins" }]);
  assert.deepEqual(read().folders.map((x) => [x.name, x.instances]), [["Pins", ["Pin", "Pin 3"]]]);

  // Replace: the same instance, another part; a mate whose geometry the new part lacks says so
  const swap = go([{ op: "replace", instance: "Pin 4", part: "Block" }], { 0: "block" });
  assert.match(swap.done[0], /replaced "Pin 4" with Block/);
  assert.equal(F.instancesOf(doc).find((i) => i.name === "Pin 4").source.docId, "block");
  assert.match(swap.notes.join(" "), /Mate "Fastened 3" is error: The face, edge or point this mate used on Pin 4 no longer exists/);
  assert.match(plan([{ op: "replace", instance: "Pin 4", part: "Block" }], { 0: "block" }).problems[0], /"Pin 4" is that part already/);
  assert.match(plan([{ op: "replace", instance: "Pin 4" }]).problems[0], /say what to put in its place/);

  // exploded views: an even spread, or an offset for each instance named
  go([{ op: "explode", name: "Apart", spread: 1 }, { op: "explode", offsets: { Block: [0, 0, 40] } }]);
  const views = read().exploded_views;
  assert.deepEqual(views.map((x) => x.name), ["Apart", "Exploded view 1"]); assert.deepEqual(views[1].offsets, { Block: [0, 0, 40] });
  assert.ok(Object.keys(views[0].offsets).length >= 5);
  go([{ op: "delete", exploded_view: "Apart" }]);
  assert.equal(read().exploded_views.length, 1);
  // every op the tool lists is one the planner takes
  for (const op of A.ASSEMBLY_OPS) assert.doesNotMatch(plan([{ op }]).problems.join(" "), /unknown op/, op);
});

test("assistant: a conflict names the other mate, two fixed parts say so, a limit is named, and every limit is read back", async () => {
  const { go, plan, read } = await shop();
  go([
    { op: "insert", part: "Plate", fixed: true }, { op: "insert", part: "Block", at: [40, 20, 30] }, { op: "insert", part: "Pin", at: [0, 0, 40] },
    { op: "mate", type: "fastened", name: "Seat", a: { instance: "Plate", face: "top" }, b: { instance: "Block", face: "bottom" } },
    { op: "mate", type: "revolute", name: "Hinge", a: { instance: "Plate", face: hole(10, 10) }, b: { instance: "Pin", face: { type: "cylinder" } }, params: { limits: true, angleMin: -30, angleMax: 90 } },
  ], { 0: "plate", 1: "block", 2: "pin" });
  // the limit that equals the default (90) is in the readback with the one that does not
  assert.deepEqual(read().mates[1].params, { limits: true, angleMin: -30, angleMax: 90 });
  // a second mate that wants the block elsewhere: the note and the readback name the mate it is against
  const clash = go([{ op: "mate", type: "fastened", name: "Elsewhere", a: { instance: "Plate", face: "bottom" }, b: { instance: "Block", face: "bottom" } }]);
  assert.match(clash.notes[0], /Mate "Elsewhere" is conflict: This mate conflicts with “Seat”: they cannot both hold\./);
  let r = read();
  assert.equal(r.solve.ok, false); assert.match(r.mates[2].message, /conflicts with “Seat”/); assert.doesNotMatch(r.mates[2].message, /Hinge/);
  // both parts fixed: there is no mate before it to blame
  go([{ op: "delete", mate: "Seat" }, { op: "delete", mate: "Elsewhere" }, { op: "move", instance: "Block", to: [40, 20, 30] }, { op: "fix", instance: "Block" }]);
  const stuck = go([{ op: "mate", type: "fastened", name: "Stuck", a: { instance: "Plate", face: "bottom" }, b: { instance: "Block", face: "top" } }]);
  assert.match(stuck.notes[0], /Mate "Stuck" is conflict: Both of its instances are fixed, so neither can move/);
  assert.doesNotMatch(read().mates.find((m) => m.name === "Stuck").message, /mates before it/);
  // a value outside the mate's limits is refused with the limits, once, and inside them it goes
  const over = plan([{ op: "drive", mate: "Hinge", value: 120 }]);
  assert.equal(over.changes.length, 0);
  assert.match(over.problems[0], /"Hinge" cannot be at angle 120°: its limits are -30° to 90°\. Stay inside them, or change them with \{ op: "set_mate"/);
  assert.doesNotMatch(over.problems[0], /\.\./, "no doubled full stop");
  assert.match(go([{ op: "drive", mate: "Hinge", value: 89 }]).done[0], /moved "Hinge" to angle 89°/, "a conflict elsewhere (Stuck) does not stop a mate that can move");
  // a drive the OTHER mates stop names them
  go([{ op: "delete", mate: "Stuck" }]);
  go([{ op: "insert", part: "Pin", name: "Rod", at: [0, 0, 40] }, { op: "mate", type: "revolute", name: "Turn", a: { instance: "Plate", face: hole(90, 50) }, b: { instance: "Rod", face: { type: "cylinder" } } }, { op: "drive", mate: "Turn", value: 20 }, { op: "fix", instance: "Rod" }], { 0: "pin" });
  const held = plan([{ op: "drive", mate: "Turn", value: 60 }]);
  assert.match(held.problems[0], /"Turn" cannot be at angle 60°: /); assert.doesNotMatch(held.problems[0], /\.\.|together with the others/);
});

test("assistant: an assembly is not placed inside one of its own sub-assemblies, however deep", async () => {
  const sub = (docId) => ({ id: `i-${docId}`, type: "instance", name: docId, order: "a", source: { kind: "assembly", docId }, transform: [] });
  const part = { id: "p", type: "instance", name: "Part", order: "b", source: { kind: "part", docId: "P", body: "b" }, transform: [] };
  // Main places Sub and Other; Sub places Deep; Deep places only a part.  Loop places itself through Back.
  const docs = { Main: [sub("Sub"), part, sub("Other")], Sub: [part, sub("Deep")], Deep: [part], Other: [part], Loop: [sub("Back")], Back: [sub("Loop")] };
  const load = async (id) => docs[id] || null;
  // placing Main in Sub (or in Deep) would make Main contain itself: the way round is named
  assert.deepEqual(await A.assemblyPath("Main", "Sub", load), ["Main", "Sub"]);
  assert.deepEqual(await A.assemblyPath("Main", "Deep", load), ["Main", "Sub", "Deep"]);
  // the other way round is fine: Sub does not contain Main, and Deep contains no assembly at all
  assert.equal(await A.assemblyPath("Sub", "Main", load), null);
  assert.equal(await A.assemblyPath("Deep", "Main", load), null);
  assert.equal(await A.assemblyPath("Other", "Sub", load), null);
  // an assembly that is already circular, or one that cannot be read, does not hang the check
  assert.equal(await A.assemblyPath("Loop", "Main", load), null);
  assert.equal(await A.assemblyPath("Missing", "Main", load), null);
});
