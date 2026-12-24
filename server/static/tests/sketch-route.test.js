// sketch-route.test.js — the line a person draws for Route > Sketch Route, Route > Route Bus and Place > Sketch
// Placement (web/domains/pcb/tools/pcb-tools/sketch-tool.ts): a drag is a freehand line that ends on release, clicks
// are corners, a double-click or Enter ends the line, Backspace takes a corner back, Escape cancels, and a line that
// ends where it began is a loop.  What follows the line is planned by the board engine (pcbnew/analysis/
// sketch_route.cpp), tested on real boards by tools/wasm-engine/compare/sketch-test.cjs.
// Run: node server/static/tests/sketch-route.test.js
"use strict";
const path = require("path"), assert = require("assert/strict"), fs = require("fs");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const P = globalThis.PcbTools;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); } }
function ctxOf() { const c = { tools: [], renders: 0, setTool(t) { c.tools.push(t); }, requestRender() { c.renders++; }, toast() {} }; return c; }
function arm(o) { const ctx = ctxOf(); const got = { calls: 0, pts: undefined, closed: undefined }; P.sketchInteractively(ctx, Object.assign({ prompt: "draw", done(pts, closed) { got.calls++; got.pts = pts; got.closed = closed; } }, o || {})); return { ctx, got }; }
const click = (ctx, x, y, dbl) => { P.sketchDown(ctx, [x, y], { clientX: x * 10, clientY: y * 10 }, !!dbl); P.sketchUp(ctx, [x, y]); };

console.log("sketch line");
test("clicks are corners and Enter ends the line", () => {
  const { ctx, got } = arm(); assert.deepEqual(ctx.tools, ["sketch"]);
  click(ctx, 0, 0); click(ctx, 10, 0); click(ctx, 10, 10); assert.equal(got.calls, 0);
  assert.equal(P.sketchKey(ctx, "Enter"), true);
  assert.deepEqual(got.pts, [[0, 0], [10, 0], [10, 10]]); assert.equal(got.closed, false); assert.equal(ctx.tools[ctx.tools.length - 1], "select");
});
test("a double-click ends the line, Backspace takes the last corner back", () => {
  const { ctx, got } = arm();
  click(ctx, 0, 0); click(ctx, 5, 5); click(ctx, 9, 9); P.sketchKey(ctx, "Backspace"); click(ctx, 10, 0);
  P.sketchDown(ctx, [10, 0], { clientX: 100, clientY: 0 }, true);
  assert.deepEqual(got.pts, [[0, 0], [5, 5], [10, 0]]);
});
test("a drag is a freehand line that ends where the button comes up", () => {
  const { ctx, got } = arm();
  P.sketchDown(ctx, [0, 0], { clientX: 0, clientY: 0 }, false);
  for (let x = 1; x <= 20; x++) P.sketchMove(ctx, [x, x / 4], { clientX: x * 10, clientY: x * 2.5, buttons: 1 });
  P.sketchUp(ctx, [20, 5]);
  assert.equal(got.calls, 1); assert.ok(got.pts.length >= 10); assert.deepEqual(got.pts[0], [0, 0]); assert.deepEqual(got.pts[got.pts.length - 1], [20, 5]); assert.equal(got.closed, false);
});
test("a line that ends where it began is a loop, when the caller takes loops", () => {
  const loop = [[0, 0], [20, 0], [20, 20], [0, 20], [0.3, 0.2]];
  let s = arm({ canClose: true }); for (const p of loop) click(s.ctx, p[0], p[1]); P.sketchKey(s.ctx, "Enter"); assert.equal(s.got.closed, true);
  s = arm(); for (const p of loop) click(s.ctx, p[0], p[1]); P.sketchKey(s.ctx, "Enter"); assert.equal(s.got.closed, false);
});
test("Escape, one point only, or another gesture taking over hand back nothing", () => {
  let s = arm(); click(s.ctx, 0, 0); click(s.ctx, 5, 0); assert.equal(P.sketchCancel(s.ctx), true); assert.equal(s.got.calls, 1); assert.equal(s.got.pts, null);
  s = arm(); click(s.ctx, 0, 0); P.sketchKey(s.ctx, "Enter"); assert.equal(s.got.calls, 0, "one point is no line yet"); P.sketchCancel(s.ctx); assert.equal(s.got.pts, null);
  s = arm(); const next = arm(); assert.equal(s.got.calls, 1); assert.equal(s.got.pts, null); P.sketchCancel(next.ctx);
  assert.equal(P.sketchKey(ctxOf(), "Enter"), false, "no gesture: the key is not ours");
});
test("the menus, the MCP tool and the docs name the three commands", () => {
  const editor = fs.readFileSync(path.join(__dirname, "..", "dist", "editor.js"), "utf8");
  for (const id of ["module:sketchRoute", "module:routeBus", "module:sketchPlace"]) assert.ok(editor.includes(id), id + " is in a menu");
  const tools = fs.readFileSync(path.join(__dirname, "..", "..", "web", "domains", "pcb", "ai", "tools.json"), "utf8");
  for (const op of ["sketch_route", "route_bus", "sketch_place"]) assert.ok(tools.includes(`"${op}"`), op + " is an apply_changes op");
  assert.ok(fs.existsSync(path.join(__dirname, "..", "..", "web", "platform", "docs", "content", "design", "sketch-route.md")));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
