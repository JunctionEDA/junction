// hdi.test.js — HDI workflows (pcb-tools/hdi.ts): the project file's HDI settings, the sequential lamination of a
// 2+2+2 board, which via spans each press allows, the HDI checks in the DRC (laminable spans, microvias outside the
// build-up, drill range and depth, stacking, via in pad, lamination cycles), the report and the via-in-pad fix.
// Run: node server/static/tests/hdi.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, H = P.hdi;
const IU = 1e6;
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); } }

// six layers: F.Cu | 0.07 prepreg | In1 | 0.07 prepreg | In2 | 0.8 core | In3 | 0.07 prepreg | In4 | 0.07 prepreg | B.Cu
const cu = (n) => `(layer "${n}" (type "copper") (thickness 0.018))`;
const di = (i, t, th) => `(layer "dielectric ${i}" (type "${t}") (thickness ${th}) (material "FR4") (epsilon_r 4.4))`;
const STACK = `(stackup ${cu("F.Cu")} ${di(1, "prepreg", 0.07)} ${cu("In1.Cu")} ${di(2, "prepreg", 0.07)} ${cu("In2.Cu")} ${di(3, "core", 0.8)} ${cu("In3.Cu")} ${di(4, "prepreg", 0.07)} ${cu("In4.Cu")} ${di(5, "prepreg", 0.07)} ${cu("B.Cu")})`;
const HEAD = `(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness 1.2))
  (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (8 "In3.Cu" signal) (10 "In4.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (25 "Edge.Cuts" user))
  (setup ${STACK})
  (net 0 "") (net 1 "A")`;
const board = (body) => { const d = K.parseDoc(`${HEAD}\n${body}\n)`, "kicad_pcb"); if (!d.setupNode) { const t = K.parse(`${HEAD}\n)`); d.setupNode = K.kid(t, "setup"); } return d; };
const via = (id, type, x, y, a, b, drill = 0.1, extra = "") => `(via ${type === "through" ? "" : type} (at ${x} ${y}) (size ${drill + 0.15}) (drill ${drill}) (layers "${a}" "${b}") ${extra} (net 1) (uuid "${id}"))`;
const FP = `(footprint "R_0402" (layer "F.Cu") (at 30 30) (uuid "fp1") (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS") (uuid "r1") (effects (font (size 1 1))))
  (pad "1" smd roundrect (at -0.5 0) (size 0.6 0.6) (layers "F.Cu" "F.Mask" "F.Paste") (net 1 "A") (uuid "p1"))
  (pad "2" smd roundrect (at 0.5 0) (size 0.6 0.6) (layers "F.Cu" "F.Mask" "F.Paste") (net 0 "") (uuid "p2")))`;
const PRO = { junction: { hdi: { build_up: 2, stacked: "staggered", via_in_pad: "filled_capped", max_cycles: 3, microvia_drill_min: 0.075, microvia_drill_max: 0.15, microvia_aspect_max: 1, laser_depth_max: 0.1 } } };
const S = H.hdiSettings(PRO);
const codes = (ms) => ms.map((m) => m.code).sort();

test("settings: read with defaults, survive the project file, merge partial changes", () => {
  assert.equal(S.buildUp, 2); assert.equal(S.stacked, "staggered"); assert.equal(S.viaInPad, "filled_capped"); assert.equal(S.microviasCopperFilled, true);
  assert.deepEqual(H.hdiSettings({ junction: { hdi: H.hdiJson(S) } }), S);
  assert.equal(H.hdiSettings(null).buildUp, 0);
  const m = H.mergeHdi(S, { build_up: 1, viaInPad: "filled", stacked: "nonsense" });
  assert.equal(m.buildUp, 1); assert.equal(m.viaInPad, "filled"); assert.equal(m.stacked, "staggered", "an unknown value keeps the current one");
});

test("the lamination of a 2+2+2 board: presses, drillable spans, laser pairs", () => {
  const d = board("");
  const m = H.hdiModel(d, S);
  assert.equal(m.structure, "2+2+2");
  assert.deepEqual(m.presses.map((p) => `${p.top}-${p.bottom}`), ["In1.Cu-In4.Cu", "F.Cu-B.Cu"]);
  const span = ([a, b]) => `${m.copper[a]}-${m.copper[b]}`;
  assert.deepEqual(m.mechanical.map(span).sort(), ["F.Cu-B.Cu", "In1.Cu-In4.Cu", "In2.Cu-In3.Cu"].sort(), "the core laminate, then each press's sub-stack");
  assert.deepEqual(m.laser.map(span).sort(), ["F.Cu-In1.Cu", "In1.Cu-In2.Cu", "In3.Cu-In4.Cu", "In4.Cu-B.Cu"].sort());
  const any = H.hdiModel(d, H.mergeHdi(S, { any_layer: true }));
  assert.equal(any.structure, "any-layer"); assert.deepEqual(any.mechanical.map(span), ["F.Cu-B.Cu"]); assert.equal(any.laser.length, 5);
});

test("HDI checks: unlaminable spans, microvias outside the build-up, drill, depth, stacking", () => {
  const d = board([
    via("ok-buried", "blind", 10, 10, "In2.Cu", "In3.Cu", 0.2),        // the core laminate: fine
    via("ok-press1", "blind", 12, 10, "In1.Cu", "In4.Cu", 0.2),        // after press 1: fine
    via("bad-span", "blind", 14, 10, "F.Cu", "In2.Cu", 0.2),           // no press ends at F.Cu-In2.Cu
    via("core-micro", "micro", 16, 10, "In2.Cu", "In3.Cu", 0.1),       // laser through the core
    via("fat-micro", "micro", 18, 10, "F.Cu", "In1.Cu", 0.2),          // drill over the laser's 0.15
    via("thin-micro", "micro", 20, 10, "In4.Cu", "B.Cu", 0.05),        // 0.07 deep on 0.05: 1.4:1 and under 0.075
    via("s1", "micro", 22, 10, "F.Cu", "In1.Cu", 0.1), via("s2", "micro", 22, 10, "In1.Cu", "In2.Cu", 0.1),   // stacked
  ].join("\n"));
  const ms = H.hdiMarkers(d, null, S);
  const at = (code) => ms.filter((m) => m.code === code).map((m) => m.ids[0]).sort();
  assert.deepEqual(at("hdi_span_not_laminable"), ["bad-span"]);
  assert.deepEqual(at("hdi_microvia_outside_buildup"), ["core-micro"]);
  assert.deepEqual(at("hdi_microvia_drill"), ["fat-micro", "thin-micro"]);
  assert.ok(at("hdi_microvia_aspect").includes("thin-micro"));
  assert.ok(at("hdi_microvia_aspect").includes("core-micro"), "0.8 mm of core is deeper than the laser reaches");
  assert.deepEqual(at("hdi_stacked_microvia"), ["s1"]);
  assert.match(ms.find((m) => m.code === "hdi_span_not_laminable").text, /F\.Cu-In2\.Cu/);
  // stacking allowed: no stack marker; limited to 1: marker
  assert.equal(H.hdiMarkers(d, null, H.mergeHdi(S, { stacked: "allowed" })).filter((m) => m.code === "hdi_stacked_microvia").length, 0);
  assert.equal(H.hdiMarkers(d, null, H.mergeHdi(S, { stacked: "limited", max_stacked: 1 })).filter((m) => m.code === "hdi_stacked_microvia").length, 1);
  // not HDI: nothing (unless the via-in-pad rule asks)
  assert.deepEqual(H.hdiMarkers(d, null, H.mergeHdi(S, { build_up: 0, via_in_pad: "allowed" })), []);
});

test("via in pad: unfilled vias are flagged, microvias count as copper filled, the fix fills and caps", () => {
  const d = board([FP, via("vip", "through", 29.5, 30, "F.Cu", "B.Cu", 0.2), via("vip-micro", "micro", 30.5, 30, "F.Cu", "In1.Cu", 0.1), via("free", "through", 40, 40, "F.Cu", "B.Cu", 0.2)].join("\n"));
  let ms = H.hdiMarkers(d, null, S).filter((m) => m.code === "hdi_via_in_pad");
  assert.deepEqual(ms.map((m) => m.ids[0]), ["vip"]); assert.match(ms[0].text, /R1\.1/);
  assert.equal(H.hdiMarkers(d, null, H.mergeHdi(S, { microvias_copper_filled: false })).filter((m) => m.code === "hdi_via_in_pad").length, 2);
  assert.equal(H.hdiMarkers(d, null, H.mergeHdi(S, { via_in_pad: "allowed" })).filter((m) => m.code === "hdi_via_in_pad").length, 0);
  const fix = H.viaInPadFixes(d, H.mergeHdi(S, { microvias_copper_filled: false }));
  assert.equal(fix.length, 2);
  for (const c of fix) K.applyChange(d, c, IU);
  const n = d.items.get("vip").node;
  assert.equal(K.str(K.kid(n, "filling")[1]), "yes"); assert.equal(K.str(K.kid(n, "capping")[1]), "yes");
  assert.equal(H.hdiMarkers(d, null, S).filter((m) => m.code === "hdi_via_in_pad").length, 0);
  assert.equal(H.viaInPadFixes(d, S).length, 0, "nothing left to fix");
});

test("report: structure, IPC-2226 type, presses needed, spans, vias in pads; the cycle limit", () => {
  const d = board([via("m1", "micro", 10, 10, "F.Cu", "In1.Cu"), via("m2", "micro", 12, 10, "In1.Cu", "In2.Cu"), via("b1", "blind", 14, 10, "In2.Cu", "In3.Cu", 0.2), via("t1", "through", 16, 10, "F.Cu", "B.Cu", 0.3)].join("\n"));
  const r = H.hdiReport(d, S);
  assert.equal(r.structure, "2+2+2"); assert.equal(r.ipc2226_type, "Type III"); assert.equal(r.cycles_needed, 2); assert.equal(r.copper_layers, 6);
  assert.deepEqual(r.spans.map((x) => `${x.type} ${x.from}-${x.to} ${x.count} ${x.laminable}`), ["micro F.Cu-In1.Cu 1 true", "through F.Cu-B.Cu 1 true", "micro In1.Cu-In2.Cu 1 true", "blind_buried In2.Cu-In3.Cu 1 true"]);
  const tight = H.hdiMarkers(d, null, H.mergeHdi(S, { max_cycles: 1 }));
  assert.deepEqual(codes(tight).filter((c) => c === "hdi_lamination_cycles"), ["hdi_lamination_cycles"]);
  const r1 = H.hdiReport(board(via("m1", "micro", 10, 10, "F.Cu", "In1.Cu")), H.mergeHdi(S, { build_up: 1 }));
  assert.equal(r1.ipc2226_type, "Type I"); assert.equal(r1.structure, "1+4+1");
});

test("the DRC runs the HDI checks when the project file has junction.hdi, and only then", () => {
  const d = board(via("bad-span", "blind", 14, 10, "F.Cu", "In2.Cu", 0.2));
  const ds = P.designSettings(JSON.stringify(PRO));
  assert.ok(ds.hdi && ds.hdi.buildUp === 2);
  const all = P.drc(d, ds);
  assert.ok(all.some((m) => m.code === "hdi_span_not_laminable"), codes(all).join(", "));
  assert.ok(!P.drc(d, P.designSettings(JSON.stringify({}))).some((m) => /^hdi_/.test(m.code)));
  const off = P.designSettings(JSON.stringify({ ...PRO, board: { design_settings: { rule_severities: { hdi_span_not_laminable: "ignore" } } } }));
  assert.ok(!P.drc(d, off).some((m) => m.code === "hdi_span_not_laminable"), "the project's severity turns it off");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
