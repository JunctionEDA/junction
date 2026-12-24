// active-route.test.js — the two gestures behind Route > ActiveRoute and Route > Route Multiple Tracks
// (web/domains/pcb/tools/pcb-tools/active-tool.ts).  Picking: a click takes the ratsnest line under the cursor or
// lets it go, a drag takes every line it crosses, Enter or a double-click hands the picked ones back, Backspace
// lets the last one go.  Following: clicks are corners, the cursor is the last point of the path, "," and "."
// change the gap, Enter or a double-click ends it.  What is routed is planned by the board engine (pcbnew/analysis/
// active_route.cpp and sketch_route.cpp), tested on real boards by tools/wasm-engine/compare/active-test.cjs and
// in two browsers by server/scripts/active-route-ui.mjs.
// Run: node server/static/tests/active-route.test.js
"use strict";
const path = require("path"), assert = require("assert/strict"), fs = require("fs");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const P = globalThis.PcbTools;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); } }
function ctxOf() { const c = { tools: [], renders: 0, setTool(t) { c.tools.push(t); }, requestRender() { c.renders++; }, toast() {} }; return c; }
// four connections side by side, 2 mm apart, running down the page
const CONNS = [0, 2, 4, 6].map((x, i) => ({ net: "N" + i, from: [x, 0], to: [x, 20] }));
function pick() { const ctx = ctxOf(); const got = { calls: 0, picked: undefined }; P.pickConnectionsInteractively(ctx, { connections: CONNS, done(p) { got.calls++; got.picked = p; } }); return { ctx, got }; }
function follow() { const ctx = ctxOf(); const got = { calls: 0, path: undefined, moved: [], gaps: [] }; P.followInteractively(ctx, { moved(p) { got.moved.push(p); }, gap(s) { got.gaps.push(s); }, done(p) { got.calls++; got.path = p; } }); return { ctx, got }; }
const click = (ctx, x, y) => { P.activeDown(ctx, [x, y], { clientX: x * 10, clientY: y * 10 }, false); P.activeUp(ctx, [x, y]); };
const nets = (list) => (list || []).map((c) => c.net);

console.log("picking connections");
test("a click takes the line under the cursor, another click lets it go, Enter hands them back", () => {
  const { ctx, got } = pick(); assert.deepEqual(ctx.tools, ["activeroute"]);
  click(ctx, 0.05, 10); click(ctx, 4.05, 5); click(ctx, 2.02, 12); click(ctx, 4.05, 15);
  assert.equal(got.calls, 0); assert.equal(P.activeKey(ctx, "Enter"), true);
  assert.deepEqual(nets(got.picked), ["N0", "N1"]); assert.equal(ctx.tools[ctx.tools.length - 1], "select");
});
test("a drag takes every connection it crosses", () => {
  const { ctx, got } = pick();
  P.activeDown(ctx, [1, 8], { clientX: 10, clientY: 80 }, false);
  for (let x = 1; x <= 5; x += 0.5) P.activeMove(ctx, [x, 8 + x / 10], { clientX: x * 10, clientY: 80 + x, buttons: 1 });
  P.activeUp(ctx, [5, 8.5]); P.activeKey(ctx, "Enter");
  assert.deepEqual(nets(got.picked), ["N1", "N2"]);
});
test("Backspace lets the last one go; a double-click on a line takes it and starts", () => {
  const { ctx, got } = pick();
  click(ctx, 0, 3); click(ctx, 6, 3); P.activeKey(ctx, "Backspace");
  P.activeDown(ctx, [2, 9], { clientX: 20, clientY: 90 }, true);
  assert.equal(got.calls, 1); assert.deepEqual(nets(got.picked), ["N0", "N1"]);
});
test("Enter with nothing picked waits; Escape hands back nothing", () => {
  const { ctx, got } = pick();
  assert.equal(P.activeKey(ctx, "Enter"), true); assert.equal(got.calls, 0);
  assert.equal(P.activeCancel(ctx), true); assert.equal(got.calls, 1); assert.equal(got.picked, null);
  assert.equal(P.activeKey(ctxOf(), "Enter"), false, "no gesture: the key is not ours");
});

console.log("following the cursor");
test("the path is the corners and the cursor; every move asks for a plan", () => {
  const { ctx, got } = follow();
  P.activeMove(ctx, [5, 0], null); assert.deepEqual(got.moved[got.moved.length - 1], [[5, 0]]);
  click(ctx, 10, 0); P.activeMove(ctx, [10, 6], null);
  assert.deepEqual(got.moved[got.moved.length - 1], [[10, 0], [10, 6]]);
  P.activeKey(ctx, "Enter");
  assert.equal(got.calls, 1); assert.deepEqual(got.path, [[10, 0], [10, 6]]); assert.equal(ctx.tools[ctx.tools.length - 1], "select");
});
test("Backspace takes the last corner back, a double-click ends at the cursor", () => {
  const { ctx, got } = follow();
  click(ctx, 10, 0); click(ctx, 10, 10); P.activeKey(ctx, "Backspace"); P.activeMove(ctx, [20, 4], null);
  P.activeDown(ctx, [20, 4], { clientX: 200, clientY: 40 }, true);
  assert.deepEqual(got.path, [[10, 0], [20, 4]]);
});
test("comma and full stop narrow and widen the gap", () => {
  const { ctx, got } = follow();
  P.activeMove(ctx, [5, 5], null); assert.equal(P.activeKey(ctx, ","), true); assert.equal(P.activeKey(ctx, "."), true); assert.equal(P.activeKey(ctx, "."), true);
  assert.deepEqual(got.gaps, [-1, 1, 1]); P.activeCancel(ctx); assert.equal(got.path, null);
});
test("another gesture taking over hands back nothing", () => {
  const first = follow(); const next = pick();
  assert.equal(first.got.calls, 1); assert.equal(first.got.path, null); P.activeCancel(next.ctx);
});

console.log("where it is offered");
test("the menus, the MCP tool, the harness and the docs name the commands", () => {
  const editor = fs.readFileSync(path.join(__dirname, "..", "dist", "editor.js"), "utf8");
  for (const id of ["module:activeRoute", "module:activeRouteGuide", "module:activeRouteSettings", "module:routeMultiple"]) assert.ok(editor.includes(id), id + " is in a menu");
  const tools = fs.readFileSync(path.join(__dirname, "..", "..", "web", "domains", "pcb", "ai", "tools.json"), "utf8");
  for (const op of ["active_route", "route_multiple"]) assert.ok(tools.includes(`"${op}"`), op + " is an apply_changes op");
  const harness = fs.readFileSync(path.join(__dirname, "..", "..", "harness", "kicad_harness", "project.py"), "utf8");
  for (const fn of ["def active_route(", "def route_multiple("]) assert.ok(harness.includes(fn), fn);
  assert.ok(fs.existsSync(path.join(__dirname, "..", "..", "web", "platform", "docs", "content", "design", "active-route.md")));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
