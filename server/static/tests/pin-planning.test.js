// pin-planning.test.js — ours (forum request "FPGA and MCU pin planning", canvas/pin-planning.ts): a vendor pinout table
// becomes a symbol (one unit, or a unit per bank plus a power unit, power stacked, used pins only when asked), and a
// package delay table becomes pad-to-die delays.
// Run: node server/static/tests/pin-planning.test.js
"use strict";
const path = require("path"), assert = require("assert");
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (...rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };
const PP = load("domains", "pcb", "canvas", "pin-planning.ts");
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 6).join("\n       ")); } }
console.log("pin planning under node");

// an STM32CubeMX pinout export
const CUBE = `"Position","Name","Type","Signal","Label"
"1","VBAT","Power","",""
"2","PC13","I/O","GPIO_Output","LED"
"3","PC14-OSC32_IN","I/O","",""
"5","PH0-OSC_IN","I/O","RCC_OSC_IN",""
"7","NRST","Reset","",""
"8","VSSA","Power","",""
"9","VDDA","Power","",""
"10","PA0-WKUP","I/O","ADC1_IN0","SENSE"
"23","VSS","Power","",""
"24","VDD","Power","",""
"35","VSS","Power","",""
"36","VDD","Power","",""
"47","VSS","Power","",""
"48","VDD","Power","",""`;
// an FPGA package file: a preamble, then the table
const FPGA = `Device/Package xc7a35tcsg324 10/30/2026
Pin,Pin Name,Memory Byte Group,Bank,VCCAUX Group,Super Logic Region,I/O Type,No-Connect
A1,GND,NA,NA,NA,NA,NA,NA
A2,IO_L1N_T0_34,0,34,NA,NA,HR,NA
A3,IO_L1P_T0_34,0,34,NA,NA,HR,NA
B1,VCCO_34,NA,34,NA,NA,NA,NA
B2,IO_L2N_T0_35,0,35,NA,NA,HR,NA
B3,GND,NA,NA,NA,NA,NA,NA
C1,VCCINT,NA,NA,NA,NA,NA,NA
C2,IO_L2P_T0_35,0,35,NA,NA,HR,NA
Total Number of Pins, 8`;

test("readTable: the separator and the header found, preamble and totals skipped", () => {
  const t = PP.readTable(FPGA); assert.ok(t); assert.strictEqual(t.sep, ",");
  assert.strictEqual(t.header[0], "Pin"); assert.strictEqual(t.rows.length, 8);
  const c = PP.detectColumns(t.header); assert.strictEqual(c.number, 0); assert.strictEqual(c.name, 1); assert.strictEqual(c.bank, 3);
  const tc = PP.readTable(CUBE); const cc = PP.detectColumns(tc.header);
  assert.strictEqual(cc.number, 0); assert.strictEqual(cc.name, 1); assert.strictEqual(cc.type, 2); assert.strictEqual(cc.signal, 4);
});

test("pin types: power and ground, I/O, reset, NC", () => {
  const pins = PP.pinoutPins(PP.readTable(CUBE)); const by = (n) => pins.find((p) => p.number === n);
  assert.strictEqual(by("1").type, "power_in"); assert.strictEqual(by("2").type, "bidirectional"); assert.strictEqual(by("7").type, "input");
  assert.ok(by("23").ground && by("8").ground && !by("24").ground);
  assert.strictEqual(PP.pinType("", "NC"), "no_connect"); assert.strictEqual(PP.pinType("", "VCCO_34"), "power_in"); assert.strictEqual(PP.pinType("HR", "IO_L1N_T0_34"), "bidirectional");
});

/** The pins of a generated symbol: unit, type, position, rotation, hidden, name, number. */
function pinsOf(text) {
  const out = []; let unit = 0;
  for (const line of text.split("\n")) {
    const u = /\(symbol "[^"]*_(\d+)_1"/.exec(line); if (u) unit = Number(u[1]);
    const m = /\(pin (\w+) line \(at ([-\d.]+) ([-\d.]+) (\d+)\) \(length [\d.]+\)( \(hide yes\))? \(name "([^"]*)".*\(number "([^"]*)"/.exec(line);
    if (m) out.push({ unit, type: m[1], x: Number(m[2]), y: Number(m[3]), rot: Number(m[4]), hide: !!m[5], name: m[6], number: m[7] });
  }
  return out;
}
const onGrid = (v) => Math.abs(v / 2.54 - Math.round(v / 2.54)) < 1e-6;

test("a one-unit symbol: every pin on the 100 mil grid, no two shown pins in one place, power stacked by name", () => {
  const r = PP.symbolFromPinout(PP.pinoutPins(PP.readTable(CUBE)), { name: "STM32F411CEU6" });
  assert.strictEqual(r.units, 1); assert.strictEqual(r.omitted, 0);
  const pins = pinsOf(r.text); assert.strictEqual(pins.length, 14);
  for (const p of pins) assert.ok(onGrid(p.x) && onGrid(p.y), `${p.number} at ${p.x},${p.y}`);
  const shown = pins.filter((p) => !p.hide), spots = new Set(shown.map((p) => p.x + "," + p.y));
  assert.strictEqual(spots.size, shown.length, "shown pins overlap");
  // three VSS share one place (two hidden), three VDD another; VSS below the body (rot 90), VDD above (rot 270)
  const vss = pins.filter((p) => p.name === "VSS"), vdd = pins.filter((p) => p.name === "VDD");
  assert.strictEqual(new Set(vss.map((p) => p.x + "," + p.y)).size, 1); assert.strictEqual(vss.filter((p) => p.hide).length, 2);
  assert.ok(vss.every((p) => p.rot === 90) && vdd.every((p) => p.rot === 270));
  assert.ok(/\(property "Reference" "U"/.test(r.text) && /\(property "Value" "STM32F411CEU6"/.test(r.text));
});

test("used pins only, named by their signal; dedicated and power pins stay", () => {
  const r = PP.symbolFromPinout(PP.pinoutPins(PP.readTable(CUBE)), { name: "MCU", onlyUsed: true, signalNames: true });
  const pins = pinsOf(r.text), names = pins.map((p) => p.name);
  assert.ok(names.includes("LED") && names.includes("SENSE") && names.includes("NRST") && names.includes("VBAT"));
  assert.ok(!names.includes("PC14-OSC32_IN"), "an unused I/O is left off");
  assert.strictEqual(r.omitted, 1);
});

test("a unit per bank and a power unit, named", () => {
  const r = PP.symbolFromPinout(PP.pinoutPins(PP.readTable(FPGA)), { name: "XC7A35T", splitByBank: true });
  assert.strictEqual(r.units, 3);
  assert.ok(/unit_name "Bank 34"/.test(r.text) && /unit_name "Bank 35"/.test(r.text) && /unit_name "Power"/.test(r.text));
  const pins = pinsOf(r.text);
  assert.deepStrictEqual(pins.filter((p) => p.unit === 1).map((p) => p.number).sort(), ["A2", "A3"]);
  assert.deepStrictEqual(pins.filter((p) => p.unit === 3).map((p) => p.number).sort(), ["A1", "B1", "B3", "C1"]);
  for (const p of pins) assert.ok(onGrid(p.x) && onGrid(p.y));
});

test("pad delays: ps or ns, a min/max pair averaged, lengths in mm or mils", () => {
  const t = PP.readTable("Pin,Pin Name,Min Trace Delay (ps),Max Trace Delay (ps)\nA2,IO_L1N,100,120\nA3,IO_L1P,90.5,90.5\nB3,GND,0,0");
  assert.deepStrictEqual(PP.padDelays(t), [{ number: "A2", delayPs: 110 }, { number: "A3", delayPs: 90.5 }]);
  assert.deepStrictEqual(PP.padDelays(PP.readTable("Ball\tDelay (ns)\nA1\t0.05")), [{ number: "A1", delayPs: 50 }]);
  const l = PP.padDelays(PP.readTable("Pin;Length (mil)\n1;100\n2;0"));
  assert.strictEqual(l.length, 1); assert.ok(Math.abs(l[0].lengthMm - 2.54) < 1e-9);
});

test("applyPadDelays writes die_delay / die_length on the listed pads and reports the missing ones", () => {
  const SX = load("domains", "pcb", "canvas", "sexpr.ts");
  const fp = SX.parse('(footprint "BGA" (layer "F.Cu") (pad "A1" smd circle (at 0 0) (size 0.4 0.4) (layers "F.Cu") (die_length 1)) (pad "A2" smd circle (at 1 0) (size 0.4 0.4) (layers "F.Cu") (die_delay 5)))');
  const r = PP.applyPadDelays(fp, [{ number: "a1", delayPs: 12.345678 }, { number: "Z9", lengthMm: 3 }], { clear: true });
  assert.strictEqual(r.pads, 1); assert.deepStrictEqual(r.missing, ["Z9"]);
  const text = SX.serialize ? SX.serialize(fp) : JSON.stringify(fp);
  assert.ok(/die_delay"?,? ?12\.3457/.test(text), text);
  assert.ok(!/die_delay"?,? ?5\b/.test(text), "A2's delay is cleared: " + text);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
