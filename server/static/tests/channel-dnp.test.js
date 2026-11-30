// channel-dnp.test.js — Tools > Variants > Per-Channel Population (canvas/variant-model.ts channelRows /
// setChannelFlags): a part of a sheet used more than once gets Do Not Populate / Exclude from BOM per channel (per
// sheet instance path) in a design variant; the default variant's flags cover every channel.
// Run: node server/static/tests/channel-dnp.test.js
"use strict";
const path = require("path"), assert = require("assert");
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (...rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };
const VM = load("domains", "pcb", "canvas", "variant-model.ts");
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 6).join("\n       ")); } }
console.log("per-channel population under node");

const VER = 20260306;
// R1 of a channel sheet used twice (/root/ch1 → R101, /root/ch2 → R201); C1 used once
const r1 = () => ["symbol", ["lib_id", "Device:R"], ["in_bom", "yes"], ["dnp", "no"], ["uuid", "u-r1"], ["property", "Reference", "R101"], ["property", "Value", "10k"],
  ["instances", ["project", "p", ["path", "/root/ch1", ["reference", "R101"], ["unit", 1]], ["path", "/root/ch2", ["reference", "R201"], ["unit", 1]]]]];
const c1 = () => ["symbol", ["lib_id", "Device:C"], ["in_bom", "yes"], ["dnp", "no"], ["uuid", "u-c1"], ["property", "Reference", "C1"], ["property", "Value", "100n"],
  ["instances", ["project", "p", ["path", "/root", ["reference", "C1"], ["unit", 1]]]]];
const pwr = () => ["symbol", ["lib_id", "power:GND"], ["uuid", "u-p"], ["property", "Reference", "#PWR01"], ["property", "Value", "GND"],
  ["instances", ["project", "p", ["path", "/root/ch1", ["reference", "#PWR01"], ["unit", 1]], ["path", "/root/ch2", ["reference", "#PWR02"], ["unit", 1]]]]];

test("channelRows: parts used in more than one channel, one use per sheet instance; single parts and power symbols left out", () => {
  const rows = VM.channelRows([r1(), c1(), pwr()], "Lite", VER);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].uuid, "u-r1"); assert.strictEqual(rows[0].libId, "Device:R"); assert.strictEqual(rows[0].value, "10k");
  assert.deepStrictEqual(rows[0].channels.map((c) => [c.path, c.ref, c.flags.dnp]), [["/root/ch1", "R101", false], ["/root/ch2", "R201", false]]);
});

test("setChannelFlags: DNP in one channel of a variant; the other channel and the default variant are untouched", () => {
  const r = VM.setChannelFlags(r1(), "Lite", "/root/ch2", { dnp: true, excludedFromBOM: true }, VER);
  assert.ok(r.node && !r.error, r.error);
  const rows = VM.channelRows([r.node], "Lite", VER)[0].channels;
  assert.deepStrictEqual(rows.map((c) => [c.ref, c.flags.dnp, c.flags.excludedFromBOM]), [["R101", false, false], ["R201", true, true]]);
  // the default variant: every channel as the symbol has it
  assert.deepStrictEqual(VM.channelRows([r.node], "", VER)[0].channels.map((c) => c.flags.dnp), [false, false]);
  // written into that instance's (variant …) only
  const inst = VM.symbolInstancePaths(r.node); assert.ok(!inst[0].some((c) => Array.isArray(c) && c[0] === "variant"));
  assert.ok(inst[1].some((c) => Array.isArray(c) && c[0] === "variant"));
  // and set back: the variant entry with nothing left to say goes away
  const back = VM.setChannelFlags(r.node, "Lite", "/root/ch2", { dnp: false, excludedFromBOM: false }, VER);
  assert.ok(!VM.symbolInstancePaths(back.node)[1].some((c) => Array.isArray(c) && c[0] === "variant"));
});

test("the default variant: a single-use part takes its own flags, a part in several channels is refused", () => {
  const ok = VM.setChannelFlags(c1(), "", "/root", { dnp: true }, VER);
  assert.ok(ok.node); assert.strictEqual(VM.symbolFlags(ok.node).dnp, true);
  const no = VM.setChannelFlags(r1(), "< Default >", "/root/ch1", { dnp: true }, VER);
  assert.ok(no.error && /more than one channel/.test(no.error), no.error);
  assert.ok(VM.setChannelFlags(r1(), "Lite", "/nowhere", { dnp: true }, VER).error);
});

test("instancePathOfRef: a channel's reference names its sheet instance", () => {
  assert.strictEqual(VM.instancePathOfRef(r1(), "r201"), "/root/ch2");
  assert.strictEqual(VM.instancePathOfRef(r1(), "R101"), "/root/ch1");
  assert.strictEqual(VM.instancePathOfRef(r1(), "R301"), null);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
