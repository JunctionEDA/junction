// sim/optimize.ts — the simulator's parameter optimizer (PSpice Advanced Analysis "Optimizer", Altium's
// parameter sweep with goals): part values or .param values are moved inside their bounds until a measurement hits
// its goal (a target value, as small or as large as possible), then snapped to a standard E-series value when the
// person asks for parts that can be bought.  The simulator frame (sim/frame.ts, Simulate > Optimize...) and the MCP
// simulate tool (optimize) both run it; each supplies the evaluation, which runs the circuit once with given values.

/** One value the optimizer may move: a part (R1) or a parameter ({gain}), between min and max. */
export interface OptParam { name: string; min: number; max: number; start?: number; series?: "E6" | "E12" | "E24" | "E48" | "E96" | "E192" | null }
/** What it aims for: a measurement equal to target, or as small (minimize) or as large (maximize) as it goes. */
export interface OptGoal { measure: string; target?: number; minimize?: boolean; maximize?: boolean; weight?: number }
export interface OptStep { values: Record<string, number>; measures: Record<string, number | null>; cost: number }
export interface OptResult { best: OptStep; ideal: OptStep; start: OptStep; evaluations: number; history: OptStep[]; snapped?: OptStep; converged: boolean; stopped?: string }
export type Evaluate = (values: Record<string, number>) => Promise<Record<string, number | null>>;

const SERIES_N: Record<string, number> = { E6: 6, E12: 12, E24: 24, E48: 48, E96: 96, E192: 192 };
// IEC 60063: E6 to E24 are not the rounded geometric series, so they are listed; E48 and up round to three figures
const E24 = [1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0, 3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1];
const E192_FIX: Record<number, number> = { 919: 920 };   // the one E192 value that is not the rounded series
/** The mantissas (1 to 10) of an E series. */
export function seriesMantissas(series: string): number[] {
  const n = SERIES_N[series]; if (!n) return [];
  if (n <= 24) return E24.filter((_, i) => i % (24 / n) === 0);
  const out: number[] = [];
  for (let i = 0; i < n; i++) { let v = Math.round(100 * Math.pow(10, i / n)); v = E192_FIX[v] || v; out.push(v / 100); }
  return out;
}
/** The E-series values next to v (the one at or below, the one above), and the nearest. */
export function snapToSeries(v: number, series: string): { nearest: number; below: number; above: number } {
  const ms = seriesMantissas(series); if (!ms.length || !(v > 0)) return { nearest: v, below: v, above: v };
  const dec = Math.floor(Math.log10(v));
  const all: number[] = []; for (const d of [dec - 1, dec, dec + 1]) for (const x of ms) all.push(+(x * Math.pow(10, d)).toPrecision(4));
  all.sort((a, b) => a - b);
  let below = all[0]!, above = all[all.length - 1]!;
  for (const x of all) { if (x <= v * (1 + 1e-9)) below = x; if (x >= v * (1 - 1e-9)) { above = x; break; } }
  const nearest = Math.abs(Math.log(v / below)) <= Math.abs(Math.log(above / v)) ? below : above;
  return { nearest, below, above };
}

/** How far a set of measurements is from the goals: 0 when every target is met.  A failed measurement costs 1e6. */
export function costOf(goals: OptGoal[], m: Record<string, number | null>): number {
  let c = 0;
  for (const g of goals) {
    const v = m[g.measure.toLowerCase()] ?? m[g.measure]; const w = g.weight ?? 1;
    if (v === null || v === undefined || !isFinite(v)) { c += 1e6; continue; }
    if (typeof g.target === "number") c += w * Math.pow((v - g.target) / (Math.abs(g.target) || 1), 2);
    else if (g.maximize) c -= w * v;
    else c += w * v;      // minimize
  }
  return c;
}

/** Nelder–Mead in log space (values spread over decades are moved by ratio), each value kept inside its bounds;
 *  then, for values with a series, the nearest standard values and their neighbours are tried and the best kept. */
export async function optimize(params: OptParam[], goals: OptGoal[], evaluate: Evaluate, o: { maxEvaluations?: number; tolerance?: number; deadline?: number; stop?: () => boolean } = {}): Promise<OptResult> {
  if (!params.length) throw new Error("Give at least one value to optimize.");
  if (!goals.length) throw new Error("Give at least one goal.");
  for (const p of params) if (!(p.min > 0 && p.max > p.min)) throw new Error(`${p.name}: the bounds must be positive with min below max.`);
  const maxEval = Math.max(4, Math.min(400, o.maxEvaluations ?? 60)); const tol = o.tolerance ?? 1e-4;
  const lo = params.map((p) => Math.log(p.min)), hi = params.map((p) => Math.log(p.max));
  const clampX = (x: number[]) => x.map((v, i) => Math.min(hi[i]!, Math.max(lo[i]!, v)));
  const toValues = (x: number[]): Record<string, number> => Object.fromEntries(params.map((p, i) => [p.name, +Math.exp(x[i]!).toPrecision(6)]));
  const history: OptStep[] = []; let evals = 0; let stopped: string | undefined;
  const out = (): boolean => { if (evals >= maxEval) { stopped = stopped || `${maxEval} evaluations`; return true; } if (o.deadline && Date.now() > o.deadline) { stopped = "the time ran out"; return true; } if (o.stop && o.stop()) { stopped = "stopped"; return true; } return false; };
  const run = async (values: Record<string, number>): Promise<OptStep> => {
    evals++; let measures: Record<string, number | null>;
    try { measures = await evaluate(values); } catch { measures = {}; }
    const step = { values, measures, cost: costOf(goals, measures) }; history.push(step); return step;
  };
  const f = async (x: number[]) => run(toValues(clampX(x)));
  const x0 = params.map((p, i) => (p.start && p.start > 0 ? Math.min(hi[i]!, Math.max(lo[i]!, Math.log(p.start))) : (lo[i]! + hi[i]!) / 2));
  const n = params.length;
  const simplex: { x: number[]; s: OptStep }[] = [{ x: x0, s: await f(x0) }];
  const start = simplex[0]!.s;
  for (let i = 0; i < n && !out(); i++) { const x = x0.slice(); const span = (hi[i]! - lo[i]!) * 0.25 || 0.1; x[i] = x[i]! + span > hi[i]! ? x[i]! - span : x[i]! + span; simplex.push({ x, s: await f(x) }); }
  let converged = false;
  while (simplex.length === n + 1 && !out()) {
    simplex.sort((a, b) => a.s.cost - b.s.cost);
    const best = simplex[0]!, worst = simplex[n]!, second = simplex[n - 1]!;
    if (Math.abs(worst.s.cost - best.s.cost) <= tol * (Math.abs(best.s.cost) + tol) || (goals.every((g) => typeof g.target === "number") && best.s.cost < 1e-8)) { converged = true; break; }
    const c = new Array(n).fill(0); for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) c[i] += simplex[k]!.x[i]! / n;
    const at = (t: number) => clampX(c.map((ci, i) => ci + t * (worst.x[i]! - ci)));
    const xr = at(-1); const r = await f(xr);
    if (r.cost < best.s.cost && !out()) { const xe = at(-2); const e = await f(xe); simplex[n] = e.cost < r.cost ? { x: xe, s: e } : { x: xr, s: r }; continue; }
    if (r.cost < second.s.cost) { simplex[n] = { x: xr, s: r }; continue; }
    if (out()) break;
    const xc = r.cost < worst.s.cost ? at(-0.5) : at(0.5); const cc = await f(xc);
    if (cc.cost < Math.min(r.cost, worst.s.cost)) { simplex[n] = { x: xc, s: cc }; continue; }
    for (let k = 1; k <= n && !out(); k++) { const x = simplex[k]!.x.map((v, i) => best.x[i]! + 0.5 * (v - best.x[i]!)); simplex[k] = { x, s: await f(x) }; }
  }
  simplex.sort((a, b) => a.s.cost - b.s.cost);
  let bestStep = history.reduce((b, s) => (s.cost < b.cost ? s : b), simplex[0]!.s);
  let snapped: OptStep | undefined;
  const withSeries = params.filter((p) => p.series);
  if (withSeries.length) {
    // every combination of the standard value below and above each value (2^k, at most 16 tries), the best kept
    const opts = params.map((p) => {
      const v = bestStep.values[p.name]!; if (!p.series) return [v];
      const s = snapToSeries(v, p.series); const inside = Array.from(new Set([s.below, s.above])).filter((x) => x >= p.min * 0.999 && x <= p.max * 1.001);
      return inside.length ? inside : [s.nearest];
    });
    let combos: number[][] = [[]];
    for (const vs of opts) { const next: number[][] = []; for (const c of combos) for (const v of vs) next.push(c.concat(v)); combos = next.slice(0, 16); }
    for (const c of combos) { const values = Object.fromEntries(params.map((p, i) => [p.name, c[i]!])); const s = await run(values); if (!snapped || s.cost < snapped.cost) snapped = s; }
  }
  // a value given a series must come out as a part that can be bought: the snapped set is the answer, the unrounded one the ideal
  const ideal = bestStep; if (snapped) bestStep = snapped;
  return { best: bestStep, ideal, start, evaluations: evals, history, snapped, converged, stopped };
}

/** "R1=1k..100k E96", "gain=1..10" as an OptParam (the value text uses SPICE suffixes). */
export function parseParamSpec(text: string, parse: (s: string) => number | null): OptParam | null {
  const m = /^\s*([A-Za-z_][\w.]*)\s*[=:]\s*([^\s.][^\s]*?)\s*(?:\.\.|to|-)\s*([^\s]+)(?:\s+(E6|E12|E24|E48|E96|E192))?\s*$/i.exec(text);
  if (!m) return null; const min = parse(m[2]!), max = parse(m[3]!); if (min === null || max === null) return null;
  return { name: m[1]!, min, max, series: m[4] ? (m[4].toUpperCase() as OptParam["series"]) : null };
}
/** "V(out)=2.5", "min ripple", "max gain" as an OptGoal. */
export function parseGoalSpec(text: string, parse: (s: string) => number | null): OptGoal | null {
  const t = text.trim(); let m = /^(min(?:imi[sz]e)?|max(?:imi[sz]e)?)\s+(.+)$/i.exec(t);
  if (m) return /^min/i.test(m[1]!) ? { measure: m[2]!.trim(), minimize: true } : { measure: m[2]!.trim(), maximize: true };
  m = /^(.+?)\s*=\s*([^=]+)$/.exec(t); if (!m) return null; const v = parse(m[2]!.trim()); if (v === null) return null;
  return { measure: m[1]!.trim(), target: v };
}
