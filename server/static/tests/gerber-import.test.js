// gerber-import.test.js — ours (forum request "import Gerber files into an editable board", editor/pcbdialogs/gerber-import-logic.ts):
// the dialog's own logic, the netlist picked out of the chosen files and the report put in a sentence.  The conversion
// itself is the desktop's C++ (gerbview/gerber_to_board.cpp, kicad-cli gerber convert pcb) and the server's
// src/gerber_import.rs (cargo test).
// Run: node server/static/tests/gerber-import.test.js
"use strict";
const path = require("path"), assert = require("assert");
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const b = esbuild.buildSync({ entryPoints: [webPath("domains", "pcb", "editor", "pcbdialogs", "gerber-import-logic.ts")], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" });
const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require);
const GI = m.exports;
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 6).join("\n       ")); } }
console.log("gerber import under node");

test("an IPC-D-356 netlist is told from the Gerber files by name or by its records", () => {
  const ipc = "C  IPC-D-356 netlist\nP  JOB   board\nP  UNITS CUST 0\n317GND        J1  -1     D0400PA00X+010000Y+005000X0600Y0000R000S0\n999\n";
  assert.ok(GI.isIpcNetlist("board.ipc", ipc));
  assert.ok(GI.isIpcNetlist("board.d356", ""));
  assert.ok(GI.isIpcNetlist("netlist.txt", ipc), "by its records");
  assert.ok(!GI.isIpcNetlist("board-F_Cu.gbr", "%FSLAX46Y46*%\n%MOMM*%\nG04 ...*\n"));
  assert.ok(!GI.isIpcNetlist("board.drl", "M48\nMETRIC\nT1C0.300\n%\n"));
});

test("the report in a sentence: files, copper, nets and what went wrong", () => {
  assert.strictEqual(GI.reportSummary({ copper_layers: 4, nets: 12, files: [{ file: "a", layer: "F.Cu" }, { file: "b", layer: "drill" }, { file: "c", layer: "" }] }),
    "2 files used, 4 copper layers, 12 nets from the netlist, 1 left out.");
  assert.strictEqual(GI.reportSummary({ copper_layers: 2, net_conflicts: 1, unplaced_test_points: 3, files: [{ file: "a", layer: "F.Cu" }] }),
    "1 file used, 2 copper layers, 1 copper area touched by two nets, 3 netlist points on no copper.");
});

test("the layer choices are KiCad's layer names plus drill and leave out", () => {
  const ids = GI.GERBER_LAYER_CHOICES.map((c) => c[0]);
  for (const want of ["", "F.Cu", "B.Cu", "In1.Cu", "Edge.Cuts", "F.SilkS", "drill", "skip"]) assert.ok(ids.includes(want), want);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
