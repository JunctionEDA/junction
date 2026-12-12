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
const { record, bandOf, applyRecording, bandCount, flatten, rgba8, toDistanceField } = G.exports;
/** A pass as one band; its instances laid out in order (what the GPU gets). */
function recordBand(doc, view, opts, render, Rec) {
  const rc = record(doc, view, opts, render, Rec);
  const b = bandOf(rc, 1, new Map());
  const fl = flatten(b);
  return { band: Object.assign(b, fl), rc, unported: rc.unported };
}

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
  for (let i = 0; i < band.count; i++) { flags.push(u[i * STRIDE + 7] & 511); depth.push(u[i * STRIDE + 7] >>> 9); }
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

test("an item recorded again after a selection or a delete gives what a fresh pass gives, instance for instance", () => {
  const f = path.join(__dirname, "..", "..", "..", "demos", "video", "video.kicad_pcb");
  if (!fs.existsSync(f)) return;
  const doc = K.parseDoc(fs.readFileSync(f, "utf8"), "kicad_pcb");
  const view = { ppm: 8, zoom: 1, dpr: 1 }, base = { grid: 0, background: false };
  const order = () => { const m = new Map(); let i = 0; for (const id of doc.items.keys()) m.set(id, i++); return m; };
  const same = (a, b, what) => {
    const x = flatten(a), y = flatten(b);
    assert.strictEqual(x.count, y.count, what + ": instances " + x.count + " vs " + y.count);
    const ux = new Uint32Array(x.data.buffer), uy = new Uint32Array(y.data.buffer);
    for (let i = 0; i < ux.length; i++) if (ux[i] !== uy[i]) throw new Error(what + ": word " + i + " (instance " + Math.floor(i / STRIDE) + ") differs");
  };
  const band = bandOf(record(doc, view, base, K.render, K.plot.PlotRecorder), 8, order());
  const fps = [...doc.items.values()].filter((it) => it.kind === "footprint").map((it) => it.id);
  // select two footprints: only they (and what no item draws) are recorded again
  const sel = new Set([fps[3], fps[10]]);
  applyRecording(band, record(doc, view, Object.assign({}, base, { selected: sel, ids: new Set(sel) }), K.render, K.plot.PlotRecorder), new Set([...sel, ""]), order());
  same(band, bandOf(record(doc, view, Object.assign({}, base, { selected: sel }), K.render, K.plot.PlotRecorder), 8, order()), "selected");
  // a footprint moved: its runs keep their size and are written over the old ones in place
  const moved = doc.items.get(fps[20]);
  const shifted = (g) => { const c = Object.assign({}, g); for (const k of ["x", "x1", "x2", "cx"]) if (typeof c[k] === "number") c[k] += 0.5; if (Array.isArray(c.pts)) c.pts = c.pts.map((p) => [p[0] + 0.5, p[1]]); delete c._bb; return c; };
  moved.geom = moved.geom.map(shifted); moved.bbox = moved.bbox && [moved.bbox[0] + 0.5, moved.bbox[1], moved.bbox[2] + 0.5, moved.bbox[3]];
  applyRecording(band, record(doc, view, Object.assign({}, base, { selected: sel, ids: new Set([fps[20]]) }), K.render, K.plot.PlotRecorder), new Set([fps[20], ""]), order());
  const patched = band.chunks.filter((c) => c.hi > c.lo).length;
  assert(patched > 0, "no chunk patched in place");
  same(band, bandOf(record(doc, view, Object.assign({}, base, { selected: sel }), K.render, K.plot.PlotRecorder), 8, order()), "moved");
  // and one of them deleted
  doc.items.delete(fps[3]);
  applyRecording(band, record(doc, view, Object.assign({}, base, { selected: sel, ids: new Set([fps[3]]) }), K.render, K.plot.PlotRecorder), new Set([fps[3], ""]), order());
  same(band, bandOf(record(doc, view, Object.assign({}, base, { selected: sel }), K.render, K.plot.PlotRecorder), 8, order()), "deleted");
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
