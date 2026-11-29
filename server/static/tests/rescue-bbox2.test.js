// rescue-bbox2.test.js — the integer boxes the screen's EE_RTREE keys every remaining item type by
// (SCH_ITEM::GetBoundingBox + GetPenWidth, eeschema/sch_rtree.h insert): arcs, beziers, ellipses, graphic lines with
// line endings, SCH_TEXT, every label kind with its fields, SCH_TEXTBOX, SCH_TABLE, SCH_RULE_AREA, SCH_SHEET with its
// fields and pins, SCH_SYMBOL (body, pins, fields, transform; at each stage of the open), SCH_BITMAP and SCH_GROUP; and
// the open's insert order (FixupEmbeddedData's Update of the items naming a font).
// Expected values marked "g++" were printed by a driver compiled with g++ 13 over this repo's kimath (BOX2I,
// EDA_ANGLE, RotatePoint, CalcArcCenter, IsStraightArc, BEZIER_POLY, TRANSFORM), common/newstroke_font.cpp and the
// PEGTL markup grammar, with EDA_TEXT::GetTextBox / STROKE_FONT and the items' GetBoundingBox transcribed; the pieces
// of an item (body, fields, pins) are merged by the same BOX2I in C++.  The others are worked out by hand.
// Run: node server/static/tests/rescue-bbox2.test.js
"use strict";
const assert = require("assert");
const path = require("path");
const { webPath } = require("./web-path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
globalThis.window = globalThis;
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
function load(...p) {
  const out = esbuild.buildSync({ entryPoints: [webPath(...p)], bundle: true, format: "cjs", target: "es2020", write: false, platform: "node", logLevel: "silent" });
  const m = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(m, m.exports, require); return m.exports;
}
const K = globalThis.KiCadCanvas;
const IB = load("editor", "sch-item-box.ts");
const RT = load("editor", "sch-rtree.ts");
const RS = load("editor", "rescue-symbols-logic.ts");
// the sheet tools' point queries, which the editor takes from window.CollabTools.sch (the open's cleanup)
const SJ = load("tools", "sch-tools", "junction.ts"), SD = load("tools", "sch-tools", "drag.ts");
RS.setPointQueries({ analyzePoint: SJ.analyzePoint, connPoints: SD.connPoints });

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; } catch (e) { failed++; console.log("FAIL " + name + ": " + (e && e.stack || e)); } }
console.log("R-tree keys of every schematic item type (integer GetBoundingBox + GetPenWidth)");

const U = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const ROOT = "f1f1f1f1-0000-4000-8000-000000000000";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAACXBIWXMAAA7EAAAOxAGVKw4bAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg==";
const F = (h, extra = "") => `(effects (font (size ${h} ${h})${extra}))`;
const pin = (type, shape, x, y, a, name, num, nameSize = 1.27, hide = "") => `(pin ${type} ${shape} (at ${x} ${y} ${a}) (length 2.54)${hide} (name "${name}" ${F(nameSize)}) (number "${num}" ${F(1.27)}))`;
const LIB = `(symbol "Fix:U" (property "Reference" "U" (at 0 0 0) ${F(1.27)})
  (symbol "U_0_1"
    (rectangle (start -5.08 5.08) (end 5.08 -5.08) (stroke (width 0.254) (type default)) (fill (type none)))
    (arc (start -2.54 5.08) (mid 0 6.35) (end 2.54 5.08) (stroke (width 0.1524) (type default)) (fill (type none)))
    (text "IC" (at 0 0 900) ${F(1.27)}))
  (symbol "U_1_1" ${pin("input", "line", -7.62, 2.54, 0, "IN", "1")} ${pin("output", "inverted", 7.62, 0, 180, "OUT", "2")}
    ${pin("input", "clock", 0, 7.62, 270, "CLK", "3", 1.016)} ${pin("power_in", "line", 0, -7.62, 90, "VCC", "4", 1.27, " hide")}))`;
const FIXTURE = `(kicad_sch (version 20250114) (generator "eeschema") (uuid "${ROOT}") (paper "A3") (lib_symbols ${LIB})
 (arc (start 10 10) (mid 12 8) (end 14 10) (stroke (width 0.2) (type default)) (fill (type none)) (uuid "${U(1)}"))
 (bezier (pts (xy 20 10) (xy 22 5) (xy 25 15) (xy 27 10)) (stroke (width 0.15) (type default)) (fill (type none)) (uuid "${U(2)}"))
 (ellipse (center 40 10) (major_radius 5) (minor_radius 2) (rotation_angle 30) (stroke (width 0.1) (type default)) (fill (type none)) (uuid "${U(3)}"))
 (ellipse_arc (center 55 10) (major_radius 4) (minor_radius 3) (rotation_angle 0) (start_angle 20) (end_angle 200) (stroke (width 0.1) (type default)) (fill (type none)) (uuid "${U(4)}"))
 (polyline (pts (xy 10 30) (xy 20 25)) (stroke (width 0.25) (type default)) (end_shape arrow (length 1.5) (width 1)) (uuid "${U(5)}"))
 (text "Hello ~{World}" (exclude_from_sim no) (at 30 30 0) (effects (font (size 1.27 1.27) (thickness 0.254) bold) (justify left bottom)) (uuid "${U(6)}"))
 (label "NET_A" (at 40 30 0) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "${U(7)}")
   (property "Netclass" "Power" (at 40 32 0) (show_name no) (do_not_autoplace no) (effects (font (size 1 1) italic) (justify left))))
 (global_label "SIG" (shape input) (at 60 30 180) (fields_autoplaced yes) (effects (font (size 1.27 1.27)) (justify right)) (uuid "${U(8)}")
   (property "Intersheetrefs" "\${INTERSHEET_REFS}" (at 52 30 0) (show_name no) (do_not_autoplace no) (effects (font (size 1.27 1.27)) (justify right))))
 (hierarchical_label "H1" (shape output) (at 80 30 90) (effects (font (size 1.5 1.5)) (justify left)) (uuid "${U(9)}"))
 (directive_label "" (length 2.54) (shape diamond) (at 90 30 0) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "${U(10)}")
   (property "Netclass" "HV" (at 91 27 0) (show_name no) (do_not_autoplace no) (effects (font (size 1.27 1.27) italic) (justify left))))
 (text_box "Box text" (exclude_from_sim no) (at 10 50 0) (size 15 8) (margins 1 1 1 1) (stroke (width 0.3) (type solid)) (fill (type none)) (effects (font (size 1.27 1.27)) (justify left top)) (uuid "${U(11)}"))
 (table (column_count 2) (border (external yes) (header yes) (stroke (width 0.1) (type solid))) (separators (rows yes) (cols yes) (stroke (width 0.1) (type solid)))
   (column_widths 10 12) (row_heights 5)
   (cells (table_cell "a" (exclude_from_sim no) (at 30 50 0) (size 10 5) (margins 0.5 0.5 0.5 0.5) (span 1 1) (fill (type none)) (effects (font (size 1.27 1.27)) (justify left top)) (uuid "${U(21)}"))
          (table_cell "b" (exclude_from_sim no) (at 40 50 0) (size 12 5) (margins 0.5 0.5 0.5 0.5) (span 1 1) (fill (type none)) (effects (font (size 1.27 1.27)) (justify left top)) (uuid "${U(22)}")))
   (uuid "${U(12)}"))
 (rule_area (polyline (pts (xy 10 70) (xy 30 70) (xy 30 80) (xy 10 80)) (stroke (width 0.2) (type dash)) (fill (type none)) (uuid "${U(13)}")))
 (sheet (at 120 40) (size 20 15) (stroke (width 0.1524) (type solid)) (fill (color 0 0 0 0.0000)) (uuid "${U(14)}")
   (property "Sheetname" "Sub" (at 120 39.3 0) (effects (font (size 1.27 1.27)) (justify left bottom)))
   (property "Sheetfile" "sub.kicad_sch" (at 120 55.6 0) (effects (font (size 1.27 1.27)) (justify left top)))
   (pin "IN" input (at 120 45 180) (uuid "${U(31)}") (effects (font (size 1.27 1.27)) (justify left)))
   (pin "OUT" output (at 140 50 0) (uuid "${U(32)}") (effects (font (size 1.27 1.27)) (justify right)))
   (pin "T" bidirectional (at 125 40 90) (uuid "${U(33)}") (effects (font (size 1.27 1.27)) (justify right))))
 (symbol (lib_id "Fix:U") (at 100.33 80.01 90) (mirror x) (unit 1) (uuid "${U(15)}")
   (property "Reference" "U1" (at 103 70 0) ${F(1.27)})
   (property "Value" "MCU" (at 103 82 90) ${F(1.27)})
   (property "Footprint" "" (at 0 0 0) (hide yes) ${F(1.27)})
   (instances (project "fix" (path "/${ROOT}" (reference "U17") (unit 1)))))
 (image (at 150 120) (scale 1.5) (uuid "${U(16)}") (data "${PNG}"))
 (group "" (uuid "${U(17)}") (members "${U(1)}" "${U(2)}"))
)`;
const doc = K.parseDoc(FIXTURE, "kicad_sch");
const key = (n, kc = {}) => IB.itemTreeKey(doc.items.get(U(n)), IB.DEFAULT_BOX_SETTINGS, Object.assign({ doc, path: "/" + ROOT }, kc));
const at = (n) => doc.items.get(U(n));

// ---------------------------------------------------------------- 1. every type against g++
const G = {
  1: [[99000, 79000, 42000, 22000], 2000],      // arc: SetArcGeometry, computeArcBBox, Inflate( 2000 / 2 )
  2: [[199250, 84891, 71500, 30279], 1500],     // bezier: BEZIER_POLY::GetPoly( m_MaxError 200 ) merged
  3: [[355059, 69086, 89882, 61828], 1000],     // ellipse: SHAPE_ELLIPSE::BBox( 0 )
  4: [[509500, 89239, 78588, 41261], 1000],     // ellipse arc 20 .. 200 degrees
  5: [[98750, 248750, 102501, 52501], 2500],    // graphic SCH_LINE + GetLineEndingsBoundingBox (arrow 1.5 x 1)
  6: [[300000, 276289, 115753, 27166], 2541],   // SCH_TEXT, bold 0.254 migrated to 1588 (below 20260826), pen x 1.6
  7: [[398412, 279043, 60433, 45508], 1588],    // SCH_LABEL body + its field offset by GetSchematicTextOffset
  8: [[475668, 286502, 125126, 26996], 1588],   // SCH_GLOBALLABEL input + "[?]" Intersheetrefs field offset
  9: [[790438, 251297, 19125, 51751], 1875],    // SCH_HIERLABEL output at 90 (SPIN UP)
  10: [[889046, 259784, 47369, 41010], 1524],   // SCH_DIRECTIVE_LABEL diamond + field; pen GetEffectiveTextPenWidth( 6 mils )
  11: [[98500, 498500, 153000, 83000], 3000],   // SCH_TEXTBOX
  12: [[300000, 500000, 220000, 50000], 0],     // SCH_TABLE: first and last cell (no stroke: width 0), pen 0
  13: [[99000, 699000, 202000, 102000], 2000],  // SCH_RULE_AREA
  14: [[1196952, 375536, 206096, 197928], 1524], // SCH_SHEET body + Sheetname / Sheetfile + three pins
  15: [[923289, 680141, 132081, 199970], 0],    // SCH_SYMBOL: library body (pins, shapes, text) transformed + fields
};
for (const [n, [box, pen]] of Object.entries(G)) {
  test(`${at(+n).kind}: GetBoundingBox and GetPenWidth (g++)`, () => assert.deepStrictEqual(key(+n), { box, pen }));
}

// ---------------------------------------------------------------- 2. a symbol at each stage of the open
test("symbol: LIB_SYMBOL::GetDummy while parsed, the library copy once linked, the instance's reference once open (g++)", () => {
  // parse: m_part null, so GetDummy's 400 mil square and "??" (150 mils), with "U1" and "MCU" (CurrentSheet() empty)
  assert.deepStrictEqual(key(15, { stage: "parse" }).box, [952500, 686188, 101600, 164712]);
  // UpdateLocalLibSymbolLinks: the body of the screen's Fix:U; the reference still the field's own "U1"
  assert.deepStrictEqual(key(15, { stage: "linked" }).box, [923289, 686188, 132081, 193923]);
  // OpenProjectFiles with the root as CurrentSheet(): GetRef( root path ) is the instance's "U17"
  assert.deepStrictEqual(key(15, { stage: "open" }).box, [923289, 680141, 132081, 199970]);
  // a path the symbol has no instance on: refFor falls back to the Reference field's text
  assert.deepStrictEqual(key(15, { stage: "final", path: "/" + ROOT + "/" + U(14) }).box, [923289, 686188, 132081, 193923]);
});

// ---------------------------------------------------------------- 3. bitmaps and groups (by hand)
test("SCH_BITMAP: REFERENCE_IMAGE::GetBoundingBox from the PNG's pixels and pHYs, the version's rescale (by hand)", () => {
  // the PNG is 3 x 2 px, pHYs 3780 px/m: wx "37.80" px/cm, PPI KiROUND( 37.8 x 2.54 ) = 96, the legacy PPI (37 x 2.54)
  // 94.  (scale 1.5) then, below 20260623, SetImageScale( 1.5 x 96 / 94 ): scale 1.5 x ( 1.5319… / 1.5 ) = 1.5319….
  // GetSize: KiROUND( 3 x 254000 / 96 x 1.5319… ) = 12160, KiROUND( 2 x … ) = 8106; ByCenter( (150, 120) mm )
  assert.deepStrictEqual(key(16), { box: [1500000 - 6080, 1200000 - 4053, 12160, 8106], pen: 0 });
  // rotated 90 the bounding size is swapped; 45 degrees mixes |cos| and |sin| (EDA_ANGLE exact at 45: √2 / 2)
  const rot = (a) => IB.itemTreeKey({ kind: "image", node: K.parse(`(image (at 150 120) (rotate ${a}) (scale 1.5) (data "${PNG}"))`) }, IB.DEFAULT_BOX_SETTINGS, { version: 20260623 });
  // 20260623: no rescale, so 3 x 254000 / 96 x 1.5 = 11906.25 -> 11906, 2 x … = 7937.5 -> 7938
  assert.deepStrictEqual(rot(0).box, [1500000 - 5953, 1200000 - 3969, 11906, 7938]);
  assert.deepStrictEqual(rot(90).box, [1500000 - 3969, 1200000 - 5953, 7938, 11906]);
  const c = Math.SQRT1_2, w = Math.round(11906 * c + 7938 * c);
  assert.deepStrictEqual(rot(-45).box, [1500000 - Math.trunc(w / 2), 1200000 - Math.trunc(w / 2), w, w]);
});
test("SCH_GROUP: resolveGroups Appends it before its members are added: an unset BOX2I grown by 10 mils, pen 0", () => {
  assert.deepStrictEqual(key(17), { box: [-2540, -2540, 5080, 5080], pen: 0 });
});

// ---------------------------------------------------------------- 4. stroke defaults
test("a (stroke …) without (width …) is the parser's 6 mils; no (stroke …) at all is the constructor's 0", () => {
  const k = (s) => IB.itemTreeKey({ kind: K.parse(s)[0], node: K.parse(s) }, IB.DEFAULT_BOX_SETTINGS, { version: 20250114 });
  assert.deepStrictEqual(k("(arc (start 0 0) (mid 1 -1) (end 2 0) (stroke (type dash)))"), { box: [-762, -10762, 21524, 11524], pen: 1524 });
  assert.deepStrictEqual(k("(arc (start 0 0) (mid 1 -1) (end 2 0))"), { box: [0, -10000, 20000, 10000], pen: 0 });
  assert.deepStrictEqual(k("(text_box \"x\" (at 0 0 0) (size 1 1) (effects (font (size 1 1))))"), { box: [0, 0, 10000, 10000], pen: 0 });
  assert.deepStrictEqual(k("(text_box \"x\" (at 0 0 0) (size 1 1) (stroke (type solid)) (effects (font (size 1 1))))"), { box: [-762, -762, 11524, 11524], pen: 1524 });
});

// ---------------------------------------------------------------- 5. the open's insert order
test("open: FixupEmbeddedData Updates (Remove, Append) every item whose text or a child's names a font, in Items() order", () => {
  const e = (id, x, faced) => ({ item: id, type: RT.KICAD_T.SCH_TEXT_T, box: [x, 0, 10, 10], pen: 0, faced });
  // one leaf: Remove takes b out (RemoveChild moves the last child, d, into its slot), Append puts it at the end
  assert.deepStrictEqual(RT.loadedScreenTree([e("a", 0), e("b", 100, true), e("c", 200), e("d", 300)], 1).tree.items(), ["a", "d", "c", "b"]);
  // b then d: [a d c b], then d out ([a b c]) and back at the end
  assert.deepStrictEqual(RT.loadedScreenTree([e("a", 0), e("b", 100, true), e("c", 200), e("d", 300, true)], 1).tree.items(), ["a", "b", "c", "d"]);
  assert.deepStrictEqual(RT.loadedScreenTree([e("a", 0), e("b", 100), e("c", 200), e("d", 300)], 1).tree.items(), ["a", "b", "c", "d"]);
});
test("open: each symbol is keyed by its stage's box (dummy while parsed, then linked, then the shown sheet's)", () => {
  const seen = [];
  const sym = { item: "S", type: RT.KICAD_T.SCH_SYMBOL_T, box: [0, 0, 0, 0], pen: 0, key: (stage) => { seen.push(stage); return { box: [0, 0, 1, 1], pen: 0 }; } };
  RT.loadedScreenTree([sym], 1);
  assert.deepStrictEqual(seen, ["parse", "linked", "open", "final"]);
  // the screen tree of the fixture: its 17 items (the group too) are keyed, the symbol with its final box
  const { of } = RS.screenTree(doc, 1);
  const s = [...of.values()].find((x) => x.item.id === U(15));
  assert.deepStrictEqual([s.box, s.pen], [[923289, 680141, 132081, 199970], 0]);
  assert.strictEqual(of.size, 17);
});

// ---------------------------------------------------------------- 6. the open's cleanup, kept as KiCad keeps it
const OC = load("editor", "open-cleanup-core.ts");
// the bundles' own copies of sch-open-cleanup.ts find the point queries where the editor has them
globalThis.CollabTools = { sch: { analyzePoint: SJ.analyzePoint, connPoints: SD.connPoints } };
const wire = (u, x0, y0, x1, y1) => `(wire (pts (xy ${x0} ${y0}) (xy ${x1} ${y1})) (stroke (width 0) (type default)) (uuid "${u}"))`;
const W = (n) => `w0000000-0000-4000-8000-00000000000${n}`;
const sheet = (version, body, uuid = ROOT) => K.parseDoc(`(kicad_sch (version ${version}) (generator "eeschema") (uuid "${uuid}") (paper "A4") (lib_symbols) ${body})`, "kicad_sch");
const pts = (c) => { const n = K.parse(c.sexpr); return K.kids(K.kid(n, "pts"), "xy").map((x) => [x[1], x[2]]); };
const summary = (changes) => changes.map((c) => [c.kind, c.id, c.typeName]);
test("open: the changes that make a sheet what OpenProjectFiles leaves in memory (CleanUp, FixupJunctionsAfterImport)", () => {
  // two touching colinear wires: W2->MergeOverlap( W1 ) is a copy of W1 (its uuid) from (0, 0) to (20, 0); W2 goes
  const merged = RS.openCleanupChanges(sheet(20250114, wire(W(1), 0, 0, 10, 0) + wire(W(2), 10, 0, 20, 0)));
  assert.deepStrictEqual(summary(merged), [["REMOVED", W(2), "SCH_LINE"], ["MODIFIED", W(1), "SCH_LINE"]]);
  assert.deepStrictEqual(pts(merged[1]), [[0, 0], [20, 0]]);
  // a wire ending on another's middle below 20260629: a new junction (a new KIID), W1 shortened to (10, 0) and its
  // Duplicate (a new KIID) from (10, 0) on
  const fixed = RS.openCleanupChanges(sheet(20250114, wire(W(1), 0, 0, 20, 0) + wire(W(2), 10, 0, 10, 10)));
  assert.deepStrictEqual(fixed.map((c) => [c.kind, c.typeName]), [["MODIFIED", "SCH_LINE"], ["ADDED", "SCH_JUNCTION"], ["ADDED", "SCH_LINE"]]);
  assert.strictEqual(fixed[0].id, W(1));
  assert.deepStrictEqual(pts(fixed[0]), [[0, 0], [10, 0]]);
  assert.deepStrictEqual(pts(fixed[2]), [[10, 0], [20, 0]]);
  // the new items carry new uuids, each its change's id
  for (const c of fixed.slice(1)) { assert.ok(![W(1), W(2)].includes(c.id)); assert.strictEqual(String(K.kid(K.parse(c.sexpr), "uuid")[1]), c.id); }
  assert.notStrictEqual(fixed[1].id, fixed[2].id);
  assert.deepStrictEqual(K.kid(K.parse(fixed[1].sexpr), "at").slice(1), [10, 0]);
  // a file KiCad wrote: nothing; the same file at 20260629 is not fixed up
  assert.deepStrictEqual(RS.openCleanupChanges(sheet(20260629, wire(W(1), 0, 0, 20, 0) + wire(W(2), 10, 0, 10, 10))), []);
  assert.deepStrictEqual(RS.openCleanupChanges(doc), []);
});
test("rescue: the change carries the open's cleanup and rescueProject's RecalculateConnections( GLOBAL_CLEANUP )", () => {
  const d = sheet(20250114, wire(W(1), 0, 0, 10, 0) + wire(W(2), 10, 0, 20, 0));
  const changes = RS.relinkChanges(d, new Map(), 1);
  assert.deepStrictEqual(summary(changes), [["REMOVED", W(2), "SCH_LINE"], ["MODIFIED", W(1), "SCH_LINE"]]);
  // a sheet with nothing to clean or relink: no change
  assert.deepStrictEqual(RS.relinkChanges(sheet(20250114, wire(W(1), 0, 0, 10, 0) + wire(W(2), 10, 5, 20, 5)), new Map(), 1), []);
});
test("open: the cleanup is applied locally when a sheet is read and sent with the first change, every sheet's at once", () => {
  const A = "a0000000-0000-4000-8000-000000000000", B = "b0000000-0000-4000-8000-000000000000";
  const sheets = { [A]: sheet(20250114, wire(W(1), 0, 0, 10, 0) + wire(W(2), 10, 0, 20, 0), A), [B]: sheet(20250114, wire(W(3), 0, 0, 10, 0) + wire(W(4), 10, 0, 20, 0), B) };
  let shown = A;
  OC.setOpenCleanupHost({ projectKey: () => "p1", docId: () => shown, sheets: () => Object.entries(sheets).map(([docId, d]) => ({ docId, doc: d })), context: () => ({ ctx: { rootVersion: 20250114 }, displayed: 1 }) });
  // reading A: its cleanup, to apply to what is shown; nothing is sent
  const local = OC.sheetOpened(A, sheets[A]);
  assert.deepStrictEqual(summary(local), [["REMOVED", W(2), "SCH_LINE"], ["MODIFIED", W(1), "SCH_LINE"]]);
  assert.strictEqual(OC.originalSheet(A), sheets[A], "the sheet as read, for a Rescue's tree");
  // read again (a reconnect's snapshot, still uncleaned on the server): the same changes, the same uuids
  assert.deepStrictEqual(OC.sheetOpened(A, sheets[A]), local);
  // the first change: A's cleanup ahead of it, B's (read by the hierarchy) in the same op_multi; then nothing
  const first = OC.takeOpenCleanup(A);
  assert.deepStrictEqual(summary(first.mine), summary(local));
  assert.deepStrictEqual(first.others.map((o) => [o.docId, summary(o.changes)]), [[B, [["REMOVED", W(4), "SCH_LINE"], ["MODIFIED", W(3), "SCH_LINE"]]]]);
  assert.deepStrictEqual(OC.takeOpenCleanup(A), { mine: [], others: [] });
  // once sent the server holds the cleaned sheet: reading it again finds nothing to do
  const cleaned = sheet(20250114, wire(W(1), 0, 0, 20, 0), A);
  assert.deepStrictEqual(OC.sheetOpened(A, cleaned), []);
  OC.setOpenCleanupHost(null);
});
test("rescue: a sheet's open cleanup folded into the Rescue's change is not sent again, nor applied twice where shown", () => {
  const A = "a1000000-0000-4000-8000-000000000000", B = "b1000000-0000-4000-8000-000000000000";
  const sheets = { [A]: sheet(20250114, wire(W(1), 0, 0, 10, 0) + wire(W(2), 10, 0, 20, 0), A), [B]: sheet(20250114, wire(W(3), 0, 0, 10, 0) + wire(W(4), 10, 0, 20, 0), B) };
  OC.setOpenCleanupHost({ projectKey: () => "p2", docId: () => A, sheets: () => Object.entries(sheets).map(([docId, d]) => ({ docId, doc: d })), context: () => ({ ctx: { rootVersion: 20250114 }, displayed: 1 }) });
  OC.sheetOpened(A, sheets[A]); OC.sheetOpened(B, sheets[B]);
  const ra = OC.withSheetUuids(A, () => RS.relinkChanges(sheets[A], new Map(), 1)), rb = OC.withSheetUuids(B, () => RS.relinkChanges(sheets[B], new Map(), 1));
  // the shown sheet already shows its cleanup: left out here, it goes ahead of the change (takeOpenCleanup)
  assert.deepStrictEqual(OC.foldedIntoRescue(A, ra), []);
  // the other sheet: sent with the Rescue's change, so nothing is pending for it
  assert.deepStrictEqual(summary(OC.foldedIntoRescue(B, rb)), [["REMOVED", W(4), "SCH_LINE"], ["MODIFIED", W(3), "SCH_LINE"]]);
  const t = OC.takeOpenCleanup(A);
  assert.deepStrictEqual([summary(t.mine).length, t.others.length], [2, 0]);
  OC.setOpenCleanupHost(null);
});

console.log(passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
