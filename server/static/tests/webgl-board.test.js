// webgl-board.test.js: the WebGL board renderer's CPU half (web/domains/pcb/editor/gl-board.ts): a board recorded into
// instances, the translucent strokes laid once (one depth per stroke call), the colours, and the text atlas's distance
// field.  The GPU half is checked in a browser (docs: design/webgl-renderer).
// Run: node server/static/tests/webgl-board.test.js
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
const { webPath } = require("./web-path");
const esbuild = require("esbuild");
const K = globalThis.KiCadCanvas;
const out = esbuild.buildSync({ entryPoints: [webPath("domains", "pcb", "editor", "gl-board.ts")], bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent" });
const G = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(G, G.exports, require);
const { recordBand, rgba8, toDistanceField } = G.exports;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; } catch (e) { failed++; console.error("FAIL", name + ":", e.message); } }
const STRIDE = 10;

test("rgba8: hex and rgba colours, an absolute alpha over the colour's own", () => {
  const c = rgba8("#ff8000");
  assert.strictEqual(c & 255, 255); assert.strictEqual((c >>> 8) & 255, 128); assert.strictEqual((c >>> 16) & 255, 0); assert.strictEqual(c >>> 24, 255);
  assert.strictEqual(rgba8("rgba(0, 0, 255, 0.5)") >>> 24, 128);
  assert.strictEqual(rgba8("rgba(0, 0, 255, 0.5)", 0.25) >>> 24, 64);
});

test("a segment, a translucent polyline and a fill come out as instances, the polyline's at one depth", () => {
  const doc = { type: "pcb" };
  const render = (_d, c) => {
    c.strokeStyle = "#00ff00"; c.lineWidth = 2; c.lineCap = "round";
    c.beginPath(); c.moveTo(0, 0); c.lineTo(100, 0); c.stroke();
    c.globalAlpha = 0.5; c.beginPath(); c.moveTo(0, 10); c.lineTo(50, 10); c.lineTo(50, 60); c.stroke();
    c.globalAlpha = 1; c.fillStyle = "#0000ff"; c.beginPath(); c.moveTo(0, 20); c.lineTo(40, 20); c.lineTo(40, 40); c.lineTo(0, 40); c.closePath(); c.fill();
  };
  const { band, unported } = recordBand(doc, { ppm: 1, zoom: 1, dpr: 1 }, {}, render, K.plot.PlotRecorder);
  assert.strictEqual(unported, null);
  const u = new Uint32Array(band.data.buffer, band.data.byteOffset, band.count * STRIDE);
  const flags = [], depth = [];
  for (let i = 0; i < band.count; i++) { flags.push(u[i * STRIDE + 7] & 255); depth.push(u[i * STRIDE + 7] >>> 8); }
  const segs = flags.map((f, i) => [f, i]).filter(([f]) => f & 1).map(([, i]) => i);
  assert(segs.length >= 3, "segments " + segs.length);
  // the translucent polyline's two segments share a depth, apart from the opaque one before it
  const alphaOf = (i) => u[i * STRIDE + 6] >>> 24;
  const half = segs.filter((i) => alphaOf(i) > 100 && alphaOf(i) < 160);
  assert.strictEqual(half.length, 2, "translucent segments " + half.length);
  assert.strictEqual(depth[half[0]], depth[half[1]]);
  assert.notStrictEqual(depth[half[0]], depth[segs[0]]);
  // the square: two triangles, opaque blue
  const tris = flags.map((f, i) => [f, i]).filter(([f]) => !(f & 1)).map(([, i]) => i);
  assert.strictEqual(tris.length, 2, "triangles " + tris.length);
  assert.strictEqual(u[tris[0] * STRIDE + 6], rgba8("#0000ff"));
});

test("what the GPU path does not draw (a bitmap, a clip) is reported, and the document stays on the canvas path", () => {
  const { unported } = recordBand({ type: "pcb" }, { ppm: 1, zoom: 1, dpr: 1 }, {}, (_d, c) => { c.save(); c.beginPath(); c.rect(0, 0, 5, 5); c.clip(); c.restore(); }, K.plot.PlotRecorder);
  assert.strictEqual(unported, "clip");
});

test("the demo board records (its outline-font text unported with no canvas to raster it), in a budget", () => {
  const f = path.join(__dirname, "..", "..", "..", "demos", "video", "video.kicad_pcb");
  if (!fs.existsSync(f)) return;
  const doc = K.parseDoc(fs.readFileSync(f, "utf8"), "kicad_pcb");
  const t0 = Date.now();
  const { band, unported } = recordBand(doc, { ppm: 8, zoom: 1, dpr: 1 }, { grid: 0, background: false }, K.render, K.plot.PlotRecorder);
  const ms = Date.now() - t0;
  assert(unported === null || unported === "text", "unported " + unported);
  assert(band.count > 1000, "instances " + band.count);
  assert(ms < 5000, "record took " + ms + " ms");
});

test("distance field: 0.5 on a square's edge, ~1 deep inside, ~0 far outside", () => {
  const w = 40, h = 40, px = new Uint8ClampedArray(w * h * 4);
  for (let y = 10; y < 30; y++) for (let x = 10; x < 30; x++) px[(y * w + x) * 4 + 3] = 255;
  toDistanceField(px, w, h);
  const a = (x, y) => px[(y * w + x) * 4 + 3] / 255;
  assert(a(20, 20) > 0.95, "inside " + a(20, 20));
  assert(a(1, 1) < 0.05, "outside " + a(1, 1));
  assert(Math.abs((a(9, 20) + a(10, 20)) / 2 - 0.5) < 0.1, "edge " + a(9, 20) + " " + a(10, 20));
});

console.log(`webgl-board: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
