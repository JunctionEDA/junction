// audit-a2.test.js — the round-4 audit's open items: the Newstroke extension table (U+0530..U+FFEE outside the base
// ranges, static/dist/newstroke-ext.js loaded on demand).  Run: node server/static/tests/audit-a2.test.js
"use strict";
const path = require("path"), fs = require("fs"), assert = require("assert");

// a page to add the extension's <script> to: the first lookup of one of its code points must ask for it
const added = [];
globalThis.__kcAssetV = "abc123";
const fakeDocument = { head: { appendChild(el) { added.push(el); } }, createElement(tag) { return { tag, src: "", async: false, onerror: null }; } };
require(path.join(__dirname, "..", "kicad-canvas.js"));
const K = globalThis.KiCadCanvas;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 4).join("\n       ")); } }

// KiCad's own table (common/newstroke_font.cpp newstroke_font[], entry j = code point j + ' ')
const cpp = fs.readFileSync(path.join(__dirname, "..", "..", "..", "common", "newstroke_font.cpp"), "utf8");
const TABLE = []; { const re = /^\s*"((?:[^"\\]|\\.)*)"/gm, body = cpp.slice(cpp.indexOf("newstroke_font[]")); let m; while ((m = re.exec(body))) TABLE.push(m[1].replace(/\\(.)/g, "$1")); }
// STROKE_FONT::loadNewStrokeFont's decoding of one entry: the advance and the pen-down runs
const decode = (code) => {
  const S = 1 / 21, R = 82, x0 = (code.charCodeAt(0) - R) * S, strokes = []; let cur = null;
  for (let i = 2; i + 1 < code.length; i += 2) {
    if (code[i] === " " && code[i + 1] === "R") { cur = null; continue; }
    if (!cur) strokes.push(cur = []);
    cur.push((code.charCodeAt(i) - R) * S - x0, (code.charCodeAt(i + 1) - R - 8) * S);
  }
  return { adv: (code.charCodeAt(1) - R) * S - x0, strokes };
};
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const sameGlyph = (g, cp) => { const w = decode(TABLE[cp - 32]); assert.ok(g, "glyph of U+" + cp.toString(16)); near(g.adv, w.adv); assert.deepStrictEqual(g.strokes.length, w.strokes.length); g.strokes.forEach((s, i) => s.forEach((v, j) => near(v, w.strokes[i][j]))); };

const SHEET = `(kicad_sch (version 20250114) (generator "eeschema") (uuid "root") (paper "A4")
  (text "あ山" (exclude_from_sim no) (at 50.8 50.8 0) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "t1"))
  (text "AB" (exclude_from_sim no) (at 50.8 60.96 0) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "t2")))`;

let doc, boxBefore, repaints = 0;
test("newstroke ext: before the table arrives a code point of it is '?', it is fetched once with the page's ?v=, and the base table never asks", () => {
  K.onAssetLoaded = (info) => { if (info.kind === "font" && info.ok) repaints++; };
  assert.strictEqual(TABLE.length, 0xffee - 0x20 + 1);
  sameGlyph(K.strokeGlyph(0x41), 0x41); sameGlyph(K.strokeGlyph(0x2190), 0x2190);
  globalThis.document = fakeDocument;
  assert.strictEqual(added.length, 0);
  assert.strictEqual(K.strokeGlyph(0x3042), null);
  near(K.strokeAdvance("あ"), K.strokeAdvance("?"));
  assert.strictEqual(added.length, 1);
  assert.strictEqual(added[0].src, "/static/dist/newstroke-ext.js?v=abc123");
  assert.strictEqual(K.strokeGlyph(0x5c71), null);
  assert.strictEqual(added.length, 1, "asked once");
  assert.strictEqual(K.strokeGlyph(0x10000), null, "past U+FFEE: '?'");
  delete globalThis.document;
  doc = K.parseDoc(SHEET);
  const t = [...doc.items.values()].find((i) => i.kind === "text" && /あ/.test(K.str(i.node, 1) || ""));
  assert.ok(t && t.bbox);
  boxBefore = t.bbox.slice();
});

test("newstroke ext: once loaded every glyph is KiCad's (runs and the box), lines are measured again and the text items rebuilt", () => {
  require(path.join(__dirname, "..", "dist", "newstroke-ext.js"));
  assert.strictEqual(repaints, 1, "the app is asked to repaint");
  for (const cp of [0x530, 0x5d0, 0x1e00, 0x1f18, 0x2500, 0x2705, 0x3042, 0x4e00, 0x5c71, 0x600, 0xffee, 0xe000]) sameGlyph(K.strokeGlyph(cp), cp);
  // every code point of the table outside the base ranges is the table's own entry
  for (let cp = 0x530; cp <= 0xffee; cp += 97) if (cp < 0x2000 || cp > 0x23ff) sameGlyph(K.strokeGlyph(cp), cp);
  near(K.strokeAdvance("あ"), decode(TABLE[0x3042 - 32]).adv);
  near(K.strokeLineWidth("あ山"), decode(TABLE[0x3042 - 32]).adv + decode(TABLE[0x5c71 - 32]).adv - 0.2);
  K.ensureFontGeom(doc);
  const t = [...doc.items.values()].find((i) => i.kind === "text" && /あ/.test(K.str(i.node, 1) || ""));
  assert.notDeepStrictEqual(t.bbox, boxBefore, "laid out again with the real glyphs");
  const fresh = [...K.parseDoc(SHEET).items.values()].find((i) => i.kind === "text" && /あ/.test(K.str(i.node, 1) || ""));
  assert.deepStrictEqual(t.bbox, fresh.bbox, "the same box a fresh build gives");
  const plain = [...doc.items.values()].find((i) => i.kind === "text" && /AB/.test(K.str(i.node, 1) || ""));
  assert.strictEqual(plain.fontGen, undefined, "text of the base table is not marked");
});


// ---------------------------------------------------------------- ODB++ export: content panel, layers grid, refill
require(path.join(__dirname, "..", "dist", "fab.js"));
const F = globalThis.KiCadFab;
const { webPath } = require("./web-path");
const esbuild = require("esbuild");
const loadTs = (file) => { const out = esbuild.buildSync({ entryPoints: [webPath(file)], bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent" }); const mod = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require); return mod.exports; };
const OM = loadTs("editor/pcbdialogs/odbpp-model.ts");
const pcbText = fs.readFileSync(path.join(__dirname, "..", "..", "..", "demos", "pic_programmer", "pic_programmer.kicad_pcb"), "utf8");
const odbCtx = () => ({ doc: K.parseDoc(pcbText, "kicad_pcb"), setup: pcbText, projectName: "pic", date: new Date(2026, 0, 2, 3, 4, 5) });
const filesOf = (job) => new Map(job.files.map((f) => [f.path, f.text]));
const matrixNames = (files) => [...files.get("matrix/matrix").matchAll(/^ {4}NAME=(.*)$/gm)].map((m) => m[1]).filter((n) => n !== "pcb");
const S = F.odbSections;

test("odb sections: OdbDefaultSections, odbJobOptions, the section key and the Includes summary", () => {
  assert.strictEqual([...S.defaults("USERDEF")].sort().join(""), [..."KBCASUMPLRDOIEFGY"].sort().join(""));
  assert.strictEqual(F.odbSections.jobSections("USERDEF", null), null, "USERDEF with no key keeps the unfiltered matrix");
  assert.deepStrictEqual([...F.odbSections.jobSections("FABRICATION", null)].sort(), [..."SUMLROIYKEF"].sort());
  assert.deepStrictEqual([...F.odbSections.jobSections("FABRICATION", "OM")].sort(), ["M", "O"]);
  assert.strictEqual(S.keyForSelection("FABRICATION", S.defaults("FABRICATION")), "");
  assert.strictEqual(S.keyForSelection("STACKUP", new Set(["S", "A", "O"])), "ASO");
  assert.strictEqual(S.fromKey("OZ"), null);
  const api = { defaults: S.defaults, fromKey: S.fromKey, keyForSelection: S.keyForSelection, optional: F.ipc2581Sections.optional };
  assert.deepStrictEqual([...OM.odbResolvedSections(api, "TEST", "A")].sort(), ["A", "C"], "components bring their packages");
  assert.strictEqual(OM.odbIncludesSummary(new Set(["B", "C", "A", "K", "S", "U", "M", "P", "L"]), true), "Includes: BOM, footprints, components, padstacks, stackup, \nboard profile, solder mask, solder paste, silkscreen, \nboard metadata");
  const rows = OM.odbCustomizeRows(api, "STACKUP", S.defaults("STACKUP"), false);
  assert.deepStrictEqual(rows.slice(-2).map((r) => [r.label, r.odb, r.edit]), [["board metadata", "misc/metadata.xml", true], ["intentional shorts", "eda/shortf", false]]);
  assert.strictEqual(rows.find((r) => r.key === "O").edit, false, "a preset edits only its optional sections");
  assert.deepStrictEqual(OM.odbCustomizeResult(api, "STACKUP", rows.map((r) => ({ ...r }))), { key: null, boardMetadata: false });
});

test("odb export: sections, board metadata, anonymized nets and the MPN field change the job as PCB_IO_ODBPP's", () => {
  const all = filesOf(F.odb(odbCtx(), {}));
  assert.ok(all.has("misc/metadata.xml") && all.has("matrix/stackup.xml") && all.has("steps/pcb/netlists/cadnet/netlist"));
  const fab = F.odb(odbCtx(), { sections: F.odbSections.jobSections("STACKUP", null), boardMetadata: false });
  const files = filesOf(fab);
  assert.ok(!files.has("misc/metadata.xml"), "board metadata off");
  assert.ok(files.has("matrix/stackup.xml"));
  assert.ok(!files.has("steps/pcb/netlists/cadnet/netlist") && !fab.dirs.includes("steps/pcb/netlists/cadnet"), "no physical netlist in STACKUP");
  const names = matrixNames(files);
  assert.deepStrictEqual(names, ["top_layer", "dielectric_1", "bottom_layer"], "STACKUP: the copper and the dielectric");
  assert.ok(!names.some((n) => /^comp_|silk|mask|paste|drill|rout/.test(n)), names.join(","));
  assert.ok(!/^NET /m.test(files.get("steps/pcb/eda/data")) && !/^PKG /m.test(files.get("steps/pcb/eda/data")), "no nets or packages without A / G / C");
  // components only: packages are added with a warning
  const comp = F.odb(odbCtx(), { sections: new Set(["A", "O"]) });
  assert.ok(comp.warnings.includes("ODB++ package section added because components reference packages."));
  assert.ok(/^PKG /m.test(filesOf(comp).get("steps/pcb/eda/data")));
  // anonymized nets: NET_1… in net code order
  const anon = filesOf(F.odb(odbCtx(), { anonymizeNets: true })).get("steps/pcb/eda/data");
  assert.ok(/^NET NET_1 ;;$/m.test(anon) && !/^NET GND ;;$/m.test(anon));
  // the manufacturer P/N field names the part
  const ctx = odbCtx();
  const fp = [...ctx.doc.items.values()].find((it) => it.kind === "footprint");
  fp.node.push(["property", "MPN", "ABC 123", ["at", 0, 0], ["layer", "F.Fab"], ["hide", "yes"]]);
  const comps = [...filesOf(F.odb(ctx, { mpnField: "MPN" }))].filter(([p]) => /components$/.test(p)).map(([, t]) => t).join("");
  assert.ok(/ ABC_123[ ;]/.test(comps), "part name from the MPN field, whitespace made _");
});

test("odb layers grid: PreviewOdbMatrix rows, overrides harvested, and the overrides' effect on the matrix", () => {
  const preview = F.odbMatrix(odbCtx(), {});
  const fcu = preview.find((r) => r.layer === "F.Cu"), silk = preview.find((r) => r.layer === "F.SilkS");
  assert.ok(fcu && fcu.editable && silk && silk.editable);
  assert.ok(preview.some((r) => !r.editable && r.type === "COMPONENT"));
  const rows = OM.odbLayerGridRows(preview, [], (l) => l);
  const silkRow = rows[preview.indexOf(silk)];
  assert.strictEqual(silkRow.span, " REF " + fcu.name, "mask, paste and silk name the copper they reference");
  assert.strictEqual(rows.find((r) => r.type === "COMPONENT").layer, "(component)");
  const drill = rows.find((r) => r.type === "DRILL");
  assert.ok(/ – /.test(drill.span));
  // edits: leave B.SilkS out, rename F.SilkS, retype a copper layer, and a pasted type that is not a choice
  const bs = preview.findIndex((r) => r.layer === "B.SilkS"), fs2 = preview.indexOf(silk), bcu = preview.findIndex((r) => r.layer === "B.Cu");
  rows[bs].include = false; rows[fs2].name = "Top Legend"; rows[bcu].type = "POWER_GROUND"; rows[preview.indexOf(fcu)].type = "NOT_A_TYPE";
  const ov = OM.odbHarvestOverrides(preview, rows, [], F.odbSections.overridableTypes);
  assert.deepStrictEqual(ov.map((o) => [o.layer, o.include, o.odbName, o.odbType]).sort(), [["B.Cu", true, "", "POWER_GROUND"], ["B.SilkS", false, "", ""], ["F.SilkS", true, "Top Legend", ""]].sort());
  assert.strictEqual(OM.odbLayerGridRows(preview, ov, (l) => l)[fs2].name, "Top Legend");
  const files = filesOf(F.odb(odbCtx(), { layerOverrides: ov }));
  const mx = files.get("matrix/matrix");
  assert.ok(/NAME=top_legend\n/.test(mx), "GenLegalEntityName of the override");
  assert.ok(!mx.includes("NAME=" + preview[bs].name + "\n"), "excluded layer");
  assert.ok(new RegExp("TYPE=POWER_GROUND\\n    NAME=" + preview[bcu].name + "\\n").test(mx));
  assert.ok(files.has("steps/pcb/layers/top_legend/features"));
  // a name taken by another row keeps the automatic one
  const clash = F.odb(odbCtx(), { layerOverrides: [{ layer: "F.SilkS", include: true, odbName: preview[bcu].name, odbType: "" }] });
  assert.ok(clash.warnings.includes("ODB++ layer name override is empty or collides; using automatic name."));
});

test("odb output name: compression, variant suffix and packages per variant", () => {
  assert.strictEqual(OM.odbFileForCompression("/p/board-odb.zip", 2), "/p/board-odb.tgz");
  assert.strictEqual(OM.odbFileForCompression("/p/board-odb.zip", 0), "/p/board-odb/");
  assert.strictEqual(OM.odbFileForCompression("/p/board-odb/", 1), "/p/board-odb.zip");
  assert.strictEqual(OM.odbOutputNameError("board-odb/", 1), "The output file name conflicts with the selected compression format.");
  assert.strictEqual(OM.odbOutputNameError("", 1), "Output file name cannot be empty.");
  assert.strictEqual(OM.odbOutputNameError("a.tgz", 2), null);
  assert.strictEqual(OM.updateOdbVariantOutputPath("/p/board-odb.zip", false, true, false), "/p/board-odb-${VARIANT}.zip");
  assert.strictEqual(OM.updateOdbVariantOutputPath("/p/board-odb-${VARIANT}.zip", false, false, true), "/p/board-odb.zip");
  assert.strictEqual(OM.updateOdbVariantOutputPath("/p/board-odb/", true, true, false), "/p/board-odb-${VARIANT}/");
  assert.deepStrictEqual(OM.odbChosenVariants(4, ["A", "B"], []), [OM.DEFAULT_VARIANT_NAME, "A", "B"]);
  assert.deepStrictEqual(OM.odbChosenVariants(1, ["A", "B"], []), ["A"]);
  const legal = F.odbSections.variantNames(["Lite", "Pro:X"]);
  const r = OM.odbPackages({ variants: [OM.DEFAULT_VARIANT_NAME, "lite", "Pro:X"], boardVariants: ["Lite", "Pro:X"], currentVariant: "", rawPath: "/p/board-odb-${VARIANT}.zip", separate: true, productBase: "board", legalName: legal.legal, legalEntityName: F.odbSections.legalEntityName });
  assert.strictEqual(r.error, null);
  assert.deepStrictEqual(r.packages.map((p) => [p.variant, p.path, p.product]), [["", "/p/board-odb-default.zip", "board_default"], ["Lite", "/p/board-odb-Lite.zip", "board_lite"], ["Pro:X", "/p/board-odb-Pro_X.zip", "board_pro_x"]]);
  assert.strictEqual(OM.odbPackages({ variants: ["Nope"], boardVariants: ["Lite"], currentVariant: "", rawPath: "x.zip", separate: true, productBase: "b", legalName: legal.legal, legalEntityName: F.odbSections.legalEntityName }).error, "Unknown board variant 'Nope'.");
  const one = OM.odbPackages({ variants: [], boardVariants: ["Lite"], currentVariant: "Lite", rawPath: "/p/x-${VARIANT}.zip", separate: true, productBase: "b", legalName: legal.legal, legalEntityName: F.odbSections.legalEntityName });
  assert.deepStrictEqual(one.packages, [{ variant: "Lite", path: "/p/x-Lite.zip", product: "" }]);
});

test("odb variants: .variant_list, .current_variant and .comp_variant_list", () => {
  const text = pcbText.replace(/\(setup/, '(variants (variant (name "Lite")) (variant (name "Full")))\n  (setup');
  const ctx = { doc: K.parseDoc(text, "kicad_pcb"), setup: text, projectName: "pic", date: new Date(2026, 0, 2), variant: "Lite" };
  assert.deepStrictEqual(F.boardVariantList(ctx), ["Lite", "Full"], "the board file's order");
  const fp = [...ctx.doc.items.values()].find((it) => it.kind === "footprint");
  fp.node.push(["variant", ["name", "Lite"], ["dnp", "yes"]]);
  const files = filesOf(F.odb(ctx, {}));
  assert.strictEqual(files.get("misc/attrlist"), "UNITS=MM\n.variant_list=lite:full\n");
  assert.ok(/\.current_variant=lite\n/.test(files.get("steps/pcb/attrlist")));
  const comps = [...files].filter(([p]) => /components$/.test(p)).map(([, t]) => t).join("");
  assert.ok(/@\d+ \.comp_variant_list/.test(comps));
  assert.ok(/&\d+ full\n/.test(comps) && /&\d+ lite:full\n/.test(comps));
});

// ---------------------------------------------------------------- symbol library save order (sch_io_kicad_sexpr_lib_cache.cpp Save)
const SM = loadTs("symedit/model.ts");
test("symbol save order: inheritance depth through the whole directory library, then name as wxString operator<", () => {
  const sym = (name, ext) => `(symbol "${name}"${ext ? ` (extends "${ext}")` : ""} (property "Reference" "U" (at 0 0 0) (effects (font (size 1.27 1.27)))))`;
  const file = SM.parseLibrary(`(kicad_symbol_lib (version 20241209) (generator "kicad_symbol_editor") ${sym("A_child", "Z_base")} ${sym("B_root")} ${sym("C_grand", "A_child")})`);
  const other = SM.parseLibrary(`(kicad_symbol_lib (version 20241209) (generator "kicad_symbol_editor") ${sym("Z_base")})`);
  const whole = new Map([...file.symbols, ...other.symbols]);
  // alone the file sees A_child as a root; with the library its parent Z_base (another file) counts
  assert.deepStrictEqual(SM.saveOrder(file), ["A_child", "B_root", "C_grand"]);
  assert.deepStrictEqual(SM.saveOrder(file, (n) => whole.get(n)), ["B_root", "A_child", "C_grand"]);
  const text = SM.serializeLibrary(file, (n) => whole.get(n));
  assert.ok(text.indexOf('"B_root"') < text.indexOf('"A_child"') && text.indexOf('"A_child"') < text.indexOf('"C_grand"'));
  // a cycle stops the chain as GetInheritanceDepth's visited set does
  const cyc = SM.parseLibrary(`(kicad_symbol_lib (version 20241209) ${sym("P", "Q")} ${sym("Q", "P")} ${sym("R")})`);
  assert.deepStrictEqual(SM.saveOrder(cyc), ["R", "P", "Q"]);
  // code points, not UTF-16 units: U+10000 sorts after U+FFFF
  assert.ok(SM.wxStringLess("\u{10000}", "￿") > 0 && "\u{10000}" < "￿");
});

// ---------------------------------------------------------------- TransformOvalToPolygon's vertex order (BooleanIntersection)
test("oval pad outline: the stadium comes back from Clipper2's intersection with the segment box, in Clipper's vertex order", () => {
  require(path.join(__dirname, "..", "pcb-tools.js")); const T = globalThis.PcbTools;
  const ov = T.fpPads.padOutline(["pad", "1", "thru_hole", "oval", ["at", 0, 0], ["size", 3, 1], ["drill", 0.5], ["layers", "*.Cu"]]);
  const iu = ov.map(([x, y]) => [Math.round(x * 1e6), Math.round(y * 1e6)]);
  // the ring as built before the clamp starts at ( seg_len, radius ) relative to the left arc centre: ( 1, 0.5 ) here
  const k = iu.findIndex(([x, y]) => x === 1e6 && y === 5e5);
  assert.ok(k > 0, "the construction's first corner is not where the ring starts any more");
  // the same intersection run here through Clipper2 (clipper2-ts) on the construction order gives that start
  const { Clipper64, PolyTree64, ClipType, FillRule } = require("clipper2-ts");
  const built = iu.slice(k).concat(iu.slice(0, k)).map(([x, y]) => [x + 1e6, y]);   // the +X frame of TransformOvalToPolygon: left arc centre at 0
  const area = (pts) => { let a = 0; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]); return -a * 0.5; };
  const ccw = (pts) => (area(pts) >= 0 ? pts : pts.slice().reverse()).map(([x, y]) => ({ x, y, z: 0 }));
  const box = [[-5e5 - 2, 5e5], [-5e5 - 2, -5e5], [5e5 + 2e6 + 2, -5e5], [5e5 + 2e6 + 2, 5e5]];
  const c = new Clipper64(); c.addSubject([ccw(built)]); c.addClip([ccw(box)]); const tree = new PolyTree64(); c.execute(ClipType.Intersection, FillRule.NonZero, tree);
  const ring = tree.child(0).polygon.map((p) => [p.x - 1e6, p.y]);
  assert.deepStrictEqual(iu, ring);
});

// ---------------------------------------------------------------- GetLabelOrientationForPoint's visit order
test("label auto-rotate: the last applicable item of Items().Overlapping wins, so the visit order is an input", () => {
  require(path.join(__dirname, "..", "sch-tools.js")); const SCH = globalThis.CollabTools.sch._;
  const sheet = `(kicad_sch (version 20250114) (generator "eeschema") (uuid "r") (paper "A4")
    (wire (pts (xy 50.8 50.8) (xy 76.2 50.8)) (stroke (width 0) (type default)) (uuid "wh"))
    (wire (pts (xy 76.2 50.8) (xy 76.2 76.2)) (stroke (width 0) (type default)) (uuid "wv")))`;
  const doc = K.parseDoc(sheet);
  const wh = doc.items.get("wh"), wv = doc.items.get("wv");
  assert.ok(wh && wv);
  // at the corner: the horizontal wire's end says RIGHT (2), the vertical wire's start UP (1)
  const a = SCH.labelOrientationForPoint(doc, [76.2, 50.8], 0, undefined, [wh, wv]);
  const b = SCH.labelOrientationForPoint(doc, [76.2, 50.8], 0, undefined, [wv, wh]);
  assert.notStrictEqual(a, b, "the order changes the spin");
  assert.strictEqual(a, SCH.labelOrientationForPoint(doc, [76.2, 50.8], 0, undefined, [wv]));
  assert.strictEqual(b, SCH.labelOrientationForPoint(doc, [76.2, 50.8], 0, undefined, [wh]));
  // a registered R-tree walk is what the label follows when no list is given
  SCH.setOverlappingItems(() => [wv, wh]);
  assert.strictEqual(SCH.labelOrientationForPoint(doc, [76.2, 50.8], 0), b);
  SCH.setOverlappingItems(null);
  assert.strictEqual(SCH.labelOrientationForPoint(doc, [76.2, 50.8], 0), a, "document order without one");
});

console.log(`audit-a2: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
