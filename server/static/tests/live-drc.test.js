// live-drc.test.js — Live DRC (web/domains/pcb/tools/pcb-tools/live-drc.ts): the rules are checked around the changed
// items only, a violation the change caused is found, one far away is not reported, and markers of a re-checked area
// are replaced.
// Run: node server/static/tests/live-drc.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, L = P.liveDrc;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); } }
const SEG = (id, a, b, net) => `(segment (start ${a}) (end ${b}) (width 0.25) (layer "F.Cu") (net ${net}) (uuid "${id}"))`;
const board = (body) => K.parseDoc(`(kicad_pcb (version 20240108) (generator "pcbnew") (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)) (net 0 "") (net 1 "A") (net 2 "B")
  (gr_rect (start -10 -10) (end 110 60) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts") (uuid "edge")) ${body})`, "kicad_pcb");
const S = P.designSettings(null);

console.log("live DRC");
test("only the neighbourhood is checked: the changed track, what is near it and the outline", () => {
  const doc = board(SEG("a", "0 0", "10 0", 1) + SEG("b", "0 0.3", "10 0.3", 2) + SEG("far", "80 40", "90 40", 1));
  const r = L.liveDrcRegion(doc, ["a"], 2);
  assert.ok(r.sub.items.has("a") && r.sub.items.has("b") && r.sub.items.has("edge")); assert.ok(!r.sub.items.has("far"));
});
test("a clearance violation the change causes is reported, marked live", () => {
  const doc = board(SEG("a", "0 0", "10 0", 1) + SEG("b", "0 0.3", "10 0.3", 2));
  const r = L.liveDrc(doc, S, ["b"]);
  assert.ok(r.markers.length >= 1, JSON.stringify(r.markers)); assert.ok(r.markers.every((m) => m.live)); assert.ok(r.markers.some((m) => /clearance|short/.test(m.code)), r.markers.map((m) => m.code).join());
});
test("a violation elsewhere on the board is left to the full DRC", () => {
  const doc = board(SEG("a", "0 0", "10 0", 1) + SEG("b", "0 0.3", "10 0.3", 2) + SEG("c", "50 30", "60 30", 1));
  const r = L.liveDrc(doc, S, ["c"]);
  assert.equal(r.markers.length, 0, JSON.stringify(r.markers));
});
test("unconnected items are not reported live", () => {
  const doc = board(SEG("a", "0 0", "10 0", 1) + SEG("c", "50 30", "60 30", 1));
  assert.ok(!L.liveDrc(doc, S, ["a"]).markers.some((m) => m.code === "unconnected_items"));
});
test("merge: markers of the re-checked area or of a changed item are replaced, others stay", () => {
  const old = [{ x: 5, y: 0.15, code: "clearance", ids: ["a", "b"], severity: "error", text: "", live: true }, { x: 80, y: 40, code: "clearance", ids: ["q"], severity: "error", text: "", live: true }];
  const merged = L.mergeLive(old, [], [0, -1, 10, 1], new Set(["b"]));
  assert.deepEqual(merged.map((m) => m.x), [80]);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
