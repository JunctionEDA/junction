// node server/static/tests/star-net-tie.test.js — Place > Star Net Tie (pcb-tools/star-net-tie.ts): a board-only KiCad
// net-tie footprint with one pad per net round a centre disc; the DRC lets its copper join the nets, the parity check
// takes it as board-only, and the selection's nets and centre say what to join and where.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, ST = P.starNetTie;
const IU = 1e6;

const BOARD = `(kicad_pcb (version 20260624) (generator "pcbnew")
  (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (37 "F.SilkS" user) (39 "F.Mask" user) (49 "F.Fab" user))
  (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "AGND") (net 2 "DGND") (net 3 "PGND")
  (gr_rect (start 0 0) (end 40 40) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts") (uuid "edge"))
  (segment (start 30 20) (end 35 20) (width 0.3) (layer "F.Cu") (net "AGND") (uuid "a"))
  (segment (start 10 28) (end 5 35) (width 0.3) (layer "F.Cu") (net "DGND") (uuid "d"))
  (segment (start 10 12) (end 5 5) (width 0.3) (layer "F.Cu") (net "PGND") (uuid "p"))
)`;
const doc = () => K.parseDoc(BOARD, "kicad_pcb");

test("the selection's nets, in order, and its centre", () => {
  const d = doc(); const s = ST.selectionNets(d, ["a", "d", "p"]);
  assert.deepEqual(s.nets, ["AGND", "DGND", "PGND"]); assert.ok(s.at && s.at[0] > 10 && s.at[0] < 25, String(s.at));
});

test("a star net tie is a board-only net-tie footprint: one pad per net, one pad group, out of the BOM", () => {
  const d = doc(); const t = ST.starNetTieText(d, { nets: ["AGND", "DGND", "PGND"], at: [20, 20] });
  assert.equal(t.ref, "NT1");
  const n = K.parse(t.text); assert.equal(n[0], "footprint");
  assert.equal(K.str(K.kid(n, "net_tie_pad_groups")[1]), "1,2,3");
  const attr = K.kid(n, "attr").slice(1).map(String); for (const a of ["board_only", "exclude_from_bom", "exclude_from_pos_files"]) assert.ok(attr.includes(a), attr.join(" "));
  const pads = K.kids(n, "pad"); assert.equal(pads.length, 3);
  assert.deepEqual(pads.map((p) => K.str(K.kid(p, "net")[1])), ["AGND", "DGND", "PGND"]);
  assert.equal(K.kids(n, "fp_line").length, 3);
  assert.ok(ST.starNetTieText(d, { nets: ["AGND"], at: [0, 0] }).error);
  assert.match(ST.starNetTieText(d, { nets: ["AGND", "NOPE"], at: [0, 0] }).error, /no net NOPE/);
});

test("placed and routed to, the DRC finds no short or clearance error: the tie's copper may join its nets", () => {
  const d = doc(); const r = ST.starNetTieChange(d, { nets: ["AGND", "DGND", "PGND"], at: [20, 20], arm: 1 });
  K.applyChange(d, r.change, IU);
  assert.equal(ST.nextRef(d), "NT2");
  // each net routed to its pad: AGND at angle 0 (21, 20), DGND at 120°, PGND at 240°
  const fp = d.items.get(r.id); const pads = K.kids(fp.node, "pad");
  const padAt = (i) => { const a = K.kid(pads[i], "at"); return [20 + Number(a[1]), 20 + Number(a[2])]; };
  const add = (net, from, i, id) => K.applyChange(d, { kind: "ADDED", id, type: "PCB_TRACE", sexpr: `(kicad_pcb (version 20260624) (segment (start ${from[0]} ${from[1]}) (end ${padAt(i)[0]} ${padAt(i)[1]}) (width 0.3) (layer "F.Cu") (net "${net}") (uuid "${id}")))` }, IU);
  // each from 5 mm out along its arm
  const out = (i) => { const p = padAt(i); return [20 + (p[0] - 20) * 5, 20 + (p[1] - 20) * 5]; };
  add("AGND", out(0), 0, "a2"); add("DGND", out(1), 1, "d2"); add("PGND", out(2), 2, "p2");
  const m = P.drc(d, P.designSettings(null), { rules: null }).filter((x) => ["shorting_items", "clearance", "tracks_crossing"].includes(x.code) && x.ids.some((id) => id === r.id || ["a2", "d2", "p2"].includes(id)));
  assert.equal(m.length, 0, m.map((x) => x.code + ": " + x.text).join("\n"));
});
