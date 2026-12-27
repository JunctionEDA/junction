// Node test for the manufacturability checks (mechanical/services/_manufacture.ts and the worker services
// check-print, check-cnc, check-sheet; the cad_check kinds print, cnc, sheet of mcp/analysis-checks.ts), on bodies
// built by the real kernel, with the numbers worked out by hand.
// Run: node server/static/tests/cad-manufacture.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");
const K = load("domains/mechanical/kernel/index.ts");
const MF = load("domains/mechanical/services/_manufacture.ts");
const CHECKS = load("domains/mechanical/mcp/analysis-checks.ts");

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}
const poly = (pts, p) => { const e = {}; pts.forEach((q, i) => { e[`${p}${i}`] = { type: "point", x: q[0], y: q[1] }; }); pts.forEach((_q, i) => { e[`${p}l${i}`] = { type: "line", a: `${p}${i}`, b: `${p}${(i + 1) % pts.length}` }; }); return e; };
const rect = (x0, y0, x1, y1, p) => poly([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], p);
const circle = (id, x, y, r) => ({ [`${id}c`]: { type: "point", x, y }, [id]: { type: "circle", center: `${id}c`, r } });
const sketch = (id, entities, plane = "top") => ({ id, type: "sketch", name: id, suppressed: false, params: { plane: { kind: "plane", plane }, sketch: { version: 1, entities, constraints: {} } } });
const extrude = (id, sk, depth, o = {}) => ({ id, type: "extrude", name: id, suppressed: false, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth, flip: false, targets: [], ...o } });
async function model(features) {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const r = await engine.regenerate(features, features.length);
  assert.ok(r.features.every((f) => f.status === "ok"), JSON.stringify(r.features));
  const call = async (name, args) => {
    const svc = K.SERVICES.find((s) => s.name === name);
    assert.ok(svc, `service ${name}`);
    const mine = []; k.scope = mine;
    try { return await svc.run({ oc: k.oc, k, state: engine.state, fail: (m) => new Error(m) }, args); }
    finally { k.scope = null; for (const o of mine.reverse()) { try { o.delete(); } catch (e) { /* gone */ } } }
  };
  return { k, engine, call, bodies: r.bodies };
}
const near = (a, b, eps, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} is not ${b}`);

/** An L on its side, drawn on the front plane and 20 mm deep: a 10 × 30 column with a 20 × 10 arm at its top. */
const gamma = () => [sketch("s", poly([[0, 0], [10, 0], [10, 20], [30, 20], [30, 30], [0, 30]], "g"), "front"), extrude("L", "s", 20)];

test("the services are registered, and the reference page says how to ask", () => {
  for (const n of ["check-print", "check-cnc", "check-sheet"]) assert.ok(K.SERVICES.some((s) => s.name === n), n);
  assert.deepEqual(CHECKS.ANALYSIS_CHECKS.slice(-3), ["print", "cnc", "sheet"]);
  const page = CHECKS.manufacturePage();
  assert.match(page, /max_overhang/); assert.match(page, /setups/); assert.match(page, /min_slot_ratio/);
});

test("print: an overhanging L reports the area under its arm, the support it needs, the bed and a better way up", async () => {
  const m = await model(gamma());
  const mesh = m.bodies[0].mesh;
  // which way the drawing's "up" points in the model: the arm is at the top of the column
  const box = mesh.bbox, tall = [box[3] - box[0], box[4] - box[1], box[5] - box[2]];
  assert.deepEqual(tall.map((v) => Math.round(v)).sort((a, b) => a - b), [20, 30, 30]);
  const r = await m.call("check-print", { direction: "z", values: true });
  const b = r.bodies[0];
  assert.equal(r.bodies.length, 1);
  // the arm's underside: 20 long × 20 deep, 20 above the bed
  near(b.overhang_area, 400, 1e-3, "overhang area");
  near(b.support_volume, 8000, 1e-2, "support volume");
  near(b.bed_area, 200, 1e-3, "bed area");
  assert.deepEqual(b.size.slice().sort((x, y) => x - y), [20, 30, 30]);
  assert.equal(b.fits, true);
  assert.equal(b.faces.length, 1); assert.equal(b.faces[0].kind, "bridge"); near(b.faces[0].max_angle, 90, 1e-6); near(b.faces[0].span, 20, 1e-3, "span"); near(b.longest_bridge, 20, 1e-3);
  near(b.faces[0].at[2], 20, 1e-3, "the underside is 20 mm up");
  const f = b.findings.find((x) => x.kind === "bridge");
  assert.equal(f.severity, "problem"); assert.equal(f.face, b.faces[0].name); assert.match(f.text, /flat ceiling 20 mm across.*more than the 10 mm a printer bridges/);
  // the per-vertex values are in the mesh's order: 90 on the underside, 0 on the bed and on the walls
  assert.ok(b.values instanceof Float32Array); assert.equal(b.values.length, mesh.positions.length / 3);
  let hang = 0, max = 0;
  for (let i = 0; i < b.values.length; i++) { if (b.values[i] > 45) { hang++; near(mesh.positions[i * 3 + 2], 20, 1e-4, "an overhanging vertex is on the underside"); } max = Math.max(max, b.values[i]); }
  assert.ok(hang >= 4); near(max, 90, 1e-3);
  // a better way up: on its back or its side nothing overhangs
  const best = b.orientations[0];
  assert.equal(best.overhang_area, 0); assert.equal(best.support_volume, 0); assert.ok(best.bed_area >= 400);
  assert.match(b.findings.find((x) => x.kind === "orientation").text, /A better way up: face .* on the bed.*needs about 0 mm3 of support .* against 8000 mm3/);
  // laid the way the search says, nothing is wrong
  const turned = (await m.call("check-print", { direction: best.up })).bodies[0];
  assert.equal(turned.overhang_area, 0); assert.deepEqual(turned.findings.filter((x) => x.severity !== "info"), []);
  // a bridge the printer can span is said, not complained about; a small printer is
  const wide = (await m.call("check-print", { max_bridge: 25, printer: [25, 25, 25] })).bodies[0];
  assert.equal(wide.findings.find((x) => x.kind === "bridge").severity, "info");
  assert.equal(wide.fits, false); assert.match(wide.findings.find((x) => x.kind === "volume").text, /larger than the printer's 25 x 25 x 25 mm/);
});

test("print: a sloped face under the limit is fine and over it is an overhang; thin walls, small holes and bodies too close", async () => {
  // a wedge: its sloping underside leans 60° from upright (30° from flat)
  const wedge = await model([sketch("s", poly([[0, 0], [10, 0], [10, 30], [0, 30 - 10 * Math.tan(Math.PI / 6) * 3]], "w"), "front"), extrude("W", "s", 10)]);
  void wedge;
  const tilt = await model([sketch("s", poly([[0, 0], [10, 0], [10 + 20 * Math.tan(Math.PI / 3), 20], [20 * Math.tan(Math.PI / 3), 20]], "w"), "front"), extrude("W", "s", 10)]);
  const lean = (await tilt.call("check-print", {})).bodies[0];
  assert.equal(lean.faces.length, 1); assert.equal(lean.faces[0].kind, "overhang"); near(lean.faces[0].max_angle, 60, 1e-3, "lean");
  near(lean.overhang_area, (20 / Math.cos(Math.PI / 3)) * 10, 1e-2, "the sloping face");
  // the column under it: half of 34.64 × 20 × 10
  near(lean.support_volume, 0.5 * 20 * Math.tan(Math.PI / 3) * 20 * 10, 1, "support under the slope");
  assert.equal((await tilt.call("check-print", { max_overhang: 65 })).bodies[0].overhang_area, 0);
  // a plate with a 0.3 mm fin, a ⌀1 hole, and a second body 0.1 mm away
  const m = await model([
    sketch("s1", { ...rect(0, 0, 30, 20, "r"), ...circle("h", 8, 10, 0.5) }), extrude("plate", "s1", 4),
    sketch("s2", rect(20, 5, 20.3, 15, "f")), extrude("fin", "s2", 12, { operation: "add" }),
    sketch("s3", rect(30.1, 0, 40, 20, "q")), extrude("other", "s3", 4),
  ]);
  const r = await m.call("check-print", {});
  const plate = r.bodies[0];
  near(plate.min_wall, 0.3, 1e-3, "the fin"); assert.match(plate.findings.find((x) => x.kind === "thin").text, /0\.3 mm thin .* thinner than the 0\.4 mm nozzle/);
  assert.equal(plate.small_holes.length, 1); near(plate.small_holes[0].diameter, 1, 1e-3); assert.match(plate.findings.find((x) => x.kind === "hole").text, /is 1 mm wide/);
  assert.equal(r.clearances.length, 1); near(r.clearances[0].distance, 0.1, 1e-6);
  assert.match(r.findings[0].text, /0\.1 mm apart .* fuse under 0\.3 mm/);
});

/** a 40 × 30 × 10 block with a 20 × 10 pocket 6 deep, open at z = 0 (cut from the sketch plane upward) */
const pocketed = (extra = []) => [sketch("s1", rect(0, 0, 40, 30, "r")), extrude("blk", "s1", 10), sketch("s2", rect(10, 10, 30, 20, "p")), extrude("pocket", "s2", 6, { operation: "remove" }), ...extra];

test("cnc: sharp inside corners along the tool, the pocket's depth, and what a setup cannot reach", async () => {
  const m = await model(pocketed());
  const mesh = m.bodies[0].mesh;
  near(mesh.bbox[5] - mesh.bbox[2], 10, 1e-6);
  // which way the pocket opens: its floor's normal
  const floor = load("domains/mechanical/mcp/select.ts").summarise(mesh, "face").find((f) => f.type === "plane" && Math.abs(f.area - 200) < 1e-3 && Math.abs(Math.abs(f.normal[2]) - 1) < 1e-6);
  assert.ok(floor, "the pocket's floor");
  const open = [0, 0, floor.normal[2]], shut = [0, 0, -floor.normal[2]];
  const r = (await m.call("check-cnc", { setups: [open], tool_diameter: 3, values: true })).bodies[0];
  // four vertical corners with no radius; the floor-to-wall corners are a flat cutter's own
  assert.equal(r.sharp_corners.length, 4); assert.ok(r.sharp_corners.every((c) => c.along_tool && Math.abs(c.length - 6) < 1e-3));
  assert.equal(r.findings.filter((f) => f.kind === "sharp_corner").length, 4);
  assert.match(r.findings[0].text, /sharp and runs along the tool: a round cutter leaves at least its own radius \(1\.5 mm\)/);
  assert.equal(r.pockets.length, 1); near(r.pockets[0].depth, 6, 1e-3); near(r.pockets[0].ratio, 2, 1e-6); assert.equal(r.pockets[0].face, floor.name);
  assert.equal(r.unreachable_area, 0); assert.equal(r.unreachable.length, 0);
  assert.ok(r.values.every((v) => v === 0));
  // a 1 mm cutter makes that pocket 6 diameters deep
  const thin = (await m.call("check-cnc", { setups: [open], tool_diameter: 1 })).bodies[0];
  assert.match(thin.findings.find((f) => f.kind === "deep_pocket").text, /lies 6 mm below its walls: 6 times the 1 mm cutter, over the 4 asked for/);
  // from the other side only, the pocket is an undercut: its floor (200) and its four walls (2 × 20 × 6 + 2 × 10 × 6)
  const blind = (await m.call("check-cnc", { setups: [shut], values: true })).bodies[0];
  near(blind.unreachable_area, 200 + 360, 1e-2, "unreachable");
  assert.equal(blind.unreachable.length, 5); assert.equal(blind.unreachable[0].face, floor.name);
  assert.match(blind.findings.find((f) => f.kind === "undercut").text, /200 mm2 of face .* cannot be reached .* an undercut/);
  assert.ok(Array.from(blind.values).some((v) => v === 1));
  // with both setups everything is reached again
  assert.equal((await m.call("check-cnc", { setups: [open, shut] })).bodies[0].unreachable_area, 0);
});

test("cnc: an inside radius under the cutter's, and a hole along no setup", async () => {
  // the front plane's normal points out of the block: the cross hole is drilled the other way
  for (const FLIP of [false, true]) {
    try { await model([sketch("s1", rect(0, 0, 40, 30, "r")), extrude("blk", "s1", 10), sketch("s3", circle("h", 20, 5, 1.5), "front"), extrude("cross", "s3", 40, { operation: "remove", endType: "through", flip: FLIP })]); globalThis.FLIP = FLIP; break; } catch (e) { /* the other way */ }
  }
  const FLIP = globalThis.FLIP;
  const m = await model([
    sketch("s1", rect(0, 0, 40, 30, "r")), extrude("blk", "s1", 10), sketch("s2", rect(10, 10, 30, 20, "p")), extrude("pocket", "s2", 6, { operation: "remove" }),
    sketch("s3", circle("h", 5, 5, 1.5), "front"), extrude("cross", "s3", 40, { operation: "remove", endType: "through", flip: FLIP }),
  ]);
  const mesh = m.bodies[0].mesh, S = load("domains/mechanical/mcp/select.ts");
  const floor = S.summarise(mesh, "face").find((f) => f.type === "plane" && Math.abs(f.area - 200) < 1e-3 && Math.abs(Math.abs(f.normal[2]) - 1) < 1e-6);
  assert.ok(floor, JSON.stringify(S.summarise(mesh, "face").map((f) => [f.type, f.area, f.normal || f.axis, f.at])));
  const r = (await m.call("check-cnc", { setups: [[0, 0, floor.normal[2]]] })).bodies[0];
  const hole = r.findings.find((f) => f.kind === "hole_axis");
  assert.ok(hole, JSON.stringify(r.findings.map((f) => f.kind))); assert.match(hole.text, /\(3 mm\).*needs a setup of its own/);
  // the pure function on a filleted pocket: radius 1 against a ⌀3 cutter
  const edges = S.summarise(mesh, "edge").filter((e) => e.type === "line" && Math.abs(e.axis[2]) > 0.999 && Math.abs(e.length - 6) < 1e-3);
  assert.equal(edges.length, 4);
  const filleted = await model([...pocketed(), { id: "fl", type: "fillet", name: "fl", suppressed: false, params: { edges: edges.map((e) => ({ kind: "edge", body: "blk", name: e.name })), radius: 1 } }]);
  const f = MF.cncCheck(filleted.bodies[0].mesh, { setups: [[0, 0, floor.normal[2]]], tool_diameter: 3 });
  assert.equal(f.sharp_corners.length, 0); assert.equal(f.tight_radii.length, 4); near(f.min_internal_radius, 1, 1e-3);
  assert.match(f.findings[0].text, /inside radius .* is 1 mm: under the 1\.5 mm radius of a 3 mm cutter/);
  assert.equal(MF.cncCheck(filleted.bodies[0].mesh, { setups: [[0, 0, floor.normal[2]]], tool_diameter: 2 }).tight_radii.length, 0);
});

test("sheet: a hole narrower than the sheet, a narrow slot and a narrow web", async () => {
  // 3 mm sheet, 60 × 40: a ⌀2 hole, a ⌀5 hole, a 1.5 × 20 slot, and a ⌀5 hole 1 mm from the edge
  const m = await model([sketch("s", { ...rect(0, 0, 60, 40, "r"), ...circle("a", 10, 10, 1), ...circle("b", 10, 30, 2.5), ...rect(30, 10, 31.5, 30, "s"), ...circle("c", 56.5, 20, 2.5) }), extrude("sheet", "s", 3)]);
  const r = (await m.call("check-sheet", { values: true })).bodies[0];
  near(r.thickness, 3, 1e-6); near(Math.abs(r.normal[2]), 1, 1e-6);
  assert.deepEqual(r.holes.map((h) => h.diameter), [2, 5, 5]);
  const hole = r.findings.filter((f) => f.kind === "hole");
  assert.equal(hole.length, 1); assert.match(hole[0].text, /is 2 mm wide in 3 mm sheet: under the 3 mm/);
  const slot = r.findings.filter((f) => f.kind === "slot");
  assert.ok(slot.length >= 1); near(slot[0].value, 1.5, 1e-3, "slot width"); assert.ok(r.slots.some((s) => Math.abs(s.width - 20) < 1e-3), "the slot's length is the gap across its short walls");
  near(r.min_web, 1, 0.02, "the strip between the hole and the edge");
  assert.match(r.findings.find((f) => f.kind === "web").text, /mm of material is left behind the cut/);
  assert.equal(r.values.length, m.bodies[0].mesh.positions.length / 3);
  // thicker limits off: a 1:0.5 hole rule passes the ⌀2 hole
  assert.equal((await m.call("check-sheet", { min_hole_ratio: 0.5, min_slot_ratio: 0.5, min_web_ratio: 0.3 })).bodies[0].findings.length, 0);
  // a block with a pocket is not sheet work: its edges are not all through cuts
  const blk = (await (await model(pocketed())).call("check-sheet", {})).bodies[0];
  assert.ok(blk.findings.some((f) => f.kind === "not_through"));
});

test("cad_check: print, cnc and sheet as the assistant asks for them, with findings in sentences", async () => {
  const m = await model(gamma());
  const parts = [{ name: "L", body: "L", mesh: m.bodies[0].mesh, shape: m.engine.state.bodies[0].shape }];
  const out = {}, findings = [];
  CHECKS.analysisChecks(m.k, parts, "body", { limits: { max_overhang: 50, setups: ["z", "-z"] } }, ["print", "cnc", "sheet"], out, findings, (t) => new Error(t));
  near(out.print[0].overhang_area, 400, 1e-3); assert.equal(out.print[0].body, "L"); assert.equal(out.print[0].values, undefined);
  assert.ok(out.print[0].orientations.length >= 2); assert.match(out.print_note, /Up is \[0, 0, 1\]/);
  assert.ok(findings.some((f) => /^L: Face .* flat ceiling 20 mm across/.test(f)));
  // the L's inside corner is a floor-to-wall corner of neither setup's … it is: the arm's underside faces -z
  assert.equal(out.cnc[0].sharp_corners.length, 0); assert.equal(out.cnc[0].unreachable_area, 0);
  assert.ok(Array.isArray(out.sheet) && out.sheet[0].thickness > 0);
  assert.throws(() => CHECKS.analysisChecks(m.k, parts, "body", { limits: { direction: "up" } }, ["print"], {}, [], (t) => new Error(t)), /limits\.direction/);
});
