// gaps-batch3.test.js — the third batch of Altium / Cadence gap features: Design Rule Sets (pcb-tools/rule-sets.ts)
// and what follows it in this file.
// Run: node server/static/tests/gaps-batch3.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools;
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
// eslint-disable-next-line no-unused-vars
const load = (...rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); } }
const HEAD = `(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (25 "Edge.Cuts" user))`;
const board = (body) => K.parseDoc(`${HEAD}\n${body}\n)`, "kicad_pcb");
let uid = 0; const U = () => `u${++uid}-0000`;
const SEG = (net, x0, y0, x1, y1, w = 0.2, layer = "F.Cu") => `(segment (start ${x0} ${y0}) (end ${x1} ${y1}) (width ${w}) (layer "${layer}") (net "${net}") (uuid "${U()}"))`;
const PRO = JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 }], netclass_patterns: [] } });

// ---------------------------------------------------------------- Design Rule Sets
const DRU = `(version 1)
(rule "usb width" (constraint track_width (min 0.3mm)) (condition "A.NetName == 'USB_DP'"))
(rule "hv gap" (constraint clearance (min 1mm)) (condition "A.NetName == 'HV'"))
# --- Junction fab rules: begin (written by Fab Capabilities; edit there, not here) ---
# JLCPCB 2-layer: https://jlcpcb.com
(rule "JLCPCB: silkscreen line width" (layer outer) (constraint line_width (min 0.15mm)) (condition "A.Layer == '?.Silkscreen'"))
# --- Junction fab rules: end ---
`;
test("rule sets: the file splits into Custom rules and the built-in blocks", () => {
  const sets = P.ruleSets.ruleSets(DRU);
  assert.deepEqual(sets.map((s) => [s.name, s.kind, s.rules]), [["Custom rules", "custom", ["usb width", "hv gap"]], ["Fab Capabilities", "fab", ["JLCPCB: silkscreen line width"]]]);
});
test("rule sets: create, move rules in, switch off and on, rename, remove", () => {
  let t = P.ruleSets.editRuleSets(DRU, { set: "USB", rules: ["usb width"] });
  let sets = P.ruleSets.ruleSets(t);
  assert.deepEqual(sets.map((s) => [s.name, s.rules]), [["Custom rules", ["hv gap"]], ["Fab Capabilities", ["JLCPCB: silkscreen line width"]], ["USB", ["usb width"]]]);
  assert.match(t, /# --- Junction rule set: begin USB ---\n\(rule "usb width"/);
  assert.equal(P.parseDru(t).rules.length, 3);
  t = P.ruleSets.editRuleSets(t, { set: "USB", enabled: false });
  sets = P.ruleSets.ruleSets(t); assert.equal(sets[2].enabled, false); assert.deepEqual(sets[2].rules, ["usb width"]);
  assert.equal(P.parseDru(t).rules.length, 2, "a switched-off set's rules are comments, KiCad skips them");
  t = P.ruleSets.editRuleSets(t, { set: "USB", enabled: true, rename: "USB 2.0" });
  sets = P.ruleSets.ruleSets(t); assert.equal(sets[2].name, "USB 2.0"); assert.equal(sets[2].enabled, true); assert.equal(P.parseDru(t).rules.length, 3);
  // the fab block stays byte for byte
  assert.ok(t.includes("# JLCPCB 2-layer: https://jlcpcb.com\n(rule \"JLCPCB: silkscreen line width\""));
  t = P.ruleSets.editRuleSets(t, { set: "USB 2.0", remove: true });
  assert.deepEqual(P.ruleSets.ruleSets(t).map((s) => s.name), ["Custom rules", "Fab Capabilities"]);
  assert.deepEqual(P.ruleSets.ruleSets(t)[0].rules.sort(), ["hv gap", "usb width"]);
  assert.throws(() => P.ruleSets.editRuleSets(t, { set: "Fab Capabilities", enabled: false }), /own dialog/);
  assert.throws(() => P.ruleSets.editRuleSets(t, { set: "X", rules: ["nope"] }), /No rule named "nope"/);
});
test("rule sets: each set is checked on its own rules", () => {
  const doc = board([SEG("USB_DP", 0, 0, 10, 0, 0.2), SEG("HV", 0, 0.6, 10, 0.6, 0.2), SEG("GND", 0, 5, 10, 5, 0.2)].join("\n"));
  const s = P.designSettings(PRO);
  const t = P.ruleSets.editRuleSets(DRU, { set: "USB", rules: ["usb width"] });
  const drc = (d, st, rules) => P.drc(d, st, { rules, footprintOwn: true }).concat(rules ? P.customRuleMarkers(d, st, rules) : []);
  const res = P.ruleSets.checkRuleSets(doc, s, t, null, drc);
  const by = Object.fromEntries(res.map((r) => [r.set, r]));
  assert.ok(by.USB.markers.some((m) => m.code === "track_width"), "the USB set flags the thin USB track");
  assert.ok(!by.USB.markers.some((m) => m.code === "clearance"), "but not the HV gap");
  assert.ok(by["Custom rules"].markers.some((m) => m.code === "clearance"), "Custom rules hold the HV gap");
  assert.ok(!by["Custom rules"].markers.some((m) => m.code === "track_width"));
  const only = P.ruleSets.checkRuleSets(doc, s, t, ["USB"], drc); assert.deepEqual(only.map((r) => r.set), ["USB"]);
  assert.throws(() => P.ruleSets.checkRuleSets(doc, s, t, ["Nope"], drc), /no rule set "Nope"/);
});

// ---------------------------------------------------------------- Board Insight HUD
test("hud: the track under the cursor, its net, width and the nearest other net", () => {
  const doc = board([SEG("SIG", 0, 0, 10, 0, 0.25), SEG("GND", 0, 0.4, 10, 0.4, 0.2), SEG("SIG", 10, 0, 10, 5, 0.25)].join("\n"));
  const s = P.designSettings(PRO);
  const info = P.hud.hudInfo(doc, s, 5, 0.02, { layer: "F.Cu", slop: 0.05 });
  assert.equal(info.title, "Track");
  const row = (k) => info.rows.find((r) => r.k === k);
  assert.equal(row("Net").v, "SIG"); assert.equal(row("Width").v, "0.25 mm"); assert.equal(row("Routed").v, "15 mm");
  // edge to edge: 0.4 - 0.125 - 0.1 = 0.175 < 0.2 clearance
  assert.equal(info.near.net, "GND"); assert.equal(info.near.gap, 0.175); assert.equal(info.near.required, 0.2); assert.equal(row("Nearest").warn, true);
  assert.equal(P.hud.hudInfo(doc, s, 5, 3, { slop: 0.05 }), null);
});

// ---------------------------------------------------------------- Timing Vision
test("timing vision: nets with a length rule get their margin state", () => {
  const doc = board([SEG("CLK", 0, 0, 10, 0), SEG("D0", 0, 2, 25, 2), SEG("D1", 0, 4, 15, 4), SEG("FREE", 0, 6, 5, 6)].join("\n"));
  const s = P.designSettings(PRO);
  const rules = `(version 1)
(rule "bus" (constraint length (min 12mm) (max 20mm)) (condition "A.NetName == 'D*' || A.NetName == 'CLK'"))`;
  const t = P.timingVision.netTimings(doc, s, rules);
  const by = Object.fromEntries(t.map((x) => [x.net, x]));
  assert.deepEqual(Object.keys(by).sort(), ["CLK", "D0", "D1"], "FREE has no rule");
  assert.equal(by.CLK.state, "short"); assert.equal(by.CLK.value, 10); assert.equal(by.CLK.min, 12);
  assert.equal(by.D0.state, "long"); assert.equal(by.D1.state, "ok"); assert.equal(by.D1.margin, 3);
  assert.equal(by.D1.rule, "bus");
  assert.deepEqual(P.timingVision.netTimings(doc, s, ""), []);
});

// ---------------------------------------------------------------- Reliability / MTBF
test("reliability: classes, Arrhenius factor, totals and findings", () => {
  const R = load("domains", "pcb", "parts", "reliability.ts");
  assert.equal(R.classOf({ ref: "C3", value: "100u", lib: "Device:CP", footprint: "Capacitor_THT:CP_Radial_D8.0mm", pins: 2 }).cls, "cap_electrolytic");
  assert.equal(R.classOf({ ref: "U1", value: "STM32F405RGT6", lib: "MCU_ST_STM32F4:STM32F405RGTx", pins: 64 }).cls, "ic_mcu");
  assert.equal(R.classOf({ ref: "U2", value: "AP2112K-3.3", lib: "Regulator_Linear:AP2112K-3.3", pins: 5 }).cls, "ic_power");
  assert.equal(R.classOf({ ref: "J1", value: "USB_C", lib: "Connector:USB_C_Receptacle", pins: 16 }).cls, "connector");
  const parts = [{ ref: "R1", value: "10k", lib: "Device:R", pins: 2 }, { ref: "C1", value: "100n", lib: "Device:C", pins: 2 }, { ref: "U1", value: "STM32F405RGT6", lib: "MCU_ST_STM32F4:STM32F405RGTx", pins: 64 }, { ref: "TP1", value: "TP", lib: "Connector:TestPoint", pins: 1 }];
  const r = R.reliability(parts, { ambient_c: 40 });
  assert.equal(r.parts, 3); assert.ok(r.skipped.some((x) => x.startsWith("TP1")));
  const u1 = r.rows.find((x) => x.ref === "U1"); assert.equal(u1.pi_t, 1); assert.equal(u1.base_fit, 20 + 0.02 * 56);
  assert.ok(Math.abs(r.fit - (0.2 + 0.04 + 0.5 + 0.04 + 21.12 + 1.28)) < 0.01, String(r.fit));
  assert.equal(r.mtbf_h, Math.round(1e9 / r.fit));
  assert.ok(r.findings.some((f) => f.rule === "reliability.hotspot" && f.items.includes("U1")));
  const hot = R.reliability(parts, { ambient_c: 85, environment: "automotive", target_mtbf_h: 1e7 });
  assert.ok(hot.rows.find((x) => x.ref === "U1").pi_t > 10, "an IC at 85 °C fails far more often");
  assert.equal(hot.rows[0].pi_e, 8);
  assert.ok(hot.findings.some((f) => f.rule === "reliability.target" && f.level === "error"));
  assert.ok(hot.findings.some((f) => f.rule === "reliability.temperature"));
});
test("reliability: a board's footprints with their pads", () => {
  const R = load("domains", "pcb", "parts", "reliability.ts");
  const fp = (ref, lib, pads) => `(footprint "${lib}" (layer "F.Cu") (uuid "${U()}") (at 10 10) (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS") (uuid "${U()}")) (property "Value" "x" (at 0 0) (layer "F.Fab") (uuid "${U()}")) ${pads})`;
  const smd = (n) => `(pad "${n}" smd rect (at ${n} 0) (size 0.5 0.5) (layers "F.Cu") (uuid "${U()}"))`;
  const tht = (n) => `(pad "${n}" thru_hole circle (at ${n} 0) (size 1.5 1.5) (drill 0.8) (layers "*.Cu") (uuid "${U()}"))`;
  const doc = board([fp("R1", "Resistor_SMD:R_0402", smd(1) + smd(2)), fp("J1", "Connector_PinHeader_2.54mm:PinHeader_1x04", tht(1) + tht(2) + tht(3) + tht(4))].join("\n"));
  const list = R.reliabilityParts(doc);
  assert.deepEqual(list.map((p) => [p.ref, p.pins, !!p.tht]), [["R1", 2, false], ["J1", 4, true]]);
  const r = R.reliability(list);
  assert.equal(r.rows.find((x) => x.ref === "J1").base_fit, 1.6);
});

// ---------------------------------------------------------------- BGA fanout
function bgaBoard(n, pitch, padD, extra = "") {
  const pads = []; let k = 0; const rows = "ABCDEFGHJK";
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { k++; const net = (i + j) % 4 === 0 ? "GND" : `S${k}`; pads.push(`(pad "${rows[j]}${i + 1}" smd circle (at ${((i - (n - 1) / 2) * pitch).toFixed(3)} ${((j - (n - 1) / 2) * pitch).toFixed(3)}) (size ${padD} ${padD}) (layers "F.Cu" "F.Paste" "F.Mask") (net "${net}") (uuid "${U()}"))`); }
  return board(`(footprint "Package_BGA:BGA-25_5x5" (layer "F.Cu") (uuid "${U()}") (at 50 50) (property "Reference" "U1" (at 0 0) (layer "F.SilkS") (uuid "${U()}")) (property "Value" "FPGA" (at 0 0) (layer "F.Fab") (uuid "${U()}")) ${pads.join(" ")})\n${extra}`);
}
test("bga fanout: the grid, a dogbone per inner ball, outer signal balls left, supply balls fanned", () => {
  const doc = bgaBoard(5, 1.0, 0.5); const s = P.designSettings(PRO);
  const fp = [...doc.items.values()].find((it) => it.kind === "footprint");
  const g = P.bgaFanout.bgaGrid(fp); assert.deepEqual([g.cols, g.rows, g.pitchX, g.balls], [5, 5, 1, 25]);
  const plan = P.bgaFanout.bgaFanout(doc, fp, s, { viaSize: 0.4, viaDrill: 0.2 });
  // 9 inner balls, plus the outer ring's GND balls ((i + j) % 4 == 0 on the ring: A1, A5, E1, E5, C1... )
  const inner = plan.balls.filter((b) => b.via && b.ring >= 1).length, outerGnd = plan.balls.filter((b) => b.via && b.ring === 0).length;
  assert.equal(inner, 9); assert.ok(outerGnd >= 4 && plan.balls.filter((b) => b.via && b.ring === 0).every((b) => b.net === "GND"));
  assert.equal(plan.changes.length, 2 * plan.vias);
  const b2 = plan.balls.find((b) => b.pad === "B2"); assert.deepEqual(b2.via, [48.5, 48.5], "B2 is up-left of the centre: its via goes up-left");
  const d4 = plan.balls.find((b) => b.pad === "D4"); assert.deepEqual(d4.via, [51.5, 51.5]);
  assert.ok(Object.values(plan.skipped).some((w) => /escapes on/.test(w)));
  // the default 0.6 mm via does not fit between 0.5 mm balls at 1 mm pitch: skipped, or in the pad when allowed
  const tight = P.bgaFanout.bgaFanout(doc, fp, s, {});
  assert.equal(tight.vias, 0); assert.ok(Object.values(tight.skipped).some((w) => /no room between the balls/.test(w)));
  const doc2 = bgaBoard(5, 1.0, 0.55), fp2 = [...doc2.items.values()].find((it) => it.kind === "footprint");
  const vip = P.bgaFanout.bgaFanout(doc2, fp2, s, { viaInPad: true, viaSize: 0.5, viaDrill: 0.25 });
  assert.ok(vip.inPad > 0 && vip.inPad === vip.vias);
  // a QFN-like ring of pads is not a grid array
  assert.equal(P.bgaFanout.bgaFootprints(board("")).length, 0);
  assert.equal(P.bgaFanout.bgaFootprints(doc).length, 1);
  assert.equal(doc.items.size, 1, "a plan adds nothing to the board");
});

test("bga fanout: a taken corner moves the via, a net's own via is not doubled, and each ring gets its layer", () => {
  const s = P.designSettings(JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.1, track_width: 0.15, via_diameter: 0.4, via_drill: 0.2 }], netclass_patterns: [] } }));
  const six = (extra = "") => { const d = bgaBoard(9, 1.0, 0.4, extra); d.copper = ["F.Cu", "In1.Cu", "In2.Cu", "In3.Cu", "In4.Cu", "B.Cu"]; return d; };
  const fpOf = (d) => [...d.items.values()].find((it) => it.kind === "footprint" && it.ref === "U1");
  // B2 (at 47, 47) would put its via at (46.5, 46.5): another net's via stands there
  const doc = six(`(via (at 46.5 46.5) (size 0.4) (drill 0.2) (layers "F.Cu" "B.Cu") (net "OTHER") (uuid "${U()}"))`);
  const plan = P.bgaFanout.bgaFanout(six(), fpOf(six()), s, {}); const net = plan.balls.find((b) => b.pad === "B2").net;
  // (on a full grid every corner belongs to a ball, so the others must be free: here only B2's net is fanned)
  const one = P.bgaFanout.bgaFanout(doc, fpOf(doc), s, { nets: [net] });
  const b2 = one.balls.find((b) => b.pad === "B2"); assert.ok(b2 && b2.via, "B2 still gets a via: " + JSON.stringify(one.skipped.B2));
  assert.notDeepEqual(b2.via, [46.5, 46.5]); assert.match(b2.why, /usual corner was taken/); assert.equal(one.moved, 1);
  // with every ball fanned no corner is left over: the ball is skipped and the reason says both things
  assert.match(P.bgaFanout.bgaFanout(doc, fpOf(doc), s, {}).skipped.B2, /OTHER.*no other corner of the ball is free/);
  const sites = plan.balls.filter((b) => b.via).map((b) => b.via.join(",")); assert.equal(new Set(sites).size, sites.length, "no two balls share a via");
  // a track of another net on an inner layer through the corner blocks it as well (the via goes through every layer)
  const doc2 = six(SEG("OTHER", 46, 46.5, 47, 46.5, 0.15, "In2.Cu")); const p2 = P.bgaFanout.bgaFanout(doc2, fpOf(doc2), s, { nets: [net] });
  assert.match(p2.balls.find((b) => b.pad === "B2").why, /usual corner was taken/);
  // the net's own via at the corner is kept, not doubled
  const doc3 = six(`(via (at 46.5 46.5) (size 0.4) (drill 0.2) (layers "F.Cu" "B.Cu") (net "${net}") (uuid "${U()}"))`); const p3 = P.bgaFanout.bgaFanout(doc3, fpOf(doc3), s, {});
  assert.equal(p3.skipped.B2, "already has a via"); assert.equal(p3.vias, plan.vias - 1);
  // the layer plan: at 1 mm pitch with 0.4 mm balls and vias, 0.15 mm tracks and 0.1 mm clearance two tracks pass
  // between two balls or two vias, so a layer takes three rings; the surface takes as many as were left without vias
  assert.deepEqual(plan.rings.map((r) => [r.ring, r.layer, r.how]), [[1, "F.Cu", "surface"], [2, "In1.Cu", "via"], [3, "In1.Cu", "via"], [4, "In1.Cu", "via"]]);
  assert.ok(plan.rings.every((r) => r.nets.length && r.balls >= r.nets.length)); assert.equal(plan.note, undefined);
  const auto = P.bgaFanout.bgaFanout(six(), fpOf(six()), s, { skipRings: "auto" }); assert.deepEqual(auto.rings.slice(0, 4).map((r) => r.how), ["surface", "surface", "surface", "via"]);
  // a ground plane on In1 and bypass capacitors under the package on the back leave In2..In4
  const capsUnder = [0, 1, 2, 3].map((i) => `(footprint "C:0402" (layer "B.Cu") (uuid "${U()}") (at ${48 + i} 50) (property "Reference" "C${i}" (at 0 0) (layer "B.SilkS") (uuid "${U()}")) (pad "1" smd rect (at 0 -0.5) (size 0.5 0.5) (layers "B.Cu") (net "VDD") (uuid "${U()}")) (pad "2" smd rect (at 0 0.5) (size 0.5 0.5) (layers "B.Cu") (net "GND") (uuid "${U()}")))`).join("\n");
  const doc4 = six(capsUnder + `\n(zone (net_name "GND") (layer "In1.Cu") (uuid "${U()}") (polygon (pts (xy 30 30) (xy 70 30) (xy 70 70) (xy 30 70))))`); const p4 = P.bgaFanout.bgaFanout(doc4, fpOf(doc4), s, {});
  assert.deepEqual(p4.layers.filter((l) => !l.usable).map((l) => l.layer), ["In1.Cu", "B.Cu"]); assert.match(p4.layers.find((l) => l.layer === "In1.Cu").why, /GND plane/); assert.match(p4.layers.find((l) => l.layer === "B.Cu").why, /under the package/);
  assert.equal(p4.rings.find((r) => r.ring === 2).layer, "In2.Cu");
  // too few layers: said, with how many are missing
  const two = bgaBoard(9, 1.0, 0.4); two.copper = ["F.Cu", "B.Cu"]; const twoCaps = bgaBoard(9, 1.0, 0.4, capsUnder); twoCaps.copper = ["F.Cu", "B.Cu"];
  const p5 = P.bgaFanout.bgaFanout(twoCaps, fpOf(twoCaps), s, {}); assert.match(p5.note, /3 inner rings have no layer to leave on.*1 more signal layer is needed/); assert.ok(p5.rings.some((r) => r.layer === null));
  const p6 = P.bgaFanout.bgaFanout(two, fpOf(two), s, {}); assert.equal(p6.note, undefined, "the back takes the three inner rings"); assert.ok(p6.rings.slice(1).every((r) => r.layer === "B.Cu"));
});

// ---------------------------------------------------------------- Simulation optimizer
const tests3 = [];
const atest = (name, fn) => tests3.push([name, fn]);
atest("optimizer: a divider's lower resistor found for 3.3 V, then snapped to E96", async () => {
  const O = load("domains", "pcb", "sim", "optimize.ts");
  const evals = []; const ev = async (v) => { evals.push(v); return { vout: 5 * v.R2 / (10000 + v.R2) }; };
  const r = await O.optimize([{ name: "R2", min: 1000, max: 100000, series: "E96" }], [{ measure: "vout", target: 3.3 }], ev, { maxEvaluations: 80 });
  assert.ok(Math.abs(r.best.measures.vout - 3.3) < 0.02, `vout ${r.best.measures.vout}`);
  assert.ok(O.seriesMantissas("E96").includes(+(r.best.values.R2 / 10000).toPrecision(3)), `R2 ${r.best.values.R2} is an E96 value`);
  assert.deepEqual(O.seriesMantissas("E12"), [1, 1.2, 1.5, 1.8, 2.2, 2.7, 3.3, 3.9, 4.7, 5.6, 6.8, 8.2]);
  assert.equal(O.snapToSeries(19400, "E96").nearest, 19600);
  assert.deepEqual(O.parseParamSpec("R2 = 1k .. 100k E96", (t) => ({ "1k": 1000, "100k": 100000 })[t] ?? null), { name: "R2", min: 1000, max: 100000, series: "E96" });
  assert.deepEqual(O.parseGoalSpec("max gain", Number), { measure: "gain", maximize: true });
});
atest("optimizer: two values, a minimum goal kept inside the bounds", async () => {
  const O = load("domains", "pcb", "sim", "optimize.ts");
  const r = await O.optimize([{ name: "a", min: 1, max: 100 }, { name: "b", min: 1, max: 100 }], [{ measure: "f", minimize: true }], async (v) => ({ f: Math.pow(Math.log(v.a / 20), 2) + Math.pow(Math.log(v.b / 5), 2) }), { maxEvaluations: 150 });
  assert.ok(Math.abs(r.best.values.a - 20) < 1.5 && Math.abs(r.best.values.b - 5) < 0.4, JSON.stringify(r.best.values));
});

test("requirements CSV: quoted cells, any column order, unknown status left out", () => {
  const C = load("domains", "pcb", "editor", "pcbdialogs", "lifecycle-csv.ts");
  assert.deepEqual(C.csvCells('a,"b, c","say ""hi"""'), ["a", "b, c", 'say "hi"']);
  const r = C.parseRequirementsCsv('\uFEFFstatus,Title,key\r\nmet,"Under 1 W, idle",PWR-1\nmaybe,Fits the case,\n,,\n');
  assert.equal(r.error, undefined);
  assert.deepEqual(r.rows, [{ key: "PWR-1", title: "Under 1 W, idle", text: undefined, status: "met", verification: undefined }, { key: undefined, title: "Fits the case", text: undefined, status: undefined, verification: undefined }]);
  assert.match(C.parseRequirementsCsv("key,text\nA,b").error, /title column/);
  const lib = '(kicad_symbol_lib (version 1) (symbol "R" (property "Value" "(symbol \\"R\\" x)") (symbol "R_0_1" (pin))) (symbol "C" (pin)))';
  assert.equal(C.symbolBlock(lib, "R"), '(symbol "R" (property "Value" "(symbol \\"R\\" x)") (symbol "R_0_1" (pin)))');
  assert.equal(C.symbolBlock(lib, "C"), '(symbol "C" (pin))');
  assert.equal(C.symbolBlock(lib, "R_0_1"), null);
});

(async () => {
  for (const [name, fn] of tests3) { try { await fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); } }
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
})();
