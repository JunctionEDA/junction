// node server/static/tests/view-rotate.test.js — View > Rotate View (ours, forum request "canvas rotation"): the board
// view turned by quarter turns or any angle about a design point, composed with KiCad's Flip Board View.  The design
// never changes; the painter's document → device matrix turns, culling follows the turned screen, and net names and
// pad labels stay upright on screen.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
const K = globalThis.KiCadCanvas;
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);
const nearPt = (p, q, tol = 1e-9) => { near(p[0], q[0], tol); near(p[1], q[1], tol); };

function fullCtx(w, h) {
  const ops = [], transforms = []; let tf = null;
  const ctx = { canvas: { width: w, height: h }, ops, transforms, font: "", textBaseline: "", lineCap: "", lineJoin: "", strokeStyle: "", fillStyle: "", globalAlpha: 1, lineWidth: 1, textAlign: "", globalCompositeOperation: "source-over" };
  for (const n of ["beginPath", "moveTo", "lineTo", "closePath", "arc", "rect", "save", "restore", "translate", "rotate", "scale", "strokeText", "clearRect", "clip", "setLineDash", "ellipse", "quadraticCurveTo", "bezierCurveTo"]) ctx[n] = () => {};
  for (const n of ["stroke", "fill", "strokeRect", "fillRect", "fillText", "drawImage"]) ctx[n] = (...args) => { ops.push({ op: n, tf, args }); };
  ctx.setTransform = (...a) => { tf = a; transforms.push(a); };
  ctx.measureText = (t) => ({ width: t.length * 0.7 });
  return ctx;
}
const BOARD = `(kicad_pcb (version 20240108) (generator "t") (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (44 "Edge.Cuts" user))
  (net 0 "") (net 1 "SIGNAL_NAME")
  (gr_rect (start 0 0) (end 40 20) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts") (uuid "edge"))
  (segment (start 5 10) (end 35 10) (width 2) (layer "F.Cu") (net 1) (uuid "t1")))`;

test("viewMatrix: a quarter turn counter-clockwise about a point, exact; any angle round-trips through its inverse", () => {
  const m = K.viewMatrix({ bbox: [0, 0, 40, 20] }, { viewRot: 90, viewRotAt: [10, 10] });
  nearPt(K.matApply(m, 10, 10), [10, 10]);          // the pivot stays
  nearPt(K.matApply(m, 11, 10), [10, 9]);           // +x turns to up on a y-down screen (counter-clockwise)
  assert.ok(m.every((v) => Number.isInteger(v)), "quarter turns are exact: " + m.join(","));
  const r = K.viewMatrix({ bbox: [0, 0, 40, 20] }, { viewRot: 33.3, viewRotAt: [3, 4] }), inv = K.matInv(r);
  nearPt(K.matApply(inv, ...K.matApply(r, 17, -2)), [17, -2], 1e-9);
  // no turn, no flip: the identity
  assert.deepEqual(K.viewMatrix({ bbox: [0, 0, 40, 20] }, {}), [1, 0, 0, 1, 0, 0]);
  assert.equal(K.viewRotDeg({ viewRot: 450 }), 90); assert.equal(K.viewRotDeg({ viewRot: -270 }), 90); assert.equal(K.viewRotDeg({ viewRot: 360 }), 0);
});

test("viewMatrix composes the flip first (X mirrored about the board centre), then the turn", () => {
  const doc = { bbox: [0, 0, 40, 20] };   // flip centre x = 20
  const m = K.viewMatrix(doc, { flip: true, viewRot: 180, viewRotAt: [20, 10] });
  // (30, 5) flips to (10, 5), then a half turn about (20, 10) puts it at (30, 15)
  nearPt(K.matApply(m, 30, 5), [30, 15]);
  // a flip alone is KiCad's: the old flipX map
  nearPt(K.matApply(K.viewMatrix(doc, { flip: true }), 7, 3), [K.flipX(doc, 7), 3]);
});

test("the painter turns the board: its base transform is scale·pan·viewMatrix, and a turned view still draws the track", () => {
  const doc = K.parseDoc(BOARD, "kicad_pcb");
  const view = { ppm: 20, zoom: 1, panX: 0, panY: 0, x0: -10, y0: -20, dpr: 1 };
  const flat = fullCtx(1000, 800); K.render(doc, flat, view, { grid: 0, frame: false });
  const turned = fullCtx(1000, 800); K.render(doc, turned, view, { grid: 0, frame: false, viewRot: 90, viewRotAt: [20, 10] });
  const s = 20, tx = 0 - (-10) * s, ty = 0 - (-20) * s;
  const want = K.matMul([s, 0, 0, s, tx, ty], K.viewMatrix(doc, { viewRot: 90, viewRotAt: [20, 10] }));
  const base = turned.transforms.find((t) => Math.abs(t[0]) < 1e-9 && Math.abs(t[1]) > 1e-9);
  assert.ok(base, "a turned base transform was set");
  want.forEach((v, i) => near(base[i], v, 1e-9));
  // the track is stroked in both
  assert.ok(flat.ops.some((o) => o.op === "stroke"));
  assert.ok(turned.ops.some((o) => o.op === "stroke" && o.tf && Math.abs(o.tf[0]) < 1e-9), "stroked under the turned matrix");
});

test("net names stay upright: a half-turned view turns the label half round again, a flipped view un-mirrors it", () => {
  const doc = K.parseDoc(BOARD, "kicad_pcb");
  const view = { ppm: 20, zoom: 1, panX: 0, panY: 0, x0: -10, y0: -20, dpr: 1 };
  const prev = K.textMode; K.textMode = "native";
  try {
    for (const o of [{ viewRot: 180, viewRotAt: [20, 10] }, { flip: true }, { flip: true, viewRot: 90, viewRotAt: [20, 10] }, { viewRot: -135, viewRotAt: [20, 10] }]) {
      const ctx = fullCtx(1000, 800); K.render(doc, ctx, view, Object.assign({ grid: 0, frame: false }, o));
      const label = ctx.ops.find((t) => t.op === "fillText" && t.args[0] === "SIGNAL_NAME");
      assert.ok(label, "the net name is drawn " + JSON.stringify(o));
      const m = label.tf;
      assert.ok(m[0] * m[3] - m[1] * m[2] > 0, "not mirrored on screen " + JSON.stringify(o));
      assert.ok(m[0] > 1e-9 || (Math.abs(m[0]) <= 1e-9 && m[1] < 0), "reads left to right or upwards " + JSON.stringify(o) + " " + m.join(","));
    }
  } finally { K.textMode = prev; }
});

test("setViewTransform puts tool overlays into the same turned space", () => {
  const ctx = fullCtx(800, 600), view = { ppm: 10, zoom: 2, panX: 5, panY: 7, x0: 0, y0: 0, dpr: 1 };
  K.setViewTransform(ctx, view, null, { viewRot: 90, viewRotAt: [1, 2], doc: { bbox: [0, 0, 2, 4] } });
  const want = K.matMul([20, 0, 0, 20, 5, 7], K.viewMatrix(null, { viewRot: 90, viewRotAt: [1, 2] }));
  want.forEach((v, i) => near(ctx.transforms[0][i], v));
});
