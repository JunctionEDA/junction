// node server/static/tests/split-units.test.js — Symbol Editor > Edit > Split into Units (eeschema/symbol_split_units.cpp
// on the schematic engine's jx_datasheet, op "split_units"; symedit/dialogs.ts splitIntoUnits is its dialog, mcp
// split_symbol_units its tool).
//
//   1. a made-up 187-pin two-channel LPDDR4-style symbol (one tall box) splits into Data A, CA/Clock A, Data B,
//      CA/Clock B, Power, Ground and NC/DNU, with every pin's number, name and type as it was, pins on the 1.27 mm
//      grid and RESET / ZQ with channel A's command pins;
//   2. max_pins cuts long units into shorter ones;
//   3. pins that were stacked stay stacked (same place, the hidden one still hidden);
//   4. a derived symbol and a symbol with one kind of pin are refused;
//   5. the automatic split (auto: true, AutoSplitSymbol): 64 pins stay one unit, 65 split, a multi-unit symbol and one the
//      split refuses come back as they were (split: false), and the threshold follows min_pins.
// Skipped (exit 0) when the schematic engine is not built here.
"use strict";
const path = require("path"), assert = require("assert/strict"), fs = require("fs");
const DIR = process.env.JX_ENGINE_DIR || path.join(__dirname, "..", "dist", "pyodide");
if (!fs.existsSync(path.join(DIR, "junction-sch-engine.js"))) { console.log("split-units: the schematic engine is not built here; skipped"); process.exit(0); }

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + String(e.message || e).split("\n").slice(0, 20).join("\n       ")); } }

/** A one-box symbol: pins down the left side, every 2.54 mm. */
function symbol(name, pins, extra = "") {
  const rows = pins.map((p, i) => `(pin ${p.type} line (at ${p.x ?? -10.16} ${p.y ?? -i * 2.54} 0) (length 2.54)${p.hide ? " (hide yes)" : ""} (name "${p.name}" (effects (font (size 1.27 1.27)))) (number "${p.number}" (effects (font (size 1.27 1.27)))))`).join("\n");
  return `(kicad_symbol_lib (version 20241209) (generator "test")
(symbol "${name}" (in_bom yes) (on_board yes)
 (property "Reference" "U" (at 0 2.54 0) (effects (font (size 1.27 1.27))))
 (property "Value" "${name}" (at 0 -2.54 0) (effects (font (size 1.27 1.27))))
 (symbol "${name}_0_1" (rectangle (start -7.62 2.54) (end 7.62 ${-pins.length * 2.54}) (stroke (width 0.254) (type default)) (fill (type background))))
 (symbol "${name}_1_1"
${rows}
 ))
${extra})`;
}
function lpddr4() {
  const pins = []; let n = 1; const add = (name, type) => pins.push({ number: "B" + n++, name, type });
  for (const c of ["A", "B"]) {
    for (let i = 0; i < 16; i++) add(`DQ${i}_${c}`, "bidirectional");
    for (let i = 0; i < 2; i++) { add(`DQS${i}_t_${c}`, "bidirectional"); add(`DQS${i}_c_${c}`, "bidirectional"); add(`DMI${i}_${c}`, "bidirectional"); }
    for (let i = 0; i < 6; i++) add(`CA${i}_${c}`, "input");
    for (const s of ["CS0", "CS1", "CKE0", "CKE1", "CK_t", "CK_c", "ODT_CA"]) add(`${s}_${c}`, "input");
  }
  add("ZQ0", "passive"); add("ZQ1", "passive"); add("RESET_n", "input");
  for (let i = 0; i < 8; i++) add("VDD1", "power_in"); for (let i = 0; i < 20; i++) add("VDD2", "power_in"); for (let i = 0; i < 20; i++) add("VDDQ", "power_in");
  for (let i = 0; i < 50; i++) add("VSS", "power_in"); for (let i = 0; i < 10; i++) add("NC", "no_connect"); for (let i = 0; i < 6; i++) add("DNU", "no_connect");
  return pins;
}
/** A small s-expression reader: lists of strings. */
function sexpr(text) {
  const re = /\s*(\(|\)|"(?:[^"\\]|\\.)*"|[^\s()"]+)/gy; const stack = [[]]; let m;
  while ((m = re.exec(text)) && m[1] !== undefined) {
    const t = m[1];
    if (t === "(") { const l = []; stack[stack.length - 1].push(l); stack.push(l); }
    else if (t === ")") stack.pop();
    else stack[stack.length - 1].push(t[0] === '"' ? t.slice(1, -1).replace(/\\(.)/g, "$1") : t);
  }
  return stack[0][0];
}
/** The pins of a symbol text: number, name, type, unit, place, hidden. */
function pinsOf(text) {
  const sym = sexpr(text); const out = [];
  for (const sub of sym) {
    if (!Array.isArray(sub) || sub[0] !== "symbol") continue;
    const unit = +(/_(\d+)_\d+$/.exec(sub[1]) || [0, 0])[1];
    for (const p of sub) {
      if (!Array.isArray(p) || p[0] !== "pin") continue;
      const f = (k) => p.find((x) => Array.isArray(x) && x[0] === k);
      const at = f("at"), hide = f("hide");
      out.push({ type: p[1], unit, x: +at[1], y: +at[2], name: f("name")[1], number: f("number")[1], hide: !!hide && hide[1] === "yes" });
    }
  }
  return out;
}

(async () => {
  const S = await require(path.join(DIR, "junction-sch-engine.js"))({ print: () => {}, printErr: () => {} });
  if (typeof S._jx_datasheet !== "function") { console.log("split-units: this schematic engine has no jx_datasheet; skipped"); process.exit(0); }
  const call = (req) => JSON.parse(S.ccall("jx_datasheet", "string", ["string"], [JSON.stringify(Object.assign({ op: "split_units" }, req))]));
  console.log("Split into Units on the schematic engine");
  const src = lpddr4();

  test("an LPDDR4 symbol splits into data, command/address, power, ground and NC units", () => {
    const r = call({ symbol: symbol("LPDDR4_TEST", src) });
    assert.equal(r.error, undefined, r.error);
    assert.deepEqual(r.units.map((u) => u.name), ["Data A", "CA/Clock A", "Data B", "CA/Clock B", "Power", "Ground", "NC/DNU"]);
    assert.equal(r.verified, true);
    const pins = pinsOf(r.symbol);
    assert.equal(pins.length, src.length);
    const key = (p) => `${p.number}|${p.name}|${p.type}`;
    assert.deepEqual(pins.map(key).sort(), src.map(key).sort());
    for (const p of pins) {
      assert.ok(p.unit >= 1 && p.unit <= 7, `${p.number} in unit ${p.unit}`);
      assert.ok(Math.abs(p.x / 1.27 - Math.round(p.x / 1.27)) < 1e-6 && Math.abs(p.y / 1.27 - Math.round(p.y / 1.27)) < 1e-6, `${p.number} off grid at ${p.x}, ${p.y}`);
    }
    const unitOf = (name) => pins.find((p) => p.name === name).unit;
    assert.equal(unitOf("RESET_n"), unitOf("CA0_A")); assert.equal(unitOf("ZQ0"), unitOf("CK_t_A"));
    assert.equal(unitOf("DQS1_c_B"), unitOf("DQ15_B")); assert.notEqual(unitOf("DQ0_A"), unitOf("DQ0_B"));
    assert.ok(/\(unit_name "Data A"\)/.test(r.symbol), "unit names written");
    // no two visible pins of a unit in one place
    const seen = new Set(); for (const p of pins) { if (p.hide) continue; const k = `${p.unit}:${p.x}:${p.y}`; assert.ok(!seen.has(k), `two pins at ${k}`); seen.add(k); }
  });

  test("max_pins cuts the long units", () => {
    const r = call({ symbol: symbol("LPDDR4_TEST", src), max_pins: 16 });
    assert.equal(r.error, undefined, r.error);
    assert.ok(r.units.every((u) => u.pins <= 16), JSON.stringify(r.units));
    assert.ok(r.units.some((u) => u.name === "Ground 4"), r.units.map((u) => u.name).join(", "));
    assert.equal(r.units.reduce((a, u) => a + u.pins, 0), src.length);
  });

  test("stacked pins stay stacked", () => {
    const pins = src.slice(); const i = pins.findIndex((p) => p.name === "VSS");
    pins[i] = Object.assign({}, pins[i], { x: -10.16, y: -500 }); pins[i + 1] = Object.assign({}, pins[i + 1], { x: -10.16, y: -500, hide: true });
    const r = call({ symbol: symbol("LPDDR4_TEST", pins) });
    assert.equal(r.error, undefined, r.error);
    const out = pinsOf(r.symbol); const a = out.find((p) => p.number === pins[i].number), b = out.find((p) => p.number === pins[i + 1].number);
    assert.deepEqual([a.unit, a.x, a.y, a.hide], [b.unit, b.x, b.y, false]); assert.equal(b.hide, true);
  });

  test("a derived symbol and one kind of pin are refused", () => {
    const base = symbol("BASE", src, `(symbol "CHILD" (extends "BASE") (property "Reference" "U" (at 0 0 0) (effects (font (size 1.27 1.27)))) (property "Value" "CHILD" (at 0 0 0) (effects (font (size 1.27 1.27)))))`);
    assert.match(call({ symbol: base, name: "CHILD" }).error || "", /derived|parent/i);
    const same = Array.from({ length: 20 }, (_, k) => ({ number: String(k + 1), name: `X${k}`, type: "passive" }));
    assert.match(call({ symbol: symbol("SAME", same) }).error || "", /nothing to split|same kind/i);
  });

  test("the automatic split: more than 64 pins split, the rest as they were", () => {
    // n pins of the LPDDR4's mix of jobs (data, command, power, ground, NC)
    const mixed = (n) => { const a = []; for (let k = 0; k < n; k++) { const p = src[(k * 7) % src.length]; a.push({ number: "P" + (k + 1), name: p.name + "_" + k, type: p.type }); } return a; };
    const at64 = call({ symbol: symbol("AT64", mixed(64)), auto: true });
    assert.equal(at64.split, false, JSON.stringify(at64).slice(0, 200)); assert.equal(pinsOf(at64.symbol).length, 64); assert.match(at64.reason || "", /64/);
    const at65 = call({ symbol: symbol("AT65", mixed(65)), auto: true });
    assert.equal(at65.split, true, JSON.stringify(at65).slice(0, 200)); assert.ok(at65.units.length >= 2); assert.equal(pinsOf(at65.symbol).length, 65);
    const big = call({ symbol: symbol("LPDDR4_TEST", src), auto: true });
    assert.equal(big.split, true); assert.equal(big.units.length, 7);
    // a symbol that already has units is left alone
    const multi = call({ symbol: big.symbol, auto: true });
    assert.equal(multi.split, false); assert.match(multi.reason || "", /several units/);
    assert.deepEqual(pinsOf(multi.symbol).map((p) => p.unit), pinsOf(big.symbol).map((p) => p.unit));
    // a refusal (an alternate body style) keeps the original
    const deMorgan = symbol("DM80", mixed(80)).replace(' (symbol "DM80_1_1"', ' (symbol "DM80_1_2" (rectangle (start -7.62 2.54) (end 7.62 -10.16) (stroke (width 0.254) (type default)) (fill (type background))))\n (symbol "DM80_1_1"');
    const refused = call({ symbol: deMorgan, auto: true });
    assert.equal(refused.split, false, JSON.stringify(refused).slice(0, 200)); assert.equal(refused.error, undefined); assert.match(refused.reason || "", /body style/); assert.equal(pinsOf(refused.symbol).length, 80);
    // the threshold is the preference's
    assert.equal(call({ symbol: symbol("AT65", mixed(65)), auto: true, min_pins: 100 }).split, false);
    assert.equal(call({ symbol: symbol("AT65", mixed(65)), auto: true, min_pins: 0 }).split, false);
  });

  test("every unit's top lines up and the fields clear every unit's pins", () => {
    const r = call({ symbol: symbol("LPDDR4_TEST", src) });
    const ref = /\(property\s+"Reference"\s+"[^"]*"\s*\(at ([-\d.]+) ([-\d.]+)/.exec(r.symbol), val = /\(property\s+"Value"\s+"[^"]*"\s*\(at ([-\d.]+) ([-\d.]+)/.exec(r.symbol);
    const pins = pinsOf(r.symbol);
    const ys = pins.map((p) => p.y);
    assert.ok(+ref[2] > Math.max(...ys), `Reference at ${ref[2]} is not above the pins (top pin ${Math.max(...ys)})`);
    assert.ok(+val[2] < Math.min(...ys), `Value at ${val[2]} is not below the pins (lowest pin ${Math.min(...ys)})`);
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
