// node server/static/tests/integrity.test.js — the signal and power integrity checks (web/domains/pcb/sim/si-check.ts,
// ir-drop.ts) and the backdrill drill files (fab/drill.ts), reached through the fab bundle's KiCadFab, on small boards
// whose answers can be worked out by hand.  `npm run build` must have produced static/dist/fab.js and
// static/kicad-canvas.js first.
"use strict";
const assert = require("assert");
const path = require("path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(process.env.FAB_JS || path.join(__dirname, "..", "dist", "fab.js"));
const K = globalThis.KiCadCanvas, F = globalThis.KiCadFab;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok  ", name); } catch (e) { failed++; console.error("FAIL", name + ":", e && e.stack ? e.stack.split("\n").slice(0, 3).join(" | ") : e); } }
const near = (got, want, rel, what) => assert(Math.abs(got - want) <= Math.abs(want) * rel, `${what}: ${got} is not within ${rel * 100} % of ${want}`);

// ---------------------------------------------------------------- boards
const LAYERS2 = `(layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))`;
const LAYERS4 = `(layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))`;
const STACK4 = `(stackup (layer "F.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.4) (loss_tangent 0.02))
  (layer "In1.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 2" (type "core") (thickness 1.065) (material "FR4") (epsilon_r 4.5) (loss_tangent 0.02))
  (layer "In2.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 3" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.4) (loss_tangent 0.02))
  (layer "B.Cu" (type "copper") (thickness 0.035)))`;
let uid = 0; const u = () => `u${++uid}`;
const board = (layers, stack, nets, body) => `(kicad_pcb (version 20260206) (generator "pcbnew") (general (thickness 1.6)) ${layers}
 (setup ${stack || ""} (pad_to_mask_clearance 0))
 (net 0 "") ${nets.map((n, i) => `(net ${i + 1} "${n}")`).join(" ")}
 ${body})`;
const netNo = (nets, n) => nets.indexOf(n) + 1;
const fill = (nets, net, layer, pts) => `(zone (net ${netNo(nets, net)}) (net_name "${net}") (layer "${layer}") (uuid "${u()}") (connect_pads yes (clearance 0.2)) (min_thickness 0.2) (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))
  (polygon (pts ${pts.map((p) => `(xy ${p[0]} ${p[1]})`).join(" ")})) (filled_polygon (layer "${layer}") (pts ${pts.map((p) => `(xy ${p[0]} ${p[1]})`).join(" ")})))`;
const rectPts = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const track = (nets, net, layer, a, b, w) => `(segment (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (width ${w}) (layer "${layer}") (net ${netNo(nets, net)}) (uuid "${u()}"))`;
const via = (nets, net, at, size, drill, extra) => `(via (at ${at[0]} ${at[1]}) (size ${size}) (drill ${drill}) ${extra || ""} (layers "F.Cu" "B.Cu") (net ${netNo(nets, net)}) (uuid "${u()}"))`;
const part = (ref, value, at, pads, side) => `(footprint "Test:${ref}" (layer "${side || "F.Cu"}") (uuid "${u()}") (at ${at[0]} ${at[1]})
  (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS") (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "${value}" (at 0 0) (layer "F.Fab") (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15)))) ${pads})`;
const smd = (nets, num, at, size, net, fn, layer) => `(pad "${num}" smd rect (at ${at[0]} ${at[1]}) (size ${size[0]} ${size[1]}) (layers "${layer || "F.Cu"}") (net ${netNo(nets, net)} "${net}")${fn ? ` (pinfunction "${fn}")` : ""} (uuid "${u()}"))`;
const ctxOf = (text) => ({ doc: K.parseDoc(text, "kicad_pcb"), setup: text, projectName: "t" });
const edge = (w, h) => `(gr_rect (start 0 0) (end ${w} ${h}) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${u()}"))`;

// ---------------------------------------------------------------- IR drop against R = rho L / (W t)
const RHO25 = 1.7241e-8 * (1 + 0.00393 * 5);

test("IR drop: a 0.5 mm track 49 mm long between two pads drops rho L / (w t) * I", () => {
  const nets = ["3V3"];
  const text = board(LAYERS2, "", nets, edge(60, 20) +
    part("U2", "AMS1117-3.3", [5, 10], smd(nets, "2", [0, 0], [1, 1], "3V3", "VOUT")) + part("U1", "MCU", [55, 10], smd(nets, "1", [0, 0], [1, 1], "3V3", "VDD")) +
    track(nets, "3V3", "F.Cu", [5, 10], [55, 10], 0.5));
  const hand = RHO25 * 0.049 / (0.5e-3 * 35e-6);   // between the pads' inner edges; the pads add a little spreading
  // drawn in cells (0.05 mm: ten across the track)
  const fine = F.irDrop(ctxOf(text), { net: "3V3", current: 1, cell: 0.05 });
  near(fine.worst.drop_mv / 1000, hand, 0.015, "drop, track drawn in cells"); assert(!fine.tracks.length);
  // a resistor of its own (0.2 mm cells: narrower than four)
  const r = F.irDrop(ctxOf(text), { net: "3V3", current: 1, cell: 0.2 });
  near(r.worst.drop_mv / 1000, hand, 0.015, "drop, track as a resistor");
  assert.deepStrictEqual(r.source, ["U2.2"]); assert.strictEqual(r.loads.length, 1);
  assert(r.tracks.length && Math.abs(r.tracks[0].amps - 1) < 1e-3, "the whole ampere runs in the track");
  near(r.tracks[0].j_a_mm2, 1 / (0.5 * 0.035), 1e-3, "current density in the track");
  near(r.tracks[0].limit_a, 0.048 * Math.pow(10, 0.44) * Math.pow(0.5 * 0.035 / 0.0254 / 0.0254, 0.725), 0.01, "IPC-2221 limit");
  near(r.power_mw / 1000, r.worst.drop_mv / 1000 * 1, 0.02, "I^2 R equals I times the drop");
});

test("IR drop: a 40 x 10 mm pour between full-width pads is rho L / (W t), and the map spans it", () => {
  const nets = ["5V"];
  const text = board(LAYERS2, "", nets, edge(50, 20) + fill(nets, "5V", "F.Cu", rectPts(5, 5, 45, 15)) +
    part("J1", "USB", [5.5, 10], smd(nets, "1", [0, 0], [1, 10], "5V")) + part("U1", "LOAD", [44.5, 10], smd(nets, "1", [0, 0], [1, 10], "5V", "VIN")));
  const r = F.irDrop(ctxOf(text), { net: "5V", current: 2, cell: 0.1 });
  const hand = RHO25 * 0.038 / (0.010 * 35e-6) * 2;
  near(r.worst.drop_mv / 1000, hand, 0.02, "plane drop");
  assert.deepStrictEqual(r.source, ["J1.1"], "the connector feeds an input rail");
  // uniform current: J = I / (W t) = 2 / (10 * 0.035)
  near(r.peak_density.a_mm2, 2 / (10 * 0.035), 0.08, "current density in the plane");
  assert.strictEqual(r.maps.length, 1); const mp = r.maps[0]; assert(mp.nx * mp.h >= 40 && mp.ny * mp.h >= 10);
  const svg = F.irMapSvg(r, "F.Cu", "drop"); assert(/^<svg/.test(svg) && svg.includes("mV"));
});

test("IR drop: a via's barrel is rho l / (pi (d + tp) tp)", () => {
  const nets = ["1V8"];
  const thick = `(stackup (layer "F.Cu" (type "copper") (thickness 0.2)) (layer "dielectric 1" (type "core") (thickness 1.0) (epsilon_r 4.5)) (layer "B.Cu" (type "copper") (thickness 0.2)))`;
  const text = board(LAYERS2, thick, nets, edge(20, 20) +
    part("U2", "TLV75518", [10, 10], smd(nets, "5", [0, 0], [1, 1], "1V8", "OUT")) + part("U1", "FPGA", [10, 10], smd(nets, "3", [0, 0], [1, 1], "1V8", "VCCIO", "B.Cu"), "B.Cu") +
    via(nets, "1V8", [10, 10], 0.6, 0.3));
  const r = F.irDrop(ctxOf(text), { net: "1V8", loads: { U1: 1 }, cell: 0.05 });
  const hand = RHO25 * 1.2e-3 / (Math.PI * 0.325e-3 * 0.025e-3);
  near(r.worst.drop_mv / 1000, hand, 0.05, "via drop");
  assert(r.vias.length === 1 && Math.abs(r.vias[0].amps - 1) < 0.01, "the via carries the ampere");
});

test("IR drop: a load with no copper path to the source is reported, not solved as zero", () => {
  const nets = ["3V3"];
  const text = board(LAYERS2, "", nets, edge(40, 20) + part("U2", "AP2112K-3.3", [5, 10], smd(nets, "5", [0, 0], [1, 1], "3V3", "VOUT")) +
    part("U1", "MCU", [30, 10], smd(nets, "1", [0, 0], [1, 1], "3V3", "VDD")) + part("U3", "SENSOR", [35, 10], smd(nets, "1", [0, 0], [1, 1], "3V3", "VDD")) + track(nets, "3V3", "F.Cu", [5, 10], [30, 10], 0.3));
  const r = F.irDrop(ctxOf(text), { net: "3V3", current: 0.5 });
  assert(r.findings.some((f) => f.rule === "ir.island" && /U3\.1/.test(f.text)), JSON.stringify(r.findings));
  assert(!r.ok);
});

test("IR drop: a T whose branch lands off the centre line, with two branches leaving the one point, is joined (0.2 mm cells)", () => {
  const nets = ["3V3"];
  const text = board(LAYERS2, "", nets, edge(50, 30) + part("U2", "AP2112K-3.3", [5, 10], smd(nets, "5", [0, 0], [1, 1], "3V3", "VOUT")) +
    part("U1", "MCU", [25, 25], smd(nets, "1", [0, 0], [1, 1], "3V3", "VDD")) + part("U3", "SENSOR", [40, 20], smd(nets, "1", [0, 0], [1, 1], "3V3", "VDD")) +
    track(nets, "3V3", "F.Cu", [5, 10], [45, 10], 0.3) + track(nets, "3V3", "F.Cu", [25, 10.1], [25, 25], 0.3) + track(nets, "3V3", "F.Cu", [25, 10.1], [40, 20], 0.3));
  const r = F.irDrop(ctxOf(text), { net: "3V3", loads: { U1: 0.5 }, cell: 0.2 });
  assert(!r.findings.some((f) => f.rule === "ir.island"), JSON.stringify(r.findings));
  const hand = RHO25 * (0.0195 + 0.0149) / (0.3e-3 * 35e-6) * 0.5;   // source pad edge to the T, the T to U1's pad edge
  near(r.worst.drop_mv / 1000, hand, 0.04, "drop through the T");
});

test("IR drop: a thin track running on through a small pad of the net feeds it at 0.2 mm cells", () => {
  const nets = ["3V3"];
  const small = (ref, x) => part(ref, "MCU", [x, 10.03], smd(nets, "1", [0, 0], [0.25, 0.25], "3V3", "VDD"));
  const text = board(LAYERS2, "", nets, edge(50, 20) + part("U2", "AP2112K-3.3", [5, 10], smd(nets, "5", [0, 0], [1, 1], "3V3", "VOUT")) +
    small("U1", 20.1) + small("U3", 30.1) + part("U4", "MCU", [40, 10], smd(nets, "1", [0, 0], [1, 1], "3V3", "VDD")) + track(nets, "3V3", "F.Cu", [5, 10], [40, 10], 0.15));
  for (const cell of [0.2, 0.25]) {
    const r = F.irDrop(ctxOf(text), { net: "3V3", current: 0.3, cell });
    assert(!r.findings.some((f) => f.rule === "ir.island"), `cell ${cell}: ${JSON.stringify(r.findings)}`);
    const u1 = r.loads.find((l) => l.ref === "U1"), u4 = r.loads.find((l) => l.ref === "U4");
    assert(u1.drop_mv > 0 && u1.drop_mv < u4.drop_mv, `cell ${cell}: U1 ${u1.drop_mv} mV, U4 ${u4.drop_mv} mV`);
  }
});

// ---------------------------------------------------------------- reference planes
const NETS = ["GND", "3V3", "USB_D+", "PCIE_TX_P"];
const base = (inner, extra) => board(LAYERS4, STACK4, NETS, edge(30, 20) + inner + (extra || ""));

test("reference plane: a track over solid ground on the next layer is all solid", () => {
  const r = F.siCheck(ctxOf(base(fill(NETS, "GND", "In1.Cu", rectPts(0, 0, 30, 20)), track(NETS, "USB_D+", "F.Cu", [5, 10], [25, 10], 0.2))), { nets: ["USB_D+"] });
  const n = r.nets[0]; assert.strictEqual(n.solid_pct, 100); assert.strictEqual(n.reference["In1.Cu GND"], 20); assert(r.ok && !r.findings.length, JSON.stringify(r.findings));
});

test("reference plane: crossing from GND to 3V3 is a split; a capacitor across it at the crossing bridges it", () => {
  const planes = fill(NETS, "GND", "In1.Cu", rectPts(0, 0, 15, 20)) + fill(NETS, "3V3", "In1.Cu", rectPts(15.4, 0, 30, 20));
  const r = F.siCheck(ctxOf(base(planes, track(NETS, "USB_D+", "F.Cu", [5, 10], [25, 10], 0.2))), { nets: ["USB_D+"] });
  const sp = r.findings.filter((f) => f.rule === "plane.split"); assert.strictEqual(sp.length, 1, JSON.stringify(r.findings)); assert.strictEqual(sp[0].level, "error");
  assert(sp[0].at[0] >= 14.5 && sp[0].at[0] <= 16, "where it crosses"); assert(!r.ok);
  assert.deepStrictEqual(sp[0].refs, ["In1.Cu GND", "In1.Cu 3V3"]);
  const cap = part("C9", "100n", [15.2, 12], smd(NETS, "1", [-0.5, 0], [0.6, 0.6], "GND") + smd(NETS, "2", [0.5, 0], [0.6, 0.6], "3V3"));
  const r2 = F.siCheck(ctxOf(base(planes, track(NETS, "USB_D+", "F.Cu", [5, 10], [25, 10], 0.2) + cap)), { nets: ["USB_D+"] });
  const s2 = r2.findings.filter((f) => f.rule === "plane.split"); assert(s2.length === 1 && s2[0].level === "note" && /C9/.test(s2[0].text), JSON.stringify(s2));
});

test("reference plane: a slot in the plane is a gap of its width; the band near it is an edge", () => {
  const planes = fill(NETS, "GND", "In1.Cu", rectPts(0, 0, 14, 20)) + fill(NETS, "GND", "In1.Cu", rectPts(16, 0, 30, 20));
  const r = F.siCheck(ctxOf(base(planes, track(NETS, "USB_D+", "F.Cu", [5, 10], [25, 10], 0.2))), { nets: ["USB_D+"] });
  // USB 2.0's ~600 ps edge is ~100 mm long on the board: a 2 mm slot is worth a warning, not an error
  const g = r.findings.filter((f) => f.rule === "plane.gap"); assert.strictEqual(g.length, 1, JSON.stringify(r.findings)); near(g[0].length_mm, 2, 0.06, "gap length"); assert.strictEqual(g[0].level, "warning");
  assert(!r.findings.some((f) => f.rule === "plane.split"), "the same net both sides is not a split");
  // at 8 Gb/s (a ~6 mm edge) the same slot is an error
  const fast = F.siCheck(ctxOf(base(planes, track(NETS, "USB_D+", "F.Cu", [5, 10], [25, 10], 0.2))), { nets: ["USB_D+"], rate_gbps: 8 });
  assert.strictEqual(fast.findings.filter((f) => f.rule === "plane.gap")[0]?.level, "error", JSON.stringify(fast.findings));
  // a 1 mm slot under USB 2.0 is left out, with a note
  const narrow = fill(NETS, "GND", "In1.Cu", rectPts(0, 0, 14.5, 20)) + fill(NETS, "GND", "In1.Cu", rectPts(15.5, 0, 30, 20));
  const n = F.siCheck(ctxOf(base(narrow, track(NETS, "USB_D+", "F.Cu", [5, 10], [25, 10], 0.2))), { nets: ["USB_D+"] });
  assert(!n.findings.some((f) => f.rule === "plane.gap") && n.notes.some((t) => /left out/.test(t)), JSON.stringify(n));
});

test("reference plane: a pad entry inside the net's own footprint is not a gap; a doubled track is one finding", () => {
  const planes = fill(NETS, "GND", "In1.Cu", rectPts(0, 0, 14, 20)) + fill(NETS, "GND", "In1.Cu", rectPts(16, 0, 30, 20));
  const t = track(NETS, "USB_D+", "F.Cu", [5, 10], [25, 10], 0.2);
  const two = F.siCheck(ctxOf(base(planes, t + t)), { nets: ["USB_D+"], rate_gbps: 8 });
  assert.strictEqual(two.findings.filter((f) => f.rule === "plane.gap").length, 1, JSON.stringify(two.findings));
  const pad = part("U9", "chip", [15, 10], smd(NETS, "1", [0, 0], [0.5, 0.5], "USB_D+"));
  const r = F.siCheck(ctxOf(base(planes + pad, t)), { nets: ["USB_D+"], rate_gbps: 8 });
  assert(!r.findings.some((f) => f.rule === "plane.gap"), JSON.stringify(r.findings));
});

test("reference plane: a track 0.5 mm from the edge of its pour is near the edge (3 h = 0.6 mm)", () => {
  const r = F.siCheck(ctxOf(base(fill(NETS, "GND", "In1.Cu", rectPts(0, 0, 30, 10.5)), track(NETS, "USB_D+", "F.Cu", [5, 10], [25, 10], 0.2))), { nets: ["USB_D+"] });
  const e = r.findings.filter((f) => f.rule === "plane.edge"); assert.strictEqual(e.length, 1, JSON.stringify(r.findings)); near(e[0].length_mm, 20, 0.01, "edge run");
  const r2 = F.siCheck(ctxOf(base(fill(NETS, "GND", "In1.Cu", rectPts(0, 0, 30, 10.9)), track(NETS, "USB_D+", "F.Cu", [5, 10], [25, 10], 0.2))), { nets: ["USB_D+"] });
  assert(!r2.findings.length && r2.nets[0].solid_pct === 100, "0.9 mm in from the edge is 0.1 + 3 x 0.2 + 0.2 to spare");
});

test("reference plane: with nothing on In1 the return is In2, a layer further: far", () => {
  const r = F.siCheck(ctxOf(base(fill(NETS, "GND", "In2.Cu", rectPts(0, 0, 30, 20)), track(NETS, "USB_D+", "F.Cu", [5, 10], [25, 10], 0.2))), { nets: ["USB_D+"] });
  assert(r.findings.some((f) => f.rule === "plane.far" && /In2\.Cu GND/.test(f.text)), JSON.stringify(r.findings)); assert.strictEqual(r.nets[0].far_mm, 20);
});

// ---------------------------------------------------------------- antennas and RF feeds
{
  const RN = ["GND", "RF_ANT"]; const rbase = (body) => board(LAYERS4, STACK4, RN, edge(30, 20) + body);
  const keep = (layers, pts) => `(zone (net 0) (net_name "") (layers ${layers.map((l) => `"${l}"`).join(" ")}) (uuid "${u()}") (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.25)
    (keepout (tracks allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed)) (polygon (pts ${pts.map((p) => `(xy ${p[0]} ${p[1]})`).join(" ")})))`;
  const ant = part("AE1", "2.4GHz chip antenna", [25, 10], smd(RN, "1", [-1, 0], [0.8, 1], "RF_ANT") + smd(RN, "2", [1, 0], [0.8, 1], ""));
  // ground everywhere but the antenna's clear area (x >= 20) on every layer
  const gnd = ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"].map((l) => fill(RN, "GND", l, l === "F.Cu" ? [[0, 0], [20, 0], [20, 9.5], [0, 9.5]] : rectPts(0, 0, 20, 20))).join(" ")
    + fill(RN, "GND", "F.Cu", rectPts(0, 10.5, 20, 20));
  const clear = keep(["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"], rectPts(20, 0, 30, 20));
  const feed = track(RN, "RF_ANT", "F.Cu", [5, 10], [24, 10], 0.3);
  const fence = [6, 8, 10, 12, 14, 16, 18].map((x) => via(RN, "GND", [x, 8.8], 0.5, 0.2) + via(RN, "GND", [x, 11.2], 0.5, 0.2)).join(" ");

  test("antenna: the feed's end in the antenna's keep-out is part of the antenna, not a gap; a fenced feed passes", () => {
    const r = F.siCheck(ctxOf(rbase(gnd + clear + ant + feed + fence)), { nets: ["RF_ANT"] });
    assert(!r.findings.some((f) => f.level !== "note"), JSON.stringify(r.findings)); const n = r.nets[0];
    near(n.antenna_mm, 4, 0.03, "mm inside the clear area"); assert.strictEqual(n.solid_pct, 100); assert.strictEqual(n.gap_mm, 0);
    // without the keep-out the same copper free stretch is a gap
    const r2 = F.siCheck(ctxOf(rbase(gnd + ant + feed + fence)), { nets: ["RF_ANT"] });
    assert(r2.findings.some((f) => f.rule === "plane.gap"), JSON.stringify(r2.findings));
  });

  test("RF feed: no ground vias beside it is rf.fence", () => {
    const r = F.siCheck(ctxOf(rbase(gnd + clear + ant + feed)), { nets: ["RF_ANT"] });
    assert(r.findings.some((f) => f.rule === "rf.fence"), JSON.stringify(r.findings));
  });

  test("RF feed: In1 voided on purpose by a keep-out makes In2 the reference; coplanar ground beside it is solid", () => {
    const g2 = ["In2.Cu", "B.Cu"].map((l) => fill(RN, "GND", l, rectPts(0, 0, 20, 20))).join(" ") + fill(RN, "GND", "In1.Cu", rectPts(0, 0, 20, 8))
      + fill(RN, "GND", "In1.Cu", rectPts(0, 12, 20, 20)) + fill(RN, "GND", "F.Cu", [[0, 0], [20, 0], [20, 9.5], [0, 9.5]]) + fill(RN, "GND", "F.Cu", rectPts(0, 10.5, 20, 20));
    const r = F.siCheck(ctxOf(rbase(g2 + clear + keep(["In1.Cu"], rectPts(0, 8, 20, 12)) + ant + feed + fence)), { nets: ["RF_ANT"] });
    assert(!r.findings.some((f) => f.rule === "plane.far" || f.rule === "plane.gap"), JSON.stringify(r.findings)); assert.strictEqual(r.nets[0].reference["In2.Cu GND"] > 0, true);
    // the same void with no keep-out is a reference a layer further away
    const r2 = F.siCheck(ctxOf(rbase(g2 + clear + ant + feed + fence)), { nets: ["RF_ANT"] });
    assert(r2.findings.some((f) => f.rule === "plane.far"), JSON.stringify(r2.findings));
  });
}

// ---------------------------------------------------------------- return vias and via stubs
test("return via: a fast net going from F.Cu (over In1 GND) to B.Cu (over In2 GND) wants a GND via beside it", () => {
  const planes = fill(NETS, "GND", "In1.Cu", rectPts(0, 0, 30, 20)) + fill(NETS, "GND", "In2.Cu", rectPts(0, 0, 30, 20));
  const sig = track(NETS, "USB_D+", "F.Cu", [5, 10], [15, 10], 0.2) + via(NETS, "USB_D+", [15, 10], 0.6, 0.3) + track(NETS, "USB_D+", "B.Cu", [15, 10], [25, 10], 0.2);
  const r = F.siCheck(ctxOf(base(planes, sig)), { nets: ["USB_D+"] });
  assert(r.findings.some((f) => f.rule === "return.via"), JSON.stringify(r.findings));
  const r2 = F.siCheck(ctxOf(base(planes, sig + via(NETS, "GND", [15, 11.2], 0.6, 0.3))), { nets: ["USB_D+"] });
  assert(!r2.findings.some((f) => f.rule === "return.via"), JSON.stringify(r2.findings));
});

test("via stub: PCIe on F.Cu and In1.Cu leaves the barrel from In1 to B.Cu; a backdrill from B.Cu through In2 is planned", () => {
  const planes = fill(NETS, "GND", "In2.Cu", rectPts(0, 0, 30, 20));
  const sig = track(NETS, "PCIE_TX_P", "F.Cu", [5, 10], [15, 10], 0.15) + via(NETS, "PCIE_TX_P", [15, 10], 0.45, 0.2) + track(NETS, "PCIE_TX_P", "In1.Cu", [15, 10], [25, 10], 0.15);
  const r = F.siCheck(ctxOf(base(planes, sig)), { nets: ["PCIE_TX_P"] });
  const v = r.vias[0]; const stub = 1.065 + 0.035 + 0.2 + 0.035;   // core, In2, prepreg, B.Cu
  near(v.stub_bottom_mm, stub, 1e-6, "stub length from the stackup"); assert.strictEqual(v.stub_top_mm, 0);
  near(v.resonance_ghz, 299.792458 / (4 * stub * Math.sqrt((1.065 * 4.5 + 0.2 * 4.4) / 1.265)), 0.01, "quarter-wave resonance");
  near(v.limit_mm, 7.62 / 16, 1e-3, "300 mil per Gb/s at PCIe Gen 4"); assert(!v.ok);
  const b = r.backdrill[0]; assert(b, JSON.stringify(r)); assert.strictEqual(b.key, "tertiary_drill"); assert.strictEqual(b.start, "B.Cu"); assert.strictEqual(b.end, "In2.Cu"); assert.strictEqual(b.must_not_cut, "In1.Cu");
  near(b.size, 0.4, 1e-9, "drill + 0.2"); near(b.depth_mm, 0.035 + 0.2 + 0.035 + 1.065 / 2, 1e-3, "KiCad's drill depth"); near(b.stub_after_mm, 0.2, 1e-9, "what the fab leaves");
  assert(b.warning && /In2\.Cu GND/.test(b.warning), "the drill would cut into the In2 pour without a wider antipad");
  // the same via backdrilled: what is left is the fab's tolerance, under the limit
  const drilled = sig.replace("(drill 0.2)", "(drill 0.2) (tertiary_drill (size 0.4) (layers \"B.Cu\" \"In2.Cu\"))");
  const r2 = F.siCheck(ctxOf(base(planes, drilled)), { nets: ["PCIE_TX_P"] });
  assert(r2.vias[0].backdrilled && r2.vias[0].ok && Math.abs(r2.vias[0].stub_bottom_mm - 0.2) < 1e-9, JSON.stringify(r2.vias[0])); assert(!r2.backdrill.length);
});

// ---------------------------------------------------------------- backdrill drill files
test("drill files: a backdrilled via gets KiCad's backdrill file and its tagged twin", () => {
  const sig = via(NETS, "PCIE_TX_P", [15, 10], 0.45, 0.2, "(tertiary_drill (size 0.4) (layers \"B.Cu\" \"In2.Cu\"))") + via(NETS, "GND", [5, 5], 0.6, 0.3);
  const files = F.drillFiles(ctxOf(base("", sig)), {});
  const names = files.map((f) => f.name);
  assert(names.includes("t-PTH.drl") && names.includes("t-NPTH.drl"), names.join(", "));
  const bd = files.find((f) => /_Backdrills_Drill_4_3\.drl$/.test(f.name)); assert(bd, names.join(", "));
  const twin = files.find((f) => /-in2-back-backdrill\.drl$/.test(f.name)); assert(twin, names.join(", "));
  assert(/TF\.FileFunction,NonPlated,3,4,Blind/.test(bd.text), bd.text);
  assert(/TA\.AperFunction,NonPlated,BackDrill/.test(bd.text) && /T1C0\.400/.test(bd.text), bd.text);
  assert(/; Backdrill stub 0\.80[23]mm \(0\.03\d\d"\), post-machining/.test(bd.text), bd.text);
  assert(/X15\.0Y-10\.0/.test(bd.text) && !/; backdrill\n/.test(bd.text), "the backdrill file lists the hit without the tag");
  assert(/; backdrill\nX15\.0Y-10\.0/.test(twin.text), twin.text);
  const pth = files.find((f) => f.name === "t-PTH.drl"); assert(/X15\.0Y-10\.0/.test(pth.text) && /X5\.0Y-5\.0/.test(pth.text), "the via is still drilled through");
});

test("drill job: Gerber backdrill files with the BackDrill aperture, the map legend and the drill report's backdrill span", () => {
  const sig = via(NETS, "PCIE_TX_P", [15, 10], 0.45, 0.2, "(tertiary_drill (size 0.4) (layers \"B.Cu\" \"In2.Cu\"))") + via(NETS, "GND", [5, 5], 0.6, 0.3);
  const ctx = ctxOf(base("", sig));
  const req = { format: "gerber", metric: true, zeros: "decimal", merge: false, minimalHeader: false, mirrorY: false, ovalMode: "route", useAuxOrigin: false, genDrill: true, genMap: true, mapFormat: 5, gerberPrecision: 6, outputDir: "" };
  const job = F.drillJob(ctx, req); const names = job.files.map((f) => f.name);
  for (const n of ["t-PTH-drl.gbr", "t_Backdrills_Drill_4_3-drl.gbr", "t-in2-back-backdrill-drl.gbr", "t_Backdrills_Drill_4_3-drl_map.svg"]) assert(names.includes(n), `${n} in ${names.join(", ")}`);
  assert(!names.includes("t-NPTH-drl.gbr"), "a Gerber drill set leaves out a span with no holes");
  const bd = String(job.files.find((f) => f.name === "t_Backdrills_Drill_4_3-drl.gbr").data);
  assert(/%TF\.FileFunction,NonPlated,3,4,Blind,Drill\*%/.test(bd) && /%TA\.AperFunction,BackDrill\*%/.test(bd), bd);
  const map = String(job.files.find((f) => f.name === "t_Backdrills_Drill_4_3-drl_map.svg").data);
  assert(map.length > 200);
  const rpt = F.drillReport(ctx, { merge: false, gerber: false });
  assert(/Drill file 't_Backdrills_Drill_4_3\.drl' contains\n    backdrill span: 'B\.Cu' to 'In2\.Cu':\n/.test(rpt) && /Total backdrilled holes count 1/.test(rpt), rpt);
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
