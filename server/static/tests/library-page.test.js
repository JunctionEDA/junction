// library-page.test.js — the Library (home page /library and the Design Blocks pane's Library tab): the card and link
// helpers (web/platform/home/library-logic.ts) and the board layout that Save as Block takes from the board for a
// schematic selection (web/domains/pcb/library/block-layout.ts, desktop twin PCB_EDIT_FRAME::SaveBlockLayout).
// Run: node server/static/tests/library-page.test.js
"use strict";
const path = require("node:path"), assert = require("node:assert/strict");
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (...p) => { const built = esbuild.buildSync({ entryPoints: [webPath(...p)], bundle: true, format: "cjs", target: "es2020", write: false }); const mod = { exports: {} }; new Function("exports", "module", "require", built.outputFiles[0].text)(mod.exports, mod, require); return mod.exports; };
const L = load("platform", "home", "library-logic.ts");
const B = load("domains", "pcb", "library", "block-layout.ts");

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("library urls and links", () => {
  assert.equal(L.libraryUrl("mine", "all", "  "), "/api/library?scope=mine&kind=all");
  assert.equal(L.libraryUrl("community", "blocks", " usb c "), "/api/library?scope=community&kind=blocks&q=usb+c");
  const id = "1F7E8482-F400-4D9B-B4C2-491ED9B944EE";
  assert.equal(L.useInProjectUrl("p1", id), "/p/p1/edit?block=" + id);
  assert.equal(L.blockFromLink("?doc=x&block=" + id), id.toLowerCase());
  assert.equal(L.blockFromLink("?block=../etc"), null);
  assert.equal(L.blockFromLink(""), null);
});

test("card lines", () => {
  assert.equal(L.cardLine({ kind: "parts", items: 1 }), "1 part");
  assert.equal(L.cardLine({ kind: "parts", items: 4 }), "4 parts");
  assert.equal(L.cardLine({ kind: "block", has_sch: true, has_pcb: true, parts: 3 }), "Schematic + layout · 3 parts");
  assert.equal(L.cardLine({ kind: "block", has_sch: true, has_pcb: false, parts: 1 }), "Schematic only · 1 part");
  assert.equal(L.cardLine({ kind: "block", has_sch: false, has_pcb: true, parts: 0 }), "Layout only");
  assert.equal(L.byLine({ kind: "block", official: true, owner: "x" }), "Junction");
  assert.equal(L.byLine({ kind: "parts", owner: "alice" }), "alice");
  assert.match(L.emptyText("mine", "blocks", ""), /no design blocks yet.*Save as Block/);
  assert.match(L.emptyText("community", "all", "zz"), /Nothing matches “zz”/);
  assert.equal(L.VISIBILITY_LABEL.public, "Everyone");
});

// a tiny board: R1 and C1 on net 2/3, U9 elsewhere, copper inside and outside the area
const item = (id, kind, bbox, node, ref) => ({ id, kind, bbox, node, ref });
const pad = (net) => ["pad", "1", ["net", net, "N" + net]];
function board() {
  const items = new Map();
  const add = (it) => items.set(it.id, it);
  add(item("f1", "footprint", [0, 0, 2, 1], ["footprint", pad(2), pad(3)], "R1"));
  add(item("f2", "footprint", [4, 0, 6, 1], ["footprint", pad(3)], "C1"));
  add(item("f3", "footprint", [40, 40, 42, 41], ["footprint", pad(5)], "U9"));
  add(item("t1", "segment", [2, 0.5, 4, 0.6], ["segment", ["net", 3]]));         // between R1 and C1: in
  add(item("t2", "segment", [6, 0.5, 30, 0.6], ["segment", ["net", 3]]));        // runs out of the area: out
  add(item("t3", "segment", [1, 0.2, 1.5, 0.3], ["segment", ["net", 5]]));       // inside, other net: out
  add(item("v1", "via", [6.5, 0, 7, 0.5], ["via", ["net", 2]]));                 // inside the 1.5 mm margin: in
  add(item("z1", "zone", [-1, -1, 7, 2], ["zone", ["net", 2]]));                 // in
  add(item("t4", "segment", [0, 0, 1, 1], ["segment", ["net", 0]]));             // no net: out
  return { items };
}

test("pickBlockLayout takes the parts and their own copper", () => {
  const p = B.pickBlockLayout(board(), ["R1", "C1", "#PWR01", "R7"]);
  assert.ok(p);
  assert.deepEqual(p.ids.slice(0, 2).sort(), ["f1", "f2"]);
  assert.deepEqual(p.ids.slice(2).sort(), ["t1", "v1", "z1"]);
  assert.equal(p.footprints, 2);
  assert.equal(p.copper, 3);
  assert.deepEqual(p.missing, ["R7"]);
  assert.deepEqual(p.center, [3, 0.5]);
});

test("pickBlockLayout with nothing on the board", () => {
  assert.equal(B.pickBlockLayout(board(), ["R99", "#PWR1"]), null);
  assert.equal(B.netKey(["segment", ["net", "GND"]]), "GND");
  assert.equal(B.netKey(["segment", ["net", 0]]), "");
  assert.equal(B.netKey(["segment", ["net", 7]]), "#7");
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 10).join("\n       ")); }
  }
  console.log(`${tests.length - failed}/${tests.length} passed`);
  if (failed) process.exit(1);
})();
