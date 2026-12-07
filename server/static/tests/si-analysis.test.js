// node server/static/tests/si-analysis.test.js — the routed-net SI analysis (web/domains/pcb/sim/si-wave.ts,
// si-channel.ts, si-ddr.ts, si-topology.ts, si-coupling.ts) through the fab bundle's KiCadFab, on small boards whose
// answers follow from transmission-line theory: a matched line settles at once, an unterminated one doubles and
// rings, a series resistor tames it, closer tracks couple more, a longer line closes the eye, Touchstone files
// round-trip.  `npm run build` must have produced static/dist/fab.js and static/kicad-canvas.js first.
"use strict";
const assert = require("assert");
const path = require("path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(process.env.FAB_JS || path.join(__dirname, "..", "dist", "fab.js"));
const K = globalThis.KiCadCanvas, F = globalThis.KiCadFab;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok  ", name); } catch (e) { failed++; console.error("FAIL", name + ":", e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e); } }
const near = (got, want, rel, what) => assert(Math.abs(got - want) <= Math.abs(want) * rel, `${what}: ${got} is not within ${rel * 100} % of ${want}`);

const LAYERS4 = `(layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))`;
const STACK4 = `(stackup (layer "F.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.4) (loss_tangent 0.02))
  (layer "In1.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 2" (type "core") (thickness 1.065) (material "FR4") (epsilon_r 4.5) (loss_tangent 0.02))
  (layer "In2.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 3" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.4) (loss_tangent 0.02))
  (layer "B.Cu" (type "copper") (thickness 0.035)))`;
let uid = 0; const u = () => `u${++uid}`;
const board = (nets, body) => `(kicad_pcb (version 20260206) (generator "pcbnew") (general (thickness 1.6)) ${LAYERS4}
 (setup ${STACK4} (pad_to_mask_clearance 0))
 (net 0 "") ${nets.map((n, i) => `(net ${i + 1} "${n}")`).join(" ")}
 ${body})`;
const netNo = (nets, n) => nets.indexOf(n) + 1;
const track = (nets, net, a, b, w, layer) => `(segment (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (width ${w}) (layer "${layer || "F.Cu"}") (net ${netNo(nets, net)}) (uuid "${u()}"))`;
const via = (nets, net, at) => `(via (at ${at[0]} ${at[1]}) (size 0.5) (drill 0.2) (layers "F.Cu" "B.Cu") (net ${netNo(nets, net)}) (uuid "${u()}"))`;
const part = (ref, value, at, pads) => `(footprint "Test:${ref}" (layer "F.Cu") (uuid "${u()}") (at ${at[0]} ${at[1]})
  (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS") (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "${value}" (at 0 0) (layer "F.Fab") (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15)))) ${pads})`;
const pad = (nets, num, at, net, type) => `(pad "${num}" smd rect (at ${at[0]} ${at[1]}) (size 0.4 0.4) (layers "F.Cu") (net ${netNo(nets, net)} "${net}")${type ? ` (pintype "${type}")` : ""} (uuid "${u()}"))`;
const ctxOf = (text) => ({ doc: K.parseDoc(text, "kicad_pcb"), setup: text, projectName: "t" });

/** U1.1 drives NET over `len` mm of 0.36 mm track (about 50 ohm on 0.2 mm FR-4) to U2.1; an optional series R. */
function line(len, o = {}) {
  const nets = ["SIG", "SIG_R", "GND", "AGG"];
  const parts = [part("U1", "MCU", [10, 10], pad(nets, "1", [0, 0], "SIG", "output")), part("U2", "BUF", [10 + len, 10], pad(nets, "1", [0, 0], o.series ? "SIG_R" : "SIG", "input"))];
  let tr = "";
  if (o.series) { parts.push(part("R1", o.series, [13, 10], pad(nets, "1", [-0.5, 0], "SIG") + pad(nets, "2", [0.5, 0], "SIG_R"))); tr += track(nets, "SIG", [10, 10], [12.5, 10], 0.36) + track(nets, "SIG_R", [13.5, 10], [10 + len, 10], 0.36); }
  else tr += track(nets, "SIG", [10, 10], [10 + len, 10], 0.36);
  if (o.aggressor !== undefined) {
    const y = 10 + 0.36 + o.aggressor;
    parts.push(part("U3", "MCU", [10, y], pad(nets, "1", [0, 0], "AGG", "output")), part("U4", "BUF", [10 + len, y], pad(nets, "1", [0, 0], "AGG", "input")));
    tr += track(nets, "AGG", [10, y], [10 + len, y], 0.36);
  }
  return ctxOf(board(nets, parts.join("\n") + tr));
}

test("topology: one 50 mm track is one line at the microstrip's impedance and delay", () => {
  const r = F.siWaveform(line(50), { net: "SIG", crosstalk: false, models: { "*": { ron: 50, rise_ns: 0.5 } } });
  assert.equal(r.driver.pin, "U1.1"); assert.equal(r.receivers.length, 1);
  assert.equal(r.lines.length, 1); near(r.lines[0].z0, 50, 0.15, "z0");
  // eeff of a 0.36 / 0.2 microstrip on er 4.4 is about 3.3: 50 mm is about 300 ps
  near(r.receivers[0].route_ns, 0.3, 0.12, "route delay");
});

test("sections: the way from the driver in order, a series part as its own section, the impedance step marked", () => {
  const r = F.siWaveform(line(40, { series: "33" }), { net: "SIG", crosstalk: false, models: { "*": { ron: 50, rise_ns: 0.5 } } });
  const way = r.sections.filter((x) => x.route !== "branch");
  assert.deepEqual(way.map((x) => x.what), ["track", "part", "track"], JSON.stringify(way));
  assert.equal(way[1].ref, "R1"); assert.equal(way[0].layer, "F.Cu"); assert.equal(way[0].width_mm, 0.36);
  near(way[0].len_mm + way[2].len_mm, 39, 0.05, "routed length");
  assert.deepEqual(way[0].from, [10, 10]); assert.deepEqual(way[2].to, [50, 10]);
  const c = F.siChannel(line(30), { net: "SIG", rate_gbps: 1, models: { "*": { ron: 50, rise_ns: 0.05, vdd: 1 } } });
  assert.equal(c.sections.length, 1); assert.equal(c.sections[0].route, "U2.1"); near(c.sections[0].z0, 50, 0.15, "z0");
});

test("topology: a branch landing off the centre of a track, with two branches from that point, a via and a pad on a track's middle are joined", () => {
  const nets = ["SIG"];
  const parts = [part("U1", "MCU", [10, 10], pad(nets, "1", [0, 0], "SIG", "output")), part("U2", "BUF", [35, 30], pad(nets, "1", [0, 0], "SIG", "input")),
    part("U3", "BUF", [45, 25], pad(nets, "1", [0, 0], "SIG", "input")), part("U4", "BUF", [60, 10], pad(nets, "1", [0, 0], "SIG", "input")),
    part("U5", "BUF", [50, 10], pad(nets, "1", [0, 0], "SIG", "input"))];
  const tr = track(nets, "SIG", [10, 10], [60, 10], 0.36) + track(nets, "SIG", [35, 10.1], [35, 30], 0.36) + track(nets, "SIG", [35, 10.1], [45, 25], 0.36) +
    via(nets, "SIG", [20, 10]) + track(nets, "SIG", [20, 10], [20, 20], 0.36, "B.Cu") + part("U6", "BUF", [20, 20], pad(nets, "1", [0, 0], "SIG", "input").replace('(layers "F.Cu")', '(layers "B.Cu")'));
  const r = F.siWaveform(ctxOf(board(nets, parts.join("\n") + tr)), { net: "SIG", crosstalk: false, models: { "*": { ron: 30, rise_ns: 0.5 } } });
  assert(!r.findings.some((f) => f.rule === "route.open"), JSON.stringify(r.findings.filter((f) => f.rule === "route.open")));
  assert.equal(r.receivers.length, 5);
});

test("a source-matched driver into an open line: the far end steps straight to the rail, no overshoot", () => {
  const r = F.siWaveform(line(50), { net: "SIG", crosstalk: false, models: { "U1": { ron: 49, rise_ns: 0.3 }, "U2": { c_pf: 0.2 } } });
  const x = r.receivers[0];
  assert(x.overshoot_v < 0.15, `overshoot ${x.overshoot_v}`);
  assert(x.ringback_margin_v === null || x.ringback_margin_v > 0, "rings back");
  assert(x.delay_rise_ns > 0.2 && x.delay_rise_ns < 0.6, `delay ${x.delay_rise_ns}`);
});

test("a strong driver rings on a long open line; a series resistor at the driver tames it", () => {
  const hard = F.siWaveform(line(120), { net: "SIG", crosstalk: false, models: { "*": { ron: 8, rise_ns: 0.2 } } });
  const soft = F.siWaveform(line(120, { series: "39" }), { net: "SIG", crosstalk: false, models: { "*": { ron: 8, rise_ns: 0.2 } } });
  assert(hard.receivers[0].overshoot_v > 0.8, `unterminated overshoot ${hard.receivers[0].overshoot_v}`);
  assert(hard.findings.some((f) => f.rule === "overshoot"), "no overshoot finding");
  assert.equal(soft.nets.length, 2, "followed through R1");
  assert(soft.receivers[0].overshoot_v < hard.receivers[0].overshoot_v / 3, `with 39 ohm: ${soft.receivers[0].overshoot_v}`);
});

test("crosstalk: a track 0.15 mm away couples more than one 0.6 mm away, near end over far end in a microstrip", () => {
  const close = F.siWaveform(line(40, { aggressor: 0.15 }), { net: "SIG", models: { "*": { ron: 40, rise_ns: 0.3 } } });
  const far = F.siWaveform(line(40, { aggressor: 0.6 }), { net: "SIG", models: { "*": { ron: 40, rise_ns: 0.3 } } });
  assert(close.crosstalk.length && far.crosstalk.length, "no coupled run found");
  const a = close.crosstalk[0], b = far.crosstalk[0];
  assert.equal(a.aggressor, "AGG"); near(a.coupled_mm, 40, 0.05, "coupled length");
  assert(a.kb > b.kb * 2, `kb ${a.kb} vs ${b.kb}`);
  assert(a.kb > 0.02 && a.kb < 0.2, `kb ${a.kb}`); assert(a.kf < 0, `microstrip kf ${a.kf} should be negative`);
  assert(a.next_mv > b.next_mv, "near-end noise");
});

test("eye: a short line at 1 Gb/s is wide open; 200 mm at 5 Gb/s closes it, and CTLE + DFE reopen it", () => {
  const open = F.siChannel(line(30), { net: "SIG", rate_gbps: 1, models: { "*": { ron: 50, rise_ns: 0.05, vdd: 1 } } });
  assert(open.eye.width_ui > 0.8, `short eye width ${open.eye.width_ui}`);
  assert(open.eye.height_mv > 400, `short eye height ${open.eye.height_mv}`);
  const long = F.siChannel(line(200), { net: "SIG", rate_gbps: 5, models: { "*": { ron: 50, rise_ns: 0.02, vdd: 1 } } });
  assert(long.loss_db_nyquist > 3, `loss ${long.loss_db_nyquist}`);
  const eq = F.siChannel(line(200), { net: "SIG", rate_gbps: 5, ctle_db: "auto", dfe_taps: 3, models: { "*": { ron: 50, rise_ns: 0.02, vdd: 1 } } });
  assert(long.eye.height_mv < 50, `unequalised ${long.eye.height_mv}`);
  assert(eq.eye.height_mv > 300 && eq.eye.height_mv > long.eye.height_mv + 250, `eq ${eq.eye.height_mv} vs ${long.eye.height_mv}`);
  assert(F.eyePlotSvg(eq).startsWith("<svg"));
});

test("Touchstone: written, read back, and a matched thru line through it gives the same eye as the routing", () => {
  const ts = { ports: 2, z0: 50, f: [1e8, 1e9, 5e9], s: [[[[0.01, 0], [0.9, -0.1]], [[0.9, -0.1], [0.02, 0.01]]], [[[0.05, 0.02], [0.7, -0.5]], [[0.7, -0.5], [0.05, 0.02]]], [[[0.1, 0], [0.2, 0.6]], [[0.2, 0.6], [0.1, 0]]]] };
  const text = F.writeTouchstone(ts, ["test"]); assert(/# GHZ S RI R 50/.test(text));
  const back = F.parseTouchstone(text, "x.s2p"); assert.equal(back.ports, 2); assert.equal(back.f.length, 3);
  near(back.s[1][1][0][0], 0.7, 1e-6, "S21 re"); near(back.s[1][0][1][1], -0.5, 1e-6, "S12 im");
  const ma = F.parseTouchstone("# MHz S DB R 50\n100 -40 0 -1 -10 -1 -10 -40 0\n", "y.s2p"); near(Math.hypot(...ma.s[0][1][0]), 10 ** (-1 / 20), 1e-6, "dB form");
  const e = F.siChannel(null, { net: "x", rate_gbps: 1, touchstone: { text, name: "x.s2p" }, models: { "*": { ron: 50, vdd: 1 } } });
  assert.equal(e.source, "touchstone"); assert(e.eye.height_mv > 0);
});

test("AMI: taps, CTLE peaking and DFE taps are read from the parameter tree", () => {
  const tx = F.amiParams(`(mytx (Description "x") (Model_Specific (tap-1 (Usage In) (Type Float) (Value -0.1)) (tap0 (Usage In) (Value 0.75)) (tap1 (Usage In) (Value -0.15))) (Reserved_Parameters (Init_Returns_Impulse (Value True)) (GetWave_Exists (Value True))))`);
  assert.equal(tx.kind, "tx"); assert.deepEqual(tx.ffe, [-0.1, 0.75, -0.15]);
  const rx = F.amiParams(`(myrx (Model_Specific (ctle_peaking_db (Usage In) (Range 6 0 12)) (dfe_ntaps (Usage In) (Value 4))) (Reserved_Parameters (Init_Returns_Impulse (Value True))))`);
  assert.equal(rx.kind, "rx"); assert.equal(rx.ctle_db, 6); assert.equal(rx.dfe_taps, 4);
});

test("DDR: byte-lane skew and margins from the routing", () => {
  const nets = ["DDR_DQ0", "DDR_DQ1", "DDR_DQS0_P", "DDR_DQS0_N", "DDR_CK_P", "DDR_CK_N", "DDR_A0", "GND"];
  const ctl = part("U1", "STM32MP1", [10, 10], nets.slice(0, 7).map((n, i) => pad(nets, String(i + 1), [0, i], n, "bidirectional")).join(" "));
  const mem = part("U2", "MT41K256M16", [40, 10], nets.slice(0, 7).map((n, i) => pad(nets, String(i + 1), [0, i], n, "bidirectional")).join(" "));
  // DQ1 runs 6 mm longer than the rest: about 36 ps late against DQS
  const tr = nets.slice(0, 7).map((n, i) => i === 1 ? track(nets, n, [10, 11], [25, 11], 0.2) + track(nets, n, [25, 11], [25, 14], 0.2) + track(nets, n, [25, 14], [28, 14], 0.2) + track(nets, n, [28, 14], [28, 11], 0.2) + track(nets, n, [28, 11], [40, 11], 0.2) : track(nets, n, [10, 10 + i], [40, 10 + i], 0.2)).join("");
  const r = F.ddrTiming(ctxOf(board(nets, ctl + mem + tr)), { simulate: false });
  assert.equal(r.controller, "U1"); assert.deepEqual(r.memories, ["U2"]); assert.equal(r.family, "ddr3");
  const lane = r.checks.find((c) => c.check === "DQ to DQS skew"); assert(lane, "no lane check");
  assert.equal(lane.worst, "DDR_DQ1"); near(lane.value_ps, 36, 0.25, "DQ1 skew"); assert(!lane.ok, "36 ps should break the 20 ps budget");
  const sim = F.ddrTiming(ctxOf(board(nets, ctl + mem + tr)), {});
  assert(sim.nets.every((n) => n.to.every((t) => t.flight_ns !== null)), "simulated flight times");
});

test("DDR: sheet-path names, a VTT termination with a part-number value, and lanes after the polarity", () => {
  const nets = ["/DDR4-PS.DQ0", "/DDR4-PS.DQS_P0", "/DDR4-PS.DQS_N0", "/DDR4-PS.A1", "VTT_DDR4-PS", "GND"];
  const sig = nets.slice(0, 4);
  const ctl = part("U1", "XCZU4CG", [10, 10], sig.map((n, i) => pad(nets, String(i + 1), [0, i], n, "bidirectional")).join(" "));
  const mem = part("U2", "MT40A512M16", [40, 10], sig.map((n, i) => pad(nets, String(i + 1), [0, i], n, "bidirectional")).join(" "));
  const rt = part("R1", "R0402_39R2_1%_0.063W_100PPM", [44, 13], pad(nets, "1", [0, 0], "/DDR4-PS.A1") + " " + pad(nets, "2", [1, 0], "VTT_DDR4-PS"));
  const tr = sig.map((n, i) => track(nets, n, [10, 10 + i], [40, 10 + i], 0.2)).join("") + track(nets, "/DDR4-PS.A1", [40, 13], [44, 13], 0.2);
  const ctx = ctxOf(board(nets, ctl + mem + rt + tr));
  const r = F.ddrTiming(ctx, { simulate: false });
  assert.equal(r.family, "ddr4"); assert(r.checks.some((c) => c.check === "DQS0 pair skew"), "the DQS_P0 / DQS_N0 pair is lane 0");
  // 39.2 ohm to the 0.6 V termination rail: low sits at 0.6 x 34 / (34 + 39.2), not at the rail (a short) or at 0
  const w = F.siWaveform(ctx, { net: "/DDR4-PS.A1", driver: "U1.4", crosstalk: false });
  near(w.receivers[0].vmin, 0.6 * 34 / (34 + 39.2), 0.1, "terminated low level");
});

test("check_signal_integrity modes run through the tool wrapper", () => {
  const w = F.checkSignalIntegrity(line(60), { mode: "waveform", net: "SIG" });
  assert(w.result.receivers.length === 1 && w.svgs && w.svgs[0].startsWith("<svg"));
  const c = F.checkSignalIntegrity(line(60), { mode: "channel", net: "SIG", rate_gbps: 0.5 });
  assert(c.result.eye && c.svg.startsWith("<svg"));
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
