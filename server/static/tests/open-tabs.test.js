// open-tabs.test.js — tabs for the open sheets and boards (web/domains/pcb/editor/open-tabs-model.ts): where a new
// tab goes, what closing opens, pinning, Close Others / to the Right, stepping, pruning and the stored list.
// Run: node server/static/tests/open-tabs.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const src = require("fs").readFileSync(path.join(__dirname, "..", "..", "web", "domains", "pcb", "editor", "open-tabs-model.ts"), "utf8");
const out = esbuild.transformSync(src, { loader: "ts", format: "cjs" });
const m = { exports: {} }; new Function("module", "exports", "require", out.code)(m, m.exports, require); const T = m.exports;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); } }
const t = (id, kind = "sch") => ({ docId: id, title: id.toUpperCase(), kind });
const ids = (l) => l.map((x) => x.docId).join(",");

console.log("open tabs");
test("a new tab goes right after the open one; an existing one keeps its place", () => {
  let l = T.addTab([], t("root"), null); l = T.addTab(l, t("pwr"), "root"); l = T.addTab(l, t("board", "pcb"), "pwr");
  assert.equal(ids(l), "root,pwr,board");
  l = T.addTab(l, t("mcu"), "root"); assert.equal(ids(l), "root,mcu,pwr,board");
  l = T.addTab(l, t("pwr"), "board"); assert.equal(ids(l), "root,mcu,pwr,board");
});
test("a known tab takes a new title (the sheet's name, once learned)", () => {
  const l = T.addTab([t("a")], { docId: "a", title: "Power", kind: "sch" }, "a"); assert.equal(l[0].title, "Power");
});
test("closing the open tab opens the right neighbour, else the left", () => {
  const l = [t("a"), t("b"), t("c")];
  assert.deepEqual(T.closeTab(l, "b", "b").next, "c"); assert.deepEqual(T.closeTab(l, "c", "c").next, "b");
  assert.equal(T.closeTab(l, "a", "c").next, null); assert.equal(ids(T.closeTab(l, "a", "c").list), "b,c");
  assert.equal(T.closeTab([t("a")], "a", "a").next, null);
});
test("pinned tabs go first and survive Close Others and Close to the Right", () => {
  let l = [t("a"), t("b"), t("c"), t("d")];
  l = T.togglePin(l, "c"); assert.equal(ids(l), "c,a,b,d"); assert.equal(l[0].pinned, true);
  assert.equal(ids(T.closeOthers(l, "b")), "c,b");
  assert.equal(ids(T.closeRight(l, "a")), "c,a");
  assert.equal(ids(T.togglePin(l, "c")), "c,a,b,d"); assert.equal(T.togglePin(l, "c")[0].pinned, false);
});
test("drag to reorder", () => assert.equal(ids(T.moveTab([t("a"), t("b"), t("c")], "a", 2)), "b,c,a"));
test("stepping wraps both ways", () => {
  const l = [t("a"), t("b"), t("c")];
  assert.equal(T.stepTab(l, "c", 1), "a"); assert.equal(T.stepTab(l, "a", -1), "c"); assert.equal(T.stepTab(l, "x", 1), "a"); assert.equal(T.stepTab([], "a", 1), null);
});
test("too many tabs: the oldest unpinned one that is neither new nor open goes", () => {
  let l = []; for (let i = 0; i < T.MAX_TABS; i++) l = T.addTab(l, t("s" + i), l.length ? l[l.length - 1].docId : null);
  l = T.togglePin(l, "s0");
  l = T.addTab(l, t("new"), "s5");
  assert.equal(l.length, T.MAX_TABS); assert.ok(l.some((x) => x.docId === "s0")); assert.ok(!l.some((x) => x.docId === "s1")); assert.ok(l.some((x) => x.docId === "new"));
});
test("tabs of documents that are gone are dropped; the stored list is read defensively", () => {
  assert.equal(ids(T.pruneTabs([t("a"), t("b")], (id) => id === "b")), "b");
  assert.deepEqual(T.parseTabs("nope"), []); assert.deepEqual(T.parseTabs(null), []);
  assert.deepEqual(T.parseTabs(JSON.stringify([{ docId: "a", title: "A", kind: "sch", pinned: true }, { docId: 3 }, { docId: "b", title: "B", kind: "x" }])), [{ docId: "a", title: "A", kind: "sch", pinned: true }]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
