// node tools/wasm-engine/compare/candidates-assertions-test.cjs — Layout Candidates and design assertions, on the
// native engine twin junction_engine (the same C++ the wasm engine runs).
//
//   assertions   kind design_assertions: every check's grammar (parse answers what it read, or the line and why not);
//                on a small board with known tracks: length, match, vias, width, routed, distance and decap pass and
//                fail at the figures the board has, and a requirement passes only when all of its lines do
//   candidates   kind layout_candidates: N scored placements best first, named by creation order, the same seed gives
//                the same answer and another seed a different one, locked parts never move, the board is not changed,
//                and "Board now" is scored the same way
//
//   JX_ENGINE_BIN   the native twin (default build/pcbnew/junction_engine)
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), assert = require("assert/strict"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");

function engine(board, requests) {
  const file = path.join(os.tmpdir(), `jx-assert-${process.pid}.kicad_pcb`); fs.writeFileSync(file, board);
  const lines = [JSON.stringify({ fn: "load", path: file }), ...requests.map((r) => JSON.stringify(r.fn ? r : { fn: "analysis", request: r }))];   // a request with fn is a command of its own
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  const o = p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
  if (o[0] !== "1") throw new Error("engine could not load the board: " + o[0] + "\n" + (p.stderr || "").slice(-1500));
  return o.slice(1).map((l) => JSON.parse(l));
}

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("ok   " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n     " + String(e && e.stack || e).split("\n").slice(0, 8).join("\n     ")); } }
const near = (a, b, eps = 1e-3, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} is not ${b}`);

// ------------------------------------------------------------------ boards
let uid = 1;
const U = () => `00000000-0000-4000-8000-${String(uid++).padStart(12, "0")}`;
const prop = (k, v, hide = true) => `(property "${k}" "${v}" (at 0 0 0) (layer "F.Fab")${hide ? " (hide yes)" : ""} (uuid "${U()}") (effects (font (size 1 1) (thickness 0.15))))`;
function chip(ref, x, y, rot, layer, nets) {
  // ten pads: 1-5 down the left at x -2.5, 6-10 up the right at x 2.5, 1 mm apart
  const L = layer === "B.Cu" ? "B" : "F";
  const pads = [];
  for (let i = 0; i < 10; i++) {
    // a footprint on the back is stored flipped (left for right), as KiCad saves it
    const px = (i < 5 ? -2.5 : 2.5) * (layer === "B.Cu" ? -1 : 1), py = i < 5 ? -2 + i : 2 - (i - 5);
    const n = nets[i + 1];
    pads.push(`(pad "${i + 1}" smd rect (at ${px} ${py} ${rot}) (size 0.8 0.5) (layers "${L}.Cu" "${L}.Mask")${n ? ` (net ${n[0]} "${n[1]}")` : ""} (uuid "${U()}"))`);
  }
  return `(footprint "Package_SO:TEST-10" (layer "${layer}") (uuid "${U()}") (at ${x} ${y} ${rot}) ${prop("Reference", ref, false)} ${prop("Value", "CHIP")} (attr smd) ${pads.join(" ")})`;
}
function cap(ref, x, y, rot, layer, n1, n2, extra = "") {
  const L = layer === "B.Cu" ? "B" : "F";
  const pad = (num, px, n) => `(pad "${num}" smd rect (at ${px} 0 ${rot}) (size 0.6 0.6) (layers "${L}.Cu" "${L}.Mask")${n ? ` (net ${n[0]} "${n[1]}")` : ""} (uuid "${U()}"))`;
  return `(footprint "Capacitor_SMD:C_0402_1005Metric" (layer "${layer}") (uuid "${U()}") (at ${x} ${y} ${rot}) ${prop("Reference", ref, false)} ${prop("Value", "100n")} ${extra} (attr smd) ${pad("1", -0.5, n1)} ${pad("2", 0.5, n2)})`;
}
const seg = (a, b, layer, n) => `(segment (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (width 0.25) (layer "${layer}") (net ${n[0]}) (uuid "${U()}"))`;
const via = (p, n) => `(via (at ${p[0]} ${p[1]}) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net ${n[0]}) (uuid "${U()}"))`;
const NETS = { VCC: [1, "VCC"], V2: [2, "VDD"], GND: [3, "GND"], SIG: [4, "SIG"] };
const board = (body) => `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
  (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user "F.Silkscreen") (7 "B.SilkS" user "B.Silkscreen") (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (35 "F.Fab" user) (37 "B.Fab" user))
  (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "VCC") (net 2 "VDD") (net 3 "GND") (net 4 "SIG")
  (gr_rect (start 0 0) (end 100 80) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${U()}"))
  ${body}
)
`;

const N = NETS;
// U1 at (30,30): pin 1 (27.5,28) VCC, pin 2 (27.5,29) GND, pin 3 (27.5,30) SIG, pin 6 (32.5,32) V2, pin 7 (32.5,31) GND
// C1 (VCC/GND) 1.5 mm left of pin 1; C2 (V2, the net VDD, and GND) far away; R1 takes SIG on its pad 2 at (17.5,30),
// 10 mm of track away through two vias.  A length counts the height of its vias as the desktop does: 10 + 2 x 1.58 mm
const BOARD = board([
  chip("U1", 30, 30, 0, "F.Cu", { 1: N.VCC, 2: N.GND, 3: N.SIG, 6: N.V2, 7: N.GND }),
  cap("C1", 25.5, 28, 0, "F.Cu", N.VCC, N.GND),
  cap("C2", 60, 60, 0, "F.Cu", N.V2, N.GND),
  cap("R1", 17, 30, 0, "F.Cu", null, N.SIG),
  seg([27.5, 28], [26, 28], "F.Cu", N.VCC),                    // VCC: 1.5 mm, 0.25 wide
  seg([27.5, 30], [22.5, 30], "F.Cu", N.SIG), via([22.5, 30], N.SIG), seg([22.5, 30], [17.5, 30], "B.Cu", N.SIG), via([17.5, 30], N.SIG),
].join("\n  "));
const run = (lines, extra = {}) => engine(BOARD, [{ kind: "design_assertions", assertions: lines.map((t, i) => ({ id: i + 1, key: "REQ-" + (i + 1), text: t })), ...extra }])[0];
const one = (text) => { const a = run([text]); assert.ok(a.results && a.results.length === 1, JSON.stringify(a).slice(0, 400)); return a.results[0]; };

test("parse reads every check and says what it does not understand", () => {
  const text = ["length USB_DP USB_DN <= 50 mm", "match DDR_DQ* within 0.5 mm", "impedance RF_OUT 50 ohm +-10%", "impedance USB_DP USB_DN diff 90 ohm +-10%", "decap U1 U2 within 2 mm",
    "ir_drop +3V3 <= 3 % at 1.5 A from U4", "ir_drop +3V3 <= 50 mV", "vias CLK <= 2", "width VBUS >= 0.5 mm", "routed *", "distance Y1 U1 <= 5 mm", "# a note", ""].join("\n");
  const [p] = engine(BOARD, [{ kind: "design_assertions", parse: text }]);
  assert.deepEqual(p.errors, [], JSON.stringify(p.errors));
  assert.deepEqual(p.lines.map((l) => l.check), ["length", "match", "impedance", "impedance", "decap", "ir_drop", "ir_drop", "vias", "width", "routed", "distance"]);
  assert.deepEqual(p.lines[0].targets, ["USB_DP", "USB_DN"]);
  const [bad] = engine(BOARD, [{ kind: "design_assertions", parse: "length <= 50 mm\nfrobnicate X\ndistance U1 <= 5 mm\nmatch A B 3 mm\nlength SIG <= fifty" }]);
  assert.equal(bad.lines.length, 0, JSON.stringify(bad.lines));
  assert.equal(bad.errors.length, 5, JSON.stringify(bad.errors));
  for (const e of bad.errors) assert.ok(e.message && e.line, JSON.stringify(e));
});

test("length, vias and width measure the tracks the board has", () => {
  let r = one("length SIG <= 13.5 mm"); assert.equal(r.pass, true, JSON.stringify(r)); near(r.lines[0].measured, 13.16, 0.2, "SIG length");
  r = one("length SIG <= 12 mm"); assert.equal(r.pass, false); assert.ok(r.lines[0].detail, "a failing line says which net");
  assert.equal(one("length SIG >= 9 mm").pass, true);
  assert.equal(one("vias SIG <= 2").pass, true); assert.equal(one("vias SIG <= 1").pass, false); assert.equal(one("vias SIG <= 1").lines[0].measured, 2);
  assert.equal(one("width VCC SIG >= 0.25 mm").pass, true); assert.equal(one("width VCC >= 0.3 mm").pass, false); near(one("width VCC >= 0.3 mm").lines[0].measured, 0.25, 1e-6, "width");
});

test("match takes the spread of the nets", () => {
  const r = one("match VCC SIG within 0.5 mm"); assert.equal(r.pass, false); near(r.lines[0].measured, 11.66, 0.3, "spread");
  assert.equal(one("match VCC SIG within 12 mm").pass, true);
});

test("routed sees the open connections", () => {
  assert.equal(one("routed SIG").pass, true, JSON.stringify(one("routed SIG")));
  const r = one("routed GND"); assert.equal(r.pass, false, JSON.stringify(r));        // no copper joins the GND pads
  assert.equal(one("routed *").pass, false);
});

test("routed follows an edit: a track taken off opens the net, and put back with its net name closes it", () => {
  const id = /\(segment \(start 27\.5 30\).*?\(uuid "([^"]+)"\)/.exec(BOARD)[1];
  const ask = { kind: "design_assertions", assertions: [{ id: 1, key: "REQ-1", text: "routed SIG" }] };
  const sexpr = `(kicad_pcb (version 20241229) (generator "kicad-collab-web") (segment (start 27.5 30) (end 22.5 30) (width 0.25) (layer "F.Cu") (net "SIG") (uuid "${id}")))`;
  const [before, applied, after, back, again] = engine(BOARD, [ask, { fn: "apply", changes: [{ kind: "REMOVED", id, typeName: "PCB_TRACE_T" }] }, ask,
    { fn: "apply", changes: [{ kind: "ADDED", id, typeName: "PCB_TRACE_T", netName: "SIG", sexpr }] }, ask]);
  assert.equal(before.results[0].pass, true, JSON.stringify(before));
  assert.equal(applied.applied, 1, JSON.stringify(applied));
  assert.equal(after.results[0].pass, false, "a deleted track opens the net: " + JSON.stringify(after.results[0]));
  assert.equal(back.applied, 1, JSON.stringify(back));
  assert.equal(again.results[0].pass, true, "the track put back (an undo) closes it again: " + JSON.stringify(again.results[0]));
});

test("distance is centre to centre", () => {
  const r = one("distance R1 U1 <= 13 mm"); assert.equal(r.pass, true); near(r.lines[0].measured, 13, 1e-3, "R1 to U1");
  assert.equal(one("distance R1 U1 <= 12.9 mm").pass, false);
  assert.equal(one("distance R1 U9 <= 5 mm").pass, false, "a part the board does not have cannot pass");
});

test("decap wants a capacitor beside every supply pin", () => {
  const far = one("decap U1 within 3 mm"); assert.equal(far.pass, false, JSON.stringify(far));     // V2's capacitor is across the board
  assert.match(JSON.stringify(far.lines[0]), /6|VDD/);
  assert.ok(far.lines[0].ids && far.lines[0].ids.length, "the failing pin's part can be shown");
  assert.equal(one("decap U1 within 60 mm").pass, true);
});

test("a requirement passes only when all of its lines do, and nets that match nothing fail", () => {
  const a = run(["length SIG <= 14 mm\nvias SIG <= 2\n# note", "length SIG <= 14 mm; vias SIG <= 1", "length NOPE* <= 5 mm", "what is this"]);
  assert.deepEqual(a.results.map((r) => r.pass), [true, false, false, false], JSON.stringify(a.results).slice(0, 900));
  assert.equal(a.results[0].lines.length, 2); assert.equal(a.results[1].lines.filter((l) => !l.pass).length, 1);
  assert.equal(a.passed, 1); assert.equal(a.failed, 3);
  assert.equal(a.results[0].key, "REQ-1");
});

// ------------------------------------------------------------------ candidates
const parts = [];
for (let i = 0; i < 4; i++) parts.push(chip("U" + (i + 1), 15 + i * 22, 20 + (i % 2) * 30, 0, "F.Cu", { 1: N.VCC, 2: N.GND, 3: N.SIG, 6: N.V2, 7: N.GND }));
for (let i = 0; i < 10; i++) parts.push(cap("C" + (i + 1), 8 + i * 9, 70 - (i % 3) * 6, 0, "F.Cu", i % 2 ? N.VCC : N.V2, N.GND));
const LOCKED = cap("C99", 50, 40, 0, "F.Cu", N.SIG, N.GND).replace('(layer "F.Cu")', '(layer "F.Cu") (locked yes)');
const PLACE = board(parts.concat([LOCKED]).join("\n  "));
const cands = (o = {}) => engine(PLACE, [{ kind: "layout_candidates", count: 4, seed: 1, ...o }])[0];
const strip = (a) => JSON.stringify(a.candidates.map((c) => [c.name, c.seed, c.cost, c.placements]));

test("candidates come scored, best first, with the board as it stands beside them", () => {
  const a = cands();
  assert.ok(Array.isArray(a.candidates) && a.candidates.length >= 2 && a.candidates.length <= 4, JSON.stringify(a).slice(0, 500));
  for (let i = 0; i < a.candidates.length; i++) {
    const c = a.candidates[i];
    assert.equal(c.rank, i + 1); assert.match(c.name, /^[A-L]$/);
    if (i) assert.ok(c.cost >= a.candidates[i - 1].cost - 1e-9, "sorted by cost");
    for (const k of ["ratsnest", "crossings", "peak", "overflow", "clashes", "outside", "area"]) assert.equal(typeof c.metrics[k], "number", k);
    assert.ok(c.placements.length >= 14, "every unlocked part is placed: " + c.placements.length);
    assert.ok(!c.placements.some((p) => p.ref === "C99"), "a locked part never moves");
    assert.ok(c.preview && c.preview.parts.length >= 15, "the picture has every part");
    assert.equal(c.metrics.outside, 0, "nothing off the board");
  }
  assert.equal(a.candidates[0].score, 100);
  assert.equal(new Set(a.candidates.map((c) => c.name)).size, a.candidates.length);
  assert.ok(a.current && typeof a.current.cost === "number" && a.current.metrics.ratsnest > 0 && a.current.preview);
  assert.ok(a.candidates[0].metrics.ratsnest < a.current.metrics.ratsnest, `the best (${a.candidates[0].metrics.ratsnest}) beats parts strewn over the board (${a.current.metrics.ratsnest})`);
});

test("the same seed repeats, another seed differs, and the board is left alone", () => {
  const [a, b, again] = engine(PLACE, [{ kind: "layout_candidates", count: 4, seed: 1 }, { kind: "layout_candidates", count: 4, seed: 7 }, { kind: "layout_candidates", count: 4, seed: 1 }]);
  assert.equal(strip(a), strip(again), "same seed, same answer, and the first run did not move the board");
  assert.notEqual(strip(a), strip(b), "another seed places another way");
  assert.equal(JSON.stringify(a.current.metrics), JSON.stringify(again.current.metrics));
});

test("weights steer the ranking and a selection limits what moves", () => {
  const a = cands({ weights: { ratsnest: 1, crossings: 0, congestion: 0, area: 0 } });
  const byLen = a.candidates.slice().sort((x, y) => x.metrics.ratsnest + 50 * (x.metrics.clashes + x.metrics.outside) - y.metrics.ratsnest - 50 * (y.metrics.clashes + y.metrics.outside));
  assert.equal(a.candidates[0].name, byLen[0].name, "with only length weighted, the shortest wins");
  const s = cands({ footprints: [{ ref: "C1" }, { ref: "C2" }, { ref: "C3" }] });
  for (const c of s.candidates) assert.deepEqual(c.placements.map((p) => p.ref).sort(), ["C1", "C2", "C3"]);
});
console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
