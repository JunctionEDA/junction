// Node test for a STEP file another CAD system wrote, on its way into an Import feature (web/domains/mechanical/
// mcp/import-version.ts, used by the enclosure from Onshape): the board's own bodies are left out, the rest is put
// where the board is, metres and millimetres are the same, and a newer version keeps the names of the older one.
// The files are written here by the real kernel: as a list of parts, as Onshape exports a Part Studio, and as an
// assembly of placed parts, as it exports an assembly.
// Run: node server/static/tests/cad-import-version.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const server = path.join(__dirname, "..", "..");
const esbuild = require(path.join(server, "node_modules", "esbuild"));

process.env.KC_OCC_WASM = path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm");
execFileSync(process.execPath, [path.join(server, "scripts", "gen-cad-registry.mjs")]);
const entry = `export { nextVersion, placedFile } from "./mcp/import-version"; export { kernel } from "./mcp/host"; export { FEATURES, RegenEngine } from "./kernel/index"; export { bodiesOf, readStep, writeStep } from "./kernel/ops/exchange-step"; export { xform } from "./kernel/ops/sheetmetal";`;
const bundle = esbuild.buildSync({ stdin: { contents: entry, resolveDir: path.join(server, "web", "domains", "mechanical"), loader: "ts" }, bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node",
  inject: [path.join(server, "web", "platform", "mcp", "import-meta.js")], define: { "import.meta.url": "__kc_import_meta_url" } });
const M = { exports: {} }; new Function("module", "exports", "require", "__dirname", "__filename", bundle.outputFiles[0].text)(M, M.exports, require, __dirname, __filename);
const { bodiesOf, kernel, nextVersion, placedFile, readStep, writeStep, xform, FEATURES, RegenEngine } = M.exports;
const quiet = console.log; console.log = (...a) => { if (!/Transfer|Step File Name|WorkSession|^\s*\**\s*$/.test(String(a[0]))) quiet(...a); };

const feature = (id, type, params) => ({ id, type, name: id, suppressed: false, params });
const block = (id, x0, y0, z0, x1, y1, z1) => {
  const e = {}; [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].forEach(([x, y], i) => { e[`p${i}`] = { type: "point", x, y }; e[`l${i}`] = { type: "line", a: `p${i}`, b: `p${(i + 1) % 4}` }; });
  return [feature(`${id}-s`, "sketch", { plane: { kind: "plane", plane: "top", offset: 0 }, sketch: { version: 1, entities: e, constraints: {} } }),
    feature(id, "extrude", { profile: { sketch: `${id}-s`, regions: null }, operation: "new", endType: "blind", depth: z1 - z0, flip: false, targets: [] }),
    ...(z0 ? [feature(`${id}-up`, "transform", { bodies: [id], dx: 0, dy: 0, dz: z0, axis: "z", axisEdge: null, angle: 0, copy: false })] : [])];
};
/** The board (a slab and two chips) with a floor and a lid around it. */
const BOARD = { "case-test": [0, 0, 0, 50, 30, 1.6], U1: [5, 5, 1.6, 12, 10, 3], "U1 ": [20, 5, 1.6, 27, 10, 3] };
const CASE = { Floor: [-3, -3, -6, 53, 33, -4], Lid: [-3, -3, 8, 53, 33, 10] };
/** The parts as a STEP file, each moved by `place` (twelve numbers), as `kind` writes them. */
async function fileOf(parts, { unit = "mm", place = null, kind = "parts" } = {}) {
  const k = await kernel(), names = Object.keys(parts), engine = new RegenEngine(k, FEATURES), features = names.flatMap((n, i) => block(`b${i}`, ...parts[n]));
  const r = await engine.regenerate(features, features.length); assert.ok(r.features.every((f) => f.status === "ok"), JSON.stringify(r.features));
  const list = names.map((n, i) => ({ id: `b${i}`, name: n.trim(), shape: engine.state.bodies.find((b) => b.id === `b${i}`).shape })), keep = (x) => x;
  const bytes = kind === "assembly" ? assembly(k.oc, list, place) : writeStep(k, place ? list.map((p) => ({ ...p, shape: xform(k, p.shape, place, keep) })) : list, { unit });
  engine.dispose(); return bytes;
}
/** One assembly whose components are the parts, all placed by the same twelve numbers: the parts themselves stay where they were modelled. */
function assembly(oc, list, place) {
  const text = (s) => new oc.TCollection_ExtendedString(s, true), doc = new oc.TDocStd_Document(text("XmlXCAF")), tool = oc.XCAFDoc_DocumentTool.ShapeTool(doc.Main());
  oc.XCAFDoc_DocumentTool.SetLengthUnit(doc, 0.001);
  const top = tool.NewShape(); oc.TDataStd_Name.Set(top, text("Assembly 1"));
  const t = new oc.gp_Trsf(); if (place) t.SetValues(...place); const at = new oc.TopLoc_Location(t);
  for (const p of list) { const label = tool.AddShape(p.shape, false, false); oc.TDataStd_Name.Set(label, text(p.name)); const c = tool.AddComponent(top, label, at); oc.TDataStd_Name.Set(c, text(`${p.name} <1>`)); }
  tool.UpdateAssemblies();
  const w = new oc.STEPCAFControl_Writer(); oc.Interface_Static.SetCVal("write.step.schema", "AP214IS"); oc.Interface_Static.SetCVal("write.step.unit", "MM"); w.SetNameMode(true);
  assert.ok(w.Perform(doc, "/assembly.step", new oc.Message_ProgressRange())); const out = oc.FS.readFile("/assembly.step"); oc.FS.unlink("/assembly.step"); return out;
}
/** Where the bodies of a file are: their boxes in mm, rounded to a tenth of a micron. */
async function boxesIn(bytes) {
  const k = await kernel(), r = readStep(k, bytes), oc = k.oc;
  return bodiesOf(k, r.shape).map((s) => { const b = new oc.Bnd_Box(); oc.BRepBndLib.AddOptimal(s, b, false, false); return [...k.xyz(b.CornerMin()), ...k.xyz(b.CornerMax())].map((v) => Math.round(v * 1e4) / 1e4 + 0); });
}
const near = (got, want, tol = 1e-3) => { assert.equal(got.length, want.length); got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= tol, `${JSON.stringify(got)} is not ${JSON.stringify(want)}`)); };
const all = Object.values(CASE);

test("nothing to leave out and nothing to move: the file stays as it came, byte for byte", async () => {
  const bytes = await fileOf(CASE), r = await placedFile(bytes, "Enclosure");
  assert.deepEqual([r.rewritten, r.parts], [false, ["Floor", "Lid"]]); assert.equal(r.bytes, bytes);
  assert.equal((await placedFile(bytes, "Enclosure", { skip: ["U7"], place: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0] })).bytes, bytes);
});

test("the board's bodies are left out by their names, as many of each as are named", async () => {
  const bytes = await fileOf({ ...BOARD, ...CASE });
  const r = await placedFile(bytes, "Enclosure", { skip: ["case-test", "U1", "U1"] });
  assert.deepEqual([r.rewritten, r.parts], [true, ["Floor", "Lid"]]);
  const at = await boxesIn(r.bytes); assert.equal(at.length, 2); at.forEach((b, i) => near(b, all[i]));
  assert.match(new TextDecoder().decode(r.bytes), /PRODUCT\('Floor'/);
  // the person's own part may be called like one of the board: only as many go as the board has
  assert.deepEqual((await placedFile(bytes, "Enclosure", { skip: ["case-test", "U1"] })).parts, ["U1", "Floor", "Lid"]);
  // everything belongs to the board: no part is left, and the caller says so
  assert.deepEqual((await placedFile(await fileOf(BOARD), "Enclosure", { skip: ["case-test", "U1", "U1"] })).parts, []);
});

test("the enclosure is put where the board is: turned, moved and in metres", async () => {
  const [s, c] = [Math.sin(Math.PI / 6), Math.cos(Math.PI / 6)], place = [c, -s, 0, 120, s, c, 0, -40, 0, 0, 1, 15];
  for (const unit of ["mm", "m", "in"]) {
    const r = await placedFile(await fileOf(CASE, { unit, place }), "Enclosure", { place });
    assert.equal(r.rewritten, true); (await boxesIn(r.bytes)).forEach((b, i) => near(b, all[i]));
    assert.match(new TextDecoder().decode(r.bytes), /SI_UNIT\(\.MILLI\.,\.METRE\.\)/, "it is stored in millimetres");
  }
});

test("an assembly: the board's parts are left out, and the rest comes back to where it was modelled", async () => {
  const place = [0, -1, 0, 30, 1, 0, 0, 7, 0, 0, 1, -2], bytes = await fileOf({ ...BOARD, ...CASE }, { kind: "assembly", place });
  assert.match(new TextDecoder().decode(bytes), /NEXT_ASSEMBLY_USAGE_OCCURRENCE/, "it is an assembly");
  near((await boxesIn(bytes))[0], [0, 7, -2, 30, 57, -0.4]);
  const r = await placedFile(bytes, "Enclosure", { skip: ["case-test", "U1", "U1"], place });
  assert.deepEqual(r.parts, ["Floor", "Lid"]); (await boxesIn(r.bytes)).forEach((b, i) => near(b, all[i]));
});

test("a board that stands on its edge is taken back exactly too", async () => {
  const place = [1, 0, 0, 4, 0, 0, -1, 10, 0, 1, 0, 3], r = await placedFile(await fileOf(CASE, { place }), "Enclosure", { place });
  (await boxesIn(r.bytes)).forEach((b, i) => near(b, all[i]));
});

test("a newer version, in metres and moved with the board: what is the same is seen, what changed keeps its names", async () => {
  const place = [0, 1, 0, 5, -1, 0, 0, 60, 0, 0, 1, 1], skip = ["case-test", "U1", "U1"], first = (await placedFile(await fileOf({ ...BOARD, ...CASE }), "Enclosure", { skip })).bytes;
  const again = (await placedFile(await fileOf({ ...BOARD, ...CASE }, { unit: "m", place }), "Enclosure", { skip, place })).bytes;
  const same = await nextVersion("case", { bytes: first }, again); assert.equal(same.same, true, JSON.stringify(same)); assert.deepEqual(same.faces, { kept: 12, lost: 0, added: 0 });

  // a higher lid, wider all round, and a new part before it in the file
  const higher = (await placedFile(await fileOf({ ...BOARD, Clip: [60, 0, 0, 65, 5, 5], Floor: CASE.Floor, Lid: [-4, -4, 12, 54, 34, 14] }), "Enclosure", { skip })).bytes;
  const next = await nextVersion("case", { bytes: first }, higher);
  assert.equal(next.same, false); assert.deepEqual(next.gone, []); assert.equal(next.faces.lost, 0); assert.equal(next.faces.added, 6);
  assert.deepEqual(next.names.solids.map((x) => x.s), [3, 1, 2], "the clip is new; floor and lid keep their ids");
  // and the version after that starts from those names
  const without = await nextVersion("case", { bytes: higher, names: next.names }, (await placedFile(await fileOf({ Lid: [-4, -4, 12, 54, 34, 15] }), "Enclosure")).bytes);
  assert.deepEqual(without.names.solids.map((x) => x.s), [2]); assert.equal(without.gone.length, 2); assert.equal(without.names.next, 4, "a name that was used is not given to another part");
});

test("a file that is no STEP file is refused with a sentence", async () => {
  await assert.rejects(placedFile(new TextEncoder().encode("<html>Sign in</html>"), "Enclosure"), (e) => /\.$/.test(e.message) && e.message.length > 20);
});
