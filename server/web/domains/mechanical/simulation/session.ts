// session.ts — structural studies in the part studio page: which study is shown, running it in the worker
// (services/simulation-run.ts), and the last answer.  One per open studio (`simulationOf`).
//
// The answer is held here for whoever draws it: `getState().result.bodies[i].values` is one number per vertex of
// that body's mesh at `rev` (the convention of the analysis services), `deformed` the moved positions, `min` and
// `max` the range to colour by.  A result is marked stale as soon as the model, a material or the study changes;
// it is run again when asked, never by itself (a run takes seconds).
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { Store, perStudio } from "../inspect/store";
import type { PartStudio } from "../ui/studio";
import type { Extreme, Quality, SolverReport } from "./run";
import { mechanicalOf, studiesOf, studyDef, type StudyItem } from "./study";

export interface ShownBody { body: string; rev: number; min: number; max: number; values?: Float32Array; deformed?: Float32Array }
export interface ShownResult {
  kind: "static" | "modal"; cached: boolean; field?: string; mode?: number; scale?: number;
  solver: SolverReport; quality: Quality; warnings: string[];
  max?: { displacement: Extreme; vonMises: Extreme; safety?: Extreme };
  reactions?: { constraint: string; type: string; force: [number, number, number]; nodes: number }[];
  applied?: [number, number, number]; imbalance?: number; energy?: number;
  frequencies?: number[]; free?: number;
  materials: { body: string; name: string; youngs: number; poisson: number; yield: number | null; assumed: boolean }[];
  bodies: ShownBody[];
}
export interface SimulationState {
  /** the study the panel shows */
  study: string | null;
  busy: boolean;
  error: string;
  /** the answer to `of` (a study's id), and whether the model or the study has changed since */
  result: ShownResult | null; of: string | null; stale: boolean;
  field: string; mode: number;
}

export class SimulationSession extends Store<SimulationState> {
  private seq = 0;
  private asked = "";
  constructor(readonly studio: PartStudio) {
    super({ study: null, busy: false, error: "", result: null, of: null, stale: false, field: "vonMises", mode: 0 });
    studio.subscribe(() => { if (this.state.result && !this.state.stale && this.signature(this.state.of) !== this.asked) this.set({ stale: true }); });
  }

  /** The study shown: the chosen one while it exists, else the first. */
  current(): StudyItem | null {
    const all = studiesOf(this.studio.doc);
    return all.find((s) => s.id === this.state.study) || all[0] || null;
  }
  show(id: string | null): void { this.set({ study: id }); }

  private args(item: StudyItem): { study: Json; materials: Json } {
    const def = studyDef(item), all = this.studio.getState().bodies.filter((b) => !b.reference);
    const ids = def.bodies || all.map((b) => b.id), materials: { [id: string]: Json } = {};
    for (const id of ids) materials[id] = mechanicalOf(this.studio.doc, id) as unknown as Json;
    return { study: def as unknown as Json, materials };
  }
  private signature(id: string | null): string {
    const item = id ? (this.studio.doc?.items.get(id) as StudyItem | undefined) : undefined;
    if (!item) return "";
    return JSON.stringify([this.args(item), this.studio.getState().bodies.map((b) => [b.id, b.rev])]);
  }

  /** Run the shown study (or show another field or mode of the answer already there). */
  async run(o: { field?: string; mode?: number } = {}): Promise<void> {
    const item = this.current(); if (!item) return;
    const st = this.studio.getState();
    if (st.editing || st.sketch) { this.set({ error: "Finish the feature or the sketch first." }); return; }
    const seq = ++this.seq, field = o.field || this.state.field, mode = o.mode ?? this.state.mode;
    this.set({ busy: true, error: "", field, mode });
    const signature = this.signature(item.id);
    try {
      const r = await this.studio.kernel.call<Json>("simulation-run", { ...this.args(item), field, mode, values: true, deformed: true } as unknown as Json) as unknown as ShownResult;
      if (seq !== this.seq) return;
      this.asked = signature;
      this.set({ busy: false, result: r, of: item.id, stale: this.signature(item.id) !== signature });
    } catch (e) {
      if (seq !== this.seq) return;
      this.set({ busy: false, error: e instanceof Error ? e.message : String(e), result: null, of: null });
    }
  }
  clear(): void { this.seq++; this.set({ result: null, of: null, error: "", busy: false, stale: false }); }
}

export const simulationOf = (studio: PartStudio): SimulationSession => perStudio(studio, "simulation", (s) => new SimulationSession(s));
