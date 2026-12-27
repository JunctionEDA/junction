// _check-session.ts — the Manufacturing check panel's session: which check (3D printing, CNC milling, cut from
// sheet), its limits, running it in the worker (services/check-print.ts, check-cnc.ts, check-sheet.ts) with
// `values: true`, and the answer, which is handed to the viewport's colour map (viewport/fieldshow.tsx).  One per
// studio (`checksOf`).  A result goes stale when a body is rebuilt; it is run again when asked.  (Not a panel:
// the leading underscore keeps it out of the generated registry.)
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { Store, perStudio } from "../inspect/store";
import type { PartStudio } from "../ui/studio";
import { fieldShowOf, type FieldSource } from "../viewport/fieldshow";
import { finiteRange } from "../viewport/fieldmap";
import type { Mark } from "../viewport/simmarks";

export type CheckKind = "print" | "cnc" | "sheet";
export type Vec3 = [number, number, number];
/** "z", "-z", "x" … or a vector */
export type Direction = string | Vec3;

export interface Finding { kind: string; severity: "problem" | "warning" | "info"; text: string; face?: string; at?: Vec3; value?: number; limit?: number }
export interface Orientation { up: Vec3; face?: string; overhang_area: number; support_volume: number; bed_area: number; height: number }
export interface CheckBody {
  body: string; rev: number; findings: Finding[]; values?: Float32Array;
  // print
  overhang_area?: number; support_volume?: number; bed_area?: number; longest_bridge?: number; size?: Vec3; fits?: boolean; orientations?: Orientation[];
  // print, cnc
  min_wall?: number | null;
  // cnc
  unreachable_area?: number; min_internal_radius?: number | null;
  // sheet
  thickness?: number | null; min_web?: number | null; limits?: { min_hole: number; min_slot: number; min_web: number };
}
export interface CheckResult { kind: CheckKind; direction?: Vec3; setups?: Vec3[]; limits?: { [k: string]: unknown } | null; bodies: CheckBody[]; findings?: Finding[] }

export interface CheckOptions {
  print: { direction: Direction; max_overhang: number; max_bridge: number; nozzle: number; min_wall: number | null; min_hole: number; printer: Vec3; min_clearance: number };
  cnc: { setups: string[]; tool_diameter: number; max_depth_ratio: number; min_wall: number };
  sheet: { thickness: number | null; min_hole_ratio: number; min_slot_ratio: number; min_web_ratio: number };
}
export const DEFAULT_OPTIONS: CheckOptions = {
  print: { direction: "z", max_overhang: 45, max_bridge: 10, nozzle: 0.4, min_wall: null, min_hole: 2, printer: [220, 220, 250], min_clearance: 0.3 },
  cnc: { setups: ["z"], tool_diameter: 3, max_depth_ratio: 4, min_wall: 1 },
  sheet: { thickness: null, min_hole_ratio: 1, min_slot_ratio: 1, min_web_ratio: 1 },
};
export const CHECKS: { id: CheckKind; label: string; hint: string }[] = [
  { id: "print", label: "3D printing", hint: "Overhangs that need support, long bridges, thin walls, small holes, whether it fits the printer, and the best way up" },
  { id: "cnc", label: "CNC milling", hint: "Surfaces no setup's tool reaches, inside corners sharper than the cutter, deep pockets, thin walls" },
  { id: "sheet", label: "Cut from sheet", hint: "Laser, water jet or router: holes and slots too narrow for the sheet, strips too narrow to survive" },
];

export interface CheckState {
  kind: CheckKind;
  options: CheckOptions;
  busy: boolean; error: string;
  result: CheckResult | null;
  stale: boolean;
  /** the finding under the pointer in the list: its dot is drawn */
  hover: Finding | null;
}

const revs = (studio: PartStudio): string => JSON.stringify(studio.getState().bodies.filter((b) => !b.reference).map((b) => [b.id, b.rev]));

export class CheckSession extends Store<CheckState> {
  private seq = 0;
  private asked = "";
  constructor(readonly studio: PartStudio) {
    super({ kind: "print", options: JSON.parse(JSON.stringify(DEFAULT_OPTIONS)), busy: false, error: "", result: null, stale: false, hover: null });
    studio.subscribe(() => { if (this.state.result && !this.state.stale && revs(studio) !== this.asked) this.set({ stale: true }); });
  }

  setKind(kind: CheckKind): void { if (kind !== this.state.kind) { this.set({ kind }); if (this.state.result && this.state.result.kind !== kind) this.clear(); } }
  setOption<K extends CheckKind>(kind: K, patch: Partial<CheckOptions[K]>): void {
    this.set({ options: { ...this.state.options, [kind]: { ...this.state.options[kind], ...patch } } });
  }
  setHover(f: Finding | null): void { if (f !== this.state.hover) { this.set({ hover: f }); this.publish(false); } }

  /** The arguments the service is called with. */
  args(): { [k: string]: unknown } {
    const k = this.state.kind, o = this.state.options;
    if (k === "print") { const p = o.print; return { direction: p.direction, max_overhang: p.max_overhang, max_bridge: p.max_bridge, nozzle: p.nozzle, ...(p.min_wall ? { min_wall: p.min_wall } : {}), min_hole: p.min_hole, printer: p.printer, min_clearance: p.min_clearance, values: true }; }
    if (k === "cnc") { const c = o.cnc; return { setups: c.setups.length ? c.setups : ["z"], tool_diameter: c.tool_diameter, max_depth_ratio: c.max_depth_ratio, min_wall: c.min_wall, values: true }; }
    const s = o.sheet; return { ...(s.thickness ? { thickness: s.thickness } : {}), min_hole_ratio: s.min_hole_ratio, min_slot_ratio: s.min_slot_ratio, min_web_ratio: s.min_web_ratio, values: true };
  }

  async run(): Promise<void> {
    const st = this.studio.getState();
    if (st.editing || st.sketch) { this.set({ error: "Finish the feature or the sketch first." }); return; }
    const kind = this.state.kind, seq = ++this.seq, signature = revs(this.studio);
    this.set({ busy: true, error: "" });
    try {
      const r = await this.studio.kernel.call<Json>(`check-${kind}`, this.args() as unknown as Json) as unknown as Omit<CheckResult, "kind">;
      if (seq !== this.seq) return;
      this.asked = signature;
      this.set({ busy: false, result: { ...r, kind }, stale: revs(this.studio) !== signature, hover: null });
      this.publish(true);
    } catch (e) {
      if (seq !== this.seq) return;
      this.set({ busy: false, error: e instanceof Error ? e.message : String(e), result: null });
      fieldShowOf(this.studio).setSource("check", null);
    }
  }
  clear(): void { this.seq++; this.set({ result: null, error: "", busy: false, stale: false, hover: null }); fieldShowOf(this.studio).setSource("check", null); }

  /** Hand the answer to the viewport's colour map. */
  private publish(front: boolean): void {
    const src = checkSource(this.state.result, this.state.hover);
    if (src || front) fieldShowOf(this.studio).setSource("check", src, { front });
  }
}

/** Every finding of a result: those between bodies, then each body's, with the body they are on. */
export function allFindings(r: CheckResult | null): (Finding & { body?: string })[] {
  if (!r) return [];
  const out: (Finding & { body?: string })[] = [...(r.findings || [])];
  for (const b of r.bodies) for (const f of b.findings || []) out.push({ ...f, body: b.body });
  return out;
}

/** one list of bodies per answer, so a change of the marks alone leaves the colours as they are */
const painted = new WeakMap<CheckResult, FieldSource["bodies"]>();
/** What the viewport draws of a check's answer. */
export function checkSource(r: CheckResult | null, hover: Finding | null): FieldSource | null {
  if (!r) return null;
  let bodies = painted.get(r);
  if (!bodies) { bodies = r.bodies.map((b) => ({ body: b.body, rev: b.rev, values: b.values || null })); painted.set(r, bodies); }
  const marks: Mark[] = hover && hover.at ? [{ kind: "dot", at: hover.at, label: hover.kind.replace(/_/g, " ") }] : [];
  if (r.kind === "print") {
    const limit = r.limits && typeof r.limits.max_overhang === "number" ? (r.limits.max_overhang as number) : 45;
    return { owner: "check", title: "Overhang", unit: "°", bodies, min: 0, max: 90, marker: { value: limit, label: `Limit ${limit}°` }, note: "Degrees past upright, looking down: 0 needs nothing under it, 90 is a ceiling", marks };
  }
  if (r.kind === "cnc") return { owner: "check", title: "Tool reach", unit: "", bodies, min: 0, max: 1, states: ["Reached", "No tool reaches"], note: `${(r.setups || []).length || 1} setup${(r.setups || []).length === 1 ? "" : "s"}`, marks };
  const [lo, hi] = finiteRange(bodies.map((b) => b.values));
  const web = r.bodies.find((b) => b.limits)?.limits?.min_web;
  return { owner: "check", title: "Material behind a cut", unit: "mm", bodies, min: Math.min(lo, web ?? lo, 0), max: Math.max(hi, (web ?? 0) * 2, lo + 1e-3), invert: true, neutral: "Not a cut wall", ...(web ? { marker: { value: web, label: `Min web ${Number(web.toPrecision(3))}` } } : {}), marks };
}

export const checksOf = (studio: PartStudio): CheckSession => perStudio(studio, "manufacturing-check", (s) => new CheckSession(s));
