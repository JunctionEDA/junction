// rigid-flex.test.js — rigid-flex boards (pcb-tools/rigid-flex.ts): the project file's flex stackups, the area names,
// the rule areas' layers and keep-outs, the bend line, the checks in the DRC, and the model the outputs read.
// Run: node server/static/tests/rigid-flex.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, RF = P.rigidFlex;
const IU = 1e6;
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); } }
const HEAD = `(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (25 "Edge.Cuts" user))`;
const board = (body) => K.parseDoc(`${HEAD}\n${body}\n)`, "kicad_pcb");
const EDGE = `(gr_rect (start 0 0) (end 60 20) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))`;
const PRO = { junction: { rigid_flex: { stackups: [{ name: "Flex 2L", layers: ["F.Cu", "B.Cu"], copper_thickness: 0.018, core_thickness: 0.025, coverlay_top: 0.0275, coverlay_bottom: 0.0275 }], transition_clearance: 0.75 } } };
const S = RF.rigidFlexSettings(PRO);
const area = (doc, pts, kind, name, side) => { const node = RF.flexAreaNode(doc, pts, kind, name, kind === "flex" ? S.stackups.find((t) => name.endsWith(t.name)) || null : null, side); const c = RF.addFlexAreaChange ? null : null; return node; };
const add = (doc, node) => { const c = P.addedChange(doc, node); K.applyChange(doc, c, IU); return c.id; };
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const codes = (ms) => ms.map((m) => m.code).sort();

test("the project file's stackups, with defaults, and their thickness and minimum bend radius", () => {
  assert.equal(S.stackups.length, 1); const t = S.stackups[0];
  assert.deepEqual(t.layers, ["F.Cu", "B.Cu"]); assert.equal(t.coreMaterial, "Polyimide");
  assert.ok(Math.abs(RF.flexThickness(t) - (2 * 0.018 + 0.025 + 0.055)) < 1e-9);
  assert.ok(Math.abs(RF.minBendRadius(t, S) - RF.flexThickness(t) * 12) < 1e-9, "two layers: 12 times the thickness");
  assert.ok(Math.abs(RF.minBendRadius({ ...t, dynamic: true }, S) - RF.flexThickness(t) * 100) < 1e-9);
  const back = RF.rigidFlexSettings({ junction: { rigid_flex: RF.rigidFlexJson(S) } });
  assert.deepEqual(back, S, "the settings survive the project file");
  assert.deepEqual(RF.rigidFlexSettings(null).stackups, []);
});

test("area names: flex, bend with radius, angle and side, stiffener", () => {
  assert.deepEqual(RF.parseAreaName("Flex: Flex 2L"), { kind: "flex", stackup: "Flex 2L" });
  assert.deepEqual(RF.parseAreaName("Bend: R 1.5 mm, 180°, inner bottom"), { kind: "bend", bend: { radius: 1.5, angle: 180, inner: "bottom" } });
  assert.deepEqual(RF.parseAreaName(RF.bendName({ radius: 2, angle: 90, inner: "top" })).bend, { radius: 2, angle: 90, inner: "top" });
  assert.deepEqual(RF.parseAreaName("Stiffener: FR4 0.3 mm top").stiffener, { material: "FR4", thickness: 0.3, side: "top" });
  assert.equal(RF.parseAreaName("Keepout 1"), null);
});

test("a flex region keeps copper off the layers its stackup lacks; a bend keeps out vias, pads and parts", () => {
  const doc = board(EDGE);
  const f = RF.flexAreaNode(doc, rect(20, 0, 40, 20), "flex", "Flex: Flex 2L", S.stackups[0]);
  assert.deepEqual(K.kid(f, "layers").slice(1), ["In1.Cu", "In2.Cu"]);
  assert.deepEqual(K.kid(f, "keepout").slice(1), [["tracks", "not_allowed"], ["vias", "allowed"], ["pads", "not_allowed"], ["copperpour", "not_allowed"], ["footprints", "allowed"]]);
  assert.equal(K.str(K.kid(f, "name")[1]), "Flex: Flex 2L");
  const b = RF.flexAreaNode(doc, rect(25, 0, 35, 20), "bend", RF.bendName({ radius: 2, angle: 90, inner: "top" }), null);
  assert.deepEqual(K.kid(b, "layers").slice(1), ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]);
  assert.deepEqual(K.kid(b, "keepout").slice(1), [["tracks", "allowed"], ["vias", "not_allowed"], ["pads", "not_allowed"], ["copperpour", "allowed"], ["footprints", "not_allowed"]]);
  // the serialised board reads back as the same areas (KiCad's own rule area grammar)
  add(doc, f); add(doc, b);
  const text = `${HEAD}\n${EDGE}\n${K.serialize(f)}\n${K.serialize(b)}\n)`, again = K.parseDoc(text, "kicad_pcb");
  assert.deepEqual(RF.flexAreas(again).map((a) => [a.kind, a.name]), [["flex", "Flex: Flex 2L"], ["bend", "Bend: R 2 mm, 90°, inner top"]]);
});

test("the bend line runs along the middle of the area, the long way", () => {
  const l = RF.bendLine(rect(25, 0, 35, 20));
  assert.deepEqual([l.a, l.b].map((p) => p.map((v) => Math.round(v * 1000) / 1000)).sort(), [[30, 0], [30, 20]]);
  assert.ok(Math.abs(l.width - 10) < 1e-9);
  const tilted = RF.bendLine([[0, 0], [10, 10], [8, 12], [-2, 2]]);
  assert.ok(Math.abs(Math.abs(tilted.dir[0]) - Math.SQRT1_2) < 1e-6, "a 45° area bends along 45°");
});

test("the checks: a clean rigid-flex board has none", () => {
  const doc = board(EDGE);
  add(doc, RF.flexAreaNode(doc, rect(20, 0, 40, 20), "flex", "Flex: Flex 2L", S.stackups[0]));
  add(doc, RF.flexAreaNode(doc, rect(25, 0, 35, 20), "bend", RF.bendName({ radius: 2, angle: 90, inner: "top" }), null));
  doc.items.forEach(() => {});
  const segOk = `(segment (start 10 10) (end 50 10) (width 0.2) (layer "F.Cu") (net 0) (uuid "t1"))`;
  K.applyChange(doc, P.addedChange(doc, K.parse(segOk)), IU);
  assert.deepEqual(RF.rigidFlexMarkers(doc, null, S), []);
});

test("the checks find what KiCad cannot", () => {
  const doc = board(EDGE + `
  (via (at 20.4 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 0) (uuid "v1"))
  (segment (start 26 2) (end 34 18) (width 0.2) (layer "F.Cu") (net 0) (uuid "t2"))
  (zone (net 0) (net_name "") (layer "B.Cu") (uuid "gz") (hatch edge 0.5) (connect_pads (clearance 0.5)) (min_thickness 0.25) (fill (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy 20 0) (xy 40 0) (xy 40 20) (xy 20 20))))
  (footprint "Lib:C" (layer "F.Cu") (uuid "c1") (at 37 15) (property "Reference" "C1" (at 0 -2 0) (layer "F.SilkS") (uuid "c1r") (effects (font (size 1 1) (thickness 0.15))))
    (pad "1" smd rect (at -0.5 0) (size 0.6 0.6) (layers "F.Cu") (uuid "c1p1")) (pad "2" smd rect (at 0.5 0) (size 0.6 0.6) (layers "F.Cu") (uuid "c1p2")))`);
  add(doc, RF.flexAreaNode(doc, rect(20, 0, 40, 20), "flex", "Flex: Flex 2L", S.stackups[0]));
  add(doc, RF.flexAreaNode(doc, rect(25, 0, 35, 20), "bend", RF.bendName({ radius: 0.5, angle: 90, inner: "top" }), null));   // under 12 x 0.116 mm
  add(doc, RF.flexAreaNode(doc, rect(5, 2, 15, 8), "bend", "Bend: R 3 mm, 90°, inner top", null));                        // on the rigid part
  add(doc, RF.flexAreaNode(doc, rect(50, 0, 55, 20), "flex", "Flex: Missing", null));
  add(doc, RF.flexAreaNode(doc, rect(38, 5, 45, 25), "flex", "Flex: Flex 2L", S.stackups[0]));                              // overlaps, leaves the board
  const ms = RF.rigidFlexMarkers(doc, null, S);
  const c = codes(ms);
  for (const want of ["bend_radius_too_small", "bend_outside_flex", "flex_unknown_stackup", "flex_region_overlap", "flex_region_outside_board", "bend_track_angle", "bend_solid_copper", "flex_transition_clearance", "flex_component_unstiffened"])
    assert.ok(c.includes(want), `${want} in ${c.join(", ")}`);
  const ang = ms.find((m) => m.code === "bend_track_angle"); assert.match(ang.text, /63\.435° from square/);
  const tr = ms.find((m) => m.code === "flex_transition_clearance"); assert.match(tr.text, /^Via 0\.1 mm from the edge of Flex: Flex 2L/);
  // a stiffener under C1 settles it
  add(doc, RF.flexAreaNode(doc, rect(35, 13, 39, 17), "stiffener", RF.stiffenerName({ material: "FR4", thickness: 0.2, side: "bottom" }), null, "bottom"));
  assert.ok(!codes(RF.rigidFlexMarkers(doc, null, S)).includes("flex_component_unstiffened"));
});

test("the checks run in the DRC with the project file's settings, and areas follow a stackup edit", () => {
  const doc = board(EDGE);
  const id = add(doc, RF.flexAreaNode(doc, rect(20, 0, 40, 20), "flex", "Flex: Flex 2L", S.stackups[0]));
  add(doc, RF.flexAreaNode(doc, rect(25, 0, 35, 20), "bend", "Bend: R 0.2 mm, 90°, inner top", null));
  const ds = P.designSettings(JSON.stringify(PRO));
  const all = P.drc(doc, ds, { unconnected: false });
  assert.ok(all.some((m) => m.code === "bend_radius_too_small"), all.map((m) => m.code).join(", "));
  // the stackup now keeps one layer only, and is renamed: the region follows on Setup's OK
  const s2 = { ...S, stackups: [{ ...S.stackups[0], name: "Flex 1L", layers: ["F.Cu"] }] };
  assert.ok(codes(RF.rigidFlexMarkers(doc, null, s2)).includes("flex_unknown_stackup"));
  const ch = RF.syncFlexAreaChanges(doc, s2, new Map([["Flex 2L", "Flex 1L"]]));
  assert.equal(ch.length, 1); for (const c of ch) K.applyChange(doc, c, IU);
  const a = RF.flexAreas(doc).find((x) => x.id === id);
  assert.equal(a.name, "Flex: Flex 1L"); assert.deepEqual(a.layers, ["In1.Cu", "In2.Cu", "B.Cu"]);
  assert.ok(!codes(RF.rigidFlexMarkers(doc, null, s2)).includes("flex_area_rules"));
});

test("the model for the outputs: zones with their stackup, bends with their line and host", () => {
  const doc = board(EDGE);
  const fid = add(doc, RF.flexAreaNode(doc, rect(20, 0, 40, 20), "flex", "Flex: Flex 2L", S.stackups[0]));
  add(doc, RF.flexAreaNode(doc, rect(25, 0, 35, 20), "bend", "Bend: R 2 mm, 90°, inner top", null));
  const m = RF.rigidFlexModel(doc, PRO);
  assert.equal(m.zones.length, 1); assert.equal(m.zones[0].stackup.name, "Flex 2L");
  assert.equal(m.bends[0].zone, fid); assert.ok(m.bends[0].line);
  assert.ok(RF.rigidFlexNotes(m).some((l) => /Flex region "Flex 2L": copper F\.Cu, B\.Cu/.test(l)));
  assert.equal(RF.rigidFlexModel(board(EDGE), PRO), null, "a rigid board");
});

// the fabrication package of a rigid-flex board: the regions drawing, the notes and an IPC-2581C that the schema takes
async function packageTest() {
  const name = "the package adds the rigid-flex Gerber, notes and an IPC-2581C file that validates against the schema";
  try {
    require(path.join(__dirname, "..", "dist", "fab.js"));
    const F = globalThis.KiCadFab, fs = require("fs"), os = require("os"), cp = require("child_process");
    const doc = board(EDGE);
    add(doc, RF.flexAreaNode(doc, rect(20, 0, 40, 20), "flex", "Flex: Flex 2L", S.stackups[0]));
    add(doc, RF.flexAreaNode(doc, rect(25, 0, 35, 20), "bend", "Bend: R 2 mm, 90°, inner top", null));
    add(doc, RF.flexAreaNode(doc, rect(5, 5, 15, 15), "stiffener", RF.stiffenerName({ material: "FR4", thickness: 0.2, side: "bottom" }), null, "bottom"));
    const rigidFlex = RF.rigidFlexModel(doc, PRO);
    const pkg = await F.buildPackage({ doc, setup: null, projectName: "rf", rigidFlex }, { preset: "kicad", includeBom: false, includePlacement: false });
    const byName = new Map(pkg.files.map((f) => [f.name, f]));
    const gbr = byName.get("rf-RigidFlex.gbr"); assert.ok(gbr, pkg.files.map((f) => f.name).join(", "));
    assert.match(gbr.data, /%TF\.FileFunction,Other,Rigid-flex regions bends and stiffeners\*%/); assert.match(gbr.data, /M02\*/);
    const txt = byName.get("rf-RigidFlex.txt").data;
    assert.match(txt, /Flex stackup "Flex 2L": copper F\.Cu, B\.Cu at 18 um/); assert.match(txt, /Bend 1: inner radius 2 mm, 90 degrees, inside of the bend on the top/); assert.match(txt, /Stiffener: FR4 0\.2 mm on the bottom/);
    const xml = byName.get("rf-IPC2581.xml").data; if (process.env.RF_DUMP) require("fs").writeFileSync(process.env.RF_DUMP, xml);
    assert.match(xml, /<StackupZone name="ZONE_Flex 2L" stackupRef="FLEX_Flex 2L"/); assert.match(xml, /<BendArea name="BEND_1"/); assert.match(xml, /<CircularBend innerSide="TOP" innerRadius="2.0" innerAngle="90"/);
    const xsd = path.join(__dirname, "..", "..", "..", "qa", "data", "pcbnew", "ipc2581", "IPC-2581C.xsd");
    let lint = true; try { cp.execFileSync("xmllint", ["--version"], { stdio: "ignore" }); } catch { lint = false; }
    if (lint && fs.existsSync(xsd)) {
      const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rf-")), "rf.xml"); fs.writeFileSync(f, xml);
      const r = cp.spawnSync("xmllint", ["--noout", "--schema", xsd, f], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr.split("\n").slice(0, 12).join("\n"));
    } else console.log("       (xmllint or the IPC-2581C schema is missing: the schema check is skipped)");
    passed++; console.log("  ok   " + name);
  } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); }
}

packageTest().then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
});
