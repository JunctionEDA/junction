// simulation-check.ts — structural studies as checks of cad_check: "stress" (deflection, von Mises stress, safety
// factor and reactions under constraints and loads) and "modal" (natural frequencies).  The numbers are
// simulation/run.ts's, the same the part studio's Simulation panel shows (services/simulation-run.ts); here the
// faces are given as references or picks, and an assembly's parts are bonded where they touch.  The page a model
// reads before using them is cad_reference topic "simulation".
import { STARTER_MATERIALS } from "../document/mass-materials";
import type { BodyMesh } from "../kernel/protocol";
import { runModal, runStatic, SimError, type SimBody } from "../simulation/run";
import { studyDef, type Mechanical, type StudyDef } from "../simulation/study";
import { addReference } from "./reference";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const SIMULATION_CHECKS = ["stress", "modal"];

interface Part { id: string; name: string; material?: string; density?: number | null; mech?: Mechanical | null }
export interface SimulationDeps {
  parts: readonly Part[];
  partWord: string;
  /** the part's mesh where it stands */
  mesh(part: any): BodyMesh;
  /** the faces an argument names: a reference or a pick ({ body, name } or { body, pick }) */
  faces(ref: any, what: string): { part: Part; name: string }[];
  /** the parts an argument names */
  named(key: unknown): Part[];
  /** the studies stored in the document (a part studio's), to run one by name */
  studies?: { id: string; name: string }[];
  fail(message: string): Error;
}
export interface SimulationPicture { meshes: BodyMesh[]; vertexColors: Uint8Array[]; view: unknown }

const r4 = (v: number): number => (Number.isFinite(v) ? Number(v.toPrecision(4)) : v);
const r3 = (v: number): number => Math.round(v * 1e3) / 1e3;

/** A part's material as the solver takes it: the scene's own, else the starter material of that name, else steel (assumed). */
function materialOf(p: Part): Mechanical {
  if (p.mech) return p.mech;
  const s = Object.values(STARTER_MATERIALS).find((m) => m.name === p.material);
  const steel = STARTER_MATERIALS.steel;
  if (s && s.youngs) return { name: s.name, E: s.youngs * 1000, nu: Math.min(0.49, s.poisson ?? 0.3), density: p.density || s.density, yield: s.yield ?? null };
  return { name: p.material || steel.name, E: steel.youngs! * 1000, nu: steel.poisson!, density: p.density || steel.density, yield: p.material ? null : steel.yield ?? null, assumed: true };
}

/** Blue through green and yellow to red, for 0 to 1. */
function ramp(u: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, u)), stops = [[0, 40, 70, 190], [0.25, 30, 150, 225], [0.5, 60, 190, 100], [0.75, 240, 200, 50], [1, 215, 40, 35]];
  for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) { const a = stops[i - 1], b = stops[i], f = (t - a[0]) / (b[0] - a[0]); return [a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f, a[3] + (b[3] - a[3]) * f]; }
  return [215, 40, 35];
}

function coloured(values: Float32Array, lo: number, hi: number): Uint8Array {
  const out = new Uint8Array(values.length * 3), span = hi - lo || 1;
  for (let i = 0; i < values.length; i++) { const c = Number.isFinite(values[i]) ? ramp((values[i] - lo) / span) : [150, 150, 150]; out[i * 3] = c[0]; out[i * 3 + 1] = c[1]; out[i * 3 + 2] = c[2]; }
  return out;
}

function moved(mesh: BodyMesh, vectors: Float32Array, scale: number): BodyMesh {
  const positions = new Float32Array(mesh.positions.length);
  for (let i = 0; i < positions.length; i++) positions[i] = mesh.positions[i] + (Number.isFinite(vectors[i]) ? vectors[i] * scale : 0);
  // the edge lines are not moved with it: left out, so none is drawn through the bent shape
  return { ...mesh, positions, edges: { names: [], positions: new Float32Array(0), start: new Uint32Array(0), count: new Uint32Array(0) } };
}

/** Run the structural checks asked for into `out`; what is over the limit goes to `findings`.  The picture, when `study.view` asks for one. */
export function simulationChecks(d: SimulationDeps, a: any, want: readonly string[], out: any, findings: string[]): SimulationPicture | null {
  if (!want.some((w) => SIMULATION_CHECKS.includes(w))) return null;
  let given = a.study;
  if (typeof given === "string") {
    const hit = (d.studies || []).find((s) => s.id === given || s.name === given);
    if (!hit) throw d.fail(`There is no study "${given}" stored in this document${d.studies && d.studies.length ? ` (there ${d.studies.length === 1 ? "is" : "are"}: ${d.studies.map((s) => s.name).join(", ")})` : ""}. Give study as { constraints, loads }: cad_reference topic "simulation" says how.`);
    given = hit;
  }
  if (!given || typeof given !== "object") throw d.fail(`The stress and modal checks need study: { constraints: [{ type: "fixed", faces: [{ ${d.partWord}, pick: "bottom" }] }], loads: [{ type: "force", faces: […], force: [0, 0, -100] }] }. Read cad_reference topic "simulation" first.`);
  const stored = typeof a.study === "string";
  const refs = (list: any, what: string): { body: string; name: string }[] => {
    if (!Array.isArray(list) || !list.length) throw d.fail(`${what} needs faces: [{ ${d.partWord}, pick: "top" }] or [{ ${d.partWord}, name }] (cad_find_geometry lists them).`);
    // a stored study names faces by body id and name already
    if (stored) return list.map((f: any) => { const p = d.parts.find((x) => x.id === f.body); if (!p) throw d.fail(`${what} is on a part that is gone.`); return { body: p.id, name: String(f.name) }; });
    return list.flatMap((f: any, i: number) => d.faces({ kind: "face", ...(typeof f === "object" && f ? f : {}) }, `${what} faces[${i}]`).map((g) => ({ body: g.part.id, name: g.name })));
  };
  const entries = (list: any, what: string): any[] => (Array.isArray(list) ? list : []).map((e: any, i: number) => {
    if (!e || typeof e !== "object") throw d.fail(`study.${what}[${i}] is an object: { type, faces, … }.`);
    return e.type === "gravity" ? { ...e } : { ...e, faces: refs(e.faces, `study.${what}[${i}]`) };
  });
  const parts = given.bodies && !stored ? d.named(given.bodies) : stored && Array.isArray(given.bodies) && given.bodies.length ? d.parts.filter((p) => given.bodies.includes(p.id)) : d.parts.slice();
  if (!parts.length) throw d.fail("There is nothing to analyse yet.");
  const settings = stored ? given.settings || {} : { elements: given.elements, modes: given.modes };
  const base = { constraints: entries(given.constraints, "constraints"), loads: entries(given.loads, "loads"), settings };
  const bodies: SimBody[] = parts.map((p) => { const m = d.mesh(p); return { id: p.id, name: p.name, positions: m.positions, indices: m.indices, faces: m.faces, material: materialOf(p) }; });
  const nameOf = (id: string): string => parts.find((p) => p.id === id)?.name || id;
  const meshNote = (s: any) => ({ elements: s.elements, element_mm: s.cell, unknowns: s.unknowns, iterations: s.iterations, converged: s.converged, seconds: Math.round(s.ms.total / 100) / 10 });
  let picture: SimulationPicture | null = null;
  const view = stored ? undefined : given.view;
  try {
    if (want.includes("stress")) {
      const def: StudyDef = studyDef({ ...base, kind: "static" });
      const r = runStatic(bodies, def), limit = typeof given.min_safety === "number" && given.min_safety > 0 ? given.min_safety : 1;
      const per: any[] = r.bodies.map((b, i) => {
        let vm = 0, disp = 0, sf = Infinity;
        for (let v = 0; v < b.fields.vonMises.length; v++) { if (b.fields.vonMises[v] > vm) vm = b.fields.vonMises[v]; if (b.fields.displacement[v] > disp) disp = b.fields.displacement[v]; if (b.fields.safety && b.fields.safety[v] < sf) sf = b.fields.safety[v]; }
        const m = bodies[i].material;
        return { [d.partWord]: bodies[i].name, material: m.name + (m.assumed ? " (assumed)" : ""), yield_mpa: m.yield, max_von_mises_mpa: r4(vm), max_displacement_mm: r4(disp), ...(Number.isFinite(sf) ? { min_safety_factor: r4(Math.min(sf, 1000)) } : {}) };
      });
      out.stress = {
        max_von_mises_mpa: r.max.vonMises.value, at: r.max.vonMises.at, [d.partWord]: nameOf(r.max.vonMises.body), ...(r.max.vonMises.face ? { face: r.max.vonMises.face } : {}),
        max_displacement_mm: r.max.displacement.value, displacement_at: r.max.displacement.at,
        ...(r.max.safety ? { min_safety_factor: Math.min(r.max.safety.value, 1000), safety_at: r.max.safety.at } : {}),
        reactions_n: r.reactions.map((x, i) => ({ constraint: i, type: x.type, force: x.force.map(r3) })), applied_n: r.applied.map(r3),
        strain_energy_mj: r.energy, ...(per.length > 1 ? { [d.partWord === "body" ? "bodies" : "instances"]: per } : { material: per[0].material, yield_mpa: per[0].yield_mpa }),
        mesh: meshNote(r.solver), quality: r.quality.hint, ...(r.warnings.length ? { warnings: r.warnings } : {}),
      };
      out.stress_note = "Linear static: small deflections, parts that touch are bonded, no contact or buckling. The peak stress at a sharp inside corner or at the edge of a fixed face grows with the mesh and is not a real number: judge by the stress a little away from it.";
      for (const p of per) if (typeof p.min_safety_factor === "number" && p.min_safety_factor < limit) findings.push(`${p[d.partWord]}: the safety factor is ${p.min_safety_factor} (${p.max_von_mises_mpa} MPa against a yield strength of ${p.yield_mpa} MPa), under the ${limit} asked for.`);
      if (view !== undefined && view !== null && view !== false) {
        const field = given.field === "displacement" || given.field === "safety" ? given.field : "vonMises";
        const size = Math.hypot(...[0, 1, 2].map((k) => Math.max(...bodies.map((b) => { let lo = Infinity, hi = -Infinity; for (let i = k; i < b.positions.length; i += 3) { if (b.positions[i] < lo) lo = b.positions[i]; if (b.positions[i] > hi) hi = b.positions[i]; } return hi - lo; }))));
        const scale = r.max.displacement.value > 0 ? (0.08 * size) / r.max.displacement.value : 1;
        let lo = Infinity, hi = -Infinity;
        const vals = r.bodies.map((b) => (b.fields as any)[field] as Float32Array | undefined);
        for (const v of vals) if (v) for (let i = 0; i < v.length; i++) { const x = field === "safety" ? Math.min(v[i], 5) : v[i]; if (x < lo) lo = x; if (x > hi) hi = x; }
        if (field !== "safety") lo = 0;
        picture = {
          meshes: parts.map((p, i) => moved(d.mesh(p), r.bodies[i].vectors, scale)),
          // a low safety factor is the red end
          vertexColors: vals.map((v, i) => (v ? coloured(field === "safety" ? v.map((x) => hi + lo - Math.min(x, 5)) : v, lo, hi) : new Uint8Array(bodies[i].positions.length).fill(150))),
          view: view === true ? "iso" : view,
        };
        out.stress.picture = `${field === "vonMises" ? "Von Mises stress" : field === "displacement" ? "Displacement" : "Safety factor"}: ${field === "safety" ? `red ${r4(lo)}, blue ${r4(hi)}${hi >= 5 ? " or more" : ""}` : `blue ${r4(lo)}, red ${r4(hi)} ${field === "vonMises" ? "MPa" : "mm"}`}. The shape is drawn bent ${r4(scale)} times its deflection.`;
      }
    }
    if (want.includes("modal")) {
      const r = runModal(bodies, studyDef({ ...base, loads: [], kind: "modal" }));
      out.modal = { frequencies_hz: r.modes.map((m) => m.frequency), ...(r.free ? { free_rigid_motions: r.free } : {}), mesh: meshNote(r.solver), quality: r.quality.hint, ...(r.warnings.length ? { warnings: r.warnings } : {}) };
      out.modal_note = "Natural frequencies of the model as it is held (not held at all: ringing free, its six rigid motions left out), lowest first.";
    }
  } catch (e) { if (e instanceof SimError) throw d.fail(e.message); throw e; }
  return picture;
}

/** The page cad_reference gives for topic "simulation". */
export const simulationReference = (): string => `# Structural simulation

cad_check { checks: ["stress"], study: { constraints, loads } } works out how a part studio's bodies or an
assembly's instances deflect and how hard they are stressed; checks: ["modal"] gives natural frequencies.
Nothing is stored. Lengths mm, forces N, stress MPa, moments N·m, accelerations m/s², frequencies Hz.

study:
- constraints: what holds the model. Each { type, faces }:
  - "fixed": the faces cannot move (a bolted or glued face).
  - "sliding": the faces slide in their own plane (a symmetry plane, a face resting on a table).
  - "direction": the faces cannot move along direction: [x, y, z].
- loads (stress only). Each { type, faces, … }:
  - "force": force: [x, y, z], the total in newtons, spread evenly over the faces.
  - "pressure": pressure in MPa, pushing into the material (1 bar is 0.1).
  - "bearing": force: [x, y, z] pressed onto a round face (a pin in a hole), on the side that faces it.
  - "moment": moment: [x, y, z] in N·m about the faces' centre (a torque on a shaft end).
  - "gravity": the parts' own weight; acceleration: [x, y, z] in m/s² (9.80665 down -Z when left out). No faces.
- faces are references or picks, as everywhere (topic "references"): { body, pick: "top" }, { body, name },
  { body, pick: { hole: true, diameter: 5 } }; in an assembly, instance in place of body. cad_find_geometry
  lists the candidates; cad_render_view highlight shows one.
- elements: how many elements the mesh aims for (60000 for stress, 20000 for modal; up to 400000 and 60000). More is sharper and slower.
- modes: how many frequencies (6). min_safety: a safety factor under it is a finding (1).
- bodies: only these parts. view: "iso" (or any view of cad_render_view) adds a picture of the bent shape coloured by field:
  "vonMises" (default), "displacement" or "safety".
- study may also be the name of a study a person stored in the part studio's Simulation panel.

A whole call:
  cad_check { project, checks: ["stress"], study: {
    constraints: [{ type: "fixed", faces: [{ body: "Bracket", pick: "back" }] }],
    loads: [{ type: "force", faces: [{ body: "Bracket", pick: "top" }], force: [0, 0, -200] }],
    view: "iso" } }

The answer: the largest von Mises stress and where, the largest displacement, the lowest safety factor (yield
strength over stress; a part needs a material with a yield strength), the reaction at each constraint (they
cancel the loads), and per part its own numbers. Materials come from the parts (cad_edit_features { op:
"set_part", body, material }); a part without one is taken as steel and the answer says so.

Reading it:
- A model that is not held in every direction is refused, with how many rigid motions are free: fix a face, or
  add "sliding" or "direction" constraints until nothing can move. Parts that do not touch are not joined.
- quality says how many elements the thinnest wall is across. Under about 2 the stresses in that wall are
  rough: raise elements. Deflections converge much sooner than stresses.
- The peak stress at a sharp inside corner, or at the rim of a fixed face, keeps growing with the mesh. It is
  not real: add the fillet the part will have, or read the stress a little away.
- It is linear: no contact, no buckling, no yielding. A deflection that is not small beside the wall's
  thickness is beyond it.
- Method: a grid of 8-node brick elements with incompatible bending modes, its planes on the model's flat faces,
  cut cells weighted by how full they are; multigrid conjugate gradients. A cantilever's deflection is within 1 %
  of beam theory, a hole's stress concentration within a few % at the default mesh.
`;

addReference("simulation", "Stress and natural frequencies: cad_check \"stress\" and \"modal\"", simulationReference);
