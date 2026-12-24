// node server/static/tests/thermal.test.js — the board thermal map (web/domains/pcb/sim/thermal.ts) and its coupling
// with the DC voltage drop (sim/ir-drop.ts), reached through the fab bundle's KiCadFab, on small boards whose answers
// can be worked out by hand: a copper strip is a fin, the heat put in leaves through the surfaces, copper heats as
// I^2 R and its resistance rises 0.393 % per kelvin.  `npm run build` must have produced static/dist/fab.js and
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

const LAYERS2 = `(layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))`;
const STACK2 = `(stackup (layer "F.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 1" (type "core") (thickness 1.5) (material "FR4") (epsilon_r 4.5) (loss_tangent 0.02)) (layer "B.Cu" (type "copper") (thickness 0.035)))`;
let uid = 0; const u = () => `u${++uid}`;
const board = (nets, body) => `(kicad_pcb (version 20260206) (generator "pcbnew") (general (thickness 1.57)) ${LAYERS2}
 (setup ${STACK2} (pad_to_mask_clearance 0))
 (net 0 "") ${nets.map((n, i) => `(net ${i + 1} "${n}")`).join(" ")}
 ${body})`;
const netNo = (nets, n) => nets.indexOf(n) + 1;
const fill = (nets, net, layer, pts) => `(zone (net ${netNo(nets, net)}) (net_name "${net}") (layer "${layer}") (uuid "${u()}") (connect_pads yes (clearance 0.2)) (min_thickness 0.2) (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))
  (polygon (pts ${pts.map((p) => `(xy ${p[0]} ${p[1]})`).join(" ")})) (filled_polygon (layer "${layer}") (pts ${pts.map((p) => `(xy ${p[0]} ${p[1]})`).join(" ")})))`;
const rectPts = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const track = (nets, net, layer, a, b, w) => `(segment (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (width ${w}) (layer "${layer}") (net ${netNo(nets, net)}) (uuid "${u()}"))`;
const prop = (k, v) => `(property "${k}" "${v}" (at 0 0) (layer "F.Fab") (hide yes) (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15))))`;
const part = (ref, value, at, pads, props) => `(footprint "Test:${ref}" (layer "F.Cu") (uuid "${u()}") (at ${at[0]} ${at[1]})
  (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS") (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "${value}" (at 0 0) (layer "F.Fab") (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15)))) ${(props || []).join(" ")} ${pads})`;
const smd = (nets, num, at, size, net, fn, layer) => `(pad "${num}" smd rect (at ${at[0]} ${at[1]}) (size ${size[0]} ${size[1]}) (layers "${layer || "F.Cu"}") (net ${netNo(nets, net)} "${net}")${fn ? ` (pinfunction "${fn}")` : ""} (uuid "${u()}"))`;
const ctxOf = (text) => ({ doc: K.parseDoc(text, "kicad_pcb"), setup: text, projectName: "t" });
const edge = (w, h) => `(gr_rect (start 0 0) (end ${w} ${h}) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${u()}"))`;
const rhoCu = (t) => 1.7241e-8 * (1 + 0.00393 * (t - 20));
const tAt = (r, layer, x, y) => { const mp = r.maps.find((m) => m.layer === layer); const i = Math.floor((x - mp.x0) / mp.h), j = Math.floor((y - mp.y0) / mp.h); return mp.t[j * mp.nx + i]; };

// ---------------------------------------------------------------- a copper strip is a fin
test("thermal: a 100 x 5 mm strip, copper both sides, heated at one end, is a fin: theta(x) = theta0 cosh(m (L - x)) / cosh(m L)", () => {
  const nets = ["GND"]; const L = 100, w = 5;
  const text = board(nets, edge(L, w) + fill(nets, "GND", "F.Cu", rectPts(0, 0, L, w)) + fill(nets, "GND", "B.Cu", rectPts(0, 0, L, w)) +
    part("U1", "Heater", [0.5, 2.5], smd(nets, "1", [0, 0], [1, 5], "GND", "", "F.Cu") + smd(nets, "2", [0, 0], [1, 5], "GND", "", "B.Cu")));
  const r = F.thermal(ctxOf(text), { powers: { U1: 0.1 }, h_top: 10, h_bottom: 10, cell: 0.25 });
  // by hand: the strip's sheet conductance, both coppers and the core in-plane
  const kt = 2 * r.materials.k_cu * 35e-6 + r.materials.k_diel_plane * 1.5e-3; const hs = 20; const mFin = Math.sqrt(hs / kt); const Lm = L * 1e-3;
  const theta0 = 0.1 / (w * 1e-3 * Math.sqrt(hs * kt) * Math.tanh(mFin * Lm));
  const th = (x) => theta0 * Math.cosh(mFin * (Lm - x * 1e-3)) / Math.cosh(mFin * Lm);
  near(tAt(r, "F.Cu", 25, 2.5) - 25, th(25), 0.03, "rise at 25 mm");
  near(tAt(r, "F.Cu", 60, 2.5) - 25, th(60), 0.04, "rise at 60 mm");
  near(r.parts.find((p) => p.ref === "U1").board_c - 25, th(0.5), 0.04, "rise under the heater");
  // every watt put in leaves through the two faces
  near(r.heat.to_air_top_w + r.heat.to_air_bottom_w, 0.1, 0.005, "energy balance");
  assert.strictEqual(r.max.at[0] < 2, true, "the hottest place is at the heated end");
  assert(r.hotspots.length >= 1 && r.hotspots[0].near === "U1", "the hotspot is the heater's");
  assert(F.thermalMapSvg(r, "F.Cu", { outline: F.edgeLines(ctxOf(text)) }).includes("°C"));
});

test("thermal: in still air the convection and radiation follow the surface's temperature, and the heat still balances", () => {
  const nets = ["GND"];
  const text = board(nets, edge(40, 40) + fill(nets, "GND", "F.Cu", rectPts(0, 0, 40, 40)) + fill(nets, "GND", "B.Cu", rectPts(0, 0, 40, 40)) +
    part("U1", "Chip", [20, 20], smd(nets, "1", [0, 0], [3, 3], "GND")));
  const lo = F.thermal(ctxOf(text), { powers: { U1: 0.2 } }), hi = F.thermal(ctxOf(text), { powers: { U1: 2 } });
  assert(hi.air.h_top > lo.air.h_top, `a hotter board loses heat faster: ${hi.air.h_top} against ${lo.air.h_top}`);
  assert(lo.air.h_top > lo.air.h_bottom, "the top face convects more than the bottom");
  near(hi.heat.to_air_top_w + hi.heat.to_air_bottom_w, 2, 0.01, "energy balance");
  // a 1.6 m2 K/W-ish plate: the mean rise is the power over (h A), so 10 x the power is less than 10 x the rise
  assert(hi.max.c - 25 < 10 * (lo.max.c - 25), "the air carries more at higher temperature");
  const blown = F.thermal(ctxOf(text), { powers: { U1: 2 }, airflow_ms: 2 });
  assert(blown.max.c < hi.max.c - 3, `air blown over it cools it: ${blown.max.c} against ${hi.max.c}`);
});

// ---------------------------------------------------------------- coupled with the DC drop
test("thermal: a rail's copper heats as I^2 R, the regulator as (Vin - Vout) I, and the hot copper drops more", () => {
  const nets = ["+5V", "+3V3", "GND"];
  const text = board(nets, edge(60, 20) +
    part("U2", "AMS1117-3.3", [5, 10], smd(nets, "3", [0, 0], [1, 1], "+3V3", "VOUT") + smd(nets, "1", [0, 2], [1, 1], "+5V", "VIN") + smd(nets, "2", [0, -2], [1, 1], "GND", "GND")) +
    part("U1", "MCU", [55, 10], smd(nets, "1", [0, 0], [1, 1], "+3V3", "VDD")) +
    track(nets, "+3V3", "F.Cu", [5, 10], [55, 10], 0.15));
  const r = F.thermal(ctxOf(text), { rails: { "+3V3": 1 }, cell: 0.25 });
  const u2 = r.parts.find((p) => p.ref === "U2"); assert(u2, "the regulator is listed");
  assert.strictEqual(u2.power_from, "regulator"); near(u2.watts, 1.7, 1e-3, "LDO power");
  const rail = r.rails[0]; assert.strictEqual(rail.net, "+3V3");
  near(r.heat.copper_w, rail.power_mw / 1000, 0.01, "the copper's heat is the rail's I^2 R");
  assert(rail.drop_mv > rail.drop_mv_cold, `the hot track drops more: ${rail.drop_mv} against ${rail.drop_mv_cold}`);
  assert(rail.copper_max_c > 30, `the track is warm: ${rail.copper_max_c}`);
  // the drop rises with the resistance, no more than the hottest copper's resistance would make it
  assert(rail.drop_mv / rail.drop_mv_cold <= rhoCu(rail.copper_max_c) / rhoCu(25) + 1e-3, "no more than the hottest copper's rho");
  assert(r.coupling.settled, "the coupling settles");
  const cold = F.thermal(ctxOf(text), { rails: { "+3V3": 1 }, cell: 0.25, couple: false });
  assert(Math.abs(cold.rails[0].drop_mv - cold.rails[0].drop_mv_cold) < 1e-6, "uncoupled, the drop is the cold one");
  assert(r.findings.some((f) => f.rule === "thermal.rail"), "the hotter drop is reported");
});

// ---------------------------------------------------------------- the parts' fields
test("thermal: a part's Power and Max Temp fields set its heat and its limit; theta_jb gives the junction", () => {
  const nets = ["GND"];
  const text = board(nets, edge(20, 20) + part("U1", "Driver", [10, 10], smd(nets, "1", [0, 0], [2, 2], "GND"), [prop("Power", "750mW"), prop("Max Temp", "-40~+50°C")]));
  const r = F.thermal(ctxOf(text), {});
  const p = r.parts.find((x) => x.ref === "U1"); assert(p);
  assert.strictEqual(p.power_from, "field"); near(p.watts, 0.75, 1e-6, "power from the field"); assert.strictEqual(p.max_c, 50);
  assert(p.over && !r.ok && r.findings.some((f) => f.rule === "thermal.part" && f.level === "error"), "over its 50 C limit");
  const j = F.thermal(ctxOf(text), { theta_jb: { U1: 20 }, limits: { U1: 2000 } }).parts.find((x) => x.ref === "U1");
  near(j.junction_c - j.board_c, 0.75 * 20, 1e-3, "junction = board + P theta_jb"); assert(!j.over);
  assert.strictEqual(F.thermal(ctxOf(text), { powers: { U1: 0.1 } }).parts[0].power_from, "given");
});

test("thermal: nothing to heat the board is said, not solved as a cold board", () => {
  const nets = ["GND"];
  const text = board(nets, edge(20, 20) + part("U1", "Chip", [10, 10], smd(nets, "1", [0, 0], [2, 2], "GND")));
  assert.throws(() => F.thermal(ctxOf(text), {}), /Nothing heats the board/);
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
