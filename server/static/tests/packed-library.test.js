// node server/static/tests/packed-library.test.js — packed footprint libraries (pcb-tools/packed-library.ts): a .pretty
// folder as one <Lib>.pretty.zip and back, with the desktop app able to read the unzipped folder as it is.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const PL = globalThis.PcbTools.packedLibrary;

const fp = (name) => `(footprint "${name}"\n\t(version 20241229)\n\t(generator "pcbnew")\n\t(layer "F.Cu")\n\t(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask"))\n)\n`;

test("the packed file is a ZIP of <Lib>.pretty/ with each footprint, in name order", async () => {
  const r = await PL.packLibrary("MyParts", [{ name: "R_0603", text: fp("R_0603") }, { name: "C_0402", text: fp("C_0402") }, { name: "bad", text: "(symbol x)" }]);
  assert.equal(r.fileName, "MyParts.pretty.zip"); assert.equal(r.count, 2);
  assert.equal(r.bytes[0], 0x50); assert.equal(r.bytes[1], 0x4b);   // "PK"
  const back = await PL.unpackLibrary(r.bytes, r.fileName);
  assert.deepEqual(back.libraries, ["MyParts"]);
  assert.deepEqual(back.files.map((f) => f.path), ["MyParts.pretty/C_0402.kicad_mod", "MyParts.pretty/R_0603.kicad_mod"]);
  assert.equal(back.files[1].text, fp("R_0603"));
});

test("a library can be renamed on the way in, and a flat zip takes the file's name", () => {
  const enc = new TextEncoder();
  const one = PL.unpackEntries([{ name: "Old.pretty/", data: new Uint8Array(0) }, { name: "Old.pretty/U1.kicad_mod", data: enc.encode(fp("U1")) }], "Old", "New");
  assert.deepEqual(one.libraries, ["New"]); assert.equal(one.files[0].path, "New.pretty/U1.kicad_mod");
  const flat = PL.unpackEntries([{ name: "A.kicad_mod", data: fp("A") }, { name: "readme.txt", data: "hi" }, { name: "__MACOSX/._A.kicad_mod", data: "x" }], PL.libraryFromFileName("Vendor Parts.zip"));
  assert.deepEqual(flat.libraries, ["Vendor Parts"]); assert.equal(flat.files.length, 1);
  assert.deepEqual(flat.skipped.map((s) => s.name), ["readme.txt"]);
});

test("several libraries in one archive, junk and duplicates skipped", () => {
  const r = PL.unpackEntries([
    { name: "libs/A.pretty/X.kicad_mod", data: fp("X") }, { name: "libs/B.pretty/X.kicad_mod", data: fp("X") },
    { name: "libs/B.pretty/x.kicad_mod", data: fp("x") }, { name: "libs/B.pretty/Y.kicad_mod", data: "(not a footprint)" },
  ], "Z", "Renamed");
  assert.deepEqual(r.libraries, ["A", "B"]);   // a rename applies only to a one-library archive
  assert.equal(r.files.length, 2); assert.equal(r.skipped.length, 2);
});

test("names a library cannot hold are made safe; a bad file is refused with the reason", async () => {
  assert.equal(PL.packedFileName("a/b:c"), "a_b_c.pretty.zip");
  assert.equal(PL.libraryFromFileName("/tmp/Foo.pretty.zip"), "Foo");
  await assert.rejects(() => PL.unpackLibrary(new Uint8Array([1, 2, 3]), "x.zip"), /not a packed footprint library/);
});
