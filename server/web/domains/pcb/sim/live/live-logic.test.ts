// live-logic.test.ts — the Simulate pane's pure logic (live-logic.ts): `npm run test:sim-live`.
import {
  addProbe, arrowWidth, commandOf, defaultForm, distToSegment, estimateNote, fftCommands, flowDirection, formFromDirective, formatReading,
  nearestIndex, nextColor, probeNet, stateLines, stateReads, stateValue, unmodelled, pinCurrents, pinSignal, readAt, sampleIndices, scaleOf, signalAt, traceValues, type ItemPins, type Probe,
} from "./live-logic";
import type { RawPlot } from "../sim-logic";

declare const process: { exit(code: number): void };
let fails = 0;
const check = (what: string, ok: boolean, info?: unknown) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : ` ${JSON.stringify(info)}`}`); if (!ok) fails++; };
const near = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(b));
const vec = (name: string, re: number[], im?: number[]) => ({ name, type: "voltage", re: Float64Array.from(re), im: im ? Float64Array.from(im) : null });

// ---- the analysis strip
{
  const f = defaultForm();
  check("OP is .op", commandOf(f) === ".op");
  f.type = "TRAN"; f.tran = { step: "1u", stop: "2m" };
  check("a transient's command", commandOf(f) === ".tran 1u 2m", commandOf(f));
  f.type = "DC"; f.dc = { source: "", start: "0", stop: "5", incr: "0.1" };
  check("a DC sweep needs a source", typeof commandOf(f) === "object");
  f.dc.source = "V1";
  check("a DC sweep's command", commandOf(f) === ".dc V1 0 5 100m", commandOf(f));
  f.type = "AC";
  check("an AC command", /^\.ac dec 10 10 1(Meg|M)/i.test(String(commandOf(f))), commandOf(f));
  f.type = "NOISE";
  check("noise needs its nets", typeof commandOf(f) === "object");
  const g = formFromDirective(".tran 10u 5m");
  check("the schematic's directive fills the form", g.type === "TRAN" && g.tran.step === "10u" && g.tran.stop === "5m", g);
  const d = formFromDirective(".dc V2 0 3.3 0.01");
  check("a DC directive fills the DC form", d.type === "DC" && d.dc.source === "V2" && d.dc.stop === "3.3", d);
  check("FFT takes every net but ground", JSON.stringify(fftCommands(["0", "out", "GND", "in"])) === JSON.stringify(["linearize v(out) v(in)", "fft v(out) v(in)"]), fftCommands(["0", "out", "GND", "in"]));
}

// ---- values at the cursor
{
  const tran: RawPlot = { title: "", plotname: "Transient", complex: false, vectors: [vec("time", [0, 1, 2, 3]), vec("v(out)", [0, 10, 20, 30]), vec("i(r1)", [0, -1e-3, -2e-3, -3e-3])] };
  check("the scale of a transient", scaleOf(tran)!.length === 4);
  check("the nearest sample", nearestIndex([0, 1, 2, 3], 1.4) === 1 && nearestIndex([0, 1, 2, 3], 1.6) === 2 && nearestIndex([0, 1, 2, 3], 9) === 3);
  check("a value between samples is interpolated", near(signalAt(tran, "V(out)", 1.5)!.value, 15), signalAt(tran, "V(out)", 1.5));
  check("a current by its signal name", near(signalAt(tran, "I(R1)", 2)!.value, -2e-3));
  check("a missing vector reads null", signalAt(tran, "V(nope)", 1) === null);
  const op: RawPlot = { title: "", plotname: "Operating Point", complex: false, vectors: [vec("v(out)", [3.3]), vec("i(v1)", [-0.01])] };
  check("an operating point has no scale", scaleOf(op) === null && near(signalAt(op, "V(out)", null)!.value, 3.3));
  const ac = vec("v(out)", [1, 0], [0, 1]);
  const r = readAt(ac, Float64Array.from([10, 100]), 90)!;
  check("an AC value is a magnitude and phase at the nearest frequency", near(r.value, 1) && near(r.phase!, 90), r);
  check("an AC trace is in dB", near(traceValues(vec("v(x)", [10], [0]))[0], 20));
}

// ---- pin currents for the wire-current solver
{
  const items: ItemPins[] = [
    { ref: "R1", name: "R1", currents: ["I(R1)"], pins: [{ symbolPin: "1", modelPin: "1" }, { symbolPin: "2", modelPin: "2" }] },
    { ref: "Q1", name: "Q1", currents: ["I(Q1:c)", "I(Q1:b)", "I(Q1:e)"], pins: [{ symbolPin: "3", modelPin: "c" }, { symbolPin: "1", modelPin: "b" }, { symbolPin: "2", modelPin: "e" }] },
    { ref: "J1", name: "J1", currents: [], pins: [] },
  ];
  const vals: Record<string, number> = { "I(R1)": 2e-3, "I(Q1:c)": 1e-3, "I(Q1:b)": 1e-5, "I(Q1:e)": -1.01e-3 };
  const pc = pinCurrents(items, (s) => (s in vals ? { value: vals[s] } : null));
  check("a two-pin part's current goes in at pin 1 and out at pin 2", pc["R1:1"] === 2e-3 && pc["R1:2"] === -2e-3, pc);
  check("a transistor's pins take their own currents", pc["Q1:3"] === 1e-3 && pc["Q1:1"] === 1e-5 && pc["Q1:2"] === -1.01e-3, pc);
  check("a part without currents gives none", !Object.keys(pc).some((k) => k.startsWith("J1")));
  check("the second pin of a resistor reads its current negated", JSON.stringify(pinSignal(items[0], "2")) === JSON.stringify({ signal: "I(R1)", sign: -1 }));
  check("a transistor's base pin", pinSignal(items[1], "1")!.signal === "I(Q1:b)");
  check("a part with no device and no model pins is unmodelled", JSON.stringify(unmodelled([{ ref: "D1", name: "D1", currents: ["I(D1)"], pins: [], device: "" }, { ...items[0], device: "R" } as never])) === JSON.stringify(["D1"]));
  check("a part without currents has no pin signal", pinSignal(items[2], "1") === null && pinSignal(undefined, "1") === null);
}

// ---- probes and readouts
{
  let list: Probe[] = [];
  list = addProbe(list, { signal: "V(out)", label: "V(out)", kind: "V", color: "#E41A1C" }).list;
  const again = addProbe(list, { signal: "v(OUT)", label: "V(out)", kind: "V", color: "#377EB8" });
  check("a probe is added once", !again.added && again.list.length === 1);
  check("the next colour is one not used", nextColor(["#E41A1C"], ["#E41A1C", "#377EB8"]) === "#377EB8");
  check("a reading with its unit", formatReading({ value: 3.3 }, "V") === "3.30V", formatReading({ value: 3.3 }, "V"));
  check("a milliamp reading", formatReading({ value: 1.234e-3 }, "A") === "1.23mA", formatReading({ value: 1.234e-3 }, "A"));
  check("an estimated value is marked ~", formatReading({ value: 0.02 }, "A", true).startsWith("~"));
  check("no reading is --", formatReading(null, "V") === "--");
  check("an AC reading carries its phase", /∠-45\.0°$/.test(formatReading({ value: 1, phase: -45 }, "V")));
  check("the estimate's source", estimateNote("datasheet p.4") === "estimated from datasheet p.4" && estimateNote("typical") === "estimated from typical values" && estimateNote("") === "estimated from typical values");
}

// ---- current arrows
{
  check("the largest current is the thickest", arrowWidth(1, 1) === 3 && arrowWidth(0, 1) === 0.75 && arrowWidth(0.5, 0) === 0.75);
  const d = flowDirection({ start: [0, 0], end: [10, 0], current: -1e-3, dir: 1 })!;
  check("a negative current flows end to start", d[0] === -1 && d[1] === 0, d);
  const e = flowDirection({ start: [0, 0], end: [0, 5], current: 2e-3, dir: -1 })!;
  check("dir -1 turns it round", e[1] === -1, e);
  check("no current, no arrow", flowDirection({ start: [0, 0], end: [1, 0], current: 0, dir: 1 }) === null);
  check("distance to a segment", near(distToSegment([5, 3], [0, 0], [10, 0]), 3) && near(distToSegment([-4, 3], [0, 0], [10, 0]), 5));
  const s = sampleIndices(1000, 5);
  check("samples spread over the run", s[0] === 0 && s[s.length - 1] === 999 && s.length === 5, s);
  check("short runs keep every sample", sampleIndices(3, 200).length === 3);
}

// ---- a net's states as the readout writes them (the engine's net_states answer)
{
  const st = (o: Record<string, unknown>) => ({ name: "", kind: "pulled", voltage: null, estimated: false, source: "values", readings: [], conditions: [], currents: [], ...o }) as Parameters<typeof stateValue>[0];
  check("a state's voltage", /^3\.30? ?V$/.test(stateValue(st({ voltage: 3.3 }))), stateValue(st({ voltage: 3.3 })));
  check("an estimated state starts with ~", stateValue(st({ voltage: 0.0347, estimated: true })).startsWith("~"));
  check("a floating state says so", stateValue(st({ kind: "floating" })) === "floating");
  check("an analog range", /to/.test(stateValue(st({ kind: "analog_range", vmin: 0, vmax: 1.09 }))), stateValue(st({ kind: "analog_range", vmin: 0, vmax: 1.09 })));
  check("readers that agree read once", stateReads(st({ readings: [{ label: "U1 PB7", reads: "1" }, { label: "U2 SDA", reads: "1" }] })) === "reads 1");
  check("readers that disagree are listed", stateReads(st({ readings: [{ label: "U1 PB7", reads: "1" }, { label: "U2 SDA", reads: "undefined" }] })) === "U1 PB7 1, U2 SDA undefined");
  const l = stateLines([st({ name: "a", voltage: 1 }), st({ name: "b", voltage: 2, matches: true }), st({ name: "c", voltage: 3 })], 2);
  check("the state the run is in comes first", l.lines[0].name === "b" && l.lines[0].now && l.more === 1, l);
  check("an estimated state's title names its source", stateLines([st({ name: "x", voltage: 1, estimated: true, source: "typical" })]).lines[0].title.includes("estimated from typical values"));
  check("a probe's net", probeNet({ kind: "V", label: "V(/SDA)" }) === "/SDA" && probeNet({ kind: "I", label: "I(U1:12)" }) === "U1:12"
    && probeNet({ kind: "W", label: "I(/SDA segment)" }) === "/SDA" && probeNet({ kind: "P", label: "P(U1)" }) === null && probeNet({ kind: "I", label: "I(R1)" }) === null);
}

if (fails) { console.log(`${fails} failed`); process.exit(1); }
console.log("all passed");
