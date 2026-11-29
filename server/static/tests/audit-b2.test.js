// audit-b2.test.js — the last items of the round-4 audit (b): the VRML exporter's GLU triangulation and its two file
// layouts, the outline font's fake bold, KIBIS's KU/KD from waveforms, the 3D viewer's per-layer geometry.
// Run: node server/static/tests/audit-b2.test.js  (`npm run build` must have produced static/kicad-canvas.js and static/dist/fab.js)
"use strict";
const assert = require("assert");
const path = require("path");
const { webPath } = require("./web-path");
const esbuild = require("esbuild");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "dist", "fab.js"));
const K = globalThis.KiCadCanvas, F = globalThis.KiCadFab;
/** A module of web/domains/pcb bundled for node. */
function load(...file) {
  const out = esbuild.buildSync({ entryPoints: [webPath(...file)], bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent" });
  const m = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(m, m.exports, require); return m.exports;
}

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok  ", name); } catch (e) { failed++; console.error("FAIL", name + ":", e.stack || e.message); } }

// ------------------------------------------------------------------ 1. VRML: GLU tessellation and the two layouts

const glu = load("fab", "glu-tess.ts");
const vrml = load("fab", "vrml.ts");
/** Run the tessellator over contours (vertex ids in input order) and record its callbacks. */
function tessRun(contours, winding, boundary) {
  const t = glu.gluNewTess(); const out = [];
  t.gluTessCallback(glu.GLU.GLU_TESS_BEGIN_DATA, (c) => out.push("B" + c));
  t.gluTessCallback(glu.GLU.GLU_TESS_VERTEX_DATA, (v) => out.push(String(v.id)));
  t.gluTessCallback(glu.GLU.GLU_TESS_END_DATA, () => out.push("e"));
  t.gluTessCallback(glu.GLU.GLU_TESS_COMBINE_DATA, (c, d) => ({ id: "x" + d.filter(Boolean).map((q) => q.id).join("/"), x: c[0], y: c[1] }));
  t.gluTessProperty(glu.GLU.GLU_TESS_WINDING_RULE, winding); t.gluTessProperty(glu.GLU.GLU_TESS_BOUNDARY_ONLY, boundary); t.gluTessNormal(0, 0, 1);
  t.gluTessBeginPolygon(null); let id = 0; const pts = [];
  for (const c of contours) { t.gluTessBeginContour(); for (const p of c) { const v = { id: id++, x: p[0], y: p[1] }; pts.push(v); t.gluTessVertex([p[0], p[1], 0], v); } t.gluTessEndContour(); }
  t.gluTessEndPolygon(); return { calls: out.join(" "), pts };
}
const POS = 100132;

test("GLU: a single convex contour takes __gl_renderCache's path: one fan, or one line loop for the boundary", () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]];
  assert.strictEqual(tessRun([sq], POS, false).calls, "B6 0 1 2 3 e");
  assert.strictEqual(tessRun([sq], POS, true).calls, "B2 0 1 2 3 e");
  // a triangle is GL_TRIANGLES; a clockwise contour under GLU_TESS_WINDING_POSITIVE is outside, so nothing at all
  assert.strictEqual(tessRun([[[0, 0], [1, 0], [0, 1]]], POS, false).calls, "B4 0 1 2 e");
  assert.strictEqual(tessRun([sq.slice().reverse()], POS, false).calls, "");
  // concave but every fan triangle from the first corner turns the same way: still the cache's fan
  assert.strictEqual(tessRun([[[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]]], POS, false).calls, "B6 0 1 2 3 4 5 e");
});
test("GLU: the sweep's triangles come as render.c's maximal strips and fans, the rest in one GL_TRIANGLES batch", () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]], hole = [[3, 3], [3, 7], [7, 7], [7, 3]];
  const r = tessRun([sq, hole], POS, false);
  // a ring of eight corners is eight triangles: a strip of seven (RenderMaximumFaceGroup's longest) and one left over
  assert.strictEqual(r.calls, "B5 0 4 3 5 2 6 1 7 4 e B4 4 0 1 e");
  // every triangle CCW about +Z, as a GL strip reads them (odd ones reversed)
  const tris = []; for (const prim of r.calls.split(" e").map((s) => s.trim()).filter(Boolean)) {
    const [cmd, ...ids] = prim.split(" "); const v = ids.map((i) => r.pts[+i]);
    if (cmd === "B5") for (let i = 2; i < v.length; i++) tris.push(i % 2 ? [v[i - 1], v[i - 2], v[i]] : [v[i - 2], v[i - 1], v[i]]);
    else for (let i = 2; i < v.length; i += 3) tris.push([v[i - 2], v[i - 1], v[i]]);
  }
  assert.strictEqual(tris.length, 8);
  for (const [a, b, c] of tris) assert.ok((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) > 0);
  // the boundary pass: the outer loop and the hole loop, as the faces of the mesh list them (MakeEdge and KillEdge
  // taking the first half of an edge pair, as SGI's pointer test does: outline first, as in KiCad's own files, see
  // vrml-ref.test.js)
  assert.strictEqual(tessRun([sq, hole], POS, true).calls, "B2 1 2 3 0 e B2 6 7 4 5 e");
  // more than TESS_MAX_CACHE (100) corners leave the cache for the sweep, even convex
  const circ = []; for (let i = 0; i < 101; i++) circ.push([Math.cos(i * 2 * Math.PI / 101), Math.sin(i * 2 * Math.PI / 101)]);
  assert.ok(!/^B6 /.test(tessRun([circ], POS, false).calls));
  const c100 = circ.slice(0, 100); assert.ok(/^B6 0 1 2 /.test(tessRun([c100], POS, false).calls));
});
test("GLU: crossing contours call the combine callback with the two edges' four corners", () => {
  const a = [[0, 0], [4, 0], [4, 4], [0, 4]], b = [[2, 2], [6, 2], [6, 6], [2, 6]];
  const r = tessRun([a, b], POS, true);
  assert.ok(/x\d\/\d\/\d\/\d/.test(r.calls), r.calls);
});
test("numbers as glibc prints them: an exact tie rounds to even", () => {
  assert.strictEqual(vrml.cFixed(0.0078125, 6), "0.007812");     // 2^-7, a tie at six places
  assert.strictEqual(vrml.cFixed(0.0234375, 6), "0.023438");
  assert.strictEqual(vrml.cFixed(-0, 6), "-0.000000");
  assert.strictEqual(vrml.cFixed(-1e-9, 6), "-0.000000");
  assert.strictEqual(vrml.gfmt(2.5, 1), "2"); assert.strictEqual(vrml.gfmt(3.5, 1), "4");
  assert.strictEqual(vrml.gfmt(0.00001, 6), "1e-05"); assert.strictEqual(vrml.gfmt(123456789, 6), "1.23457e+08");
  assert.strictEqual(vrml.gfmt(9.9999996, 6), "10"); assert.strictEqual(vrml.gfmt(0.1 + 0.2, 6), "0.3");
});

const RECT = (extra) => `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (paper "A4")
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (13 "F.Paste" user) (15 "B.Paste" user) (5 "F.SilkS" user) (7 "B.SilkS" user) (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user))
 (gr_rect (start 0 0) (end 10 5) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge")) ${extra || ""})`;
const OPT = { unit: 1, separateModels: true, relativePaths: true, subdir: "shapes3D", xref: 0, yref: 0, includeUnspecified: true, includeDnp: true, fileName: "/out/b.wrl" };
const vrmlOf = (text, o) => F.writeVrml({ doc: K.parseDoc(text, "kicad_pcb"), setup: text, projectName: "t" }, Object.assign({}, OPT, o || {}), () => null);
const shapeIdx = (text, k) => text.split("coordIndex [\n")[k + 1].split("\n            ]")[0];
const shapePts = (text, k) => text.split("point [\n")[k + 1].split("\n              ]")[0];

test("VRML: the board body of a plain rectangle is VRML_LAYER's: the cache's fan, its bottom, then the walls four triangles to a line", () => {
  const out = vrmlOf(RECT());
  assert.strictEqual(shapeIdx(out.text, 0), "0, 1, 2, -1, 0, 2, 3, -1, 5, 4, 6, -1, 6, 4, 7, -1,\n1, 0, 5, -1, 5, 0, 4, -1, 2, 1, 6, -1, 6, 1, 5, -1,\n3, 2, 7, -1, 7, 2, 6, -1, 0, 3, 4, -1, 4, 3, 7, -1");
  // Write3DVertices: two points to a line, top then bottom, in 0.1 inch; the corners run anticlockwise (EnsureWinding)
  const lines = shapePts(out.text, 0).split("\n");
  assert.strictEqual(lines.length, 4);
  const p = lines.join(", ").split(", ").map((s) => s.split(" ").map(Number));
  let a = 0; for (let i = 0; i < 4; i++) { const q = p[(i + 1) % 4]; a += p[i][0] * q[1] - q[0] * p[i][1]; } assert.ok(a > 0);
  assert.ok(Math.abs(p[0][2] - (0.8 - 0.0125) / 2.54) < 1e-6 && Math.abs(p[4][2] + (0.8 - 0.0125) / 2.54) < 1e-6);
  // empty layers still get write_triangle_bag's shape, with nothing in it
  assert.strictEqual(out.text.split("point [\n").length - 1, 10);
  assert.strictEqual(shapePts(out.text, 1), "");
});
test("VRML: a pad hole is ExportVrmlPadHole's circle (GetArcToSegmentCount of a truncated radius: 8, so 16 corners) and a via's its own", () => {
  const pad = `(footprint "X:H" (layer "F.Cu") (uuid "f") (at 3 2.5) (attr through_hole)
    (pad "" np_thru_hole circle (at 0 0) (size 1 1) (drill 1) (layers "*.Cu" "*.Mask") (uuid "p")))`;
  const out = vrmlOf(RECT(pad));
  const n = shapePts(out.text, 0).split(/,\s*/).length / 2;     // top corners
  assert.strictEqual(n, 4 + 16);
  const via = vrmlOf(RECT(`(via (at 7 2.5) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 0) (uuid "v"))`));
  // GetArcToSegmentCount( 400000, 1969, 360 ) at the 0.1 inch scale: 32 segments, so SetArcParams( 64, 2πr/32, … ) and 32 corners
  const nv = shapePts(via.text, 0).split(/,\s*/).length / 2;
  assert.strictEqual(nv, 4 + 32);
  // the barrel (shape 7, GLU_TESS_WINDING_NEGATIVE over the plated holes alone) has walls only
  assert.strictEqual(shapeIdx(via.text, 7).split("-1").length - 1, 2 * 32);
});
test("VRML: Inline names the copied model by its folder (relative) or by its full path, the folder taken from the output file's", () => {
  const fp = `(footprint "R:R" (layer "F.Cu") (uuid "f") (at 5 2.5) (attr smd) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (uuid "p"))
    (model "\${KICAD10_3DMODEL_DIR}/R.3dshapes/R_0603.step" (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0))))`;
  const mesh = { pos: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), nrm: new Float32Array(9), col: new Float32Array([0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]), idx: new Uint32Array([0, 1, 2]) };
  const run = (o) => F.writeVrml({ doc: K.parseDoc(RECT(fp), "kicad_pcb"), setup: RECT(fp), projectName: "t" }, Object.assign({}, OPT, o), () => mesh);
  assert.ok(run({ relativePaths: true }).text.includes('url "shapes3D/R_0603.wrl"'));
  assert.ok(run({ relativePaths: false }).text.includes('url "/out/shapes3D/R_0603.wrl"'));
  assert.ok(run({ relativePaths: false, subdir: "/abs/m/" }).text.includes('url "/abs/m/R_0603.wrl"'));
  // the model file is S3D::WriteVRML's: DEF names from 1, 0.1 inch coordinates, the STEP plugin's material
  const file = run({}).models[0].text;
  assert.ok(file.startsWith("#VRML V2.0 utf8\nDEF TXFM_1 Transform {\n  center 0 0 0\n  rotation 0 0 1 0\n  scale 1 1 1\n"), file.slice(0, 120));
  assert.ok(file.includes(" appearance DEF APP_1 Appearance {\n  material Material {\n   ambientIntensity 0.2\n   diffuseColor 0.5 0.5 0.5\n   emissiveColor 0 0 0\n   shininess 0.1\n   specularColor 0.12 0.12 0.12\n   transparency 0\n} }\n"), file);
  assert.ok(file.includes("  coord DEF COORD_1 Coordinate { point [\n  0 0 0,0.39370079 0 0,\n  0 0.39370079 0] }\n coordIndex [\n  0,1,2,-1]\n  normalPerVertex TRUE\n"), file);
});

// ------------------------------------------------------------------ 2. outline font: FreeType's fake bold

const of = load("fab", "outline-font.ts");
test("FT_Vector_NormLen: 16.16 unit vector and the length, in the C's integer steps", () => {
  const v = { x: 300, y: 400 }; const l = of.vectorNormLen(v);
  assert.strictEqual(l, 500);
  assert.ok(Math.abs(v.x - 0.6 * 65536) <= 2 && Math.abs(v.y - 0.8 * 65536) <= 2, JSON.stringify(v));
  const w = { x: -7, y: 0 }; assert.strictEqual(of.vectorNormLen(w), 7); assert.deepStrictEqual(w, { x: -65536, y: 0 });
  const big = { x: 100000, y: -100000 }; assert.ok(Math.abs(of.vectorNormLen(big) - 141421) <= 1);
});
test("FT_Outline_EmboldenXY( 64, 64 ): a square grows 32 each side and keeps its lower left corner", () => {
  // a TrueType (clockwise, y up) square of 1000 26.6 units
  const o = { x: [0, 0, 1000, 1000], y: [0, 1000, 1000, 0], tags: [1, 1, 1, 1], contours: [3] };
  of.outlineEmboldenXY(o, 64, 64);
  assert.deepStrictEqual([o.x, o.y], [[0, 0, 1064, 1064], [0, 1064, 1064, 0]]);
  // a PostScript (counter-clockwise) square the same
  const p = { x: [0, 1000, 1000, 0], y: [0, 0, 1000, 1000], tags: [1, 1, 1, 1], contours: [3] };
  of.outlineEmboldenXY(p, 64, 64);
  assert.deepStrictEqual([p.x, p.y], [[0, 1064, 1064, 0], [0, 0, 1064, 1064]]);
  // a hole (the other winding) shrinks: its edges move with the ink
  const h = { x: [0, 0, 1000, 1000, 200, 800, 800, 200], y: [0, 1000, 1000, 0, 200, 200, 800, 800], tags: [1, 1, 1, 1, 1, 1, 1, 1], contours: [3, 7] };
  of.outlineEmboldenXY(h, 64, 64);
  assert.deepStrictEqual([h.x.slice(4), h.y.slice(4)], [[264, 800, 800, 264], [264, 264, 800, 800]]);
});
test("outline font: a bold asked of a regular-only file is FT_Outline_Embolden( 1 << 6 ) on its outlines", () => {
  const fs = require("fs"), file = path.join(__dirname, "..", "..", "..", "qa", "resources", "fonts", "NotoSans-Regular.ttf");
  if (!fs.existsSync(file)) { console.log("  skip (no font file)"); return; }
  const raw = fs.readFileSync(file), data = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length);
  K.fontChanged(); K.setFontData("Noto Sans", false, false, { data, bold: false, italic: false });
  const T = (bold) => F.outlineText({ face: "Noto Sans", bold, italic: false, text: "H", x: 0, y: 0, rot: 0, size: 2, sizeX: 2, h: "left", v: "bottom", mirror: false });
  const box = (o) => { const pts = o.polys.flat(); return [Math.min(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[1]))]; };
  const r = box(T(false)), b = box(T(true));
  // 64 26.6 units = 4 scaler units, at 2 mm × 1.4 per 1433 scaler units
  const grow = 4 * 2 * 1.4 / 1433;
  assert.ok(Math.abs(b[0] - r[0]) < 1e-5, "the left edge stays: " + (b[0] - r[0]));
  assert.ok(Math.abs((b[1] - b[0]) - (r[1] - r[0]) - grow) < 2e-5, `${(b[1] - b[0]) - (r[1] - r[0])} vs ${grow}`);
  assert.ok(Math.abs((b[3] - b[2]) - (r[3] - r[2]) - grow) < 2e-5, `${(b[3] - b[2]) - (r[3] - r[2])} vs ${grow}`);
  // the advance is HarfBuzz's, the same for both
  assert.deepStrictEqual(T(true).polys.length, T(false).polys.length);
  // the canvas draws it with a stroke one FreeType pixel wide
  assert.strictEqual(K.faceMetrics("Noto Sans", true, false).fakeBold, true);
  assert.strictEqual(K.faceMetrics("Noto Sans", false, false).fakeBold, false);
});

// ------------------------------------------------------------------ 2b. outline font: FreeType's hinting (freetype.wasm)

// static/tests/fixtures/freetype-hinted.json: the system libfreetype (scripts/freetype-wasm/make-reference.sh, reference.c
// loading glyphs as OUTLINE_FONT::LoadGlyphContours does) on the repository's TrueType and CFF fonts, at the face size
// 1433 and the subscript size 917 at 1152 dpi, upright and with the 12 degree fake-italic transform
{
  const fs = require("fs");
  const wasm = path.join(__dirname, "..", "..", "vendor", "freetype", "freetype.wasm");
  const REF = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "freetype-hinted.json"), "utf8"));
  const root = path.join(__dirname, "..", "..", "..");
  const bytes = {}; const fontBytes = (f) => bytes[f] || (bytes[f] = (() => { const raw = fs.readFileSync(path.join(root, f)); return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length); })());
  const ft = load("fab", "freetype.ts");
  test("freetype.wasm: every glyph's hinted outline and advance is the system libfreetype's, point for point", () => {
    assert.ok(ft.loadHinter(fs.readFileSync(wasm)), "freetype.wasm compiles and instantiates");
    let n = 0; const fonts = new Set();
    for (const r of REF) {
      fonts.add(r.font);
      for (const g of r.glyphs) {
        const data = fontBytes(r.font), what = `${r.font} U+${g.code.toString(16)} at ${r.size}${r.slant ? " slanted" : ""}`;
        assert.strictEqual(ft.hintedCharIndex(data, g.code), g.index, what + ": FT_Get_Char_Index");
        const h = ft.hintedGlyph(data, g.index, r.size, !!r.slant);
        assert.ok(h && h !== "error", what + ": loads");
        assert.deepStrictEqual({ x: h.x, y: h.y, tags: h.tags, contours: h.contours }, { x: g.x, y: g.y, tags: g.tags, contours: g.contours }, what);
        assert.strictEqual(h.advanceX, g.advance, what + ": advance"); assert.strictEqual(h.linearHoriAdvance, g.linear, what + ": linearHoriAdvance");
        n++;
      }
    }
    assert.ok(n >= 256 && fonts.size === 4, `${n} glyphs in ${fonts.size} fonts`);
  });
  test("freetype.wasm: a file FreeType does not open is refused (null), not a trap, and the module goes on", () => {
    const junk = new Uint8Array(4096).fill(7).buffer;
    assert.strictEqual(ft.hintedGlyph(junk, 3, 1433, false), null);
    const r = REF[0], g = r.glyphs[0];
    const h = ft.hintedGlyph(fontBytes(r.font), g.index, r.size, !!r.slant);
    assert.deepStrictEqual(h.x, g.x);
  });
  test("outline font: text is set from FreeType's hinted outlines once freetype.wasm is loaded (LoadGlyphContours)", () => {
    const r = REF.find((q) => /SourceSansPro-Regular/.test(q.font) && q.size === 1433 && !q.slant), B = r.glyphs.find((q) => q.code === 66);
    K.fontChanged(); K.setFontData("Source Sans Pro", false, false, { data: fontBytes(r.font), bold: false, italic: false });
    const T = () => F.outlineText({ face: "Source Sans Pro", bold: false, italic: false, text: "B", x: 0, y: 0, rot: 0, size: 2, sizeX: 2, h: "left", v: "bottom", mirror: false });
    const span = (o) => { const ys = o.polys.flat().map((p) => p[1]), xs = o.polys.flat().map((p) => p[0]); return [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)]; };
    const k = 2 * 1.4 / 1433 / 16;   // 26.6 at the face size to mm at a 2 mm text
    const want = [(Math.max(...B.x) - Math.min(...B.x)) * k, (Math.max(...B.y) - Math.min(...B.y)) * k];
    const plain = span(T());
    assert.ok(Math.abs(plain[1] - want[1]) > 1e-4, "unhinted (opentype.js) before the module is loaded: " + plain[1] + " vs " + want[1]);
    assert.ok(!F.hinterReady() && F.loadHinter(fs.readFileSync(wasm)) && F.hinterReady());
    const hinted = span(T());   // the text is in whole nanometres
    assert.ok(Math.abs(hinted[0] - want[0]) < 2e-6 && Math.abs(hinted[1] - want[1]) < 2e-6, JSON.stringify({ hinted, want }));
  });
}

// ------------------------------------------------------------------ 3. KIBIS: KU / KD from the waveforms through ngspice

const kibis = load("sim", "kibis.ts");
const asyncTests = [];
const testAsync = (name, fn) => asyncTests.push([name, fn]);
const IBS = `[IBIS Ver] 5.1
[File Name] t.ibs
[Component] C1
[Manufacturer] KiCad
[Package]
R_pkg 1m 1m 1m
L_pkg 1n 1n 1n
C_pkg 1p 1p 1p
[Pin] signal_name model_name
1 OUT DRV
[Model] DRV
Model_type Output
C_comp 1p 1p 1p
[Voltage Range] 2 2 2
[Pulldown]
-2 -0.02
0 0
2 0.02
[Pullup]
-2 0.02
0 0
2 -0.02
[Ramp]
dV/dt_r 1.2/1n 1.2/1n 1.2/1n
dV/dt_f 1.2/1n 1.2/1n 1.2/1n
[Rising Waveform]
R_fixture = 50
V_fixture = 0
0 0
1n 1
2n 2
[Falling Waveform]
R_fixture = 50
V_fixture = 0
0 2
1n 1
2n 0
[End]
`;
const kParams = { supply: 0, rpin: 0, lpin: 0, cpin: 0, ccomp: 0 };
/** The deck kibisSubckt hands to ngspice (thrown as KibisPending when nothing has run it). */
function deckOf(file, comp, pin, model, wave, diff = false) {
  const kp = kibis.findKibisPin(kibis.parseKibis(file), comp, pin, model); assert.strictEqual(typeof kp, "object", String(kp));
  try { kibis.kibisSubckt(kp, "X.C", kParams, "driver", wave, diff, () => undefined, () => undefined); } catch (e) { if (e instanceof kibis.KibisPending) return e.deck; throw e; }
  assert.fail("no deck");
}
test("KIBIS: the waveforms and their fixtures read, paired by fixture (KIBIS_MODEL::waveformPairs)", () => {
  const fs = require("fs"), f = kibis.parseKibis(fs.readFileSync(path.join(__dirname, "..", "..", "..", "qa", "data", "eeschema", "ibis_v5_1.ibs"), "utf8"));
  const ac = f.models.find((m) => m.name === "AC40");
  assert.strictEqual(ac.rising.length, 2); assert.strictEqual(ac.falling.length, 2);
  assert.deepStrictEqual(ac.rising[1].table.map((e) => e.t), [0, 1.001e-9, 2e-9, 2.491e-9, 10e-9], "the [Composite Current] rows after the table are not the waveform's");
  assert.deepStrictEqual([ac.rising[1].R_fixture, ac.rising[1].V_fixture, ac.rising[1].V_fixture_min, ac.rising[1].V_fixture_max], [50, 1.35, 1.28, 1.42]);
  const pairs = kibis.waveformPairs(ac);
  assert.strictEqual(pairs.length, 2); assert.ok(pairs[0][0] === ac.rising[0] && pairs[0][1] === ac.falling[0] && pairs[1][0] === ac.rising[1] && pairs[1][1] === ac.falling[1]);
});
test("KIBIS: getKuKdOneWaveform's deck: generateSquareWave's stimuli, the fixture, the KU solve and the control block", () => {
  const deck = deckOf(IBS, "C1", "1", "DRV", { kind: "rect", ton: 10e-9, toff: 10e-9, delay: 0, cycles: 1 });
  const want = "*THIS IS NOT A VALID SPICE MODEL.\n*This part is intended to be executed by Kibis internally.\n*You should not be able to read this.\n\n"
    + ".SUBCKT DRIVER0 POWER GND PIN \nVdummy 2 PIN 0\n\nCCPOMP 2 GND 1.000000e-12\n"
    + "Vstimuli0 stimuli0 GND pwl ( \n+0.000000e+00 0.000000e+00\n+1.000000e-09 1.000000e+00\n+2.000000e-09 2.000000e+00\n+)\n"
    + "Vstimuli1 stimuli1 GND pwl ( \n+0 0 9.000000e-09 0\n+1.000000e-08 0.000000e+00\n+1.100000e-08 -1.000000e+00\n+1.200000e-08 -2.000000e+00\n+)\n"
    + "bin DIE0 GND v=( v( stimuli0 ) +\n+ v( stimuli1 ) +\n+0.000000e+00)\n";
  assert.ok(deck.startsWith(want), deck.slice(0, want.length + 40));
  assert.ok(deck.includes("a3 %vd(DIE0 PD_GND0) %id(DIE0 PD_GND0) PD0\n"), "addDie: the pulldown straight on the die");
  assert.ok(deck.includes("a4 %vd(PU_PWR0 DIE0) %id(PU_PWR0 DIE0) PU0\n"));
  const rest = "\n.ENDS DRIVER\n\n\n x1 3 0 1 DRIVER0 \nVCC 3 0 2.000000e+00\nLfixture 1 4 0.000000e+00\nRfixture 4 5 5.000000e+01\nCfixture 4 0 0.000000e+00\nVfixture 5 0 0.000000e+00\n"
    + "VmeasIout x1.DIE0 x1.2 0\nVmeasPD 0 x1.PD_GND0 0\nVmeasPU x1.PU_PWR0 3 0\nVmeasPC x1.PC_PWR0 3 0\nVmeasGC 0 x1.GC_GND0 0\n"
    + "Bku KU 0 v=( (i(VmeasIout)-i(VmeasPC)-i(VmeasGC)-i(VmeasPD) )/(i(VmeasPU)-i(VmeasPD)))\nBkd KD 0 v=(1-v(KU))\n"
    + ".tran 0.1n 2.000000e-08\n.control run \nset filetype=ascii\nrun \nwrite '/ibis/temp_output.spice' v(KU) v(KD)\nquit\n.endc \n.end \n";
  assert.ok(deck.endsWith(rest), deck.slice(-rest.length - 40));
});
test("KIBIS: getKuKdTwoWaveforms' deck for two fixtures; stuck high takes the falling waveform's first level", () => {
  const fs = require("fs"), text = fs.readFileSync(path.join(__dirname, "..", "..", "..", "qa", "data", "eeschema", "ibis_v5_1.ibs"), "utf8");
  const deck = deckOf(text, "Virtual", "B1", "AC40", { kind: "stuck_high" });
  assert.ok(deck.includes(".SUBCKT DRIVER0 POWER GND PIN \n") && deck.includes(".SUBCKT DRIVER1 POWER GND PIN \n"));
  assert.ok(deck.includes("Vsig DIE0 GND 7.710000e-01\n"), "the first falling waveform starts at 0.771 V");
  assert.ok(deck.includes("\n x2 3 0 7 DRIVER1 \nLfixture1 7 8 0.000000e+00\nRfixture1 8 9 5.000000e+01\nCfixture1 8 0 0.000000e+00\nVfixture1 9 0 1.350000e+00\n"));
  assert.ok(deck.includes("Bkd KD 0 v=(  ( i(VmeasPU1) * ( i(VmeasIout0) + i(VmeasPC0) + i(VmeasGC0) ) - i(VmeasPU0) * ( i(VmeasIout1) + i(VmeasPC1) + i(VmeasGC1) )  )/ ( i(VmeasPD1) * i(VmeasPU0) - i(VmeasPD0) * i(VmeasPU1)  ) )\n"));
  assert.ok(deck.endsWith(".tran 0.5 1 \n.control run \nset filetype=ascii\nrun \nplot v(KU) v(KD)\nwrite '/ibis/temp_output.spice' v(KU) v(KD)\nquit\n.endc \n.end \n"));
});
test("KIBIS: getKuKdFromFile reads time, KU, KD past 'Values:'; the driver writes them as its pwl sources", () => {
  const file = "Title: x\nNo. Variables: 3\nValues:\n 0\t0.000000000000000e+00\n\t1.000000000000000e+00\n\t0.000000000000000e+00\n\n 1\t1.000000000000000e-09\n\t2.500000000000000e-01\n\t7.500000000000000e-01\n\n";
  const r = kibis.kuKdFromFile(file, () => undefined);
  assert.deepStrictEqual(r, { t: [0, 1e-9], ku: [1, 0.25], kd: [0, 0.75] });
  const said = []; kibis.kuKdFromFile("no tag\n", (m, s) => said.push(s + ":" + m)); assert.deepStrictEqual(said, ["error:Missing 'Values:' tag in temporary file"]);
  const kp = kibis.findKibisPin(kibis.parseKibis(IBS), "C1", "1", "DRV"), msgs = [];
  const sub = kibis.kibisSubckt(kp, "X.C", kParams, "driver", { kind: "rect", ton: 10e-9, toff: 10e-9, delay: 0, cycles: 1 }, false, (m, s) => msgs.push(s + ":" + m), () => file);
  assert.ok(sub.includes("Vku KU GND pwl ( 0.000000e+00 1.000000e+00 1.000000e-09 2.500000e-01 ) \nVkd KD GND pwl ( 0.000000e+00 0.000000e+00 1.000000e-09 7.500000e-01 ) \n"), sub);
  assert.deepStrictEqual(msgs, ["warning:Model has only one waveform pair, reduced accuracy", "warning:Cannot remove temporary output file"]);
});
testAsync("KIBIS: spiceNetlistRunningKibis hands each deck to ngspice once and writes the driver from its output", async () => {
  const SL = load("dialogs", "sim-model-logic.ts"); SL.setNgspiceData(load("dialogs", "sim-model-ngspice.ts").NGSPICE);
  const SP = load("sim", "spice-netlist.ts");
  const f = (o) => Object.entries(o).map(([name, value]) => ({ name, value }));
  const sym = { ref: "U1", fields: f({ Reference: "U1", Value: "x", "Sim.Library": "t.ibs", "Sim.Name": "C1", "Sim.Ibis.Pin": "1", "Sim.Ibis.Model": "DRV", "Sim.Device": "IBIS", "Sim.Type": "RECTDRIVER", "Sim.Pins": "1=GND 2=IN/OUT", "Sim.Params": "ton=10n toff=10n" }),
    pins: [{ number: "1", net: "0" }, { number: "2", net: "out" }] };
  const decks = [], msgs = [];
  const file = "Values:\n 0\t0.0e+00\n\t0.0e+00\n\t1.0e+00\n\n 1\t2.0e-08\n\t1.0e+00\n\t0.0e+00\n";
  const out = await SP.spiceNetlistRunningKibis({ symbols: [sym], texts: [], options: 0, report: (m, s) => msgs.push(s + ":" + m), library: (p) => SL.parseIbisLibrary(IBS, p) },
    async (deck) => { decks.push(deck); return file; });
  assert.strictEqual(decks.length, 1);
  assert.ok(decks[0].includes("Vstimuli0 stimuli0 GND pwl"), decks[0].slice(0, 300));
  assert.ok(out.includes("Vku KU GND pwl ( 0.000000e+00 0.000000e+00 2.000000e-08 1.000000e+00 ) \n"), out);
  assert.deepStrictEqual(msgs, ["warning:Model has only one waveform pair, reduced accuracy", "warning:Cannot remove temporary output file"]);
});
const ENGINE = path.join(__dirname, "..", "dist", "pyodide", "ngspice.mjs");
if (require("fs").existsSync(ENGINE)) asyncTests.push(["KIBIS: the deck run by the WebAssembly ngspice: KU and KD as Bku / Bkd solve them", async () => {
  const fs = require("fs"), shim = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "dist", "pyodide", "kicad-python.json"), "utf8"));
  const quiet = [console.log, console.info, console.warn]; console.log = console.info = console.warn = () => undefined;
  (0, eval)(shim.files["kicad_spice.js"]);
  const run = load("sim", "kibis-run.ts");
  const session = await globalThis.__kcSpice.open(require("url").pathToFileURL(ENGINE).href);
  const deck = deckOf(IBS, "C1", "1", "DRV", { kind: "rect", ton: 10e-9, toff: 10e-9, delay: 0, cycles: 1 });
  const out = await run.runKibisDeck(session, deck);
  [console.log, console.info, console.warn] = quiet;
  assert.ok(out && out.includes("Values:"), String(out).slice(0, 200));
  const r = kibis.kuKdFromFile(out, (m) => assert.fail(m));
  assert.ok(r.t.length > 20 && Math.abs(r.t[r.t.length - 1] - 20e-9) < 1e-12, "the transient's points to 20 ns: " + r.t.length);
  const at = (x) => { let i = 0; while (i + 1 < r.t.length && r.t[i + 1] <= x) i++; return i; };
  assert.ok(r.t[0] === 0 && Math.abs(r.ku[0]) < 0.05, "low at the start of the edge: " + r.ku[0]);
  // at 8 ns the die has stood at 2 V since 2 ns: 40 mA into the 50 ohm fixture, 20 mA in the pulldown, none in the
  // pullup (0 V across it), so Bku's ( 0.04 - 0 - 0 - ( -0.02 ) ) / ( 0 - ( -0.02 ) ) = 3
  assert.ok(Math.abs(r.ku[at(8e-9)] - 3) < 1e-3, "KU at 8 ns: " + r.ku[at(8e-9)]);
  r.ku.forEach((k, i) => assert.ok(Math.abs(k + r.kd[i] - 1) < 1e-9, "KD = 1 - KU"));
}], ["KIBIS: the assistant's netlist runs the deck in an ngspice worker of its own (mcp/simulate.ts runKibisDeckNode)", async () => {
  const sim = load("mcp", "simulate.ts");
  const deck = deckOf(IBS, "C1", "1", "DRV", { kind: "rect", ton: 10e-9, toff: 10e-9, delay: 0, cycles: 1 });
  const out = await sim.runKibisDeckNode(deck, path.join(__dirname, "..", "dist", "pyodide"), 60000);
  const r = kibis.kuKdFromFile(out, (m) => assert.fail(m));
  assert.ok(r.t.length > 20 && Math.abs(r.t[r.t.length - 1] - 20e-9) < 1e-12, String(r.t.length));
  // a deck ngspice cannot read: it asks for its next command without writing the file
  assert.strictEqual(await sim.runKibisDeckNode("* nothing\n.end\n", path.join(__dirname, "..", "dist", "pyodide"), 60000), null);
}]);
else console.log("  (ngspice runtime not built: the KIBIS run is skipped)");

(async () => {
  for (const [name, fn] of asyncTests) { try { await fn(); passed++; console.log("  ok  ", name); } catch (e) { failed++; process.stderr.write("FAIL " + name + ": " + (e.stack || e.message) + "\n"); } }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
