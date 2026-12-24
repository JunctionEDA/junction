// gaps-batch3-tail.test.js — the end of the third gap batch: signal harnesses (tools/sch-tools/harness.ts on KiCad's
// bus aliases) and what follows in this file.
// Run: node server/static/tests/gaps-batch3-tail.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (...rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); } }

// ---------------------------------------------------------------- signal harnesses
const H = load("domains", "pcb", "tools", "sch-tools", "harness.ts");
const AL = { SWD: ["SWDIO", "SWCLK", "NRST"], USB: ["D+", "D-", "VBUS"], DEBUG: ["{SWD}", "UART{TX RX}", "LED[0..1]"] };
test("harness: nested harnesses, vectors and prefixed groups flatten to the nets KiCad makes", () => {
  assert.deepEqual(H.harnessNets("SWD", AL), ["SWDIO", "SWCLK", "NRST"]);
  assert.deepEqual(H.harnessNets("DEBUG", AL), ["SWDIO", "SWCLK", "NRST", "UART.TX", "UART.RX", "LED0", "LED1"]);
  assert.deepEqual(H.harnessNets("USB", AL, "J1"), ["J1.D+", "J1.D-", "J1.VBUS"]);
  const list = H.harnessList(AL);
  assert.deepEqual(list.map((d) => [d.name, d.harnesses, d.nets.length, d.problems]), [["DEBUG", ["SWD"], 7, []], ["SWD", [], 3, []], ["USB", [], 3, []]]);
});
test("harness: edits that would loop, repeat a net or name no harness are refused", () => {
  assert.match(H.harnessEditError("SWD", ["{DEBUG}"], AL), /contain itself/);
  assert.match(H.harnessEditError("X", ["A", "A"], AL), /twice/);
  assert.match(H.harnessEditError("X", ["{NOPE}"], AL), /no harness/);
  assert.match(H.harnessEditError("two words", ["A"], AL), /one word/);
  assert.equal(H.harnessEditError("I2C", ["SDA", "SCL"], AL), null);
  assert.equal(H.harnessLoop("DEBUG", AL), false);
});
test("harness connector: a labelled stub, the bus line and one entry plus label per net", () => {
  const r = H.harnessConnectorNodes("DEBUG", AL, [50.8, 50.8], { prefix: "" });
  assert.equal(r.label, "{DEBUG}");
  const kinds = r.nodes.map((n) => n[0]);
  assert.equal(kinds.filter((k) => k === "bus").length, 2);
  assert.equal(kinds.filter((k) => k === "bus_entry").length, 7);
  const labels = r.nodes.filter((n) => n[0] === "label").map((n) => n[1]);
  assert.deepEqual(labels, ["{DEBUG}", "SWDIO", "SWCLK", "NRST", "UART.TX", "UART.RX", "LED0", "LED1"]);
  // the first member's label sits on its entry's far end, the entry on the bus line
  const e0 = r.nodes.find((n) => n[0] === "bus_entry"); const at = e0.find((c) => c[0] === "at"); assert.deepEqual(at.slice(1), [50.8, 53.34]);
  const l0 = r.nodes.filter((n) => n[0] === "label")[1]; assert.deepEqual(l0.find((c) => c[0] === "at").slice(1, 3), [53.34, 55.88]);
  const g = H.harnessConnectorNodes("USB", AL, [0, 0], { side: "left", labelKind: "global_label" });
  const gl = g.nodes.find((n) => n[0] === "global_label"); assert.equal(gl[1], "{USB}"); assert.equal(gl.find((c) => c[0] === "shape")[1], "bidirectional");
  assert.equal(g.nodes.find((n) => n[0] === "bus_entry").find((c) => c[0] === "size")[1], -2.54);
});
test("harness connector: in the netlist each entry's wire is the harness member's net", () => {
  require(path.join(__dirname, "..", "sch-tools.js"));
  const K = globalThis.KiCadCanvas, N = K.pcbNetlist, SN = K.schNets, sch = globalThis.CollabTools.sch;
  const r = H.harnessConnectorNodes("DEBUG", AL, [50.8, 50.8], {});
  let n = 0; const txt = r.nodes.map((nd) => { nd.push(["uuid", "h" + (++n)]); return K.serialize(nd); }).join(" ");
  const doc = K.parseDoc(`(kicad_sch (version 20251024) (uuid "root") (lib_symbols) ${txt} (wire (pts (xy 53.34 55.88) (xy 63.5 55.88)) (uuid "w1")) (wire (pts (xy 53.34 63.5) (xy 63.5 63.5)) (uuid "w4")))`);
  const helpers = { symbolPins: sch._.symbolPins, isPower: () => false };
  const { netMap } = N.buildNetlist({ doc, uuid: "root", file: "h.kicad_sch" }, () => null, helpers, "h", { busAliases: AL });
  const index = SN.nameIndex(netMap);
  assert.ok(index.get("0|w1"), "the first wire has a net");
  assert.equal(index.get("0|w1"), index.get("0|h4"), "the wire on SWDIO's entry is the SWDIO label's net");
  assert.equal(index.get("0|w4"), index.get("0|" + "h" + (4 + 2 * 3)), "the fourth entry's wire is UART.TX");
  assert.notEqual(index.get("0|w1"), index.get("0|w4"));
});

// ---------------------------------------------------------------- printed electronics
require(path.join(__dirname, "..", "pcb-tools.js")); const PR = globalThis.PcbTools.printed;
const PCBH = `(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (39 "User.1" user))`;
const board = (body) => globalThis.KiCadCanvas.parseDoc(`${PCBH}\n${body}\n)`, "kicad_pcb");
const X = `(segment (start 0 5) (end 10 5) (width 0.3) (layer "F.Cu") (net "A") (uuid "s1"))
  (segment (start 5 0) (end 5 10) (width 0.2) (layer "B.Cu") (net "B") (uuid "s2"))
  (segment (start 0 8) (end 10 8) (width 0.2) (layer "F.Cu") (net "B") (uuid "s3"))`;
test("printed electronics: crossings of different nets on different layers, same-net ones left alone", () => {
  const c = PR.crossovers(board(X), { layer: "User.1", margin: 0.5 });
  assert.equal(c.length, 1); assert.deepEqual([c[0].x, c[0].y, c[0].nets, c[0].covered], [5, 5, ["A", "B"], false]);
  assert.equal(c[0].half, 0.65);
});
test("printed electronics: a patch covers the crossing with the margin, a small one does not", () => {
  const r = PR.dielectricPatchNodes(board(X), { layer: "User.1", margin: 0.5 });
  assert.equal(r.nodes.length, 1);
  const K = globalThis.KiCadCanvas; const patched = board(X + "\n" + r.nodes.map((n) => K.serialize(n)).join("\n"));
  assert.equal(PR.crossovers(patched, { layer: "User.1", margin: 0.5 })[0].covered, true);
  const small = board(X + `\n(gr_rect (start 4.8 4.8) (end 5.2 5.2) (stroke (width 0) (type solid)) (fill yes) (layer "User.1") (uuid "p1"))`);
  assert.equal(PR.crossovers(small, { layer: "User.1", margin: 0.5 })[0].covered, false);
  assert.deepEqual(PR.printedSettings(JSON.stringify({ junction: { printed_electronics: { enabled: true, dielectric_layer: "User.2", margin: 0.3 } } })), { enabled: true, layer: "User.2", margin: 0.3 });
});

// ---------------------------------------------------------------- Simulink co-simulation export
const SL = load("domains", "pcb", "sim", "simulink.ts");
const DECK = `RC filter
V1 in 0 DC 0 SIN(0 1 1k)
R1 in out 1k
C1 out 0 100n
D1 out 0 1N4148
.tran 10u 5m
.end`;
test("simulink: R, C and sources become Simscape blocks, probes outports, inputs controlled sources", () => {
  const r = SL.simulinkScript(DECK, { model: "rc", probes: ["V(out)"], inputs: [] });
  assert.equal(r.model, "rc"); assert.deepEqual(r.outputs, ["V(out)"]); assert.deepEqual(r.nets.sort(), ["0", "in", "out"]);
  assert.match(r.script, /add_block\('fl_lib\/Electrical\/Electrical Elements\/Resistor', \[sub '\/R1'\], 'Position', \[[^\]]+\], 'R', '1000'\);/);
  assert.match(r.script, /Capacitor', \[sub '\/C1'\].*'c', '1e-7'/);
  assert.match(r.script, /AC Voltage Source', \[sub '\/V1'\].*'amp', '1', 'frequency', '1000'/);
  assert.match(r.script, /Voltage Sensor/); assert.match(r.script, /built-in\/Outport/);
  assert.ok(r.skipped.some((x) => /^D1: a diode/.test(x)));
  assert.ok(/\nfunction nets = jx_join[\s\S]*end$/.test(r.script.trim()), "the local function closes the script");
  const c = SL.simulinkScript(DECK, { inputs: ["v1"] });
  assert.deepEqual(c.inputs, ["V1"]); assert.match(c.script, /Controlled Voltage Source/); assert.match(c.script, /built-in\/Inport/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
