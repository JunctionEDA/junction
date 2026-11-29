// sch-rtree.test.js — the schematic screen's EE_RTREE (KIRTREE::DYNAMIC_RTREE< SCH_ITEM*, int, 3 >) and the order
// Rescue Symbols visits symbols in.  The expected orders marked "g++" were printed by a driver compiled with g++ 13
// against this repo's libs/kimath/include/geometry/rtree/dynamic_rtree.h (header only), fed the same streams (the
// driver: Insert / Remove / Overlapping, plus UpdateLocalLibSymbolLinks, UpdateAllScreenReferences and
// UpdateSymbolLinks written as the loops of sch_screen.cpp / sch_sheet_path.cpp over the tree); the others are worked
// out by hand from the C++ in the comments.
// Run: node server/static/tests/sch-rtree.test.js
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
const RT = load("editor", "sch-rtree.ts");
const RS = load("editor", "rescue-symbols-logic.ts");
// the open's cleanup asks the sheet tools' point queries (window.CollabTools.sch in the editor)
{ const SJ = load("tools", "sch-tools", "junction.ts"), SD = load("tools", "sch-tools", "drag.ts"); RS.setPointQueries({ analyzePoint: SJ.analyzePoint, connPoints: SD.connPoints }); }

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; } catch (e) { failed++; console.log("FAIL " + name + ": " + (e && e.stack || e)); } }
console.log("schematic R-tree (EE_RTREE) and the Rescue Symbols order");

// the streams' generator (an LCG, so the C++ driver's input is the same numbers)
const lcg = (seed) => { let s = seed; const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; return (n) => Math.floor(rnd() * n); };

test("std::sort: libstdc++'s order for equal keys (insertion sort up to 16, introsort partition above)", () => {
  const order = (keys) => { const a = keys.map((k, i) => [k, i]); RT.stdSort(a, (x, y) => x[0] < y[0]); return a.map((p) => p[1]); };
  // g++: std::sort of { key, index } pairs comparing the key only
  assert.deepStrictEqual(order([3, 1, 2, 1, 3, 2, 1, 2, 3, 1, 2, 1, 3, 2, 1, 2, 3]), [1, 3, 6, 9, 11, 14, 2, 5, 7, 15, 10, 13, 16, 0, 12, 8, 4]);
  assert.deepStrictEqual(order([0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1]), [0, 2, 18, 4, 6, 16, 8, 10, 14, 12, 19, 17, 15, 13, 11, 9, 7, 5, 3, 1]);
  // 16 or fewer: __insertion_sort only, which keeps equal keys in place
  assert.deepStrictEqual(order([2, 1, 2, 1, 2]), [1, 3, 0, 2, 4]);
});

test("DYNAMIC_RTREE: inserts with splits and forced reinserts, removes with orphan reinsertion (g++)", () => {
  // 50 items over three types, then seven removed; the full walk and OfType( 70 ) as the C++ iterators give them
  const ri = lcg(5), boxes = [], tree = new RT.DynamicRTree();
  for (let i = 1; i <= 50; i++) { const x = ri(30) * 1000, y = ri(30) * 1000, t = [61, 70, 65][i % 3]; boxes[i] = [[t, x, y], [t, x + ri(5) * 500, y + ri(5) * 500]]; tree.insert(boxes[i][0], boxes[i][1], i); }
  for (const i of [3, 17, 25, 26, 40, 2, 49]) assert.ok(tree.remove(boxes[i][0], boxes[i][1], i));
  assert.deepStrictEqual(tree.all(), [37, 5, 30, 47, 6, 50, 35, 16, 38, 41, 42, 13, 22, 24, 20, 7, 18, 14, 28, 31, 33, 34, 36, 44, 45, 48, 12, 27, 11, 23, 9, 43, 15, 8, 39, 1, 4, 10, 32, 29, 21, 19, 46]);
  assert.deepStrictEqual(tree.overlapping([70, -2147483648, -2147483648], [70, 2147483647, 2147483647]), [37, 16, 13, 22, 7, 28, 31, 34, 43, 1, 4, 10, 19, 46]);
  // a moved item is still found (Remove's fall back to the stored insertion boxes)
  assert.ok(tree.remove([70, 999999, 999999], [70, 999999, 999999], 37));
  assert.ok(!tree.all().includes(37));
});

test("BOX2I::Inflate: the key is the box grown by the pen on each side", () => {
  assert.deepStrictEqual(RT.inflateAxis(100, 50, 7), [93, 64]);
  assert.deepStrictEqual(RT.inflateAxis(100, 10, -20), [105, 0], "a deflate past the size leaves the centre");
});

// A screen in one leaf (16 items or fewer): every insert appends to the leaf, every remove moves the last slot into
// the hole (RTREE_NODE::RemoveChild), so the boxes play no part.  Items in file order: S1, W (a wire), S2, S3.
//   parsed:                                        [S1 W S2 S3]
//   parser's UpdateLocalLibSymbolLinks (S1 S2 S3): S1 out → [S3 W S2], in → [S3 W S2 S1]; S2 out → [S3 W S1], in →
//                                                  [S3 W S1 S2]; S3 out → [S2 W S1], in → [S2 W S1 S3]
//   OpenProjectFiles' UpdateLocalLibSymbolLinks (S2 S1 S3): → [S3 W S1 S2] → [S3 W S2 S1] → [S1 W S2 S3]
//   UpdateAllScreenReferences (Items(): S1 W S2 S3, the symbols re-inserted): → [S3 W S2 S1] → [S3 W S1 S2] → [S2 W S1 S3]
// so Rescue's UpdateSymbolLinks visits S2, S1, S3 (g++ printed "3 1 4" for ids S1=1 W=2 S2=3 S3=4), not file order.
test("a screen's symbol order after load: the leaf's swaps put S2 before S1", () => {
  const e = (item, type, x) => ({ item, type, box: [x, 0, 10, 10], pen: 0 });
  const entries = [e("S1", 70, 0), e("W", 61, 50), e("S2", 70, 90), e("S3", 70, 200)];
  const { tree, of } = RT.loadedScreenTree(entries, 1);
  assert.deepStrictEqual(RT.updateSymbolLinksPass(tree, of), ["S2", "S1", "S3"]);
  assert.deepStrictEqual(RT.updateSymbolLinksPass(tree, of), ["S2", "S1", "S3"], "the second pass (rescueProject) visits them the same way");
  assert.deepStrictEqual(tree.items(), ["W", "S2", "S1", "S3"]);
  // three symbols alone: [S1 S2 S3] → [S2 S1 S3] → [S1 S2 S3] → [S2 S1 S3] (g++: "2 1 3")
  const three = RT.loadedScreenTree([e(1, 70, 0), e(2, 70, 50), e(3, 70, 90)], 1);
  assert.deepStrictEqual(RT.updateSymbolLinksPass(three.tree, three.of), [2, 1, 3]);
  // a screen no one opened skips UpdateAllScreenReferences: two UpdateLocalLibSymbolLinks bring file order back
  const unseen = RT.loadedScreenTree([e(1, 70, 0), e(2, 70, 50), e(3, 70, 90)], 0);
  assert.deepStrictEqual(RT.updateSymbolLinksPass(unseen.tree, unseen.of), [1, 2, 3]);
});

test("a screen of 40 items (several nodes): the load and both UpdateSymbolLinks passes visit symbols as g++ does", () => {
  const ri = lcg(3), types = [70, 70, 61, 61, 57, 65, 73, 71], entries = [];
  for (let i = 1; i <= 40; i++) { const t = types[ri(types.length)], x = ri(60) * 12700, y = ri(40) * 12700; entries.push({ item: i, type: t, box: [x, y, ri(10) * 2540, ri(10) * 2540], pen: 0 }); }
  const { tree, of } = RT.loadedScreenTree(entries, 1);
  const want = [32, 34, 4, 18, 19, 22, 29, 37, 5, 21, 10, 33, 20, 6, 13, 28];
  assert.deepStrictEqual(RT.updateSymbolLinksPass(tree, of), want);
  assert.deepStrictEqual(RT.updateSymbolLinksPass(tree, of), want);
  assert.notDeepStrictEqual(want, entries.filter((x) => x.type === 70).map((x) => x.item), "not the file order");
});

// ---------------------------------------------------------------- Rescue Symbols
const libSym = (name, len) => `(symbol "${name}" (property "Reference" "R" (at 0 0 0) (effects (font (size 1.27 1.27)))) (symbol "${name}_1_1" (pin passive line (at 0 3.81 270) (length ${len}) (name "" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))))`;
const sym = (uuid, libId, x, ref, unit = 1) => `(symbol (lib_id "${libId}") (at ${x} 50.8 0) (unit ${unit}) (uuid "${uuid}") (property "Reference" "${ref}" (at ${x} 48.26 0) (effects (font (size 1.27 1.27)))))`;
const U = (n) => `${n}0000000-0000-4000-8000-00000000000${n}`;
const schematic = (lib, body) => K.parseDoc(`(kicad_sch (version 20250114) (generator "eeschema") (uuid "0f0f0f0f-0000-4000-8000-000000000000") (paper "A4") (lib_symbols ${lib}) ${body})`, "kicad_sch");

// Three symbols, file order S1 (a, pin length 1.27), a wire, S2 (b, 2.54), S3 (c, 5.08); LEGACY_RESCUER renames a, b
// and c to R.  The tree visits S2, S1, S3 (the four-item screen above), so UpdateSymbolLinks' Append files S2's copy as
// "R"; S1's differs, getLibSymbolNameMatches finds "R" only, unequal, so "R_1"; S3 meets "R" and "R_1", both unequal,
// so "R_2".  In file order it would have been S1 → R, S2 → R_1, S3 → R_2.  The second pass (rescueProject) visits
// them the same way and files each under its (lib_name …): nothing moves.
test("rescue: the legacy relink numbers conflicting definitions in the tree's order, not the file's", () => {
  const doc = schematic(libSym("a", 1.27) + libSym("b", 2.54) + libSym("c", 5.08),
    sym(U(1), "a", 25.4, "R1") + `(wire (pts (xy 30 60) (xy 40 60)) (stroke (width 0) (type default)) (uuid "${U(9)}"))` + sym(U(2), "b", 50.8, "R2") + sym(U(3), "c", 76.2, "R3"));
  assert.deepStrictEqual(RS.screenSymbolOrder(doc).map((it) => it.id), [U(2), U(1), U(3)]);
  const changes = RS.legacyRelinkChanges(doc, new Map([["a", "R"], ["b", "R"], ["c", "R"]]));
  const link = (id) => { const c = changes.find((x) => x.id === id); const n = K.parse("(x " + c.sexpr + ")"); const s = K.kids(n, "symbol").pop(); const ln = K.kid(s, "lib_name"); return [String(K.kid(s, "lib_id")[1]), ln ? String(ln[1]) : null]; };
  assert.deepStrictEqual([link(U(1)), link(U(2)), link(U(3))], [["R", "R_1"], ["R", null], ["R", "R_2"]]);
  const lib = changes.find((c) => c.typeName === "LIB_SYMBOLS");
  for (const c of changes) assert.ok(K.applyChange(doc, c, 1e4));
  assert.ok(lib);
  const pinLen = (name) => { const s = doc.lib.get(name); const u = K.kids(s, "symbol")[0]; return Number(K.kid(K.kid(u, "pin"), "length")[1]); };
  assert.deepStrictEqual([...doc.lib.keys()].sort(), ["R", "R_1", "R_2"]);
  assert.deepStrictEqual([pinLen("R"), pinLen("R_1"), pinLen("R_2")], [2.54, 1.27, 5.08]);
});

// getSymbols: each screen's OfType( SCH_SYMBOL_T ) order, then std::sort( sort_by_libid ); with 16 symbols or fewer
// that is __insertion_sort, which keeps equal ids in the tree's order, so the first symbol of "Device:R" (whose unit
// the candidate takes, FindRescues) is S2 (unit 2), not the file's first S1 (unit 1).
test("rescue: getSymbols lists each screen's symbols in the tree's order before sorting by LIB_ID", () => {
  const doc = schematic(libSym("Device:R", 1.27),
    sym(U(1), "Device:R", 25.4, "R1", 1) + `(wire (pts (xy 30 60) (xy 40 60)) (stroke (width 0) (type default)) (uuid "${U(9)}"))` + sym(U(2), "Device:R", 50.8, "R2", 2) + sym(U(3), "Device:R", 76.2, "R3", 3));
  const symbols = RS.rescueSymbols([{ docId: "d", doc, displayed: 1 }]);
  assert.deepStrictEqual(symbols.map((s) => s.id), [U(2), U(1), U(3)]);
  const cands = RS.findRescues(symbols, () => K.parse(libSym("Device:R", 1.27).replace('(number "1"', '(number "2"')), () => ({ symbol: K.parse(libSym("R", 1.27)), root: null }), "p-rescue");
  assert.deepStrictEqual(cands.map((c) => [c.requestedId, c.unit]), [["Device:R", 2]]);
  // a sheet no one opened: no UpdateAllScreenReferences, file order
  assert.deepStrictEqual(RS.rescueSymbols([{ docId: "d", doc, displayed: 0 }]).map((s) => s.id), [U(1), U(2), U(3)]);
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
