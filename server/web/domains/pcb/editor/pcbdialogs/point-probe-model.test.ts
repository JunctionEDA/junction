// pcbdialogs/point-probe-model.test.ts — the Point Analysis pane's model against a hand-written engine answer: the
// request, the grouped and formatted rows ("~" for estimates, the source in the tooltip), the header, the profile
// plot's series and 1-2-5 ticks, the deltas between two pinned probes and the hover readout.
// Run by `npm run test:pointprobe` (bundled for node by esbuild).
import { answerError, deltas, displayRow, formatNumber, groupRows, headerOf, hoverText, plotModel, pointAlong, probeRequest, seriesAt, ticks, type ProbeAnswer } from "./point-probe-model";

declare const process: { exit(code: number): void };
let passed = 0, failed = 0;
function test(name: string, fn: () => void): void { try { fn(); passed++; } catch (e) { failed++; console.error("FAIL", name + ":", (e as Error).message); } }
function ok(cond: unknown, msg: string): void { if (!cond) throw new Error(msg); }
function eq<T>(a: T, b: T, msg: string): void { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

const A: ProbeAnswer = {
  ok: true,
  at: { x: 12.5, y: 30.25, layer: "F.Cu" },
  item: { type: "pad", uuid: "u-1", net: "+3V3", ref: "U1", pad: "3" },
  net: { name: "+3V3", class: "supply", volts: 3.3 },
  values: [
    { group: "dc", name: "Voltage", value: 3.2871, unit: "V", from: "computed", estimated: false },
    { group: "where", name: "Width", value: 0.25, unit: "mm", from: "computed", estimated: false },
    { group: "dc", name: "current", value: 0.5, unit: "A", from: "datasheet p.4", estimated: true, note: "U3 supply current at 3.3 V" },
    { group: "stackup", name: "Copper", value: 35, unit: "um", from: "stackup", estimated: false },
    { group: "thermal", name: "Temperature", value: 31.04, unit: "C", from: "computed", estimated: false },
    { group: "line", name: "Z0", value: 50.123, unit: "ohm", from: "computed", estimated: false },
    { group: "stackup", name: "Assumed Er", value: 4.5, unit: "", from: "assumed", estimated: true },
    { group: "dc", name: "Over limit", value: false, from: "computed" },
  ],
  profile: { s_mm: [0, 5, 10, 20], probe_s_mm: 10, series: [{ name: "V", unit: "V", values: [3.3, 3.295, 3.29, 3.28] }, { name: "I", unit: "A", values: [0.5, 0.5, 0.5, 0.2] }, { name: "X", values: [null, null, null, null] }], path: [[0, 0], [10, 0]] },
};
const B: ProbeAnswer = { ok: true, values: [
  { group: "dc", name: "Voltage", value: 3.2571, unit: "V" },
  { group: "thermal", name: "Temperature", value: 35.04, unit: "C" },
  { group: "line", name: "Z0", value: 50.123, unit: "mohm" },   // a different unit: not compared
  { group: "where", name: "Width", value: 0.5, unit: "mm" },     // positions are not compared
] };

test("request", () => {
  eq(probeRequest({ x: 1.234567, y: 2, layer: "B.Cu" }), { kind: "point_probe", x: 1.2346, y: 2, profile: true, layer: "B.Cu" }, "minimal");
  const r = probeRequest({ x: 0, y: 0, item: "abc", net: "GND", current: 2, analyses: ["dc"] });
  eq([r.item, r.net, r.current, r.analyses], ["abc", "GND", 2, ["dc"]], "all keys");
  ok(!("current" in probeRequest({ x: 0, y: 0, current: 0 })), "a zero current is left out");
});
test("errors", () => {
  ok(answerError(null), "null answer"); eq(answerError({ error: "no copper" }), "no copper", "engine error"); ok(answerError({ ok: false }), "ok false"); eq(answerError(A), null, "good answer");
});
test("numbers", () => {
  eq([formatNumber(3.2871), formatNumber(0.5), formatNumber(1234.6), formatNumber(0.000123456), formatNumber(0), formatNumber(-12.04)], ["3.29", "0.5", "1235", "0.000123", "0", "-12"], "three significant figures");
});
test("rows and groups", () => {
  const g = groupRows(A.values);
  eq(g.map((x) => x.title), ["Where", "Stackup here", "Line", "DC", "Thermal"], "group order");
  const dc = g.find((x) => x.group === "dc")!.rows;
  eq(dc.map((r) => r.name), ["Voltage", "Current", "Over limit"], "rows keep the answer's order");
  eq(dc[1].value, "~0.5", "an estimate starts with ~"); eq(dc[1].source, "datasheet p.4", "source"); ok(dc[1].tip.includes("Estimated: datasheet p.4") && dc[1].tip.includes("U3 supply"), "tooltip");
  eq(dc[2].value, "no", "booleans"); eq(displayRow({ group: "x", name: "n", value: "microstrip" }).source, "computed", "default source");
  eq(groupRows([{ group: "extra", name: "a", value: 1 }])[0].title, "Extra", "unknown group titled");
  eq(groupRows([{ group: "dc", name: "drop", value: 1 }])[0].rows[0].name, "Drop", "engine names start with a capital");
});
test("header", () => {
  eq(headerOf(A), { item: "Pad U1.3", net: "+3V3", layer: "F.Cu", at: "12.5, 30.25 mm" }, "pad header");
  eq(headerOf({ ok: true }, { x: 1, y: 2, layer: "In1.Cu" }).item, "Board", "bare board");
});
test("ticks", () => {
  const t = ticks(0.13, 0.87, 4);
  eq(t.ticks, [0, 0.2, 0.4, 0.6, 0.8, 1], "1-2-5 step"); eq([t.min, t.max], [0, 1], "widened range");
  ok(ticks(5, 5).ticks.length >= 2, "a flat series still gets an axis");
});
test("plot model", () => {
  const m = plotModel(A.profile)!;
  ok(m, "model"); eq(m.series.map((s) => s.name), ["V", "I"], "empty series dropped"); eq(m.probe, 10, "cursor");
  ok(m.series[0].colour !== m.series[1].colour, "one colour per quantity");
  ok(Math.abs(seriesAt(m.series[0], 15)! - 3.285) < 1e-9, "interpolated value");
  eq(plotModel({ s_mm: [0], series: [] }), null, "nothing to draw");
});
test("point along the path", () => {
  eq(pointAlong([[0, 0], [10, 0], [10, 10]], [0, 40], 30), [10, 5], "three quarters of the way");
  eq(pointAlong([[0, 0]], [0, 1], 0), null, "no path");
});
test("deltas", () => {
  const d = deltas(A.values, B.values);
  eq(d.map((x) => [x.name, x.delta]), [["Voltage", "-0.03"], ["Temperature", "+4"]], "shared numeric rows, B - A");
});
test("hover readout", () => {
  eq(hoverText(A), "+3V3  3.29 V  ~0.5 A  31 C  50.1 ohm", "net, V, I, T, Z0");
});

console.log(`point-probe-model: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
