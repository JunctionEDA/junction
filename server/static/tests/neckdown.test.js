// neckdown.test.js — automatic neck-down into small pads (web/domains/pcb/tools/pcb-tools/neckdown.ts): a track wider
// than the pad it ends on narrows to the pad's width inside the pad plus half a track width; nothing changes for a
// pad as wide as the track or a pad of another net; the router's branch is split with new uuids.
// Run: node server/static/tests/neckdown.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, N = P.neckDown;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); } }
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg || ""} ${a} vs ${b}`);
const FP = (id, at, pads) => `(footprint "T:U" (layer "F.Cu") (uuid "${id}") (at ${at}) (property "Reference" "U1" (at 0 -3 0) (layer "F.SilkS") (uuid "${id}r"))
  ${pads.map((p, i) => `(pad "${i + 1}" smd rect (at ${p.at}) (size ${p.size}) (layers "F.Cu") (net ${p.net}) (uuid "${id}p${i}"))`).join(" ")})`;
const board = (body) => K.parseDoc(`(kicad_pcb (version 20260728) (generator "pcbnew") (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (net 0 "") (net 1 "VCC") (net 2 "SIG") ${body})`, "kicad_pcb");
const SEG = (id, a, b, w, net) => `(segment (start ${a}) (end ${b}) (width ${w}) (layer "F.Cu") (net ${net}) (uuid "${id}"))`;

console.log("neck-down");
test("a 0.5 mm track into a 0.3 mm wide pad necks to 0.3 mm inside the pad plus half the width", () => {
  const doc = board(FP("U", "10 10", [{ at: "0 0", size: "1.0 0.3", net: '1 "VCC"' }]));
  const pads = N.netPads(doc, { code: 1, name: "VCC" }, "F.Cu");
  const ps = N.neckPieces(pads, [0, 10], [10, 10], 0.5);
  assert.equal(ps.length, 2);
  close(ps[0].width, 0.5); close(ps[1].width, 0.3);
  // the pad runs from x 9.5 to 10.5: the neck starts half a width (0.25) before its edge
  close(ps[1].a[0], 9.25); assert.deepEqual(ps[1].b, [10, 10]);
});
test("a track entering along the pad's long side uses the pad's smaller dimension and its own exit distance", () => {
  const doc = board(FP("U", "10 10", [{ at: "0 0", size: "0.3 1.2", net: '1 "VCC"' }]));
  const ps = N.neckPieces(N.netPads(doc, { code: 1, name: "VCC" }, "F.Cu"), [10, 0], [10, 10], 0.6);
  close(ps[1].width, 0.3); close(ps[1].a[1], 10 - 0.6 - 0.3);
});
test("nothing changes when the pad is as wide as the track, or belongs to another net", () => {
  const doc = board(FP("U", "10 10", [{ at: "0 0", size: "1 1", net: '1 "VCC"' }, { at: "5 0", size: "0.2 0.2", net: '2 "SIG"' }]));
  assert.equal(N.neckPieces(N.netPads(doc, { code: 1, name: "VCC" }, "F.Cu"), [0, 10], [10, 10], 0.5).length, 1);
  assert.equal(N.neckPieces(N.netPads(doc, { code: 1, name: "VCC" }, "F.Cu"), [0, 10], [15, 10], 0.5).length, 1, "SIG pad ignored");
});
test("both ends in small pads: three pieces; a short track is all neck", () => {
  const doc = board(FP("U", "0 0", [{ at: "0 0", size: "0.25 0.25", net: '1 "VCC"' }, { at: "10 0", size: "0.3 0.3", net: '1 "VCC"' }, { at: "11 0", size: "0.3 0.3", net: '1 "VCC"' }]));
  const pads = N.netPads(doc, { code: 1, name: "VCC" }, "F.Cu");
  const ps = N.neckPieces(pads, [0, 0], [10, 0], 0.6);
  assert.deepEqual(ps.map((p) => p.width), [0.25, 0.6, 0.3]);
  const short = N.neckPieces(pads, [10, 0], [11, 0], 0.6); assert.equal(short.length, 1); close(short[0].width, 0.3);
});
test("the router's branch: new tracks are split, tracks already on the board are left alone", () => {
  const base = board(FP("U", "10 10", [{ at: "0 0", size: "1.0 0.3", net: '1 "VCC"' }]) + SEG("old", "10 10", "10 20", 0.5, 1));
  const b = board(FP("U", "10 10", [{ at: "0 0", size: "1.0 0.3", net: '1 "VCC"' }]) + SEG("old", "10 10", "10 20", 0.5, 1) + SEG("new", "0 10", "10 10", 0.5, 1));
  const out = N.neckDownBranch(base, b);
  assert.notEqual(out, b, "a new branch");
  const segs = Array.from(out.items.values()).filter((it) => it.kind === "segment");
  assert.equal(segs.length, 3);
  const w = (it) => K.num(K.kid(it.node, "width")[1]);
  assert.equal(w(out.items.get("old")), 0.5, "old track untouched");
  assert.equal(w(out.items.get("new")), 0.5, "the first piece keeps the uuid");
  assert.ok(segs.some((s) => w(s) === 0.3 && s.id !== "new" && s.id !== "old"), "the neck piece has a new uuid");
  assert.equal(b.items.get("new") && w(b.items.get("new")), 0.5); assert.equal(Array.from(b.items.values()).filter((it) => it.kind === "segment").length, 2, "the input branch is not changed");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
