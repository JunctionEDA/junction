// variant-diff.test.js — Tools > Variants > Compare Variants (canvas/variant-model.ts variantDiff): which parts two
// design variants build differently (DNP, exclusions, field overrides, alternate symbols), schematic and board.
// Run: node server/static/tests/variant-diff.test.js
"use strict";
const path = require("path"), assert = require("assert");
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (...rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };
const VM = load("domains", "pcb", "canvas", "variant-model.ts");
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 6).join("\n       ")); } }
console.log("variant diff under node");

const sym = (ref, value, variants = "", extra = []) => ["symbol", ["lib_id", "Device:R"], ...extra, ["property", "Reference", ref], ["property", "Value", value],
  ["instances", ["project", "p", ["path", "/root", ["reference", ref], ["unit", 1], ...variants]]]];
const fp = (ref, value, variants = [], attr = ["attr", "smd"]) => ["footprint", "R_0402", attr, ["property", "Reference", ref], ["property", "Value", value], ...variants];

test("symbols: DNP, field and alternate symbol differences; identical parts and power symbols left out", () => {
  const syms = [
    sym("R10", "10k", [["variant", ["name", "Lite"], ["dnp", "yes"]]]),
    sym("R2", "1k", [["variant", ["name", "Lite"], ["field", ["name", "Value"], ["value", "2k2"]]], ["variant", ["name", "Pro"], ["field", ["name", "Value"], ["value", "4k7"]]]]),
    sym("R3", "1k"),
    sym("#PWR01", "GND", [["variant", ["name", "Lite"], ["dnp", "yes"]]]),
    sym("U1", "MCU", [["variant", ["name", "Pro"], ["symbol_override", "MCU:Big"]]]),
  ];
  const rows = VM.variantDiff(syms, [], "Lite", "Pro", 20260306);
  assert.deepStrictEqual(rows.map((r) => r.ref), ["R2", "R10", "U1"]);
  assert.deepStrictEqual(rows[0].changes, [{ what: "Value", a: "2k2", b: "4k7" }]);
  assert.strictEqual(rows[0].value, "2k2");
  assert.deepStrictEqual(rows[1].changes, [{ what: "Do not populate", a: "yes", b: "no" }]);
  assert.deepStrictEqual(rows[2].changes, [{ what: "Symbol", a: "Device:R", b: "MCU:Big" }]);
});

test("default against a variant; in_bom sense of older files", () => {
  const syms = [sym("C1", "100n", [["variant", ["name", "Lite"], ["in_bom", "no"]]])];
  const now = VM.variantDiff(syms, [], "< Default >", "Lite", 20260306);
  assert.deepStrictEqual(now[0].changes, [{ what: "Exclude from BOM", a: "no", b: "yes" }]);
  // before the in_bom fix the token meant "excluded": (in_bom no) leaves it in the BOM, as the default
  assert.strictEqual(VM.variantDiff(syms, [], "", "Lite", 20250101).length, 0);
});

test("footprints: board variants compared the same way", () => {
  const fps = [fp("R1", "1k", [["variant", ["name", "Pro"], ["dnp", "yes"], ["field", ["name", "Value"], ["value", "1k5"]]]]), fp("R2", "1k")];
  const rows = VM.variantDiff([], fps, "", "Pro");
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(rows[0].changes, [{ what: "Do not populate", a: "no", b: "yes" }, { what: "Value", a: "1k", b: "1k5" }]);
});

test("CSV: one line per change, quoted when needed", () => {
  const csv = VM.variantDiffCsv([{ ref: "R1", value: "1k", changes: [{ what: "Value", a: "1k", b: "1,5k" }] }], "", "Pro");
  assert.strictEqual(csv, 'Reference,Value,Attribute,< Default >,Pro\nR1,1k,Value,1k,"1,5k"\n');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
