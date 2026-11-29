// lib-fields.test.js — the library fields tables (DIALOG_LIB_FIELDS_TABLE, DIALOG_LIB_FOOTPRINT_FIELDS_TABLE): the data
// models (FIELDS_TABLE_DATA_MODEL, LIB_FIELDS_EDITOR_GRID_DATA_MODEL, LIB_FOOTPRINT_FIELDS_EDITOR_GRID_DATA_MODEL), the
// node read / write of symbols and footprints, and the tree-menu rows that open them.
// Run: node server/static/tests/lib-fields.test.js
"use strict";
const assert = require("assert");
const { webPath } = require("./web-path");
const esbuild = require("esbuild");
function load(file) {
  const out = esbuild.buildSync({ entryPoints: [webPath(file)], bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent" });
  const m = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(m, m.exports, require); return m.exports;
}
const L = load("dialogs/lib-fields-model.ts");
// the node read / write, the reader and the writer in one bundle (they share the reader's quoting marks)
function loadTogether(files) {
  const contents = files.map((f, i) => `export * as m${i} from ${JSON.stringify(webPath(f))};`).join("\n");
  const out = esbuild.buildSync({ stdin: { contents, resolveDir: __dirname, loader: "ts" }, bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent" });
  const m = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(m, m.exports, require); return files.map((_f, i) => m.exports["m" + i]);
}
const [N, SX, EX] = loadTogether(["dialogs/lib-fields-nodes.ts", "canvas/sexpr.ts", "canvas/export.ts"]);
const CM = load("symedit/ctxmenu.ts"), FT = load("editor/fptree.ts");
let passed = 0, failed = 0;
async function test(name, fn) { try { await fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 4).join("\n       ")); } }

const mf = (name, text) => ({ name, text, mandatory: true, private: false });
const uf = (name, text, priv = false) => ({ name, text, mandatory: false, private: priv });
function sym(name, o = {}) {
  return { key: name, name, lib: "Lib", parent: null, parentName: "", keywords: o.keywords || "", dnp: false, excludeBom: !!o.excludeBom, excludeBoard: false, excludeSim: false, excludePos: false, power: o.power || "",
    fields: [mf("Reference", o.ref ?? "U"), mf("Value", o.value ?? name), mf("Footprint", o.fp || ""), mf("Datasheet", o.ds || ""), mf("Description", o.desc || ""), ...(o.user || [])] };
}
function derive(parent, name, o = {}) { const s = sym(name, o); s.parent = parent; s.parentName = parent.name; return s; }
function symModel(syms, kind = "symbol") {
  const m = new L.LibSymbolFieldsModel(syms);
  for (const f of L.libFieldNames(kind, syms.flatMap((s) => s.fields.filter((x) => !x.mandatory && !x.private).map((x) => x.name)), [])) { m.addColumn(f.name, f.label, false); m.cols[m.cols.length - 1].show = f.show; }
  m.applyBomPreset(L.libBuiltInPresets("symbol")[0]);
  return m;
}
const col = (m, name) => m.getFieldNameCol(name);
const rowOf = (m, name) => m.rows.findIndex((r) => r.items.some((s) => s.name === name));

(async () => {
console.log("library fields tables under node");

await test("LoadFieldNames: KiCad's column order, the user fields sorted, templates hidden", () => {
  const f = L.libFieldNames("symbol", ["Zeta", "Alpha", "Alpha"], ["MPN", "Alpha"]);
  assert.deepStrictEqual(f.map((x) => x.name), ["${SYMBOL_NAME}", "${SYMBOL_PARENT}", "${SYMBOL_ROOT}", "Reference", "Value", "Footprint", "Datasheet", "Description", "${SYMBOL_KEYWORDS}",
    "${EXCLUDE_FROM_BOM}", "${EXCLUDE_FROM_SIM}", "${EXCLUDE_FROM_BOARD}", "${EXCLUDE_FROM_POS_FILES}", "${SYMBOL_IS_POWER}", "${SYMBOL_IS_LOCAL_POWER}", "Alpha", "Zeta", "MPN"]);
  assert.deepStrictEqual(f.filter((x) => !x.show).map((x) => x.name), ["${SYMBOL_PARENT}", "${SYMBOL_ROOT}", "Reference", "Description", "MPN"]);
  const fp = L.libFieldNames("footprint", [], []);
  assert.deepStrictEqual(fp.map((x) => x.label), ["Footprint Name", "Reference", "Value", "Footprint", "Datasheet", "Description", "Keywords", "Exclude From BOM", "Exclude From Simulation", "Exclude From Board", "Exclude From Position Files"]);
});

await test("built-in presets: Reference becomes the name column, Default Editing ungrouped with its own fields", () => {
  const p = L.libBuiltInPresets("symbol");
  assert.deepStrictEqual(p.map((x) => x.name), ["Default Editing", "Grouped By Value", "Grouped By Value and Footprint", "Attributes"]);
  assert.strictEqual(p[0].group_symbols, false); assert.strictEqual(p[0].sort_field, "${SYMBOL_NAME}"); assert.strictEqual(p[0].fields_ordered.length, 15);
  assert.deepStrictEqual(p[1].fields_ordered[0], { name: "${SYMBOL_NAME}", label: "Symbol Name", show: true, group_by: false });
  const f = L.libBuiltInPresets("footprint"); assert.strictEqual(f[0].fields_ordered.length, 11); assert.strictEqual(f[2].sort_field, "${FOOTPRINT_NAME}");
});

await test("derived symbols inherit empty mandatory fields and keywords from their parent (getEffectiveFieldValue)", () => {
  const r = sym("R", { fp: "R:R_0603", keywords: "res" }), d = derive(r, "R_10k", { fp: "", value: "R_10k", ref: "" });
  const m = symModel([r, d]);
  const rr = rowOf(m, "R_10k"), fc = col(m, "Footprint"), kc = col(m, "${SYMBOL_KEYWORDS}");
  assert.strictEqual(m.getValue(rr, fc), ""); assert.strictEqual(m.getResolvedValue(rr, fc), "R:R_0603");
  assert.strictEqual(m.getResolvedValue(rr, kc), "res");
  assert.ok(m.look(rr, fc).resolved, "an inherited value uses the resolved renderer");
  // the parent's staged (unapplied) value is what the child inherits
  m.setValue(rowOf(m, "R"), fc, "R:R_0805"); assert.strictEqual(m.getResolvedValue(rr, fc), "R:R_0805");
  // the computed parent / root columns
  assert.strictEqual(m.resolvedLive(d, "${SYMBOL_PARENT}"), "R"); assert.strictEqual(m.resolvedLive(d, "${SYMBOL_ROOT}"), "R");
  assert.ok(m.colIsReadOnly(col(m, "${SYMBOL_ROOT}")) && m.colIsReadOnly(col(m, "${SYMBOL_NAME}")));
});

await test("Use Parent Value: only derived rows, mandatory or keywords columns, never Value, only when overridden", () => {
  const r = sym("R", { fp: "A:B" }), d = derive(r, "R2", { fp: "X:Y" });
  const m = symModel([r, d]);
  const rd = rowOf(m, "R2"), rr = rowOf(m, "R");
  assert.ok(m.canUseParentValue(rd, col(m, "Footprint")));
  assert.ok(!m.canUseParentValue(rr, col(m, "Footprint")), "root symbol");
  assert.ok(!m.canUseParentValue(rd, col(m, "Value")), "the Value column");
  assert.ok(!m.canUseParentValue(rd, col(m, "Datasheet")), "nothing overridden");
  m.useParentValue(rd, col(m, "Footprint"));
  assert.strictEqual(m.getValue(rd, col(m, "Footprint")), ""); assert.strictEqual(m.getResolvedValue(rd, col(m, "Footprint")), "A:B"); assert.ok(m.edited);
});

await test("power symbols: IS_POWER sets Value and the exclusions, LOCAL_POWER needs power, derived rows read-only, descendants follow", () => {
  const p = sym("VCC"), d = derive(p, "VCC_ALT", { ref: "" });
  const m = symModel([p, d]);
  const rp = rowOf(m, "VCC"), rd = rowOf(m, "VCC_ALT"), pc = col(m, "${SYMBOL_IS_POWER}"), lc = col(m, "${SYMBOL_IS_LOCAL_POWER}");
  assert.ok(m.isCellReadOnly(rp, lc), "local power needs power"); assert.ok(m.isCellReadOnly(rd, pc), "derived symbols follow their root");
  m.setValue(rp, col(m, "Value"), "x"); assert.strictEqual(m.stored(p, "Value").value, "x");
  m.setValue(rp, pc, "1");
  assert.strictEqual(m.stored(p, "Value").value, "VCC"); assert.strictEqual(m.stored(p, "${EXCLUDE_FROM_BOM}").value, "1"); assert.strictEqual(m.stored(p, "${EXCLUDE_FROM_SIM}").value, "1");
  assert.strictEqual(m.stored(d, "${SYMBOL_IS_POWER}").value, "1"); assert.strictEqual(m.stored(d, "Value").value, "VCC_ALT");
  assert.ok(m.isCellReadOnly(rp, col(m, "Value")) && m.isCellReadOnly(rp, col(m, "${EXCLUDE_FROM_BOM}")), "power-controlled fields");
  assert.ok(!m.isCellReadOnly(rp, lc));
  m.setValue(rp, lc, "1"); assert.strictEqual(m.stored(d, "${SYMBOL_IS_LOCAL_POWER}").value, "1");
  m.setValue(rp, pc, "0"); assert.strictEqual(m.stored(p, "${SYMBOL_IS_LOCAL_POWER}").value, "0");
  m.setValue(rp, pc, "1"); m.setValue(rp, lc, "1");
  const changed = []; m.applyData((s) => changed.push(s.name));
  assert.strictEqual(p.power, "local"); assert.ok(p.excludeBom && p.excludeSim && p.excludeBoard && p.excludePos);
  assert.deepStrictEqual(changed, ["VCC", "VCC_ALT"], "parents first");
  assert.ok(!m.edited);
});

await test("ApplyData: fields set, added (USER), removed with their column; mandatory cleared but Value kept; keywords", () => {
  const a = sym("A", { user: [uf("MPN", "1"), uf("Old", "o"), uf("Hidden", "h", true)] }), b = sym("B");
  const m = symModel([a, b]);
  m.addColumn("Supplier", "Supplier", true);
  assert.ok(m.edited);
  m.setValue(rowOf(m, "B"), col(m, "Supplier"), "Acme");
  m.setValue(rowOf(m, "A"), col(m, "${SYMBOL_KEYWORDS}"), "k1 k2");
  m.setValue(rowOf(m, "A"), col(m, "Datasheet"), "http://x");
  m.removeColumn(col(m, "Old"));
  m.clearCell(rowOf(m, "A"), col(m, "MPN"));
  const changed = []; m.applyData((s) => changed.push(s.name));
  assert.deepStrictEqual(changed, ["A", "B"]);
  assert.deepStrictEqual(a.fields.filter((f) => !f.mandatory).map((f) => f.name), ["Hidden", "Supplier"], "Old and MPN removed, the private field kept, Supplier added (userAdded present)");
  assert.strictEqual(a.keywords, "k1 k2"); assert.strictEqual(L.symField(a, "Datasheet").text, "http://x");
  assert.strictEqual(L.symField(b, "Supplier").text, "Acme");
  // after apply the store is the new baseline
  assert.ok(!m.isRowEdited(rowOf(m, "A")));
});

await test("Clear Cell / Revert Row / cell look (stripes, bold, edited-row background)", () => {
  const a = sym("A", { user: [uf("MPN", "1")] });
  const m = symModel([a]);
  const r = rowOf(m, "A"), c = col(m, "MPN");
  assert.ok(!m.canClearCell(r, col(m, "Value")), "mandatory"); assert.ok(!m.canClearCell(r, col(m, "${SYMBOL_NAME}")), "read-only");
  assert.ok(m.canClearCell(r, c));
  m.clearCell(r, c);
  const lk = m.look(r, c); assert.ok(lk.striped && lk.bold); assert.strictEqual(lk.bg, L.COLOR.STRIPED_CLEARED_NONEMPTY_FIELD_LIGHT_RED);
  m.setValue(r, col(m, "Value"), ""); assert.strictEqual(m.look(r, col(m, "Value")).bg, L.COLOR.EDITED_EMPTY_FIELD_BRIGHT_GREEN);
  assert.strictEqual(m.look(r, col(m, "Footprint")).bg, L.COLOR.WINDOWFRAME, "the modified row's other cells");
  m.revertRow(r); assert.ok(!m.isRowEdited(r)); assert.ok(!m.edited); assert.strictEqual(m.getValue(r, c), "1");
});

await test("rename / move / remove columns keep the sort column and the staged values", () => {
  const a = sym("A", { user: [uf("MPN", "1")] }), m = symModel([a]);
  m.setValue(0, col(m, "MPN"), "2");
  m.renameColumn(col(m, "MPN"), "PartNo");
  assert.strictEqual(m.stored(a, "PartNo").value, "2"); assert.ok(!m.stored(a, "MPN").present);
  m.applyData(() => {}); assert.deepStrictEqual(a.fields.filter((f) => !f.mandatory).map((f) => [f.name, f.text]), [["PartNo", "2"]]);
  m.setSorting(3, true); m.moveColumn(3, 0); assert.strictEqual(m.sortColumn, 0);
  m.moveColumn(0, 5); assert.strictEqual(m.sortColumn, 5);
  m.removeColumn(5); assert.strictEqual(m.sortColumn, 0);
});

await test("rows: filter on the name (CTX_SEARCH), scope Related, grouping by value, group by root only, sort and expand", () => {
  const r = sym("R"), r1 = derive(r, "R_1k", { value: "x" }), r2 = derive(r, "R_2k", { value: "x" }), c = sym("C", { value: "x" });
  const m = symModel([c, r2, r, r1]);
  assert.deepStrictEqual(m.rows.map((x) => x.items[0].name), ["C", "R", "R_1k", "R_2k"], "sorted by the name, ascending");
  m.filter = "r_*"; m.rebuildRows(); assert.deepStrictEqual(m.rows.map((x) => x.items[0].name), ["R_1k", "R_2k"]);
  m.filter = ""; m.scope = "related"; m.relatedRoot = "R"; m.rebuildRows(); assert.deepStrictEqual(m.rows.map((x) => x.items[0].name), ["R", "R_1k", "R_2k"]);
  m.scope = "library"; m.groupingEnabled = true; m.setGroupColumn(col(m, "Value"), true); m.rebuildRows();
  assert.strictEqual(m.rows.length, 2); const g = m.rows.find((x) => x.items.length === 3);
  assert.strictEqual(g.state, "GROUP_COLLAPSED"); assert.strictEqual(m.getValue(m.rows.indexOf(g), col(m, "${SYMBOL_NAME}")), "C, R_1k, R_2k");
  m.expandRow(m.rows.indexOf(g)); assert.strictEqual(m.rows.length, 5); assert.strictEqual(m.rows[m.rows.indexOf(g) + 1].state, "EXPANDED_CHILD");
  m.collapseRow(m.rows.indexOf(g)); assert.strictEqual(m.rows.length, 2);
  // group by the root column only: each family under its root, a parent row
  m.setGroupColumn(col(m, "Value"), false); m.setGroupColumn(col(m, "${SYMBOL_ROOT}"), true); m.rebuildRows();
  const fam = m.rows.find((x) => x.items[0].name === "R");
  assert.strictEqual(fam.state, "PARENT_COLLAPSED"); assert.deepStrictEqual(fam.items.map((s) => s.name), ["R", "R_1k", "R_2k"]);
  assert.deepStrictEqual(L.cellItems(fam).map((s) => s.name), ["R"], "a parent row edits the parent");
  m.expandRow(m.rows.indexOf(fam)); assert.strictEqual(m.rows.length, 4, "the two children below the parent");
});

await test("Quantity / Item Number cannot be grouped; mixed values show INDETERMINATE and refuse edits", () => {
  const a = sym("A", { fp: "x" }), b = sym("B", { fp: "y" }), m = symModel([a, b]);
  m.addColumn("${QUANTITY}", "Qty", false); m.setGroupColumn(col(m, "${QUANTITY}"), true); assert.ok(!m.cols[col(m, "${QUANTITY}")].group);
  m.groupingEnabled = true; m.setGroupColumn(col(m, "Value"), false); m.setGroupColumn(col(m, "Reference"), true); m.rebuildRows();
  assert.strictEqual(m.rows.length, 1); assert.strictEqual(m.getValue(0, col(m, "Footprint")), L.INDETERMINATE);
  assert.strictEqual(m.getValue(0, col(m, "${QUANTITY}")), "2");
  m.setValue(0, col(m, "Footprint"), L.INDETERMINATE); assert.strictEqual(m.stored(a, "Footprint").value, "x");
  m.setValue(0, col(m, "Footprint"), "z"); assert.strictEqual(m.stored(b, "Footprint").value, "z");
});

await test("ValidateReferences: a derived symbol may leave Reference empty; a root may not", () => {
  const r = sym("R"), d = derive(r, "R2", { ref: "" }), m = symModel([r, d]);
  assert.strictEqual(m.validateReferences(), null);
  m.setValue(rowOf(m, "R"), col(m, "Reference"), "");
  const e = m.validateReferences(); assert.strictEqual(e.symbol, "R"); assert.ok(e.message.length > 0);
});

await test("Create Derived Symbol: a copy of the row's symbol, its Value the new name, staged as edited", () => {
  const r = sym("R", { fp: "A:B" }), m = symModel([r]);
  const s = m.createDerivedSymbol(0, "R_new");
  assert.strictEqual(s.parentName, "R"); assert.strictEqual(L.symField(s, "Value").text, "R_new"); assert.strictEqual(L.symField(s, "Footprint").text, "A:B");
  assert.ok(m.edited); assert.strictEqual(m.rows.length, 2); assert.deepStrictEqual(m.created.map((x) => x.name), ["R_new"]);
  assert.deepStrictEqual(m.symbolNames("derived"), ["R_new"]); assert.deepStrictEqual(m.symbolNames("root"), ["R"]);
});

await test("export: shown columns, delimiters doubled, rows without expanded children, BOM", () => {
  const a = sym("A", { value: 'say "hi"' }), m = symModel([a]);
  for (const c of m.cols) c.show = ["${SYMBOL_NAME}", "Value"].includes(c.fieldName);
  const t = m.exportText({ name: "", field_delimiter: ",", string_delimiter: '"', ref_delimiter: ",", ref_range_delimiter: "", keep_tabs: false, keep_line_breaks: false, include_bom: true });
  assert.strictEqual(t, '﻿"Symbol Name","Value"\n"A","say ""hi"""\n');
});

await test("presets: GetBomSettings round-trips and syncBomPresetSelection compares shown / grouped fields", () => {
  const m = symModel([sym("A")]); const p = L.libBuiltInPresets("symbol")[0];
  assert.ok(L.presetMatches(p, m.bomSettings()));
  m.cols[col(m, "Value")].show = false; assert.ok(!L.presetMatches(p, m.bomSettings()));
  m.applyBomPreset(L.libBuiltInPresets("symbol")[1]); assert.ok(m.groupingEnabled); assert.ok(m.cols[col(m, "Value")].group);
});

await test("relatedSymbolSelectedCondition: a derived symbol or one with derived symbols", () => {
  const parents = new Map([["R", ""], ["R2", "R"], ["C", ""]]);
  assert.ok(L.hasRelatedSymbols("R", parents)); assert.ok(L.hasRelatedSymbols("R2", parents)); assert.ok(!L.hasRelatedSymbols("C", parents));
});

// ------------------------------------------------ footprints
const fpItem = (name, o = {}) => ({ key: name, name, lib: "FpLib", keywords: o.keywords || "", libDescription: o.descr || "", dnp: !!o.dnp, excludeBom: !!o.excludeBom, excludeSim: false, excludePos: false, layer: "F.Cu",
  fields: [mf("Reference", "REF**"), mf("Value", o.value ?? name), mf("Datasheet", ""), mf("Description", ""), ...(o.user || [])] });
function fpModel(fps) {
  const m = new L.LibFootprintFieldsModel(fps);
  for (const f of L.libFieldNames("footprint", fps.flatMap((s) => s.fields.filter((x) => !x.mandatory && !x.private).map((x) => x.name)), [])) { m.addColumn(f.name, f.label, false); m.cols[m.cols.length - 1].show = f.show; }
  m.applyBomPreset(L.libBuiltInPresets("footprint")[0]); return m;
}
await test("footprint model: name / keywords / description / FPID columns, Footprint and Exclude From Board read-only", () => {
  const f = fpItem("R_0603", { keywords: "resistor", descr: "Resistor SMD", user: [uf("Secret", "s", true)] }), m = fpModel([f]);
  assert.strictEqual(m.getValue(0, col(m, "Footprint")), "FpLib:R_0603");
  assert.strictEqual(m.getValue(0, col(m, "${FOOTPRINT_KEYWORDS}")), "resistor");
  assert.ok(m.isCellReadOnly(0, col(m, "Footprint")) && m.isCellReadOnly(0, col(m, "${EXCLUDE_FROM_BOARD}")) && m.isCellReadOnly(0, col(m, "${FOOTPRINT_NAME}")));
  assert.strictEqual(m.liveValue(f, "Secret"), null, "a private field is not present");
});
await test("footprint ApplyData: changed footprints saved one by one, a failed save stops, new fields made, removed fields go", async () => {
  const a = fpItem("A", { user: [uf("MPN", "1")] }), b = fpItem("B"), c = fpItem("C"), m = fpModel([a, b, c]);
  m.addColumn("Supplier", "Supplier", true);
  m.setValue(rowOf(m, "A"), col(m, "${FOOTPRINT_KEYWORDS}"), "kw");
  m.addColumn("${DNP}", "DNP", false); m.setValue(rowOf(m, "A"), col(m, "${DNP}"), "1");
  m.removeColumn(col(m, "MPN"));
  m.setValue(rowOf(m, "B"), col(m, "Supplier"), "Acme");
  m.setValue(rowOf(m, "C"), col(m, "Value"), "cv");
  const saved = [];
  const ok = await m.applyData(async (d) => { saved.push(d.name); return d.name !== "B"; });
  assert.strictEqual(ok, false); assert.deepStrictEqual(saved, ["A", "B"], "C is never reached");
  assert.strictEqual(a.keywords, "kw"); assert.ok(a.dnp); assert.deepStrictEqual(a.fields.filter((x) => !x.mandatory).map((x) => [x.name, x.text]), [["Supplier", ""]]);
  assert.ok(!L.LibFootprintFieldsModel.prototype.isRowEdited.call(m, rowOf(m, "A")));
  assert.ok(m.edited, "B and C still staged");
  assert.strictEqual(m.changedCopy(c).fields[1].text, "cv");
});
await test("footprint grouping and DNP / BOM filters", () => {
  const a = fpItem("A", { value: "v" }), b = fpItem("B", { value: "v", dnp: true }), c = fpItem("C", { value: "w", excludeBom: true }), m = fpModel([a, b, c]);
  m.excludeDNP = true; m.rebuildRows(); assert.deepStrictEqual(m.rows.map((r) => r.items[0].name), ["A", "C"]);
  m.includeExcluded = false; m.rebuildRows(); assert.deepStrictEqual(m.rows.map((r) => r.items[0].name), ["A"]);
  m.excludeDNP = false; m.includeExcluded = true; m.groupingEnabled = true; m.setGroupColumn(col(m, "Value"), true); m.rebuildRows();
  assert.strictEqual(m.rows.length, 2); assert.strictEqual(m.getValue(m.rows.findIndex((r) => r.items.length === 2), col(m, "${FOOTPRINT_NAME}")), "A, B");
});

// ------------------------------------------------ the file nodes
const LIB = `(kicad_symbol_lib (version 20241209)
  (symbol "R" (exclude_from_sim no) (in_bom yes) (on_board yes)
    (property "Reference" "R" (at 0 0 0) (effects (font (size 1.27 1.27))))
    (property "Value" "R" (at 0 0 0) (effects (font (size 1.27 1.27))))
    (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (property "Datasheet" "" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (property "Description" "Resistor" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (property "MPN" "x" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (property private "Note" "p" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (property "ki_keywords" "res" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (symbol "R_0_1" (rectangle (start -1 -2) (end 1 2) (stroke (width 0) (type default)) (fill (type none)))))
  (symbol "R_10k" (extends "R")
    (property "Reference" "" (at 0 0 0) (effects (font (size 1.27 1.27))))
    (property "Value" "R_10k" (at 0 0 0) (effects (font (size 1.27 1.27)))))
)`;
await test("symbols from the .kicad_sym: fields, private fields, keywords, flags, parents", () => {
  const lib = SX.parse(LIB); const map = new Map(SX.kids(lib, "symbol").map((s) => [SX.str(s[1]), s]));
  const syms = N.libSymbolsFromNodes("Device", map);
  const r = syms.find((s) => s.name === "R"), d = syms.find((s) => s.name === "R_10k");
  assert.strictEqual(d.parent, r); assert.strictEqual(r.keywords, "res"); assert.strictEqual(d.keywords, "");
  assert.deepStrictEqual(r.fields.map((f) => [f.name, f.private]).slice(5), [["MPN", false], ["Note", true]]);
  assert.ok(!r.excludeBom && !r.excludeSim);
  const m = new L.LibSymbolFieldsModel(syms);
  for (const f of L.libFieldNames("symbol", ["MPN"], [])) { m.addColumn(f.name, f.label, false); m.cols[m.cols.length - 1].show = f.show; }
  m.applyBomPreset(L.libBuiltInPresets("symbol")[0]);
  const rd = m.rows.findIndex((x) => x.items[0] === d);
  assert.strictEqual(m.getResolvedValue(rd, m.getFieldNameCol("Description")), "Resistor", "the derived symbol shows its parent's description");
  m.setValue(m.rows.findIndex((x) => x.items[0] === r), m.getFieldNameCol("${EXCLUDE_FROM_BOM}"), "1");
  m.setValue(m.rows.findIndex((x) => x.items[0] === r), m.getFieldNameCol("${SYMBOL_KEYWORDS}"), "");
  m.addColumn("Supplier", "Supplier", true); m.setValue(rd, m.getFieldNameCol("Supplier"), "Acme");
  m.removeColumn(m.getFieldNameCol("MPN"));
  const changed = m.applyData(() => {});
  const out = EX.serialize(N.writeLibSymbol(map.get("R"), r));
  assert.ok(/\(in_bom no\)/.test(out), out); assert.ok(!/ki_keywords/.test(out), "empty keywords drop the property");
  assert.ok(!/"MPN"/.test(out) && /property private "Note" "p"/.test(out), "the removed column's field goes, the private field stays");
  const dOut = EX.serialize(N.writeLibSymbol(map.get("R_10k"), d));
  assert.ok(/\(property "Supplier" "Acme" \(at 0 0 0\)/.test(dOut), dOut); assert.ok(!/in_bom/.test(dOut), "a derived symbol carries no flags");
  assert.deepStrictEqual(changed.map((s) => s.name), ["R", "R_10k"]);
  // the derived symbol's exclusion is in-memory only (SaveSymbol never writes it): it comes back this session
  m.setValue(rd, m.getFieldNameCol("${EXCLUDE_FROM_SIM}"), "1"); m.applyData(() => {}); N.writeLibSymbol(map.get("R_10k"), d);
  assert.ok(N.libSymbolsFromNodes("Device", map).find((s) => s.name === "R_10k").excludeSim);
  N.clearSessionFlags();
});
await test("a derived symbol made in the table is written as (extends …) with the parent's fields", () => {
  const lib = SX.parse(LIB); const map = new Map(SX.kids(lib, "symbol").map((s) => [SX.str(s[1]), s]));
  const syms = N.libSymbolsFromNodes("Device", map), m = new L.LibSymbolFieldsModel(syms);
  for (const f of L.libFieldNames("symbol", ["MPN"], [])) m.addColumn(f.name, f.label, false);
  m.rebuildRows(); const r0 = m.rows.findIndex((x) => x.items[0].name === "R");
  const s = m.createDerivedSymbol(r0, "R_1k");
  const t = EX.serialize(N.derivedSymbolNode(map.get("R"), s));
  assert.ok(/^\(symbol "R_1k" \(extends "R"\)/.test(t), t); assert.ok(/"Value" "R_1k"/.test(t) && /"MPN" "x"/.test(t) && !/rectangle/.test(t));
});
const MOD = `(footprint "R_0603" (version 20241229) (generator "pcbnew") (layer "F.Cu") (descr "Resistor") (tags "R res")
  (property "Reference" "REF**" (at 0 -1 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "R_0603" (at 0 1 0) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
  (property "Datasheet" "" (at 0 0 0) (layer "F.Fab") (hide yes) (effects (font (size 1 1) (thickness 0.15))))
  (property "Description" "" (at 0 0 0) (layer "F.Fab") (hide yes) (effects (font (size 1 1) (thickness 0.15))))
  (property "MPN" "m" (at 0 0 0) (layer "F.Fab") (hide yes) (effects (font (size 1 1) (thickness 0.15))))
  (attr smd)
  (fp_line (start 0 0) (end 1 0) (stroke (width 0.1) (type solid)) (layer "F.SilkS"))
)`;
await test("footprints from the .kicad_mod and back: descr / tags, fields, (attr …) in KiCad's order", () => {
  const n = SX.parse(MOD); const f = N.libFootprintFromNode("Resistor_SMD", "doc1", n);
  assert.strictEqual(f.name, "R_0603"); assert.strictEqual(f.keywords, "R res"); assert.strictEqual(f.libDescription, "Resistor");
  f.keywords = ""; f.libDescription = "Resistor SMD"; f.dnp = true; f.excludeSim = true; f.excludeBom = true;
  f.fields = f.fields.filter((x) => x.name !== "MPN"); f.fields.push({ name: "Supplier", text: "Acme", mandatory: false, private: false });
  const out = EX.serialize(N.writeLibFootprint(n, f, () => "u-1"));
  assert.ok(/\(descr "Resistor SMD"\)/.test(out) && !/\(tags/.test(out), out);
  assert.ok(/\(attr smd exclude_from_bom exclude_from_sim dnp\)/.test(out), out);
  assert.ok(!/"MPN"/.test(out));
  assert.ok(/\(property "Supplier" "Acme" \(at 0 0 0\) \(layer "F.Fab"\) \(hide yes\) \(uuid "u-1"\)/.test(out), out);
  assert.ok(out.indexOf('"Supplier"') < out.indexOf("(attr"), "after the last field");
});

// ------------------------------------------------ the tree menus
await test("symbol tree menu: Bulk Edit Symbol Fields on an inferred library, the related one on a derived / parent symbol", () => {
  const base = { libSelected: false, libInferred: true, symbolSelected: true, derived: false, allPinned: true, allUnpinned: true };
  const ids = CM.symTreeMenu({ ...base, related: true });
  const i = ids.indexOf("showLibFieldsTable");
  assert.ok(i > 0 && ids[i - 1] === "-" && ids[i + 1] === "showRelatedLibFieldsTable" && ids[i + 2] === "-" && ids[i + 3] === "hideLibraryTree", ids.join(" "));
  assert.ok(!CM.symTreeMenu({ ...base, related: false }).includes("showRelatedLibFieldsTable"));
  assert.ok(!CM.symTreeMenu({ ...base, libInferred: false, symbolSelected: false }).includes("showLibFieldsTable"));
});
await test("footprint tree menu: Bulk Edit Footprint Fields at order 300 on an inferred library", () => {
  const ids = FT.fpTreeMenu({ libSelected: true, fpSelected: false, hasFootprint: false, allPinned: false, allUnpinned: true });
  const i = ids.indexOf("showLibFootprintFieldsTable");
  assert.ok(i > 0 && ids[i - 1] === "-" && ids[i + 1] === "-" && ids[i + 2] === "hideLibraryTree", ids.join(" "));
  assert.ok(!FT.fpTreeMenu({ libSelected: false, fpSelected: false, hasFootprint: true, allPinned: true, allUnpinned: true }).includes("showLibFootprintFieldsTable"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})();
