// Node test for the viewport's colour map (mechanical/viewport/fieldmap.ts) and what the Simulation and
// Manufacturing check panels hand it (panels/simulation.tsx simulationSource, studyMarks; panels/_check-session.ts
// checkSource): one ramp, NaN neutral, ranges, legend ticks, the yield line, the safety factor's cap.
// Run: node server/static/tests/cad-fieldmap.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./cad-load");
const FM = load("domains/mechanical/viewport/fieldmap.ts");

test("the ramp runs blue to red, and a value falls on it by the range", () => {
  const lo = FM.ramp(0), hi = FM.ramp(1);
  assert.ok(lo[2] > lo[0], "low is blue");
  assert.ok(hi[0] > hi[2], "high is red");
  assert.equal(FM.rampAt(5, 0, 10), 0.5);
  assert.equal(FM.rampAt(-3, 0, 10), 0, "clamped below");
  assert.equal(FM.rampAt(30, 0, 10), 1, "clamped above");
  assert.equal(FM.rampAt(2, 0, 10, true), 0.8, "inverted: low is bad");
  assert.equal(FM.rampAt(0.2, 0, 1, false, 2), 0, "two bands");
  assert.equal(FM.rampAt(0.8, 0, 1, false, 2), 1);
  assert.equal(FM.rampAt(4, 4, 4), 0.5, "an empty range sits in the middle");
});

test("NaN takes the neutral colour, and the texture's neutral end", () => {
  const c = FM.fieldColors(new Float32Array([0, NaN, 1]), 0, 1);
  assert.equal(c.length, 9);
  assert.ok(Math.abs(c[3] - c[4]) < 0.05 && Math.abs(c[4] - c[5]) < 0.05, "grey");
  const uv = FM.fieldUVs(new Float32Array([0, NaN, 1]), 0, 1);
  assert.equal(uv[0], 0);
  assert.equal(uv[2], 1, "NaN: the neutral end");
  assert.ok(uv[4] < 1 && uv[4] > 0.9, "the top of the ramp stays off the neutral texels");
});

test("ranges skip what is not finite, ticks are round", () => {
  assert.deepEqual(FM.finiteRange([new Float32Array([NaN, 2, -1]), null, new Float32Array([7])]), [-1, 7]);
  assert.deepEqual(FM.finiteRange([new Float32Array([NaN])]), [0, 0]);
  assert.deepEqual(FM.legendTicks(0, 42.75, 5), [0, 20, 40]);
  assert.deepEqual(FM.legendTicks(0, 40, 5), [0, 10, 20, 30, 40]);
  assert.deepEqual(FM.legendTicks(0, 90, 5), [0, 25, 50, 75]);
  assert.deepEqual(FM.legendTicks(3, 3), [3]);
});

test("a study's result as the viewport draws it", () => {
  const SIM = load("domains/mechanical/panels/_sim-source.ts");
  const values = new Float32Array([0, 10, NaN]), deformed = new Float32Array(9);
  const base = { kind: "static", cached: false, field: "vonMises", scale: 40, solver: {}, quality: { level: "good", hint: "", across: 4 }, warnings: [],
    max: { vonMises: { value: 300, at: [1, 2, 3], body: "b" }, displacement: { value: 0.2, at: [4, 5, 6], body: "b" }, safety: { value: 0.8, at: [1, 2, 3], body: "b" } },
    materials: [{ body: "b", name: "Steel", youngs: 200000, poisson: 0.3, yield: 250, assumed: true }],
    bodies: [{ body: "b", rev: 3, min: 0, max: 300, values, deformed }] };
  const study = { id: "study-1", type: "study", name: "Study 1", kind: "static", order: "a", bodies: null, settings: {},
    constraints: [{ id: "f1", type: "fixed", faces: [{ body: "b", name: "x:side:l4" }] }],
    loads: [{ id: "l1", type: "force", faces: [{ body: "b", name: "x:side:l2" }], force: [0, 0, -100] }, { id: "g", type: "gravity" }, { id: "p", type: "pressure", faces: [], pressure: 1 }] };
  const src = SIM.simulationSource(study, base, "vonMises", 0);
  assert.equal(src.title, "Von Mises stress");
  assert.equal(src.unit, "MPa");
  assert.deepEqual([src.min, src.max], [0, 300]);
  assert.deepEqual(src.marker, { value: 250, label: "Yield 250" });
  assert.equal(src.bodies[0].rev, 3);
  assert.equal(src.scale, 40);
  const kinds = src.marks.map((m) => m.kind);
  assert.deepEqual(kinds, ["held", "force", "gravity", "dot", "dot"], "a pressure on no faces draws nothing");
  assert.deepEqual(src.marks[3].at, [1, 2, 3]);

  const safety = SIM.simulationSource(study, { ...base, field: "safety", bodies: [{ body: "b", rev: 3, min: 0.8, max: 5000, values }] }, "safety", 0);
  assert.equal(safety.invert, true);
  assert.equal(safety.max, 10);
  assert.equal(safety.capped, true);
  assert.equal(safety.marker.value, 1);

  const modal = SIM.simulationSource({ ...study, kind: "modal" }, { ...base, kind: "modal", max: undefined, frequencies: [120, 340.5], mode: 1, scale: 5, bodies: [{ body: "b", rev: 3, min: 0, max: 1, values, deformed }] }, "vonMises", 1);
  assert.equal(modal.title, "Mode 2 shape");
  assert.equal(modal.modal, true);
  assert.match(modal.note, /^340\.5 Hz/);
  assert.deepEqual(modal.marks.map((m) => m.kind), ["held"], "a modal study shows no loads");
});

test("a check's answer as the viewport draws it", () => {
  const CS = load("domains/mechanical/panels/_check-session.ts");
  const v = new Float32Array([0, 50, 90]);
  const print = CS.checkSource({ kind: "print", limits: { max_overhang: 40 }, bodies: [{ body: "b", rev: 1, findings: [], values: v }] }, null);
  assert.deepEqual([print.title, print.unit, print.min, print.max], ["Overhang", "°", 0, 90]);
  assert.equal(print.marker.value, 40);
  const cnc = CS.checkSource({ kind: "cnc", setups: [[0, 0, 1], [0, 0, -1]], bodies: [{ body: "b", rev: 1, findings: [], values: new Float32Array([0, 1]) }] }, null);
  assert.deepEqual(cnc.states, ["Reached", "No tool reaches"]);
  assert.equal(cnc.note, "2 setups");
  const r = { kind: "sheet", bodies: [{ body: "b", rev: 1, findings: [{ kind: "web", severity: "problem", text: "t", face: "f", at: [1, 1, 1] }], values: new Float32Array([NaN, 1.5, 6]), limits: { min_hole: 2, min_slot: 2, min_web: 2 } }] };
  const sheet = CS.checkSource(r, null);
  assert.equal(sheet.invert, true);
  assert.equal(sheet.neutral, "Not a cut wall");
  assert.equal(sheet.marker.value, 2);
  assert.ok(sheet.min <= 0 && sheet.max >= 6);
  const hovered = CS.checkSource(r, r.bodies[0].findings[0]);
  assert.equal(hovered.bodies, sheet.bodies, "the same numbers: the colours are not built again for a hover");
  assert.deepEqual(hovered.marks.map((m) => m.kind), ["dot"]);
  assert.deepEqual(CS.allFindings(r).map((f) => f.body), ["b"]);
});
