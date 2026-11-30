// node server/static/tests/ref-prefix.test.js — per-sheet reference prefixes (sch-tools/ref-prefix.ts): a sheet's
// "Reference Prefix" field (or the annotate op's ref_prefix) starts the references a run numbers; each prefix is
// numbered on its own, and a reset moves a reference off an old prefix.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "sch-tools.js"));
const K = globalThis.KiCadCanvas, sch = globalThis.CollabTools.sch;

const LIB = `(lib_symbols (symbol "Device:R" (pin_numbers (hide yes)) (pin_names (offset 0)) (in_bom yes) (on_board yes)
  (property "Reference" "R" (at 2.032 0 90) (effects (font (size 1.27 1.27)))) (property "Value" "R" (at 0 0 90) (effects (font (size 1.27 1.27))))
  (symbol "R_1_1" (pin passive line (at 0 3.81 270) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
    (pin passive line (at 0 -3.81 90) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27))))))))`;
const sym = (id, x, ref, locked) => `(symbol (lib_id "Device:R") (at ${x} 50.8 0) (unit 1) (in_bom yes) (on_board yes) (dnp no)${locked ? " (locked yes)" : ""} (uuid "${id}")
  (property "Reference" "${ref}" (at ${x + 2} 49 0) (effects (font (size 1.27 1.27)))) (property "Value" "10k" (at ${x + 2} 52 0) (effects (font (size 1.27 1.27))))
  (pin "1" (uuid "${id}-1")) (pin "2" (uuid "${id}-2")))`;
const sheet = (uuid, syms) => K.parseDoc(`(kicad_sch (version 20250114) (generator "eeschema") (uuid "${uuid}") (paper "A4") ${LIB} ${syms.join(" ")} (sheet_instances (path "/" (page "1"))))`, "kicad_sch");

const sheetSym = (prefix) => K.parse(`(sheet (at 0 0) (size 10 10) (uuid "sh") (property "Sheetname" "Power" (at 0 0 0)) (property "Sheetfile" "p.kicad_sch" (at 0 0 0))${prefix === null ? "" : ` (property "Reference Prefix" "${prefix}" (at 0 0 0))`})`);
const text = (ch, id) => JSON.stringify(ch.find((c) => c.id === id) || null);

test("ref_prefix starts the new references, numbered on their own", () => {
  const d = sheet("a", [sym("s1", 25.4, "R1"), sym("s2", 50.8, "R?"), sym("s3", 76.2, "R?")]);
  const ch = sch.annotateChanges(d, { refPrefix: "PWR_" });
  assert.equal(ch.find((c) => c.id === "s1"), undefined, "an annotated R1 is kept");
  assert.match(text(ch, "s2"), /PWR_R1/); assert.match(text(ch, "s3"), /PWR_R2/);
});

test("a reset moves references onto the prefix, and off it again", () => {
  const d = sheet("a", [sym("s1", 25.4, "R4"), sym("s2", 50.8, "R9")]);
  const on = sch.annotateChanges(d, { keep: false, refPrefix: "MCU_" });
  assert.match(text(on, "s1"), /MCU_R1/); assert.match(text(on, "s2"), /MCU_R2/);
  // the sheet's prefix changed: the old one goes, the library letters stay
  const d2 = sheet("b", [sym("s1", 25.4, "MCU_R1"), sym("s2", 50.8, "MCU_R2")]);
  const re = sch.annotateChanges(d2, { keep: false, refPrefix: "CPU_" });
  assert.match(text(re, "s1"), /CPU_R1/); assert.doesNotMatch(text(re, "s1"), /CPU_MCU/);
  // no prefix on this sheet: a prefix the hierarchy names comes off on a reset
  const d3 = sheet("c", [sym("s1", 25.4, "PWR_R5")]); const sh = { doc: d3, path: null, page: 1, sheets: [sheetSym(""), sheetSym(null)] };
  const other = { doc: sheet("d", []), path: null, page: 2, sheets: [sheetSym("PWR_")] };
  const off = sch.annotateHierarchy([sh, other], { all: false, sheets: [{ sheet: sh }] }, { keep: false });
  assert.ok(JSON.parse(text(off.changes.get(d3) || [], "s1")).sexpr.includes('(property "Reference" "R1"'));
});

test("the sheet symbol's Reference Prefix field is used across the hierarchy", () => {
  const d = sheet("c", [sym("s1", 25.4, "R?"), sym("s2", 50.8, "R3")]);
  const sh = { doc: d, path: null, page: 2, sheets: [sheetSym("PWR_")] };
  const r = sch.annotateHierarchy([sh], { all: true, sheets: [{ sheet: sh }] }, { keep: false });
  const ch = r.changes.get(d) || [];
  assert.match(text(ch, "s1"), /PWR_R1/); assert.match(text(ch, "s2"), /PWR_R2/);
  assert.deepEqual(r.errors, []);
});
