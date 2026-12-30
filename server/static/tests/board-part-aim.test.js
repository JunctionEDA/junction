// Node test for lining a board part up with a model, on the real OpenCascade kernel: what a hole, its rim, its
// countersink, a rounded edge, a wall, a corner, a sketch and reference geometry say about where to go
// (web/domains/mechanical/kernel/ops/aimed.ts), what a click on the seam of a round face means
// (boardmove/place.ts `meant`), and a connector put in line with the hole it plugs in through: the board is
// edited, read again and built again, and the part stands where the hole is (mcp/board-move.ts).
// Run: node server/static/tests/board-part-aim.test.js   (needs static/kicad-canvas.js and static/pcb-tools.js)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");

require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const G = load("domains/pcb/exports/board-geometry.ts");
const B = load("domains/pcb/exports/board-move.ts");
const M = load("domains/mechanical/board/model.ts");
const K = load("domains/mechanical/kernel/index.ts");
const P = load("domains/mechanical/boardmove/place.ts");
const A = load("domains/mechanical/mcp/board-move.ts");
const { builtBoards } = load("domains/mechanical/board/placement.ts");
const { aimedAt, steady } = load("domains/mechanical/kernel/ops/aimed.ts");
const { measureEntity } = load("domains/mechanical/services/_measure-kernel.ts");

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  kernel = new K.Kernel(await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) }));
  return kernel;
}
const near = (a, b, eps = 1e-6, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} is not ${b}`);
const nearV = (a, b, eps = 1e-6, what = "") => { assert.equal(a.length, b.length); a.forEach((v, i) => near(v, b[i], eps, `${what}[${i}] of ${a}:`)); };

// ---- a tray: a floor, a right-hand wall with a round hole (countersunk from outside) and one rounded top edge,
// and a sketch and reference geometry to line up with
const pt = (x, y) => ({ type: "point", x, y });
const rect = (x0, y0, x1, y1, p) => ({ [`${p}1`]: pt(x0, y0), [`${p}2`]: pt(x1, y0), [`${p}3`]: pt(x1, y1), [`${p}4`]: pt(x0, y1), ...Object.fromEntries([1, 2, 3, 4].map((i) => [`${p}l${i}`, { type: "line", a: `${p}${i}`, b: `${p}${(i % 4) + 1}` }])) });
const circle = (id, x, y, r) => ({ [`${id}c`]: pt(x, y), [id]: { type: "circle", center: `${id}c`, r } });
const feature = (id, type, params) => ({ id, type, name: id, suppressed: false, params });
const sketch = (id, entities, plane = "top") => feature(id, "sketch", { plane: typeof plane === "string" ? { kind: "plane", plane } : plane, sketch: { version: 1, entities, constraints: {} } });
const extrude = (id, sk, o = {}) => feature(id, "extrude", { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth: 10, flip: false, targets: [], ...o });
const HOLE = { y: -6, z: 9 };
const tray = (hole = HOLE) => [
  sketch("s1", rect(-40, -30, 40, 30, "f")), extrude("floor", "s1", { depth: 3 }),
  sketch("s2", rect(36, -30, 40, 30, "w")), extrude("wall", "s2", { depth: 25 }),
  sketch("s3", circle("h", hole.y, hole.z, 4.5), "right"), extrude("bore", "s3", { operation: "remove", endType: "through", targets: ["wall"] }),
];
const service = (k, engine) => ({ oc: k.oc, k, state: engine.state, fail: (m) => new Error(m) });
/** Every face, edge or vertex of a body with what it measures as. */
const measured = (k, engine, body, kind) => { const b = engine.state.bodies.find((x) => x.id === body); return b.topo[kind === "face" ? "faces" : kind === "edge" ? "edges" : "vertices"].map((t) => ({ name: t.name, i: k.withScope(() => measureEntity(k, t.shape, kind)) })); };
const aim = (k, engine, target) => k.withScope(() => aimedAt(service(k, engine), target));
async function build(k, features, engine = new K.RegenEngine(k, K.FEATURES)) {
  const r = await engine.regenerate(features, features.length);
  assert.deepEqual(r.features.filter((f) => f.status !== "ok").map((f) => `${f.id}: ${f.message}`), []);
  return { engine, bodies: r.bodies };
}

test("a hole, its rims, its countersink and the seams of them are one axis; a flat wall is its middle and its normal", async () => {
  const k = await boot();
  let { engine } = await build(k, tray());
  const rims = measured(k, engine, "wall", "edge").filter((e) => e.i.curve === "circle" && Math.abs(e.i.radius - 4.5) < 1e-6);
  assert.equal(rims.length, 2);
  const outer = rims.find((e) => Math.abs(e.i.center[0] - 40) < 1e-6), top = measured(k, engine, "wall", "edge").find((e) => e.i.curve === "line" && Math.abs(e.i.start[2] - 25) < 1e-6 && Math.abs(e.i.end[2] - 25) < 1e-6 && Math.abs(e.i.start[0] - 40) < 1e-6 && Math.abs(e.i.end[0] - 40) < 1e-6);
  const bevel = feature("sink", "chamfer", { edges: [{ kind: "edge", body: "wall", name: outer.name }], chamferType: "equal", distance: 1, distance2: 2, angle: 45, flip: false });
  const round = feature("soft", "fillet", { edges: [{ kind: "edge", body: "wall", name: top.name }], radius: 2 });
  const all = [...tray(), bevel, round];
  const { engine: e2, bodies } = await build(k, all, engine); engine = e2;
  const faces = measured(k, engine, "wall", "face"), edges = measured(k, engine, "wall", "edge"), body = "wall";

  const bore = faces.find((f) => f.i.surface === "cylinder" && Math.abs(f.i.radius - 4.5) < 1e-6), sink = faces.find((f) => f.i.surface === "cone");
  let g = aim(k, engine, { kind: "face", body, name: bore.name });
  assert.equal(g.kind, "axis"); near(g.at[1], HOLE.y); near(g.at[2], HOLE.z); nearV(g.way.map(Math.abs), [1, 0, 0]);
  g = aim(k, engine, { kind: "face", body, name: sink.name });
  assert.equal(g.kind, "axis", "the countersink has the axis its two round edges share"); nearV(g.at, [39.5, HOLE.y, HOLE.z], 1e-6); nearV(g.way.map(Math.abs), [1, 0, 0]);
  const rounds = edges.filter((e) => e.i.curve === "circle" && e.i.closed);
  assert.equal(rounds.length, 3);
  for (const e of rounds) { g = aim(k, engine, { kind: "edge", body, name: e.name }); assert.equal(g.kind, "axis"); near(g.at[1], HOLE.y); near(g.at[2], HOLE.z); nearV(g.way.map(Math.abs), [1, 0, 0]); }

  // the rounded top edge is a quarter of a cylinder: its axis runs along the wall
  const soft = faces.find((f) => f.i.surface === "cylinder" && Math.abs(f.i.radius - 2) < 1e-6);
  g = aim(k, engine, { kind: "face", body, name: soft.name });
  assert.equal(g.kind, "axis"); nearV(g.way.map(Math.abs), [0, 1, 0]); near(g.at[0], 38); near(g.at[2], 23);

  // the wall's inner face: its middle is its centre of mass (the hole is off its middle), its normal looks inwards
  const inner = faces.find((f) => f.i.surface === "plane" && Math.abs(f.i.normal[0] + 1) < 1e-9 && Math.abs(f.i.centroid[0] - 36) < 1e-6);
  g = aim(k, engine, { kind: "face", body, name: inner.name });
  assert.equal(g.kind, "face"); nearV(g.way, [-1, 0, 0]); near(g.at[0], 36); assert.ok(Math.abs(g.at[1]) < 0.6 && Math.abs(g.at[2] - 12.5) < 0.4, String(g.at));
  // a straight edge, its corner
  const post = edges.find((e) => e.i.curve === "line" && Math.abs(e.i.direction[2]) > 0.999 && Math.abs(e.i.start[0] - 36) < 1e-6 && e.i.start[1] < 0);
  g = aim(k, engine, { kind: "edge", body, name: post.name });
  assert.equal(g.kind, "edge"); nearV(g.at, [36, -30, 12.5]); nearV(g.way.map(Math.abs), [0, 0, 1]);
  const corner = measured(k, engine, "wall", "vertex").find((v) => Math.abs(v.i.point[0] - 36) < 1e-6 && Math.abs(v.i.point[1] + 30) < 1e-6 && Math.abs(v.i.point[2]) < 1e-6);
  g = aim(k, engine, { kind: "vertex", body, name: corner.name });
  assert.deepEqual([g.kind, g.way], ["point", null]); nearV(g.at, [36, -30, 0]);

  // the hole's wall and rims are sewn up along a line: a click there means the round thing it is part of
  const mesh = bodies.find((b) => b.id === "wall").mesh, seams = edges.filter((e) => /^edge\(([^|]+)\)/.test(e.name) && e.i.curve === "line" && Math.abs(e.i.direction[0]) > 0.99 && Math.hypot(e.i.start[1] - HOLE.y, e.i.start[2] - HOLE.z) < 5);
  assert.ok(seams.length >= 1, "the bore has a seam");
  for (const e of seams) { const m = P.meant(mesh, "edge", e.name); assert.equal(m.kind, "face", e.name); g = aim(k, engine, { ...m, body }); assert.equal(g.kind, "axis"); near(g.at[1], HOLE.y); }
  const onRim = measured(k, engine, "wall", "vertex").filter((v) => Math.abs(Math.hypot(v.i.point[1] - HOLE.y, v.i.point[2] - HOLE.z) - 4.5) < 1e-6);
  assert.ok(onRim.length >= 1);
  for (const v of onRim) { const m = P.meant(mesh, "vertex", v.name); assert.equal(m.kind, "edge", v.name); g = aim(k, engine, { ...m, body }); assert.equal(g.kind, "axis"); near(g.at[2], HOLE.z); }
  // a real corner and a real edge are what they are
  assert.deepEqual(P.meant(mesh, "vertex", corner.name), { kind: "vertex", name: corner.name }); assert.deepEqual(P.meant(mesh, "edge", post.name), { kind: "edge", name: post.name });

  // what is no longer there says so
  assert.throws(() => aim(k, engine, { kind: "face", body, name: "gone" }), /The face is no longer in the model/);
  // a body merged into another keeps its faces' names: found by the name wherever it is now
  assert.equal(aim(k, engine, { kind: "face", body: "a body that was merged", name: bore.name }).kind, "axis");
  engine.dispose();
});

test("sketches, planes, axes and points are lined up with too", async () => {
  const k = await boot();
  const list = [
    sketch("lay", { a: pt(10, 5), b: pt(20, 5), l: { type: "line", a: "a", b: "b" }, ...circle("c", -12, 8, 1.5), m: pt(3, 4), e: { type: "arc", center: "cc", start: "a", end: "b" } }, "top"),
    sketch("side", { p: pt(4, 9) }, "front"),
    feature("up", "plane", { method: "offset", ref: { kind: "plane", plane: "top" }, distance: 12, flip: false, points: [], faces: [], axis: null, angle: 45, curve: null, position: 0, cylinder: null }),
    feature("ax", "axis", { method: "reference", ref: { kind: "sketch", feature: "lay", entity: "l" }, points: [], planes: [], flip: false }),
    feature("dot", "point", { method: "coordinates", ref: null, x: 7, y: -3, z: 2 }),
  ];
  const { engine } = await build(k, list);
  const is = (target, kind, at, way) => { const g = aim(k, engine, target); assert.equal(g.kind, kind, JSON.stringify(target)); nearV(g.at, at); if (way) nearV(steady(g.way), way); else assert.equal(g.way, null); };
  is({ kind: "sketch", feature: "lay", entity: "l" }, "edge", [15, 5, 0], [1, 0, 0]);
  is({ kind: "sketch", feature: "lay", entity: "c" }, "axis", [-12, 8, 0], [0, 0, 1]);
  is({ kind: "sketch", feature: "lay", entity: "m" }, "point", [3, 4, 0], null);
  is({ kind: "sketch", feature: "side", entity: "p" }, "point", [4, 0, 9], null);
  is({ kind: "plane", plane: "right" }, "face", [0, 0, 0], [1, 0, 0]);
  is({ kind: "datum", feature: "up" }, "face", [0, 0, 12], [0, 0, 1]);
  is({ kind: "datum", feature: "dot" }, "point", [7, -3, 2], null);
  const axis = aim(k, engine, { kind: "datum", feature: "ax" });
  assert.equal(axis.kind, "edge"); near(axis.at[1], 5); nearV(steady(axis.way), [1, 0, 0]);
  assert.throws(() => aim(k, engine, { kind: "sketch", feature: "lay", entity: "zz" }), /sketch curve is missing/);
  assert.throws(() => aim(k, engine, { kind: "datum", feature: "zz" }), /reference geometry is missing/);
  assert.throws(() => aim(k, engine, { kind: "plane", plane: "left" }), /not one of Top, Front or Right/);
  // the same way whichever way round the kernel gives it
  assert.deepEqual(steady([0, -1, 0]).map((v) => v + 0), [0, 1, 0]); assert.deepEqual(steady([0.6, 0, -0.8]).map((v) => v + 0), [-0.6, 0, 0.8]);
  engine.dispose();
});

// ---- the whole way round: the board in the tray, its connector and the hole in the wall
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const eff = "(effects (font (size 1 1) (thickness 0.15)))";
const part = (n, ref, lib, at, w, h, pads) => `(footprint "${lib}" (layer "F.Cu") (uuid "${uuid(n)}") (at ${at})
  (property "Reference" "${ref}" (at 0 -3 0) (layer "F.SilkS") (uuid "${uuid(n + 500)}") ${eff}) (attr smd)
  (fp_rect (start ${-w / 2} ${-h / 2}) (end ${w / 2} ${h / 2}) (stroke (width 0.05) (type default)) (fill no) (layer "F.CrtYd") (uuid "${uuid(n + 600)}"))
  ${pads.map(([num, x, y], i) => `(pad "${num}" smd rect (at ${x} ${y}) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "GND") (uuid "${uuid(n * 100 + i)}"))`).join("\n  ")})`;
const edge = (n, x1, y1, x2, y2) => `(gr_line (start ${x1} ${y1}) (end ${x2} ${y2}) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "${uuid(n)}"))`;
const BOARD = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (7 "B.SilkS" user) (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (31 "F.CrtYd" user) (29 "B.CrtYd" user) (35 "F.Fab" user) (33 "B.Fab" user))
 (net 0 "") (net 1 "GND")
${edge(1, 100, 50, 160, 50)} ${edge(2, 160, 50, 160, 90)} ${edge(3, 160, 90, 100, 90)} ${edge(4, 100, 90, 100, 50)}
${part(21, "J1", "Connector_USB:USB_C_Receptacle_Test", "154 64 90", 9.5, 8, [["1", -3, -3], ["2", 3, -3]])}
${part(22, "J2", "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical", "112 70", 3, 5.6, [["1", 0, -1.27], ["2", 0, 1.27]])}
)`;
const boardFeature = (reader, o = {}) => feature("bf", "board-reference", { board: "doc-1", plane: { kind: "plane", plane: "top" }, x: 0, y: 0, z: 5, angle: 0, flip: false, origin: [130, 70], minHole: 1.5, minHeight: 1.5, marks: false, $board: reader.snapshot({ origin: [130, 70], minHole: 1.5, minHeight: 1.5 }), ...o });
/** The board where the model has it, as mcp/host.ts hands it to the planner. */
const standing = (engine, reader) => { const at = builtBoards(engine.state).bf; return { key: "bf", name: "Board", docId: "doc-1", path: "main.kicad_pcb", pose: { frame: at.frame, origin: [130, 70], thickness: at.thickness }, doc: () => reader.doc, readOnly: () => "", write: async () => ({ ok: true, why: "" }) }; };
/** The middle of a part's box in the model, from the faces the Board feature made for it. */
const boxOf = (k, engine, ref) => { const f = measured(k, engine, "bf:parts", "face").filter((x) => x.name.startsWith(`bf:part:${ref}:`)), at = (end) => f.find((x) => x.name.endsWith(end)).i.centroid; return [(at(":x+")[0] + at(":x-")[0]) / 2, (at(":x+")[1] + at(":x-")[1]) / 2, at(":top")[2]]; };

test("a connector is put in line with its hole in the wall: the board is edited, and in the model it stands at the hole", async () => {
  const k = await boot(), reader = new M.BoardReader(G.parseBoard(BOARD));
  let { engine } = await build(k, [...tray(), boardFeature(reader)]);
  const before = boxOf(k, engine, "J1"); near(before[0], 24, 1e-3); near(before[1], 6, 1e-3);
  const bore = measured(k, engine, "wall", "face").find((f) => f.i.surface === "cylinder");
  const target = () => ({ label: "Round face of wall", geometry: aim(k, engine, { kind: "face", body: "wall", name: bore.name }) });
  const go = async (ask, t = null) => {
    const p = A.planBoardMove([standing(engine, reader)], ask, t, { space: "the part studio" });
    if (p.change) { G.applyBoardChanges(reader.doc, [p.change]); reader.update([p.change.id]); }
    engine = (await build(k, [...tray(), boardFeature(reader)], engine)).engine;
    return p;
  };
  let p = await go({ part: "J1", square: true }, target()), now = boxOf(k, engine, "J1");
  near(now[1], HOLE.y, 1e-3, "in line with the hole"); near(now[0], 24, 1e-3, "as far from the wall as it was");
  nearV(p.said.middle_in_model.slice(0, 2), now.slice(0, 2), 1e-3, "what was said is where it is"); near(p.said.middle_in_model[2], 6.6);
  // half a millimetre through the wall's inner face, measured from the middle of the hole's axis
  const c = target().geometry.at[0];
  p = await go({ part: "J1", distance: Math.abs(c - 28) }, target()); now = boxOf(k, engine, "J1");
  near(now[0], 28, 1e-3); near(now[1], HOLE.y, 1e-3);
  // over on the other side its box hangs under the board, still in line
  p = await go({ part: "J1", side: "back" }, target()); now = boxOf(k, engine, "J1");
  near(now[1], HOLE.y, 1e-3); assert.ok(now[2] < 5, "under the board");
  engine.dispose();
});

test("on a board that stands upright, turned and flipped, the part goes where the model says all the same", async () => {
  const k = await boot(), reader = new M.BoardReader(G.parseBoard(BOARD));
  const how = { plane: { kind: "plane", plane: "front" }, x: 3, y: 12, z: -20, angle: 33, flip: true };
  const list = () => [feature("dot", "point", { method: "coordinates", ref: null, x: 11, y: -40, z: 25 }), boardFeature(reader, how)];
  let { engine } = await build(k, list());
  const g = aim(k, engine, { kind: "datum", feature: "dot" });
  const p = A.planBoardMove([standing(engine, reader)], { part: "J2" }, { label: "dot", geometry: g }, { space: "the part studio" });
  G.applyBoardChanges(reader.doc, [p.change]); reader.update([p.change.id]);
  engine = (await build(k, list(), engine)).engine;
  const top = measured(k, engine, "bf:parts", "face").find((f) => f.name === "bf:part:J2:top").i.centroid;
  near(top[0], 11, 1e-3); near(top[2], 25, 1e-3, "right over the point, seen square to the board");
  near(B.placeOf(Array.from(reader.doc.items.values()).find((i) => i.ref === "J2")).rot, 0);
  engine.dispose();
});
