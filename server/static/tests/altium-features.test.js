// node server/static/tests/altium-features.test.js — the features that close the gaps an Altium user meets in KiCad:
// part lifecycle warnings (parts/lifecycle.ts), the fab DFM rules and the assembly checks (pcbdialogs/fab-capabilities-
// model.ts, pcb-tools/dfa.ts), the clearance matrix (pcbdialogs/clearance-matrix.ts), the assembly drawing
// (fab/assembly.ts) and the IPC-7351B footprint wizards (plugins/ipc7351.ts).
// `npm run build` must have produced static/kicad-canvas.js, static/pcb-tools.js and static/dist/fab.js first.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (...rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
require(path.join(__dirname, "..", "dist", "fab.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, F = globalThis.KiCadFab;

const life = load("domains", "pcb", "parts", "lifecycle.ts");
const fab = load("domains", "pcb", "editor", "pcbdialogs", "fab-capabilities-model.ts");
const ipc = load("domains", "pcb", "plugins", "ipc7351.ts");

// ---------------------------------------------------------------- lifecycle
test("vendor lifecycle wording sorts into kinds", () => {
  const cases = { "Active": "active", "": "unknown", "Not For New Designs": "nrnd", "Not Recommended for New Designs": "nrnd", "Obsolete": "obsolete", "NO_LONGER_MANUFACTURED": "obsolete",
    "End of Life": "lastbuy", "Last Time Buy": "lastbuy", "Discontinued at Digi-Key": "discontinued", "NO_LONGER_STOCKED": "discontinued", "New Product": "new", "STOCKED": "active", "Preliminary": "preliminary" };
  for (const [s, k] of Object.entries(cases)) assert.equal(life.lifecycleOf(s), k, s);
});
test("part health: lifecycle and stock", () => {
  assert.equal(life.partHealth({ lifecycle: "Active", stock: 50000, vendor_name: "DigiKey" }, 10).severity, "ok");
  assert.equal(life.partHealth({ lifecycle: "Obsolete", stock: 50000, vendor_name: "DigiKey" }, 10).severity, "bad");
  assert.equal(life.partHealth({ lifecycle: "Not For New Designs", stock: 50000, vendor_name: "" }, 10).severity, "warn");
  const short = life.partHealth({ lifecycle: "Active", stock: 5, vendor_name: "LCSC" }, 10);
  assert.equal(short.severity, "bad"); assert.match(short.why, /only 5 in stock at LCSC, 10 needed/);
  assert.equal(life.partHealth({ lifecycle: "", stock: 30, vendor_name: "" }, 10).severity, "warn");   // under five builds
  assert.equal(life.partHealth({ lifecycle: "", stock: 0, vendor_name: "" }, 1).label, "No stock");
  assert.equal(life.partHealth({ lifecycle: "", stock: null, vendor_name: "" }, 1).severity, "ok");      // no figure: nothing said
  const c = life.riskCounts([{ part: { lifecycle: "Obsolete", stock: 100 }, need: 1 }, { part: { lifecycle: "NRND", stock: 1 }, need: 2 }, { part: null, need: 1 }]);
  assert.deepEqual(c, { obsolete: 1, nrnd: 1, stock: 1, low: 0 });
  assert.equal(life.riskText(c), "1 obsolete or end of life · 1 not for new designs · 1 short of stock");
});
test("lifecycles missing at LCSC are filled from the status endpoint", async () => {
  const parts = [{ vendor: "lcsc", vendor_id: "C1", mpn: "X", lifecycle: "" }, { vendor: "mouser", vendor_id: "m", mpn: "Y", lifecycle: "Active" }];
  let asked = null;
  const changed = await life.fillLifecycles(parts, async (items) => { asked = items; return [{ vendor: "lcsc", id: "C1", lifecycle: "Obsolete", lifecycle_from: "DigiKey" }]; });
  assert.equal(changed, true); assert.deepEqual(asked, [{ vendor: "lcsc", id: "C1" }]); assert.equal(parts[0].lifecycle, "Obsolete");
});

// ---------------------------------------------------------------- fab rules
const parses = (t) => { const r = P.parseDru(t); return r.messages ? !r.messages.some((m) => m.severity === "error" || m.fatal) : !r.errors.length; };
test("every fab's rules parse, and applying replaces the block, keeping the person's rules", () => {
  const own = '(version 1)\n(rule "mine" (constraint clearance (min 0.3mm)) (condition "A.NetClass == \'HV\'"))\n';
  let text = own;
  for (const p of fab.FAB_PROCESSES) {
    const block = fab.fabRules(p, { partSpacing: 0.25 });
    text = fab.withFabBlock(text, block);
    assert.ok(parses(text), `${p.name} rules parse:\n${text}\n${JSON.stringify(P.parseDru(text).messages || P.parseDru(text).errors)}`);
    assert.equal(text.split(fab.BLOCK_BEGIN).length, 2, "one block only");
    assert.ok(text.includes('(rule "mine"'));
    assert.equal(fab.appliedFab(text).id, p.id);
  }
  const names = P.parseDru(text).rules.map((r) => r.name);
  assert.ok(names.includes("OSH Park: pad annular ring") && names.includes("Assembly: part to part spacing"), names.join(", "));
  const cleared = fab.withFabBlock(text, null);
  assert.ok(!cleared.includes(fab.BLOCK_BEGIN) && cleared.includes('(rule "mine"'));
  assert.ok(fab.withFabBlock("", "x").startsWith("(version 1)"));
});
test("fab minimums: rows against the board, project edits", () => {
  const p = fab.fabById("jlcpcb-2");
  const rows = fab.capRows(p, { min_track_width: 0.05, min_clearance: 0.2 });
  const track = rows.find((r) => r.key === "min_track_width"), clr = rows.find((r) => r.key === "min_clearance");
  assert.equal(track.tighter, true); assert.equal(clr.tighter, false);
  const edits = fab.projectEdits(p);
  assert.deepEqual(edits.find((e) => e.path[3] === "min_copper_edge_clearance").value, 0.2);
  assert.ok(!edits.some((e) => e.path[3] === "min_hole_clearance"), "JLCPCB 2-layer publishes no hole clearance");
  assert.equal(fab.suggestProcess(4).id, "jlcpcb-4"); assert.equal(fab.suggestProcess(2, "oshpark").id, "oshpark-2");
});

// ---------------------------------------------------------------- clearance matrix
test("clearance matrix: rules round-trip and parse", async () => {
  globalThis.window = globalThis.window || globalThis;
  const cm = await loadMatrix();
  const cells = [{ a: "HV", b: "Default", mm: 1.5 }, { a: "HV", b: "HV", mm: 0.8 }, { a: "It's", b: "Default", mm: 0.3 }];
  const text = cm.withMatrix('(version 1)\n(rule "mine" (constraint clearance (min 0.3mm)))\n', cells);
  assert.ok(parses(text), text);
  assert.deepEqual(cm.readMatrix(text), cells);
  const emptied = cm.withMatrix(text, []);
  assert.ok(!emptied.includes(cm.MATRIX_BEGIN) && emptied.includes('(rule "mine"'));
  assert.deepEqual(cm.netclassesOf(JSON.stringify({ net_settings: { classes: [{ name: "HV", clearance: 1 }, { name: "Default", clearance: 0.2 }] } })).map((c) => c.name), ["Default", "HV"]);
});
async function loadMatrix() {
  // the dialog module reaches the editor's state at import: give it the bare minimum it reads
  const b = await esbuild.build({ entryPoints: [webPath("domains", "pcb", "editor", "pcbdialogs", "clearance-matrix.ts")], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node",
    plugins: [{ name: "stub", setup(build) {
      build.onResolve({ filter: /^\.\.\/(state|projectfile)$|^\.\/ui$/ }, (a) => ({ path: a.path, namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, (a) => ({ contents: a.path.endsWith("state") ? "export const E = {};" : a.path.endsWith("ui") ? "export const ensureCss=()=>{},fmtLen=(v)=>String(v),h=()=>null,openDialog=()=>null,parseLen=Number,unitName=()=>'mm';" : "export const canWriteProject=()=>false,liveDocument=async()=>({file:''}),loadProjectFile=async()=>null,projectDoc=()=>null,saveTextDocument=async()=>false;", loader: "ts" }));
    } }] });
  const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports;
}

// ---------------------------------------------------------------- the DFA checks and the assembly drawing
const fp = (ref, value, at, side, pads, extra = "") => `(footprint "Test:${value}" (layer "${side}") (uuid "fp-${ref}") (at ${at})
  (property "Reference" "${ref}" (at 0 -1.5) (layer "${side[0]}.SilkS") (uuid "r-${ref}") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "${value}" (at 0 1.5) (layer "${side[0]}.Fab") (uuid "v-${ref}") (effects (font (size 1 1) (thickness 0.15))))
  (attr smd) ${extra}
  (fp_rect (start -1.4 -0.8) (end 1.4 0.8) (stroke (width 0.05) (type default)) (fill no) (layer "${side[0]}.CrtYd") (uuid "c-${ref}"))
  ${pads})`;
const pad2 = (side, n1, n2) => `(pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "${side}" "${side[0]}.Mask" "${side[0]}.Paste") (roundrect_rratio 0.25) (net ${n1}) (uuid "pa${Math.random()}"))
  (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "${side}" "${side[0]}.Mask" "${side[0]}.Paste") (roundrect_rratio 0.25) (net ${n2}) (uuid "pb${Math.random()}"))`;
const pad0402 = (side, n1, n2) => pad2(side, n1, n2).replace(/\(at -0\.8 0\)/, "(at -0.48 0)").replace(/\(at 0\.8 0\)/, "(at 0.48 0)").replace(/\(size 0\.9 0\.95\)/g, "(size 0.56 0.62)");
const BOARD = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (paper "A4") (title_block (title "DFA test") (rev "C"))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (1 "F.Mask" user) (3 "B.Mask" user) (13 "F.Paste" user) (15 "B.Paste" user) (5 "F.SilkS" user "F.Silkscreen") (7 "B.SilkS" user "B.Silkscreen") (25 "Edge.Cuts" user) (31 "F.CrtYd" user "F.Courtyard") (29 "B.CrtYd" user "B.Courtyard") (35 "F.Fab" user) (33 "B.Fab" user))
 (setup (pad_to_mask_clearance 0))
 (net 0 "") (net 1 "GND") (net 2 "VCC")
 (gr_rect (start 100 100) (end 130 120) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))
 ${fp("R1", "10k", "101.6 110", "F.Cu", pad2("F.Cu", 1, 2))}
 ${fp("R2", "10k", "115 110", "F.Cu", pad2("F.Cu", 1, 2))}
 ${fp("C1", "100n", "120 105", "F.Cu", pad0402("F.Cu", 1, 2))}
 ${fp("U1", "IC", "115 115", "B.Cu", pad2("B.Cu", 1, 2))}
 (via (at 114.2 110) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (uuid "via1"))
 (zone (net 1) (net_name "GND") (layer "F.Cu") (uuid "z1") (hatch edge 0.5) (connect_pads yes (clearance 0.2)) (min_thickness 0.2) (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))
  (polygon (pts (xy 118 103) (xy 119.6 103) (xy 119.6 107) (xy 118 107))))
)`;
const doc = K.parseDoc(BOARD, "kicad_pcb");
test("DFA: part to edge, via in pad, tombstone, fiducials, two sides", () => {
  const found = P.dfaFindings(doc, {});
  const codes = found.map((f) => `${f.code}:${f.ref || ""}`).sort();
  assert.ok(codes.includes("part_to_edge:R1"), codes.join(" "));
  assert.ok(!codes.includes("part_to_edge:R2"));
  assert.ok(codes.includes("via_in_pad:R2"), codes.join(" "));
  assert.ok(codes.includes("tombstone:C1"), codes.join(" "));
  assert.ok(found.some((f) => f.code === "no_fiducials") && found.some((f) => f.code === "two_sided"));
  assert.equal(P.dfaFindings(doc, { partToEdge: 0, viaInPad: false, tombstone: false, fiducials: false, twoSided: false }).length, 0);
});
test("assembly drawing: a page per side, tables and a title block, as a PDF", () => {
  const ctx = { doc, setup: BOARD, projectName: "dfa" };
  const pages = F.assemblyPages(ctx, {});
  assert.equal(pages.length, 2);
  assert.deepEqual(pages.map((p) => p.name), ["Assembly Top", "Assembly Bottom"]);
  for (const p of pages) { assert.equal(p.w, 297); assert.ok(p.items.length > 50, `${p.name}: ${p.items.length} items`); }
  const pdf = F.assemblyPdf(ctx);
  const head = Buffer.from(pdf.slice(0, 8)).toString("latin1");
  assert.ok(head.startsWith("%PDF"), head);
  assert.ok(Buffer.from(pdf).toString("latin1").includes("assembly drawing"));
});

// ---------------------------------------------------------------- IPC-7351B wizards
test("IPC-7351B land: an 0603 resistor and a SOIC-8 at nominal density", () => {
  const r = ipc.landPattern({ Lmin: 1.5, Lmax: 1.7, Tmin: 0.15, Tmax: 0.45, Wmin: 0.7, Wmax: 0.9, goals: ipc.FILLETS.chip.N });
  assert.ok(r.Z > 2.2 && r.Z < 2.6 && r.G >= 0.4 && r.G < 1.0 && r.X > 0.8 && r.X < 1.1, JSON.stringify(r));   // KiCad's R_0603_1608Metric: Z 2.5, G 0.7, X 0.95
  const s = ipc.landPattern({ Lmin: 5.8, Lmax: 6.2, Tmin: 0.4, Tmax: 1.27, Wmin: 0.31, Wmax: 0.51, goals: ipc.FILLETS.gull.N });
  assert.ok(s.Z > 6.8 && s.Z < 7.1 && s.G > 2.8 && s.G < 3.2 && Math.abs(s.centre - 2.475) < 0.05, JSON.stringify(s));   // KiCad's SOIC-8_3.9x4.9mm_P1.27mm: 1.95 x 0.6 pads at ±2.475
});
test("every wizard builds a footprint KiCad's parser reads", () => {
  for (const w of ipc.IPC_WIZARDS) {
    const a = ipc.ipcWizardCall(w.id, { op: "describe" });
    assert.ok(a.footprint, `${w.id}: ${a.messages}`);
    const fd = K.parseDoc(a.footprint, "kicad_mod");
    const pads = [...fd.items.values()].filter((i) => i.kind === "pad" || i.kind === "footprint");
    assert.ok(pads.length > 0, w.id);
    const tree = K.parse(a.footprint);
    assert.equal(tree[0], "footprint");
    const n = K.kids(tree, "pad").length;
    assert.ok(n >= 2, `${w.id}: ${n} pads`);
    assert.ok(K.kids(tree, "fp_rect").some((r) => (K.kid(r, "layer") || [])[1] === "F.CrtYd"), `${w.id} has a courtyard`);
  }
  const soic = ipc.ipcWizardCall("ipc_gullwing", { op: "describe" });
  assert.match(soic.footprint, /SOIC127P600X175-8N/);
  const q = ipc.ipcWizardCall("ipc_nolead", { op: "describe" });
  assert.equal(K.kids(K.parse(q.footprint), "pad").filter((p) => K.str(p[1]) === "17").length, 1, "the exposed pad is pin 17");
  const bad = ipc.ipcWizardCall("ipc_gullwing", { op: "build", values: [["2", "7"]] });
  assert.equal(bad.footprint, null);
  ipc.ipcWizardCall("ipc_gullwing", { op: "reset" });
  assert.equal(ipc.bgaRow(0) + ipc.bgaRow(7) + ipc.bgaRow(20), "AHAA");
  const tw = ipc.ipcWizardCall("ipc_chip", { op: "build", values: [["RESC", "1.5", "1.7", "0.7", "0.9", "0.15", "0.45", "0.55", "N (nominal)"], ["0.6", "", "", ""]] });
  const tw0 = ipc.ipcWizardCall("ipc_chip", { op: "reset" });
  assert.ok(tw.messages !== tw0.messages, "the toe override changes the pattern");
});
