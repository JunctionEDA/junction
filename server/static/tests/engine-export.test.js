// node server/static/tests/engine-export.test.js — KiCad's own exporters and netlist updater on the wasm engines.
//
// With the KiCad engine on, the Plot, Drill, Placement, IPC-2581, ODB++, IPC-D-356, Specctra, GenCAD and IDF commands,
// Export Netlist and Update PCB from Schematic run KiCad's C++ (pcbnew/wasm_engine/engine_jobs.cpp and
// eeschema/wasm_engine/sch_engine_main.cpp: the jobs kicad-cli runs).  This runs them the way the MCP host does
// (dist/mcp-host's engine/node.ts is the same code path as tools/wasm-engine/compare/engine.cjs) and checks
//   1. each board job writes its files, and the files are what they say they are (a Gerber starts with its X2
//      attributes and names the layer, the drill file lists the hole, the placement file the part …);
//   2. a job leaves the open board as it was (the board is parked and read again): an edit applied before the job is
//      still there after it, and the next check runs;
//   3. the Plot dialog's plot uses the plot settings stored in the board;
//   4. the schematic engine writes the netlist in each format (SPICE too) and the board engine's updater applies it: the pad of
//      the part takes the schematic's net, and a second run changes nothing;
//   5. the older-version export answers with the compatibility report and writes a board an older KiCad reads.
// Skipped (exit 0) when the engines are not built: static/dist/pyodide/junction-engine.{js,wasm}, or JX_ENGINE_DIR.
"use strict";
const path = require("path"), assert = require("assert/strict"), fs = require("fs");
process.env.JX_ENGINE_DIR = process.env.JX_ENGINE_DIR || path.join(__dirname, "..", "dist", "pyodide");
const ENG = require(path.join(__dirname, "..", "..", "..", "tools", "wasm-engine", "compare", "engine.cjs"));
if (!ENG.available()) { console.log("engine-export: the wasm engine is not built here; skipped"); process.exit(0); }

const BOARD = `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
  (general (thickness 1.6))
  (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user "F.Silkscreen") (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (35 "F.Fab" user) (31 "F.CrtYd" user "F.Courtyard"))
  (setup (pad_to_mask_clearance 0)
    (pcbplotparams (layerselection 0x00000000_00000000_55555555_5755f5ff) (plot_on_all_layers_selection 0x00000000_00000000_00000000_00000000)
      (disableapertmacros no) (usegerberextensions no) (usegerberattributes yes) (usegerberadvancedattributes yes) (creategerberjobfile yes)
      (dashed_line_dash_ratio 12.000000) (dashed_line_gap_ratio 3.000000) (svgprecision 4) (plotframeref no) (mode 1) (useauxorigin no)
      (hpglpennumber 1) (hpglpenspeed 20) (hpglpendiameter 15.000000) (pdf_front_fp_property_popups yes) (pdf_back_fp_property_popups yes)
      (pdf_metadata yes) (pdf_single_document no) (dxfpolygonmode yes) (dxfimperialunits yes) (dxfusepcbnewfont yes) (psnegative no) (psa4output no)
      (plot_black_and_white yes) (sketchpadsonfab no) (plotpadnumbers no) (hidednponfab no) (sketchdnponfab yes) (crossoutdnponfab yes)
      (subtractmaskfromsilk no) (outputformat 1) (mirror no) (drillshape 1) (scaleselection 1) (outputdirectory "gerbers/")))
  (net 0 "") (net 1 "A") (net 2 "B")
  (footprint "T:R" (layer "F.Cu") (uuid "00000000-0000-4000-a000-0000000000f1") (at 20 10)
    (property "Reference" "R1" (at 0 -2 0) (layer "F.SilkS") (uuid "00000000-0000-4000-a000-0000000000b1") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "10k" (at 0 2 0) (layer "F.Fab") (uuid "00000000-0000-4000-a000-0000000000b2") (effects (font (size 1 1) (thickness 0.15))))
    (path "/00000000-0000-4000-a000-00000000c001")
    (attr smd)
    (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "A") (uuid "00000000-0000-4000-a000-0000000000a1"))
    (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 2 "B") (uuid "00000000-0000-4000-a000-0000000000a2")))
  (gr_rect (start 0 0) (end 40 20) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "00000000-0000-4000-a000-0000000000e1"))
  (segment (start 5 10) (end 19 10) (width 0.25) (layer "F.Cu") (net 1) (uuid "00000000-0000-4000-a000-00000000005a"))
  (via (at 5 10) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1) (uuid "00000000-0000-4000-a000-00000000007a"))
)
`;
const PRO = JSON.stringify({ board: { design_settings: {} }, meta: { filename: "board.kicad_pro", version: 3 } });

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("ok   " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n     " + String(e && e.stack || e).split("\n").slice(0, 4).join("\n     ")); } }

(async () => {
  const eng = await ENG.open(); const M = eng.M;
  const job = (request) => { wipe("/out"); M.FS.mkdirTree("/out"); return JSON.parse(M.ccall("jx_job", "string", ["string"], [JSON.stringify(Object.assign({ list: "/out" }, request, { output: "/out/" + (request.output || "") }))])); };
  const wipe = (dir) => { if (!M.FS.analyzePath(dir).exists) return; for (const n of M.FS.readdir(dir)) { if (n === "." || n === "..") continue; const p = dir + "/" + n; if (M.FS.isDir(M.FS.stat(p).mode)) { wipe(p); M.FS.rmdir(p); } else M.FS.unlink(p); } };
  const read = (name) => M.FS.readFile("/out/" + name, { encoding: "utf8" });
  const names = (a) => (a.files || []).map((f) => f.name).sort();
  eng.load({ "board.kicad_pcb": BOARD, "board.kicad_pro": PRO });

  test("the engine lists its jobs", () => {
    const v = eng.version();
    assert.ok(v.abi >= 3, "ABI " + v.abi);
    for (const j of ["gerbers", "drill", "pos", "ipc2581", "ipcd356", "odb", "gencad", "specctra_dsn", "idf", "pcb_import", "downgrade"]) assert.ok((v.jobs || []).includes(j), "job " + j);
  });

  test("Gerbers: one file per layer, X2 attributes, the job file", () => {
    const a = job({ job: "gerbers", settings: { layers_arg: "F.Cu,B.Cu,Edge.Cuts", create_gerber_job_file: true } });
    assert.equal(a.ok, true, JSON.stringify(a.messages || a.error));
    const n = names(a);
    // kicad-cli's default: Protel extensions
    assert.deepEqual(n, ["board-B_Cu.gbl", "board-Edge_Cuts.gm1", "board-F_Cu.gtl", "board-job.gbrjob"]);
    const cu = read("board-F_Cu.gtl");
    assert.match(cu, /%TF\.FileFunction,Copper,L1,Top\*%/); assert.match(cu, /%TF\.GenerationSoftware,KiCad,Pcbnew/); assert.match(cu, /M02\*\s*$/);
  });

  test("a job leaves the open board as it was", () => {
    const moved = eng.apply([{ kind: "MODIFIED", id: "00000000-0000-4000-a000-00000000005a", typeName: "PCB_TRACK", netName: "A", sexpr: eng.item("00000000-0000-4000-a000-00000000005a").replace("(end 19 10)", "(end 19 10.3)") }]);
    assert.equal(moved.applied, 1, JSON.stringify(moved));
    const a = job({ job: "drill", settings: { format: "excellon", units: "mm" } });
    assert.equal(a.ok, true, JSON.stringify(a.messages || a.error)); assert.equal(a.reloaded, true);
    assert.match(eng.item("00000000-0000-4000-a000-00000000005a"), /\(end 19 10\.3\)/);
    assert.ok(eng.counts().tracks >= 1);
    const drl = read(names(a).find((f) => /\.drl$/.test(f)));
    assert.match(drl, /^M48/); assert.match(drl, /T1C0\.400/); assert.match(drl, /X5\.0Y-10\.0/);
  });

  test("placement, IPC-D-356, GenCAD, Specctra, IPC-2581, ODB++, IDF, statistics", () => {
    const pos = job({ job: "pos", settings: { format: "csv", units: "mm", side: "both" }, output: "board-pos.csv" });
    assert.equal(pos.ok, true, JSON.stringify(pos.messages || pos.error));
    assert.match(read("board-pos.csv"), /"R1","10k","R",20\.0+,-10\.0+,0\.0+,top/);
    const d356 = job({ job: "ipcd356", settings: {}, output: "board.d356" });
    assert.equal(d356.ok, true); assert.match(read("board.d356"), /^P {2}CODE {2}00/m); assert.match(read("board.d356"), /^327A +R1 +-1 /m);
    const cad = job({ job: "gencad", settings: {}, output: "board.cad" });
    assert.equal(cad.ok, true); assert.match(read("board.cad"), /^\$HEADER/); assert.match(read("board.cad"), /\$COMPONENTS[\s\S]*COMPONENT "?R1/);
    const dsn = job({ job: "specctra_dsn", settings: {}, output: "board.dsn" });
    assert.equal(dsn.ok, true); assert.match(read("board.dsn"), /^\(pcb /); assert.match(read("board.dsn"), /\(net "?A"?/);
    const ipc = job({ job: "ipc2581", settings: { version: "C" }, output: "board.xml" });
    assert.equal(ipc.ok, true, JSON.stringify(ipc.messages || ipc.error)); assert.match(read("board.xml"), /<IPC-2581 revision="C"/);
    const odb = job({ job: "odb", settings: { compression: "none" }, output: "odb" });
    assert.equal(odb.ok, true, JSON.stringify(odb.messages || odb.error)); assert.ok(names(odb).some((f) => /matrix\/matrix$/.test(f)), names(odb).slice(0, 8).join(" "));
    const idf = job({ job: "idf", settings: { calculate_height_from_models: false }, output: "board.emn" });
    assert.equal(idf.ok, true, JSON.stringify(idf.messages || idf.error)); assert.match(read("board.emn"), /^\.HEADER/);
    const st = job({ job: "stats", settings: { output_format: "json" }, output: "stats.json" });
    assert.equal(st.ok, true); assert.ok(JSON.parse(read("stats.json")));
  });

  test("the Plot dialog's plot uses the plot settings stored in the board", () => {
    const a = job({ job: "plot", settings: { variant: "" } });
    assert.equal(a.ok, true, JSON.stringify(a.messages || a.error));
    assert.equal(a.reloaded, undefined, "the plot runs on the open board");
    const n = names(a);
    assert.ok(n.some((f) => /F_Cu\.gbr$/.test(f)) && n.some((f) => /\.gbrjob$/.test(f)), n.join(" "));
    assert.match(eng.item("00000000-0000-4000-a000-00000000005a"), /\(end 19 10\.3\)/);
  });

  test("the older-version export: the report, then the file", () => {
    const dry = job({ job: "downgrade", settings: { target: "9.0", dry_run: true, force: true } });
    assert.ok(dry.compat && Array.isArray(dry.compat.entries), JSON.stringify(dry).slice(0, 300));
    const a = job({ job: "downgrade", settings: { target: "9.0", force: true }, output: "older.kicad_pcb" });
    assert.equal(a.ok, true, JSON.stringify(a.messages || a.error));
    assert.match(read("older.kicad_pcb"), /^\(kicad_pcb\s+\(version 2024\d{4}\)/);
  });

  // ---- the schematic engine, then Update PCB from Schematic
  const SCHDIR = process.env.JX_ENGINE_DIR;
  if (!fs.existsSync(path.join(SCHDIR, "junction-sch-engine.js"))) { console.log("engine-export: the schematic engine is not built here; its tests are skipped"); }
  else {
    const S = await require(path.join(SCHDIR, "junction-sch-engine.js"))({ print: () => {}, printErr: () => {} });
    S.FS.mkdirTree("/work"); S.FS.mkdirTree("/out"); S.FS.mkdirTree("/fonts");
    assert.ok(S.ccall("jx_init", "number", ["number"], [1]));
    const SCH = `(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0") (uuid "00000000-0000-4000-a000-00000000d001") (paper "A4")
  (lib_symbols
    (symbol "T:R" (pin_numbers (hide yes)) (exclude_from_sim no) (in_bom yes) (on_board yes)
      (property "Reference" "R" (at 2 0 90) (effects (font (size 1.27 1.27))))
      (property "Value" "R" (at 0 0 90) (effects (font (size 1.27 1.27))))
      (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))
      (symbol "R_0_1" (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none))))
      (symbol "R_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27))))))))
  (symbol (lib_id "T:R") (at 100 100 0) (unit 1) (exclude_from_sim no) (in_bom yes) (on_board yes) (dnp no) (uuid "00000000-0000-4000-a000-00000000c001")
    (property "Reference" "R1" (at 102 99 0) (effects (font (size 1.27 1.27)) (justify left)))
    (property "Value" "10k" (at 102 101 0) (effects (font (size 1.27 1.27)) (justify left)))
    (property "Footprint" "T:R" (at 100 100 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (pin "1" (uuid "00000000-0000-4000-a000-00000000c011")) (pin "2" (uuid "00000000-0000-4000-a000-00000000c012"))
    (instances (project "board" (path "/00000000-0000-4000-a000-00000000d001" (reference "R1") (unit 1)))))
  (global_label "VIN" (shape input) (at 100 96.19 90) (effects (font (size 1.27 1.27)) (justify left)) (uuid "00000000-0000-4000-a000-00000000c021"))
  (global_label "OUT" (shape input) (at 100 103.81 270) (effects (font (size 1.27 1.27)) (justify right)) (uuid "00000000-0000-4000-a000-00000000c022"))
  (sheet_instances (path "/" (page "1")))
)
`;
    S.FS.writeFile("/work/board.kicad_sch", SCH); S.FS.writeFile("/work/board.kicad_pro", PRO);
    const sjob = (request) => JSON.parse(S.ccall("jx_job", "string", ["string"], [JSON.stringify(Object.assign({ input: "/work/board.kicad_sch", list: "/out" }, request, { output: "/out/" + (request.output || "") }))]));
    let netlist = "";
    test("the schematic engine writes the netlist in each format", () => {
      for (const [format, re] of [["kicad", /^\(export\s+\(version "E"\)/], ["orcadpcb2", /^\( \{ EESchema Netlist/], ["cadstar", /^\.HEA/], ["pads", /\*PADS-PCB\*/], ["xml", /<export version="E">/], ["spice", /^\.title[\s\S]*R1 [\s\S]*\.end\s*$/m]]) {
        const a = sjob({ job: "netlist", settings: { format }, output: "n." + format });
        assert.equal(a.ok, true, format + ": " + JSON.stringify(a.messages || a.error));
        const text = S.FS.readFile("/out/n." + format, { encoding: "utf8" });
        assert.match(text, re, format); if (format === "kicad") netlist = text;
      }
      assert.match(netlist, /\(net\s+\(code "\d+"\)\s+\(name "VIN"\)/); assert.match(netlist, /\(comp\s+\(ref "R1"\)/);
    });
    test("the simulator core on a real schematic: wire currents, net states and the estimated LED's nodes", () => {
      // qa/tests/spice/test_sim_live_schematic.cpp's schematic: V1 -> /VIN -> R1 -> /OUT -> R2 -> GND, R3 -> /LED_A -> D1
      const dir = path.join(__dirname, "..", "..", "..", "qa", "data", "eeschema", "spice_netlists", "sim_live_led");
      S.FS.mkdirTree("/sim"); S.FS.mkdirTree("/simnopro");
      for (const n of ["sim_live_led.kicad_sch", "sim_live_led.kicad_pro"]) S.FS.writeFile("/sim/" + n, fs.readFileSync(path.join(dir, n)));
      S.FS.writeFile("/simnopro/sim_live_led.kicad_sch", fs.readFileSync(path.join(dir, "sim_live_led.kicad_sch")));
      const sim = (r) => JSON.parse(S.ccall("jx_sim", "string", ["string"], [JSON.stringify(Object.assign({ input: "/sim/sim_live_led.kicad_sch" }, r))]));
      const w = sim({ op: "wire_currents", sheet: "/", net: "/OUT", pins: { "R1:2": -1e-3, "R2:1": 1e-3 } });
      assert.equal(w.segments.length, 2, JSON.stringify(w));
      for (const g of w.segments) assert.ok(Math.abs(g.current - 1e-3) < 1e-9 && g.net === "/OUT", JSON.stringify(g));
      const all = sim({ op: "wire_currents", sheet: "/" });
      assert.ok(all.segments.length >= 8 && Object.keys(all.nets).includes("/VIN"), JSON.stringify(all.nets));
      const st = sim({ op: "net_states", net: "/OUT" });
      assert.equal(st.error, undefined, JSON.stringify(st)); assert.equal(st.net, "/OUT");
      const est = sim({ op: "estimate" });
      const d1 = (est.parts || []).find((p) => p.ref === "D1");
      assert.ok(d1 && d1.simulated && /^XD1 \/LED_A GND /.test(d1.line), JSON.stringify(d1));
      // a folder with no .kicad_pro: kicad-cli's null project, not a crash
      const np = JSON.parse(S.ccall("jx_sim", "string", ["string"], [JSON.stringify({ op: "net_states", input: "/simnopro/sim_live_led.kicad_sch", net: "/OUT" })]));
      assert.equal(np.error, undefined, JSON.stringify(np));
    });
    test("Update PCB from Schematic: KiCad's updater brings the pads onto the schematic's nets", () => {
      M.FS.writeFile("/work/update.net", netlist);
      const dry = JSON.parse(M.ccall("jx_netlist", "string", ["string"], [JSON.stringify({ netlist: "/work/update.net", dry_run: true })]));
      assert.equal(dry.ok, true, JSON.stringify(dry)); assert.equal((dry.changes || []).length, 0);
      assert.ok(dry.report.some((m) => /Reconnect R1 pin 1 from A to VIN/.test(m.text)), JSON.stringify(dry.report));
      const a = JSON.parse(M.ccall("jx_netlist", "string", ["string"], [JSON.stringify({ netlist: "/work/update.net" })]));
      assert.equal(a.ok, true, JSON.stringify(a.report));
      const fp = (a.changes || []).find((c) => c.id === "00000000-0000-4000-a000-0000000000f1");
      assert.ok(fp && fp.kind === "MODIFIED", JSON.stringify((a.changes || []).map((c) => [c.kind, c.id])));
      assert.match(fp.sexpr, /\(net "VIN"\)/); assert.match(fp.sexpr, /\(net "OUT"\)/); assert.deepEqual(fp.padNets, { 1: "VIN", 2: "OUT" });
      // the track and the via on the pad follow it onto the new net
      for (const id of ["00000000-0000-4000-a000-00000000005a", "00000000-0000-4000-a000-00000000007a"]) { const c = a.changes.find((x) => x.id === id); assert.ok(c, id); assert.equal(c.netName, "VIN", JSON.stringify(c)); }
      const again = JSON.parse(M.ccall("jx_netlist", "string", ["string"], [JSON.stringify({ netlist: "/work/update.net" })]));
      assert.equal(again.ok, true); assert.equal((again.changes || []).length, 0, JSON.stringify(again.changes));
    });
    test("pin maps: the netlist binds pins to the footprint's pads, read from the library (missing: listed)", () => {
      // no library has T:R: the job names it for the host to fetch, and pins stay as numbered
      const miss = sjob({ job: "netlist", settings: { format: "kicad" }, output: "m.net" });
      assert.equal(miss.ok, true, JSON.stringify(miss)); assert.deepEqual(miss.footprints_missing, ["T:R"]);
      assert.match(S.FS.readFile("/out/m.net", { encoding: "utf8" }), /\(node\s+\(ref "R1"\)\s+\(pin "2"\)/);
      // the host put the footprint where the engine looks: pads 1 and 3, so pin 2 has no pad and leaves the netlist (as on the desktop)
      S.FS.mkdirTree("/jx-fp/T.pretty");
      S.FS.writeFile("/jx-fp/T.pretty/R.kicad_mod", `(footprint "R" (layer "F.Cu") (attr smd)
  (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
  (pad "3" smd rect (at 1 0) (size 1 1) (layers "F.Cu" "F.Mask")))\n`);
      const hit = sjob({ job: "netlist", settings: { format: "kicad" }, output: "h.net" });
      assert.equal(hit.ok, true, JSON.stringify(hit)); assert.equal(hit.footprints_missing, undefined);
      const text = S.FS.readFile("/out/h.net", { encoding: "utf8" });
      assert.match(text, /\(node\s+\(ref "R1"\)\s+\(pin "1"\)/); assert.doesNotMatch(text, /\(node\s+\(ref "R1"\)\s+\(pin "2"\)/);
      S.FS.unlink("/jx-fp/T.pretty/R.kicad_mod");
    });
    test("a project import (kicad-cli import) across the two engines: Eagle board + schematic into one project", () => {
      const dir = path.join(__dirname, "..", "..", "..", "qa", "data", "eeschema", "io", "eagle");
      const inputs = { "eagle-import-testfile.sch": fs.readFileSync(path.join(dir, "eagle-import-testfile.sch")), "eagle-import-testfile.brd": fs.readFileSync(path.join(dir, "eagle-import-testfile.brd")) };
      const clear = (FS, d) => { if (!FS.analyzePath(d).exists) { FS.mkdirTree(d); return; } for (const n of FS.readdir(d)) { if (n === "." || n === "..") continue; const p = d + "/" + n; if (FS.isDir(FS.stat(p).mode)) { clear(FS, p); FS.rmdir(p); } else FS.unlink(p); } };
      const put = (FS, d, files) => { for (const [n, data] of Object.entries(files)) { const p = d + "/" + n; FS.mkdirTree(p.slice(0, p.lastIndexOf("/"))); FS.writeFile(p, data); } };
      const list = (FS, d, rel = "", out = {}) => { for (const n of FS.readdir(d)) { if (n === "." || n === "..") continue; const p = d + "/" + n; if (FS.isDir(FS.stat(p).mode)) list(FS, p, rel + n + "/", out); else out[rel + n] = FS.readFile(p); } return out; };
      // the steps engine/jobfs.ts importProjectSteps takes: the board engine stops at the schematic step, the schematic
      // engine runs it, and the import runs again with its answer and files
      const answers = []; let outFiles = {}, a = null;
      for (let step = 0; step < 3; step++) {
        clear(M.FS, "/in"); clear(M.FS, "/out"); put(M.FS, "/in", inputs); put(M.FS, "/out", outFiles);
        a = JSON.parse(M.ccall("jx_job", "string", ["string"], [JSON.stringify({ job: "import_project", inputs: Object.keys(inputs).map((n) => "/in/" + n), output: "/out/demo", sch_answers: answers, list: "/out" })]));
        if (!a.need_schematic) break;
        const need = a.need_schematic;
        assert.equal(need.job, "sch_import"); assert.equal(need.project, "/out/demo.kicad_pro");
        clear(S.FS, "/in"); clear(S.FS, "/out"); put(S.FS, "/in", inputs);
        const s = JSON.parse(S.ccall("jx_job", "string", ["string"], [JSON.stringify({ job: "sch_import", input: need.input, output: need.output, project: need.project })]));
        assert.equal(s.ok, true, JSON.stringify(s.messages || s.error));
        answers.push({ code: s.code, net_name_map: s.net_name_map || {} });
        outFiles = list(S.FS, "/out");
      }
      assert.equal(a.ok, true, JSON.stringify(a.messages || a.error)); assert.equal(answers.length, 1);
      const names = (a.files || []).map((f) => f.name);
      for (const n of ["demo.kicad_pro", "demo.kicad_pcb", "demo.kicad_sch"]) assert.ok(names.includes(n), n + " in " + names.join(", "));
      // the project file links the board and the schematic's sheets
      const pro = JSON.parse(M.FS.readFile("/out/demo.kicad_pro", { encoding: "utf8" }));
      assert.ok((pro.boards || []).some((b) => b[1] === "demo.kicad_pcb"), JSON.stringify(pro.boards));
      assert.ok((pro.sheets || []).length >= 1, JSON.stringify(pro.sheets));
    });
  }
  console.log(`engine-export: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
