// pinned-rulers.test.js — Pinned rulers (web/domains/pcb/editor/pinned-rulers.ts): pin the Measure tool's ruler, keep it
// per document, unpin the nearest, clear all, and the presence form the MCP reads.
// Run: node server/static/tests/pinned-rulers.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const src = require("fs").readFileSync(path.join(__dirname, "..", "..", "web", "domains", "pcb", "editor", "pinned-rulers.ts"), "utf8").replace('import { E } from "./state";', "const E = globalThis.__E;");
const out = esbuild.transformSync(src, { loader: "ts", format: "cjs" });
globalThis.__E = { kdoc: { docId: "doc1" }, measure: null };
const m = { exports: {} }; new Function("module", "exports", "require", out.code)(m, m.exports, require); const R = m.exports;
const E = globalThis.__E;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); } }

console.log("pinned rulers");
test("nothing to pin without a ruler, or with a zero-length one", () => {
  assert.equal(R.pinRuler(), false);
  E.measure = { a: [1e6, 1e6], b: [1e6, 1e6], set: true }; assert.equal(R.pinRuler(), false);
});
test("pinning keeps the ruler, clears the live one, and saves it for the document", () => {
  E.measure = { a: [0, 0], b: [10e6, 0], set: false };
  assert.equal(R.pinRuler(), true); assert.equal(E.measure, null);
  assert.deepEqual(R.pinnedRulers(), [{ a: [0, 0], b: [10e6, 0] }]);
  assert.deepEqual(JSON.parse(store.get("kc.pinnedRulers.doc1")), [{ a: [0, 0], b: [10e6, 0] }]);
  assert.deepEqual(R.presenceRulers(), [[0, 0, 10e6, 0]]);
});
test("another document has its own rulers; coming back loads them again", () => {
  E.kdoc = { docId: "doc2" }; assert.deepEqual(R.pinnedRulers(), []);
  E.kdoc = { docId: "doc1" }; assert.equal(R.pinnedRulers().length, 1);
});
test("Delete near a ruler unpins that one only; clear removes the rest", () => {
  E.measure = { a: [0, 5e6], b: [10e6, 5e6] }; R.pinRuler();
  assert.equal(R.unpinRulerAt([5e6, 0.3e6], 0.5e6), true);
  assert.deepEqual(R.pinnedRulers().map((r) => r.a[1]), [5e6]);
  assert.equal(R.unpinRulerAt([5e6, 2e6], 0.5e6), false, "nothing within the tolerance");
  assert.equal(R.clearPinnedRulers(), 1); assert.equal(R.presenceRulers(), undefined);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
