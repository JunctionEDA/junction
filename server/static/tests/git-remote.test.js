// git-remote.test.js — ours (forum request "git over SSH / any host", editor/git-remote-logic.ts): which way a clone
// URL signs in and the sync list's words.  The git work itself is the server's (src/git_remote.rs, cargo test, which
// pushes to and fetches from a real repository).
// Run: node server/static/tests/git-remote.test.js
"use strict";
const path = require("path"), assert = require("assert");
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const b = esbuild.buildSync({ entryPoints: [webPath("domains", "pcb", "editor", "git-remote-logic.ts")], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" });
const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require);
const G = m.exports;
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 6).join("\n       ")); } }
console.log("git sync under node");

test("clone URLs: SSH, scp-like and HTTPS, nothing else", () => {
  assert.strictEqual(G.urlKind("git@gitlab.com:team/board.git"), "ssh");
  assert.strictEqual(G.urlKind("ssh://git@git.example.org:2222/hw/board.git"), "ssh");
  assert.strictEqual(G.urlKind("https://codeberg.org/me/board.git"), "https");
  for (const bad of ["", "/srv/repo.git", "file:///x", "http://example.com/x.git", "https://tok@gitlab.com/x.git", "-x", "a b:c"]) assert.strictEqual(G.urlKind(bad), null, bad);
  assert.strictEqual(G.defaultAuth("https://codeberg.org/me/b.git"), "https");
  assert.strictEqual(G.defaultAuth("git@gitlab.com:t/b.git"), "ssh");
});

test("the sync list in words", () => {
  const files = [{ path: "a.kicad_sch", change: "push", deleted: false, detail: "changed online" }, { path: "b.kicad_pcb", change: "pull", deleted: false, detail: "changed on the host" },
    { path: "c.kicad_pcb", change: "conflict", deleted: false, detail: "changed on both sides" }, { path: "d.kicad_sch", change: "push", deleted: true, detail: "deleted online" }];
  assert.strictEqual(G.gitFileLine(files[0]), "a.kicad_sch: changed online (to push)");
  assert.strictEqual(G.gitFileLine(files[2]), "c.kicad_pcb: changed on both sides");
  assert.strictEqual(G.gitCounts(files), "2 to push, 1 to pull, 1 changed on both sides");
  assert.strictEqual(G.gitCounts([]), "In sync");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
