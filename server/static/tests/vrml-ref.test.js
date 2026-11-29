// node server/static/tests/vrml-ref.test.js — the VRML export against a real one: KiCad 10.0.5's
// `kicad-cli pcb export vrml --units mm` of fixtures/vrml-ref/t.kicad_pcb (a 20 x 10 mm board with a 4 mm round
// cut-out, one F.Cu track and a tented via), transcribed into fixtures/vrml-ref/reference.json (reference.md is the
// transcription as it was taken).  Without --models-dir the CLI writes everything into one scene graph (S3D::WriteVRML),
// so: one unit is 0.1 inch (SGCOORDS::WriteVRML divides by 2.54) under a 2.54 outer scale, the origin is the centre of
// the board's box, DNP and unspecified parts are included.  Every coordIndex list must be the real one, number for number.
// A second board, fixtures/vrml-ref/t2.kicad_pcb (rect, roundrect and through-hole circle pads, an arc track, a silk "1",
// an F.Mask layer), checks the pad, arc and text shapes of ConvertBrdLayerToPolygonalContours against reference2.json
// (reference2.md as transcribed from the same command's output).
// Reads static/kicad-canvas.js (`npm run build`); the exporter is bundled from web/ here.
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { webPath } = require("./web-path");
const esbuild = require("esbuild");
require(path.join(__dirname, "..", "kicad-canvas.js"));
const K = globalThis.KiCadCanvas;
function load(...file) {
  const out = esbuild.buildSync({ entryPoints: [webPath(...file)], bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent" });
  const m = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(m, m.exports, require); return m.exports;
}
const F = load("fab", "index.ts").api;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok  ", name); } catch (e) { failed++; console.error("FAIL", name + ":", e.message); } }

const DIR = path.join(__dirname, "fixtures", "vrml-ref");
const REF = JSON.parse(fs.readFileSync(path.join(DIR, "reference.json"), "utf8"));
const BOARD = fs.readFileSync(path.join(DIR, "t.kicad_pcb"), "utf8");
// kicad-cli's VRML job: --units mm (scale 1), no --models-dir (aExport3DFiles false), the board box's centre as origin
const OPT = { unit: 1, separateModels: false, relativePaths: false, subdir: "", xref: 110, yref: 105, includeUnspecified: true, includeDnp: true, fileName: "/tmp/t.wrl" };
const exportOf = (board) => F.writeVrml({ doc: K.parseDoc(board, "kicad_pcb"), setup: board, projectName: "t" }, OPT, () => null).text;
const text = exportOf(BOARD);

/** each face set's points, coordIndex and normals as written */
function facesOf(t) {
  const out = {};
  for (const part of t.split(/geometry DEF FACE_/).slice(1)) {
    const n = +part.match(/^(\d+)/)[1];
    const list = (re) => part.match(re)[1].replace(/\s+/g, " ").trim().split(",").map((s) => s.trim()).filter(Boolean);
    out[n] = { pts: list(/point \[\n([\s\S]*?)\]/), idx: list(/coordIndex \[\n([\s\S]*?)\]/).map(Number), nrm: list(/vector \[\n([\s\S]*?)\]/) };
  }
  return out;
}
const faces = facesOf(text);
const xy = (p) => p.split(" ").slice(0, 2).join(" ");
const zOf = (p) => p.split(" ")[2];

test("the file is laid out as the real one: header, 1003 lines, Transforms, Shapes, DEF and USE names, materials", () => {
  const lines = text.split("\n");
  assert.deepStrictEqual(lines.slice(0, REF.header.length), REF.header);
  assert.strictEqual(lines.length - (text.endsWith("\n") ? 1 : 0), REF.lines);
  assert.strictEqual((text.match(/DEF TXFM_\d+ Transform \{\n  center 0 0 0\n  rotation 0 0 1 0\n  scale 1 1 1\n  scaleOrientation 0 0 1 0\n  translation 0 0 0\n/g) || []).length, REF.transforms - 1);
  // the children in order: each Transform, its Shapes, their appearance (DEF or USE) and face set
  const seq = text.match(/DEF TXFM_\d+|DEF SHAPE_\d+|appearance (?:DEF|USE) APP_\d+|DEF FACE_\d+/g).join(" ");
  let want = "DEF TXFM_1"; let lastT = 1;
  for (const s of REF.shapes) {
    if (s.txfm !== lastT) { want += ` DEF TXFM_${s.txfm}`; lastT = s.txfm; }
    want += ` DEF SHAPE_${s.shape} appearance ${s.app.use ? "USE" : "DEF"} APP_${s.app.use || s.app.def} DEF FACE_${s.face}`;
  }
  assert.strictEqual(seq, want);
  for (const s of REF.shapes.filter((x) => x.app.def)) {
    const m = text.split(`appearance DEF APP_${s.app.def} Appearance {\n`)[1];
    assert.ok(m.startsWith(`  material Material {\n   ambientIntensity 1\n   diffuseColor ${s.app.diffuse}\n   emissiveColor 0 0 0\n   shininess ${s.app.shininess}\n   specularColor ${s.app.specular}\n   transparency ${s.app.transparency}\n} }\n`), m.slice(0, 260));
  }
  // every face set: its own coordinates and normals, per vertex
  for (const n of Object.keys(REF.faces)) {
    assert.ok(text.includes(` geometry DEF FACE_${n} IndexedFaceSet {\n  coord DEF COORD_${n} Coordinate { point [\n`), "FACE_" + n);
    assert.ok(new RegExp(`normalPerVertex TRUE\\n  normal DEF NORM_${n} Normal \\{ vector \\[`).test(text), "NORM_" + n);
    assert.strictEqual(faces[n].pts.length, REF.faces[n].points, "points of FACE_" + n);
    assert.strictEqual(faces[n].nrm.length, REF.faces[n].points, "normals of FACE_" + n);
  }
});

test("two points to a line, eight triangles to a line, numbers in %.8g", () => {
  const block = text.split("coord DEF COORD_1 Coordinate { point [\n")[1].split("] }")[0];
  assert.ok(block.startsWith("  3.9370079 -1.9685039 0.31003937,3.9370079 1.9685039 0.31003937,\n  -3.9370079 1.9685039 0.31003937,"), block.slice(0, 120));
  const idx = text.split(" coordIndex [\n")[1].split("]")[0].split("\n");
  assert.strictEqual(idx[0], "  1,2,36,-1,1,36,37,-1,1,37,38,-1,1,38,39,-1,1,39,40,-1,1,40,41,-1,1,41,42,-1,1,42,43,-1,");
});

test("every face set's coordIndex is the real one", () => {
  for (const n of Object.keys(REF.faces)) {
    const want = REF.faces[n].coordIndex; if (!want) continue;
    const got = faces[n].idx;
    const at = want.findIndex((v, i) => got[i] !== v);
    assert.ok(at < 0 && got.length === want.length, `FACE_${n}: ${got.length / 4} triangles for ${want.length / 4}; first difference at triangle ${Math.floor(at / 4)}: ${got.slice(at - (at % 4), at - (at % 4) + 4)} for ${want.slice(at - (at % 4), at - (at % 4) + 4)}`);
  }
});

test("the vertices in the real order, at the real heights", () => {
  for (const n of Object.keys(REF.faces)) {
    const r = REF.faces[n], p = faces[n].pts;
    if (r.known) for (const [i, v] of Object.entries(r.known)) assert.strictEqual(xy(p[i]), v, `FACE_${n} point ${i}`);
    if (r.xy) assert.deepStrictEqual(p.map(xy), r.xy, `FACE_${n} points`);
    if (r.sameXYOf) for (const s of r.sameXYOf) for (let k = 0; k < s.count; k++) assert.strictEqual(xy(p[s.here + k]), xy(faces[s.face].pts[s.there + k]), `FACE_${n} point ${s.here + k} against FACE_${s.face} point ${s.there + k}`);
    if (r.z) { let i = 0; for (let k = 0; k < r.z.length; k += 2) for (let c = 0; c < r.z[k + 1]; c++, i++) assert.strictEqual(zOf(p[i]), r.z[k], `FACE_${n} point ${i} z`); assert.strictEqual(i, p.length); }
    if (r.normals) { let i = 0; for (const [v, c] of r.normals) for (let k = 0; k < c; k++, i++) assert.strictEqual(faces[n].nrm[i], v, `FACE_${n} normal ${i}`); }
  }
});

test("the walls: six points per contour edge (b top, a top, b bottom, b bottom, a top, a bottom), six equal normals", () => {
  const r = REF.faces[2], w = faces[2];
  assert.deepStrictEqual(w.pts.slice(0, 6), r.firstEdge);
  assert.strictEqual(w.idx.join(","), Array.from({ length: r.edges * 2 * 4 }, (_, i) => (i % 4 === 3 ? -1 : (i >> 2) * 3 + (i % 4))).join(","));
  // the edges follow the board's contours in FACE_1's order: outline, cut-out, via hole
  const top = faces[1].pts.slice(0, 69).map(xy);
  const loops = [[0, 4], [4, 49], [49, 69]];
  let e = 0;
  for (const [a0, a1] of loops) for (let a = a0; a < a1; a++, e++) {
    const b = a + 1 < a1 ? a + 1 : a0; const six = w.pts.slice(e * 6, e * 6 + 6);
    assert.deepStrictEqual(six.map(xy), [top[b], top[a], top[b], top[b], top[a], top[a]], "edge " + e);
    assert.deepStrictEqual(six.map(zOf), ["0.31003937", "0.31003937", "-0.31003937", "-0.31003937", "0.31003937", "-0.31003937"], "edge " + e);
    assert.ok(w.nrm.slice(e * 6, e * 6 + 6).every((v) => v === w.nrm[e * 6]), "normals of edge " + e);
  }
  assert.strictEqual(e, r.edges);
  for (const [k, v] of Object.entries(r.edgeNormals)) assert.strictEqual(w.nrm[k * 6], v, "normal of edge " + k);
});

// ---------------------------------------------------------------- the second board: pads, an arc track, silk text
const REF2 = JSON.parse(fs.readFileSync(path.join(DIR, "reference2.json"), "utf8"));
const BOARD2 = fs.readFileSync(path.join(DIR, "t2.kicad_pcb"), "utf8");
const text2 = exportOf(BOARD2);
const faces2 = facesOf(text2);
const coordIndexDiff = (n, got, want) => {
  const at = want.findIndex((v, i) => got[i] !== v);
  return `FACE_${n}: ${got.length / 4} triangles for ${want.length / 4}; first difference at triangle ${Math.floor(at / 4)}: ${got.slice(at - (at % 4), at - (at % 4) + 4)} for ${want.slice(at - (at % 4), at - (at % 4) + 4)}`;
};

test("t2: laid out as the real one: header, 722 lines, seven Transforms, the face sets in order with their materials (the top mask's colour from the F.Mask layer)", () => {
  const lines = text2.split("\n");
  assert.deepStrictEqual(lines.slice(0, REF2.header.length), REF2.header);
  assert.strictEqual(lines.length - (text2.endsWith("\n") ? 1 : 0), REF2.lines);
  assert.strictEqual((text2.match(/DEF TXFM_\d+ Transform \{\n  center 0 0 0\n  rotation 0 0 1 0\n  scale 1 1 1\n  scaleOrientation 0 0 1 0\n  translation 0 0 0\n/g) || []).length, REF2.transforms - 1);
  const seq = text2.match(/DEF TXFM_\d+|DEF SHAPE_\d+|appearance (?:DEF|USE) APP_\d+|DEF FACE_\d+/g).join(" ");
  let want = "DEF TXFM_1"; let lastT = 1;
  for (const s of REF2.shapes) {
    if (s.txfm !== lastT) { want += ` DEF TXFM_${s.txfm}`; lastT = s.txfm; }
    want += ` DEF SHAPE_${s.shape} appearance ${s.app.use ? "USE" : "DEF"} APP_${s.app.use || s.app.def} DEF FACE_${s.face}`;
  }
  assert.strictEqual(seq, want);
  for (const s of REF2.shapes.filter((x) => x.app.def)) {
    const m = text2.split(`appearance DEF APP_${s.app.def} Appearance {\n`)[1];
    // the transcription gives the diffuse colour only
    assert.ok(/^  material Material \{\n   ambientIntensity [^\n]*\n/.test(m) && m.split("\n")[2] === `   diffuseColor ${s.app.diffuse}`, m.slice(0, 120));
  }
  for (const n of Object.keys(REF2.faces)) {
    assert.strictEqual(faces2[n].pts.length, REF2.faces[n].points, "points of FACE_" + n);
    assert.strictEqual(faces2[n].nrm.length, REF2.faces[n].points, "normals of FACE_" + n);
  }
});

test("t2: every transcribed coordIndex list is the real one (the dropped degenerate triangle of the text included)", () => {
  for (const n of Object.keys(REF2.faces)) {
    const r = REF2.faces[n], got = faces2[n].idx;
    if (r.coordIndex) assert.ok(got.length === r.coordIndex.length && got.every((v, i) => v === r.coordIndex[i]), coordIndexDiff(n, got, r.coordIndex));
    if (r.coordIndexHead) assert.deepStrictEqual(got.slice(0, r.coordIndexHead.length), r.coordIndexHead, `FACE_${n} first triangles`);
    if (r.coordIndexTail) assert.deepStrictEqual(got.slice(-r.coordIndexTail.length), r.coordIndexTail, `FACE_${n} last triangles`);
    if (r.unusedPoints) for (const u of r.unusedPoints) assert.ok(!got.includes(u), `FACE_${n} point ${u} is in no triangle`);
  }
  // no 42 71 72: the zero-area triangle at the stroke's end is not written
  const t7 = faces2[7].idx; for (let k = 0; k < t7.length; k += 4) assert.notDeepStrictEqual(t7.slice(k, k + 3), [42, 71, 72]);
});

test("t2: the vertices in the real order: board outline from the top-left corner, pads, the arc track, mask bridges, the silk text at its height", () => {
  for (const n of Object.keys(REF2.faces)) {
    const r = REF2.faces[n], p = faces2[n].pts;
    if (r.known) for (const [i, v] of Object.entries(r.known)) assert.strictEqual(xy(p[i]), v, `FACE_${n} point ${i}`);
    if (r.xy) assert.deepStrictEqual(p.map(xy), r.xy, `FACE_${n} points`);
    if (r.contains) for (const v of r.contains) assert.ok(p.map(xy).includes(v), `FACE_${n} has ${v}`);
    if (r.sameXYOf) for (const s of r.sameXYOf) for (let k = 0; k < s.count; k++) assert.strictEqual(xy(p[s.here + k]), xy(faces2[s.face].pts[s.there + k]), `FACE_${n} point ${s.here + k} against FACE_${s.face} point ${s.there + k}`);
    if (r.z) { let i = 0; for (let k = 0; k < r.z.length; k += 2) for (let c = 0; c < r.z[k + 1]; c++, i++) assert.strictEqual(zOf(p[i]), r.z[k], `FACE_${n} point ${i} z`); assert.strictEqual(i, p.length); }
    if (r.normals) { let i = 0; for (const [v, c] of r.normals) for (let k = 0; k < c; k++, i++) assert.strictEqual(faces2[n].nrm[i], v, `FACE_${n} normal ${i}`); }
  }
});

test("t2: the walls: the rectangle's four edges, then the pad 3 drill's sixteen, in FACE_1's order", () => {
  const r = REF2.faces[2], w = faces2[2];
  assert.deepStrictEqual(w.pts.slice(0, r.firstEdges.length), r.firstEdges);
  assert.strictEqual(w.idx.join(","), Array.from({ length: r.edges * 2 * 4 }, (_, i) => (i % 4 === 3 ? -1 : (i >> 2) * 3 + (i % 4))).join(","));
  const top = faces2[1].pts.slice(0, faces2[1].pts.length / 2).map(xy);
  let e = 0;
  for (const [a0, a1] of r.loops) for (let a = a0; a < a1; a++, e++) {
    const b = a + 1 < a1 ? a + 1 : a0; const six = w.pts.slice(e * 6, e * 6 + 6);
    assert.deepStrictEqual(six.map(xy), [top[b], top[a], top[b], top[b], top[a], top[a]], "edge " + e);
  }
  assert.strictEqual(e, r.edges);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
