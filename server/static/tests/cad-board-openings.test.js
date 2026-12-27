// Node test for Board openings (mechanical/features/board-openings.ts) and the board-openings service, on the real
// kernel: openings for the connectors that look at a wall, sized from their envelopes, shaped by what they are,
// overridden per part, and FOLLOWING the board: the board's snapshot changes (a connector moves, is swapped for a
// larger footprint, is removed) and the openings are where the board now says.
// Run: node server/static/tests/cad-board-openings.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");
const K = load("domains/mechanical/kernel/index.ts");
const BO = load("domains/mechanical/features/board-openings.ts");
const MF = load("domains/mechanical/services/_manufacture.ts");

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}
const box = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const part = (n, x0, y0, x1, y1, h, o = {}) => ({ n, ref: n, back: false, h, pts: box(x0, y0, x1, y1), ...o });
/** a 60 × 40 board, 1.6 thick: a USB-C sized J1 at the front edge, a header J2 beside it, a chip, a switch at the right edge, an LED */
const snapshot = (parts) => ({
  v: 1, thickness: 1.6, fallback: false, open: 0, skippedHoles: 0, holes: [],
  outlines: [{ outer: box(-30, -20, 30, 20).map((a, i, all) => ({ k: "l", n: `e${i}`, a, b: all[(i + 1) % 4] })), cuts: [] }],
  parts,
});
const PARTS = () => [part("J1", -4.5, -21, 4.5, -13.6, 3.2), part("J2", 12, -21, 22, -18.5, 8.5), part("U1", -20, -20.5, -12, -12, 2), part("SW1", 24, -3, 31, 3, 6), part("D1", 0, 5, 2, 7, 1.8)];
const board = (parts) => ({ id: "b1", type: "board-reference", name: "Board 1", suppressed: false, params: { board: "doc-1", plane: { kind: "plane", plane: "top" }, x: 0, y: 0, z: 0, angle: 0, flip: false, origin: [0, 0], minHole: 1.5, minHeight: 1.5, $board: snapshot(parts) } });
const rect = (x0, y0, x1, y1, p) => ({
  [`${p}1`]: { type: "point", x: x0, y: y0 }, [`${p}2`]: { type: "point", x: x1, y: y0 }, [`${p}3`]: { type: "point", x: x1, y: y1 }, [`${p}4`]: { type: "point", x: x0, y: y1 },
  [`${p}a`]: { type: "line", a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: "line", a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: "line", a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: "line", a: `${p}4`, b: `${p}1` },
});
// a ring of wall round the board, 2 mm thick, its inside 1 mm clear of the board's edge, 12 high
const wall = () => [
  { id: "s1", type: "sketch", name: "s1", suppressed: false, params: { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities: { ...rect(-33, -23, 33, 23, "o"), ...rect(-31, -21, 31, 21, "i") }, constraints: {} } } },
  { id: "e1", type: "extrude", name: "e1", suppressed: false, params: { profile: { sketch: "s1", regions: null }, operation: "new", endType: "blind", depth: 12, flip: false, targets: [] } },
];
const FRONT_IN = { kind: "face", body: "e1", name: "e1:side:ia" }, FRONT_OUT = { kind: "face", body: "e1", name: "e1:side:oa" }, RIGHT_IN = { kind: "face", body: "e1", name: "e1:side:ib" };
const openings = (o = {}) => ({ id: "op", type: "board-openings", name: "Board openings 1", suppressed: false, params: { boards: [], wall: FRONT_IN, include: "auto", parts: "", reach: 3, clearance: 0.5, shape: "auto", radius: 0.5, lightPipe: 3, depth: 0, back: 1, overrides: "", targets: [], ...o } });
const near = (a, b, eps, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} is not ${b}`);
const RING = (66 * 46 - 62 * 42) * 12;
const stadium = (w, h) => (w - h) * h + Math.PI * (h / 2) ** 2;
const rounded = (w, h, r) => w * h - (4 - Math.PI) * r * r;

async function build(parts, o) {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const features = [board(parts), ...wall(), openings(o)];
  const r = await engine.regenerate(features, features.length);
  const report = r.features.find((f) => f.id === "op");
  const made = (engine.state.extras["board-openings"] || {}).op;
  const ring = engine.state.bodies.find((b) => b.id === "e1");
  return { k, engine, r, report, made, volume: ring ? k.volume(ring.shape) : 0, ring };
}

test("what a part is and the shape its opening gets, and overrides as text or as an object", () => {
  assert.deepEqual(["J1", "USB2", "P3", "SW1", "BTN2", "D4", "LED1", "U7", "R1", "C?~1a2b"].map(BO.partKind), ["connector", "connector", "connector", "switch", "switch", "led", "led", "other", "other", "other"]);
  assert.equal(BO.autoShape("connector", "J1", 9, 3.2, false), "stadium");
  assert.equal(BO.autoShape("connector", "J2", 10, 8.5, false), "rectangle");
  assert.equal(BO.autoShape("switch", "SW1", 6, 6, false), "round"); assert.equal(BO.autoShape("switch", "SW1", 9, 4, false), "rectangle");
  assert.equal(BO.autoShape("led", "D1", 2, 2, false), "round"); assert.equal(BO.autoShape("other", "C1", 8, 8, true), "round");
  const t = BO.parseOverrides("J1: stadium, clearance 0.3; SW1: round\nD1: skip; J2: rectangle, radius 1, width 12, height=6, dx -1");
  assert.deepEqual(t.by, { J1: { shape: "stadium", clearance: 0.3 }, SW1: { shape: "round" }, D1: { skip: true }, J2: { shape: "rectangle", radius: 1, width: 12, height: 6, dx: -1 } });
  assert.deepEqual(t.problems, []);
  assert.deepEqual(BO.parseOverrides({ J1: { shape: "round", width: 5 }, D1: { skip: true } }).by, { J1: { shape: "round", width: 5 }, D1: { skip: true } });
  assert.match(BO.parseOverrides("J1: oval").problems[0], /"oval" is not understood/);
  assert.match(BO.parseOverrides({ J1: { shape: "oval" } }).problems[0], /shape is rectangle, stadium or round/);
});

test("the connectors that look at the picked wall get openings sized from their envelopes; the others get none", async () => {
  const m = await build(PARTS());
  assert.equal(m.report.status, "ok", m.report.message);
  // J1 (9 × 3.2 at the wall) is a stadium 10 × 4.2; J2 (10 × 8.5) a rectangle 11 × 9.5 with 0.5 corners; the chip near
  // the wall is no connector; the switch looks at another wall; the LED is nowhere near
  assert.deepEqual(m.made.openings.map((o) => [o.part, o.kind, o.shape, Math.max(o.width, o.height), Math.min(o.width, o.height), o.radius, o.cut]), [["J1", "connector", "stadium", 10, 4.2, 2.1, true], ["J2", "connector", "rectangle", 11, 9.5, 0.5, true]]);
  const [j1, j2] = m.made.openings;
  // on the wall's inside face (y = -21), in the middle of each part: J1 spans z 1.6 … 4.8, J2 1.6 … 10.1
  assert.deepEqual(j1.centre, [0, -21, 3.2]); assert.deepEqual(j2.centre, [17, -21, 5.85]);
  assert.deepEqual(j1.direction, [0, -1, 0]); near(j1.gap, 0, 1e-6);
  // exactly those two holes went out of the 2 mm wall
  near(RING - m.volume, 2 * (stadium(10, 4.2) + rounded(11, 9.5, 0.5)), 0.02, "volume cut");
  assert.match(m.report.info || JSON.stringify(m.report), /2 openings: J1 \(stadium .*\), J2 \(rectangle .*\)\. They follow the board\./);
  // the same from the wall's outside face: the direction is still from the board outwards
  const out = await build(PARTS(), { wall: FRONT_OUT });
  assert.deepEqual(out.made.openings.map((o) => [o.part, o.gap, o.direction]), [["J1", 2, [0, -1, 0]], ["J2", 2, [0, -1, 0]]]);
  near(RING - out.volume, 2 * (stadium(10, 4.2) + rounded(11, 9.5, 0.5)), 0.02, "volume cut from the outside face");
  // the right wall: the switch (7 × 6 seen from the side: y -3 … 3, z 1.6 … 7.6): 6 × 6, so a round hole of 7
  const right = await build(PARTS(), { wall: RIGHT_IN });
  assert.deepEqual(right.made.openings.map((o) => [o.part, o.shape, o.width, o.centre]), [["SW1", "round", 7, [31, 0, 4.6]]]);
  near(RING - right.volume, 2 * Math.PI * 3.5 ** 2, 0.05, "the switch's hole");
});

test("the openings FOLLOW the board: a connector moves, is swapped for a larger one, is removed, and one is added", async () => {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  let mesh = null;
  const run = async (parts) => {
    const features = [board(parts), ...wall(), openings()];
    const r = await engine.regenerate(features, features.length);
    assert.equal(r.features.find((f) => f.id === "op").status === "error", false, r.features.find((f) => f.id === "op").message);
    mesh = r.bodies.find((q) => q.id === "e1").mesh || mesh;
    return { made: engine.state.extras["board-openings"].op, volume: k.volume(engine.state.bodies.find((b) => b.id === "e1").shape), report: r.features.find((f) => f.id === "op") };
  };
  const a = await run(PARTS());
  assert.deepEqual(a.made.openings.find((o) => o.part === "J1").centre, [0, -21, 3.2]);
  // the board editor moved J1 by -8 mm in x: only the snapshot changed, nothing in the part studio
  const moved = PARTS(); moved[0] = part("J1", -12.5, -21, -3.5, -13.6, 3.2);
  const b = await run(moved);
  assert.deepEqual(b.made.openings.find((o) => o.part === "J1").centre, [-8, -21, 3.2], "the opening went with the connector");
  near(b.volume, a.volume, 0.02, "the same holes, elsewhere");
  // the old place is wall again: a probe there is inside the ring
  // a point is in the wall when a ray from it crosses the wall's surface an odd number of times
  const probe = (x) => { const c = new MF.Caster(mesh, [0, 0, 1]); let n = 0, at = [x, -22, 3.2 + 0.0137]; for (;;) { const h = c.first(at, 1e-6); if (!h) break; n++; at = [at[0], at[1], at[2] + h.distance]; } return n % 2 === 1; };
  assert.equal(probe(0), true, "x = 0 is solid wall now"); assert.equal(probe(-8), false, "x = -8 is open");
  // J1 swapped for a barrel jack: 9 wide, 11 high: a rectangle now
  const swapped = PARTS(); swapped[0] = part("J1", -4.5, -21, 4.5, -7, 11);
  const c = await run(swapped);
  const j1 = c.made.openings.find((o) => o.part === "J1");
  assert.deepEqual([j1.shape, Math.max(j1.width, j1.height), Math.min(j1.width, j1.height), j1.centre], ["rectangle", 12, 10, [0, -21, 7.1]]);
  // 12 high from z 1.1: the ring's top is at 12, so 10.9 of it is in the wall, with two rounded corners
  near(RING - c.volume, 2 * (10 * 10.9 - (2 - Math.PI / 2) * 0.25 + rounded(11, 9.5, 0.5)), 0.05, "the jack's opening");
  // J1 removed: its opening is gone; a new connector at the wall gets one
  const without = PARTS().slice(1); without.push(part("J7", -26, -21, -22, -17, 5));
  const d = await run(without);
  assert.deepEqual(d.made.openings.map((o) => o.part), ["J2", "J7"]);
  assert.equal(probe(0), true); assert.equal(probe(-24), false);
  // nothing left at that wall: a note, not an error, and the wall is whole
  const none = await run([part("U1", -20, -20.5, -12, -12, 2)]);
  assert.equal(none.report.status, "warning"); assert.match(none.report.message, /No connector, switch or LED of the board comes within 3 mm of that face/);
  near(none.volume, RING, 1e-6);
});

test("overrides, named parts, every part near the wall, one shape for all, and an LED's light pipe through a lid", async () => {
  const o = await build(PARTS(), { overrides: "J1: rectangle, radius 0, clearance 1; J2: skip; J9: round" });
  assert.deepEqual(o.made.openings.map((x) => [x.part, x.shape, Math.max(x.width, x.height), Math.min(x.width, x.height), x.radius]), [["J1", "rectangle", 11, 5.2, 0]]);
  near(RING - o.volume, 2 * 11 * 5.2, 0.02);
  assert.deepEqual(o.made.skipped.map((s) => s.part).sort(), ["J2", "J9"]);
  assert.equal(o.report.status, "warning"); assert.match(o.report.message, /J9 has an override but is not on the board/);
  const obj = await build(PARTS(), { overrides: { J1: { shape: "round", width: 6 }, J2: { skip: true } } });
  assert.deepEqual(obj.made.openings.map((x) => [x.part, x.shape, x.width]), [["J1", "round", 6]]);
  // exactly the named parts, wherever they stand: the chip, which auto leaves alone
  const named = await build(PARTS(), { parts: "U1, J1, X5" });
  assert.deepEqual(named.made.openings.map((x) => x.part), ["J1", "U1"]);
  assert.match(named.report.message, /X5 is not on the board/);
  const all = await build(PARTS(), { include: "all" });
  assert.deepEqual(all.made.openings.map((x) => x.part), ["J1", "J2", "U1"]);
  const round = await build(PARTS(), { shape: "round", clearance: 0 });
  assert.deepEqual(round.made.openings.map((x) => [x.shape, x.width]), [["round", 9], ["round", 10]]);
  // a lid over the board, 12 … 14: the LED (2 × 2, 1.8 high) is far below it, so it is named; its hole is the light pipe's 3 mm
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const lid = [
    { id: "s2", type: "sketch", name: "s2", suppressed: false, params: { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities: rect(-33, -23, 33, 23, "l"), constraints: {} } } },
    { id: "pl", type: "plane", name: "pl", suppressed: false, params: { method: "offset", base: { kind: "plane", plane: "top" }, distance: 12 } },
  ];
  void lid;
  const features = [board(PARTS()), { id: "s2", type: "sketch", name: "s2", suppressed: false, params: { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities: rect(-33, -23, 33, 23, "l"), constraints: {} } } },
    { id: "lid", type: "extrude", name: "lid", suppressed: false, params: { profile: { sketch: "s2", regions: null }, operation: "new", endType: "blind", depth: 2, flip: true, targets: [] } },
    openings({ wall: { kind: "face", body: "lid", name: "lid:start:la" }, parts: "D1", targets: ["lid"] })];
  const r = await engine.regenerate(features, features.length);
  const rep = r.features.find((f) => f.id === "op");
  assert.notEqual(rep.status, "error", rep.message);
  const led = engine.state.extras["board-openings"].op.openings[0];
  assert.deepEqual([led.part, led.kind, led.shape, led.width, led.centre[0], led.centre[1]], ["D1", "led", "round", 3, 1, 6]);
  near(66 * 46 * 2 - k.volume(engine.state.bodies.find((b) => b.id === "lid").shape), Math.PI * 1.5 ** 2 * 2, 0.02, "the light pipe's hole through the lid");
});

test("the service: what the features made, and the board's parts a body would run into (keep-out from mechanics)", async () => {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  // a rib across the board, 2 mm above the laminate's top: it runs into the header (8.5 high) and clears the chip by 2 - 2 = … the chip is 2 high: it touches
  const rib = [
    { id: "s3", type: "sketch", name: "s3", suppressed: false, params: { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities: rect(-25, -20, 25, -16, "k"), constraints: {} } } },
    { id: "rib0", type: "extrude", name: "rib0", suppressed: false, params: { profile: { sketch: "s3", regions: null }, operation: "new", endType: "blind", depth: 12, flip: false, targets: [] } },
    { id: "s4", type: "sketch", name: "s4", suppressed: false, params: { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities: rect(-26, -21, 26, -15, "m"), constraints: {} } } },
    { id: "trim", type: "extrude", name: "trim", suppressed: false, params: { profile: { sketch: "s4", regions: null }, operation: "remove", endType: "blind", depth: 4.1, flip: false, targets: ["rib0"] } },
  ];
  const features = [board(PARTS()), ...wall(), openings(), ...rib];
  const r = await engine.regenerate(features, features.length);
  assert.ok(r.features.every((f) => f.status !== "error"), JSON.stringify(r.features.filter((f) => f.status === "error")));
  const call = async (args) => { const mine = []; k.scope = mine; try { return await K.SERVICES.find((s) => s.name === "board-openings").run({ oc: k.oc, k, state: engine.state, fail: (m) => new Error(m) }, args); } finally { k.scope = null; for (const o of mine.reverse()) { try { o.delete(); } catch (e) { /* gone */ } } } };
  const plain = await call({});
  assert.deepEqual(plain.features.op.openings.map((o) => o.part), ["J1", "J2"]); assert.equal(plain.keepout, undefined);
  // the rib is z 4.1 … 12 over y -20 … -16: J1 tops out at 4.8 (in it), J2 at 10.1 (in it), the chip at 3.6 (0.5 under it)
  const ko = (await call({ keepout: { body: "rib0", clearance: 1 } })).keepout;
  assert.equal(ko.parts, 5);
  assert.deepEqual(ko.findings.map((f) => [f.part, f.kind]), [["J1", "collides"], ["J2", "collides"], ["U1", "close"]]);
  near(ko.findings[0].overlap, 9 * 4 * 0.7, 0.02, "J1's overlap"); near(ko.findings[2].distance, 0.5, 1e-3, "the chip's room");
  assert.equal((await call({ keepout: { body: "rib0" } })).keepout.findings.length, 2);
  await assert.rejects(() => call({ keepout: { body: "nope" } }), /no longer exists/);
});
