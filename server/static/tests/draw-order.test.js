// draw-order.test.js — draw order within a layer (web/domains/pcb/canvas/draw-order.ts): ranks, the four moves,
// layers and overlap, and the renderer drawing the ranked item last.
// Run: node server/static/tests/draw-order.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const src = require("fs").readFileSync(path.join(__dirname, "..", "..", "web", "domains", "pcb", "canvas", "draw-order.ts"), "utf8");
const m = { exports: {} }; new Function("module", "exports", "require", esbuild.transformSync(src, { loader: "ts", format: "cjs" }).code)(m, m.exports, require); const D = m.exports;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); } }
const it = (id, box, layer = "F.SilkS") => ({ id, kind: "gr_rect", layer, bbox: box });
// a, b, c overlap on F.SilkS in file order; d is elsewhere; e overlaps on another layer
const items = [it("a", [0, 0, 10, 10]), it("b", [5, 5, 15, 15]), it("c", [8, 8, 18, 18]), it("d", [50, 50, 60, 60]), it("e", [0, 0, 20, 20], "F.Fab")];
const order = (r) => D.orderedItems(items, r).map((x) => x.id).join("");

console.log("draw order");
test("no ranks: the file's order, the list itself", () => { assert.equal(order({}), "abcde"); assert.equal(order(null), "abcde"); });
test("Bring to Front puts the item over everything on its layer; Send to Back under", () => {
  const f = D.moveDrawOrder(items, {}, ["a"], "front"); assert.equal(order(f).replace(/[de]/g, ""), "bca");
  const b = D.moveDrawOrder(items, {}, ["c"], "back"); assert.equal(order(b).replace(/[de]/g, ""), "cab");
});
test("several items keep their stacking among themselves", () => {
  const f = D.moveDrawOrder(items, {}, ["a", "b"], "front"); assert.equal(order(f).replace(/[de]/g, ""), "cab");
  const b = D.moveDrawOrder(items, {}, ["b", "c"], "back"); assert.equal(order(b).replace(/[de]/g, ""), "bca");
});
test("Bring Forward steps past the next overlapping item on a shared layer only", () => {
  const f = D.moveDrawOrder(items, {}, ["a"], "forward"); assert.ok(order(f).indexOf("a") > order(f).indexOf("b"));
  const g = D.moveDrawOrder([it("x", [0, 0, 1, 1]), it("y", [5, 5, 6, 6]), it("z", [0, 0, 1, 1])], {}, ["x"], "forward");
  assert.equal(D.orderedItems([it("x", [0, 0, 1, 1]), it("y", [5, 5, 6, 6]), it("z", [0, 0, 1, 1])], g).map((q) => q.id).join(""), "yzx", "skips y, which does not overlap");
});
test("Send Backward steps under the next overlapping item below", () => {
  const b = D.moveDrawOrder(items, {}, ["c"], "backward"); const o = order(b); assert.ok(o.indexOf("c") < o.indexOf("b"));
});
test("an item on another layer is not moved past; nothing to pass leaves the ranks alone", () => {
  assert.deepEqual(D.moveDrawOrder(items, {}, ["d"], "forward"), {});
  assert.deepEqual(D.moveDrawOrder(items, {}, ["e"], "backward"), {});
});
test("ranks are whole numbers, zeros dropped; gone items pruned; the project field read defensively", () => {
  assert.deepEqual(D.pruneRanks({ a: 2, zz: 1 }, (id) => id !== "zz"), { a: 2 });
  assert.deepEqual(D.ranksFromProject({ board: { junction_draw_order: { a: 2, b: 0, c: "x", d: -1.4 } } }), { a: 2, d: -1 });
  assert.deepEqual(D.ranksFromProject(null), {}); assert.deepEqual(D.ranksFromProject({ board: {} }), {});
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
