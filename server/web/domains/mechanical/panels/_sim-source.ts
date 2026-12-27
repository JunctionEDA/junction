// _sim-source.ts — what the viewport draws of a structural study (simulation/): the field or mode as a colour map
// with its range, unit and yield line, and the marks of its constraints, loads and extremes
// (viewport/fieldshow.tsx FieldSource).  Pure, so a node test reads it; panels/simulation.tsx hands it over.
// (Not a panel: the leading underscore keeps it out of the generated registry.)
import { mm } from "../inspect/measure-format";
import type { ShownResult } from "../simulation/session";
import type { FaceRef, StudyItem } from "../simulation/study";
import type { FieldSource } from "../viewport/fieldshow";
import { finiteRange } from "../viewport/fieldmap";
import type { Mark } from "../viewport/simmarks";

/** The fields a stress study can be coloured by, with their legend's words and unit. */
export const FIELDS: { id: string; label: string; title: string; unit: string }[] = [
  { id: "vonMises", label: "Von Mises stress", title: "Von Mises stress", unit: "MPa" },
  { id: "displacement", label: "Deflection", title: "Deflection", unit: "mm" },
  { id: "safety", label: "Safety factor", title: "Safety factor", unit: "" },
  { id: "principal1", label: "Principal stress 1 (largest)", title: "Principal stress 1", unit: "MPa" },
  { id: "principal2", label: "Principal stress 2", title: "Principal stress 2", unit: "MPa" },
  { id: "principal3", label: "Principal stress 3 (smallest)", title: "Principal stress 3", unit: "MPa" },
];
/** a safety factor's map stops here: above it everything is safe alike */
export const SAFETY_CAP = 10;
const sig = (v: number, digits = 4): string => (Number.isFinite(v) ? String(Number(v.toPrecision(digits))) : "–");
type Entry = { id: string; type: string; faces?: FaceRef[]; [k: string]: unknown };

/** The marks of a study's constraints and loads, and of a result's extremes. */
export function studyMarks(study: StudyItem | null, r: ShownResult | null): Mark[] {
  const out: Mark[] = [];
  if (!study) return out;
  const v3 = (v: unknown, d: [number, number, number]): [number, number, number] => (Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number") ? [v[0], v[1], v[2]] : d);
  for (const c of (study.constraints || []) as unknown as Entry[]) {
    const faces = c.faces || [];
    if (faces.length) out.push({ kind: "held", type: c.type === "sliding" ? "sliding" : c.type === "direction" ? "direction" : "fixed", faces, dir: c.type === "direction" ? v3(c.direction, [0, 0, 1]) : undefined });
  }
  if (study.kind === "static") for (const l of (study.loads || []) as unknown as Entry[]) {
    const faces = l.faces || [];
    if (l.type === "gravity") out.push({ kind: "gravity", dir: v3(l.acceleration, [0, 0, -9.80665]) });
    else if (!faces.length) continue;
    else if (l.type === "pressure") { if (typeof l.pressure === "number" && l.pressure !== 0) out.push({ kind: "pressure", faces }); }
    else if (l.type === "moment") out.push({ kind: "moment", faces, axis: v3(l.moment, [0, 0, 1]) });
    else { const f = v3(l.force, [0, 0, 0]); if (Math.hypot(...f) > 0) out.push({ kind: "force", faces, dir: f }); }
  }
  if (r && r.kind === "static" && r.max) {
    out.push({ kind: "dot", at: r.max.vonMises.at as [number, number, number], label: `Max stress ${sig(r.max.vonMises.value)} MPa` });
    out.push({ kind: "dot", at: r.max.displacement.at as [number, number, number], label: `Max deflection ${mm(r.max.displacement.value)}`, tone: "ink" });
  }
  return out;
}

/** What the viewport draws of a result: the field or mode, its range and unit, the yield line, the marks. */
export function simulationSource(study: StudyItem | null, r: ShownResult, field: string, mode: number): FieldSource {
  const bodies = r.bodies.map((b) => ({ body: b.body, rev: b.rev, values: b.values || null, deformed: b.deformed || null }));
  let [min, max] = r.bodies.length ? [Math.min(...r.bodies.map((b) => b.min)), Math.max(...r.bodies.map((b) => b.max))] : [0, 0];
  if (!Number.isFinite(min) || !Number.isFinite(max)) [min, max] = finiteRange(r.bodies.map((b) => b.values));
  const yields = r.materials.map((m) => m.yield).filter((y): y is number => typeof y === "number" && y > 0);
  const marks = studyMarks(study, r);
  if (r.kind === "modal") {
    const f = r.frequencies ? r.frequencies[mode] : undefined;
    return { owner: "simulation", title: `Mode ${mode + 1} shape`, unit: "", bodies, min, max, scale: r.scale, modal: true, neutral: "No material found", note: f !== undefined ? `${sig(f, 5)} Hz; the largest movement is 1` : "The largest movement is 1", marks };
  }
  const info = FIELDS.find((x) => x.id === field) || FIELDS[0];
  const src: FieldSource = { owner: "simulation", title: info.title, unit: info.unit, bodies, min, max, scale: r.scale, neutral: "No material found", marks };
  if (field === "safety") {
    src.invert = true;
    if (max > SAFETY_CAP) { src.max = Math.max(SAFETY_CAP, min + 1); src.capped = true; }
    src.marker = { value: 1, label: "Yield" };
  } else if ((field === "vonMises" || field === "principal1") && yields.length) {
    src.marker = { value: Math.min(...yields), label: `Yield ${sig(Math.min(...yields), 3)}` };
  }
  return src;
}

