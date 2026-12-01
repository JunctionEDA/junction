// short.test.ts — the short answers of run_checks and simulate_power (short.ts): `npm run test:short`.
import { capLists, shortChecks, shortSim } from "./short";

declare const process: { exit(code: number): void };
let failed = 0, passed = 0;
function ok(cond: unknown, what: string): void { if (cond) passed++; else { failed++; console.error("FAIL " + what); } }

const rows = Array.from({ length: 300 }, (_, i) => ({ severity: i % 3 ? "warning" : "error", code: i % 3 ? "silk_overlap" : "clearance", message: "m".repeat(80), x: i, y: i, refs: [] }));
const drc = { document: "b.kicad_pcb", check: "DRC", errors: 100, warnings: 250, by_kind: { clearance: 100 }, warnings_by_kind: { silk_overlap: 250 }, violations: rows.slice(0, 200), truncated: "showing 200 of 350", custom_rules: "x".repeat(2000), note: "A long note. " + "y".repeat(400) };
const full = shortChecks(drc, {});
ok(full === drc, "no summary and no limit: the answer as it was");
const s = shortChecks(drc, { summary: true });
ok(s.violations.length === 5 && s.violations.every((v: any) => v.severity === "error"), "summary: five rows, errors first");
ok(s.more_violations === 345 && s.by_kind.clearance === 100 && s.warnings_by_kind.silk_overlap === 250, "summary: counts cover every violation");
ok(!s.custom_rules && !s.truncated && s.note === "A long note.", "summary: the long texts go");
ok(JSON.stringify(s).length < JSON.stringify(drc).length / 10, `summary is short: ${JSON.stringify(s).length} of ${JSON.stringify(drc).length}`);
const l = shortChecks({ errors: 2, warnings: 1, violations: rows.slice(0, 3) }, { limit: 1 });
ok(l.violations.length === 1 && l.more_violations === 2 && l.by_kind.clearance === 1 && l.warnings_by_kind.silk_overlap === 2, "limit: counts made from the rows when the answer has none");

const ir = { net: "+3V3", ok: false, summary: "drop 4 %", worst: { pad: "U1.1", drop_mv: 130 }, loads: Array.from({ length: 40 }, (_, i) => ({ pad: `U${i}.1`, drop_mv: i })),
  tracks: Array.from({ length: 20 }, (_, i) => ({ at: [i, i], over: i < 2 })), vias: [{ over: false }], findings: Array.from({ length: 12 }, (_, i) => ({ rule: "ir.drop", text: `f${i}`, at: [1, 2] })),
  solver: { cell_mm: 0.2 }, layers: ["F.Cu", "B.Cu"], peak_density: { at: [1, 2] } };
const p = shortSim(ir, { summary: true });
ok(p.loads.length === 3 && p.more_loads === 37 && p.findings.length === 3 && p.more_findings === 9, "simulate_power summary: three rows of each list, counts of the rest");
ok(!p.tracks && !p.vias && !p.solver && !p.layers && p.tracks_over_limit === 2 && !("vias_over_limit" in p), "simulate_power summary: per-track and per-via detail go, the overloaded count stays");
ok(p.worst.pad === "U1.1" && p.peak_density.at.length === 2, "points stay whole");
const multi = shortSim({ ok: true, nets: [ir, ir, ir, ir], more_nets: ["X"] }, { limit: 2 });
ok(multi.nets.length === 2 && multi.nets[0].loads.length === 2 && multi.nets[0].tracks.length === 2, "limit caps nested lists");
ok(Array.isArray(multi.more_nets) && multi.more_nets_count === 2, "an existing more_ list that is not a count is kept");
ok(capLists({ a: [1, 2, 3, 4] }, 1).a.length === 4, "a list of numbers is a value, not rows");

console.log(`short answers: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
