// import-sheet.test.js — Place > Import Sheet... as SCH_EDIT_FRAME::LoadSheetFromFile (sheet.cpp) does it:
//   - the hierarchy below the chosen file comes along (SCH_IO_KICAD_SEXPR loadHierarchy: Sheetfiles relative to the
//     file naming them, shared screens loaded once, an ancestor not loaded again, a missing file an error),
//   - the sub-sheets' symbols get their instances as SCH_SHEET_PATH::AddNewSymbolInstances gives them (the instance
//     on the loaded path, else the path below the root, else the first one with its project name; the source's
//     SourceRefSuffix stripped unless the instance path is this project's, SCHEMATIC::IsInstancePathInProject),
//   - no NextRefSuffix (that is SCH_EDITOR_CONTROL::Paste's).
// Run: node server/static/tests/import-sheet.test.js
"use strict";
const assert = require("assert/strict");
const path = require("path"), fs = require("fs");
const { webPath } = require("./web-path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
globalThis.window = globalThis;
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
function load(...p) {
  const out = esbuild.buildSync({ entryPoints: [webPath(...p)], bundle: true, format: "cjs", target: "es2020", write: false, platform: "node", logLevel: "silent" });
  const m = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(m, m.exports, require); return m.exports;
}
const K = globalThis.KiCadCanvas;
const SI = load("tools", "sch-tools", "sheet-instances.ts"), L = load("dialogs", "import-sheet-logic.ts");

let passed = 0, failed = 0; const queue = [];
const test = (name, fn) => queue.push([name, fn]);

const F = (n, v) => `(property "${n}" "${v}" (at 0 0 0) (effects (font (size 1.27 1.27))))`;
const sheet = (id, file, sfx) => `(sheet (at 100 100) (size 20 10) (uuid "${id}") ${F("Sheetname", id)} ${F("Sheetfile", file)}${sfx ? " " + F("Reference Suffix", sfx) : ""})`;
const sym = (id, insts) => `(symbol (lib_id "Device:R") (at 10 10 0) (unit 1) (uuid "${id}") ${F("Reference", "R?")} ${F("Value", "10k")} (instances ${insts.map(([proj, paths]) => `(project "${proj}" ${paths.map(([p, r]) => `(path "${p}" (reference "${r}") (unit 1))`).join(" ")})`).join(" ")}))`;
const schText = (uuid, body) => `(kicad_sch (version 20250114) (generator "eeschema") (uuid "${uuid}") (paper "A4") (lib_symbols) ${body})`;
const node = (text) => K.parseAll(text)[0];

/** The project's files as the reader sees them (path -> text). */
function reader(files) {
  const docs = new Map();
  return async (file, from) => {
    const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "", p = dir ? dir + "/" + file : file;
    if (!files[p]) return null;
    if (!docs.has(p)) docs.set(p, { docId: "d:" + p, path: p, doc: K.parseDoc(files[p]) });
    return docs.get(p);
  };
}
const refsOf = (other, id) => {
  const d = other.find((o) => o.path === "amp.kicad_sch"); assert.ok(d, "amp.kicad_sch changed");
  const c = d.changes.find((x) => x.id === id); assert.ok(c, id + " changed");
  const n = K.parseAll(c.sexpr || c.itemSexpr)[0];
  const out = [];
  for (const inst of n.filter((x) => Array.isArray(x) && x[0] === "instances")) for (const pr of inst.filter((x) => Array.isArray(x) && x[0] === "project"))
    for (const pa of pr.filter((x) => Array.isArray(x) && x[0] === "path")) out.push([pr[1], pa[1], pa.find((x) => Array.isArray(x) && x[0] === "reference")[1]]);
  return out;
};

test("sourceRefSuffix / stripSourceSuffix: a foreign path loses the loaded path's composed suffix, a project path keeps its reference", () => {
  const sA = node(sheet("sa", "amp.kicad_sch", "_L"));
  assert.equal(SI.sourceRefSuffix("/SR/sa", [sA], () => false), "_L");
  assert.equal(SI.sourceRefSuffix("/root/sa", [sA], (p) => p.startsWith("/root")), "");
  assert.equal(SI.stripSourceSuffix("R1_L", "_L"), "R1");
    assert.equal(SI.stripSourceSuffix("R?", "_L"), "R?");             // unannotated: as it is
  assert.equal(SI.stripSourceSuffix("_L", "_L"), "_L");             // nothing left: as it is
  assert.equal(SI.stripSourceSuffix("R1", ""), "R1");
});

test("AddNewSymbolInstances: loaded path, path below the root, first instance (its project name kept), field", async () => {
  const sA = node(sheet("sa", "amp.kicad_sch", "_L"));
  const amp = schText("amp", [
    sym("r1", [["src", [["/SR/sa", "R1_L"], ["/SR/other", "R9_L"]]]]),     // the loaded path /SR/sa
    sym("r2", [["here", [["/root/sa", "R5_L"]]]]),                          // below the root, a path of this project
    sym("r3", [["other", [["/ZZ/zz", "R7_L"]]]]),                           // neither: the first one
    `(symbol (lib_id "Device:R") (at 0 0 0) (unit 1) (uuid "r4") ${F("Reference", "R3_L")} ${F("Value", "1k")})`,   // none: the field
  ].join(" "));
  const files = { "main.kicad_sch": schText("root", ""), "amp.kicad_sch": amp };
  const other = await SI.pastedSheetInstanceChanges(reader(files), {
    hereFile: "main.kicad_sch", herePaths: ["/root"], project: "here", keep: true,
    sheets: [{ id: "new1", clipId: "sa", file: "amp.kicad_sch", src: sA }],
    imported: { rootUuid: "SR", inProject: (p) => p.split("/")[1] === "root" },
    annotate() {},
  });
  const on = (id) => refsOf(other, id).find((r) => r[1] === "/root/new1");
  assert.deepEqual(on("r1"), ["here", "/root/new1", "R1"]);
  assert.deepEqual(on("r2"), ["here", "/root/new1", "R5_L"]);
  assert.deepEqual(on("r3"), ["other", "/root/new1", "R7"]);
  assert.deepEqual(on("r4"), ["here", "/root/new1", "R3_L"]);
});

test("a paste (no import) keeps updatePastedSymbol: the clipboard path's instance as it is", async () => {
  const sA = node(sheet("sa", "amp.kicad_sch", "_L"));
  const files = { "main.kicad_sch": schText("root", ""), "amp.kicad_sch": schText("amp", sym("r1", [["p", [["/root/sa", "R1_L"]]]])) };
  const other = await SI.pastedSheetInstanceChanges(reader(files), { hereFile: "main.kicad_sch", herePaths: ["/root"], project: "p", keep: true, sheets: [{ id: "new1", clipId: "sa", file: "amp.kicad_sch", src: sA }], annotate() {} });
  assert.deepEqual(refsOf(other, "r1").find((r) => r[1] === "/root/new1"), ["p", "/root/new1", "R1_L"]);
});

test("loadImportHierarchy: root, sub-sheets relative to their file, shared screen once, ancestor and missing errors", () => {
  const top = schText("TOP", `${sheet("a", "sub/a.kicad_sch")} ${sheet("b", "sub/a.kicad_sch")} ${sheet("m", "gone.kicad_sch")}`);
  const a = schText("A", `${sheet("c", "c.kicad_sch")}`);
  const c = schText("C", `${sheet("loop", "a.kicad_sch")}`);
  const files = [{ name: "proj/sub/c.kicad_sch", text: c }, { name: "proj/top.kicad_sch", text: top }, { name: "proj/sub/a.kicad_sch", text: a }];
  assert.equal(L.importRoot(files).name, "proj/top.kicad_sch");
  const h = L.loadImportHierarchy(files);
  assert.equal(h.rootUuid, "TOP");
  assert.deepEqual(h.subs.map((s) => s.file), ["sub/a.kicad_sch", "sub/c.kicad_sch"]);
  assert.deepEqual(h.errors, [
    "Could not load sheet 'proj/sub/a.kicad_sch' because it already appears as a direct ancestor in the schematic hierarchy.",
    "Unable to open proj/gone.kicad_sch for reading.",
  ]);
  assert.equal(L.PARTIAL_LOAD_MSG, "The entire schematic could not be loaded.  Errors occurred attempting to load hierarchical sheet schematics.");
});

test("Import Sheet: no NextRefSuffix on its sheets, the import root reaches the instance sync, the sub-sheets are created before the paste", () => {
  const cb = fs.readFileSync(webPath("tools", "sch-tools", "clipboard.ts"), "utf8");
  assert.match(cb, /if \(pasteSuffixes && ctx && !o\.importSheet\) pasteSheetSuffix\(/);
  assert.match(cb, /importRoot: o\.importSheet \? o\.importSheet\.rootUuid : null/);
  const dlg = fs.readFileSync(webPath("dialogs", "import-sheet.ts"), "utf8");
  const ensure = dlg.indexOf("ensureSheetDoc(toolCtx(), s.file, s.text)"), paste = dlg.indexOf("m._.pasteText(toolCtx(), text");
  assert.ok(ensure > 0 && paste > ensure);
  assert.match(dlg, /importSheet: \{ rootUuid \}/);
  assert.match(dlg, /confirmBox\("Schematic Load Error", PARTIAL_LOAD_MSG/);
});

(async () => {
  console.log("import sheet");
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log("  ok   " + name); }
    catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 6).join("\n       ")); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
