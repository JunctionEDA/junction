// library-drift.test.js — Inspect > Library Drift Report (dialogs/library-drift-logic.ts): every symbol and footprint
// of a design against its library, grouped by library id, with per-part field drift.
// Run: node server/static/tests/library-drift.test.js
"use strict";
const path = require("path"), assert = require("assert");
const { webPath } = require("./web-path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (...rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };
const D = load("domains", "pcb", "dialogs", "library-drift-logic.ts");
const P = load("domains", "pcb", "dialogs", "schematic-setup-logic.ts");
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 6).join("\n       ")); } }
console.log("library drift report under node");

const lib = (desc, pins = 2) => ["symbol", "Device:R", ["property", "Reference", "R"], ["property", "Value", "R"], ["property", "Description", desc], ["property", "Datasheet", "~"],
  ["symbol", "R_1_1", ...Array.from({ length: pins }, (_, i) => ["pin", "passive", "line", ["at", 0, i * 2.54, 0], ["length", 1.27], ["name", "~"], ["number", String(i + 1)]])]];
const placed = (ref, desc, lib_id = "Device:R") => ["symbol", ["lib_id", lib_id], ["at", 0, 0, 0], ["property", "Reference", ref], ["property", "Value", "10k"], ["property", "Description", desc], ["property", "Datasheet", "~"]];
const ok = (sym) => ({ state: "ok", uri: "", library: "Device", name: "R", symbol: sym });
const parity = P.parityOf({});

test("symbols: same, per-part Description drift, structural drift, missing library and missing item", () => {
  const syms = [
    { ref: "R1", node: placed("R1", "Resistor"), embedded: lib("Resistor") },
    { ref: "R2", node: placed("R2", "Old text"), embedded: lib("Resistor") },
    { ref: "#PWR1", node: placed("#PWR1", "x"), embedded: lib("x") },
    { ref: "C1", node: placed("C1", "Cap", "Device:C"), embedded: lib("Cap") },
    { ref: "U1", node: placed("U1", "MCU", "Gone:U"), embedded: lib("MCU") },
    { ref: "Q1", node: placed("Q1", "Q", "Device:Q"), embedded: lib("Q") },
  ];
  const look = new Map([["Device:R", ok(lib("Resistor"))], ["Device:C", ok(lib("Cap", 3))], ["Gone:U", { state: "missing", uri: "", library: "Gone", name: "U", symbol: null }], ["Device:Q", { state: "ok", uri: "", library: "Device", name: "Q", symbol: null }]]);
  const rows = D.symbolDrift(syms, look, parity);
  assert.deepStrictEqual(rows.map((r) => [r.id, r.status]), [["Gone:U", "library_missing"], ["Device:Q", "not_in_library"], ["Device:C", "differs"], ["Device:R", "differs"]]);
  const r = rows.find((x) => x.id === "Device:R");
  assert.deepStrictEqual(r.refs, ["R1", "R2"]);
  assert.deepStrictEqual(r.lines, ["Field 'Description' is 'Old text' (library: 'Resistor'): R2."]);
  assert.ok(rows.find((x) => x.id === "Device:C").lines.some((l) => /pin/i.test(l)));
  assert.deepStrictEqual(D.driftSummary(rows), { differs: 2, library_missing: 1, not_in_library: 1, same: 0 });
});

test("footprints: grouped by FPID, differing parts named when not all differ", () => {
  const fp = (ref, w) => ["footprint", "R:0402", ["property", "Reference", ref], ["w", w]];
  const look = new Map([["R:0402", { state: "ok", uri: "", library: "R", name: "0402", footprint: ["footprint", "0402"] }]]);
  const rows = D.footprintDrift([{ ref: "R2", node: fp("R2", 1) }, { ref: "R1", node: fp("R1", 2) }], look, (a) => (a[3][1] === 2 ? ["Pad 1 differs."] : []));
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(rows[0].refs, ["R1", "R2"]);
  assert.deepStrictEqual(rows[0].lines, ["Pad 1 differs (R1)."]);
  const same = D.footprintDrift([{ ref: "R1", node: fp("R1", 1) }], look, () => []);
  assert.strictEqual(same[0].status, "same");
});

test("report text leaves matching items out", () => {
  const t = D.driftReportText([{ kind: "symbol", id: "A:B", refs: ["U1"], status: "differs", lines: ["Pin 1 differs."] }, { kind: "symbol", id: "A:C", refs: ["U2"], status: "same", lines: [] }], "T");
  assert.ok(t.includes("A:B [Differs from library] U1\n    Pin 1 differs."));
  assert.ok(!t.includes("A:C"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
