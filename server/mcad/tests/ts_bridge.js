// ts_bridge.js — Junction's own IDX code (pcb-tools/mcad-idx.ts, built into static/pcb-tools.js) for the Python
// tests: they check that what the add-ins write reads in Junction the same, and the other way round.
// Reads one JSON request on stdin: {op: "board"} | {op: "baseline"} | {op: "read", xml} | {op: "proposals", xml} | {op: "apply", xml} |
// {op: "segments", polys}.
"use strict";
const path = require("path");
const STATIC = path.join(__dirname, "..", "..", "static");
require(path.join(STATIC, "kicad-canvas.js"));
require(path.join(STATIC, "pcb-tools.js"));
const K = globalThis.KiCadCanvas, X = globalThis.PcbTools.mcadIdx;
const DATE = new Date(Date.UTC(2026, 10, 29, 12, 0, 0));
const fp = (ref, lib, at, side, extra) => `(footprint "${lib}" (layer "${side}") (uuid "fp-${ref}") (at ${at})
  (property "Reference" "${ref}" (at 0 -1.5) (layer "${side[0]}.SilkS") (uuid "r-${ref}") (effects (font (size 1 1) (thickness 0.15))))
  ${extra})`;
const BOARD = `(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness 1.6))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (31 "F.CrtYd" user) (29 "B.CrtYd" user) (5 "F.SilkS" user) (7 "B.SilkS" user))
 (net 0 "")
 (gr_rect (start 0 0) (end 50 30) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))
 (gr_circle (center 40 20) (end 42 20) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "cut"))
 ${fp("U1", "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm", "10 10 90", "F.Cu", `(property "Height" "1.75" (at 0 0) (layer "F.Fab") (hide yes) (uuid "h-U1") (effects (font (size 1 1))))
  (fp_rect (start -3.7 -2.7) (end 3.7 2.7) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "cy-U1"))
  (pad "1" smd roundrect (at -2.475 -1.905 90) (size 0.6 1.95) (layers "F.Cu" "F.Mask" "F.Paste") (uuid "p-U1-1"))`)}
 ${fp("C1", "Capacitor_SMD:C_0402_1005Metric", "20 10", "B.Cu", `(fp_rect (start -0.91 -0.46) (end 0.91 0.46) (stroke (width 0.05) (type solid)) (fill no) (layer "B.CrtYd") (uuid "cy-C1"))
  (pad "1" smd roundrect (at -0.48 0) (size 0.56 0.62) (layers "B.Cu" "B.Mask" "B.Paste") (uuid "p-C1-1"))`)}
 ${fp("H1", "MountingHole:MountingHole_3.2mm_M3", "4 4", "F.Cu", `(pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask") (uuid "p-H1"))`)}
 (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "ko") (name "Antenna") (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.25)
  (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints not_allowed)) (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))
  (polygon (pts (xy 30 0) (xy 50 0) (xy 50 8) (xy 30 8))))
)`;
const load = () => K.parseDoc(BOARD, "kicad_pcb");
let input = ""; process.stdin.on("data", (d) => { input += d; }).on("end", () => {
  const q = JSON.parse(input); const doc = load(); let out;
  if (q.op === "board") out = { text: BOARD };
  else if (q.op === "baseline") { const b = X.baselineExport(doc, X.exchangeState(null), { date: DATE }); out = { xml: b.xml, items: b.items }; }
  else if (q.op === "read") out = X.readIdx(q.xml);
  else if (q.op === "segments") out = q.polys.map((p) => X.segments(p));
  else if (q.op === "proposals" || q.op === "apply") {
    const ps = X.proposalsFor(doc, X.readIdx(q.xml)); out = { proposals: ps.map((p) => ({ id: p.id, kind: p.kind, text: p.text, applicable: p.applicable, why: p.why })) };
    if (q.op === "apply") { const r = X.applyProposals(doc, ps.filter((p) => p.applicable)); for (const c of r.changes) K.applyChange(doc, c, 1e6); out.skipped = r.skipped.map((s) => s.why); out.items = X.idxItems(doc); }
  }
  process.stdout.write(JSON.stringify(out));
});
