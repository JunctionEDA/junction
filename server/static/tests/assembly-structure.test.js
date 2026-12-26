// Node test for what the assembly gained around structure and reuse: flexible sub-assemblies (solved with their
// parent, their parts' places kept in the parent), Dissolve and Move to new sub-assembly, mate connectors made in
// a part studio, snap, mirror, patterns in two directions and from a feature pattern, the parts list (structured,
// flattened, part properties, balloons), display states and views, exploded views in steps, named positions as
// mate values, the manipulator's arithmetic, limits wider than a turn, and mass properties with inertia.
// Run: node server/static/tests/assembly-structure.test.js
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
const X = load("domains/assembly/document/extras.ts");
const DS = load("domains/assembly/document/display.ts");
const A = load("domains/assembly/mcp/model.ts");
const FX = load("domains/assembly/model/flexible.ts");
const SN = load("domains/assembly/model/snap.ts");
const MI = load("domains/assembly/model/mirror.ts");
const TR = load("domains/assembly/model/triad.ts");
const ST = load("domains/assembly/connectors/studio.ts");
const IN = load("domains/assembly/services/inertia.ts");
const PL = load("domains/assembly/services/partslist.ts");
const B = load("domains/assembly/services/bom.ts");
const M = load("domains/assembly/solver/math.ts");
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
const sketch = (id, entities) => ({ id, type: "sketch", name: id, suppressed: false, params: { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities, constraints: {} } } });
const extrude = (id, sk, depth) => ({ id, type: "extrude", name: id, suppressed: false, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth, flip: false, targets: [] } });
async function build(features) { const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES); const r = await engine.regenerate(features, features.length); const out = {}; for (const b of r.bodies) out[b.id] = b.mesh; engine.dispose(); return out; }
let meshes;
/** a 100 × 60 × 40 box with a ⌀6 hole, a 100 × 60 × 5 lid, and an L-shaped bracket (no mirror plane across x or y) */
async function parts() {
  if (meshes) return meshes;
  const box = (await build([sketch("s1", { ...rect(0, 0, 100, 60, "r"), hc: { type: "point", x: 10, y: 10 }, hole: { type: "circle", center: "hc", r: 3 } }), extrude("box", "s1", 40)])).box;
  const lid = (await build([sketch("s2", rect(0, 0, 100, 60, "q")), extrude("lid", "s2", 5)])).lid;
  const ell = { l1: { type: "point", x: 0, y: 0 }, l2: { type: "point", x: 40, y: 0 }, l3: { type: "point", x: 40, y: 10 }, l4: { type: "point", x: 10, y: 10 }, l5: { type: "point", x: 10, y: 30 }, l6: { type: "point", x: 0, y: 30 } };
  for (let k = 1; k <= 6; k++) ell["e" + k] = { type: "line", a: "l" + k, b: "l" + ((k % 6) + 1) };
  const bracket = (await build([sketch("s3", ell), extrude("ell", "s3", 8)])).ell;
  meshes = { box, lid, bracket };
  return meshes;
}
const near = (a, b, eps = 1e-4, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} is not ${b}`);
const nearV = (a, b, eps = 1e-4, what = "") => a.forEach((v, i) => near(v, b[i], eps, `${what}[${i}]`));
const newDoc = () => D.parseItemDoc(F.newAssemblyText(), F.ASSEMBLY_KIND);
const OFFER = { Box: { source: { kind: "part", docId: "dBox", body: "box" }, name: "Box" }, Lid: { source: { kind: "part", docId: "dLid", body: "lid" }, name: "Lid" }, Bracket: { source: { kind: "part", docId: "dEll", body: "ell" }, name: "Bracket" } };

/** What the tool host is to the planner, for tests: part studios by document id, and the assemblies in `docs`. */
function world(m, docs = {}, studios = {}) {
  const meshOf = { dBox: ["box", m.box], dLid: ["lid", m.lid], dEll: ["ell", m.bracket] };
  const geo = {
    pieces(source) {
      if (source.kind === "part") { const x = meshOf[source.docId]; return x ? { status: "ready", pieces: [{ id: x[0], name: x[0], mesh: x[1], local: null }], connectors: ST.studioConnectorsOf(studios[source.docId] || null) } : { status: "error", message: "no such studio", pieces: [] }; }
      const doc = docs[source.docId]; if (!doc) return { status: "error", message: "Its source was not built.", pieces: [] };
      const pieces = [];
      for (const i of F.instancesOf(doc)) for (const p of geo.pieces(i.source).pieces) pieces.push({ id: `${i.id}/${p.id}`, name: i.name, mesh: p.mesh, local: p.local ? require_multiply(F.transformOf(i), p.local) : F.transformOf(i) });
      return { status: "ready", pieces };
    },
    assembly: (docId) => (docs[docId] ? { doc: docs[docId], geo } : null),
    studio: (docId) => studios[docId] || null,
  };
  return geo;
}
const require_multiply = load("domains/assembly/core/transform.ts").multiply;
/** Plan edits and apply them: the insert edits name what they place with `part: "Box" | "Lid" | "Bracket"` or `assembly: <docId>`. */
function edit(doc, geo, list, more = {}) {
  const inserts = new Map();
  list.forEach((e, n) => { if (e.op === "insert" || e.op === "replace") inserts.set(n, { offers: [e.assembly ? { source: { kind: "assembly", docId: e.assembly }, name: e.name || "Sub" } : OFFER[e.part]] }); });
  const plan = A.planAssemblyEdits(doc, list, { defs: MATES, geo, inserts, ...more });
  assert.deepEqual(plan.problems, [], "the edits are taken");
  D.applyChanges(doc, plan.changes);
  return plan;
}
const byName = (doc, name) => F.instancesOf(doc).find((i) => i.name === name);
const mateByName = (doc, name) => F.matesOf(doc).find((x) => x.name === name);
const BACK_TOP = "edge(box:end:ra|box:side:rc)";

/** A hinge as its own assembly: a fixed box, and a lid that turns on the box's back top edge. */
async function hinge() {
  const m = await parts(), doc = newDoc(), geo = world(m);
  edit(doc, geo, [
    { op: "insert", part: "Box", ref: "base", name: "Base", fixed: true },
    { op: "insert", part: "Lid", ref: "leaf", name: "Leaf" },
    { op: "mate", type: "revolute", name: "Hinge", a: { instance: "$base", edge: BACK_TOP }, b: { instance: "$leaf", edge: { type: "line", nearest: [50, 60, 0] }, flip: false } },
  ]);
  return { m, doc };
}

test("a flexible sub-assembly is solved with its parent: an inner hinge is driven from the parent and its place is kept there", async () => {
  const { m, doc: sub } = await hinge();
  const leaf0 = byName(sub, "Leaf"), before = JSON.stringify(D.serializeItemDoc ? D.serializeItemDoc(sub) : Array.from(sub.items));
  const read0 = A.assemblyJson(sub, MATES, world(m));
  assert.equal(read0.solve.ok, true); assert.equal(read0.solve.freedoms, 1);
  const a0 = read0.mates[0].values.angle;
  const top = newDoc(), geo = world(m, { dHinge: sub });
  edit(top, geo, [{ op: "insert", assembly: "dHinge", name: "H", fixed: true }, { op: "insert", assembly: "dHinge", name: "H2", at: [0, 200, 0], fixed: true }]);
  // rigid: nothing inside moves, and the mate is not offered
  assert.equal(A.assemblyJson(top, MATES, geo).solve.freedoms, 0);
  assert.match(A.planAssemblyEdits(top, [{ op: "drive", mate: "H/Hinge", value: 30 }], { defs: MATES, geo, inserts: new Map() }).problems.join(" "), /no mate/);
  edit(top, geo, [{ op: "flexible", instance: "H" }, { op: "flexible", instance: "H2" }]);
  let read = A.assemblyJson(top, MATES, geo);
  assert.equal(read.instances[0].flexible, true);
  assert.equal(read.solve.freedoms, 2, "each hinge has its own freedom here");
  assert.deepEqual(read.inner_mates.map((x) => x.name), ["H/Hinge", "H2/Hinge"]);
  edit(top, geo, [{ op: "drive", mate: "H/Hinge", value: a0 + 30 }, { op: "drive", mate: "H2/Hinge", value: a0 + 75 }]);
  read = A.assemblyJson(top, MATES, geo);
  near(read.inner_mates[0].values.angle, a0 + 30, 1e-3); near(read.inner_mates[1].values.angle, a0 + 75, 1e-3);
  // the leaf's place is the PARENT's: turned 30° about the back top edge (y = 60, z = 40), in the instance's own space
  const H = byName(top, "H"), H2 = byName(top, "H2");
  const t = H.inner[leaf0.id], was = F.transformOf(leaf0);
  near(Math.abs(Math.acos(Math.max(-1, Math.min(1, t[5]))) * 180 / Math.PI), 30, 1e-3, "turned");
  near(t[7], 60 + (was[7] - 60) * Math.cos(Math.PI / 6) - (was[11] - 40) * Math.sin(Math.PI / 6) * Math.sign(t[9]), 1e-3, "y of the leaf's origin");
  near(Math.hypot(t[7] - 60, t[11] - 40), Math.hypot(was[7] - 60, was[11] - 40), 1e-4, "it stays as far from the hinge line");
  near(Math.abs(Math.acos(Math.max(-1, Math.min(1, H2.inner[leaf0.id][5]))) * 180 / Math.PI), 75, 1e-3, "the other instance stands otherwise");
  assert.equal(JSON.stringify(D.serializeItemDoc ? D.serializeItemDoc(sub) : Array.from(sub.items)), before, "the sub-assembly's own document is not written");
  // where a piece is drawn: the base as it was, the leaf where the parent keeps it
  const pieces = geo.pieces(H.source).pieces, leafPiece = pieces.find((p) => p.id.startsWith(leaf0.id + "/")), basePiece = pieces.find((p) => !p.id.startsWith(leaf0.id + "/"));
  nearV(FX.flexibleLocal(H, leafPiece.id, leafPiece.local, (id) => (id === "dHinge" ? sub : null)), t, 1e-9);
  nearV(FX.flexibleLocal(H, basePiece.id, basePiece.local, (id) => (id === "dHinge" ? sub : null)), basePiece.local, 1e-9);
  // rigid again: the places are forgotten
  edit(top, geo, [{ op: "flexible", instance: "H2", flexible: false }]);
  assert.equal(byName(top, "H2").inner, undefined);
});

test("a mate of the parent moves a part inside a flexible sub-assembly: an arm fastened to the leaf turns it on its hinge", async () => {
  const { m, doc: sub } = await hinge();
  const leaf = byName(sub, "Leaf"), top = newDoc(), geo = world(m, { dHinge: sub });
  const lowBack = { type: "line", nearest: [50, 60, 40] };
  edit(top, geo, [
    { op: "insert", assembly: "dHinge", name: "H", fixed: true }, { op: "flexible", instance: "H" },
    { op: "insert", part: "Lid", name: "Arm", at: [0, 0, 40] },
    // the arm lies in the leaf (bottom face on bottom face, not flipped) and is hinged to the base on the same line
    { op: "mate", type: "fastened", name: "Grip", a: { instance: "H", face: "lid:start:qa" }, b: { instance: "Arm", face: "bottom", flip: false } },
  ]);
  const grip = mateByName(top, "Grip");
  assert.equal(grip.a.ref.body.split("/")[0], leaf.id, "the mate is on the leaf's piece of the sub-assembly");
  let read = A.assemblyJson(top, MATES, geo);
  assert.equal(read.solve.ok, true, JSON.stringify(read.solve));
  assert.equal(read.solve.freedoms, 1, "the arm and the leaf turn together");
  const a0 = read.inner_mates[0].values.angle;
  // turn the ARM (a parent instance): the leaf inside the sub-assembly follows through the parent's mate
  const arm = byName(top, "Arm");
  edit(top, geo, [{ op: "move", instance: "Arm", rotate: { axis: "x", angle: 35, about: [0, 60, 40] } }]);
  read = A.assemblyJson(top, MATES, geo);
  assert.equal(read.solve.ok, true);
  near(Math.abs(read.inner_mates[0].values.angle - a0), 35, 1e-2, "the inner hinge turned with the arm");
  const t = byName(top, "H").inner[leaf.id], at = F.transformOf(byName(top, "Arm"));
  nearV(t, at, 1e-4, "the leaf is where the arm is");
  near(Math.abs(Math.acos(Math.max(-1, Math.min(1, at[5]))) * 180 / Math.PI), 35, 1e-2);
  void arm; void lowBack;
});

test("dissolve a sub-assembly, and move instances into a new one: places and mates are kept", async () => {
  const { m, doc: sub } = await hinge();
  const top = newDoc(), geo = world(m, { dHinge: sub });
  edit(top, geo, [
    { op: "insert", assembly: "dHinge", name: "H", at: [300, 0, 0], fixed: true }, { op: "flexible", instance: "H" },
    { op: "insert", part: "Lid", name: "Shim", at: [300, 0, -5] },
    { op: "mate", type: "fastened", name: "Under", a: { instance: "H", face: { nearest: [350, 30, 0], normal: [0, 0, -1] } }, b: { instance: "Shim", face: "top" } },
    { op: "drive", mate: "H/Hinge", value: 20 },
  ]);
  const leafAt = M.transformOf(M.compose(M.poseOf(F.transformOf(byName(top, "H"))), M.poseOf(byName(top, "H").inner[byName(sub, "Leaf").id])));
  const plan = edit(top, geo, [{ op: "dissolve", instance: "H" }]);
  assert.match(plan.done[0], /dissolved "H"/);
  assert.deepEqual(F.instancesOf(top).map((i) => i.name).sort(), ["Base", "Leaf", "Shim"]);
  nearV(F.transformOf(byName(top, "Leaf")), leafAt, 1e-6, "the leaf stands where it stood");
  nearV([F.transformOf(byName(top, "Base"))[3]], [300]);
  assert.equal(byName(top, "Base").fixed, true);
  assert.deepEqual(F.matesOf(top).map((x) => x.name).sort(), ["Hinge", "Under"]);
  const under = mateByName(top, "Under");
  assert.equal(under.a.instance, byName(top, "Base").id); assert.equal(under.a.ref.body, "box");
  let read = A.assemblyJson(top, MATES, geo);
  assert.equal(read.solve.ok, true, JSON.stringify(read.solve)); assert.equal(read.solve.freedoms, 1);
  near(read.mates.find((x) => x.name === "Hinge").values.angle, 20, 1e-3);
  // and back into a sub-assembly: a dry run reads the document it would make
  const dry = A.planAssemblyEdits(top, [{ op: "subassembly", instances: ["Base", "Leaf"], name: "Hinge 2" }], { defs: MATES, geo, inserts: new Map() });
  assert.deepEqual(dry.problems, []);
  assert.equal(dry.created.length, 1);
  assert.deepEqual(dry.created[0].items.filter((i) => i.type === "instance").map((i) => i.name), ["Base", "Leaf"]);
  assert.equal(dry.created[0].items.filter((i) => i.type === "mate").length, 1);
  // for real: the host makes the document and gives its id
  const made = D.parseItemDoc(F.newAssemblyText(), F.ASSEMBLY_KIND);
  D.applyChanges(made, dry.created[0].items.map((item) => D.addedChange(item)));
  const geo2 = world(m, { dHinge: sub, dNew: made });
  edit(top, geo2, [{ op: "subassembly", instances: ["Base", "Leaf"], name: "Hinge 2" }], { newDocs: new Map([[0, "dNew"]]) });
  assert.deepEqual(F.instancesOf(top).map((i) => i.name).sort(), ["Hinge 2", "Shim"]);
  const sub2 = byName(top, "Hinge 2");
  assert.equal(sub2.flexible, true); assert.equal(sub2.fixed, true); assert.deepEqual(sub2.source, { kind: "assembly", docId: "dNew" });
  const under2 = mateByName(top, "Under");
  assert.equal(under2.a.instance, sub2.id); assert.match(under2.a.ref.body, /\/box$/);
  read = A.assemblyJson(top, MATES, geo2);
  assert.equal(read.solve.ok, true, JSON.stringify(read.solve)); assert.equal(read.solve.freedoms, 1);
  near(read.inner_mates[0].values.angle, 20, 1e-3, "the hinge is as open as it was");
  nearV(F.transformOf(byName(top, "Shim")).slice(3, 4), [300]);
});

test("mate connectors made in a part studio are offered on the part's instances, and an assembly's connector can be realigned", async () => {
  const m = await parts();
  const studio = D.newItemDoc("part-studio", [
    { id: "mc1", type: "feature", featureType: "mate-connector", name: "Hinge point", order: "b", params: { origin: { kind: "edge", body: "box", name: BACK_TOP }, between: null, flip: false, turn: 0, x: 0, y: 0, z: 0 } },
    { id: "mc2", type: "feature", featureType: "mate-connector", name: "Lifted", order: "c", params: { origin: { kind: "face", body: "box", name: "box:end:ra" }, between: null, flip: true, turn: 90, x: 0, y: 0, z: -7 } },
    { id: "mc3", type: "feature", featureType: "mate-connector", name: "Off", order: "d", suppressed: true, params: { origin: { kind: "face", body: "box", name: "box:end:ra" } } },
    { id: "mc4", type: "feature", featureType: "mate-connector", name: "On a plane", order: "e", params: { origin: { kind: "datum", feature: "p1" } } },
  ]);
  const list = ST.studioConnectorsOf(studio);
  assert.deepEqual(list.map((c) => [c.name, c.owner]), [["Hinge point", "box"], ["Lifted", "box"]]);
  const f = ST.studioConnectorFrame(list[1], () => m.box);
  nearV(f.o, [50, 30, 47]); nearV(f.z, [0, 0, -1], 1e-6, "flipped, and moved 7 along its own z the other way");
  assert.deepEqual(ST.connectorsOfBody(list, "lid"), []);
  const doc = newDoc(), geo = world(m, {}, { dBox: studio });
  edit(doc, geo, [
    { op: "insert", part: "Box", fixed: true }, { op: "insert", part: "Lid" },
    { op: "mate", type: "revolute", name: "Hinge", a: { instance: "Box", connector: "Hinge point" }, b: { instance: "Lid", edge: { type: "line", nearest: [50, 60, 0] }, flip: false } },
  ]);
  const hingeMate = mateByName(doc, "Hinge");
  assert.deepEqual(hingeMate.a.ref, { kind: "connector", body: "box", name: "mc1" });
  let read = A.assemblyJson(doc, MATES, geo);
  assert.equal(read.solve.ok, true, JSON.stringify(read.solve)); assert.equal(read.solve.freedoms, 1);
  near(F.transformOf(byName(doc, "Lid"))[11], 40, 1e-4, "the lid sits on the box's top, on the studio's connector");
  assert.match(A.planAssemblyEdits(doc, [{ op: "mate", type: "fastened", a: { instance: "Box", connector: "Nope" }, b: { instance: "Lid", face: "top" } }], { defs: MATES, geo, inserts: new Map() }).problems.join(" "), /Hinge point \(part studio\), Lifted \(part studio\)/);
  // an assembly's own connector: on the top face, its main axis realigned along the box's back edge
  edit(doc, geo, [{ op: "connector", instance: "Box", face: "top", name: "Rail", primary: { edge: BACK_TOP }, offset: [0, 0, 2] }]);
  const rail = E.connectorsOf(doc)[0];
  assert.equal(rail.primary.name, BACK_TOP);
  const P = load("domains/assembly/model/problem.ts");
  const frame = P.endFrame({ instance: rail.instance, ref: rail.ref, connector: rail.id }, byName(doc, "Box"), new Map([[rail.id, rail]]), A.solverGeometry(geo));
  nearV(frame.z.map(Math.abs), [1, 0, 0], 1e-6, "along the edge"); near(Math.abs(frame.o[0] - 50), 2, 1e-6, "moved 2 along its own (new) main axis");
  assert.equal(A.assemblyJson(doc, MATES, geo).connectors[0].name, "Rail");
  edit(doc, geo, [{ op: "connector", connector: "Rail", primary: null, flip: true }]);
  assert.equal(E.connectorsOf(doc)[0].primary, undefined);
});

test("snap: the nearest connector pair, the fastened mate it makes, and where a click places a part", async () => {
  const m = await parts(), doc = newDoc(), geo = world(m);
  edit(doc, geo, [{ op: "insert", part: "Box", fixed: true }, { op: "insert", part: "Lid", at: [3, -2, 44] }]);
  const far = A.planAssemblyEdits(doc, [{ op: "snap", instance: "Lid", radius: 1 }], { defs: MATES, geo, inserts: new Map() });
  assert.match(far.problems.join(" "), /within 1 mm/);
  const plan = edit(doc, geo, [{ op: "snap", instance: "Lid", to: "Box" }]);
  assert.match(plan.done[0], /snapped "Lid" to "Box"/);
  const t = F.transformOf(byName(doc, "Lid"));
  nearV([t[3], t[7], t[11]], [0, 0, 40], 1e-4, "its bottom face came onto the box's top");
  assert.equal(A.assemblyJson(doc, MATES, geo).solve.freedoms, 0);
  // the pure pieces the pointer uses
  const fr = (o, z, surface) => ({ o, x: [1, 0, 0], y: M.cross(z, [1, 0, 0]), z, surface });
  const a = { instance: "a", ref: { kind: "face", body: "x", name: "top" }, frame: fr([0, 0, 10], [0, 0, 1], "plane") };
  const b = { instance: "b", ref: { kind: "face", body: "y", name: "bottom" }, frame: fr([1, 2, 12], [0, 0, -1], "plane") };
  const b2 = { instance: "b", ref: { kind: "face", body: "y", name: "side" }, frame: fr([30, 0, 0], [1, 0, 0], "plane") };
  const hit = SN.findSnap([b, b2], [a], { radius: 5 });
  assert.equal(hit.b, b); near(hit.distance, 3); assert.equal(hit.flip, true);
  assert.equal(SN.findSnap([b2], [a], { radius: 5 }), null);
  const mate = SN.snapMate(hit, "Fastened 1");
  assert.deepEqual([mate.mateType, mate.a.instance, mate.b.instance, mate.b.flip], ["fastened", "a", "b", true]);
  const placed = SN.snapPlacement(hit, [1, 0, 0, 5, 0, 1, 0, 5, 0, 0, 1, 5]);
  nearV([placed[3], placed[7], placed[11]], [4, 3, 3], 1e-9, "the dragged part moved by what its connector lacked");
  nearV(SN.clickPlacement([10, 20, 30], [0, 0, 0, 4, 6, 8]), [1, 0, 0, 8, 0, 1, 0, 17, 0, 0, 1, 30], 1e-9, "the middle of its bottom on the point");
  const onWall = SN.clickPlacement([0, 0, 0], [0, 0, 0, 4, 6, 8], [1, 0, 0]);
  nearV([onWall[2], onWall[6], onWall[10]], [1, 0, 0], 1e-9, "its Z along the clicked face's normal");
});

test("mirror: a part that is its own mirror image is mirrored exactly; one that is not is placed and reported", async () => {
  const m = await parts();
  assert.deepEqual(MI.symmetryPlanes(m.lid).map((p) => p.axis), [0, 1, 2]);
  assert.deepEqual(MI.symmetryPlanes(m.bracket).map((p) => p.axis), [2], "an L has only its mid-plane");
  // a shape with no mirror plane of its own (a skew tetrahedron): it has a left and a right hand
  const skew = { positions: new Float32Array([0, 0, 0, 10, 0, 0, 2, 7, 0, 3, 1, 9]), bbox: [0, 0, 0, 10, 7, 9] };
  assert.deepEqual(MI.symmetryPlanes(skew), []);
  const doc = newDoc(), geo = world(m);
  edit(doc, geo, [{ op: "insert", part: "Lid", at: [20, 0, 0], rotate: { axis: "z", angle: 30 } }, { op: "insert", part: "Bracket", at: [20, 100, 0] }]);
  const plan = edit(doc, geo, [{ op: "mirror", instances: ["Lid", "Bracket"], plane: "yz" }]);
  assert.deepEqual(plan.notes, [], "an extruded L is its own mirror image about its mid-plane: its copy is exact too");
  const hand = MI.mirrorInstances(doc, [byName(doc, "Bracket").id], { origin: [0, 0, 0], normal: [1, 0, 0] }, () => skew);
  assert.deepEqual(hand.inexact, [byName(doc, "Bracket").id], "a part with a hand is placed and reported");
  assert.equal(hand.items.length, 1);
  const lid = byName(doc, "Lid"), copy = F.instancesOf(doc).find((i) => i.mirrorOf === lid.id);
  // every corner of the copy is the mirror image of a corner of the original
  const corners = (t) => { const out = []; for (let k = 0; k < 8; k++) { const v = [k & 1 ? 100 : 0, k & 2 ? 60 : 0, k & 4 ? 5 : 0]; out.push([t[0] * v[0] + t[1] * v[1] + t[2] * v[2] + t[3], t[4] * v[0] + t[5] * v[1] + t[6] * v[2] + t[7], t[8] * v[0] + t[9] * v[1] + t[10] * v[2] + t[11]]); } return out; };
  const a = corners(F.transformOf(lid)).map((v) => [-v[0], v[1], v[2]]), b = corners(F.transformOf(copy));
  for (const v of a) assert.ok(b.some((w) => Math.hypot(w[0] - v[0], w[1] - v[1], w[2] - v[2]) < 1e-6), `corner ${v}`);
  const t = F.transformOf(copy), det = t[0] * (t[5] * t[10] - t[6] * t[9]) - t[1] * (t[4] * t[10] - t[6] * t[8]) + t[2] * (t[4] * t[9] - t[5] * t[8]);
  near(det, 1, 1e-9, "a proper placement, not a reflection");
});

test("patterns: a second direction, and one that follows a part's feature pattern", async () => {
  const m = await parts(), doc = newDoc(), geo = world(m);
  edit(doc, geo, [{ op: "insert", part: "Box", fixed: true }, { op: "insert", part: "Lid", name: "Tile", at: [0, 0, 40] }]);
  edit(doc, geo, [{ op: "pattern", type: "linear", instances: ["Tile"], count: 3, step: [110, 0, 0], count2: 2, step2: [0, 70, 0], name: "Grid" }]);
  const copies = F.instancesOf(doc).filter((i) => i.pattern);
  assert.equal(copies.length, 5);
  assert.deepEqual(copies.map((i) => [i.transform[3], i.transform[7]]).sort((a, b) => a[1] - b[1] || a[0] - b[0]), [[110, 0], [220, 0], [0, 70], [110, 70], [220, 70]]);
  // the seed moves: the grid goes with it
  edit(doc, geo, [{ op: "move", instance: "Tile", by: [5, 0, 0] }]);
  assert.deepEqual(F.instancesOf(doc).filter((i) => i.pattern).map((i) => i.transform[3]).sort((a, b) => a - b), [5, 115, 115, 225, 225]);
  edit(doc, geo, [{ op: "pattern", pattern: "Grid", count2: 3 }]);
  assert.equal(F.instancesOf(doc).filter((i) => i.pattern).length, 8);
  edit(doc, geo, [{ op: "pattern", pattern: "Grid", count2: 1 }]);
  assert.equal(F.instancesOf(doc).filter((i) => i.pattern).length, 2);
  // a feature pattern: four places round the box's hole axis, as the part's circular pattern has them
  edit(doc, geo, [{ op: "insert", part: "Lid", name: "Cap", at: [200, 200, 0] }, { op: "pattern", type: "feature", instances: ["Cap"], host: "Box", feature: { type: "circular", axis: [0, 0, 1], origin: [50, 30, 0], count: 4 }, name: "Round" }]);
  const round = F.instancesOf(doc).filter((i) => i.pattern && i.name.startsWith("Cap"));
  assert.equal(round.length, 3);
  const mid = round.map((i) => { const t = i.transform; return [Math.round(t[0] * 50 + t[1] * 30 + t[3]), Math.round(t[4] * 50 + t[5] * 30 + t[7])]; }).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  // the cap's middle (250, 230) taken a quarter, a half and three quarters round (50, 30)
  assert.deepEqual(mid, [[-150, -170], [-150, 230], [250, -170]]);
  assert.deepEqual(X.featurePatternPlaces({ type: "linear", direction: [1, 0, 0], spacing: 10, count: 2, direction2: [0, 1, 0], spacing2: 5, count2: 2 }).map((t) => [t[3], t[7]]), [[10, 0], [0, 5], [10, 5]]);
});

test("the parts list: structured and flattened, part properties kept in the part studio, exclusion, balloons, CSV", () => {
  const studio = D.newItemDoc("part-studio", []);
  D.applyChanges(studio, PL.setPartProperties(studio, "lid", { partNumber: "JN-0042", description: "Cover plate", vendor: "Acme", revision: "B", state: "Released" }));
  D.applyChanges(studio, PL.setPartProperties(studio, "glue", { exclude: true }));
  const props = PL.partPropertiesOf(studio);
  assert.deepEqual(props.lid, { description: "Cover plate", partNumber: "JN-0042", vendor: "Acme", revision: "B", state: "Released" });
  const inst = (id, source, extra = {}) => ({ id, type: "instance", name: id, order: id, source, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], ...extra });
  const lid = { kind: "part", docId: "dLid", body: "lid" }, glue = { kind: "part", docId: "dLid", body: "glue" }, box = { kind: "part", docId: "dBox", body: "box" };
  const input = {
    instances: [inst("a", box), inst("b", lid), inst("c", { kind: "assembly", docId: "dSub" }), inst("d", { kind: "assembly", docId: "dSub" }), inst("e", glue)],
    docs: [{ docId: "dBox", path: "Box.jpart", docType: "part_studio" }, { docId: "dLid", path: "Lid.jpart", docType: "part_studio" }, { docId: "dSub", path: "Sub.jasm", docType: "assembly" }],
    parts: { dBox: { box: { name: "Box" } }, dLid: { lid: { name: "Lid", props: props.lid }, glue: { name: "Glue", props: props.glue } } },
    assemblies: { dSub: [inst("s1", lid), inst("s2", lid), inst("s3", box), inst("s4", glue)] },
  };
  const rows = B.combinedBom(input);
  assert.deepEqual(rows.map((r) => [r.item, r.name, r.quantity]), [["1", "Box", 1], ["2", "Lid", 1], ["3", "Sub", 2], ["3.1", "Box", 2], ["3.2", "Lid", 4]]);
  const row = rows[1];
  assert.deepEqual([row.partNumber, row.description, row.supplier, row.revision, row.state], ["JN-0042", "Cover plate", "Acme", "B", "Released"]);
  const flat = PL.flattenedBom(rows);
  assert.deepEqual(flat.map((r) => [r.item, r.name, r.quantity]), [["1", "Box", 3], ["2", "Lid", 5]]);
  assert.deepEqual(flat[1].instances.sort(), ["b", "c", "d"], "a click on the line can light up what holds its parts");
  assert.deepEqual(PL.structuredBom(rows, 1).map((r) => r.item), ["1", "2", "3"]);
  assert.deepEqual(Array.from(PL.balloons(rows)), [["a", "1"], ["b", "2"], ["c", "3"], ["d", "3"]]);
  assert.equal(PL.rowOfInstance(rows, "d").item, "3");
  const csv = B.bomCsv(rows).split("\r\n");
  assert.equal(csv[0], "Item,Type,Name,Description,Quantity,References,Footprint,MPN,Manufacturer,Vendor part,Material,Part number", "the CSV other tools read keeps its columns");
  assert.match(csv[2], /JN-0042$/);
  const wide = PL.partsListCsv(flat).split("\r\n");
  assert.equal(wide[0], "Item,Name,Description,Quantity,Part number,Material,Supplier,Revision,State,References,Footprint,MPN");
  assert.equal(wide[2], "2,Lid,Cover plate,5,JN-0042,,Acme,B,Released,,,");
  D.applyChanges(studio, PL.setPartProperties(studio, "lid", { revision: "", exclude: false }));
  assert.equal(PL.partPropertiesOf(studio).lid.revision, undefined);
});

test("part properties through the planner go to the part studio, not the assembly", async () => {
  const m = await parts(), studio = D.newItemDoc("part-studio", []), doc = newDoc(), geo = world(m, {}, { dLid: studio });
  edit(doc, geo, [{ op: "insert", part: "Lid" }]);
  const plan = edit(doc, geo, [{ op: "properties", instance: "Lid", part_number: "JN-7", revision: "A" }, { op: "properties", instance: "Lid", exclude: true }]);
  assert.equal(plan.changes.length, 0, "nothing of the assembly changes");
  const cs = plan.studioChanges.get("dLid");
  D.applyChanges(studio, cs);
  assert.deepEqual(PL.partPropertiesOf(studio).lid, { partNumber: "JN-7", revision: "A", exclude: true });
});

test("what one person hides is theirs; display states and views are kept in the document", async () => {
  const m = await parts(), doc = newDoc(), geo = world(m);
  edit(doc, geo, [{ op: "insert", part: "Box", fixed: true }, { op: "insert", part: "Lid", at: [0, 0, 40] }, { op: "insert", part: "Bracket", at: [0, 100, 0] }]);
  const [box, lid, ell] = F.instancesOf(doc);
  let v = DS.hideIn(DS.emptyView(), [lid.id]);
  assert.deepEqual(Array.from(DS.visibility(F.instancesOf(doc), v)), [[box.id, "shown"], [lid.id, "hidden"], [ell.id, "shown"]]);
  assert.equal(doc.items.get(lid.id).hidden, undefined, "the document is not touched");
  v = DS.transparentIn(DS.isolateIn(DS.emptyView(), [box.id, lid.id]), [box.id]);
  assert.deepEqual(Array.from(DS.visibility(F.instancesOf(doc), v).values()), ["transparent", "shown", "hidden"]);
  assert.deepEqual(DS.hideOthers(DS.emptyView(), F.instancesOf(doc), [ell.id]).hidden, [box.id, lid.id]);
  const store = new Map(), st = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, x) => store.set(k, x) };
  DS.saveView(st, "doc1", v); assert.deepEqual(DS.loadView(st, "doc1"), v); assert.deepEqual(DS.loadView(st, "doc2"), DS.emptyView());
  edit(doc, geo, [{ op: "display", name: "Open", hidden: ["Lid"], transparent: ["Box"], ref: "open" }, { op: "view", name: "Inside", camera: { position: [200, -200, 150], target: [50, 30, 20] }, section: { origin: [50, 0, 0], normal: [2, 0, 0] }, display: "$open" }]);
  const read = A.assemblyJson(doc, MATES, geo);
  assert.deepEqual(read.display_states[0].hidden, ["Lid"]); assert.deepEqual(read.views[0].section.normal, [1, 0, 0]); assert.equal(read.views[0].display, "Open");
  assert.deepEqual(DS.viewOfDisplay(DS.displaysOf(doc)[0]), { hidden: [lid.id], transparent: [box.id], isolated: [] });
  assert.equal(doc.items.get(lid.id).hidden, undefined);
  edit(doc, geo, [{ op: "rename", display: "Open", name: "Lid off" }, { op: "delete", view: "Inside" }]);
  assert.equal(DS.displaysOf(doc)[0].name, "Lid off"); assert.equal(DS.viewsOf(doc).length, 0);
});

test("an exploded view in steps: ordered moves and turns, part of the way, and its lines", async () => {
  const m = await parts(), doc = newDoc(), geo = world(m);
  edit(doc, geo, [{ op: "insert", part: "Box", fixed: true }, { op: "insert", part: "Lid", at: [0, 0, 40] }]);
  edit(doc, geo, [{ op: "explode", name: "Open up", steps: [{ instances: ["Lid"], move: [0, 0, 50], name: "Lift" }, { instances: ["Lid"], turn: { axis: "z", angle: 90, about: [0, 0, 0] } }, { instances: ["Box", "Lid"], move: [10, 0, 0] }] }]);
  const ex = X.explodesOf(doc)[0], [box, lid] = F.instancesOf(doc);
  assert.equal(DS.explodeSteps(ex).length, 3); assert.equal(ex.lines, true);
  const placed = new Map(F.instancesOf(doc).map((i) => [i.id, i.transform]));
  const half = DS.explodedPlacements(ex, placed, 0.5), two = DS.explodedPlacements(ex, placed, 2), all = DS.explodedPlacements(ex, placed);
  near(half.get(lid.id)[11], 65); near(half.get(box.id)[3], 0);
  nearV([two.get(lid.id)[0], two.get(lid.id)[4], two.get(lid.id)[11]], [0, 1, 90], 1e-9, "lifted, then turned a quarter");
  nearV([all.get(lid.id)[3], all.get(box.id)[3]], [10, 10], 1e-9);
  assert.deepEqual(ex.offsets[lid.id], [10, 0, 50], "a reader without steps still shows where it ends");
  const lines = DS.explodeLines(ex, placed, new Map([[lid.id, [50, 30, 2.5]]]));
  const mine = lines.find((l) => l.instance === lid.id);
  nearV(mine.points[0], [50, 30, 42.5]); nearV(mine.points[1], [50, 30, 92.5]); nearV(mine.points[mine.points.length - 1], [-20, 50, 92.5], 1e-9, "turned about the origin, then moved");
  assert.ok(mine.points.length > 4, "the turn is an arc");
  assert.deepEqual(DS.sweepValues(0, 90, 4, true), [0, 30, 60, 90, 60, 30, 0]);
});

test("a named position is a table of mate values: it is reached by driving the mates, and can be edited and blended", async () => {
  const { m, doc } = await hinge();
  const geo = world(m);
  const a0 = A.assemblyJson(doc, MATES, geo).mates[0].values.angle;
  edit(doc, geo, [{ op: "drive", mate: "Hinge", value: a0 + 60 }, { op: "position", name: "Open" }, { op: "drive", mate: "Hinge", value: a0 }, { op: "position", name: "Shut" }]);
  const [open, shut] = E.positionsOf(doc), id = mateByName(doc, "Hinge").id;
  assert.deepEqual(DS.positionValues(open).map((v) => [v.mate, v.key, Math.round(v.value - a0)]), [[id, "angle", 60]]);
  // the stored placements are thrown away: the values alone take it there
  D.applyChanges(doc, [{ id: open.id, kind: "MODIFIED", typeName: "position", props: [{ path: ["transforms"], value: {} }] }]);
  const plan = edit(doc, geo, [{ op: "position", position: "Open" }]);
  assert.match(plan.done[0], /by its 1 mate value/);
  near(A.assemblyJson(doc, MATES, geo).mates[0].values.angle, a0 + 60, 1e-3);
  edit(doc, geo, [{ op: "position", position: "Open", values: { Hinge: a0 + 45 } }, { op: "position", position: "Open" }]);
  near(A.assemblyJson(doc, MATES, geo).mates[0].values.angle, a0 + 45, 1e-3);
  const mid = DS.blendValues(DS.positionValues(shut), DS.positionValues(E.positionsOf(doc)[0]), 1 / 3);
  near(mid[0].value, a0 + 15, 1e-6);
  assert.equal(A.assemblyJson(doc, MATES, geo).position_values.length, 2);
});

test("limits wider than a turn: a knob limited to two turns each way is driven there and stops there", async () => {
  const { m, doc } = await hinge();
  const geo = world(m);
  const a0 = A.assemblyJson(doc, MATES, geo).mates[0].values.angle;
  edit(doc, geo, [{ op: "set_mate", mate: "Hinge", params: { limits: true, angleMin: -720, angleMax: 720 } }, { op: "drive", mate: "Hinge", value: 0 }]);
  edit(doc, geo, [{ op: "drive", mate: "Hinge", value: 500 }]);
  near(A.assemblyJson(doc, MATES, geo).mates[0].values.angle, 500, 1e-3, "counted through the turns");
  near(mateByName(doc, "Hinge").values.angle, 500, 1e-3);
  edit(doc, geo, [{ op: "drive", mate: "Hinge", value: 720 }]);
  const over = A.planAssemblyEdits(doc, [{ op: "drive", mate: "Hinge", value: 760 }], { defs: MATES, geo, inserts: new Map() });
  assert.match(over.problems.join(" "), /its limits are -720° to 720°/);
  // pushed past the end by hand, it stops at the limit: 40° more is not taken, though it is the same place as 40° of the first turn
  const lid = byName(doc, "Leaf");
  const pushed = A.planAssemblyEdits(doc, [{ op: "move", instance: "Leaf", rotate: { axis: "x", angle: 40 * Math.sign(F.transformOf(lid)[9] || 1), about: [0, 60, 40] } }], { defs: MATES, geo, inserts: new Map() });
  const back = A.planAssemblyEdits(doc, [{ op: "move", instance: "Leaf", rotate: { axis: "x", angle: -40 * Math.sign(F.transformOf(lid)[9] || 1), about: [0, 60, 40] } }], { defs: MATES, geo, inserts: new Map() });
  const angles = [pushed, back].map((p) => A.assemblyJson(p.after, MATES, geo).mates[0].values.angle).sort((x, y) => x - y);
  near(angles[1], 720, 0.5, "one way it is held at the limit"); near(angles[0], 680, 0.5, "the other way it turns back");
  void a0;
});

test("the manipulator's arithmetic: typed distances and angles, plane handles, move to origin, align", () => {
  const t = [0, -1, 0, 10, 1, 0, 0, 20, 0, 0, 1, 30];   // turned a quarter about z, at (10, 20, 30)
  const triad = TR.triadOf(t, [5, 0, 0]);
  nearV(triad.o, [10, 25, 30]); nearV(triad.x, [0, 1, 0]);
  nearV(TR.moveAlong(t, triad, "x", 12.5).slice(3, 4).concat(TR.moveAlong(t, triad, "x", 12.5)[7]), [10, 32.5]);
  const inPlane = TR.moveInPlane(t, triad, "z", 3, 4);
  nearV([inPlane[3], inPlane[7], inPlane[11]], [6, 23, 30], 1e-9, "3 along its x (world y), 4 along its y (world −x)");
  const turned = TR.turnAbout(t, triad, "z", 90);
  nearV([turned[0], turned[4]], [-1, 0], 1e-9); nearV([turned[3], turned[7]], [15, 25], 1e-9, "about the triad's origin, not the part's");
  const home = TR.moveToOrigin(t, triad);
  nearV([home[3], home[7], home[11], home[1]], [0, -5, 0, -1], 1e-9, "the triad's origin is at the origin; it is still turned");
  const square = TR.moveToOrigin(t, TR.triadOf(t), true);
  nearV(square, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], 1e-9);
  const up = TR.alignAxis(t, triad, "x", [0, 0, 1]);
  nearV([up[0], up[4], up[8]], [0, 0, -1].map((v, i) => [up[0], up[4], up[8]][i]), 1e-9);
  nearV(TR.triadOf(up, [5, 0, 0]).x, [0, 0, 1], 1e-9); nearV(TR.triadOf(up, [5, 0, 0]).o, triad.o, 1e-9);
  nearV(TR.rayOnPlane([10, 25, 100], [0.1, 0, -1], triad, "z"), [17, 25, 30], 1e-9);
  assert.equal(TR.rayOnPlane([0, 0, 0], [1, 0, 0], triad, "z"), null);
  const drag = TR.dragInPlane(t, triad, "z", [0, 0, 0], [2.6, 7.4, 0], 5);
  assert.deepEqual([drag.du, drag.dv], [5, -5]);
  assert.deepEqual([TR.parseTyped("12,5", "mm"), TR.parseTyped("1/4 in", "mm"), TR.parseTyped(" -45 deg", "deg"), TR.parseTyped("2 cm", "mm"), TR.parseTyped("abc", "mm"), TR.parseTyped("3 mm", "deg")], [12.5, 6.35, -45, 20, null, null]);
});

test("mass properties: volume, area, centre, the inertia tensor and principal axes, alone and summed with parallel axes", async () => {
  const m = await parts();
  // a 100 × 60 × 5 plate of density 2.7 g/cm³
  const one = IN.massProperties([{ mesh: m.lid, transform: null, density: 2.7 }]);
  const mass = 100 * 60 * 5 * 2.7e-3;
  near(one.volume, 30000, 1e-2); near(one.area, 2 * (100 * 60 + 100 * 5 + 60 * 5), 1e-2); near(one.mass, mass, 1e-4);
  nearV(one.centre, [50, 30, 2.5], 1e-3);
  near(one.inertia[0], (mass * (60 * 60 + 5 * 5)) / 12, 0.05, "Ixx"); near(one.inertia[4], (mass * (100 * 100 + 25)) / 12, 0.05, "Iyy"); near(one.inertia[8], (mass * (100 * 100 + 3600)) / 12, 0.05, "Izz");
  near(one.inertia[1], 0, 0.05);
  nearV(one.principal.moments, [(mass * 3625) / 12, (mass * 10025) / 12, (mass * 13600) / 12], 0.05);
  nearV(one.principal.axes[0].map(Math.abs), [1, 0, 0], 1e-6);
  // turned 30° about z and moved: the same principal moments, the axes turned with it
  const c = Math.cos(Math.PI / 6), s = Math.sin(Math.PI / 6);
  const turned = IN.massProperties([{ mesh: m.lid, transform: [c, -s, 0, 500, s, c, 0, -40, 0, 0, 1, 7], density: 2.7 }]);
  nearV(turned.principal.moments, one.principal.moments, 0.05);
  nearV(turned.principal.axes[0].map(Math.abs), [c, s, 0], 1e-5);
  // two plates 200 apart in x: Izz grows by m d² each (d = 100)
  const two = IN.massProperties([{ mesh: m.lid, transform: null, density: 2.7 }, { mesh: m.lid, transform: [1, 0, 0, 200, 0, 1, 0, 0, 0, 0, 1, 0], density: 2.7 }]);
  nearV(two.centre, [150, 30, 2.5], 1e-3); near(two.mass, 2 * mass, 1e-4);
  near(two.inertia[8], 2 * (mass * 13600) / 12 + 2 * mass * 100 * 100, 0.2);
  // a piece without a material counts in the volume, not the mass; an override replaces volume × density
  const mixed = IN.massProperties([{ mesh: m.lid, transform: null, density: 2.7 }, { mesh: m.box, transform: null, density: null }]);
  assert.equal(mixed.unweighed, 1); near(mixed.mass, mass, 1e-4); assert.ok(mixed.volume > 30000 + 230000);
  near(IN.massProperties([{ mesh: m.lid, transform: null, density: 2.7, massOverride: 500 }]).mass, 500);
  const com = IN.centreOfMassFrame(one);
  nearV(com.o, [50, 30, 2.5], 1e-3); assert.equal(com.surface, "point");
});

test("an instance's stored version was never applied: an edit takes the field out and says so", async () => {
  const m = await parts(), doc = newDoc(), geo = world(m);
  edit(doc, geo, [{ op: "insert", part: "Box" }]);
  const box = byName(doc, "Box");
  D.applyChanges(doc, [{ id: box.id, kind: "MODIFIED", typeName: "instance", props: [{ path: ["source", "version"], value: "v3" }] }]);
  const plan = edit(doc, geo, [{ op: "fix", instance: "Box" }]);
  assert.equal(byName(doc, "Box").source.version, undefined);
  assert.match(plan.notes.join(" "), /carried a version that was never applied/);
});
