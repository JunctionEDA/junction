// drawings.test.js — the Draftsman drawing documents (web/domains/pcb/drawing/format.ts), their pages drawn from the
// board (web/domains/pcb/fab/drawing.ts through KiCadFab), and the MCP / harness `drawings` tool (mcp/drawings.ts).
// `npm run build` must have produced static/dist/fab.js first.  Run: node server/static/tests/drawings.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
require(path.join(__dirname, "..", "dist", "fab.js"));
const K = globalThis.KiCadCanvas, FAB = globalThis.KiCadFab;
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (...rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };
const F = load("domains", "pcb", "drawing", "format.ts");
const M = load("domains", "pcb", "mcp", "drawings.ts");
const D = load("shared", "itemdoc", "itemdoc.ts");

let passed = 0, failed = 0; const pending = [];
function test(name, fn) { pending.push(Promise.resolve().then(fn).then(() => { passed++; console.log("  ok  ", name); }, (e) => { failed++; console.error("FAIL", name + ":", (e.stack || String(e)).split("\n").slice(0, 6).join("\n    ")); })); }

// a 40 x 30 mm two-layer board: parts on both sides, a header with plated holes, a mounting hole, vias
const fp = (ref, value, at, side, body) => `(footprint "Lib:${ref}" (layer "${side}") (uuid "f-${ref}") (at ${at})
  (property "Reference" "${ref}" (at 0 -1.5) (layer "${side === "B.Cu" ? "B.SilkS" : "F.SilkS"}") (uuid "r-${ref}") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "${value}" (at 0 1.5) (layer "${side === "B.Cu" ? "B.Fab" : "F.Fab"}") (uuid "v-${ref}") (effects (font (size 1 1) (thickness 0.15))))
  ${body})`;
const smd = (n, x, side) => `(pad "${n}" smd rect (at ${x} 0) (size 0.9 0.95) (layers "${side}" "${side[0]}.Mask" "${side[0]}.Paste") (uuid "p-${side}-${n}-${x}-${Math.random()}"))`;
const tht = (n, x, d) => `(pad "${n}" thru_hole circle (at ${x} 0) (size ${d + 0.6} ${d + 0.6}) (drill ${d}) (layers "*.Cu" "*.Mask") (uuid "t-${n}-${x}-${Math.random()}"))`;
const BOARD = `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0") (general (thickness 1.6))
 (paper "A4") (title_block (title "Drawing test") (rev "B"))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (13 "F.Paste" user) (15 "B.Paste" user) (5 "F.SilkS" user "F.Silkscreen") (7 "B.SilkS" user "B.Silkscreen")
  (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (31 "F.CrtYd" user "F.Courtyard") (29 "B.CrtYd" user "B.Courtyard") (35 "F.Fab" user) (33 "B.Fab" user))
 (setup (pad_to_mask_clearance 0))
 (net 0 "")
 (gr_rect (start 100 50) (end 140 80) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))
 ${fp("R1", "10k", "110 60", "F.Cu", smd(1, -0.8, "F.Cu") + smd(2, 0.8, "F.Cu"))}
 ${fp("R2", "10k", "115 60", "F.Cu", smd(1, -0.8, "F.Cu") + smd(2, 0.8, "F.Cu"))}
 ${fp("C1", "100n", "120 70 180", "B.Cu", smd(1, -0.8, "B.Cu") + smd(2, 0.8, "B.Cu"))}
 ${fp("J1", "Header", "125 55", "F.Cu", tht(1, 0, 1) + tht(2, 2.54, 1) + tht(3, 5.08, 1))}
 (footprint "Lib:MH" (layer "F.Cu") (uuid "f-H1") (at 104 76) (property "Reference" "H1" (at 0 -3) (layer "F.SilkS") (uuid "r-H1") (effects (font (size 1 1) (thickness 0.15))))
  (attr exclude_from_pos_files exclude_from_bom) (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask") (uuid "mh")))
 (via (at 112 65) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 0) (uuid "v1"))
 (via (at 118 65) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 0) (uuid "v2"))
)`;
const doc = K.parseDoc(BOARD, "kicad_pcb");
const ctx = { doc, setup: BOARD, projectName: "drawtest" };

test("the board facts a template lays out for", () => {
  const b = FAB.drawingBoard(ctx);
  assert.deepEqual(b.box.map((v) => Math.round(v)), [100, 50, 140, 80]);
  assert.equal(b.top, 4); assert.equal(b.bottom, 1);
  assert.ok(b.drillGroups >= 3, `drill groups ${b.drillGroups}`);
  assert.ok(b.bomLines >= 3);
});

test("the fabrication + assembly template: sheets, objects, drawn without problems", () => {
  const text = F.newDrawingText("fabrication_assembly", FAB.drawingBoard(ctx), { title: "T" });
  const d = D.parseItemDoc(text, "drawing");
  const sheets = F.sheetsOf(d);
  assert.equal(sheets.length, 3, "fabrication, assembly top, assembly bottom");
  const types = new Set([...d.items.values()].map((i) => i.type));
  for (const t of ["board_view", "dimension", "drill_table", "layer_stack", "notes", "section_view", "bom_table"]) assert.ok(types.has(t), t);
  const r = FAB.drawing(ctx, text);
  assert.deepEqual(r.problems, []);
  assert.equal(r.pages.length, 3);
  const dims = r.objects.filter((o) => o.type === "dimension").map((o) => o.facts.value_mm).sort((a, b) => a - b);
  assert.deepEqual(dims, [30, 40], "board width and height");
  const drill = r.objects.find((o) => o.type === "drill_table");
  assert.equal(drill.facts.holes, 6, "3 header holes, the mounting hole and 2 vias");
  const sec = r.objects.find((o) => o.type === "section_view");
  assert.ok(Math.abs(sec.facts.thickness_mm - 1.6) < 0.05, `section thickness ${sec.facts.thickness_mm}`);
  const bom = r.objects.filter((o) => o.type === "bom_table");
  assert.equal(bom.length, 2);
  // every object sits on its page
  for (const o of r.objects) if (o.box) { const s = sheets.find((x) => x.id === o.sheet); const [w, h] = F.pageSize(s); assert.ok(o.box[0] >= 0 && o.box[1] >= 0 && o.box[2] <= w && o.box[3] <= h, `${o.name} off the page: ${o.box}`); }
});

test("objects of a sheet do not overlap each other", () => {
  const r = FAB.drawing(ctx, F.newDrawingText("fabrication_assembly", FAB.drawingBoard(ctx), {}));
  const tables = r.objects.filter((o) => o.box && ["drill_table", "layer_stack", "notes", "bom_table", "board_view", "section_view"].includes(o.type));
  for (const a of tables) for (const b of tables) if (a !== b && a.sheet === b.sheet) {
    const over = Math.min(a.box[2], b.box[2]) - Math.max(a.box[0], b.box[0]) > 0.5 && Math.min(a.box[3], b.box[3]) - Math.max(a.box[1], b.box[1]) > 0.5;
    assert.ok(!over, `${a.name} overlaps ${b.name}`);
  }
});

test("a PDF of every sheet", () => {
  const pdf = FAB.drawingPdf(ctx, F.newDrawingText("fabrication", FAB.drawingBoard(ctx), {}));
  const head = Buffer.from(pdf.subarray(0, 8)).toString("latin1");
  assert.match(head, /^%PDF-1\./);
  assert.match(Buffer.from(pdf).toString("latin1"), /\/Count 1\b/);
});

test("anchors: text round trip, pads and parts", () => {
  for (const t of ["top_left", "left edge", "J1.3", "U1", "12.5, 40"]) { const a = F.anchorFromText(t); assert.ok(a, t); assert.ok(F.isAnchor(a)); assert.deepEqual(F.anchorFromText(F.anchorToText(a)), a); }
  const pts = FAB.drawingAnchors(ctx);
  assert.ok(pts.some((p) => p.anchor.ref === "J1" && p.anchor.pad === "3" && Math.abs(p.x - 130.08) < 0.01));
  assert.ok(pts.some((p) => p.anchor.corner === "bottom_right" && p.x === 140 && p.y === 80));
});

test("a dimension between two pads, and one to a part that is not on the board", () => {
  const text = F.newDrawingText("blank", FAB.drawingBoard(ctx), {});
  const d = D.parseItemDoc(text, "drawing");
  const sheet = F.sheetsOf(d)[0];
  const v = F.newObject(d, "board_view", { sheet: sheet.id, x: 150, y: 120, scale: 2 }); D.applyChange(d, D.addedChange(v));
  const dim = F.newObject(d, "dimension", { view: v.id, a: { ref: "J1", pad: "1" }, b: { ref: "J1", pad: "3" } }); D.applyChange(d, D.addedChange(dim));
  const bad = F.newObject(d, "dimension", { view: v.id, a: { ref: "U9" }, b: { corner: "top_left" } }); D.applyChange(d, D.addedChange(bad));
  const r = FAB.drawing(ctx, d);
  assert.equal(r.objects.find((o) => o.id === dim.id).facts.value_mm, 5.08);
  assert.equal(r.problems.length, 1); assert.match(r.problems[0], /U9/);
  // page and board coordinates of a view are each other's inverse
  const box = r.facts.box; const q = FAB.drawingBoardToPage(v, box, 120, 65); const back = FAB.drawingPageToBoard(v, box, q[0], q[1]);
  assert.ok(Math.abs(back[0] - 120) < 1e-6 && Math.abs(back[1] - 65) < 1e-6);
});

test("a bottom view is mirrored", () => {
  const d = D.parseItemDoc(F.newDrawingText("blank", FAB.drawingBoard(ctx), {}), "drawing");
  const s = F.sheetsOf(d)[0];
  const top = F.newObject(d, "board_view", { sheet: s.id, x: 100, y: 100 }); const bot = F.newObject(d, "board_view", { sheet: s.id, x: 100, y: 100, side: "bottom" });
  const box = FAB.drawingBoard(ctx).box;
  const a = FAB.drawingBoardToPage(top, box, 110, 60), b = FAB.drawingBoardToPage(bot, box, 110, 60);
  assert.ok(a[0] < 100 && b[0] > 100, "left of centre on the top is right of centre on the bottom");
});

test("notes fill the board's facts in", () => {
  const d = D.parseItemDoc(F.newDrawingText("blank", FAB.drawingBoard(ctx), {}), "drawing");
  const s = F.sheetsOf(d)[0];
  D.applyChange(d, D.addedChange(F.newObject(d, "notes", { sheet: s.id, x: 20, y: 20, lines: ["THICKNESS ${BOARD_THICKNESS}", "LAYERS ${COPPER_LAYERS}"] })));
  const r = FAB.drawing(ctx, d);
  const svg = FAB.writeSvg(r.pages[0]);
  assert.ok(r.objects.find((o) => o.type === "notes").facts.lines === 2);
  assert.ok(svg.length > 1000);
});

test("a parts list longer than the sheet goes on over more sheets, every line once", () => {
  const many = BOARD.replace(/\)\s*$/, Array.from({ length: 90 }, (_, i) => fp(`R${100 + i}`, `${i + 1}k`, `${102 + (i % 30)} ${52 + Math.floor(i / 30) * 4}`, "F.Cu", smd(1, -0.5, "F.Cu") + smd(2, 0.5, "F.Cu"))).join("\n") + "\n)");
  const c2 = { doc: K.parseDoc(many, "kicad_pcb"), setup: many, projectName: "many" };
  const b = FAB.drawingBoard(c2); assert.ok(b.bomTop >= 92, String(b.bomTop));
  const d = D.parseItemDoc(F.newDrawingText("assembly", b, {}), "drawing");
  const r = FAB.drawing(c2, d);
  assert.deepEqual(r.problems, []);
  const tops = r.objects.filter((o) => o.type === "bom_table" && /^Top/.test(o.name));
  assert.ok(tops.length >= 2, `${tops.length} tables`);
  const tables = [...d.items.values()].filter((i) => i.type === "bom_table" && i.side === "top").sort((x, y) => (x.startRow || 0) - (y.startRow || 0));
  let next = 0; for (const t of tables) { assert.equal(t.startRow || 0, next); next += t.maxRows; }
  assert.ok(next >= b.bomTop, "the tables cover every line");
  for (const o of r.objects) if (o.box) { const s = F.sheetsOf(d).find((x) => x.id === o.sheet); const [w, h] = F.pageSize(s); assert.ok(o.box[3] <= h - 10, `${o.name} runs off the sheet: ${o.box}`); }
});

// ---------------------------------------------------------------- the drawings tool, with the documents held here
function memoryDeps(project) {
  const held = new Map();
  return { held, deps: {
    conn: () => ({ base: "", token: "", agent: "" }), site: "", boardContext: async () => ctx,
    open: (e) => ({ doc: async () => { if (!held.get(e.docId).doc) held.get(e.docId).doc = D.parseItemDoc(held.get(e.docId).text, "drawing"); return held.get(e.docId).doc; }, commit: async (ch) => { D.applyChanges(held.get(e.docId).doc, ch); } }),
    create: async (p, text) => { const e = { docId: `d${held.size + 1}`, path: p, docType: "drawing" }; held.set(e.docId, { text, doc: null }); project.docs.push(e); return e; },
    store: async () => { throw new Error("not here"); },
  } };
}

test("drawings tool: list, create, get, add, update, remove, dry run, render, export", async () => {
  const project = { projectId: "p", name: "drawtest", role: "editor", docs: [{ docId: "b", path: "drawtest.kicad_pcb", docType: "kicad_pcb" }] };
  const { deps } = memoryDeps(project);
  const call = async (args, o) => (await M.drawingsTool({ args, canWrite: true, project }, deps, o));
  const list = (await call({ action: "list" })).result;
  assert.equal(list.drawings.length, 0); assert.ok(list.templates.some((t) => t.id === "fabrication")); assert.equal(list.object_types.length, 10);
  await assert.rejects(call({ action: "get" }), /no drawing yet/);
  const made = (await call({ action: "create", template: "fabrication", name: "Fab" })).result;
  assert.equal(made.created, "drawings/Fab.jdrw");
  await assert.rejects(call({ action: "create", template: "fabrication", name: "Fab" }), /already/);
  const got = (await call({ action: "get" })).result;
  const view = got.sheets[0].objects.find((o) => o.type === "board_view");
  assert.ok(view.page_box_mm && view.from_board.scale > 0);
  // a dimension by text anchors
  const added = (await call({ action: "add", type: "dimension", props: { view: view.name, a: "J1.1", b: "J1.3", offset: 5 } })).result;
  const dim = added.sheets[0].objects.find((o) => o.id === added.changed[0]);
  assert.equal(dim.from_board.value_mm, 5.08);
  await assert.rejects(call({ action: "add", type: "dimension", props: { view: view.id, a: "nowhere at all!", b: "top_left" } }), /not an anchor/);
  await assert.rejects(call({ action: "add", type: "text", props: { colour: "red" } }), /no property "colour"/);
  // dry run changes nothing
  const before = JSON.stringify((await call({ action: "get" })).result);
  const dry = (await call({ action: "update", id: view.id, props: { scale: 1.5 }, dry_run: true })).result;
  assert.equal(dry.dry_run, true); assert.equal(JSON.stringify((await call({ action: "get" })).result), before);
  // update, title block
  await call({ action: "update", objects: [{ id: view.id, props: { scale: 1.5 } }, { id: "title_block", props: { revision: "C", drawn_by: "N" } }] });
  const now = (await call({ action: "get" })).result;
  assert.equal(now.sheets[0].objects.find((o) => o.id === view.id).scale, 1.5);
  assert.equal(now.title_block.revision, "C"); assert.equal(now.title_block.drawn_by, "N");
  // removing the view takes its dimensions and its section with it
  const rm = (await call({ action: "remove", id: view.id })).result;
  assert.ok(rm.changed.length >= 4, `removed ${rm.changed.length}`);
  assert.ok(!rm.sheets[0].objects.some((o) => o.type === "dimension" || o.type === "section_view"));
  // sheets
  const sh = (await call({ action: "add_sheet", name: "Extra", paper: "A4" })).result;
  assert.equal(sh.sheets.length, 2); assert.deepEqual(sh.sheets[1].size_mm, [297, 210]);
  await assert.rejects(call({ action: "add_sheet", paper: "Napkin" }), /paper is one of/);
  // render and export
  const pic = await call({ action: "render", sheet: "Extra" });
  assert.match(pic.svg, /^<svg|<\?xml/);
  const ex = await call({ action: "export" }, { local: true });
  assert.match(Buffer.from(ex.pdf, "base64").subarray(0, 5).toString("latin1"), /%PDF-/);
  assert.equal(ex.result.pages, 2);
  // read only
  await assert.rejects(M.drawingsTool({ args: { action: "add", type: "text" }, canWrite: false, project }, deps), /read only/);
});

test("export_fab drawings: the template's PDF when the board has none", async () => {
  const project = { projectId: "p", name: "drawtest", role: "editor", docs: [] };
  const { deps } = memoryDeps(project);
  const files = await M.drawingPdfs(project, ctx, deps);
  assert.equal(files.length, 1); assert.match(files[0].note, /template/);
  assert.match(Buffer.from(files[0].data.subarray(0, 5)).toString("latin1"), /%PDF-/);
});

test("the server stores .jdrw as a drawing item document (registry and doc tabs know it)", () => {
  const R = load("domains", "registry.ts");
  assert.ok(R.DOMAINS.find((d) => d.id === "pcb").fileTypes.includes(".jdrw"));
});

Promise.all(pending).then(() => { console.log(`\n${passed} passed, ${failed} failed`); if (failed) process.exit(1); });
