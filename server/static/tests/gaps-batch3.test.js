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

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
