// keepout-shapes.test.js — shapes as keep-outs (web/domains/pcb/canvas/keepout-layer.ts, tools/pcb-tools/keepout-shapes.ts):
// which layer names make a keep-out layer, the polygons of each shape, the DRC, the interactive router's world, the
// zone filler, and Use as Keep-Out making the layer when the board has none.
// Run: node server/static/tests/keepout-shapes.test.js   (npm run build first: it reads the built bundles)
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
require(path.join(__dirname, "..", "dist", "fab.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, F = globalThis.KiCadFab;

let passed = 0, failed = 0; const pending = [];
function test(name, fn) { pending.push(Promise.resolve().then(fn).then(() => { passed++; console.log("  ok   " + name); }, (e) => { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); })); }

const board = (layers, body) => `(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness 1.6))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) ${layers}) (setup (pad_to_mask_clearance 0)) (net 0 "") (net 1 "N") (net 2 "GND")
 (gr_rect (start 0 0) (end 40 30) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))
 ${body})`;
const KO = `(39 "User.1" user "Keep-Out")`;
const circle = (layer = "User.1") => `(gr_circle (center 10 10) (end 13 10) (stroke (width 0.1) (type solid)) (fill no) (layer "${layer}") (uuid "c1"))`;
const seg = (id, a, b, layer = "F.Cu") => `(segment (start ${a}) (end ${b}) (width 0.2) (layer "${layer}") (net 1) (uuid "${id}"))`;
const notAllowed = (doc) => P.drc(doc, null, {}).filter((m) => m.code === "items_not_allowed").map((m) => m.ids.join()).sort();

console.log("shapes as keep-outs");
test("layer names: Keep-Out is every copper layer, F./B./Top/Bottom one side, a copper layer's name that layer", () => {
  const cu = ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"], T = P.keepoutShapes.keepoutTargets;
  for (const n of ["Keep-Out", "keepout", "Keep Out", "KEEP_OUT", "Keep-Out Layer", "Keepouts"]) assert.deepEqual(T(n, cu), cu, n);
  for (const n of ["F.Keep-Out", "Top Keepout", "front keep-out"]) assert.deepEqual(T(n, cu), ["F.Cu"], n);
  for (const n of ["B.Keep-Out", "Bottom Keep Out"]) assert.deepEqual(T(n, cu), ["B.Cu"], n);
  assert.deepEqual(T("In1.Cu Keep-Out", cu), ["In1.Cu"]); assert.deepEqual(T("In2 keepout", cu), ["In2.Cu"]);
  for (const n of ["Notes", "Keep", "Outline", "Keep-Out notes", "In7.Cu Keep-Out", ""]) assert.equal(T(n, cu), null, n);
});
test("a circle on the Keep-Out layer flags the track through it; on another user layer it does not", () => {
  assert.deepEqual(notAllowed(K.parseDoc(board(KO, circle() + seg("t1", "5 10", "15 10")), "kicad_pcb")), ["t1"]);
  assert.deepEqual(notAllowed(K.parseDoc(board(`(39 "User.1" user "Notes")`, circle() + seg("t1", "5 10", "15 10")), "kicad_pcb")), []);
  assert.deepEqual(notAllowed(K.parseDoc(board(KO, circle() + seg("t1", "5 20", "15 20")), "kicad_pcb")), []);
});
test("F.Keep-Out keeps the front clear and lets the back through", () => {
  const ko = `(39 "User.1" user "F.Keep-Out")`;
  assert.deepEqual(notAllowed(K.parseDoc(board(ko, circle() + seg("t1", "5 10", "15 10") + seg("t2", "5 11", "15 11", "B.Cu")), "kicad_pcb")), ["t1"]);
});
test("a line on the Keep-Out layer is a barrier: a track crossing it is flagged, one beside it is not", () => {
  const wall = `(gr_line (start 20 0) (end 20 30) (stroke (width 0.2) (type solid)) (layer "User.1") (uuid "w1"))`;
  assert.deepEqual(notAllowed(K.parseDoc(board(KO, wall + seg("t1", "15 5", "25 5") + seg("t2", "15 8", "19 8")), "kicad_pcb")), ["t1"]);
});
test("vias and another footprint's pads inside are flagged; a footprint's own keep-out shape spares its pads", () => {
  const via = `(via (at 10 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (uuid "v1"))`;
  const fp = (id, at, own) => `(footprint "T:R" (layer "F.Cu") (uuid "${id}") (at ${at}) (property "Reference" "${id}" (at 0 -3 0) (layer "F.SilkS") (uuid "${id}r"))
    ${own ? `(fp_circle (center 0 0) (end 2 0) (stroke (width 0.1) (type solid)) (fill no) (layer "User.1") (uuid "${id}c"))` : ""}
    (pad "1" smd rect (at 0 0) (size 0.6 0.6) (layers "F.Cu") (net 1 "N") (uuid "${id}p")))`;
  assert.deepEqual(notAllowed(K.parseDoc(board(KO, circle() + via + fp("U1", "11 10", false) + fp("U2", "30 20", true)), "kicad_pcb")), ["U1", "v1"]);
});
test("the interactive router's world has the shape as a wall on every copper layer", () => {
  const doc = K.parseDoc(board(KO, circle()), "kicad_pcb");
  const w = P.routerWorld(doc); const k = w.keepouts.find((x) => x.id === "c1");
  assert.ok(k, "keep-out in the router world"); assert.deepEqual([...k.layers].sort(), ["B.Cu", "F.Cu"]); assert.ok(k.shape.pts.length >= 16);
});
test("the zone filler keeps the pour out of the circle", async () => {
  const z = `(zone (net 2) (net_name "GND") (layer "F.Cu") (uuid "z1") (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.25) (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))
    (polygon (pts (xy 0 0) (xy 40 0) (xy 40 30) (xy 0 30))))`;
  const text = board(KO, circle() + z), doc = K.parseDoc(text, "kicad_pcb");
  const res = await F.fillZones({ doc, setup: text }, { netClearance: () => 0.2, minClearance: 0, holeClearance: 0.25, edgeClearance: 0.5 }, null);
  const lf = res[0].layers.find((x) => x.layer === "F.Cu");
  const inside = (o, x, y) => { let c = false; for (let i = 0, j = o.length - 1; i < o.length; j = i++) { const [xi, yi] = o[i], [xj, yj] = o[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; };
  const filled = (x, y) => lf.outlines.filter((o) => inside(o, x, y)).length % 2 === 1;
  assert.equal(filled(10, 10), false, "no copper in the keep-out"); assert.equal(filled(30, 20), true, "copper elsewhere");
});
test("Use as Keep-Out: a board without a keep-out layer gets one, and the shape moves onto it", () => {
  const doc = K.parseDoc(board("", circle("Dwgs.User").replace('"c1"', '"c2"')), "kicad_pcb");
  const r = P.keepoutShapes.useAsKeepoutChanges(doc, ["c2"]);
  assert.equal(r.layer, "User.1"); assert.equal(r.created, true); assert.equal(r.moved, 1);
  assert.match(JSON.stringify(r.changes[0]), /User\.1.*Keep-Out/);
  for (const c of r.changes) if (!K.boardSetup.applyBoardSetup(doc, c)) K.applyChange(doc, c, 1e6);
  assert.equal(doc.layers.get("User.1").userName, "Keep-Out");
  assert.equal(K.str(K.kid(doc.items.get("c2").node, "layer")[1]), "User.1");
  const again = P.keepoutShapes.useAsKeepoutChanges(doc, ["c2"], "all"); assert.equal(again.created, false);
  assert.match(P.keepoutShapes.useAsKeepoutChanges(doc, ["edge"], "In5.Cu").error, /not a copper layer/);
});

Promise.all(pending).then(() => { console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0); });
