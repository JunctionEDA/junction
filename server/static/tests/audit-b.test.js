// audit-b.test.js — round 4 file audit (audit-b): behaviour tests for the files compared against KiCad's C++ that have
// no test file of their own.  Run: node server/static/tests/audit-b.test.js
"use strict";
const assert = require("assert");
const path = require("path");
const esbuild = require("esbuild");
const { webPath } = require("./web-path");

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === "function") { pending.push(r.then(() => { passed++; console.log("  ok  ", name); }, (e) => { failed++; console.error("FAIL", name + ":", e.message); })); return; }
    passed++; console.log("  ok  ", name);
  } catch (e) { failed++; console.error("FAIL", name + ":", e.message); }
}
function loadTs(file) {
  const out = esbuild.buildSync({ entryPoints: [webPath(file)], bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent" });
  const mod = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require); return mod.exports;
}

// ---------------------------------------------------------------- fab/prims.ts
test("prims: circlePoints is TransformCircleToPolygon( ERROR_INSIDE ): GetArcToSegmentCount rounded up to 8, corners from half a step", () => {
  const P = loadTs("fab/prims.ts");
  // GetArcToSegmentCount: KiROUND( 360 / ( 2 acos( 1 - e / r ) ) ), at least 2, the increment at most 45 degrees
  assert.strictEqual(P.arcSegmentCount(0.6, 0.005, 360), 24);
  assert.strictEqual(P.arcSegmentCount(0.0001, 0.005, 360), 8);
  assert.strictEqual(P.arcSegmentCount(10, 0.005, 10), 3);
  const c = P.circlePoints(1, 2, 0.6, 0.005);
  assert.strictEqual(c.length, 24);
  // the first corner is RotatePoint( ( r, 0 ), delta / 2 ): counter-clockwise on screen, so above the centre (Y down)
  const a = Math.PI / 24;
  assert.ok(Math.abs(c[0][0] - (1 + 0.6 * Math.cos(a))) < 1e-12 && Math.abs(c[0][1] - (2 - 0.6 * Math.sin(a))) < 1e-12, JSON.stringify(c[0]));
  for (const p of c) assert.ok(Math.abs(Math.hypot(p[0] - 1, p[1] - 2) - 0.6) < 1e-12, "corners on the circle");
  assert.strictEqual(P.circlePoints(0, 0, 3, 0.005).length % 8, 0);
});

test("prims: arcPoints is SHAPE_ARC::ConvertToPolyline: the ends on the arc, the inner points at odd half steps on r + error / 2", () => {
  const P = loadTs("fab/prims.ts");
  // a quarter of r = 10 mm at 0.005 mm: GetArcToSegmentCount = KiROUND( 90 / 3.6247 ) = 25, seg360 = 100,
  // CircleToEndSegmentDeltaRadius = KiROUND( 1e7 ( 1 / cos( pi / 100 ) - 1 ) ) nm
  const pts = P.arcPoints(0, 0, 10, 0, Math.PI / 2, false, 0.005);
  assert.strictEqual(pts.length, 25 + 2);
  assert.deepStrictEqual(pts[0], [10, 0]); assert.ok(Math.abs(pts[26][0]) < 1e-12 && Math.abs(pts[26][1] - 10) < 1e-12);
  const eff = Math.round(1e7 * (1 / Math.cos(Math.PI / 100) - 1)) / 1e6;
  const a1 = (Math.PI / 2) / 50;
  assert.ok(Math.abs(pts[1][0] - (10 + eff / 2) * Math.cos(a1)) < 1e-12 && Math.abs(pts[1][1] - (10 + eff / 2) * Math.sin(a1)) < 1e-12, JSON.stringify(pts[1]));
  // an arc flatter than half the error is its chord
  assert.strictEqual(P.arcPoints(0, 0, 1000, 0, 1e-5, false, 0.005).length, 2);
});

// ---------------------------------------------------------------- fab/plotter.ts
test("plotter: GetISO8601CurrentDateTime has no zone (SVG title, drill report, Excellon comment); the X2 CreationDate has one", () => {
  const PL = loadTs("fab/plotter.ts");
  const d = new Date(2026, 0, 2, 3, 4, 5);
  assert.strictEqual(PL.isoLocalDateTime(d), "2026-01-02T03:04:05");
  assert.ok(/^2026-01-02T03:04:05[+-]\d\d:\d\d$/.test(PL.isoDateTime(d)), PL.isoDateTime(d));
  const SVG = loadTs("fab/svg.ts");
  const svg = SVG.writeSvg({ w: 10, h: 10, name: "x", items: [] }, { precision: 4, creator: "PCBNEW", fileName: "a.svg", date: d });
  assert.ok(svg.includes("<title>SVG Image created as a.svg date 2026-01-02T03:04:05 </title>"), svg.slice(0, 400));
  require(path.join(__dirname, "..", "kicad-canvas.js")); require(path.join(__dirname, "..", "dist", "fab.js"));
  const K = globalThis.KiCadCanvas, F = globalThis.KiCadFab;
  const pcb = `(kicad_pcb (version 20241229) (generator "pcbnew") (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user)) (net 0 "")
    (via (at 5 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 0) (uuid "v1")))`;
  const files = F.drillFiles({ doc: K.parseDoc(pcb, "kicad_pcb"), projectName: "b", date: d }, {});
  const text = files.map((f) => f.text || f.data).join("\n");
  assert.ok(text.includes("; DRILL file {KiCad ") && /; DRILL file \{KiCad [^}]*\} date 2026-01-02T03:04:05\n/.test(text), text.slice(0, 200));
  assert.ok(/; #@! TF\.CreationDate,2026-01-02T03:04:05[+-]\d\d:\d\d\n/.test(text), text.slice(0, 300));
});

// ---------------------------------------------------------------- fab/zip.ts
test("zip: archiveSources is WriteDirectoryArchive: the product folder first, then every folder and file sorted by key", () => {
  const Z = loadTs("fab/zip.ts");
  const e = Z.archiveSources("board", ["misc", "steps/pcb/layers"], [{ path: "steps/pcb/layers/f.cu/features", data: "x" }, { path: "misc/info", data: "i" }, { path: "matrix/matrix", data: "m" }]);
  assert.deepStrictEqual(e.map((x) => x.name), ["board/", "board/matrix/", "board/matrix/matrix", "board/misc/", "board/misc/info", "board/steps/", "board/steps/pcb/",
    "board/steps/pcb/layers/", "board/steps/pcb/layers/f.cu/", "board/steps/pcb/layers/f.cu/features"]);
  return Z.zip(e, new Date(2026, 0, 1)).then((z) => {
    // the central directory record of a folder carries FILE_ATTRIBUTE_DIRECTORY
    const v = new DataView(z.buffer, z.byteOffset, z.length); let at = -1;
    for (let i = 0; i < z.length - 4; i++) if (v.getUint32(i, true) === 0x02014b50) { at = i; break; }
    assert.ok(at > 0); assert.strictEqual(v.getUint32(at + 38, true), 0x10);
  });
});

// ---------------------------------------------------------------- fab/bezier.ts, fab/outline-font.ts
test("bezier: getQuadPoly (parabola integral approximation): ends kept, n = ceil( |a2 - a0| / 2 sqrt( scale / error ) )", () => {
  const B = loadTs("fab/bezier.ts");
  const q = B.bezierPolyD([[0, 0], [50, 100], [100, 0]], 2);
  // KiCad pushes the start, then t = 0 again and n - 1 inner points, then the end; the decomposer drops the repeat
  assert.deepStrictEqual(q[0], [0, 0]); assert.deepStrictEqual(q[1], [0, 0]); assert.deepStrictEqual(q[q.length - 1], [100, 0]);
  const ai = (x) => { const d = 0.6744897501960817, d4 = d ** 4; return x / (1 - d + Math.pow(d4 + x * x * 0.25, 0.25)); };
  const ddx = 2 * 50 - 0 - 100, ddy = 2 * 100, cross = 100 * ddy, x0 = (50 * ddx + 100 * ddy) / cross, x2 = (50 * ddx - 100 * ddy) / cross;
  const scale = Math.abs(cross) / (Math.hypot(ddx, ddy) * Math.abs(x2 - x0));
  assert.strictEqual(q.length, Math.ceil(0.5 * Math.abs(ai(x2) - ai(x0)) * Math.sqrt(scale / 2)) + 2);
  for (const p of q.slice(1, -1)) { const t = p[0] / 100; assert.ok(Math.abs(p[1] - 200 * t * (1 - t)) < 1e-9, "points on the curve"); }
  assert.strictEqual(B.bezierPolyD([[0, 0], [50, 0], [100, 0]], 2).length, 2, "a straight quadratic is its chord");
});

test("outline font: one overbar per ~{…} node, the cursor in whole scaler units, line spacing", () => {
  const fs = require("fs"), file = path.join(__dirname, "..", "..", "..", "qa", "resources", "fonts", "NotoSans-Regular.ttf");
  if (!fs.existsSync(file)) { console.log("  skip (no font file)"); return; }
  require(path.join(__dirname, "..", "kicad-canvas.js")); require(path.join(__dirname, "..", "dist", "fab.js"));
  const K = globalThis.KiCadCanvas, F = globalThis.KiCadFab;
  const raw = fs.readFileSync(file), data = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length);
  K.fontChanged(); K.setFontData("Noto Sans", false, false, { data, bold: false, italic: false });
  const T = (text, o) => F.outlineText(Object.assign({ face: "Noto Sans", bold: false, italic: false, text, x: 0, y: 0, rot: 0, size: 2, sizeX: 2, h: "left", v: "bottom", mirror: false }, o || {}));
  const nested = T("~{A^{B}C}");
  assert.strictEqual(nested.bars.length, 1, "drawMarkup draws the bar of the overbar node once, over its children too");
  const plain = T("~{ABC}");
  assert.strictEqual(plain.bars.length, 1);
  assert.ok(Math.abs(plain.bars[0][0] - 0.2) < 1e-9, "a tenth of the width in from the start: " + plain.bars[0][0]);
  // "H" in Noto Sans: advance 741 of 1000 units; at faceSize 1433 that is round( 741 × 1433 × 16 / 1000 ) = 16990 in 26.6,
  // the cursor int( 16990 / 16 ) = 1061, times 2 × 1.4 / 1433 mm
  const hb = T("~{H}").bars[0], adv = Math.trunc(Math.round(741 * 1433 * 16 / 1000) / 16) * 2 * 1.4 / 1433;
  assert.ok(Math.abs((hb[2] + 0.2) - Math.trunc(adv * 1e6) / 1e6) < 1e-9, `${hb[2] + 0.2} vs ${adv}`);
  // two lines: int( 2 mm × 1.68 × 1.5 ) apart with a line spacing of 1.5
  const one = T("H", { v: "top" }), two = T("H\nH", { v: "top", lineSpacing: 1.5 });
  const top = (o) => Math.min(...o.polys.flat().map((p) => p[1])), bot = (o) => Math.max(...o.polys.flat().map((p) => p[1]));
  assert.ok(Math.abs((bot(two) - top(two)) - (bot(one) - top(one)) - 5.04) < 1e-6, `${bot(two) - top(two)}`);
});

// ---------------------------------------------------------------- plugins/types.ts
test("plugin manifest: API_PLUGIN::IsValidIdentifier asks for a reverse-DNS identifier past the schema pattern", () => {
  const T = loadTs("plugins/types.ts");
  const m = (identifier) => ({ identifier, name: "P", description: "", runtime: { type: "web", entrypoint: "main.js" } });
  assert.deepStrictEqual(T.validateManifest(m("com.example.plugin")), []);
  assert.deepStrictEqual(T.validateManifest(m("myplugin")), ["identifier 'myplugin' is invalid"]);
  assert.deepStrictEqual(T.validateManifest(m("com.example")), ["identifier 'com.example' is invalid"]);
  assert.deepStrictEqual(T.validateManifest(m("x.example.plugin")), ["identifier 'x.example.plugin' is invalid"], "the first label has two letters at least");
  assert.deepStrictEqual(T.validateManifest(m("com.ex-.plugin")), ["identifier 'com.ex-.plugin' is invalid"]);
});

// ---------------------------------------------------------------- sim/sim-logic.ts
test("SPICE_VALUE: %lf%7s reads units after a space, only \"meg\" exactly is mega, KiROUND rounds halves away from zero", () => {
  const SL = loadTs("sim/sim-logic.ts");
  assert.strictEqual(SL.parseSpiceValue("10 k"), 10000);
  assert.strictEqual(SL.parseSpiceValue("1megohm"), 1 * Math.pow(10, -3), "units[0] = 'm': milli");
  assert.strictEqual(SL.parseSpiceValue("2MEG"), 2 * Math.pow(10, 6));
  assert.strictEqual(SL.formatValue(-0.0125, { precision: 2, range: "~V" }), "-13mV");
  assert.strictEqual(SL.formatValue(0.0125, { precision: 2, range: "~V" }), "13mV");
});

Promise.resolve().then(() => Promise.all(pending)).then(() => {
  console.log(`\naudit-b: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
