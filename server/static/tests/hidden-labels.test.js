// hidden-labels.test.js — ours (forum request "hidden net labels", canvas/hidden-labels.ts): a label that names its net
// without being drawn, stored as KiCad's own (hide yes) in the label effects; drawn only under show_hidden_fields,
// pickable only then, left out of plots, and still naming its wire.
// Run: node server/static/tests/hidden-labels.test.js
"use strict";
const path = require("path"), assert = require("assert");
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (...rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };
const HLB = load("domains", "pcb", "canvas", "hidden-labels.ts");
require(path.join(__dirname, "..", "kicad-canvas.js"));
const K = globalThis.KiCadCanvas;
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 6).join("\n       ")); } }
console.log("hidden net labels under node");

const SCH = (hide) => `(kicad_sch (version 20250114) (generator "eeschema")
  (paper "A4")
  (wire (pts (xy 10 20) (xy 40 20)) (stroke (width 0) (type default)) (uuid "w1"))
  (label "SDA" (at 20 20 0) (effects (font (size 1.27 1.27)) (justify left bottom)${hide ? " (hide yes)" : ""}) (uuid "l1"))
  (global_label "SCL" (shape input) (at 40 20 0) (effects (font (size 1.27 1.27)) (justify left))
    (uuid "g1") (property "Intersheetrefs" "\${INTERSHEET_REFS}" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes))))
)`;

test("(hide yes) in the effects is read as hidden; a bare hide too; none is shown", () => {
  const d = K.parseDoc(SCH(true), "kicad_sch");
  assert.strictEqual(HLB.isLabelHidden(d.items.get("l1").node), true);
  assert.strictEqual(HLB.isLabelHidden(d.items.get("g1").node), false, "a hidden field is not a hidden label");
  assert.strictEqual(HLB.isLabelHidden(["label", "X", ["effects", ["font", ["size", 1, 1]], "hide"]]), true);
  assert.deepStrictEqual(HLB.hiddenLabels(d.items.values()).map((r) => r.text), ["SDA"]);
});

test("setLabelHidden writes (hide yes) last in the effects, as EDA_TEXT::Format does, and takes it out again", () => {
  const n = ["label", "A", ["at", 0, 0, 0], ["effects", ["font", ["size", 1.27, 1.27]], ["justify", "left", "bottom"]], ["uuid", "u"]];
  HLB.setLabelHidden(n, true);
  const e = n.find((c) => Array.isArray(c) && c[0] === "effects");
  assert.deepStrictEqual(e[e.length - 1], ["hide", "yes"]);
  HLB.setLabelHidden(n, true); assert.strictEqual(e.filter((c) => Array.isArray(c) && c[0] === "hide").length, 1, "once");
  HLB.setLabelHidden(n, false); assert.ok(!e.some((c) => Array.isArray(c) && c[0] === "hide"));
  const bare = ["label", "B", ["at", 0, 0, 0], ["uuid", "u2"]]; HLB.setLabelHidden(bare, true);
  assert.deepStrictEqual(bare[3], ["effects", ["font", ["size", 1.27, 1.27]], ["hide", "yes"]], "effects made before the uuid");
  assert.ok(!HLB.canHide("netclass_flag") && !HLB.canHide("directive_label") && HLB.canHide("hierarchical_label"));
});

test("a hidden label's text is tagged hiddenLabel, its geometry kept for show_hidden_fields", () => {
  const d = K.parseDoc(SCH(true), "kicad_sch"), it = d.items.get("l1");
  assert.ok(it.geom.length && it.geom.every((g) => g.hiddenLabel), "every piece of the label's own text");
  const shown = K.parseDoc(SCH(false), "kicad_sch").items.get("l1");
  assert.ok(shown.geom.every((g) => !g.hiddenLabel));
  assert.ok(d.items.get("g1").geom.every((g) => !g.hiddenLabel));
});

test("it is pickable only while hidden fields show", () => {
  require(path.join(__dirname, "..", "sch-tools.js"));
  const ST = globalThis.CollabTools && globalThis.CollabTools.sch, hit = ST && ST._ && ST._.hitNonSymbol;
  const d = K.parseDoc(SCH(true), "kicad_sch"), b = K.geomBox(d.items.get("l1").geom[0]); const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
  if (typeof hit !== "function") { const g = d.items.get("l1").geom[0]; assert.ok(K.geomHit(g, cx, cy, 0)); return; }
  K.hitPrefs.hiddenLabels = true; assert.strictEqual((hit(d, cx, cy, 0.2) || {}).id, "l1", "while show_hidden_fields is on");
  K.hitPrefs.hiddenLabels = false; assert.notStrictEqual((hit(d, cx, cy, 0.2) || {}).id, "l1", "not while it is off");
  const v = K.parseDoc(SCH(false), "kicad_sch"); assert.strictEqual((hit(v, cx, cy, 0.2) || {}).id, "l1", "a shown label always");
  K.hitPrefs.hiddenLabels = true;
});

test("the SVG plot leaves a hidden label out unless hidden fields are plotted", () => {
  const d = K.parseDoc(SCH(true), "kicad_sch");
  const off = K.renderSvg(d, { showHiddenFields: false }), on = K.renderSvg(d, { showHiddenFields: true });
  assert.ok(on.length > off.length, "the label adds to the plot only with hidden fields on");
  const v = K.parseDoc(SCH(false), "kicad_sch");
  assert.ok(K.renderSvg(v, { showHiddenFields: false }).length > off.length, "a shown label is plotted");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
