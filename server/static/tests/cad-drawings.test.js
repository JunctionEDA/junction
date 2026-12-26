// Node test for mechanical drawings: the views the modelling kernel draws of a part studio or an assembly
// (web/domains/mechanical/kernel/ops/hlr.ts, services/drawing-view.ts, drawing-holes.ts), the drawing objects
// that show them on a .jdrw sheet (web/domains/pcb/drawing/mech/*), and the SVG, PDF and DXF writers.
// It runs on the real kernel (replicad-opencascadejs), so it takes a few seconds.
// Run: node server/static/tests/cad-drawings.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");
require(path.join(server, "static", "kicad-canvas.js"));
const KC = globalThis.KiCadCanvas;

const K = load("domains/mechanical/kernel/index.ts");
const DM = load("domains/mechanical/services/_drawing-model.ts");
const F = load("domains/pcb/drawing/format.ts");
const MF = load("domains/pcb/drawing/mech/format.ts");
const G = load("domains/pcb/drawing/mech/generate.ts");
const TPL = load("domains/pcb/drawing/mech/template.ts");
const R = load("domains/pcb/fab/drawing.ts");
const BM = load("domains/pcb/fab/model.ts");
const SVG = load("domains/pcb/fab/svg.ts");
const PDF = load("domains/pcb/fab/pdf.ts");
const DXF = load("domains/pcb/fab/dxf.ts");
const D = load("shared/itemdoc/itemdoc.ts");
const BOM = load("domains/assembly/services/bom.ts");

let kernel;
async function boot() {
  if (kernel) return kernel;
  const dist = path.join(server, "node_modules", "replicad-opencascadejs", "dist");
  const init = (await import(path.join(dist, "replicad_single.js"))).default;
  kernel = new K.Kernel(await init({ wasmBinary: fs.readFileSync(path.join(dist, "replicad_single.wasm")) }));
  return kernel;
}
const rect = (x0, y0, x1, y1, p) => ({
  [`${p}1`]: { type: "point", x: x0, y: y0 }, [`${p}2`]: { type: "point", x: x1, y: y0 }, [`${p}3`]: { type: "point", x: x1, y: y1 }, [`${p}4`]: { type: "point", x: x0, y: y1 },
  [`${p}a`]: { type: "line", a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: "line", a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: "line", a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: "line", a: `${p}4`, b: `${p}1` },
});
const sketch = (id, entities) => ({ id, type: "sketch", name: id, suppressed: false, params: { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities, constraints: {} } } });
const extrude = (id, sk, depth = 10) => ({ id, type: "extrude", name: id, suppressed: false, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth, flip: false, targets: [] } });
/** A plate w × 20 × 10 with a Ø6 hole through it at (10, 10) when `hole`. */
const plate = (w, hole) => [sketch("s1", { ...rect(0, 0, w, 20, "r"), ...(hole ? { hc: { type: "point", x: 10, y: 10 }, hole: { type: "circle", center: "hc", r: 3 } } : {}) }), extrude("e1", "s1")];

async function studio(features, name = "Part") {
  const k = await boot();
  const engine = new K.RegenEngine(k, K.FEATURES);
  const r = await engine.regenerate(features, features.length);
  assert.deepEqual(r.features.filter((f) => f.status !== "ok"), [], "the part builds");
  const parts = engine.state.bodies.map((b) => ({ id: b.id, name: b.name, body: b.id, owner: b.id, mesh: r.bodies.find((x) => x.id === b.id).mesh, shape: b.shape, transform: null }));
  const revision = engine.state.bodies.map((b) => b.id + ":" + b.rev).join(",");
  return { k, engine, parts, revision, model: (extra = {}) => DM.drawingModel(k, { kind: "part", name, revision, parts, state: engine.state, ...extra }) };
}
const emptyBoard = () => BM.boardModel(KC.parseDoc('(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0") (general (thickness 1.6)) (paper "A4") (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user)) (setup (pad_to_mask_clearance 0)) (net 0 ""))', "kicad_pcb"), null);
const REF = { docId: "d1", kind: "part", path: "Plate.jpart" };
function drawing(ref = REF) {
  const doc = D.newItemDoc("drawing");
  doc.items.set("drawing", { id: "drawing", type: "drawing", units: "mm", model: ref, title: "" });
  doc.items.set("s", { id: "s", type: "sheet", name: "Sheet 1", order: "a", paper: "A3" });
  const obj = (type, props) => { const it = F.newObject(doc, type, { sheet: "s", ...props }); doc.items.set(it.id, it); return it; };
  return { doc, obj };
}
const render = (doc, data) => R.renderDrawing(doc, emptyBoard(), {}, { mech: data });
const near = (a, b, tol = 1e-4) => Math.abs(a - b) <= tol;
const lines = (g, visible) => g.edges.filter((e) => e.visible === visible && e.geom === "line");
const factsOf = (r, id) => { const o = r.objects.find((x) => x.id === id); assert.ok(o, `object ${id} is drawn`); return o; };

test("front view of a 40 x 20 x 10 block: four visible edges that make a 40 x 10 rectangle", async () => {
  const st = await studio(plate(40, false));
  const { doc, obj } = drawing();
  obj("model_view", { id: "front", x: 100, y: 100, orientation: "front", hidden: true });
  const data = await G.generateMech(doc, async () => st.model());
  assert.deepEqual(data.problems, []);
  const g = data.views.front;
  const vis = lines(g, true);
  assert.equal(vis.length, 4, "four visible lines");
  assert.equal(g.edges.filter((e) => !e.visible).length, 0, "nothing hidden behind the front face is drawn twice");
  const horiz = vis.filter((e) => near(e.pts[1], e.pts[3])), vert = vis.filter((e) => near(e.pts[0], e.pts[2]));
  assert.equal(horiz.length, 2); assert.equal(vert.length, 2);
  for (const e of horiz) assert.ok(near(Math.abs(e.pts[2] - e.pts[0]), 40), "40 wide");
  for (const e of vert) assert.ok(near(Math.abs(e.pts[3] - e.pts[1]), 10), "10 high");
  assert.ok(near(g.box[2] - g.box[0], 40) && near(g.box[3] - g.box[1], 10), "the view's box is 40 x 10");
  for (const e of vis) assert.ok(e.name && /^edge\(/.test(e.name), "every edge carries the name of the model edge it shows: " + e.name);
});

test("a through hole: hidden lines in the front and side views, a circle in the top view", async () => {
  const st = await studio(plate(40, true));
  const { doc, obj } = drawing();
  obj("model_view", { id: "front", x: 100, y: 150, orientation: "front", hidden: true });
  obj("projected_view", { id: "top", of: "front", direction: "up", x: 100, y: 80, hidden: true });
  obj("projected_view", { id: "right", of: "front", direction: "right", x: 200, y: 150, hidden: true });
  obj("model_view", { id: "plain", x: 300, y: 150, orientation: "right", hidden: false });
  const data = await G.generateMech(doc, async () => st.model());
  assert.deepEqual(data.problems, []);
  const side = data.views.right;
  const hid = lines(side, false);
  assert.equal(hid.length, 2, "the hole's two silhouette lines are hidden in the side view");
  for (const e of hid) { assert.ok(near(Math.abs(e.pts[3] - e.pts[1]), 10), "they run through the 10 mm thickness"); assert.equal(e.face, "e1:side:hole", "and name the hole's face"); }
  assert.ok(near(Math.abs(hid[0].pts[0] - hid[1].pts[0]), 6), "6 mm apart");
  assert.ok(near(side.box[2] - side.box[0], 20) && near(side.box[3] - side.box[1], 10), "the side view is 20 x 10");
  assert.equal(data.views.plain.edges.filter((e) => !e.visible).length, 0, "no hidden lines when the view has them off");
  const top = data.views.top;
  const circles = top.edges.filter((e) => e.geom === "circle" && e.visible);
  assert.equal(circles.length, 1, "one visible circle in the top view");
  assert.ok(near(circles[0].r, 3) && near(circles[0].c[0], 10) && near(circles[0].c[1], 10), "radius 3 at (10, 10)");
  assert.ok(near(top.box[2] - top.box[0], 40) && near(top.box[3] - top.box[1], 20));
  // a projected view stays in line with its parent
  const r = render(doc, data);
  const fb = factsOf(r, "front").box, tb = factsOf(r, "top").box, rb = factsOf(r, "right").box;
  assert.ok(near((fb[0] + fb[2]) / 2, (tb[0] + tb[2]) / 2, 0.6), "the top view is above the front view");
  assert.ok(tb[3] <= fb[1] + 1e-6, "third angle: the top view sits above");
  assert.ok(rb[0] >= fb[2] - 1e-6, "third angle: the right view sits to the right");
  // the holes the kernel finds
  assert.equal(top.holes.length, 1);
  assert.ok(near(top.holes[0].d, 6) && top.holes[0].through);
});

test("a section view cuts the part and hatches the cut face", async () => {
  const st = await studio(plate(40, true));
  const { doc, obj } = drawing();
  obj("model_view", { id: "top", x: 100, y: 80, orientation: "top", scale: 2 });
  obj("model_section", { id: "sec", of: "top", a: [-2, 10], b: [42, 10], x: 100, y: 160 });
  const data = await G.generateMech(doc, async () => st.model());
  assert.deepEqual(data.problems, []);
  const g = data.views.sec;
  assert.equal(g.cuts.length, 1, "one part is cut");
  assert.ok(near(g.cuts[0].area, 40 * 10 - 6 * 10, 1e-3), "the cut face is the plate less the hole: 340 mm²");
  assert.ok(g.cuts[0].loops.length >= 2, "two cut regions, either side of the hole");
  const without = D.parseItemDoc(D.serializeItemDoc(doc));
  without.items.set("sec", { ...without.items.get("sec"), hatch: false });
  const page = render(doc, data).pages[0], plain = render(without, await G.generateMech(without, async () => st.model())).pages[0];
  const count = (p) => p.items.filter((i) => i.k === "line").length;
  assert.ok(count(page) - count(plain) >= 20, `the hatch draws many lines (${count(page)} against ${count(plain)})`);
  const sec = factsOf(render(doc, data), "sec");
  assert.equal(sec.facts.cut_parts, 1);
  // the cut line with its arrows and letters is drawn on the parent view
  assert.ok(SVG.writeSvg(page).length > 2000);
});

test("a dimension attached to an edge reads 40, follows the model to 50, and dangles when the edge is gone", async () => {
  const a = await studio(plate(40, true));
  const { doc, obj } = drawing();
  obj("model_view", { id: "front", x: 120, y: 120, orientation: "front", scale: 2 });
  let data = await G.generateMech(doc, async () => a.model());
  const bottom = lines(data.views.front, true).find((e) => near(e.pts[1], 0) && near(e.pts[3], 0));
  assert.ok(bottom && bottom.name, "the bottom edge has a name");
  obj("model_dim", { id: "dw", view: "front", kind: "linear", a: { edge: bottom.name }, direction: "horizontal", offset: -10 });
  obj("model_dim", { id: "tol", view: "front", kind: "linear", a: { edge: bottom.name }, direction: "horizontal", offset: -20, tol: { type: "sym", plus: 0.1 }, prefix: "2x " });
  const cache = new G.MechCache();
  data = await G.generateMech(doc, async () => a.model(), cache);
  let r = render(doc, data);
  assert.equal(factsOf(r, "dw").facts.value, 40);
  assert.equal(factsOf(r, "dw").facts.text, "40.00");
  assert.match(factsOf(r, "tol").facts.text, /^2x 40\.00 ?±0\.10?$/);
  // the same revision is answered from the cache: the kernel is not asked again
  let asked = 0;
  const counted = () => { const m = a.model(); const view = m.view; m.view = (...x) => { asked++; return view(...x); }; return m; };
  await G.generateMech(doc, async () => counted(), cache);
  assert.equal(asked, 0, "views are cached by the model's revision");
  // the model changes: 40 → 50
  const b = await studio(plate(50, true));
  assert.notEqual(b.revision + "|50", a.revision + "|40");
  data = await G.generateMech(doc, async () => DM.drawingModel(b.k, { kind: "part", name: "Part", revision: "rev-50", parts: b.parts, state: b.engine.state }), cache);
  r = render(doc, data);
  assert.equal(factsOf(r, "dw").facts.value, 50, "the dimension follows the model");
  assert.equal(factsOf(r, "dw").facts.text, "50.00");
  assert.ok(!factsOf(r, "dw").problem);
  // an override text is kept as written
  doc.items.set("tol", { ...doc.items.get("tol"), text: "SEE NOTE 2" });
  assert.equal(factsOf(render(doc, data), "tol").facts.text, "SEE NOTE 2");
  // the edge is gone: the dimension is dangling, and says so
  doc.items.set("dw", { ...doc.items.get("dw"), a: { edge: "edge(gone:side:a|gone:start:a)" } });
  r = render(doc, data);
  assert.match(factsOf(r, "dw").problem || "", /dangling|no longer|not found|gone/i);
  assert.ok(r.problems.length >= 1);
});

test("hole callout, hole table, centre mark and tolerance on a diameter", async () => {
  const st = await studio(plate(40, true));
  const { doc, obj } = drawing();
  obj("model_view", { id: "top", x: 120, y: 120, orientation: "top", scale: 2, hidden: true });
  obj("model_dim", { id: "dd", view: "top", kind: "diameter", a: { face: "e1:side:hole" }, offset: 10, tol: { type: "sym", plus: 0.05 } });
  obj("center_mark", { id: "cm", view: "top", at: { face: "e1:side:hole" } });
  obj("hole_callout", { id: "hc", view: "top", at: { face: "e1:side:hole" }, x: 180, y: 80 });
  obj("hole_table", { id: "ht", view: "top", x: 20, y: 20 });
  obj("gdt_frame", { id: "gd", view: "top", at: { point: [40, 10] }, x: 240, y: 120, symbol: "flatness", tolerance: "0.05", datums: ["A"] });
  obj("datum_tag", { id: "dt", view: "top", at: { point: [0, 10] }, letter: "A", x: 60, y: 140 });
  obj("leader_note", { id: "ln", view: "top", at: { point: [30, 15] }, x: 200, y: 150, text: "DEBURR" });
  obj("revision_table", { id: "rv", x: 300, y: 20, rows: { r1: { rev: "A", description: "First issue", date: "2026-12-26", by: "CN", order: "a" } } });
  const data = await G.generateMech(doc, async () => st.model());
  const r = render(doc, data);
  assert.deepEqual(r.problems, []);
  assert.equal(factsOf(r, "dd").facts.text, "Ø6.00 ±0.05");
  assert.equal(factsOf(r, "hc").facts.text, "Ø6.00 THRU");
  assert.equal(factsOf(r, "ht").facts.holes.length, 1);
  assert.equal(factsOf(r, "ht").facts.holes[0].size, "Ø6.00 THRU");
  for (const id of ["cm", "gd", "dt", "ln", "rv"]) assert.ok(!factsOf(r, id).problem, id);
});

test("an assembly: the BOM table's rows are the assembly's, balloons carry their item numbers, an exploded view moves the parts", async () => {
  const plateSt = await studio(plate(40, true), "Plate");
  const pinSt = await studio([sketch("s1", { c: { type: "point", x: 0, y: 0 }, o: { type: "circle", center: "c", r: 2.9 } }), extrude("e1", "s1", 16)], "Pin");
  const docs = [{ docId: "plate", path: "Plate.jpart", docType: "part_studio" }, { docId: "pin", path: "Pin.jpart", docType: "part_studio" }];
  const at = (x, y, z) => [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z];
  const inst = (id, name, docId, body, transform, order) => ({ id, type: "instance", name, order, source: { kind: "part", docId, body }, transform });
  const instances = [
    inst("i1", "Plate", "plate", plateSt.parts[0].body, at(0, 0, 0), "a"),
    inst("i2", "Pin", "pin", pinSt.parts[0].body, at(10, 10, -3), "b"),
    inst("i3", "Pin <2>", "pin", pinSt.parts[0].body, at(30, 10, -3), "c"),
  ];
  const rows = BOM.combinedBom({ instances, docs, parts: { plate: { [plateSt.parts[0].body]: { name: "Plate", material: "Aluminium 6061" } }, pin: { [pinSt.parts[0].body]: { name: "Pin", material: "Steel" } } } });
  assert.equal(rows.length, 2, "the assembly's own BOM has two rows");
  const k = await boot();
  const parts = instances.map((i) => { const src = i.source.docId === "plate" ? plateSt.parts[0] : pinSt.parts[0]; return { ...src, id: i.id, name: i.name, owner: i.id, transform: i.transform }; });
  const model = () => DM.drawingModel(k, { kind: "assembly", name: "Fixture", revision: "r1", parts, bom: async () => rows, explodes: [{ id: "x1", name: "Exploded", offsets: { i2: [0, 0, 30], i3: [0, 0, 30] } }] });
  const ref = { docId: "asm", kind: "assembly", path: "Fixture.jasm" };
  const { doc, obj } = drawing(ref);
  obj("model_view", { id: "front", x: 100, y: 200, orientation: "front", scale: 2, hidden: true });
  obj("model_view", { id: "boom", x: 260, y: 180, orientation: "front", scale: 2, explode: "Exploded" });
  obj("model_bom", { id: "bom", x: 280, y: 20 });
  obj("balloon", { id: "b1", view: "front", part: "i1", x: 60, y: 230 });
  obj("balloon", { id: "b2", view: "front", part: "i3", x: 150, y: 170 });
  const data = await G.generateMech(doc, async () => model());
  assert.deepEqual(data.problems, []);
  const r = render(doc, data);
  assert.deepEqual(r.problems, []);
  const bom = factsOf(r, "bom");
  assert.equal(bom.facts.rows, rows.length);
  assert.equal(bom.facts.parts, 3);
  assert.deepEqual(data.boms.asm.map((x) => [x.item, x.name, x.quantity]), rows.map((x) => [x.item, x.name, x.quantity]), "the table's rows are the assembly's BOM rows");
  const pinRow = rows.find((x) => x.name === "Pin"), plateRow = rows.find((x) => x.name === "Plate");
  assert.equal(pinRow.quantity, 2);
  assert.equal(factsOf(r, "b1").facts.item, plateRow.item);
  assert.equal(factsOf(r, "b2").facts.item, pinRow.item);
  // the pins stand 3 below the plate and 3 above: the assembled view is 16 high; exploded, the pins are 30 higher, so 43
  const g = data.views.front, e = data.views.boom;
  assert.ok(near(g.box[3] - g.box[1], 16, 1e-3), `assembled height ${g.box[3] - g.box[1]}`);
  assert.ok(near(e.box[3] - e.box[1], 43, 1e-3), `exploded height ${e.box[3] - e.box[1]}`);
  assert.ok(g.edges.some((x) => x.part === "i2") && g.edges.some((x) => x.part === "i1"), "edges say which instance they belong to");
  const svg = SVG.writeSvg(r.pages[0]);
  assert.ok(svg.includes("<svg") && svg.length > 5000);
});

test("standard views in one step, and the SVG, PDF and DXF hold them", async () => {
  const st = await studio(plate(40, true), "Plate");
  const doc = TPL.newModelDrawing(REF, { box: [0, 0, 0, 40, 20, 10] }, { title: "Plate" });
  const types = [...doc.items.values()].map((i) => i.type);
  assert.equal(types.filter((t) => t === "model_view").length, 2, "a front and an isometric view");
  assert.equal(types.filter((t) => t === "projected_view").length, 2, "top and right, projected from the front");
  assert.ok(types.filter((t) => t === "model_dim").length >= 3, "the overall dimensions");
  for (const it of doc.items.values()) if (MF.isMechType(it.type)) assert.ok(!F.objectProblem(doc, it), `${it.type} is well formed`);
  const model = () => st.model({ props: async () => ({ name: "Plate", material: "Aluminium 6061", mass: 0.0209, partNumber: "PL-001", revision: "B" }) });
  const data = await G.generateMech(doc, async () => model());
  assert.deepEqual(data.problems, []);
  const r = render(doc, data);
  assert.deepEqual(r.problems, []);
  const values = r.objects.filter((o) => o.type === "model_dim").map((o) => o.facts.value).sort((x, y) => x - y);
  assert.deepEqual(values, [10, 20, 40], "overall width, depth and height");
  const page = r.pages[0];
  // the page holds the view's edges: lines of the 40 mm width at the view's scale, and the hole's circle
  const front = [...doc.items.values()].find((i) => i.type === "model_view" && i.orientation === "front");
  const wide = page.items.filter((i) => i.k === "line" && i.pts.length === 2 && near(Math.abs(i.pts[1][0] - i.pts[0][0]), 40 * front.scale, 1e-3) && near(i.pts[0][1], i.pts[1][1]));
  assert.ok(wide.length >= 4, "the 40 mm edges are on the page at the view's scale");
  const svg = SVG.writeSvg(page);
  assert.ok(svg.startsWith("<?xml") || svg.startsWith("<svg"));
  assert.ok((svg.match(/<(path|line|polyline|circle)/g) || []).length > 60, "the SVG holds the drawing's strokes");
  const pdf = Buffer.from(PDF.writePdf({ title: "Plate", pages: r.pages }));
  assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.ok(pdf.length > 4000, "the PDF holds the page");
  const dxf = DXF.writeDxf([{ name: "DRAWING", color: 7, page }], {});
  assert.ok(/\nLINE\n|\nLWPOLYLINE\n|\nPOLYLINE\n/.test(String(dxf)), "the DXF holds lines");
  // the title block reads the part's properties
  const text = JSON.stringify(R.titleFieldsFor ? R.titleFieldsFor(doc, data) : data.props);
  assert.ok(text.includes("Aluminium 6061") && text.includes("PL-001"));
});

test("the document keeps to the item-document rules: unknown items and keys survive, mechanical types validate", () => {
  const { doc, obj } = drawing();
  obj("model_view", { id: "v", x: 10, y: 10, orientation: "front", futureKey: { a: 1 } });
  doc.items.set("zz", { id: "zz", type: "something_newer", payload: [1, 2, 3] });
  const back = D.parseItemDoc(D.serializeItemDoc(doc));
  assert.deepEqual(back.items.get("zz"), { id: "zz", type: "something_newer", payload: [1, 2, 3] });
  assert.deepEqual(back.items.get("v").futureKey, { a: 1 });
  assert.ok(F.isObjectType("model_view") && F.isObjectType("board_view") && !F.isObjectType("something_newer"));
  assert.ok(F.OBJECT_TYPES.every((o) => !MF.isMechType(o.type)), "the board editor's Place menu is unchanged");
  assert.match(F.objectProblem(back, { ...back.items.get("v"), orientation: "sideways" }), /orientation/);
  // an unknown item on a sheet does not stop the render
  const r = R.renderDrawing(back, emptyBoard(), {}, { mech: null });
  assert.ok(r.pages.length === 1);
});

test("the drawings tool: a part drawing with the standard views in one call, geometry to attach to, a dimension, SVG, DXF and PDF", async () => {
  // the writers as built from the sources (static/dist/fab.js is the built copy the server uses)
  try { require(path.join(server, "static", "pcb-tools.js")); } catch { /* not built: the writers below do not need it */ }
  load("domains/pcb/fab/index.ts");
  const M = load("domains/pcb/mcp/drawings.ts");
  const st = await studio(plate(40, true), "Plate");
  const project = { projectId: "p", name: "mech", role: "editor", docs: [{ docId: "m1", path: "Plate.jpart", docType: "part_studio" }] };
  const held = new Map();
  const deps = {
    conn: () => ({ base: "", token: "", agent: "" }), site: "", boardContext: async () => { throw new Error("no board"); },
    open: (e) => ({ doc: async () => { const h = held.get(e.docId); if (!h.doc) h.doc = D.parseItemDoc(h.text, "drawing"); return h.doc; }, commit: async (ch) => { D.applyChanges(held.get(e.docId).doc, ch); } }),
    create: async (p, text) => { const e = { docId: `d${held.size + 1}`, path: p, docType: "drawing" }; held.set(e.docId, { text, doc: null }); project.docs.push(e); return e; },
    store: async () => { throw new Error("not here"); },
    model: async () => st.model({ props: async () => ({ name: "Plate", material: "Aluminium 6061", mass: 0.0209 }) }),
  };
  const call = async (args) => (await M.drawingsTool({ args, canWrite: true, project }, deps, { local: true }));
  const list = (await call({ action: "list" })).result;
  assert.ok(JSON.stringify(list).includes("model_view"), "list names the mechanical object types");
  const made = (await call({ action: "create", model: "Plate" })).result;
  assert.match(made.created, /\.jdrw$/);
  const got = (await call({ action: "get" })).result;
  const objs = got.sheets[0].objects;
  assert.equal(objs.filter((o) => o.type === "model_view").length, 2);
  assert.equal(objs.filter((o) => o.type === "projected_view").length, 2);
  assert.deepEqual(objs.filter((o) => o.type === "model_dim").map((o) => o.from_model.value).sort((x, y) => x - y), [10, 20, 40]);
  assert.ok(!JSON.stringify(got).includes('"problem"'), "nothing is reported wrong");
  const front = objs.find((o) => o.type === "model_view");
  const geo = (await call({ action: "view_geometry", id: front.id })).result;
  const text = JSON.stringify(geo);
  assert.ok(/edge\(e1:/.test(text), "the view's edges are listed by their geometry names");
  // a dimension on a named edge, added by the tool
  const top = objs.find((o) => o.type === "projected_view");
  const added = (await call({ action: "add", type: "model_dim", props: { view: top.id, kind: "diameter", a: { face: "e1:side:hole" }, offset: 8 } })).result;
  const dim = added.sheets[0].objects.find((o) => o.id === added.changed[0]);
  assert.equal(dim.from_model.text, "Ø6.00");
  await assert.rejects(call({ action: "add", type: "model_dim", props: { view: top.id, colour: "red" } }), /no property "colour"/);
  const shown = await call({ action: "render" });
  assert.ok(shown.svg && shown.svg.length > 5000, "render gives the sheet as SVG");
  const svg = (await call({ action: "export", format: "svg" })).result;
  assert.equal(svg.files.length, 1); assert.ok(svg.files[0].text.includes("<svg"));
  const dxf = (await call({ action: "export", format: "dxf" })).result;
  assert.ok(/\nLINE\n|POLYLINE/.test(dxf.files[0].text));
  const pdf = await call({ action: "export" });
  assert.equal(Buffer.from(pdf.pdf, "base64").subarray(0, 5).toString("latin1"), "%PDF-");
  // removing a view removes what hangs on it
  const gone = (await call({ action: "remove", id: front.id })).result;
  assert.equal(gone.sheets[0].objects.filter((o) => o.type === "projected_view" || o.type === "model_dim").length, 0);
  // and the standard views come back in one step
  const again = (await call({ action: "standard_views", hidden: true })).result;
  assert.equal(again.sheets[0].objects.filter((o) => o.type === "projected_view").length, 2);
});
