// keymaps.test.js — keymap presets and chained hotkeys (web/domains/pcb/keymaps.ts, menuspec.ts chains): the
// matcher, the Altium preset's table names and its chains (no chain may be a prefix of another in one editor),
// and chains kept with the user's hotkeys.
// Run: node server/static/tests/keymaps.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const web = path.join(__dirname, "..", "..", "web", "domains", "pcb");
const out = esbuild.buildSync({ stdin: { contents: 'export * from "./keymaps"; export * as M from "./menuspec";', resolveDir: web, loader: "ts" }, bundle: true, format: "cjs", platform: "node", write: false, logLevel: "silent" });
const m = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(m, m.exports, require); const K = m.exports, M = K.M;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.stack || e)); } }

console.log("keymaps");
const B = [["P,T", "routeSingleTrack"], ["P,V", "drawVia"], ["P,D,L", "drawAlignedDimension"], ["T,D", "runDRC"]];
test("a key no chain starts goes on as usual", () => assert.deepEqual(K.chainStep(B, [], "X"), { kind: "none" }));
test("a prefix waits and lists what can follow, a sub-menu marked", () => {
  const s = K.chainStep(B, [], "p");
  assert.equal(s.kind, "pending"); assert.deepEqual(s.seq, ["P"]);
  assert.deepEqual(s.next.map((n) => [n.key, n.ids.join(), n.more]), [["D", "", true], ["T", "routeSingleTrack", false], ["V", "drawVia", false]]);
});
test("the full chain runs its action", () => assert.deepEqual(K.chainStep(B, ["P"], "T"), { kind: "run", id: "routeSingleTrack", seq: ["P", "T"] }));
test("three keys deep", () => { assert.equal(K.chainStep(B, ["P"], "D").kind, "pending"); assert.equal(K.chainStep(B, ["P", "D"], "L").id, "drawAlignedDimension"); });
test("a key that ends nothing cancels the pending chain", () => assert.deepEqual(K.chainStep(B, ["P"], "Q"), { kind: "cancel" }));
test("normChain: upper case, no modifiers, no empty parts", () => {
  assert.equal(K.normChain("p, t"), "P,T"); assert.equal(K.normChain("P,,T"), null); assert.equal(K.normChain("Ctrl+P,T"), null);
});
test("every table name the presets use is a KiCad action", () => {
  const names = new Set(M.allHotkeyActions().map(([n]) => n));
  for (const p of K.PRESETS) for (const n of [...Object.keys(p.keys), ...Object.keys(p.chains)]) assert.ok(names.has(n), p.id + ": " + n);
});
test("Altium: in each editor no chain is another's prefix, and none repeats", () => {
  const alt = K.presetById("altium");
  for (const ed of ["pcb", "sch"]) {
    const l = K.presetChainList(alt, ed).map((x) => x.chain);
    assert.equal(new Set(l).size, l.length, ed + " repeats");
    for (const a of l) for (const b of l) if (a !== b) assert.ok(!b.startsWith(a + ","), `${ed}: ${a} is a prefix of ${b}`);
    for (const a of l) assert.ok(a.includes(","), `${ed}: ${a} is a single key`);
  }
});
test("Altium: a single key the preset gives an action is not left on another action of that editor", () => {
  const alt = K.presetById("altium");
  M.saveUserHotkeys(K.presetHotkeys(alt, M.allHotkeyActions()));
  for (const ed of ["pcb", "sch"]) for (const k of ["Space", "Q", "Ctrl+M", "L", "Shift+S"]) {
    const owners = M.hotkeyOwners(ed, k);
    assert.ok(owners.length <= 1, `${ed} ${k}: ${owners.join(", ")}`);
  }
  assert.deepEqual(M.hotkeyOwners("pcb", "Space"), ["rotateCcw"]);
  assert.deepEqual(M.hotkeyOwners("pcb", "Q"), ["toggleUnits"]);
});
test("the preset's chains are kept with the hotkeys and come back per editor", () => {
  const saved = JSON.parse(store.get("kui.hotkeys"));
  assert.deepEqual(saved["PCB_ACTIONS::routeSingleTrack"], ["X", "", "P,T"]);
  const pcb = new Map(M.chainBindings("pcb")), sch = new Map(M.chainBindings("sch"));
  assert.equal(pcb.get("P,T"), "routeSingleTrack"); assert.equal(sch.get("P,T"), "placeSchematicText");
  assert.equal(pcb.get("V,F"), "zoomFitScreen"); assert.equal(sch.get("V,F"), "zoomFitScreen");
  assert.equal(pcb.get("P,W"), undefined);
});
test("back to KiCad: no chains, default keys", () => {
  M.saveUserHotkeys({}); assert.equal(M.chainBindings("pcb").length, 0); assert.equal(store.has("kui.hotkeys"), false);
  assert.deepEqual(M.hotkeyOwners("pcb", "X"), ["routeSingleTrack"]);
});
test("the keymap choice is remembered", () => { assert.equal(K.currentKeymap(), "kicad"); K.saveKeymapChoice("altium"); assert.equal(K.currentKeymap(), "altium"); K.saveKeymapChoice("kicad"); assert.equal(K.currentKeymap(), "kicad"); });

test("the MCP guide's shortcuts topic lists every Altium chain (regenerate it when the preset changes)", () => {
  const g = require("fs").readFileSync(path.join(web, "mcp", "guide.md"), "utf8");
  const alt = K.presetById("altium");
  for (const ed of ["pcb", "sch"]) for (const x of K.presetChainList(alt, ed)) {
    const t = x.chain.split(",").join(" ") + " " + M.actionByName(x.action).label.replace(/\.\.\.$/, "");
    assert.ok(g.includes(t), "guide.md misses " + t);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
