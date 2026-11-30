// node server/static/tests/live-duplicates.test.js — Live duplicate designators and locked references (ours):
// sch-tools' duplicateRefMarkers (CheckAnnotation's duplicate_reference kept to the sheet on screen, over the
// hierarchy's instances) and annotateHierarchy's keepLocked: a reset leaves a locked symbol's reference and keeps its number taken.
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

test("a reference used twice on the open sheet is marked on both symbols, once", () => {
  const d = sheet("a", [sym("s1", 25.4, "R1"), sym("s2", 50.8, "R2"), sym("s3", 76.2, "R1")]);
  const m = sch.duplicateRefMarkers([{ doc: d }], 0);
  assert.equal(m.length, 1); assert.equal(m[0].code, "duplicate_reference"); assert.equal(m[0].severity, "error");
  assert.match(m[0].text, /R1/); assert.deepEqual(m[0].ids.slice().sort(), ["s1", "s3"]);
  assert.equal(sch.duplicateRefMarkers([{ doc: sheet("b", [sym("s1", 25.4, "R1"), sym("s2", 50.8, "R2")]) }], 0).length, 0);
});

test("a clash with a symbol on another sheet is marked on this sheet only", () => {
  const a = sheet("a", [sym("s1", 25.4, "R1")]), b = sheet("b", [sym("t1", 25.4, "R1"), sym("t2", 50.8, "R5")]);
  const onA = sch.duplicateRefMarkers([{ doc: a, page: 1 }, { doc: b, page: 2 }], 0);
  assert.equal(onA.length, 1); assert.deepEqual(onA[0].ids, ["s1"]);
  const onB = sch.duplicateRefMarkers([{ doc: a, page: 1 }, { doc: b, page: 2 }], 1);
  assert.equal(onB.length, 1); assert.deepEqual(onB[0].ids, ["t1"]);
});

test("a reset leaves a locked symbol's reference, and nothing else takes its number", () => {
  const d = sheet("a", [sym("s1", 25.4, "R7"), sym("s2", 50.8, "R1", true), sym("s3", 76.2, "R?")]);
  const ch = sch.annotateChanges(d, { keep: false });
  assert.equal(ch.find((c) => c.id === "s2"), undefined, "the locked R1 is not touched");
  const all = new Map(ch.map((c) => [c.id, c])); assert.ok(all.has("s1") && all.has("s3"));
  const text = (id) => JSON.stringify(all.get(id));
  assert.ok(/R2/.test(text("s1")) && /R3/.test(text("s3")), text("s1") + "\n" + text("s3"));
  // without keepLocked a reset renumbers it too
  const ch2 = sch.annotateChanges(d, { keep: false, keepLocked: false });
  assert.ok(/R1/.test(JSON.stringify(ch2.find((c) => c.id === "s1"))));
});
