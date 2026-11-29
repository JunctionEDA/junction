// audit-a.test.js — behaviour tests for the files compared against KiCad's C++ in the round-4 file audit (audit-a).
// Run: node server/static/tests/audit-a.test.js
"use strict";
const test = require("node:test");
const path = require("path"), assert = require("assert");
const { webPath } = require("./web-path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
const K = globalThis.KiCadCanvas;
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };

// ---------------------------------------------------------------- BOARD::RepairDuplicateItemUuids
test("repair board: a footprint's Reference and Value claim before its drawings; other fields are not walked", () => {
  require(path.join(__dirname, "..", "pcb-tools.js")); const R = globalThis.PcbTools;
  const doc = K.parseDoc(`(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (37 "F.SilkS" user))
  (footprint "T:J" (layer "F.Cu") (uuid "fp-1") (at 10 10)
    (fp_line (start 0 0) (end 1 0) (stroke (width 0.1) (type solid)) (layer "F.SilkS") (uuid "dup-a"))
    (property "Reference" "J1" (at 0 -2 0) (layer "F.SilkS") (uuid "dup-a") (effects (font (size 1 1) (thickness 0.15))))
    (property "MPN" "X" (at 0 -2 0) (layer "F.SilkS") (uuid "dup-a") (effects (font (size 1 1) (thickness 0.15))))))`, "kicad_pcb");
  const r = R.repairBoard(doc);
  assert.equal(r.duplicates, 1, "the user field is not one RepairDuplicateItemUuids walks");
  const fp = r.changes.find((c) => c.id === "fp-1"); const n = K.kid(K.parse(fp.sexpr), "footprint");
  const props = K.kids(n, "property");
  assert.equal(K.str(K.kid(props[0], "uuid")[1]), "dup-a", "Reference() claims first");
  assert.equal(K.str(K.kid(props[1], "uuid")[1]), "dup-a", "the user field keeps its id");
  assert.notEqual(K.str(K.kid(K.kid(n, "fp_line"), "uuid")[1]), "dup-a", "the drawing is re-id'd");
});

// ---------------------------------------------------------------- SCH_GLOBALLABEL::ResolveTextVar( INTERSHEET_REFS )
test("intersheet refs: the page map is keyed on the label's shown text, variables resolved", () => {
  const doc = K.parseDoc(`(kicad_sch (version 20250114) (generator "eeschema") (uuid "u0") (paper "A4")
 (global_label "\${NM}_A" (shape input) (at 50 50 0) (effects (font (size 1.27 1.27))) (uuid "g1")
  (property "Intersheetrefs" "\${INTERSHEET_REFS}" (at 50 50 0) (effects (font (size 1.27 1.27))))))`, "kicad_sch");
  doc.projectVars = { NM: "SIG" };
  K.setIntersheetRefs({ show: true, ownPage: true, short: false, prefix: "[", suffix: "]", pages: { SIG_A: [1, 3] }, names: { 1: "1", 3: "3" }, current: 1 }, doc);
  const it = [...doc.items.values()].find((i) => i.kind === "global_label");
  assert.deepEqual(it.geom.filter((g) => g.t === "text").map((g) => g.text), ["SIG_A", "[1,3]"]);
  assert.equal(K.labelShownText(it, "${NM}_A", doc), "SIG_A");
});

// ---------------------------------------------------------------- ConvertMarkdown2Html (thirdparty/markdown2html)
test("help text: KiCad's markdown help through sundown, rules with <td valign=top> and Cmd+ on macOS", () => {
  const H = load(["generated", "help-html.ts"]);
  const SH = load(["editor", "syntax-help.ts"]);
  // sundown keeps an indented code block across blank lines in one <pre><code>, and unescapes \_
  assert.ok(H.RULES_HELP_HTML.startsWith("<h3>Top-level Clauses</h3>\n\n<pre><code>(version 2)\n\n(rule &lt;rule_name&gt; &lt;rule_clause&gt; ...)\n</code></pre>"));
  assert.ok(H.RULES_HELP_HTML.includes("<td valign=top>min/opt/max/within_diff_pairs</td>"));
  assert.ok(!H.RULES_HELP_HTML.includes("<td>"));
  assert.ok(H.RULES_HELP_HTML.includes("<blockquote>"), "the expression functions' notes are block quotes");
  assert.ok(H.BOM_HELP_HTML.startsWith("<h1>1. Summary</h1>"));
  assert.ok(H.USER_SIGNALS_HELP.startsWith("<p>SPICE functions:</p>\n\n<pre><code>sqrt(x)\nsin(x)"));
  assert.ok(H.PCB_TEXT_HELP.includes("<p><i>Note that markup has precedence over variable expansion.</i>"));
  const ctrl = H.RULES_HELP_HTML.includes("Ctrl+");
  assert.equal(SH.rulesHelpHtml(false), H.RULES_HELP_HTML);
  if (ctrl) assert.ok(!SH.rulesHelpHtml(true).includes("Ctrl+") && SH.rulesHelpHtml(true).includes("Cmd+"));
});

// ---------------------------------------------------------------- filterFootprintUsers (eeschema/eeschema.cpp)
test("footprint users: GetPinCount over body style 1 with stacked pins, inherited filters, StrNumCmp order", () => {
  require(path.join(__dirname, "..", "pcb-tools.js")); const U = globalThis.PcbTools.fpUsers;
  const tree = K.parse(`(kicad_symbol_lib
    (symbol "Q_10" (property "ki_fp_filters" "SOT?23*")
      (symbol "Q_10_1_1" (pin passive line (at 0 0 0) (length 2.54) (name "A") (number "[1-3]")) (pin passive line (at 0 2 0) (length 2.54) (name "B") (number "4")))
      (symbol "Q_10_1_2" (pin passive line (at 0 0 0) (length 2.54) (name "A") (number "9"))))
    (symbol "Q_9" (extends "Q_10"))
    (symbol "q_2" (extends "Q_9")))`);
  const r = U.footprintUsers([{ nickname: "L", tree }], { lib: "Package_TO_SOT_SMD", name: "SOT-23" });
  assert.deepEqual(r.matches.map((m) => m.symbol), ["q_2", "Q_9", "Q_10"], "StrNumCmp( IGNORE_CASE ) order");
  assert.ok(r.matches.every((m) => m.filter === "SOT?23*"), "the grandparent's filters reach q_2 (GetFPFilters recurses)");
  assert.ok(r.matches.every((m) => m.pins === 4), "[1-3] counts 3, the De Morgan body's pin is not counted");
});


// ---------------------------------------------------------------- RECTANGLE_POINT_EDIT_BEHAVIOR's RECT_RADIUS
test("symbol rectangle: the corner radius point sits radius in from the right on the top edge and is held to half the smaller side", () => {
  const R = load(["symedit", "rect-edit.ts"]);
  const sym = K.parse('(symbol "X" (symbol "X_1_1" (rectangle (start -5 2) (end 5 -2) (stroke (width 0) (type default)) (fill (type none)))))');
  const rect = K.kid(K.kid(sym, "symbol"), "rectangle");
  assert.equal(R.RECT_HANDLES, 10);
  assert.deepEqual(R.rectHandles(R.rectBox(rect), R.rectRadius(rect))[R.RECT_RADIUS_HANDLE], [5, 2]);
  R.dragRectHandle(sym, rect, 1, R.RECT_RADIUS_HANDLE, -1, 0, false);
  assert.equal(R.rectRadius(rect), 1);
  R.dragRectHandle(sym, rect, 1, R.RECT_RADIUS_HANDLE, -10, 0, false);
  assert.equal(R.rectRadius(rect), 2, "min( width, height ) / 2");
  assert.deepEqual(R.rectHandles(R.rectBox(rect), R.rectRadius(rect))[R.RECT_RADIUS_HANDLE], [3, 2]);
  R.dragRectHandle(sym, rect, 1, R.RECT_RADIUS_HANDLE, 5, 0, false);
  assert.equal(K.kid(rect, "radius"), null, "a zero radius is not written");
});

// ---------------------------------------------------------------- SCH_SHEET::getPageNumber( SCH_SHEET_PATH )
test("sheet list: a reused sheet's sub-sheet takes the page its parent instance's path gives it", () => {
  const SP = load(["domains", "pcb", "sim", "sheet-pages.ts"]);
  const sheet = K.parse(`(sheet (at 0 0) (size 10 10) (uuid "c1")
    (instances (project "p" (path "/r/a" (page "3")) (path "/r/b" (page "4")))))`);
  assert.equal(SP.instancePage(sheet, "/r/a"), "3");
  assert.equal(SP.instancePage(sheet, "/r/b"), "4", "not the first entry");
  assert.equal(SP.instancePage(sheet, "/r/c"), null);
  assert.equal(SP.instancePage(K.parse(`(sheet (instances (project "p" (path "/r"))))`), "/r"), "");
  assert.deepEqual(SP.repairPageNumbers([{ uuids: ["r"], page: "1", virt: 1 }, { uuids: ["r", "a"], page: "", virt: 2 }, { uuids: ["r", "b"], page: "2", virt: 3 }]).pages, ["1", "3", "2"],
    "a single top-level sheet is repaired too (RepairPageNumbers: an empty page takes the lowest unused number)");
});

// ---------------------------------------------------------------- KIBIS_PIN models, KIBIS_PIN::SeriesPartner
test("IBIS: a pin takes the first [Model Selector] of its name; a series partner must be a pin of the component", () => {
  const I = load(["domains", "pcb", "dialogs", "sim-ibis.ts"]);
  const f = I.parseIbis(`[IBIS Ver] 5.0
[Component] C1
[Manufacturer] M
[Pin] signal_name model_name
1 A sel
2 B m2
[Series Pin Mapping] pin_2 model_name
1 9 ser
2 1 ser
[Model Selector] sel
m1 first
[Model Selector] sel
m2 second
[Model] m1
Model_type Input
[Model] m2
Model_type Input
[End]`);
  assert.ok(f.valid, f.errors.join("; "));
  const c = f.components[0];
  assert.deepEqual(c.pins[0].models, ["m1"], "the first selector named sel");
  assert.equal(I.seriesPartner(c, "1"), "", "pin 9 is not a pin of C1 (GetPin gives none)");
  assert.equal(I.seriesPartner(c, "2"), "1");
});

// ---------------------------------------------------------------- Zint microqr (qr.c): Shift JIS and Kanji mode
test("Micro QR: text outside ISO 8859-1 goes through Shift JIS (Kanji mode) as Zint encodes it", () => {
  const B = load(["domains", "pcb", "canvas", "barcode2d.ts"]);
  const bits = (r) => (r.error ? "ERR " + r.error : `${r.rows.length} ${r.rows[0].length} ` + r.rows.map((x) => x.map((v) => (v ? 1 : 0)).join("")).join(""));
  // the expected matrices are Zint's own (thirdparty/zint/backend, BARCODE_MICROQR, option_1 1, UNICODE_MODE)
  assert.equal(bits(B.barcode2D("microqr", "漢字", 0)), "15 15 111111101010101100000101110011101110100011100101110100101010101110100110101100000100110001111111101100110000000000010111111110010011011011010000000110101101100000100011001110100001111100011101101010101111101010100110010100111");
  assert.equal(bits(B.barcode2D("microqr", "テスト12", 0)), "15 15 111111101010101100000101111011101110100011100101110100101001101110100111111100000100110111111111101100011000000000110010111110010010001011000100101011110101011000101001100111101011101101011010100000111011111010111110011010011");
  assert.equal(bits(B.barcode2D("microqr", "\\~", 0)), "15 15 111111101010101100000100000111101110101110110101110101111001101110100101000100000101110011111111100111100000000000000101111111000001110000110011000110110011101010111011110000110010110101111111010011111010101011110111110110111", "Shift JIS has no '~': the text falls to Latin-1 bytes");
  assert.ok(B.barcode2D("microqr", "é".repeat(18), 0).error.includes("Input length 36"), "the limit is on the UTF-8 length");
  assert.ok(B.barcode2D("microqr", "AB", 3).error.includes("level H not available"), "H is not clamped to Q");
});

// ---------------------------------------------------------------- DRAWING_TOOL::PlaceImportedGraphics: ConnectBoardShapes
test("graphics import: Fix discontinuities runs ConnectBoardShapes over the imported shapes", () => {
  require(path.join(__dirname, "..", "pcb-tools.js")); const T = globalThis.PcbTools;
  // two lines at a right angle whose ends miss by 0.3 mm: ConnectBoardShapes extends both to their intersection
  const a = ["gr_line", ["start", 0, 0], ["end", 9.8, 0], ["stroke", ["width", 0.1], ["type", "solid"]], ["layer", "Edge.Cuts"]];
  const b = ["gr_line", ["start", 10, 0.2], ["end", 10, 10], ["stroke", ["width", 0.1], ["type", "solid"]], ["layer", "F.SilkS"]];
  T.connectShapeNodes([a, b], 0.5);
  assert.deepEqual(K.kid(a, "end").slice(1), [10, 0]);
  assert.deepEqual(K.kid(b, "start").slice(1), [10, 0], "any layer: every imported shape is in the list");
  const c = ["gr_line", ["start", 0, 0], ["end", 9, 0]], d = ["gr_line", ["start", 10, 0.2], ["end", 10, 10]];
  T.connectShapeNodes([c, d], 0.5);
  assert.deepEqual(K.kid(c, "end").slice(1), [9, 0], "beyond the tolerance nothing moves");
});

// ---------------------------------------------------------------- GRAPHICS_IMPORTER_PCBNEW::MapCoordinate / MapLineWidth
test("graphics import: coordinates KiROUND to the unit, line widths truncated", () => {
  const G = load(["domains", "pcb", "importgfx", "model.ts"]);
  const line = (w) => [{ t: "line", a: [-0.0000005, 0], b: [1.0000015, 0], stroke: { width: w, dash: "solid" }, layer: "" }];
  const p = G.toPrims(line(0.0000019), { scale: [1, 1], offset: [0, 0], lineWidth: 0.2, iu: 1e-6, noStroke: 0 })[0];
  assert.deepEqual(p.a, [-0.000001, 0], "-0.5 IU rounds away from zero");
  assert.deepEqual(p.b, [1.000002, 0]);
  assert.equal(p.width, 0.000001, "int(): 1.9 IU is 1 IU");
  const s = G.toPrims(line(0.1), { scale: [-2, 2], offset: [0, 0], lineWidth: 0.2, iu: 1e-4, noStroke: -0.0001, absScale: true })[0];
  assert.equal(s.width, 0.2, "eeschema averages the scale's magnitudes");
});

// ---------------------------------------------------------------- arc_construction.cpp, ARC_GEOM_MANAGER, arc_tangent_seed.cpp
test("arc geometry: compensated cross product, exact EDA_ANGLE directions, integer SEG and RoundedHypot", () => {
  const A = load(["domains", "pcb", "tools", "arc-geom.ts"]);
  // Fibonacci vectors: the cross product is 1, which the plain double products round away
  assert.equal(1134903170 * 433494437 - 701408733 * 701408733, 0);
  assert.equal(A.crossZExact(1134903170, 701408733, 701408733, 433494437), 1);
  assert.equal(A.arcThroughPoints([0, 0], [701408733, 433494437], [1134903170, 701408733]).valid, true, "not collinear for KiCad");
  assert.equal(A.degOf([1, -1]), -45); assert.equal(A.degOf([-1, 0]), -180); assert.equal(A.degOf([-3, -3]), -135);
  assert.equal(A.roundedHypot(1, 1), 1); assert.equal(A.roundedHypot(3, 4), 5);
  assert.deepEqual(A.segNearest([0, 0], [2, 3], [1, 0]), [0, 0], "rescale rounds 2/13 and 3/13 to 0");
  assert.equal(A.segDistance([0, 0], [10, 0], [5, 7]), 7);
  // the centre-start-end end point: RotatePoint's exact quarter turn
  const g = new A.ArcGeom(A.ARC_CENTER_START_END); g.addPoint([0, 0], true); g.addPoint([0, 1000], true); g.addPoint([-1000, 0], false);
  assert.deepEqual(g.startRadiusEnd(), [0, 1000]); assert.deepEqual(g.endRadiusEnd(), [-1000, 0]);
});
test("tangent seed: an open chain takes the nearest edge (the later on a tie); a Bezier flattens through BEZIER_POLY", () => {
  const A = load(["domains", "pcb", "tools", "arc-geom.ts"]);
  const open = { t: "poly", pts: [[0, 0], [10e6, 0], [10e6, 10e6]], closed: false };
  assert.deepEqual(A.arcTangentSeedAt(open, [10e6 - 1e5, 1e5], 5e5), { start: [10e6, 1e5], dir: [0, 1], axis: true });
  assert.deepEqual(A.arcTangentSeedAt(open, [1e5, 1e5], 5e5), { start: [0, 0], dir: [-1, 0], axis: false }, "a free end of the chain");
  assert.equal(A.arcTangentSeedAt({ ...open, closed: true }, [1e5, 1e5], 5e5).axis, true, "a closed outline has no free ends");
  const bez = { t: "bez", start: [0, 0], c1: [0, 4e6], c2: [10e6, 4e6], end: [10e6, 0] };
  const s = A.arcTangentSeedAt(bez, [5e6, 3.1e6], 5e5);
  assert.equal(s.axis, true); assert.ok(s.start.every(Number.isInteger));
  assert.deepEqual(A.arcTangentSeedAt(bez, [1e5, 0], 5e5), { start: [0, 0], dir: [0, -1], axis: false }, "the end takes the control polygon's tangent");
});

// ---------------------------------------------------------------- PAD::TransformShapeToPolygon (convert_basic_shapes_to_polygon.cpp)
test("pad outline: a turned circle pad is not turned, a roundrect defaults to 0.25, a chamfer list chamfers", () => {
  require(path.join(__dirname, "..", "pcb-tools.js")); const T = globalThis.PcbTools;
  const O = { padShapePolygon: (n) => T.fpPads.padOutline(n) };
  // a circle pad at 45 degrees: the same corners as unturned
  const p0 = O.padShapePolygon(K.parse('(pad "1" smd circle (at 0 0) (size 1 1) (layers "F.Cu"))'), [0, 0]);
  const p45 = O.padShapePolygon(K.parse('(pad "1" smd circle (at 0 0 45) (size 1 1) (layers "F.Cu"))'), [0, 0]);
  assert.deepEqual(p45, p0);
  // no roundrect_rratio: KiCad's 0.25 default, not a sharp rectangle
  const rr = O.padShapePolygon(K.parse('(pad "1" smd roundrect (at 0 0) (size 2 1) (layers "F.Cu"))'), [0, 0]);
  assert.ok(rr.length > 8 && !rr.some((p) => p[0] === 1 && p[1] === 0.5));
  // a chamfer list on its own makes a chamfered rectangle (the parser's SetShape( CHAMFERED_RECT )) with the 0.2 ratio
  const ch = O.padShapePolygon(K.parse('(pad "1" smd roundrect (at 0 0) (size 2 2) (roundrect_rratio 0) (chamfer top_left) (layers "F.Cu"))'), [0, 0]);
  assert.equal(ch.length, 5); assert.ok(ch.some((p) => Math.abs(p[0] + 1) < 1e-9 && Math.abs(p[1] + 0.6) < 1e-9));
});
