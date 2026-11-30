// node server/static/tests/fp-shove.test.js — Edit > Shove Footprints While Moving (pcb-tools/fp-shove.ts): a moved
// footprint pushes the footprints its courtyard runs into, they push the next, locked ones stay put.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, SH = globalThis.PcbTools.fpShove;

const fp = (ref, x, y, o = {}) => `(footprint "Lib:Box" (layer "${o.back ? "B.Cu" : "F.Cu"}") ${o.locked ? "(locked yes) " : ""}(uuid "${ref}") (at ${x} ${y})
    (property "Reference" "${ref}" (at 0 -2 0) (layer "F.SilkS") (uuid "${ref}-r") (effects (font (size 1 1) (thickness 0.15))))
    (fp_rect (start -1 -1) (end 1 1) (stroke (width 0.05) (type solid)) (fill no) (layer "${o.back ? "B.CrtYd" : "F.CrtYd"}") (uuid "${ref}-c"))
    (pad "1" ${o.th ? 'thru_hole circle (at 0 0) (size 1 1) (drill 0.5) (layers "*.Cu" "*.Mask")' : 'smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask")'} (uuid "${ref}-p")))`;
const board = (fps) => K.parseDoc(`(kicad_pcb (version 20260624) (generator "pcbnew") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (31 "F.CrtYd" user) (29 "B.CrtYd" user) (37 "F.SilkS" user))
  (net 0 "")
  ${fps.join("\n  ")})`, "kicad_pcb");
const byRef = (plan) => Object.fromEntries(plan.moves.map((m) => [m.ref, [m.dx, m.dy]]));

test("a footprint moved onto another pushes it the shortest way out, and that one pushes the next", () => {
  // U1 dropped at x=9.5 overlaps U2 (x=10) by 1.5 mm; U2 goes right to x=11.5 and then overlaps U3 (x=12.5)
  const d = board([fp("U1", 9.5, 0), fp("U2", 10, 0), fp("U3", 12.5, 0), fp("U9", 30, 30)]);
  const p = SH.shovePlan(d, ["U1"]);
  assert.deepEqual(byRef(p), { U2: [1.5, 0], U3: [1, 0] });
  assert.deepEqual(p.blocked, []);
});

test("the gap is kept, a locked footprint is not pushed and is reported, other sides are left alone", () => {
  const d = board([fp("U1", 9.5, 0), fp("U2", 10, 0, { locked: true }), fp("U3", 10, 0.5, { back: true })]);
  const p = SH.shovePlan(d, ["U1"]);
  assert.deepEqual(p.moves, []); assert.deepEqual(p.blocked, []);   // U2 locked (the mover itself is not blocked), U3 on the back
  const g = SH.shovePlan(board([fp("U1", 0, 0), fp("U2", 2.1, 0)]), ["U1"], { gap: 0.25 });
  assert.deepEqual(byRef(g), { U2: [0.15, 0] });
});

test("a through-hole part takes room on both sides; a push along y when that is shorter", () => {
  const d = board([fp("J1", 0, 0, { th: true }), fp("U2", 0.2, 1.5, { back: true })]);
  assert.deepEqual(byRef(SH.shovePlan(d, ["J1"])), { U2: [0, 0.5] });
});

test("a pushed part stopped by a locked one is reported as blocked", () => {
  const d = board([fp("U1", 9.5, 0), fp("U2", 10, 0), fp("U3", 12.5, 0, { locked: true })]);
  const p = SH.shovePlan(d, ["U1"]);
  assert.deepEqual(byRef(p), { U2: [1.5, 0] }); assert.deepEqual(p.blocked, ["U2"]);
});

test("shoveChanges carries the plan out as MODIFIED footprints", () => {
  const d = board([fp("U1", 9.5, 0), fp("U2", 10, 0)]);
  const ch = SH.shoveChanges(d, SH.shovePlan(d, ["U1"]));
  assert.equal(ch.length, 1); assert.equal(ch[0].kind, "MODIFIED"); assert.match(ch[0].sexpr, /\(at 11\.5 0\)/);
});
