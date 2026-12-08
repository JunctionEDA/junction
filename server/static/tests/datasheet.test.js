// node server/static/tests/datasheet.test.js — New Symbol / Footprint from Datasheet (common/datasheet/*, the
// schematic engine's jx_datasheet; editor/datasheet.ts is its dialog, mcp part_from_datasheet its tool).
//
//   1. the engine lists the IPC-7351B wizards, and its C++ wizards build what the browser's Footprint Wizard
//      (plugins/ipc7351.ts) builds, footprint text and messages, on random values;
//   2. a small datasheet PDF (scripts/datasheet-fixture.cjs: a title page, a pin table, a QFN package dimension table; Flate streams)
//      is read: part number, the package with its dimensions and page, the pin list, the footprint proposal;
//   3. the part is built: the symbol (stacked ground pins, the exposed pad) and the footprint (16 pads + EP, KiCad
//      library name) agree, and a pin without a pad is reported;
//   4. a file that is not a PDF is refused with a message.
// Skipped (exit 0) when the schematic engine is not built here (static/dist/pyodide/junction-sch-engine.*) or has no
// jx_datasheet.
"use strict";
const path = require("path"), assert = require("assert/strict"), fs = require("fs");
const { webPath } = require("./web-path");
const esbuild = require("esbuild");
const DIR = process.env.JX_ENGINE_DIR || path.join(__dirname, "..", "dist", "pyodide");
if (!fs.existsSync(path.join(DIR, "junction-sch-engine.js"))) { console.log("datasheet: the schematic engine is not built here; skipped"); process.exit(0); }

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + String(e.message || e).split("\n").slice(0, 20).join("\n       ")); } }
function load(file) {
  const out = esbuild.buildSync({ entryPoints: [webPath(file)], bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent" });
  const m = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(m, m.exports, require); return m.exports;
}

const { mkPdf } = require("../../scripts/datasheet-fixture.cjs");

(async () => {
  const S = await require(path.join(DIR, "junction-sch-engine.js"))({ print: () => {}, printErr: () => {} });
  if (typeof S._jx_datasheet !== "function") { console.log("datasheet: this schematic engine has no jx_datasheet; skipped"); process.exit(0); }
  console.log("datasheet wizard on the schematic engine");
  const call = (req, bytes) => {
    const r = Object.assign({}, req);
    if (bytes) { S.FS.mkdirTree("/work"); S.FS.writeFile("/work/datasheet.pdf", bytes); r.pdf = "/work/datasheet.pdf"; }
    return JSON.parse(S.ccall("jx_datasheet", "string", ["string"], [JSON.stringify(r)]));
  };

  test("the engine lists the footprint wizards", () => {
    const ids = call({ op: "wizards" }).wizards.map((w) => w.id);
    for (const id of ["ipc_chip", "ipc_gullwing", "ipc_nolead", "ipc_bga", "ipc_sot", "ipc_dip"]) assert.ok(ids.includes(id), id + " in " + ids);
  });

  test("the C++ IPC-7351B wizards build what the browser's Footprint Wizard builds", () => {
    const { ipcWizardCall, IPC_WIZARDS } = load("plugins/ipc7351.ts");
    let seed = 11; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const sorted = (o) => JSON.stringify(o, (k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
    let built = 0, bad = [];
    for (let k = 0; k < 1200; k++) {
      const w = pick(IPC_WIZARDS);
      const values = w.pages.map((pg) => pg.params.map((p) => {
        if (rnd() < 0.3) return p.value;
        if (p.units === "mm") return String(+(Number(p.value) * (0.5 + rnd())).toFixed(pick([1, 2, 3])));
        if (p.units === "integer") return String(pick([4, 6, 8, 12, 14, 16, 20, 24, 28, 32, 48, 64, 7, 3]));
        if (p.units.includes(",")) return pick(p.units.split(","));
        if (p.units === "string") return rnd() < 0.7 ? "" : pick(["0.1", "0.3", "-0.02", "x", " 0.2 "]);
        return p.value;
      }));
      const a = ipcWizardCall(w.id, { op: "build", values }), b = call({ op: "ipc", id: w.id, values });
      if (a.footprint) built++;
      if (sorted(a) !== sorted(b) && bad.length < 3) bad.push(`${w.id} ${JSON.stringify(values)}`);
    }
    assert.ok(built > 600, `only ${built} footprints built`);
    assert.deepEqual(bad, []);
  });

  const info = call({ op: "read" }, mkPdf());
  test("a datasheet PDF is read: part, package and its dimension table, pin list", () => {
    assert.equal(info.error, undefined, info.error);
    assert.equal(info.part, "XYZ1234"); assert.equal(info.pageCount, 3);
    const p = info.packages[info.package];
    assert.equal(p.name, "QFN-16"); assert.equal(p.family, "nolead4"); assert.equal(p.pins, 16); assert.equal(p.dimsPage, 3);
    assert.deepEqual(p.dims.D2, { min: 1.55, nom: 1.7, max: 1.8 }); assert.equal(p.dims.e.nom, 0.5);
    const set = info.pinSets[info.pinSet];
    assert.equal(set.page, 2); assert.equal(set.pins.length, 17);
    assert.deepEqual(set.pins[0], Object.assign({}, set.pins[0], { number: "1", name: "SDA" }));
    assert.equal(set.pins.find((x) => x.name === "VDD").etype, "power_in");
    assert.equal(set.pins.find((x) => x.name === "NC").etype, "no_connect");
  });

  test("the package proposes the no-lead wizard with the drawing's values", () => {
    const pr = info.packages[info.package].proposal;
    assert.equal(pr.wizard, "ipc_nolead"); assert.deepEqual(pr.estimated, []);
    assert.equal(pr.extra.epName, "EP"); assert.equal(pr.footprintName, "QFN-16-1EP_3x3mm_P0.5mm_EP1.7x1.7mm");
  });

  const pr = info.packages[info.package].proposal, pins = info.pinSets[info.pinSet].pins.map((x) => ({ number: x.number, name: x.name, etype: x.etype }));
  const out = call({ op: "build", name: info.part, reference: "U", pins, footprint: { wizard: pr.wizard, values: pr.values, extra: pr.extra, name: pr.footprintName }, footprintLibrary: "Sensors" });
  test("the symbol and the footprint are built and agree", () => {
    assert.deepEqual(out.warnings || [], []);
    assert.equal(out.footprintId, "Sensors:QFN-16-1EP_3x3mm_P0.5mm_EP1.7x1.7mm");
    assert.match(out.symbol, /^\(kicad_symbol_lib \(version 20241209\)/);
    assert.match(out.symbol, /\(property "Footprint" "Sensors:QFN-16-1EP_3x3mm_P0\.5mm_EP1\.7x1\.7mm"/);
    const syms = [...out.symbol.matchAll(/\(pin (\w+) \w+[\s\S]*?\(number "([^"]+)"/g)].map((m) => m[2]);
    assert.deepEqual([...syms].sort(), pins.map((x) => x.number).sort());
    // the three GND pins stack: one shown, the others hidden and passive
    assert.ok(/\(pin passive line[\s\S]*?\(hide yes\)/.test(out.symbol), "a stacked ground pin is hidden");
    const pads = [...out.footprint.matchAll(/\(pad "([^"]*)"/g)].map((m) => m[1]);
    assert.ok(pads.includes("EP")); assert.equal(new Set(pads.filter((x) => x !== "EP" && x !== "")).size, 16);
  });

  test("a pin with no pad is reported", () => {
    const o = call({ op: "build", name: "X", pins: [...pins, { number: "18", name: "EXTRA", etype: "input" }], footprint: { wizard: pr.wizard, values: pr.values, extra: pr.extra } });
    assert.ok((o.warnings || []).some((w) => /18/.test(w)), JSON.stringify(o.warnings));
  });

  test("a file that is not a PDF is refused", () => {
    const o = call({ op: "read" }, Buffer.from("hello, this is not a datasheet"));
    assert.ok(o.error, JSON.stringify(o).slice(0, 200));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
