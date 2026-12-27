// sim-estimate.test.ts — the simulate tool's glue to the simulator's shared core (sim-estimate.ts): `npm run test:simest`.
import { mergeEstimates, vectorsAt, type EstimatedPart } from "./sim-estimate";

declare const process: { exit(code: number): void };
let failed = 0, passed = 0;
function ok(cond: unknown, what: string): void { if (cond) passed++; else { failed++; console.error("FAIL " + what); } }

const netlist = [".title KiCad schematic", "V1 /in 0 DC 5", "U1 0 /out /in", "R1 /out 0 1k", "J1 /in 0", ".save all", ".probe alli", ".op", ".end"].join("\n");
const parts: EstimatedPart[] = [
  { ref: "U1", kind: "ldo", estimated: true, simulated: true, source: "datasheet p.5", note: "a linear regulator", params: [{ name: "vout", value: 3.3, unit: "V", from: "datasheet p.5" }],
    subckt: "EST_U1", spice: ".subckt EST_U1 p1 p2 p3\nvi1 p1 n1 0\n.ends EST_U1\n", line: "XU1 0 /out /in EST_U1\n", item: "XU1", currents: { "3": "I(v.xu1.vi3)" } },
  { ref: "J1", kind: "connector", estimated: true, simulated: false, source: "", note: "not simulated: a connector", params: [] },
];
const m = mergeEstimates(netlist, parts, [{ name: "U1", ref: "U1" }, { name: "J1", ref: "J1" }, { name: "R1", ref: "R1" }]);
const lines = m.netlist.split("\n");
ok(!lines.includes("U1 0 /out /in"), "the model-less line of an estimated part is dropped");
ok(!lines.includes("J1 /in 0"), "a part left out of the estimate has no line");
ok(lines.includes("R1 /out 0 1k") && lines.includes("V1 /in 0 DC 5"), "the other parts stay");
ok(lines.indexOf("XU1 0 /out /in EST_U1") > 0 && lines.indexOf("XU1 0 /out /in EST_U1") < lines.indexOf(".end"), "the instance goes before .end");
ok(lines.indexOf(".subckt EST_U1 p1 p2 p3") > 0, "the subcircuit is in");
ok(m.estimated.length === 1 && (m.estimated[0] as any).source === "datasheet p.5" && /3\.3 V \(datasheet p\.5\)/.test((m.estimated[0] as any).params.vout), "estimated parts are reported with their figures' sources");
ok(m.skipped.length === 1 && (m.skipped[0] as any).ref === "J1", "parts left out are reported");

const tran = { kind: "tran", vectors: [{ name: "time", re: [0, 1e-3, 2e-3] }, { name: "r1#branch", re: [0, 1e-3, 2e-3] }] };
const a = vectorsAt(tran, 0.9e-3);
ok(a.index === 1 && a.at === 1e-3 && a.values["r1#branch"] === 1e-3, "a transient's values at the nearest sample");
ok(vectorsAt(tran).index === 2, "the last sample by default");
const op = vectorsAt({ kind: "op", vectors: [{ name: "v(out)", re: [3.3] }, { name: "r1#branch", re: [3.3e-3] }] });
ok(op.at === null && op.values["v(out)"] === 3.3 && op.values["r1#branch"] === 3.3e-3, "the operating point");

console.log(`sim-estimate: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
