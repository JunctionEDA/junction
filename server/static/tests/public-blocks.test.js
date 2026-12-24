// public-blocks.test.js — ours (forum request "public sharing of design blocks", editor/public-blocks-logic.ts): the
// licenses offered match the server's list (src/public_blocks.rs) and a block's line in the gallery.  The server side
// is covered by cargo test (public_blocks::tests).
// Run: node server/static/tests/public-blocks.test.js
"use strict";
const path = require("path"), fs = require("fs"), assert = require("assert");
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const b = esbuild.buildSync({ entryPoints: [webPath("domains", "pcb", "editor", "public-blocks-logic.ts")], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" });
const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require);
const PB = m.exports;
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 6).join("\n       ")); } }
console.log("public design blocks under node");

test("the editor offers exactly the server's licenses, CC BY 4.0 first", () => {
  const rs = fs.readFileSync(path.join(__dirname, "..", "..", "src", "public_blocks.rs"), "utf8");
  const server = rs.match(/const LICENSES[^=]*=\s*&\[([^\]]*)\]/)[1].match(/"([^"]+)"/g).map((s) => s.slice(1, -1));
  assert.deepStrictEqual(PB.PUBLIC_LICENSES.map(([v]) => v).sort(), server.sort());
  assert.strictEqual(PB.PUBLIC_LICENSES[0][0], "CC-BY-4.0");
});

test("a block's line names its owner, what it holds and its uses", () => {
  const blk = { id: "1", name: "LDO_3V3", description: "", keywords: "", owner: "ann", license: "MIT", uses: 1, has_sch: true, has_pcb: true, updated_at: "" };
  assert.strictEqual(PB.publicBlockLine(blk), "LDO_3V3 — ann · schematic + board · 1 use");
  assert.strictEqual(PB.publicBlockLine({ ...blk, has_pcb: false, uses: 3 }), "LDO_3V3 — ann · schematic · 3 uses");
  assert.strictEqual(PB.publicBlockLine({ ...blk, has_sch: false, uses: 0 }), "LDO_3V3 — ann · board · 0 uses");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
