// Node test for the structural simulation of the mechanical domain (web/domains/mechanical/simulation): the brick
// element, the grid, the solver and the study, checked against closed forms: a bar in tension, a cantilever's tip
// deflection and bending stress, the stress concentration at a hole, a cantilever's and a free beam's first
// bending frequencies; then loads and constraints (pressure, gravity, moment, bearing, sliding, bonded parts of
// two materials), what a study that cannot be run is told, the study item in the document, the worker service on
// a body the real kernel built, and the assistant's check with its picture.  Grids are coarse to keep it quick;
// the measured errors are printed.
// Run: node server/static/tests/cad-simulation.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");

const R = load("domains/mechanical/simulation/run.ts");
const E = load("domains/mechanical/simulation/element.ts");
const V = load("domains/mechanical/simulation/voxel.ts");
const S = load("domains/mechanical/simulation/study.ts");
const MC = load("domains/mechanical/mcp/simulation-check.ts");
const RENDER = load("domains/mechanical/mcp/render.ts");
const K = load("domains/mechanical/kernel/index.ts");
const F = load("domains/mechanical/document/format.ts");
const MAT = load("domains/mechanical/document/mass-materials.ts");
const I = load("shared/itemdoc/itemdoc.ts");

const steel = { name: "Steel", E: 200000, nu: 0.29, density: 7.85, yield: 250 };
const pct = (got, want) => ((got / want - 1) * 100).toFixed(2) + " %";
const within = (got, want, tol, what) => assert.ok(Math.abs(got / want - 1) <= tol, `${what}: ${got} against ${want} (${pct(got, want)}, allowed ${tol * 100} %)`);

// ---------------------------------------------------------------- test meshes: faces named, wound outwards

class Mesh {
  constructor() { this.P = []; this.faces = new Map(); }
  tri(name, a, b, c) { if (!this.faces.has(name)) this.faces.set(name, []); const o = this.P.length / 3; this.P.push(...a, ...b, ...c); this.faces.get(name).push(o, o + 1, o + 2); }
  quad(name, a, b, c, d) { this.tri(name, a, b, c); this.tri(name, a, c, d); }
  /** a flat rectangle from `o` along u and v, divided n × m: a result is read at its vertices */
  patch(name, o, u, v, n = 1, m = 1) {
    const at = (i, j) => [o[0] + (u[0] * i) / n + (v[0] * j) / m, o[1] + (u[1] * i) / n + (v[1] * j) / m, o[2] + (u[2] * i) / n + (v[2] * j) / m];
    for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) this.quad(name, at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1));
  }
  done() {
    const names = [], start = [], count = [], idx = [];
    for (const [name, list] of this.faces) { names.push(name); start.push(idx.length); count.push(list.length); idx.push(...list); }
    return { positions: Float32Array.from(this.P), indices: Uint32Array.from(idx), faces: { names, start: Uint32Array.from(start), count: Uint32Array.from(count) } };
  }
}
function box(x0, y0, z0, x1, y1, z1, div = 1) {
  const m = new Mesh(), dx = x1 - x0, dy = y1 - y0, dz = z1 - z0, n = Math.max(1, Math.round(div * dx / Math.max(dx, dy, dz)));
  m.patch("x0", [x0, y0, z0], [0, 0, dz], [0, dy, 0]); m.patch("x1", [x1, y0, z0], [0, dy, 0], [0, 0, dz]);
  m.patch("y0", [x0, y0, z0], [dx, 0, 0], [0, 0, dz], n, 1); m.patch("y1", [x0, y1, z0], [0, 0, dz], [dx, 0, 0], 1, n);
  m.patch("z0", [x0, y0, z0], [0, dy, 0], [dx, 0, 0], 1, n); m.patch("z1", [x0, y0, z1], [dx, 0, 0], [0, dy, 0], n, 1);
  return m.done();
}
/** a plate lx × ly × t about the origin in x and y with a round hole of radius r through it */
function plateWithHole(lx, ly, t, r, seg = 96) {
  const m = new Mesh(), angles = new Set();
  for (let i = 0; i < seg; i++) angles.add((i / seg) * 2 * Math.PI);
  for (const [x, y] of [[lx / 2, ly / 2], [-lx / 2, ly / 2], [-lx / 2, -ly / 2], [lx / 2, -ly / 2]]) angles.add((Math.atan2(y, x) + 2 * Math.PI) % (2 * Math.PI));
  const th = Array.from(angles).sort((a, b) => a - b);
  const outer = (a) => { const c = Math.cos(a), s = Math.sin(a), k = Math.min(Math.abs(c) > 1e-12 ? lx / 2 / Math.abs(c) : Infinity, Math.abs(s) > 1e-12 ? ly / 2 / Math.abs(s) : Infinity); return [k * c, k * s]; };
  for (let i = 0; i < th.length; i++) {
    const a = th[i], b = th[(i + 1) % th.length], ca = [r * Math.cos(a), r * Math.sin(a)], cb = [r * Math.cos(b), r * Math.sin(b)], oa = outer(a), ob = outer(b);
    m.quad("top", [...ca, t], [...oa, t], [...ob, t], [...cb, t]); m.quad("bottom", [...ca, 0], [...cb, 0], [...ob, 0], [...oa, 0]);
    m.quad("hole", [...ca, 0], [...ca, t], [...cb, t], [...cb, 0]);
    const mx = (oa[0] + ob[0]) / 2, my = (oa[1] + ob[1]) / 2;
    m.quad(Math.abs(Math.abs(mx) - lx / 2) < 1e-9 ? (mx > 0 ? "x1" : "x0") : my > 0 ? "y1" : "y0", [...oa, 0], [...ob, 0], [...ob, t], [...oa, t]);
  }
  return m.done();
}
/** an open tray: outside lx × ly × lz, walls and floor t thick */
function tray(lx, ly, lz, t) {
  const m = new Mesh(), a1 = lx - t, b1 = ly - t;
  m.patch("x0", [0, 0, 0], [0, 0, lz], [0, ly, 0]); m.patch("x1", [lx, 0, 0], [0, ly, 0], [0, 0, lz]);
  m.patch("y0", [0, 0, 0], [lx, 0, 0], [0, 0, lz]); m.patch("y1", [0, ly, 0], [0, 0, lz], [lx, 0, 0]);
  m.patch("z0", [0, 0, 0], [0, ly, 0], [lx, 0, 0]);
  m.patch("ix0", [t, t, t], [0, b1 - t, 0], [0, 0, lz - t]); m.patch("ix1", [a1, t, t], [0, 0, lz - t], [0, b1 - t, 0]);
  m.patch("iy0", [t, t, t], [0, 0, lz - t], [a1 - t, 0, 0]); m.patch("iy1", [t, b1, t], [a1 - t, 0, 0], [0, 0, lz - t]);
  m.patch("floor", [t, t, t], [a1 - t, 0, 0], [0, b1 - t, 0]);
  m.quad("rim", [0, 0, lz], [lx, 0, lz], [a1, t, lz], [t, t, lz]); m.quad("rim", [lx, 0, lz], [lx, ly, lz], [a1, b1, lz], [a1, t, lz]);
  m.quad("rim", [lx, ly, lz], [0, ly, lz], [t, b1, lz], [a1, b1, lz]); m.quad("rim", [0, ly, lz], [0, 0, lz], [t, t, lz], [t, b1, lz]);
  return m.done();
}
const body = (mesh, material = steel, id = "b", name = "Part") => ({ id, name, ...mesh, material });
const f = (name, id = "b") => [{ body: id, name }];
const fixed = (name, id = "b") => ({ id: "fix", type: "fixed", faces: f(name, id) });
/** the value of a field at the vertex nearest a point */
function valueAt(b, field, p) {
  let best = -1, bd = Infinity;
  for (let v = 0; v < b.positions.length / 3; v++) { const d = Math.hypot(b.positions[v * 3] - p[0], b.positions[v * 3 + 1] - p[1], b.positions[v * 3 + 2] - p[2]); if (d < bd) { bd = d; best = v; } }
  return field[best];
}

// ---------------------------------------------------------------- the element and the grid

test("the brick: symmetric, no energy in a rigid motion, exact in pure bending where the plain brick locks", () => {
  const el = E.makeElement(2, 1, 0.5, 0.3), ke = el.ke, pos = (l) => [l & 1 ? 2 : 0, l & 2 ? 1 : 0, l & 4 ? 0.5 : 0];
  for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) assert.ok(Math.abs(ke[i * 24 + j] - ke[j * 24 + i]) < 1e-12);
  const energy = (k, u) => { let e = 0; for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) e += u[i] * k[i * 24 + j] * u[j]; return e / 2; };
  const field = (fn) => { const u = []; for (let l = 0; l < 8; l++) u.push(...fn(pos(l))); return u; };
  for (const rigid of [() => [1, 0, 0], () => [0, 1, 0], () => [0, 0, 1], ([x, y]) => [-y, x, 0], ([, y, z]) => [0, -z, y], ([x, , z]) => [z, 0, -x]]) assert.ok(Math.abs(energy(ke, field(rigid))) < 1e-12);
  // uniform stretch along x: energy = E ε² V / 2 with free sides (σ = E ε)
  const eps = 1e-3, stretch = field(([x, y, z]) => [eps * x, -0.3 * eps * y, -0.3 * eps * z]);
  within(energy(ke, stretch), (eps * eps * (2 * 1 * 0.5)) / 2, 1e-9, "energy of a uniform stretch");
  // pure bending about y: u = κ x z', w = −κ x²/2 (z' from the mid-plane): energy = E I κ² L / 2, I = b h³ / 12
  const k = 1e-3, bend = field(([x, , z]) => [k * x * (z - 0.25), 0, (-k * x * x) / 2]);
  const exact = (((1 * 0.5 ** 3) / 12) * k * k * 2) / 2;
  const got = energy(ke, bend), plain = energy(E.makeElement(2, 1, 0.5, 0.3, false).ke, bend);
  console.log(`  bending energy of one 4:1 element: incompatible modes ${pct(got, exact)}, plain trilinear ${pct(plain, exact)}`);
  within(got, exact, 0.12, "bending energy with incompatible modes"); assert.ok(plain > exact * 3, "the plain brick is several times too stiff");
});

test("the grid: planes on the model's flat faces, exact fill between them, fractions on a curved boundary", () => {
  const t = V.voxelise([tray(100, 60, 40, 2.3)], 6000);
  for (const [axis, at] of [[0, [0, 2.3, 97.7, 100]], [1, [0, 2.3, 57.7, 60]], [2, [0, 2.3, 40]]]) for (const v of at) {
    const i = Array.from(t.axes[axis].at).findIndex((x) => Math.abs(x - v) < 1e-3);
    assert.ok(i >= 0 && t.axes[axis].snap[i] === 1, `a plane at ${v} on axis ${axis}`);
  }
  assert.ok(Array.from(t.fills[0]).every((x) => x === 0 || x === 1), "every cell of a part with square faces is full or empty");
  const [X, Y, Z] = t.axes.map((a) => a.at), [nx, ny, nz] = t.n;
  let vol = 0; for (let k = 0, c = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, c++) vol += t.fills[0][c] * (X[i + 1] - X[i]) * (Y[j + 1] - Y[j]) * (Z[k + 1] - Z[k]);
  within(vol, 100 * 60 * 40 - 95.4 * 55.4 * 37.7, 1e-4, "the tray's volume on the grid");
  const p = V.voxelise([plateWithHole(60, 40, 4, 8)], 4000), [PX, PY, PZ] = p.axes.map((a) => a.at);
  let pv = 0, cut = 0; for (let k = 0, c = 0; k < p.n[2]; k++) for (let j = 0; j < p.n[1]; j++) for (let i = 0; i < p.n[0]; i++, c++) { const x = p.fills[0][c]; pv += x * (PX[i + 1] - PX[i]) * (PY[j + 1] - PY[j]) * (PZ[k + 1] - PZ[k]); if (x > 0 && x < 1) cut++; }
  within(pv, p.volume, 0.004, "the plate's volume with its hole"); assert.ok(cut > 20, "cells on the hole's wall are part full");
  assert.equal(p.badRays, 0);
  assert.equal(V.locate(Float64Array.from([0, 1, 3]), 2), 1.5);
});

// ---------------------------------------------------------------- closed forms

test("a bar in tension is exact: stretch F L / (E A), stress F / A everywhere, reactions that cancel the load", () => {
  const b = body(box(0, 0, 0, 50, 10, 5, 10));
  const r = R.runStatic([b], { kind: "static", constraints: [{ id: "a", type: "sliding", faces: f("x0") }, { id: "b", type: "direction", faces: f("y0"), direction: [0, 1, 0] }, { id: "c", type: "sliding", faces: f("z0") }], loads: [{ id: "l", type: "force", faces: f("x1"), force: [1000, 0, 0] }], settings: { elements: 1500 } });
  const u = r.bodies[0].vectors, tip = valueAt(b, Array.from({ length: u.length / 3 }, (_, v) => u[v * 3]), [50, 5, 2.5]);
  const mid = valueAt(b, r.bodies[0].fields.vonMises, [25, 5, 5]);
  console.log(`  bar: stretch ${pct(tip, 1000 * 50 / (200000 * 50))}, stress mid-span ${pct(mid, 20)}, at the loaded face ${pct(r.max.vonMises.value, 20)}`);
  within(tip, 0.005, 1e-3, "stretch"); within(mid, 20, 1e-3, "stress at mid-span"); within(r.max.vonMises.value, 20, 0.01, "largest stress");
  within(valueAt(b, r.bodies[0].fields.principal1, [25, 5, 5]), 20, 1e-3, "first principal stress"); assert.ok(Math.abs(valueAt(b, r.bodies[0].fields.principal3, [25, 5, 5])) < 0.02);
  within(valueAt(b, r.bodies[0].fields.safety, [25, 5, 5]), 12.5, 1e-3, "safety factor");
  within(r.reactions[0].force[0], -1000, 1e-6, "reaction"); assert.ok(r.imbalance < 1e-5); assert.deepEqual(r.applied, [1000, 0, 0]);
  within(r.energy, (1000 * 0.005) / 2, 2e-3, "strain energy");
  assert.equal(r.solver.converged, true); assert.equal(r.quality.level, "good");
});

test("a cantilever: tip deflection P L³ / 3 E I and the bending stress M c / I", () => {
  const L = 100, w = 10, h = 10, P = 100, EI = 200000 * (w * h ** 3) / 12;
  const b = body(box(0, 0, 0, L, w, h, 40));
  const r = R.runStatic([b], { kind: "static", constraints: [fixed("x0")], loads: [{ id: "l", type: "force", faces: f("x1"), force: [0, 0, -P] }], settings: { elements: 6000 } });
  // with the shear deflection of a short beam (Timoshenko, k = 5/6)
  const want = (P * L ** 3) / (3 * EI) + (P * L) / ((5 / 6) * w * h * (200000 / (2 * 1.29)));
  const sigma = (x) => (P * (L - x) * (h / 2)) / ((w * h ** 3) / 12);
  const got = valueAt(b, r.bodies[0].fields.principal1, [25, 5, 10]), low = valueAt(b, r.bodies[0].fields.principal3, [25, 5, 0]);
  console.log(`  cantilever at ${r.solver.elements} elements: tip ${pct(r.max.displacement.value, want)}, bending stress at L/4 ${pct(got, sigma(25))} (top) ${pct(-low, sigma(25))} (bottom), ${r.solver.iterations} iterations, ${r.solver.ms.total} ms`);
  within(r.max.displacement.value, want, 0.03, "tip deflection"); within(got, sigma(25), 0.05, "tensile stress at the top"); within(-low, sigma(25), 0.05, "compressive stress at the bottom");
  within(r.reactions[0].force[2], P, 1e-5, "reaction"); assert.ok(r.max.vonMises.at[0] <= 10, "the largest stress is by the root");
  // the same beam two elements thick still bends right: the element does not lock
  const coarse = R.runStatic([b], { kind: "static", constraints: [fixed("x0")], loads: [{ id: "l", type: "force", faces: f("x1"), force: [0, 0, -P] }], settings: { elements: 100 } });
  console.log(`  …and at ${coarse.solver.elements} elements (${coarse.quality.across} across): tip ${pct(coarse.max.displacement.value, want)}`);
  within(coarse.max.displacement.value, want, 0.05, "tip deflection, two elements across");
});

test("a plate with a hole in tension: the stress at the hole is about three times the stress far from it", () => {
  const lx = 120, ly = 60, t = 4, rad = 6, F = 2400, gross = F / (ly * t), dw = (2 * rad) / ly;
  // Howland's finite-width factor on the net section
  const want = ((3 - 3.14 * dw + 3.667 * dw ** 2 - 1.527 * dw ** 3) * gross) / (1 - dw);
  const b = body(plateWithHole(lx, ly, t, rad));
  const r = R.runStatic([b], { kind: "static", constraints: [{ id: "a", type: "sliding", faces: f("x0") }, { id: "b", type: "direction", faces: f("y0"), direction: [0, 1, 0] }, { id: "c", type: "sliding", faces: f("bottom") }], loads: [{ id: "l", type: "force", faces: f("x1"), force: [F, 0, 0] }], settings: { elements: 12000 } });
  const hole = b.faces.names.indexOf("hole"); let peak = 0;
  for (let k = b.faces.start[hole]; k < b.faces.start[hole] + b.faces.count[hole]; k++) peak = Math.max(peak, r.bodies[0].fields.principal1[b.indices[k]]);
  console.log(`  hole: Kt ${(peak / gross).toFixed(3)} against ${(want / gross).toFixed(3)} (${pct(peak, want)}) at ${r.solver.elements} elements, ${r.quality.across} across the plate, ${r.solver.ms.total} ms`);
  within(peak, want, 0.08, "peak stress at the hole"); assert.ok(peak / gross > 2.8 && peak / gross < 3.4);
  assert.ok(["hole", "top", "bottom"].includes(r.max.vonMises.face)); assert.ok(Math.abs(r.max.vonMises.at[0]) < 2 && Math.abs(Math.abs(r.max.vonMises.at[1]) - rad) < 0.5, "the peak is at the side of the hole");
});

test("natural frequencies: a cantilever's and a free beam's first bending modes", () => {
  const L = 200, w = 20, h = 10, base = Math.sqrt((200000 * (w * h ** 3) / 12) / (7.85e-9 * w * h * L ** 4)) / (2 * Math.PI);
  const b = body(box(0, 0, 0, L, w, h));
  const held = R.runModal([b], { kind: "modal", constraints: [fixed("x0")], loads: [], settings: { elements: 2000, modes: 4 } });
  const f1 = 1.8751 ** 2 * base, f2 = 4.6941 ** 2 * base;
  console.log(`  cantilever: ${held.modes.map((m) => m.frequency.toFixed(1)).join(", ")} Hz; first ${pct(held.modes[0].frequency, f1)}, sideways ${pct(held.modes[1].frequency, 2 * f1)}, second ${pct(held.modes[2].frequency, f2)} of Euler-Bernoulli; ${held.solver.ms.total} ms`);
  within(held.modes[0].frequency, f1, 0.02, "first bending frequency"); within(held.modes[1].frequency, 2 * f1, 0.02, "first sideways frequency"); within(held.modes[2].frequency, f2, 0.03, "second bending frequency");
  assert.equal(held.free, 0); assert.equal(held.solver.converged, true); assert.equal(held.modes.length, 4);
  const shape = held.modes[0].bodies[0]; let top = 0; for (const v of shape.values) top = Math.max(top, v);
  within(top, 1, 1e-3, "a mode shape's largest movement"); assert.equal(shape.values.length, b.positions.length / 3);
  const free = R.runModal([b], { kind: "modal", constraints: [], loads: [], settings: { elements: 2000, modes: 2 } });
  console.log(`  free beam: ${free.modes.map((m) => m.frequency.toFixed(1)).join(", ")} Hz; first ${pct(free.modes[0].frequency, 4.73 ** 2 * base)}; ${free.free} rigid motions left out`);
  assert.equal(free.free, 6); within(free.modes[0].frequency, 4.73 ** 2 * base, 0.03, "free-free first bending frequency");
});

// ---------------------------------------------------------------- loads and constraints

test("pressure, gravity, a moment and a bearing load put the right totals on the model", () => {
  const b = body(box(0, 0, 0, 40, 20, 10, 8));
  const run = (loads, constraints = [fixed("x0")]) => R.runStatic([b], { kind: "static", constraints, loads, settings: { elements: 800 } });
  const p = run([{ id: "p", type: "pressure", faces: f("z1"), pressure: 0.5 }]);
  within(p.applied[2], -0.5 * 40 * 20, 1e-6, "pressure × area"); within(p.reactions[0].force[2], 400, 1e-5, "its reaction");
  const g = run([{ id: "g", type: "gravity" }]), weight = 7.85e-6 * 40 * 20 * 10 * 9.80665;
  within(g.applied[2], -weight, 1e-6, "weight"); within(g.reactions[0].force[2], weight, 1e-5, "its reaction");
  const side = run([{ id: "g", type: "gravity", acceleration: [0, 20, 0] }]);
  within(side.applied[1], 7.85e-6 * 8000 * 20, 1e-6, "an acceleration of one's own");
  // a moment on the free end bends the beam to a circle: tip deflection M L² / 2 E I, no net force
  const m = run([{ id: "m", type: "moment", faces: f("x1"), moment: [0, 2, 0] }]), EI = 200000 * (20 * 10 ** 3) / 12;
  assert.ok(Math.hypot(...m.applied) < 1e-6, "a moment is no force");
  const tip = valueAt(b, Array.from({ length: b.positions.length / 3 }, (_, v) => m.bodies[0].vectors[v * 3 + 2]), [40, 10, 5]);
  console.log(`  moment on the end: tip ${pct(Math.abs(tip), (2000 * 40 ** 2) / (2 * EI))}`);
  within(Math.abs(tip), (2000 * 40 ** 2) / (2 * EI), 0.05, "deflection under an end moment"); assert.ok(tip < 0, "a moment about +Y turns the end down");
  const hole = body(plateWithHole(60, 40, 6, 8)), bear = R.runStatic([hole], { kind: "static", constraints: [fixed("x0")], loads: [{ id: "b", type: "bearing", faces: f("hole"), force: [300, 0, 0] }], settings: { elements: 3000 } });
  within(bear.applied[0], 300, 1e-3, "bearing force"); assert.ok(Math.abs(bear.applied[1]) < 1 && Math.abs(bear.applied[2]) < 1e-6);
  within(bear.reactions[0].force[0], -300, 1e-3, "its reaction");
  assert.throws(() => run([{ id: "b", type: "bearing", faces: f("x0"), force: [-1, 0, 0] }]), /faces against the force/);
});

test("two parts of different materials that touch are bonded: a bar in series stretches as its two halves", () => {
  // no Poisson contraction, so the joint between the two has no stress of its own and the answer is exact
  const alu = { name: "Aluminium 6061", E: 68900, nu: 0, density: 2.7, yield: 276 }, stiff = { ...steel, nu: 0 };
  const a = body(box(0, 0, 0, 30, 10, 10), stiff, "a", "Steel end"), b = body(box(30, 0, 0, 60, 10, 10, 6), alu, "b", "Aluminium end");
  const r = R.runStatic([a, b], { kind: "static", constraints: [{ id: "x", type: "sliding", faces: f("x0", "a") }, { id: "y", type: "direction", faces: [...f("y0", "a"), ...f("y0", "b")], direction: [0, 1, 0] }, { id: "z", type: "sliding", faces: [...f("z0", "a"), ...f("z0", "b")] }], loads: [{ id: "l", type: "force", faces: f("x1", "b"), force: [5000, 0, 0] }], settings: { elements: 2000 } });
  const want = (5000 * 30) / (200000 * 100) + (5000 * 30) / (68900 * 100);
  const tip = valueAt(b, Array.from({ length: b.positions.length / 3 }, (_, v) => r.bodies[1].vectors[v * 3]), [60, 5, 5]);
  console.log(`  steel + aluminium in series: stretch ${pct(tip, want)}`);
  within(tip, want, 0.01, "stretch of the two halves"); within(valueAt(b, r.bodies[1].fields.vonMises, [45, 5, 10]), 50, 0.01, "stress in the aluminium");
  assert.deepEqual(r.materials.map((m) => m.youngs), [200, 68.9]); assert.ok(r.max.safety.value > 4.9 && r.max.safety.value < 5.1, "steel yields first: 250 / 50");
  // apart, they are two pieces, and the loose one is named
  const far = body(box(31, 0, 0, 60, 10, 10), alu, "b", "Aluminium end");
  assert.throws(() => R.runStatic([a, far], { kind: "static", constraints: [fixed("x0", "a")], loads: [{ id: "l", type: "force", faces: f("x1", "b"), force: [1, 0, 0] }], settings: { elements: 2000 } }), /1 of the 2 pieces of the model are not joined to anything that is held/);
});

test("a thin-walled part: walls on the grid's planes, the same answer at two mesh sizes, and it converges", () => {
  const abs = { name: "ABS", E: 2300, nu: 0.35, density: 1.04, yield: 40 };
  const run = (elements) => R.runStatic([body(tray(100, 60, 40, 2), abs)], { kind: "static", constraints: [fixed("z0")], loads: [{ id: "p", type: "pressure", faces: f("ix1"), pressure: 0.01 }], settings: { elements } });
  const a = run(3000), b = run(12000);
  console.log(`  tray with 2 mm walls: ${a.max.displacement.value} mm at ${a.solver.elements} elements (${a.solver.iterations} iterations), ${b.max.displacement.value} mm at ${b.solver.elements} (${b.solver.iterations} iterations, ${b.solver.ms.total} ms); ${a.quality.level} then ${b.quality.level}`);
  within(a.max.displacement.value, b.max.displacement.value, 0.06, "deflection of the wall, coarse against fine");
  assert.ok(a.solver.converged && b.solver.converged && b.solver.iterations < 60, `${b.solver.iterations} iterations`);
  assert.equal(a.quality.level, "coarse"); assert.match(a.quality.hint, /only about 1 element across/);
  within(b.reactions[0].force[0], -0.01 * 56 * 38, 1e-3, "the wall's pressure is held by the floor");
});

test("a study that cannot be run says what to change", () => {
  const b = body(box(0, 0, 0, 40, 20, 10));
  const load = [{ id: "l", type: "force", faces: f("x1"), force: [0, 0, -10] }];
  const run = (constraints, loads = load, bodies = [b]) => R.runStatic(bodies, { kind: "static", constraints, loads, settings: { elements: 300 } });
  assert.throws(() => run([]), (e) => e instanceof R.SimError && /Nothing holds the model: add a fixed face first/.test(e.message));
  assert.throws(() => run([{ id: "s", type: "sliding", faces: f("z0") }]), /can still move: 3 of its rigid motions are not held/);
  assert.throws(() => run([{ id: "s", type: "sliding", faces: f("z0") }, { id: "t", type: "sliding", faces: f("x0") }]), /1 of its rigid motions is not held/);
  assert.throws(() => run([fixed("x0")], []), /add a load first/);
  assert.throws(() => run([fixed("x0")], [{ id: "l", type: "force", faces: f("x1"), force: [0, 0, 0] }]), /add up to nothing/);
  assert.throws(() => run([fixed("gone")]), /A fixed constraint names a face that is no longer there \(gone of Part\)/);
  assert.throws(() => run([{ id: "c", type: "fixed", faces: [] }]), /A fixed constraint has no faces yet/);
  assert.throws(() => run([fixed("x0")], [{ id: "l", type: "pressure", faces: f("x1") }]), /A pressure needs its value, in MPa/);
  assert.throws(() => run([{ id: "d", type: "direction", faces: f("x0") }]), /needs its direction/);
  assert.throws(() => run([fixed("x0")], load, []), /nothing to analyse/);
  const soft = R.runStatic([body(box(0, 0, 0, 40, 20, 10), { name: "Steel", E: 200000, nu: 0.29, density: 7.85, yield: 250, assumed: true })], { kind: "static", constraints: [fixed("x0")], loads: load, settings: { elements: 300 } });
  assert.match(soft.warnings[0], /Part has no material: steel is assumed/);
  // held three ways without a fixed face: enough, and it runs
  const ok = run([{ id: "a", type: "sliding", faces: f("x0") }, { id: "b", type: "sliding", faces: f("y0") }, { id: "c", type: "sliding", faces: f("z0") }]);
  assert.equal(ok.solver.converged, true);
});

// ---------------------------------------------------------------- the study in the document, and materials

test("a study is an item of the part studio: added, edited, read back, removed; what is not understood is left out", () => {
  const doc = I.parseItemDoc(F.newPartStudioText(), "part-studio");
  const made = S.addStudy(doc); I.applyChanges(doc, made.changes);
  I.applyChanges(doc, S.editStudy(doc, made.id, (s) => { s.constraints.push(S.newEntry("fixed", [{ body: "e1", name: "f1" }])); s.loads.push(S.newEntry("force", [{ body: "e1", name: "f2" }]), S.newEntry("gravity", [])); s.settings = { elements: 5000 }; }));
  const again = I.parseItemDoc(I.serializeItemDoc(doc), "part-studio"), [study] = S.studiesOf(again);
  assert.equal(study.name, "Study 1"); assert.equal(study.kind, "static"); assert.equal(S.studiesOf(again).length, 1);
  const def = S.studyDef(study);
  assert.deepEqual(def.constraints.map((c) => [c.type, c.faces]), [["fixed", [{ body: "e1", name: "f1" }]]]);
  assert.deepEqual(def.loads.map((l) => [l.type, l.force || l.acceleration]), [["force", [0, 0, -100]], ["gravity", [0, 0, -9.80665]]]);
  assert.deepEqual(def.settings, { elements: 5000 }); assert.equal(def.bodies, null);
  const second = S.addStudy(again, "modal", "Ringing"); I.applyChanges(again, second.changes);
  assert.deepEqual(S.studiesOf(again).map((s) => [s.name, s.kind]), [["Study 1", "static"], ["Ringing", "modal"]]);
  I.applyChanges(again, S.removeStudy(again, made.id)); assert.equal(S.studiesOf(again).length, 1);
  assert.deepEqual(S.editStudy(again, "nope", () => {}), []);
  const odd = S.studyDef({ kind: "weird", constraints: [{ type: "glued", faces: [{ body: 1 }, { body: "a", name: "n" }] }, null], loads: [{ type: "wind" }, { type: "pressure", faces: [], pressure: "high" }], settings: { elements: -5, modes: 3 } });
  assert.equal(odd.kind, "static"); assert.deepEqual(odd.constraints, [{ id: "c1", type: "fixed", faces: [{ body: "a", name: "n" }] }]);
  assert.deepEqual(odd.loads, [{ id: "l2", type: "pressure", faces: [] }]); assert.deepEqual(odd.settings, { modes: 3 });
});

test("materials carry stiffness and strength; an older library reads them from the starter one; no material is steel, and says so", () => {
  // what bends without a yield point has none to compare a stress with; a battery cell has no stiffness of its own either
  for (const [id, m] of Object.entries(MAT.STARTER_MATERIALS)) { if (id === "lifepo4-cell") continue; assert.ok(m.youngs > 0 && m.poisson > 0 && m.poisson < 0.5, id); if (!["rubber", "tpu", "silicone"].includes(id)) assert.ok(m.yield > 0, id); }
  const doc = I.parseItemDoc(F.newPartStudioText(), "part-studio");
  assert.deepEqual(S.mechanicalOf(doc, "b1"), { name: "Steel", E: 200000, nu: 0.29, density: 7.85, yield: 250, assumed: true });
  I.applyChanges(doc, MAT.assignMaterial(doc, ["b1"], "aluminium"));
  assert.deepEqual(S.mechanicalOf(doc, "b1"), { name: "Aluminium 6061", E: 68900, nu: 0.33, density: 2.7, yield: 276 });
  // a library from before: name, density and colour only
  const item = I.clone(doc.items.get("materials")); for (const m of Object.values(item.library)) { delete m.youngs; delete m.poisson; delete m.yield; }
  item.library.unobtainium = { name: "Unobtainium", density: 3, color: "#123456" }; item.assign.b2 = "unobtainium";
  I.applyChanges(doc, [I.modifiedChange(doc.items.get("materials"), item)]);
  assert.equal(S.mechanicalOf(doc, "b1").E, 68900);
  const un = S.mechanicalOf(doc, "b2"); assert.equal(un.assumed, true); assert.equal(un.density, 3); assert.equal(un.yield, null);
  I.applyChanges(doc, MAT.defineMaterial(doc, "peek", { name: "PEEK", density: 1.3, color: "#c8b88a", youngs: 3.6, poisson: 0.38, yield: 95 }));
  I.applyChanges(doc, MAT.assignMaterial(doc, ["b3"], "peek"));
  assert.deepEqual(S.mechanicalOf(doc, "b3"), { name: "PEEK", E: 3600, nu: 0.38, density: 1.3, yield: 95 });
});

// ---------------------------------------------------------------- the worker service, on the real kernel

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}
const rect = (x0, y0, x1, y1, p) => ({
  [`${p}1`]: { type: "point", x: x0, y: y0 }, [`${p}2`]: { type: "point", x: x1, y: y0 }, [`${p}3`]: { type: "point", x: x1, y: y1 }, [`${p}4`]: { type: "point", x: x0, y: y1 },
  [`${p}a`]: { type: "line", a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: "line", a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: "line", a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: "line", a: `${p}4`, b: `${p}1` },
});
const sketch = (id, entities) => ({ id, type: "sketch", name: id, suppressed: false, params: { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities, constraints: {} } } });
const extrude = (id, sk, depth) => ({ id, type: "extrude", name: id, suppressed: false, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth, flip: false, taper: 0 } });

test("the simulation-run service: a bracket the kernel built, values per vertex of its mesh, the answer kept between calls", async () => {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  // an 80 × 20 × 6 bar with an 8 mm hole near its free end
  const features = [sketch("s1", { ...rect(0, 0, 80, 20, "r"), hc: { type: "point", x: 65, y: 10 }, hole: { type: "circle", center: "hc", r: 4 } }), extrude("e1", "s1", 6)];
  const built = await engine.regenerate(features, features.length);
  assert.ok(built.features.every((x) => x.status === "ok"), JSON.stringify(built.features));
  const mesh = built.bodies[0].mesh, bodyId = built.bodies[0].id;
  // a face by where it is: its vertices all at one x, or the round one
  const faceWhere = (test) => mesh.faces.names.find((_, fi) => { for (let t = mesh.faces.start[fi]; t < mesh.faces.start[fi] + mesh.faces.count[fi]; t++) { const v = mesh.indices[t] * 3; if (!test(mesh.positions[v], mesh.positions[v + 1], mesh.positions[v + 2])) return false; } return true; });
  const back = faceWhere((x) => Math.abs(x) < 1e-6), top = faceWhere((x, y, z) => Math.abs(z - 6) < 1e-6), hole = faceWhere((x, y) => Math.abs(Math.hypot(x - 65, y - 10) - 4) < 0.05);
  assert.ok(back && top && hole, "the faces are found");
  const svc = K.SERVICES.find((s) => s.name === "simulation-run"); assert.ok(svc, "the service is registered");
  const call = (args) => svc.run({ oc: k.oc, k, state: engine.state, fail: (m) => new Error(m) }, args);
  const study = { kind: "static", constraints: [{ id: "c", type: "fixed", faces: [{ body: bodyId, name: back }] }], loads: [{ id: "l", type: "bearing", faces: [{ body: bodyId, name: hole }], force: [0, 0, -50] }, { id: "g", type: "gravity" }], settings: { elements: 4000 } };
  const materials = { [bodyId]: { name: "Aluminium 6061", E: 68900, nu: 0.33, density: 2.7, yield: 276 } };
  assert.deepEqual(call({ study, materials, cached: true }), { cached: false });
  // a bearing load pushes along the hole's wall only where it faces the force: here it does not, so the study is refused in words
  assert.throws(() => call({ study, materials }), /faces against the force/);
  study.loads[0] = { id: "l", type: "force", faces: [{ body: bodyId, name: top }], force: [0, 0, -50] };
  const r = call({ study, materials, values: true, deformed: true });
  assert.equal(r.kind, "static"); assert.equal(r.cached, false); assert.equal(r.field, "vonMises");
  assert.equal(r.bodies[0].body, bodyId); assert.equal(r.bodies[0].rev, engine.state.bodies[0].rev);
  assert.ok(r.bodies[0].values instanceof Float32Array && r.bodies[0].values.length === mesh.positions.length / 3, "one value per vertex of the page's mesh");
  assert.ok(r.bodies[0].deformed instanceof Float32Array && r.bodies[0].deformed.length === mesh.positions.length && r.scale > 1);
  // beam theory for the plain bar: the hole and the spread load move it a little
  const EI = 68900 * (20 * 6 ** 3) / 12, beam = (50 * 80 ** 3) / (8 * EI);
  console.log(`  bracket: deflection ${r.max.displacement.value} mm (a plain bar under the same spread load: ${beam.toFixed(4)}), stress ${r.max.vonMises.value} MPa, safety ${r.max.safety.value}, ${r.solver.elements} elements, ${r.solver.ms.total} ms`);
  within(r.max.displacement.value, beam, 0.15, "deflection near a plain bar's"); assert.ok(r.max.safety.value > 1 && r.max.safety.value < 1000);
  within(r.reactions[0].force[2], 50 + 2.7e-6 * (80 * 20 * 6 - Math.PI * 16 * 6) * 9.80665, 2e-3, "the reaction carries the load and the weight");
  assert.ok(Math.abs(r.bodies[0].max - r.max.vonMises.value) < 1e-3 * r.max.vonMises.value);
  // another field of the same answer costs nothing
  const again = call({ study, materials, field: "displacement", values: true });
  assert.equal(again.cached, true); assert.equal(again.field, "displacement"); within(again.bodies[0].max, r.max.displacement.value, 1e-5, "the displacement field's largest value");
  assert.equal(again.bodies[0].deformed, undefined);
  assert.equal(call({ study, materials, cached: true }).cached, true);
  // a material changes the answer; a modal study of the same bar
  const stiffer = call({ study, materials: { [bodyId]: { ...materials[bodyId], E: 200000 } } });
  assert.equal(stiffer.cached, false); within(stiffer.max.displacement.value, r.max.displacement.value * 68.9 / 200, 0.01, "deflection scales with the modulus");
  const modal = call({ study: { kind: "modal", constraints: study.constraints, loads: [], settings: { elements: 1500, modes: 3 } }, materials, mode: 1, values: true });
  assert.equal(modal.kind, "modal"); assert.equal(modal.frequencies.length, 3); assert.equal(modal.mode, 1);
  const f1 = (1.8751 ** 2 / (2 * Math.PI)) * Math.sqrt(EI / (2.7e-9 * 120 * 80 ** 4));
  console.log(`  …and it rings at ${modal.frequencies.map((x) => x.toFixed(0)).join(", ")} Hz (a plain bar: ${f1.toFixed(0)})`);
  within(modal.frequencies[0], f1, 0.08, "first frequency near a plain bar's"); assert.ok(Math.abs(modal.bodies[0].max - 1) < 1e-3);
  assert.throws(() => call({ study: { ...study, bodies: ["nope"] }, materials }), /no longer exists/);
});

// ---------------------------------------------------------------- the assistant's check

test("cad_check stress and modal: faces by reference, findings under the safety factor asked for, a picture of the bent shape", () => {
  const mesh = box(0, 0, 0, 100, 10, 10, 20), full = { ...mesh, normals: new Float32Array(mesh.positions.length), edges: { names: [], positions: new Float32Array(0), start: new Uint32Array(0), count: new Uint32Array(0) }, vertices: { names: [], positions: new Float32Array(0) }, bbox: [0, 0, 0, 100, 10, 10] };
  const part = { id: "e1", name: "Arm", material: "Aluminium 6061", density: 2.7 };
  const deps = {
    parts: [part], partWord: "body", mesh: () => full, named: () => [part], studies: [{ id: "study-1", name: "Hanging", kind: "static", constraints: [{ id: "c", type: "fixed", faces: [{ body: "e1", name: "x0" }] }], loads: [{ id: "g", type: "gravity" }], settings: { elements: 500 } }],
    faces: (ref, what) => { const name = ref.name || { left: "x0", right: "x1", top: "z1" }[ref.pick]; if (!mesh.faces.names.includes(name)) throw new Error(`${what}: nothing matches.`); return [{ part, name }]; },
    fail: (m) => new Error(m),
  };
  const study = { constraints: [{ type: "fixed", faces: [{ pick: "left" }] }], loads: [{ type: "force", faces: [{ body: "Arm", pick: "right" }], force: [0, 0, -400] }], elements: 1500, view: "iso" };
  const out = {}, findings = [];
  const pic = MC.simulationChecks(deps, { study }, ["stress"], out, findings);
  const EI = 68900 * (10 * 10 ** 3) / 12;
  within(out.stress.max_displacement_mm, (400 * 100 ** 3) / (3 * EI), 0.03, "deflection"); assert.equal(out.stress.material, "Aluminium 6061"); assert.equal(out.stress.yield_mpa, 276);
  assert.ok(out.stress.min_safety_factor < 1.4 && out.stress.min_safety_factor > 0.6, `safety ${out.stress.min_safety_factor}`); assert.ok(out.stress.safety_at[0] <= 10, "the weakest place is at the root"); assert.deepEqual(out.stress.applied_n, [0, 0, -400]);
  within(out.stress.reactions_n[0].force[2], 400, 1e-3, "reaction"); assert.match(out.stress_note, /not a real number/); assert.match(out.stress.quality, /elements across/);
  assert.equal(findings.length, out.stress.min_safety_factor < 1 ? 1 : 0);
  const strict = []; MC.simulationChecks(deps, { study: { ...study, min_safety: 3, view: undefined } }, ["stress"], {}, strict);
  assert.match(strict[0], /^Arm: the safety factor is [\d.]+ \([\d.]+ MPa against a yield strength of 276 MPa\), under the 3 asked for\.$/);
  // the picture: the bent shape, a colour per vertex, blue where it is slack and red at the root
  assert.ok(pic && pic.meshes.length === 1 && pic.vertexColors[0].length === mesh.positions.length); assert.equal(pic.view, "iso");
  assert.match(out.stress.picture, /^Von Mises stress: blue 0, red [\d.]+ MPa\. The shape is drawn bent [\d.]+ times its deflection\.$/);
  let tipZ = 0; for (let v = 0; v < mesh.positions.length / 3; v++) if (mesh.positions[v * 3] === 100) tipZ = Math.min(tipZ, pic.meshes[0].positions[v * 3 + 2] - mesh.positions[v * 3 + 2]);
  assert.ok(tipZ < -5, "the free end is drawn well below where it was");
  const drawn = RENDER.renderMeshes(pic.meshes, { view: "iso", width: 240, height: 180, vertexColors: pic.vertexColors });
  let red = 0, blue = 0; for (let i = 0; i < drawn.rgba.length; i += 4) { const [r, g, b] = [drawn.rgba[i], drawn.rgba[i + 1], drawn.rgba[i + 2]]; if (r > 2 * b && r > g && r < 240) red++; if (b > 2 * r && b > g && b < 240) blue++; }
  assert.ok(red > 100 && blue > 100, `the stress map is in the picture (${red} red, ${blue} blue pixels)`);
  // modal, a stored study by its name, and what a wrong call is told
  const m = {}; assert.equal(MC.simulationChecks(deps, { study: { constraints: study.constraints, elements: 1000, modes: 2 } }, ["modal"], m, []), null);
  within(m.modal.frequencies_hz[0], (1.8751 ** 2 / (2 * Math.PI)) * Math.sqrt(EI / (2.7e-9 * 100 * 100 ** 4)), 0.03, "first frequency"); assert.equal(m.modal.frequencies_hz.length, 2);
  const hung = {}; MC.simulationChecks(deps, { study: "Hanging" }, ["stress"], hung, []);
  within(hung.stress.reactions_n[0].force[2], 2.7e-6 * 10000 * 9.80665, 1e-3, "a stored study: the reaction is the weight");
  assert.throws(() => MC.simulationChecks(deps, {}, ["stress"], {}, []), /need study: \{ constraints: .* Read cad_reference topic "simulation" first/);
  assert.throws(() => MC.simulationChecks(deps, { study: "Other" }, ["stress"], {}, []), /There is no study "Other" stored in this document \(there is: Hanging\)/);
  assert.throws(() => MC.simulationChecks(deps, { study: { constraints: [{ type: "fixed" }], loads: [] } }, ["stress"], {}, []), /study\.constraints\[0\] needs faces/);
  assert.throws(() => MC.simulationChecks(deps, { study: { constraints: [], loads: study.loads } }, ["stress"], {}, []), /Nothing holds the model/);
  assert.equal(MC.simulationChecks(deps, {}, ["validity"], {}, []), null);
  // the page a model reads first
  const page = MC.simulationReference();
  assert.ok(page.length > 1500 && page.length < 6000, `the page is ${page.length} characters`);
  for (const word of ["fixed", "sliding", "direction", "force", "pressure", "bearing", "moment", "gravity", "min_safety", "elements", "set_part"]) assert.ok(page.includes(word), word);
  const tools = JSON.parse(fs.readFileSync(path.join(server, "web", "domains", "mechanical", "mcp", "tools.json"), "utf8")), check = tools.find((t) => t.name === "cad_check");
  assert.ok(check.input_schema.properties.checks.items.enum.includes("stress") && check.input_schema.properties.checks.items.enum.includes("modal") && check.input_schema.properties.study);
  assert.ok(tools.find((t) => t.name === "cad_reference").input_schema.properties.topic.enum.includes("simulation"));
});
