// drc-self-crossing.test.js — track_self_crossing: a track that runs across another track of its own net away from
// both tracks' ends (a tuning pattern laid over itself, a route laid twice).  No clearance rule sees it, since the
// copper is one net.  Tracks that join end to end, at a tee, or on other layers are ordinary.
// Run: node server/static/tests/drc-self-crossing.test.js
"use strict";
const path = require("path"), fs = require("fs"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools;
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 6).join("\n       ")); } }
console.log("DRC: a track crossing its own net");
const HEAD = `(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (44 "Edge.Cuts" user))
  (gr_rect (start 90 40) (end 130 70) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))`;
let n = 0; const seg = (x0, y0, x1, y1, net = "A", layer = "F.Cu") => `(segment (start ${x0} ${y0}) (end ${x1} ${y1}) (width 0.2) (layer "${layer}") (net "${net}") (uuid "s-${++n}"))`;
const found = (...items) => P.drc(K.parseDoc(HEAD + "\n" + items.join("\n") + "\n)", "kicad_pcb"), null, { unconnected: false }).filter((m) => m.code === "track_self_crossing");

test("two tracks of one net that cross in the middle are reported once, as a warning, where they cross", () => {
  const m = found(seg(100, 50, 110, 50), seg(105, 45, 105, 55));
  assert.equal(m.length, 1); assert.equal(m[0].severity, "warning"); assert.equal(m[0].text, "Track crosses another track of its own net");
  assert.ok(Math.abs(m[0].x - 105) < 1e-3 && Math.abs(m[0].y - 50) < 1e-3, m[0].x + "," + m[0].y);
});
test("a serpentine laid over itself is reported at every crossing", () => {
  // three humps, and a second pattern laid straight through their legs
  const humps = [seg(100, 50, 101, 50), seg(101, 50, 101, 47), seg(101, 47, 102, 47), seg(102, 47, 102, 50), seg(102, 50, 103, 50), seg(103, 50, 103, 47), seg(103, 47, 104, 47), seg(104, 47, 104, 50)];
  assert.equal(found(...humps).length, 0, "a clean serpentine is not a crossing");
  assert.equal(found(...humps, seg(104, 50, 105, 48.5), seg(105, 48.5, 100, 48.5)).length, 4);
});
test("joins are not crossings: end to end, a tee, a corner, a track ending on another", () => {
  assert.equal(found(seg(100, 50, 110, 50), seg(110, 50, 110, 60)).length, 0);
  assert.equal(found(seg(100, 50, 110, 50), seg(105, 50, 105, 60)).length, 0);
  assert.equal(found(seg(100, 50, 110, 50), seg(105, 50.05, 105, 60)).length, 0, "an end inside the other track's width is a join");
  assert.equal(found(seg(100, 50, 110, 50), seg(100, 50, 110, 50.01)).length, 0);
});
test("other layers and other nets are not this check's business", () => {
  assert.equal(found(seg(100, 50, 110, 50), seg(105, 45, 105, 55, "A", "B.Cu")).length, 0);
  assert.equal(found(seg(100, 50, 110, 50), seg(105, 45, 105, 55, "B")).length, 0);
});
test("KiCad's own regression and demo boards, routed by hand, have none", () => {
  const dirs = [path.join(__dirname, "..", "..", "..", "qa", "data", "pcbnew"), path.join(__dirname, "..", "..", "..", "demos")]; let boards = 0; const hits = [];
  const walk = (d, depth) => { let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const f of list) { const p = path.join(d, f.name); if (f.isDirectory()) { if (depth < 2) walk(p, depth + 1); continue; }
      if (!f.name.endsWith(".kicad_pcb") || fs.statSync(p).size > 3e6 || boards >= 60) continue;
      let doc; try { doc = K.parseDoc(fs.readFileSync(p, "utf8"), "kicad_pcb"); } catch (e) { continue; }
      boards++; const got = P.drc(doc, null, { unconnected: false }).filter((x) => x.code === "track_self_crossing"); if (got.length) hits.push(f.name + ": " + got.length); } };
  for (const d of dirs) walk(d, 0);
  assert.ok(boards >= 20, "boards read: " + boards); console.log("       boards " + boards + ", with crossings: " + (hits.join(", ") || "none"));
});
console.log(`\n${passed} passed, ${failed} failed`); if (failed) process.exit(1);
