// simulation-run.ts — a structural study of the model the page is showing: linear static stress, or natural
// frequencies (simulation/run.ts; the method and its limits are described there and in simulation/solve.ts).
//
//   await kernel.call("simulation-run", {
//     study: { kind: "static" | "modal", bodies?: [ids] | null, constraints: […], loads: […], settings: {…} },   // simulation/study.ts
//     materials: { "<body id>": { name, E (MPa), nu, density (g/cm³), yield (MPa) | null } },                    // study.ts mechanicalOf
//     field?: "vonMises" | "displacement" | "safety" | "principal1" | "principal2" | "principal3",                // static; vonMises when left out
//     mode?: 0,                    // modal: which mode `values` and `deformed` are of
//     values?: true,               // one number per vertex of each body's mesh, as the analysis services give them
//     deformed?: true | <scale>,   // the mesh's positions moved by the displacement × scale (true: a scale that shows)
//     cached?: true })             // only what is already worked out: { cached: false } when the study must be run
//
//   → static: { kind, cached, field, solver, max: { displacement, vonMises, safety? }, reactions, applied, imbalance, energy,
//               quality, materials, warnings, scale?, bodies: [{ body, rev, min, max, values?, deformed? }] }
//   → modal:  { kind, cached, mode, solver, frequencies: [Hz…], free, quality, materials, warnings, scale?,
//               bodies: [{ body, rev, min, max, values?, deformed? }] }
//
// Millimetres, newtons, MPa, hertz.  `values` is a Float32Array in the order of the body's own mesh at that
// `rev` (NaN where a vertex found no material), `deformed` a Float32Array of positions in the same order.
// The answer is kept for as long as the bodies, their materials and the study stay the same, so asking for
// another field or another mode costs nothing; it is never stored in the document.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { runStudy, SimError, type SimBody, type StudyResult } from "../simulation/run";
import { studyDef, type Mechanical } from "../simulation/study";
import { bodiesAsked, meshOf } from "./_analysis";

const FIELDS = ["vonMises", "displacement", "safety", "principal1", "principal2", "principal3"] as const;
type Field = typeof FIELDS[number];

const kept: { key: string; result: StudyResult; positions: Map<string, Float32Array> }[] = [];

const material = (m: unknown): Mechanical | null => {
  const r = m as Partial<Mechanical> | null;
  if (!r || typeof r !== "object" || !(typeof r.E === "number" && r.E > 0) || !(typeof r.nu === "number" && r.nu >= 0 && r.nu < 0.5) || !(typeof r.density === "number" && r.density > 0)) return null;
  return { name: String(r.name || "Material"), E: r.E, nu: r.nu, density: r.density, yield: typeof r.yield === "number" && r.yield > 0 ? r.yield : null, assumed: !!r.assumed };
};
const STEEL: Mechanical = { name: "Steel", E: 200000, nu: 0.29, density: 7.85, yield: 250, assumed: true };

function range(v: Float32Array): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < v.length; i++) { const x = v[i]; if (x < lo) lo = x; if (x > hi) hi = x; }
  return lo <= hi ? [lo, hi] : [0, 0];
}

export default defineService({
  name: "simulation-run",
  run(ctx, args) {
    const a = (args || {}) as { study?: unknown; materials?: { [id: string]: unknown }; field?: string; mode?: number; values?: boolean; deformed?: boolean | number; cached?: boolean };
    const def = studyDef(a.study);
    const bodies = bodiesAsked(ctx, { bodies: def.bodies }).filter((b) => !b.sheet);
    if (!bodies.length) throw ctx.fail("A study needs solid parts: there are only surfaces here.");
    const materials = bodies.map((b) => material(a.materials && a.materials[b.id]) || STEEL);
    const key = JSON.stringify({ def, bodies: bodies.map((b) => [b.id, b.rev]), materials });
    let hit = kept.find((k) => k.key === key);
    const cached = !!hit;
    if (!hit) {
      if (a.cached) return { cached: false } as unknown as Json;
      const meshes = bodies.map((b) => meshOf(ctx, b));
      const input: SimBody[] = bodies.map((b, i) => ({ id: b.id, name: b.name, positions: meshes[i].positions, indices: meshes[i].indices, faces: meshes[i].faces, material: materials[i] }));
      let result: StudyResult;
      try { result = runStudy(input, def); } catch (e) { if (e instanceof SimError) throw ctx.fail(e.message); throw e; }
      hit = { key, result, positions: new Map(bodies.map((b, i) => [b.id, meshes[i].positions])) };
      kept.unshift(hit); kept.length = Math.min(kept.length, 3);
    }
    const r = hit.result;
    const fields = r.kind === "static" ? r.bodies.map((b) => ({ body: b.body, vectors: b.vectors, values: b.fields })) : null;
    const mode = r.kind === "modal" ? Math.max(0, Math.min(r.modes.length - 1, Math.round(a.mode || 0))) : 0;
    const field: Field = FIELDS.includes(a.field as Field) ? (a.field as Field) : "vonMises";
    // the scale a deformed shape is drawn at: a tenth of the model's size at its largest movement, unless one is given
    let scale = typeof a.deformed === "number" && Number.isFinite(a.deformed) ? a.deformed : 0;
    if (a.deformed && !scale) {
      let size = 0, top = 0;
      const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (const p of hit.positions.values()) for (let i = 0; i < p.length; i += 3) for (let c = 0; c < 3; c++) { if (p[i + c] < box[c]) box[c] = p[i + c]; if (p[i + c] > box[c + 3]) box[c + 3] = p[i + c]; }
      size = Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]);
      top = r.kind === "static" ? r.max.displacement.value : 1;
      scale = top > 0 ? (0.1 * size) / top : 1;
    }
    const out = bodies.map((b) => {
      const vectors = r.kind === "static" ? fields!.find((f) => f.body === b.id)!.vectors : r.modes[mode]?.bodies.find((f) => f.body === b.id)?.vectors;
      const values = r.kind === "static" ? (fields!.find((f) => f.body === b.id)!.values[field] || null) : r.modes[mode]?.bodies.find((f) => f.body === b.id)?.values || null;
      const [min, max] = values ? range(values) : [0, 0];
      let deformed: Float32Array | undefined;
      if (a.deformed && vectors) {
        const p = hit!.positions.get(b.id)!;
        deformed = new Float32Array(p.length);
        for (let i = 0; i < p.length; i++) deformed[i] = p[i] + (Number.isFinite(vectors[i]) ? vectors[i] * scale : 0);
      }
      // copies: what is returned is transferred to the page, and the kept answer must stay whole
      return { body: b.id, rev: b.rev, min, max, ...(a.values && values ? { values: values.slice() } : {}), ...(deformed ? { deformed } : {}) };
    });
    if (r.kind === "static") {
      if (field === "safety" && !out.some((b) => b.max > 0)) throw ctx.fail("A safety factor needs a yield strength: give the parts a material that has one.");
      const { bodies: _b, ...summary } = r;
      return { ...summary, cached, field, ...(a.deformed ? { scale } : {}), bodies: out } as unknown as Json;
    }
    const { modes: _m, ...summary } = r;
    return { ...summary, cached, mode, frequencies: r.modes.map((m) => m.frequency), ...(a.deformed ? { scale } : {}), bodies: out } as unknown as Json;
  },
});
