// ideas-board.test.js — ours (forum request "a public ideas board with voting", platform/home/ideas-logic.ts): the
// statuses and areas match the server's (src/ideas.rs), a vote applied before the server answers, and what a new idea
// still needs.  The server side is covered by cargo test (ideas::tests).
// Run: node server/static/tests/ideas-board.test.js
"use strict";
const path = require("path"), fs = require("fs"), assert = require("assert");
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const b = esbuild.buildSync({ entryPoints: [webPath("platform", "home", "ideas-logic.ts")], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" });
const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require);
const I = m.exports;
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 6).join("\n       ")); } }
console.log("ideas board under node");

test("the page knows every status and area the server keeps", () => {
  const rs = fs.readFileSync(path.join(__dirname, "..", "..", "src", "ideas.rs"), "utf8");
  const list = (name) => rs.match(new RegExp(`pub const ${name}[^=]*=\\s*&\\[([^\\]]*)\\]`))[1].match(/"([^"]+)"/g).map((s) => s.slice(1, -1));
  assert.deepStrictEqual(Object.keys(I.STATUS_LABEL).sort(), list("STATUSES").sort());
  assert.deepStrictEqual(Object.keys(I.AREA_LABEL).sort(), list("AREAS").sort());
  assert.strictEqual(I.statusLabel("started"), "In progress");
});

test("a vote moves the count once, and taking it back moves it back", () => {
  const list = [{ id: "a", votes: 3, voted: false }, { id: "b", votes: 1, voted: true }];
  const up = I.applyVote(list, "a", true);
  assert.deepStrictEqual([up[0].votes, up[0].voted], [4, true]);
  assert.strictEqual(I.applyVote(up, "a", true)[0].votes, 4, "a second vote changes nothing");
  assert.deepStrictEqual([I.applyVote(list, "b", false)[1].votes, I.applyVote(list, "b", false)[1].voted], [0, false]);
  assert.strictEqual(up[1], list[1], "the others are untouched");
});

test("a new idea needs a real title", () => {
  assert.ok(I.ideaProblem("short", ""));
  assert.ok(I.ideaProblem("x".repeat(141), ""));
  assert.strictEqual(I.ideaProblem("Hide net labels without disconnecting", ""), null);
  assert.ok(I.ideaProblem("A good long title", "x".repeat(8001)));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
