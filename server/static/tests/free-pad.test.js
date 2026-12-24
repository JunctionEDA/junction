// node server/static/tests/free-pad.test.js — Place > Free Pad (pcb-tools/free-pad.ts): one pad with no component, as
// a board-only one-pad footprint PAD<n> out of the BOM and position files; SMD on the active side or plated
// through-hole with a drill, on a net of the board or none.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, FP = P.freePad;
const IU = 1e6;

const BOARD = `(kicad_pcb (version 20260624) (generator "pcbnew")
  (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (37 "F.SilkS" user) (39 "F.Mask" user) (49 "F.Fab" user))
  (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "GND")
  (gr_rect (start 0 0) (end 40 40) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts") (uuid "edge"))
)`;
const doc = () => K.parseDoc(BOARD, "kicad_pcb");

test("an SMD free pad: one pad on the chosen side, board only, out of the BOM and position files", () => {
  const d = doc(); const t = FP.freePadText(d, { at: [10, 12], layer: "B.Cu", size: 1.5, net: "GND" });
  assert.equal(t.ref, "PAD1");
  const n = K.parse(t.text); assert.equal(n[0], "footprint"); assert.ok(FP.isFreePad(n));
  assert.equal(K.str(K.kid(n, "layer")[1]), "B.Cu");
  const attr = K.kid(n, "attr").slice(1).map(String); for (const a of ["smd", "board_only", "exclude_from_bom", "exclude_from_pos_files"]) assert.ok(attr.includes(a), attr.join(" "));
  const pads = K.kids(n, "pad"); assert.equal(pads.length, 1);
  assert.equal(K.str(pads[0][2]), "smd"); assert.equal(K.str(pads[0][3]), "circle");
  assert.deepEqual(K.kid(pads[0], "layers").slice(1).map(String), ["B.Cu", "B.Mask", "B.Paste"]);
  assert.equal(K.str(K.kid(pads[0], "net")[1]), "GND");
});

test("a drill makes it plated through-hole on every copper layer; bad input is refused", () => {
  const d = doc(); const t = FP.freePadText(d, { at: [5, 5], size: [2, 3], shape: "oval", drill: 1 });
  const pad = K.kids(K.parse(t.text), "pad")[0];
  assert.equal(K.str(pad[2]), "thru_hole"); assert.deepEqual(K.kid(pad, "size").slice(1).map(Number), [2, 3]);
  assert.equal(Number(K.kid(pad, "drill")[1]), 1); assert.deepEqual(K.kid(pad, "layers").slice(1).map(String), ["*.Cu", "*.Mask"]);
  assert.match(FP.freePadText(d, { at: [0, 0], net: "NOPE" }).error, /no net NOPE/);
  assert.match(FP.freePadText(d, { at: [0, 0], size: 1, drill: 1.2 }).error, /drill/);
  assert.match(FP.freePadText(d, { at: [0, 0], shape: "star" }).error, /shape/);
});

test("placed, the next one is PAD2, and the DRC takes it as board-only (no missing-symbol parity error)", () => {
  const d = doc(); const r = FP.freePadChange(d, { at: [20, 20], net: "GND" });
  K.applyChange(d, r.change, IU);
  assert.equal(FP.freePadText(d, { at: [25, 20] }).ref, "PAD2");
  const fp = d.items.get(r.id); assert.ok(fp && fp.kind === "footprint");
  const m = P.drc(d, P.designSettings(null), { rules: null }).filter((x) => x.ids.includes(r.id) && x.severity === "error");
  assert.equal(m.length, 0, m.map((x) => x.code + ": " + x.text).join("\n"));
});
