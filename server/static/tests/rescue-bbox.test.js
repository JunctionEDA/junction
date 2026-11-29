// rescue-bbox.test.js — Rescue Symbols' relink of every symbol (SCH_SCREEN::UpdateSymbolLinks, eeschema/sch_screen.cpp),
// the cleanup KiCad runs when a schematic is opened, and the boxes the screen's EE_RTREE keys its items by
// (SCH_ITEM::GetBoundingBox + GetPenWidth), which decide the tree's splits on a screen of more than 16 items.
// Expected values marked "g++" were printed by drivers compiled with g++ 13 against this repo's headers; the others
// are worked out by hand from the C++ named in the comments.
// Run: node server/static/tests/rescue-bbox.test.js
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
const RS = load("editor", "rescue-symbols-logic.ts");
// the sheet tools' point queries, which the editor takes from window.CollabTools.sch
const SJ = load("tools", "sch-tools", "junction.ts"), SD = load("tools", "sch-tools", "drag.ts");
RS.setPointQueries({ analyzePoint: SJ.analyzePoint, connPoints: SD.connPoints });

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; } catch (e) { failed++; console.log("FAIL " + name + ": " + (e && e.stack || e)); } }
console.log("rescue relink, cleanup on open and the R-tree's item boxes");

const libSym = (name, len) => `(symbol "${name}" (property "Reference" "R" (at 0 0 0) (effects (font (size 1.27 1.27)))) (symbol "${name.split(":").pop()}_1_1" (pin passive line (at 0 3.81 270) (length ${len}) (name "" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))))`;
const sym = (uuid, libId, x, ref, libName) => `(symbol ${libName ? `(lib_name "${libName}") ` : ""}(lib_id "${libId}") (at ${x} 50.8 0) (unit 1) (uuid "${uuid}") (property "Reference" "${ref}" (at ${x} 48.26 0) (effects (font (size 1.27 1.27)))))`;
const U = (n) => `${n}0000000-0000-4000-8000-00000000000${n}`;
const schematic = (lib, body) => K.parseDoc(`(kicad_sch (version 20250114) (generator "eeschema") (uuid "0f0f0f0f-0000-4000-8000-000000000000") (paper "A4") (lib_symbols ${lib}) ${body})`, "kicad_sch");
const pinLen = (n) => Number(K.kid(K.kid(K.kids(n, "symbol")[0], "pin"), "length")[1]);
const apply = (doc, changes) => { for (const c of changes) assert.ok(K.applyChange(doc, c, 1e4), c.id); };

// ---------------------------------------------------------------- 1. the symbol library table rescue relinks every symbol
// SYMBOL_LIB_TABLE_RESCUER: PerformAction sets "Device:R" symbols to "p-rescue:R-Device", WriteRescueLibrary and
// rescueProject each run SCH_SCREENS::UpdateSymbolLinks.  Per symbol (SCH_SCREEN::UpdateSymbolLinks):
//   S1 p-rescue:R-Device  valid, LoadSymbol from the rescue library just written: its R (pin 2.54)
//   S2 Device:C           valid, LoadSymbol: the library's C (pin 5.08) replaces the sheet's copy (1.27)
//   S3 Gone:X             valid, no library has it; legacyLibs->back() is the cache: FindSymbol( "Gone_X" ) (7.62)
//   S4 Lost:Y             valid, found nowhere: keeps its m_part (1.27)
//   S5 Z                  !IsValid (no nickname): keeps its m_part (1.27)
// The closing Appends file each m_part under its lib id; "Device:R" is filed by no one, so clearLibSymbols drops it.
const rescueLib = `(kicad_symbol_lib (version 20241209) (generator "kicad_symbol_editor") ${libSym("R-Device", 2.54)})`;
const linker = () => RS.rescueSymbolLinker("p-rescue", rescueLib, (id) => (id === "Device:C" ? K.parse(libSym("Device:C", 5.08)) : null), (name) => (name === "Gone_X" ? K.parse(libSym("Gone_X", 7.62)) : null));
test("rescue (library table): UpdateSymbolLinks relinks every valid lib id to its library, then the cache, else keeps the copy", () => {
  const doc = schematic(["Device:R", "Device:C", "Gone:X", "Lost:Y", "Z"].map((n) => libSym(n, 1.27)).join(" "),
    sym(U(1), "Device:R", 25.4, "R1") + sym(U(2), "Device:C", 50.8, "C1") + sym(U(3), "Gone:X", 76.2, "X1") + sym(U(4), "Lost:Y", 101.6, "Y1") + sym(U(5), "Z", 127, "Z1"));
  const changes = RS.relinkChanges(doc, new Map([["Device:R", "p-rescue:R-Device"]]), 1, linker());
  assert.deepStrictEqual(changes.map((c) => c.id).sort(), [U(1), U(2), U(3), "lib_symbols"].sort(), "S4 and S5 keep their link and copy");
  apply(doc, changes);
  assert.deepStrictEqual([...doc.lib.keys()].sort(RS.wxStringCmp), ["Device:C", "Gone:X", "Lost:Y", "Z", "p-rescue:R-Device"]);
  assert.deepStrictEqual(["p-rescue:R-Device", "Device:C", "Gone:X", "Lost:Y", "Z"].map((k) => pinLen(doc.lib.get(k))), [2.54, 5.08, 7.62, 1.27, 1.27]);
  assert.strictEqual(String(K.kid(doc.items.get(U(1)).node, "lib_id")[1]), "p-rescue:R-Device");
  // the units carry the key's item name (SaveSymbol( sym, out, name ))
  assert.deepStrictEqual(K.kids(doc.lib.get("Gone:X"), "symbol").map((s) => String(s[1])), ["X_1_1"]);
});

// A symbol with (lib_name "R_1") and lib id Device:R and one without: each loads the library's R under its own
// GetSchSymbolLibraryName(), so both "R_1" and "Device:R" hold the library's definition; the copies in front change.
test("rescue (library table): a (lib_name …) symbol loads its lib id's library symbol under its (lib_name …)", () => {
  const doc = schematic(libSym("Device:R", 1.27) + " " + libSym("R_1", 2.54),
    sym(U(1), "Device:R", 25.4, "R1", "R_1") + sym(U(2), "Device:R", 50.8, "R2"));
  const changes = RS.relinkChanges(doc, new Map(), 1, RS.rescueSymbolLinker("p-rescue", rescueLib, (id) => (id === "Device:R" ? K.parse(libSym("Device:R", 5.08)) : null), null));
  apply(doc, changes);
  assert.deepStrictEqual([...doc.lib.keys()].sort(RS.wxStringCmp), ["Device:R", "R_1"]);
  assert.deepStrictEqual([pinLen(doc.lib.get("Device:R")), pinLen(doc.lib.get("R_1"))], [5.08, 5.08]);
  assert.strictEqual(String(K.kid(doc.items.get(U(1)).node, "lib_name")[1]), "R_1");
});

// A copy that is kept meets a loaded one under the same key: Append's getLibSymbolNameMatches.  Tree order of three
// symbols shown once is S2, S1, S3 (sch-rtree.test.js).  The link loop: S2 ((lib_name "Q"), lib id "Q", not valid)
// keeps its own copy (1.27) and files nothing; S1 (Device:R, (lib_name "Q")) loads the library's R (5.08) into
// m_libSymbols under "Q"; S3 (Lost:Q, (lib_name "Q")) finds "Q" there first and takes that copy.  The Appends: S2's
// copy meets "Q", unequal, getLibSymbolNameMatches( "Q" ) gives "Q" only, unequal, so "Q_1"; S1 and S3 equal "Q".
test("rescue (library table): the link loop's m_libSymbols hit and Append's renaming of a kept copy", () => {
  const doc = schematic(libSym("Q", 1.27), sym(U(1), "Device:R", 25.4, "R1", "Q") + sym(U(2), "Q", 50.8, "R2", "Q") + sym(U(3), "Lost:Q", 76.2, "R3", "Q"));
  assert.deepStrictEqual(RS.screenSymbolOrder(doc).map((it) => it.id), [U(2), U(1), U(3)]);
  const changes = RS.relinkChanges(doc, new Map(), 1, RS.rescueSymbolLinker("p-rescue", rescueLib, (id) => (id === "Device:R" ? K.parse(libSym("Device:R", 5.08)) : null), null));
  apply(doc, changes);
  assert.deepStrictEqual([...doc.lib.keys()].sort(RS.wxStringCmp), ["Q", "Q_1"]);
  assert.deepStrictEqual([pinLen(doc.lib.get("Q")), pinLen(doc.lib.get("Q_1"))], [5.08, 1.27]);
  const ln = (u) => String(K.kid(doc.items.get(u).node, "lib_name")[1]);
  assert.deepStrictEqual([ln(U(1)), ln(U(2)), ln(U(3))], ["Q", "Q_1", "Q"]);
});

// SCH_SCREENS visits every screen: a screen with no symbol still runs clearLibSymbols(), so a stale library goes.
test("rescue: a screen without symbols has its (lib_symbols …) cleared", () => {
  const doc = schematic(libSym("Device:R", 1.27), `(wire (pts (xy 30 60) (xy 40 60)) (stroke (width 0) (type default)) (uuid "${U(9)}"))`);
  const changes = RS.relinkChanges(doc, new Map(), 1, linker());
  assert.deepStrictEqual(changes.map((c) => c.typeName), ["LIB_SYMBOLS"]);
  apply(doc, changes);
  assert.strictEqual(doc.lib.size, 0);
  const src = require("fs").readFileSync(webPath("editor", "rescue-symbols.ts"), "utf8");
  assert.ok(/for \(const sc of screens\) \{\n(\s+\/\/[^\n]*\n)*\s+const list = withSheetUuids\(sc\.docId, \(\) => relinkChanges\(sc\.doc, renames, sc\.displayed, load, open\)\)/.test(src), "the library table rescue relinks every screen");
  assert.ok(!/relinkChange\(it/.test(src), "no longer only the rescued symbols");
});

// ---------------------------------------------------------------- 2. the cleanup when the project is opened
const wire = (u, x0, y0, x1, y1) => `(wire (pts (xy ${x0} ${y0}) (xy ${x1} ${y1})) (stroke (width 0) (type default)) (uuid "${u}"))`;
const W = (n) => `w0000000-0000-4000-8000-00000000000${n}`;
const sheet = (version, body) => K.parseDoc(`(kicad_sch (version ${version}) (generator "eeschema") (uuid "0f0f0f0f-0000-4000-8000-000000000000") (paper "A4") (lib_symbols ${libSym("Device:R", 1.27)}) ${body})`, "kicad_sch");
const syms = [sym(U(1), "Device:R", 25.4, "R1"), sym(U(2), "Device:R", 50.8, "R2"), sym(U(3), "Device:R", 76.2, "R3")];

// Two colinear wires touching at (10, 0) with nothing else there: SCHEMATIC::CleanUp merges them.  The leaf (one node,
// RTREE_NODE::RemoveChild moves the last slot into the hole, an insert appends), file order S1 W1 W2 S2 S3:
//   after the parser's and OpenProjectFiles' UpdateLocalLibSymbolLinks:   [S1 W1 W2 S2 S3]  (sch-rtree.test.js)
//   CleanUp: lines sorted by min x (W1, W2); W2->MergeOverlap( W1 ) gives M; Remove W1 → [S1 S3 W2 S2], Remove W2 →
//   [S1 S3 S2], Append M → [S1 S3 S2 M]; the commit's Push: Update( M ) → [S1 S3 S2] → [S1 S3 S2 M]
//   UpdateAllScreenReferences: S1 → [M S3 S2 S1], S3 → [M S1 S2 S3], S2 → [M S1 S3 S2]
// so Rescue visits S1, S3, S2; with nothing to clean it would be S2, S1, S3.
test("open: CleanUp merges two touching wires; the removes and the merged line's Append reorder the leaf", () => {
  const body = (extra) => syms[0] + wire(W(1), 0, 0, 10, 0) + wire(W(2), 10, 0, 20, 0) + syms[1] + syms[2] + extra;
  const doc = sheet(20250114, body(""));
  const { tree, of } = RS.screenTree(doc, 1);
  const lines = tree.ofType(61).map((it) => of.get(it));
  assert.strictEqual(lines.length, 1, "one line left");
  assert.deepStrictEqual(K.kids(K.kid(lines[0].item.node, "pts"), "xy").map((x) => [x[1], x[2]]), [[0, 0], [20, 0]]);
  assert.deepStrictEqual(lines[0].box, [-762, -762, 201525, 1525], "SCH_LINE::GetBoundingBox of the merged wire, pen 1524 (Default netclass, 6 mils)");
  assert.deepStrictEqual(RS.screenSymbolOrder(doc).map((it) => it.id), [U(1), U(3), U(2)]);
  // a junction dot at the touch point, last in the file: the loads leave [J W1 W2 S2 S1 S3]; the dot is not allowed
  // there (two exits) so CleanUp removes it first → [S3 W1 W2 S2 S1], then merges: W1 out → [S3 S1 W2 S2], W2 out →
  // [S3 S1 S2], M in → [S3 S1 S2 M]; UpdateAllScreenReferences → [M S3 S1 S2]: S3, S1, S2
  assert.deepStrictEqual(RS.screenSymbolOrder(sheet(20250114, body(`(junction (at 10 0) (diameter 0) (color 0 0 0 0) (uuid "${W(9)}"))`))).map((it) => it.id), [U(3), U(1), U(2)]);
  // nothing to clean: the tree as loaded
  const clean = sheet(20250114, syms[0] + wire(W(1), 0, 0, 10, 0) + wire(W(2), 10, 5, 20, 5) + syms[1] + syms[2]);
  assert.deepStrictEqual(RS.screenSymbolOrder(clean).map((it) => it.id), [U(2), U(1), U(3)]);
});

// A wire ending on the middle of another, no dot: the file is older than SEXPR_SCHEMATIC_IMPLIED_JUNCTIONS_VERSION, so
// FixupJunctionsAfterImport finds (10, 0) needed (three exits, no dot), Appends J and breaks W1 there (W1 shortened
// in place, the new segment N from (10, 0) Appended): [S1 W1 W2 S2 S3] → [S1 W1 W2 S2 S3 J] → [S1 W1 W2 S2 S3 J N].
// CleanUp keeps J (allowed) and merges nothing (W1 and N touch at a junction).  UpdateAllScreenReferences: S1 →
// [N W1 W2 S2 S3 J S1], S2 → [N W1 W2 S1 S3 J S2], S3 → [N W1 W2 S1 S2 J S3]: S1, S2, S3.  A file at 20260629 or
// later is not fixed up: S2, S1, S3.
test("open: FixupJunctionsAfterImport adds the implied junction and breaks the wire on files below 20260629", () => {
  const body = syms[0] + wire(W(1), 0, 0, 20, 0) + wire(W(2), 10, 0, 10, 10) + syms[1] + syms[2];
  const old = sheet(20250114, body);
  const { tree, of } = RS.screenTree(old, 1);
  const j = tree.ofType(57).map((it) => of.get(it));
  assert.strictEqual(j.length, 1);
  assert.deepStrictEqual(j[0].box, [100000 - 4572, -4572, 9144, 9144], "SCH_JUNCTION::GetBoundingBox: GetJunctionSize() = 1524 x 6.0 (junction_size_choice 3), radius 4572");
  assert.strictEqual(tree.ofType(61).length, 3, "W1, W2 and the new segment");
  assert.deepStrictEqual(RS.screenSymbolOrder(old).map((it) => it.id), [U(1), U(2), U(3)]);
  assert.deepStrictEqual(RS.screenSymbolOrder(sheet(20260629, body)).map((it) => it.id), [U(2), U(1), U(3)]);
  assert.deepStrictEqual(RS.screenSymbolOrder(sheet(20260629, body), 1, { rootVersion: 20250114 }).map((it) => it.id), [U(1), U(2), U(3)], "the root screen's version decides");
});

// ---------------------------------------------------------------- 3. the tree keys' boxes (SCH_ITEM::GetBoundingBox + GetPenWidth)
const RT = load("editor", "sch-rtree.ts"), IB = load("editor", "sch-item-box.ts");
// g++: a driver compiled with g++ 13 against this repo's libs/kimath/include (BOX2I, KIRTREE::DYNAMIC_RTREE) writes
// SCH_LINE::GetBoundingBox, SCH_JUNCTION::GetBoundingBox (getEffectiveShape), SCH_NO_CONNECT::GetBoundingBox,
// SCH_BUS_ENTRY_BASE::GetBoundingBox and EDA_SHAPE::getBoundingBox (rectangle) line for line with the project defaults
// (Default netclass wire 6 mils = 1524 IU, default line width 1524, junction_size_choice 3: 9144), keys each item by
// EE_RTREE::insert (box.Inflate( GetPenWidth() )), Appends 60 items (21 symbols with given boxes; seed 7), runs the parser's
// and OpenProjectFiles' UpdateLocalLibSymbolLinks, one UpdateAllScreenReferences and the rescue's two UpdateSymbolLinks
// walks.  Its item list ("kind id IU…"), every key (x, y, right, bottom) and the walks' symbol order:
const GPP_ITEMS = "S 1 228600 177800 15240 15240;J 2 330200 12700;S 3 101600 12700 2540 66040;L 4 520700 457200 596900 495300;L 5 12700 469900 38100 533400;N 6 114300 381000;L 7 431800 304800 431800 304800;L 8 12700 50800 50800 50800;S 9 571500 495300 66040 15240;N 10 419100 139700;N 11 723900 381000;R 12 698500 342900 622300 368300 0;L 13 139700 88900 139700 88900;L 14 228600 127000 266700 165100;L 15 101600 304800 139700 304800;L 16 127000 279400 215900 317500;E 17 609600 12700 25400 25400;L 18 508000 190500 584200 203200;L 19 508000 12700 520700 63500;S 20 571500 482600 91440 53340;S 21 584200 165100 2540 66040;S 22 584200 317500 27940 27940;R 23 0 342900 -50800 393700 0;N 24 723900 368300;R 25 355600 25400 292100 25400 1000;J 26 355600 139700;E 27 330200 355600 25400 25400;S 28 444500 101600 40640 27940;R 29 101600 12700 50800 25400 0;E 30 63500 127000 25400 -25400;S 31 469900 304800 15240 66040;S 32 444500 330200 15240 27940;L 33 406400 241300 431800 241300;S 34 38100 114300 2540 53340;N 35 342900 355600;S 36 393700 165100 15240 15240;R 37 609600 457200 546100 508000 2000;S 38 584200 495300 91440 27940;S 39 533400 419100 2540 40640;L 40 596900 101600 596900 101600;L 41 749300 355600 749300 355600;L 42 609600 457200 673100 457200;N 43 304800 254000;E 44 127000 279400 25400 25400;S 45 622300 165100 53340 40640;S 46 622300 50800 53340 53340;S 47 342900 177800 40640 15240;S 48 355600 50800 66040 66040;J 49 330200 139700;R 50 685800 368300 660400 419100 2000;N 51 622300 393700;S 52 241300 88900 40640 40640;J 53 469900 139700;S 54 38100 139700 27940 40640;S 55 76200 38100 2540 2540;L 56 406400 431800 406400 431800;J 57 114300 76200;S 58 749300 292100 15240 66040;L 59 457200 406400 457200 431800;R 60 114300 469900 38100 520700 1000";
const GPP_KEYS = "228600,177800,243840,193040 325628,8128,334772,17272 101600,12700,104140,78740 518414,454914,599187,497587 10414,467614,40387,535687 105918,372618,122682,389382 429514,302514,434087,307087 10414,48514,53087,53087 571500,495300,637540,510540 410718,131318,427482,148082 715518,372618,732282,389382 622300,342900,698500,368300 137414,86614,141987,91187 226314,124714,268987,167387 99314,302514,141987,307087 124714,277114,218187,319787 607313,10413,637287,40387 505714,188214,586487,205487 505714,10414,522987,65787 571500,482600,662940,535940 584200,165100,586740,231140 584200,317500,612140,345440 -50800,342900,0,393700 715518,359918,732282,376682 290600,23900,357100,26900 351028,135128,360172,144272 327913,353313,357887,383287 444500,101600,485140,129540 50800,12700,101600,25400 61213,99313,91187,129287 469900,304800,485140,370840 444500,330200,459740,358140 404114,239014,434087,243587 38100,114300,40640,167640 334518,347218,351282,363982 393700,165100,408940,180340 543100,454200,612600,511000 584200,495300,675640,523240 533400,419100,535940,459740 594614,99314,599187,103887 747014,353314,751587,357887 607314,454914,675387,459487 296418,245618,313182,262382 124713,277113,154687,307087 622300,165100,675640,205740 622300,50800,675640,104140 342900,177800,383540,193040 355600,50800,421640,116840 325628,135128,334772,144272 657400,365300,688800,422100 613918,385318,630682,402082 241300,88900,281940,129540 465328,135128,474472,144272 38100,139700,66040,180340 76200,38100,78740,40640 404114,429514,408687,434087 109728,71628,118872,80772 749300,292100,764540,358140 454914,404114,459487,434087 36600,468400,115800,522200";
const GPP_ORDER = [3, 1, 52, 54, 55, 34, 46, 48, 28, 21, 36, 45, 47, 32, 58, 31, 22, 39, 9, 20, 38];
test("tree keys: lines, junctions, no-connects, bus entries and rectangles key as g++ computes them; the 60-item tree's split-dependent order (g++)", () => {
  const mm = (v) => Number(v) / 1e4, entries = [];
  for (const line of GPP_ITEMS.split(";")) {
    const [k, id, ...v] = line.split(" "), n = v.map(Number), item = Number(id);
    if (k === "S") { entries.push({ item, type: 70, box: [n[0], n[1], n[2], n[3]], pen: 0 }); continue; }
    const src = k === "L" ? `(wire (pts (xy ${mm(n[0])} ${mm(n[1])}) (xy ${mm(n[2])} ${mm(n[3])})) (stroke (width 0) (type default)))`
      : k === "J" ? `(junction (at ${mm(n[0])} ${mm(n[1])}) (diameter 0) (color 0 0 0 0))`
      : k === "N" ? `(no_connect (at ${mm(n[0])} ${mm(n[1])}))`
      : k === "E" ? `(bus_entry (at ${mm(n[0])} ${mm(n[1])}) (size ${mm(n[2])} ${mm(n[3])}) (stroke (width 0) (type default)))`
      : `(rectangle (start ${mm(n[0])} ${mm(n[1])}) (end ${mm(n[2])} ${mm(n[3])}) (stroke (width ${mm(n[4])}) (type default)) (fill (type none)))`;
    const node = K.parse(src), key = IB.itemTreeKey({ kind: node[0], node });
    assert.ok(key, src);
    entries.push({ item, type: { L: 61, J: 57, N: 58, E: 59, R: 51 }[k], box: key.box, pen: key.pen });
  }
  const keyOf = (e) => { const [x, w] = RT.inflateAxis(e.box[0], e.box[2], e.pen), [y, h] = RT.inflateAxis(e.box[1], e.box[3], e.pen); return [x, y, x + w, y + h].join(","); };
  assert.deepStrictEqual(entries.map(keyOf), GPP_KEYS.split(" "));
  const { tree, of } = RT.loadedScreenTree(entries, 1);
  assert.deepStrictEqual(RT.updateSymbolLinksPass(tree, of), GPP_ORDER);
  assert.deepStrictEqual(RT.updateSymbolLinksPass(tree, of), GPP_ORDER);
  // keyed by the box alone (pen 0, as before this port) the splits differ and so does the order
  const bare = RT.loadedScreenTree(entries.map((e) => Object.assign({}, e, { pen: 0 })), 1);
  assert.notDeepStrictEqual(RT.updateSymbolLinksPass(bare.tree, bare.of), GPP_ORDER);
});

// Worked by hand from the C++: a bus of width 0 takes the netclass' bus width (3048: GetBoundingBox grows by 1524,
// the key by 3048 more); a stroke of its own wins; a circle is its centre grown by GetRadius() and half the stroke;
// a polygon of three points is a SCH_SHAPE; the project's widths change every one of them.
test("tree keys: SCH_LINE pens, circles, polygons and the project's widths (by hand)", () => {
  const key = (src, s) => { const n = K.parse(src); return IB.itemTreeKey({ kind: n[0], node: n }, s); };
  assert.deepStrictEqual(key("(bus (pts (xy 0 0) (xy 10 0)) (stroke (width 0) (type default)))"), { box: [-1524, -1524, 103049, 3049], pen: 3048 });
  assert.deepStrictEqual(key("(wire (pts (xy 0 0) (xy 0 5)) (stroke (width 0.3) (type default)))"), { box: [-1500, -1500, 3001, 53001], pen: 3000 });
  assert.deepStrictEqual(key("(polyline (pts (xy 0 0) (xy 0 5)) (stroke (width 0) (type default)))"), { box: [-762, -762, 1525, 51525], pen: 1524 }, "a graphic line: the default line width");
  assert.deepStrictEqual(key("(circle (center 10 10) (radius 2.54) (stroke (width 0.254) (type default)) (fill (type none)))"), { box: [100000 - 25400 - 1270, 100000 - 25400 - 1270, 50800 + 2540, 50800 + 2540], pen: 2540 });
  assert.deepStrictEqual(key("(polyline (pts (xy 0 0) (xy 5 0) (xy 5 2)) (stroke (width 0) (type default)) (fill (type none)))"), { box: [0, 0, 50000, 20000], pen: 0 });
  // EDA_SHAPE::GetLineEndingsBoundingBox: an arrow 5 x 1524 long and wide pointing back along the line from its start
  assert.deepStrictEqual(key("(polyline (pts (xy 0 0) (xy 5 0)) (stroke (width 0) (type default)) (start_shape arrow))"), { box: [-762, -3810, 51525, 7620], pen: 1524 }, "line endings");
  assert.deepStrictEqual(key("(label \"A\" (at 0 0 0))"), { box: [-1588, -20957, 16286, 23609], pen: 1588 }, "a label: SCH_LABEL::GetBodyBoundingBox (g++)");
  // a project whose Default netclass wire is 10 mils and junction dots "smallest" (choice 1, 1.7 x)
  const s = IB.boxSettings({ net_settings: { classes: [{ name: "Default", wire_width: 10, bus_width: 20 }] }, schematic: { drawing: { junction_size_choice: 1, default_line_thickness: 8 } } });
  assert.deepStrictEqual(s, { wireWidth: 2540, busWidth: 5080, defaultLineWidth: 2032, junctionSize: 4318, textOffsetRatio: 0.15, labelSizeRatio: 0.375, intersheetPrefix: "[", intersheetSuffix: "]", maxError: 200 });
  assert.deepStrictEqual(key("(junction (at 0 0) (diameter 0))", s), { box: [-2159, -2159, 4318, 4318], pen: 0 }, "max( 4318, (int)( 2540 * 1.7 ) = 4318 ) / 2");
  assert.deepStrictEqual(key("(no_connect (at 0 0))", s), { box: [-7112, -7112, 14224, 14224], pen: 2032 });
  assert.deepStrictEqual(key("(junction (at 0 0) (diameter 0.0001))", s), { box: [-1, -1, 2, 2], pen: 0 }, "diameter 1 IU (no dot): radius max( 1 / 2, 1 )");
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
