// node server/static/tests/viewer3d.test.js — the 3D viewer's board geometry (server/web/domains/pcb/viewer3d: outline.ts,
// bodies.ts, textures.ts), reached through the bundle's KiCadViewer3D.geometry.  No WebGL and no DOM needed:
// `npm run build` must have produced static/dist/viewer3d.js and static/kicad-canvas.js first.
"use strict";
const assert = require("assert");
const path = require("path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "dist", "viewer3d.js"));
const K = globalThis.KiCadCanvas;
const G = globalThis.KiCadViewer3D.geometry;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; } catch (e) { failed++; console.error("FAIL", name + ":", e.message); } }
const near = (a, b, tol, msg) => assert(Math.abs(a - b) <= (tol || 1e-6), (msg || "") + ` expected ${b}, got ${a}`);

const HEAD = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.2))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (31 "F.CrtYd" user) (29 "B.CrtYd" user) (35 "F.Fab" user))
 (net 0 "") (net 1 "GND")`;
const edge = (body) => body + ` (stroke (width 0.1) (type default)) (layer "Edge.Cuts"))`;
// a 40 x 30 board with rounded top-right corner (arc), drawn as unordered segments, plus a circular and a rectangular cut-out
const OUTLINE = [
  edge(`(gr_line (start 40 30) (end 0 30)`),
  edge(`(gr_line (start 0 0) (end 35 0)`),
  edge(`(gr_line (start 0 30) (end 0 0)`),
  edge(`(gr_arc (start 35 0) (mid 38.535534 1.464466) (end 40 5)`),
  edge(`(gr_line (start 40 5) (end 40 30)`),
  edge(`(gr_circle (center 10 10) (end 13 10)`),
  edge(`(gr_rect (start 20 15) (end 30 25)`),
].join("\n");
const FP = (ref, at, attr, pads, extra) => `(footprint "Lib:${ref}" (layer "${/B\.Cu/.test(extra || "") ? "B.Cu" : "F.Cu"}") (uuid "00000000-0000-0000-0000-0000000000${ref.length}${ref.charCodeAt(0)}") (at ${at})
  (property "Reference" "${ref}" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
  ${attr ? `(attr ${attr})` : ""}
  (fp_rect (start -2 -1) (end 2 1) (stroke (width 0.05) (type default)) (fill no) (layer "F.CrtYd"))
  ${pads})`;
const SMD_PADS = `(pad "1" smd rect (at -1 0) (size 0.8 0.9) (layers "F.Cu" "F.Mask" "F.Paste")) (pad "2" smd rect (at 1 0) (size 0.8 0.9) (layers "F.Cu" "F.Mask" "F.Paste"))`;
const THT_PADS = `(pad "1" thru_hole circle (at -1.27 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask")) (pad "2" thru_hole oval (at 1.27 0) (size 1.6 2.4) (drill oval 0.8 1.6) (layers "*.Cu" "*.Mask"))`;
const BOARD = `${HEAD}
${OUTLINE}
${FP("R1", "5 22 90", "smd", SMD_PADS)}
${FP("U2", "34 12", "through_hole", THT_PADS)}
${FP("H3", "5 5", "", `(pad "" np_thru_hole circle (at 0 0) (size 2.2 2.2) (drill 2.2) (layers "*.Cu" "*.Mask"))`)}
 (via (at 16 26) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1) (uuid "aaaaaaaa-0000-0000-0000-000000000001"))
 (via (at 10 10) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1) (uuid "aaaaaaaa-0000-0000-0000-000000000002"))
 (via (at 0.1 15) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1) (uuid "aaaaaaaa-0000-0000-0000-000000000003"))
 (segment (start 5 22) (end 16 26) (width 0.25) (layer "F.Cu") (net 1) (uuid "aaaaaaaa-0000-0000-0000-000000000004"))
 (zone (net 1) (net_name "GND") (layer "B.Cu") (uuid "aaaaaaaa-0000-0000-0000-000000000005") (hatch edge 0.5) (connect_pads (clearance 0.5)) (min_thickness 0.25)
  (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))
  (polygon (pts (xy 1 1) (xy 39 1) (xy 39 29) (xy 1 29)))
  (filled_polygon (layer "B.Cu") (pts (xy 1 1) (xy 39 1) (xy 39 29) (xy 1 29))))
)`;
const doc = K.parseDoc(BOARD, "kicad_pcb");

test("board thickness is read from (general (thickness …))", () => { near(doc.thickness, 1.2); });

test("Edge.Cuts segments and arcs chain into one outline with its cut-outs", () => {
  const s = G.boardShape(doc);
  assert.strictEqual(s.fallback, false);
  assert.strictEqual(s.outlines.length, 1, "one outline");
  assert.strictEqual(s.outlines[0].cutouts.length, 2, "circle + rectangle cut-outs");
  near(s.bbox[0], 0); near(s.bbox[1], 0); near(s.bbox[2], 40, 1e-3); near(s.bbox[3], 30);
  // 40 x 30 minus the corner the quarter-circle of radius 5 rounds off: 25 - pi*25/4
  near(Math.abs(G.polyArea(s.outlines[0].contour)), 1200 - (25 - Math.PI * 25 / 4), 0.05, "outline area");
  const areas = s.outlines[0].cutouts.map((c) => Math.abs(G.polyArea(c))).sort((a, b) => a - b);
  near(areas[0], Math.PI * 9, 0.2, "circular cut-out (a polygon inscribed in the circle)"); near(areas[1], 100, 1e-6, "rectangular cut-out");
});

test("an unclosed outline falls back to the board's bounding box", () => {
  const open = K.parseDoc(`${HEAD}\n${edge("(gr_line (start 0 0) (end 30 0)")}\n${edge("(gr_line (start 30 0) (end 30 20)")}\n (segment (start 2 2) (end 20 12) (width 0.25) (layer "F.Cu") (net 1) (uuid "bbbbbbbb-0000-0000-0000-000000000001")))`, "kicad_pcb");
  const s = G.boardShape(open);
  assert.strictEqual(s.fallback, true);
  assert.strictEqual(s.outlines.length, 1); assert.strictEqual(s.outlines[0].contour.length, 4);
});

test("outline ends that miss by more than the chaining epsilon (0.01 mm) fail the outline: the Edge.Cuts bounding box", () => {
  const sloppy = K.parseDoc(`${HEAD}\n${edge("(gr_line (start 0 0) (end 30 0.04)")}\n${edge("(gr_line (start 30 0) (end 30 20)")}\n${edge("(gr_line (start 30.03 20) (end 0 20)")}\n${edge("(gr_line (start 0 20.02) (end 0 0)")})`, "kicad_pcb");
  const s = G.boardShape(sloppy);
  // BuildBoardPolygonOutlines: an unclosed contour returns false, and aInferOutlineIfNecessary puts the box of the
  // Edge.Cuts items (strokes included) in its place
  assert.strictEqual(s.fallback, true); assert.strictEqual(s.outlines.length, 1);
  const xs = s.outlines[0].contour.map((p) => p[0]), ys = s.outlines[0].contour.map((p) => p[1]);
  const hw = 0.05;   // the edge() helper's stroke, halved
  near(Math.min(...xs), 0 - hw, 1e-9, "left"); near(Math.max(...xs), 30.03 + hw, 1e-9, "right"); near(Math.min(...ys), 0 - hw, 1e-9, "top"); near(Math.max(...ys), 20.02 + hw, 1e-9, "bottom");
  const tight = K.parseDoc(`${HEAD}\n${edge("(gr_line (start 0 0) (end 30 0.005)")}\n${edge("(gr_line (start 30 0) (end 30 20)")}\n${edge("(gr_line (start 30 20) (end 0 20)")}\n${edge("(gr_line (start 0 20) (end 0 0)")})`, "kicad_pcb");
  const t = G.boardShape(tight);
  assert.strictEqual(t.fallback, false, "a gap within 0.01 mm closes"); near(Math.abs(G.polyArea(t.outlines[0].contour)), 600, 0.2);
});

test("nested loops alternate outline / cut-out / island", () => {
  const sq = (c, r) => [[c - r, c - r], [c + r, c - r], [c + r, c + r], [c - r, c + r]];
  const o = G.nestLoops([sq(0, 1), sq(0, 10), sq(0, 5), sq(30, 2)]);
  assert.strictEqual(o.length, 3, "outer board, the island inside its cut-out, and a second board");
  const outer = o.find((x) => Math.abs(G.polyArea(x.contour)) === 400);
  assert.strictEqual(outer.cutouts.length, 1); near(Math.abs(G.polyArea(outer.cutouts[0])), 100);
});

test("arcs are sampled the way the canvas draws them", () => {
  const q = G.arcPoints(0, 0, 5, 0, Math.PI / 2, false);
  near(q[0][0], 5); near(q[0][1], 0); near(q[q.length - 1][0], 0, 1e-9); near(q[q.length - 1][1], 5);
  const mid = q[Math.floor(q.length / 2)]; assert(mid[0] > 0 && mid[1] > 0, "the short way round");
  const long = G.arcPoints(0, 0, 5, 0, Math.PI / 2, true);
  assert(long.some((p) => p[0] < -4.9), "anticlockwise goes the long way");
  for (const p of long) near(Math.hypot(p[0], p[1]), 5, 1e-9);
});

test("oval drills are stadiums in the pad's orientation", () => {
  const o = G.ovalPoints(0, 0, 0.8, 1.6, 0);
  const xs = o.map((p) => p[0]), ys = o.map((p) => p[1]);
  near(Math.max(...xs), 0.4, 1e-9); near(Math.min(...xs), -0.4, 1e-9); near(Math.max(...ys), 0.8, 1e-9); near(Math.min(...ys), -0.8, 1e-9);
  near(Math.abs(G.polyArea(o)), 0.8 * 0.8 + Math.PI * 0.16, 0.02);
  const r = G.ovalPoints(0, 0, 0.8, 1.6, 90);
  near(Math.max(...r.map((p) => p[0])), 0.8, 1e-9, "rotated 90°: long axis along X");
});

test("drilled holes: vias, pad drills, NPTH; one per plated pad", () => {
  const holes = G.boardHoles(doc);
  assert.strictEqual(holes.length, 6, "3 vias + 2 pad drills + 1 NPTH");
  const npth = holes.filter((h) => !h.plated); assert.strictEqual(npth.length, 1); near(npth[0].r, 1.1); near(npth[0].x, 5); near(npth[0].y, 5);
  const via = holes.find((h) => h.via && h.x === 16); near(via.r, 0.2);
  const oval = holes.find((h) => !h.via && h.plated && Math.abs(h.r - 0.8) < 1e-9); assert(oval, "the oval drill keeps its true size, not the plating wall's");
  near(oval.x, 34 + 1.27); near(oval.y, 12);
});

test("holes are cut only where the board is solid around them", () => {
  const s = G.boardShape(doc); const holes = G.boardHoles(doc);
  const { perOutline, rest } = G.assignHoles(s, holes);
  assert.strictEqual(perOutline[0].length, 4, "via at 16,26, the two pad drills and the NPTH");
  assert.strictEqual(rest.length, 2, "the via inside the circular cut-out and the one on the board edge are only painted");
  assert(rest.some((h) => h.x === 10 && h.y === 10) && rest.some((h) => h.x === 0.1));
  // two overlapping holes: the larger is cut, the smaller painted
  const big = { x: 20, y: 5, r: 1, pts: G.circlePoints(20, 5, 1), plated: true, via: false }, small = { x: 20.5, y: 5, r: 0.3, pts: G.circlePoints(20.5, 5, 0.3), plated: true, via: true };
  const r2 = G.assignHoles(s, [small, big]);
  assert.deepStrictEqual(r2.perOutline[0], [big]); assert.deepStrictEqual(r2.rest, [small]);
});

test("placeholder bodies: class, side, rotation and what gets none", () => {
  const bodies = G.boardBodies(doc);
  assert.strictEqual(bodies.length, 2, "the 1-pad mounting hole has no body");
  const r1 = bodies.find((b) => b.ref === "R1"), u2 = bodies.find((b) => b.ref === "U2");
  assert.strictEqual(r1.cls, "smd"); assert.strictEqual(u2.cls, "tht"); assert.strictEqual(r1.back, false);
  // courtyard 4 x 2 inset by 0.25 -> 3.5 x 1.5, rotated 90°: tall in Y on the board
  const xs = r1.pts.map((p) => p[0]), ys = r1.pts.map((p) => p[1]);
  near(Math.max(...xs) - Math.min(...xs), 1.5, 1e-6); near(Math.max(...ys) - Math.min(...ys), 3.5, 1e-6);
  near((Math.max(...xs) + Math.min(...xs)) / 2, 5, 1e-6); near((Math.max(...ys) + Math.min(...ys)) / 2, 22, 1e-6);
  assert(r1.height >= 0.35 && r1.height <= 0.65, "chip resistor height"); assert(u2.height > r1.height, "a through-hole IC stands taller");
  assert(G.footprintAttrs(["footprint", "x", ["attr", "smd", "dnp"]]).has("dnp"));
});

test("face stencils take artwork, not the editor's display aids", () => {
  const pick = (layer) => { const out = []; for (const it of doc.items.values()) for (const g of it.geom) if (G.stencilGeom(g, layer, it.kind)) out.push([it.kind, g]); return out; };
  const f = pick("F.Cu");
  assert(f.some(([k, g]) => k === "segment" && g.track), "tracks");
  assert(f.some(([k, g]) => k === "footprint" && g.pad), "pads");
  assert(f.some(([k, g]) => k === "via"), "via annulus");
  assert(!f.some(([, g]) => g.padText || g.hole), "no pad numbers, no holes");
  const b = pick("B.Cu");
  assert(b.some(([k, g]) => k === "zone" && g.zoneFill), "zone fill"); assert(!b.some(([k, g]) => k === "zone" && !g.zoneFill), "no zone outline / hatch");
  assert(pick("F.Mask").length >= 4, "mask openings of the pads");
});

test("texture extent respects the GPU limit and the pixel budget", () => {
  const e = G.textureExtent([0, 0, 40, 30], 4096);
  near(e.pxPerMm, 40); assert.strictEqual(e.width, Math.round(40.4 * 40));
  const big = G.textureExtent([0, 0, 320, 110], 8192);
  assert(big.width <= 8192 && big.width * big.height <= 12.1e6, "within the budget"); assert(big.pxPerMm > 15, "still sharp enough for tracks");
  const small = G.textureExtent([0, 0, 320, 110], 2048); assert(small.width <= 2048);
});

test("part models: axial along the leads, DIP with a notch, SOIC with leads, chip ends, cans, headers", () => {
  const pad = (num, x, y, drill, w = 1.6, h = 1.6) => ({ num: String(num), x, y, w, h, drill });
  const top = (ss) => Math.max(...ss.map((s) => (s.k === "prism" ? s.z1 : s.z + s.r)));
  // R_Axial_DIN0207: a 6.3 mm x 2.5 mm cylinder centred between pads 10.16 mm apart, lying along X
  let s = G.partSolids("Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal", "R1", [pad(1, 0, 0, true), pad(2, 10.16, 0, true)], null, null, false);
  const body = s.find((x) => x.k === "cyl" && x.r > 1);
  near(body.r, 1.25); near(Math.abs(body.b[0] - body.a[0]), 6.3, 1e-6); near((body.a[0] + body.b[0]) / 2, 5.08, 1e-6); near(body.a[1], 0); assert(top(s) < 3, "an axial lies low");
  // a diode gets its cathode band at pad 1
  s = G.partSolids("Diode_THT:D_DO-35_SOD27_P7.62mm_Horizontal", "D1", [pad(1, 0, 0, true), pad(2, 7.62, 0, true)], null, null, false);
  const band = s.filter((x) => x.k === "cyl" && x.r > 0.5)[1]; assert(band && band.a[0] < 3.81, "band at pad 1's end");
  // DIP-40 600 mil: body between the rows, ~3.8 mm high, a notch at pin 1's end
  const dip = []; for (let i = 0; i < 20; i++) { dip.push(pad(i + 1, 0, i * 2.54, true)); dip.push(pad(40 - i, 15.24, i * 2.54, true)); }
  s = G.partSolids("Package_DIP:DIP-40_W15.24mm", "U1", dip, null, null, false);
  const db = s[0]; const xs = db.pts.map((p) => p[0]); near(Math.max(...xs) - Math.min(...xs), 13.94, 1e-6); near(db.z1, 3.8, 1e-6);
  const notch = s.find((x) => x.round); assert(notch && Math.min(...notch.pts.map((p) => p[1])) < 0, "notch at the pin-1 end");
  // a socketed DIP stands on its socket
  s = G.partSolids("Package_DIP:DIP-8_W7.62mm_Socket", "U2", [pad(1, 0, 0, true), pad(2, 0, 2.54, true), pad(3, 7.62, 2.54, true), pad(4, 7.62, 0, true)], null, null, false);
  assert(top(s) > 6 && top(s) < 7.5, "socket + package");
  // SOIC-8 from its name: 3.9 x 4.9 body, 1.6 high, leads out to the pads
  const so = [pad(1, -2.7, -1.905, false, 1.5, 0.6), pad(2, -2.7, -0.635, false, 1.5, 0.6), pad(3, -2.7, 0.635, false, 1.5, 0.6), pad(4, -2.7, 1.905, false, 1.5, 0.6), pad(5, 2.7, 1.905, false, 1.5, 0.6), pad(6, 2.7, 0.635, false, 1.5, 0.6), pad(7, 2.7, -0.635, false, 1.5, 0.6), pad(8, 2.7, -1.905, false, 1.5, 0.6)];
  s = G.partSolids("Package_SO:SOIC-8_3.9x4.9mm_P1.27mm", "U3", so, null, null, true);
  const sx = s[0].pts.map((p) => p[0]); near(Math.max(...sx) - Math.min(...sx), 3.9, 1e-6); assert(top(s) <= 1.7 && top(s) >= 1.2, "SOIC height " + top(s));
  assert.strictEqual(s.filter((x) => x.k === "prism" && x.z1 < 0.5).length, 8, "eight leads");
  // chip resistor 0805: body + two tinned ends, oriented along its pads
  s = G.partSolids("Resistor_SMD:R_0805_2012Metric", "R2", [pad(1, 0, -0.9, false, 1, 1.2), pad(2, 0, 0.9, false, 1, 1.2)], null, null, true);
  assert.strictEqual(s.length, 3); const ys = s.flatMap((x) => x.pts.map((p) => p[1])); near(Math.max(...ys) - Math.min(...ys), 2.0, 1e-6);
  // an electrolytic can from its D, centred on the fab circle
  s = G.partSolids("Capacitor_THT:CP_Radial_D8.0mm_P3.50mm", "C1", [pad(1, 0, 0, true), pad(2, 3.5, 0, true)], null, { x: 1.75, y: 0, r: 4 }, false);
  near(top(s), 11.02, 1e-6); assert(s[0].round, "a can is round");
  // pin header: plastic strip and 8.5 mm posts
  s = G.partSolids("Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical", "J1", [pad(1, 0, 0, true), pad(2, 0, 2.54, true), pad(3, 0, 5.08, true)], null, null, false);
  near(top(s), 8.5, 1e-6); assert.strictEqual(s.length, 4);
  // nothing recognisable: no model (the plain body is drawn instead)
  assert.strictEqual(G.partSolids("Lib:Mystery", "X1", [pad(1, 0, 0, true), pad(2, 5, 0, true)], null, null, false), null);
});

test("a footprint's 3D models: KiCad's library by library and name, a vendor part's from its vendor", () => {
  const fp = (model, extra) => K.parseDoc(`${HEAD}\n(footprint "Button_Switch_SMD:SW_Push" (layer "F.Cu") (uuid "00000000-0000-0000-0000-00000000aa01") (at 10 10 90)
    (property "Reference" "SW1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15)))) ${extra || ""} (attr smd)
    (fp_rect (start -2 -1) (end 2 1) (stroke (width 0.05) (type default)) (fill no) (layer "F.CrtYd")) ${SMD_PADS} ${model})\n)`, "kicad_pcb");
  const first = (d) => Array.from(d.items.values()).find((it) => it.kind === "footprint");
  const k = G.footprintModels(first(fp(`(model "\${KICAD10_3DMODEL_DIR}/Button_Switch_SMD.3dshapes/SW_Push_SPST_NO_Alps_SKRK.step" (offset (xyz 0 0.5 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 -90)))`)).node);
  assert.strictEqual(k.length, 1); assert.strictEqual(k[0].source, "kicad");
  assert.strictEqual(k[0].url, "/api/kicad-lib/model?lib=Button_Switch_SMD&name=SW_Push_SPST_NO_Alps_SKRK&fallback=1", "a model the library lacks is answered with its closest");
  assert.deepStrictEqual(k[0].offset, [0, 0.5, 0]); assert.deepStrictEqual(k[0].rotate, [0, 0, -90]); assert.deepStrictEqual(k[0].scale, [1, 1, 1]);
  const old = G.footprintModels(first(fp(`(model "\${KISYS3DMOD}/Crystal.3dshapes/Crystal_SMD_3225-4Pin_3.2x2.5mm.wrl" (at (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))`)).node);
  assert.strictEqual(old[0].url, "/api/kicad-lib/model?lib=Crystal&name=Crystal_SMD_3225-4Pin_3.2x2.5mm&fallback=1", "an old .wrl path names the same library model");
  const v = G.footprintModels(first(fp(`(model "\${KICAD_COLLAB_3DMODELS}/Parts.3dshapes/TS-1187A.step" (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))`, `(property "LCSC" "C318884" (at 0 0) (layer "F.Fab") (hide yes))`)).node);
  assert.strictEqual(v[0].source, "vendor"); assert.strictEqual(v[0].url, "/api/parts/model.step?vendor=lcsc&id=C318884&fit=6", "the server lines the file up for the entry");
  assert.deepStrictEqual(v[0].offset, [0, 0, 0]);
  assert.strictEqual(G.footprintModels(first(fp(`(model "\${KICAD10_3DMODEL_DIR}/A.3dshapes/B.step" (hide yes))`)).node).length, 0, "a hidden model is not drawn");
  // a footprint that names no model is looked up under its own library name, unless the caller wants only what the file names
  const bare = first(fp("")).node; const g = G.footprintModels(bare);
  assert.strictEqual(g.length, 1); assert.strictEqual(g[0].guess, true); assert.strictEqual(g[0].name, String(bare[1]).replace(":", "/"));
  assert.ok(g[0].url.endsWith("&fallback=1")); assert.deepStrictEqual([g[0].offset, g[0].scale, g[0].rotate], [[0, 0, 0], [1, 1, 1], [0, 0, 0]]);
  assert.strictEqual(G.footprintModels(bare, false).length, 0);
  // a model kept in the project: the page says where the file is read from; the .wrl name finds the .step kept
  const own = `(model "\${KIPRJMOD}/packages3D/R_0603.wrl" (offset (xyz 1 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))`;
  assert.strictEqual(G.footprintModels(first(fp(own)).node).length, 0, "without a project the path names nothing");
  globalThis.KiCadProjectModel = (stem) => (stem === "packages3D/R_0603" ? "/api/docs/abc/content" : null);
  try {
    const p = G.footprintModels(first(fp(own)).node);
    assert.strictEqual(p.length, 1); assert.strictEqual(p[0].source, "project"); assert.strictEqual(p[0].url, "/api/docs/abc/content"); assert.deepStrictEqual(p[0].offset, [1, 0, 0]);
    assert.strictEqual(G.footprintModels(first(fp(`(model "\${KIPRJMOD}/packages3D/Other.step")`)).node).length, 0, "a file the project does not keep");
    assert.strictEqual(G.footprintModels(first(fp(`(model "\${KIPRJMOD}/../x/R_0603.step")`)).node).length, 0);
  } finally { delete globalThis.KiCadProjectModel; }
  const body = G.boardBodies(fp(`(model "\${KICAD10_3DMODEL_DIR}/A.3dshapes/B.step")`))[0];
  assert.strictEqual(body.models.length, 1); near(body.x, 10); near(body.rot, 90);
});

test("a model under another tool's path variable: the project's copy, else the part's LCSC model", () => {
  const fp = (models, extra) => K.parseDoc(`${HEAD}\n(footprint "easyeda2kicad:USB-A-TH_AF-WJDG" (layer "F.Cu") (uuid "00000000-0000-0000-0000-00000000ab01") (at 10 10)
    (property "Reference" "J4" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15)))) ${extra === undefined ? `(property "LCSC Part" "C456018" (at 0 0) (layer "F.Fab") (hide yes))` : extra} (attr through_hole)
    ${SMD_PADS} ${models})\n)`, "kicad_pcb");
  const first = (d) => Array.from(d.items.values()).find((it) => it.kind === "footprint");
  const wrl = `(model "\${EASYEDA2KICAD}/easyeda2kicad.3dshapes/USB-A-TH_4P-L14.5-W14.0-H7.6-S2.71.wrl" (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))`;
  const a = G.footprintModels(first(fp(wrl)).node);
  assert.strictEqual(a.length, 1); assert.strictEqual(a[0].source, "vendor");
  assert.strictEqual(a[0].url, "/api/parts/model.step?vendor=lcsc&id=C456018&fit=6&placed=1", "easyeda2kicad's .wrl has the offset baked in: the vendor's own placement is used");
  // a .step lined up by hand keeps its offset; the hidden .wrl beside it is not drawn
  const tuned = `(model "\${EASYEDA2KICAD}/easyeda2kicad.3dshapes/X.wrl" (hide yes)) (model "\${EASYEDA2KICAD}/easyeda2kicad.3dshapes/X.step" (offset (xyz 0 -1.5 1.7)) (scale (xyz 1 1 1)) (rotate (xyz -0 -0 -0)))`;
  const t = G.footprintModels(first(fp(tuned)).node);
  assert.strictEqual(t.length, 1); assert.strictEqual(t[0].url, "/api/parts/model.step?vendor=lcsc&id=C456018"); assert.deepStrictEqual(t[0].offset, [0, -1.5, 1.7]);
  // easyeda2kicad's .step is the vendor's file as it is, at the entry's numbers (0 0 0 here), as KiCad draws it
  const raw = G.footprintModels(first(fp(wrl.replace(".wrl", ".step"))).node);
  assert.strictEqual(raw[0].url, "/api/parts/model.step?vendor=lcsc&id=C456018"); assert.deepStrictEqual(raw[0].offset, [0, 0, 0]);
  // the same .wrl twice: drawn once
  assert.strictEqual(G.footprintModels(first(fp(wrl + wrl)).node).length, 1);
  // no LCSC number: KiCad's library is asked as before (the closest model it has, or the stand-in)
  const none = G.footprintModels(first(fp(wrl, "")).node);
  assert.strictEqual(none[0].source, "kicad");
  // the project keeps the folder: its copy wins
  globalThis.KiCadProjectModel = (stem) => (stem === "/easyeda2kicad.3dshapes/USB-A-TH_4P-L14.5-W14.0-H7.6-S2.71" ? "/api/docs/e2k/content" : null);
  try { const p = G.footprintModels(first(fp(wrl)).node); assert.strictEqual(p[0].source, "project"); assert.strictEqual(p[0].url, "/api/docs/e2k/content"); }
  finally { delete globalThis.KiCadProjectModel; }
  // the lined-up file gets the vendor's offset and turn, as KiCad would apply them
  const mesh = { pos: new Float32Array([1, 0, 0]), nrm: new Float32Array([1, 0, 0]), col: new Float32Array(3), idx: new Uint32Array(0) };
  const h = (o, r) => ({ get: (n) => (n === "x-model-offset" ? o : n === "x-model-rotate" ? r : null) });
  const m = G.vendorPlaced(mesh, h("0,2,1", "0,0,90"));
  [0, 1, 1].forEach((v, i) => near(m.pos[i], v, 1e-6, `pos ${i}`));
  assert.strictEqual(G.vendorPlaced(mesh, h(null, null)), mesh, "no headers: as the file has it");
});

test("a model is placed as KiCad's viewer places it", () => {
  const mesh = { pos: new Float32Array([1, 0, 0.5]), nrm: new Float32Array([1, 0, 0]), col: new Float32Array(3), idx: new Uint32Array(0) };
  const ref = (o) => Object.assign({ url: "", source: "kicad", name: "", offset: [0, 0, 0], scale: [1, 1, 1], rotate: [0, 0, 0] }, o);
  const place = (r, at) => { let out; G.placeMesh(mesh, ref(r), Object.assign({ x: 10, y: 20, z: 0, rot: 0, back: false }, at), (x, y, z, nx, ny, nz) => { out = [x, y, z, nx, ny, nz]; }); return out; };
  const eq = (a, b, msg) => a.forEach((v, i) => near(v, b[i], 1e-6, msg + ` [${i}]`));
  eq(place({}, {}), [11, 20, 0.5, 1, 0, 0], "as is");
  eq(place({}, { rot: 90 }), [10, 21, 0.5, 0, 1, 0], "the footprint's rotation turns it anticlockwise");
  eq(place({}, { back: true, z: -1.6 }), [11, 20, -2.1, 1, 0, 0], "on the back it hangs below the board");
  eq(place({}, { back: true, rot: 90, z: -1.6 }), [10, 21, -2.1, 0, 1, 0], "back and turned");
  eq(place({ rotate: [0, 0, 90] }, {}), [10, 19, 0.5, 0, -1, 0], "the model's own rotation is clockwise, as in the footprint editor");
  eq(place({ offset: [0, 2, 0], scale: [2, 1, 1] }, {}), [12, 22, 0.5, 1, 0, 0], "scale, then offset");
});

test("a tessellated STEP file becomes one mesh with each face's colour", () => {
  const m = G.flattenOcct({ success: true, meshes: [
    { color: [0.1, 0.2, 0.3], attributes: { position: { array: [0, 0, 0, 1, 0, 0, 0, 1, 0] }, normal: { array: [0, 0, 1, 0, 0, 1, 0, 0, 1] } }, index: { array: [0, 1, 2] }, brep_faces: [] },
    { attributes: { position: { array: [0, 0, 1, 1, 0, 1, 0, 1, 1, 1, 1, 1] }, normal: { array: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1] } }, index: { array: [0, 1, 2, 1, 3, 2] }, brep_faces: [{ first: 1, last: 1, color: [1, 0, 0] }] },
  ] });
  assert.strictEqual(m.pos.length, 21); assert.deepStrictEqual(Array.from(m.idx), [0, 1, 2, 3, 4, 5, 4, 6, 5]);
  near(m.col[0], 0.1, 1e-6); near(m.col[6 * 3], 1, 1e-6, "the coloured face's corner"); near(m.col[3 * 3], 0.6, 1e-6, "no colour: grey");
  assert.strictEqual(G.flattenOcct({ success: false }), null); assert.strictEqual(G.flattenOcct({ success: true, meshes: [] }), null);
});

test("generate3dGrid: lines every pitch over max(board, 100 mm) x 1.2, every fifth in the marker colour", () => {
  assert.strictEqual(G.gridLines(40, 30, 0).pos.length, 0, "NONE draws nothing");
  const g = G.gridLines(40, 30, 10);
  // horizontal: x lines at 0, ±10 … ±60 (120 mm wide), y lines likewise; vertical: x at 0..±70 (the loop's last step), z lines -50..100
  const segs = g.pos.length / 6; assert.ok(segs > 40, "a full grid: " + segs);
  for (let i = 0; i < g.pos.length; i += 3) { assert.ok(Math.abs(g.pos[i]) <= 70.001 && Math.abs(g.pos[i + 1]) <= 60.001, "inside the grid's extent"); }
  // the two lines through the centre (ii = 0) are marker lines, the next ones (ii = 1) ordinary
  near(g.col[0], 144 / 255); near(g.col[12], 72 / 255, 1e-9, "ii = 1: an ordinary line");
});
test("Follow PCB Editor / Plot Settings: the 3D layers follow the board layers shown, the models stay", () => {
  const cur = Object.assign({}, G.DEFAULT_VISIBILITY, { tht: false });
  const on = new Set(["F.Cu", "B.SilkS", "F.Fab", "User.3", "F.Paste"]);
  const v = G.visibilityFromLayers((l) => on.has(l), cur);
  assert.strictEqual(v.copperTop, true); assert.strictEqual(v.copperBottom, false); assert.strictEqual(v.silkTop, false); assert.strictEqual(v.silkBottom, true);
  assert.strictEqual(v.paste, true); assert.strictEqual(v.tht, false, "models untouched");
  assert.deepStrictEqual(v.extra.sort(), ["F.Fab", "User.3"]);
});
test("Models marked DNP: the DNP parts come back flagged only when asked for", () => {
  const doc = K.parseDoc(HEAD + "\n" + OUTLINE + "\n" + FP("U9", "10 10", "smd dnp", SMD_PADS) + ")", "kicad_pcb");
  assert.strictEqual(G.boardBodies(doc).length, 0);
  const all = G.boardBodies(doc, true); assert.strictEqual(all.length, 1); assert.strictEqual(all[0].dnp, true);
});

// a 1x5 pin header as KiCad's library draws it: pin 1 at the origin, the pins down the page (model -Y), each lead
// from 3 mm under the board to 8.5 mm over it
function headerMesh(n) {
  const pos = [];
  for (let i = 0; i < n; i++) for (const z of [-3, 0, 2.5, 8.5]) for (const [dx, dy] of [[-0.32, -0.32], [0.32, -0.32], [0.32, 0.32], [-0.32, 0.32]]) pos.push(dx, -2.54 * i + dy, z);
  const f = new Float32Array(pos); return { pos: f, nrm: new Float32Array(f.length), col: new Float32Array(f.length), idx: new Uint32Array(0) };
}
const headerPads = (sign) => Array.from({ length: 5 }, (_, i) => ({ num: String(i + 1), x: 0, y: sign * 2.54 * i, w: 1.7, h: 1.7, drill: true }));
const plainRef = { name: "Connector_PinHeader_2.54mm/PinHeader_1x05_P2.54mm_Vertical", offset: [0, 0, 0], scale: [1, 1, 1], rotate: [0, 0, 0], source: "kicad", url: "" };

test("modelFit: a header's model lands on pin 1 and on the farthest pin, front and back (KiCad's flipped frame)", () => {
  const front = G.modelFit(headerMesh(5), plainRef, false, headerPads(1));
  assert.ok(front.ok); assert.deepStrictEqual(front.checked, ["1", "5"]);
  // FOOTPRINT::Flip mirrors the pads' local Y: on the back the pads run up the page and the model follows
  assert.ok(G.modelFit(headerMesh(5), plainRef, true, headerPads(-1)).ok);
});

test("modelFit: pin 1 alone is not enough; a model turned half a turn about pin 1 misses the far pin and modelTurn finds the turn", () => {
  // a back footprint written in the other frame (local X mirrored, angle negated): same pads on the board, model half a turn off
  const f = G.modelFit(headerMesh(5), plainRef, true, headerPads(1));
  assert.ok(!f.ok); assert.deepStrictEqual(f.off.map((o) => o.pad), ["5"]); assert.ok(f.off[0].mm > 8);
  assert.strictEqual(G.modelTurn(headerMesh(5), plainRef, true, headerPads(1)), 180);
  const turned = Object.assign({}, plainRef, { rotate: [0, 0, 180] });
  assert.ok(G.modelFit(headerMesh(5), turned, true, headerPads(1)).ok);
});

// ---------------------------------------------------------------- layers3d.ts: KiCad's per-layer 3D geometry
// (board_adapter.cpp InitSettings, create_layer_items.cpp, create_scene.cpp, render_3d_opengl.cpp)
const L3_HEAD = (layers, setup) => `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6))
 (layers ${layers})
 (setup ${setup || ""} (pad_to_mask_clearance 0))
 (net 0 "")
 (gr_rect (start 0 0) (end 20 10) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts"))`;
const L3_2 = `(0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (7 "B.SilkS" user) (1 "F.Mask" user) (3 "B.Mask" user) (13 "F.Paste" user) (15 "B.Paste" user) (25 "Edge.Cuts" user) (17 "Dwgs.User" user)`;
const L3_STACK = `(stackup (layer "F.SilkS" (type "Top Silk Screen")) (layer "F.Paste" (type "Top Solder Paste")) (layer "F.Mask" (type "Top Solder Mask") (thickness 0.012))
  (layer "F.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4"))
  (layer "In1.Cu" (type "copper") (thickness 0.0175)) (layer "dielectric 2" (type "core") (thickness 1.0) (material "FR4"))
  (layer "In2.Cu" (type "copper") (thickness 0.0175)) (layer "dielectric 3" (type "prepreg") (thickness 0.1) (material "FR4") addsublayer (thickness 0.1) (material "FR4"))
  (layer "B.Cu" (type "copper") (thickness 0.07)) (layer "B.Mask" (type "Bottom Solder Mask") (thickness 0.02)) (layer "B.Paste" (type "Bottom Solder Paste")) (layer "B.SilkS" (type "Bottom Silk Screen")))`;
const l3doc = (body, layers, setup) => K.parseDoc(`${L3_HEAD(layers || L3_2, setup)}\n${body}\n)`, "kicad_pcb");
const zOf = (s, l) => s.z.get(l);

test("layers3d: InitSettings Z ranges from a 4-layer stackup", () => {
  const d = l3doc("", L3_2.replace('(2 "B.Cu" signal)', '(2 "B.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal)'), L3_STACK);
  const s = G.stack3D(d);
  // body: the dielectrics (with sub-layers) and the inner copper; outer copper and masks from their own rows
  near(s.body, 0.2 + 0.0175 + 1.0 + 0.0175 + 0.2, 1e-9, "body"); near(s.fCu, 0.035, 1e-9); near(s.bCu, 0.07, 1e-9); near(s.fMask, 0.012, 1e-9); near(s.bMask, 0.02, 1e-9);
  const T = s.body;
  near(zOf(s, "F.Cu").bot, T / 2, 1e-9); near(zOf(s, "F.Cu").top, T / 2 + 0.035, 1e-9);
  near(zOf(s, "In1.Cu").bot, T / 2 - T / 3, 1e-9); near(zOf(s, "In1.Cu").top, T / 2 - T / 3 + 0.035, 1e-9, "front half: + front copper");
  near(zOf(s, "In2.Cu").bot, T / 2 - 2 * T / 3, 1e-9); near(zOf(s, "In2.Cu").top, T / 2 - 2 * T / 3 - 0.07, 1e-9, "back half: − back copper");
  near(zOf(s, "B.Cu").bot, -T / 2, 1e-9); near(zOf(s, "B.Cu").top, -T / 2 - 0.07, 1e-9);
  const ft = T / 2 + 0.035, bt = -T / 2 - 0.07, off = 0.025 * 1.1;
  near(zOf(s, "F.Mask").bot, ft, 1e-9); near(zOf(s, "F.Mask").top, ft + 0.012, 1e-9);
  near(zOf(s, "B.Mask").bot, bt, 1e-9); near(zOf(s, "B.Mask").top, bt - 0.02, 1e-9);
  near(zOf(s, "F.Paste").top, ft + 0.04, 1e-9); near(zOf(s, "B.Paste").top, bt - 0.04, 1e-9);
  near(zOf(s, "F.SilkS").bot, ft + off, 1e-6); near(zOf(s, "F.SilkS").top, ft + off + 0.025, 1e-6);
  near(zOf(s, "B.SilkS").bot, bt - off, 1e-6); near(zOf(s, "B.SilkS").top, bt - off - 0.025, 1e-6);
  near(zOf(s, "Dwgs.User").bot, ft + 2 * off, 1e-6); near(zOf(s, "B.Fab").bot, bt - 2 * off, 1e-6); near(zOf(s, "User.7").top, ft + 2 * off + 0.025, 1e-6);
  // render.board_layer_thickness_scale scales the substrate only
  const s2 = G.stack3D(d, 2); near(s2.body, 2 * T, 1e-9); near(zOf(s2, "F.Mask").top - zOf(s2, "F.Mask").bot, 0.012, 1e-9);
  // getLayerZPos orders a back layer's range
  const bz = G.layerZPos(s, "B.Cu"); assert(bz.top > bz.bot); near(bz.top, -T / 2, 1e-9);
  // no (stackup): BuildDefaultStackupList for the board thickness: 1.6 less 2 × 35 µm copper and 2 × 10 µm mask
  near(G.stack3D(l3doc("")).body, 1.51, 1e-9);
});

const PTH = `(footprint "L:P" (layer "F.Cu") (at 5 5) (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask")))`;
const meshOf = (b, layer, kind) => b.meshes.find((m) => m.layer === layer && (!kind || m.kind === kind));
const ringArea = (ro, ri) => Math.PI * (ro * ro - ri * ri);

test("layers3d: a through-hole pad: copper ring less the hole, mask opening, barrel, body hole", () => {
  const b = G.board3D(l3doc(PTH));
  const cu = meshOf(b, "F.Cu", "copper"); assert(cu, "F.Cu mesh");
  // the copper is culled by the through-hole OD object (drill / 2 + plating / 2)
  const rOD = 0.4 + 0.01;
  near(G.polysArea(cu.polys), ringArea(0.8, rOD), 0.01, "F.Cu area");
  const P = G.nestPolys(cu.polys); assert.strictEqual(P.length, 1); assert.strictEqual(P[0].holes.length, 1, "one hole");
  const n = P[0].outer.length, h = P[0].holes[0].length;
  // earcut: n + h triangles a face for a polygon with one hole, both faces, and the hole's wall (render.opengl_copper_thickness off)
  assert.strictEqual(cu.tris.count, 2 * (n + h) + 2 * h, "triangles");
  near(cu.tris.faceArea(1), G.polysArea(cu.polys), 1e-6, "top face area"); near(cu.tris.faceArea(-1), G.polysArea(cu.polys), 1e-6, "bottom face area");
  near(cu.zBot, b.stack.body / 2, 1e-9); near(cu.zTop, b.stack.body / 2 + 0.035, 1e-9);
  // with the copper thickness option the outer edge gets its wall too
  const t = meshOf(G.board3D(l3doc(PTH), { ...G.DEFAULT_RENDER_OPTIONS, copperThickness: true }), "F.Cu", "copper");
  assert.strictEqual(t.tris.count, 2 * (n + h) + 2 * h + 2 * n);
  // the solder mask is the board less its opening (pad_to_mask_clearance 0) and the hole
  const mask = meshOf(b, "F.Mask", "mask"); near(G.polysArea(mask.polys), 200 - Math.PI * 0.8 * 0.8, 0.02, "mask");
  near(mask.zTop - mask.zBot, 0.025, 1e-9, "renderSolderMaskLayer: non-copper thickness");
  // generateSimplePlatedHoleShells: drill / 2 … drill / 2 + 20 µm, F.Cu top to B.Cu bottom
  const bar = meshOf(b, "barrels"); assert(bar, "barrels");
  near(G.polysArea(bar.polys), ringArea(0.42, 0.4), 0.003, "barrel ring");
  near(bar.zTop, b.stack.body / 2 + 0.035, 1e-9); near(bar.zBot, -b.stack.body / 2 - 0.035, 1e-9);
  // the board with holes: the outline less the TH OD polygon (drill / 2 + plating)
  const body = meshOf(b, "board", "body"); near(G.polysArea(body.polys), 200 - Math.PI * 0.42 * 0.42, 0.01, "body");
  near(body.zTop, b.stack.body / 2, 1e-9); near(body.zBot, -b.stack.body / 2, 1e-9);
  // materials: copper by the finish colour's shininess guess, the body and mask transparent by their alpha
  const cm = G.layerMaterial({ layer: "F.Cu", kind: "copper" }, G.DEFAULT_RENDER_OPTIONS); near(cm.shininess, 0.40 * 128, 1e-6, "|r − g| below 0.15: the 0.4 end");
  near(G.layerMaterial({ layer: "F.Cu", kind: "copper" }, G.DEFAULT_RENDER_OPTIONS).specular[0], 0.75 * 0.75 + 0.25, 1e-6);
  near(G.layerMaterial({ layer: "F.Mask", kind: "mask" }, G.DEFAULT_RENDER_OPTIONS).transparency, 1 - 0.83, 1e-6);
  near(G.layerMaterial({ layer: "board", kind: "body" }, G.DEFAULT_RENDER_OPTIONS).transparency, 1 - 0.90, 1e-6);
});

const SILK = `(gr_line (start 2 5) (end 8 5) (stroke (width 0.2) (type solid)) (layer "F.SilkS"))`;
const SMD = `(footprint "L:S" (layer "F.Cu") (at 5 5) (pad "1" smd rect (at 0 0) (size 2 1) (layers "F.Cu" "F.Mask" "F.Paste")))`;

test("layers3d: silkscreen clipped at the solder mask edges and at via annuli", () => {
  const plain = meshOf(G.board3D(l3doc(SILK + SMD)), "F.SilkS", "silk");
  const full = 6 * 0.2 + Math.PI * 0.01;
  near(G.polysArea(plain.polys), full, 0.003, "render.subtract_mask_from_silk off: the whole line");
  const clipped = meshOf(G.board3D(l3doc(SILK + SMD), { ...G.DEFAULT_RENDER_OPTIONS, subtractMaskFromSilk: true }), "F.SilkS", "silk");
  near(G.polysArea(clipped.polys), full - 2 * 0.2, 0.003, "the 2 mm mask opening cut out of the line");
  assert.strictEqual(G.nestPolys(clipped.polys).length, 2, "two pieces left");
  // a via under the silk: the TH OD object (0.4 / 2 + 10 µm) or, clipped at annuli, the via's pad (0.8 / 2)
  const VIA = `(gr_line (start 12 5) (end 18 5) (stroke (width 0.2) (type solid)) (layer "F.SilkS")) (via (at 15 5) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 0) (uuid "aaaaaaaa-0000-0000-0000-000000000009"))`;
  const a0 = G.polysArea(meshOf(G.board3D(l3doc(VIA)), "F.SilkS").polys);
  const a1 = G.polysArea(meshOf(G.board3D(l3doc(VIA), { ...G.DEFAULT_RENDER_OPTIONS, clipSilkOnViaAnnuli: true }), "F.SilkS").polys);
  const chord = (r) => { const y = 0.1; return 2 * (r * r * Math.asin(y / r) + y * Math.sqrt(r * r - y * y)); };   // a 0.2 band through a circle
  near(full - a0, chord(0.21), 0.003, "hole OD"); near(full - a1, chord(0.4), 0.004, "via annulus");
  // the silk is clipped to the board (anti-board) unless off-board silk is shown
  const OFF = `(gr_line (start 18 5) (end 24 5) (stroke (width 0.2) (type solid)) (layer "F.SilkS"))`;
  near(G.polysArea(meshOf(G.board3D(l3doc(OFF)), "F.SilkS").polys), 2 * 0.2 + Math.PI * 0.01 / 2, 0.003, "clipped at x = 20");
  near(G.polysArea(meshOf(G.board3D(l3doc(OFF), { ...G.DEFAULT_RENDER_OPTIONS, showOffBoardSilk: true }), "F.SilkS").polys), full, 0.003, "off-board silk");
  // a user layer is not a physical layer: not clipped
  const DW = `(gr_line (start 18 5) (end 24 5) (stroke (width 0.2) (type solid)) (layer "Dwgs.User"))`;
  near(G.polysArea(meshOf(G.board3D(l3doc(DW)), "Dwgs.User", "user").polys), full, 0.003);
});

test("layers3d: plated and bare copper, zones, paste and via covers", () => {
  const Z = `(zone (net 0) (net_name "") (layer "F.Cu") (uuid "aaaaaaaa-0000-0000-0000-00000000000a") (hatch edge 0.5) (connect_pads (clearance 0.5)) (min_thickness 0.25) (fill yes)
    (polygon (pts (xy 12 2) (xy 18 2) (xy 18 8) (xy 12 8))) (filled_polygon (layer "F.Cu") (pts (xy 12 2) (xy 18 2) (xy 18 8) (xy 12 8))))`;
  const b = G.board3D(l3doc(SMD + Z));
  near(G.polysArea(meshOf(b, "F.Cu", "copper").polys), 2 + 36, 1e-6, "pad and zone");
  near(G.polysArea(meshOf(G.board3D(l3doc(SMD + Z), { ...G.DEFAULT_RENDER_OPTIONS, showZones: false }), "F.Cu", "copper").polys), 2, 1e-6, "render.show_zones off");
  // "Use bare copper color for unplated copper": the copper under a mask opening is plated, the rest bare
  const d = G.board3D(l3doc(SMD + Z), { ...G.DEFAULT_RENDER_OPTIONS, differentiatePlatedCopper: true });
  near(G.polysArea(meshOf(d, "F.Cu", "plated").polys), 2, 1e-6); near(G.polysArea(meshOf(d, "F.Cu", "copper").polys), 36, 1e-6);
  near(G.layerMaterial({ layer: "F.Cu", kind: "copper" }, { ...G.DEFAULT_RENDER_OPTIONS, differentiatePlatedCopper: true }).diffuse[0], 184 / 255, 1e-9);
  const paste = meshOf(b, "F.Paste", "paste"); near(G.polysArea(paste.polys), 2, 1e-6); near(paste.zTop - paste.zBot, 0.04, 1e-9);
  // a tented via gets a cover disk of drill / 2 + 2 × plating with the mask (generateViaCovers)
  const v = G.board3D(l3doc(`(via (at 15 5) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 0) (uuid "aaaaaaaa-0000-0000-0000-00000000000b"))`, undefined, "(tenting (front yes) (back no))"));
  const cover = meshOf(v, "F.Mask", "cover"); assert(cover, "front cover");
  // generateDisk with GetCircleSegmentCount( drill ) sides: 14 for a 0.4 mm drill at the 5 µm error
  near(cover.tris.faceArea(1), 0.5 * 14 * 0.24 * 0.24 * Math.sin(2 * Math.PI / 14), 1e-6, "cover disk");
  assert(!meshOf(v, "B.Mask", "cover"), "untented back: no cover");
});

test("layers3d: backdrill and counterbore: complex barrels, cut-outs and plugs", () => {
  const BD = `(via (at 15 5) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (backdrill (size 0.6) (layers "B.Cu" "In1.Cu")) (net 0) (uuid "aaaaaaaa-0000-0000-0000-00000000000c"))
    (footprint "L:C" (layer "F.Cu") (at 5 5) (pad "1" thru_hole circle (at 0 0) (size 2 2) (drill 1) (front_post_machining counterbore (size 1.6) (depth 0.3)) (layers "*.Cu" "*.Mask")))`;
  const layers = L3_2.replace('(2 "B.Cu" signal)', '(2 "B.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal)');
  const b = G.board3D(l3doc(BD, layers, L3_STACK));
  const body = meshOf(b, "board", "body");
  // the counterbore (r 0.8) is cut out of the body, larger than the pad's TH OD
  near(G.polysArea(body.polys), 200 - Math.PI * 0.8 * 0.8 - Math.PI * (0.3 + 0.02) ** 2, 0.02, "body less counterbore and the backdrill");
  const bar = meshOf(b, "barrels"); assert(bar && bar.tris.count > 0, "complex barrels");
  const plugs = meshOf(b, "plugs"); assert(plugs && plugs.tris.count > 0, "post-machining plugs");
  // the plugs stay inside the body's Z
  for (let i = 2; i < plugs.tris.pos.length; i += 3) assert(plugs.tris.pos[i] <= b.stack.body / 2 + 1e-9 && plugs.tris.pos[i] >= -b.stack.body / 2 - 1e-9);
  // the counterbore is culled out of the front copper and the front silk
  near(G.polysArea(meshOf(b, "F.Cu", "copper").polys), Math.PI * (1 - 0.64) + ringArea(0.4, 0.2 + 0.01), 0.03, "F.Cu: pad less counterbore, via ring less hole");
});

test("the board built a layer at a time (boardBuilder) is the board built at once", () => {
  const whole = G.board3D(doc, G.DEFAULT_RENDER_OPTIONS);
  const b = G.boardBuilder(doc, G.DEFAULT_RENDER_OPTIONS);
  assert.deepStrictEqual(b.layerOrder.slice(0, 3), ["board", "F.Cu", "B.Cu"]);
  assert.strictEqual(b.layerOrder[b.layerOrder.length - 1], "plugs");
  // only what is asked for is built, and a step is built once
  assert.strictEqual(b.board3D.meshes.length, 0);
  const body = b.build("board"); assert(body.length >= 1 && body.every((m) => m.kind === "body"));
  assert.strictEqual(b.build("board").length, 0, "built once"); assert(b.built("board") && !b.built("F.Cu"));
  // out of order, then the rest: the same meshes as board3D's, triangle for triangle
  b.build("B.Cu"); for (const l of b.layerOrder) b.build(l);
  const key = (m) => m.layer + "/" + m.kind;
  assert.deepStrictEqual(b.board3D.meshes.map(key).sort(), whole.meshes.map(key).sort());
  for (const m of whole.meshes) { const o = b.board3D.meshes.find((x) => key(x) === key(m)); assert.strictEqual(o.tris.count, m.tris.count, key(m)); assert.deepStrictEqual(o.tris.pos, m.tris.pos, key(m)); }
});

test("a polygon with many holes is triangulated in tiles that cover exactly its area", () => {
  // a 60 x 60 pour with 30 x 30 round openings: far more corners than one tile takes
  const holes = []; for (let i = 0; i < 30; i++) for (let j = 0; j < 30; j++) holes.push(`(gr_circle (center ${1 + i * 2} ${1 + j * 2}) (end ${1.6 + i * 2} ${1 + j * 2}) (stroke (width 0) (type solid)) (fill solid) (layer "F.Mask"))`);
  const text = `${HEAD}\n${edge("(gr_rect (start 0 0) (end 60 60)")}\n${holes.join("\n")}\n)`;
  const d = K.parseDoc(text, "kicad_pcb");
  const b = G.board3D(d, G.DEFAULT_RENDER_OPTIONS, (l) => l === "F.Mask");
  const mask = b.meshes.find((m) => m.layer === "F.Mask" && m.kind === "mask"); assert(mask, "mask mesh");
  near(mask.tris.faceArea(1), G.polysArea(mask.polys), 1e-3, "top face area");
  near(mask.tris.faceArea(-1), G.polysArea(mask.polys), 1e-3, "bottom face area");
  assert(mask.polys.length === 901 && mask.polys.reduce((n, q) => n + q.length, 0) > 1500, "one outline with 900 openings, more corners than a tile");
  near(G.polysArea(mask.polys), 3600 - 900 * Math.PI * 0.36, 20, "board less the openings");
});

console.log(`viewer3d: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
