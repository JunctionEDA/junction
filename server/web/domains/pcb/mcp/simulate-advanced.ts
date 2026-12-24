// simulate-advanced.ts — the simulate tool's Monte Carlo and smoke modes over ngspice runs (the methods are
// sim/sim-analysis.ts, shared with the simulator frame): N runs with every R, C and L drawn from its tolerance, each
// run's .meas results and probe figures summarised with a yield against limits; and every part's voltage, current
// and power against its ratings.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { ToolError } from "../ai/design";
import { measNames, monteCarloValues, parseMeas, parseSpiceNumber, passiveElements, smokeCheck, spiceText, statsOf, withValues, type Stats, type Tolerances } from "../sim/sim-analysis";
import { eng, findVector, plotSvg, type SimRun, type Vector } from "./simulate";
import { optimize, type OptGoal, type OptParam } from "../sim/optimize";

type Runner = (netlist: string) => Promise<SimRun>;
const mag = (v: Vector, i: number) => (v.im ? Math.hypot(v.re[i]!, v.im[i]!) : Math.abs(v.re[i]!));

/** The figures of one signal a Monte Carlo summarises: final, min and max (or the AC peak and -3 dB point). */
export function figuresOf(run: SimRun, v: Vector, name: string): Record<string, number> {
  const n = v.re.length; if (!n) return {};
  if (run.kind === "op" || n === 1) return { [name]: v.re[0]! };
  if (run.kind === "ac") {
    const x = run.vectors[0]!.re; let pk = 0; for (let i = 1; i < n; i++) if (mag(v, i) > mag(v, pk)) pk = i;
    const db = (i: number) => 20 * Math.log10(Math.max(mag(v, i), 1e-300)); const ref = db(pk); let f3: number | null = null;
    for (let i = pk + 1; i < n; i++) if (db(i) <= ref - 3) { const a = db(i - 1) - (ref - 3), b = db(i) - (ref - 3); f3 = x[i - 1]! + ((x[i]! - x[i - 1]!) * a) / (a - b || 1); break; }
    return Object.assign({ [`${name}.peak_db`]: ref, [`${name}.peak_hz`]: x[pk]! }, f3 !== null ? { [`${name}.f_minus_3db`]: f3 } : {});
  }
  let lo = Infinity, hi = -Infinity; for (const y of v.re) { if (y < lo) lo = y; if (y > hi) hi = y; }
  return { [`${name}.end`]: v.re[n - 1]!, [`${name}.min`]: lo, [`${name}.max`]: hi };
}

export async function monteCarloRuns(netlist: string, items: { name: string; ref: string; fields?: Record<string, string> }[], probes: string[], mc: any, run: Runner, deadline: number): Promise<{ result: any; svg: string | null }> {
  const runs = Math.max(2, Math.min(200, Math.floor(Number(mc.runs) || 25)));
  const els = passiveElements(netlist); if (!els.length) throw new ToolError("Monte Carlo varies resistors, capacitors and inductors with a plain value, and this circuit has none.");
  const byName = new Map(items.map((i) => [i.name.toLowerCase(), i]));
  const tolerances: Tolerances = {}; for (const [k, v] of Object.entries(mc.tolerances || {})) { const t = typeof v === "number" ? (v >= 1 ? v / 100 : v) : parseFloat(String(v)) / (/%/.test(String(v)) || parseFloat(String(v)) >= 1 ? 100 : 1); if (isFinite(t)) tolerances[k] = t; }
  const parts = els.map((e) => { const it = byName.get(e.name.toLowerCase()); return { name: e.name, ref: it ? it.ref : e.name, kind: e.kind, value: e.value, fields: it ? it.fields : undefined }; });
  const values = monteCarloValues(parts, runs, { tolerances, distribution: mc.distribution === "gaussian" ? "gaussian" : "uniform", seed: Number.isFinite(mc.seed) ? Number(mc.seed) : 1 });
  const metas = measNames(netlist);
  const per: Record<string, (number | null)[]> = {}; let done = 0, errors = 0; const errText: string[] = [];
  const put = (k: string, v: number | null, i: number) => { (per[k] = per[k] || new Array(runs).fill(null))[i] = v; };
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++; if (i >= runs || Date.now() > deadline) return;
      try {
        const r = await run(withValues(netlist, values[i]!));
        for (const m of parseMeas(r.info)) if (!metas.length || metas.includes(m.name)) put(m.name, m.value, i);
        for (const pr of probes) { const v = findVector(r, pr); if (v) for (const [k, x] of Object.entries(figuresOf(r, v, pr))) put(k, x, i); }
        done++;
      } catch (e) { errors++; if (errText.length < 3) errText.push(e instanceof Error ? e.message : String(e)); }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (!done) throw new ToolError(`No Monte Carlo run finished. ${errText.join(" ")}`);
  const limits: Record<string, [number | null, number | null]> = {};
  for (const [k, v] of Object.entries(mc.limits || {})) if (Array.isArray(v)) limits[k.toLowerCase()] = [typeof v[0] === "number" ? v[0] : null, typeof v[1] === "number" ? v[1] : null];
  const stats: Record<string, Stats> = {};
  for (const [k, vs] of Object.entries(per)) stats[k] = statsOf(vs, vs[0] ?? null, limits[k.toLowerCase()]);
  const fmt = (v: number) => (isFinite(v) ? eng(v) : String(v));
  const summary: Record<string, unknown> = {};
  for (const [k, s] of Object.entries(stats)) summary[k] = { nominal: s.nominal === null ? null : fmt(s.nominal), min: fmt(s.min), max: fmt(s.max), mean: fmt(s.mean), sigma: fmt(s.sigma), spread_pct: s.mean ? +((100 * (s.max - s.min)) / Math.abs(s.mean)).toFixed(2) : undefined, ...(s.yield !== undefined ? { yield_pct: +(s.yield * 100).toFixed(1), limits: s.limits } : {}), ...(s.failed ? { failed_runs: s.failed } : {}) };
  const allYield = Object.values(stats).filter((s) => s.yield !== undefined);
  let joint: number | undefined;
  if (allYield.length) { let pass = 0; for (let i = 0; i < runs; i++) if (Object.entries(per).every(([k, vs]) => { const l = limits[k.toLowerCase()]; const v = vs[i]; return !l || (v !== null && (l[0] === null || v >= l[0]) && (l[1] === null || v <= l[1])); })) pass++; joint = +(100 * pass / runs).toFixed(1); }
  const tolUsed: Record<string, string> = {}; for (const p of parts.slice(0, 40)) { const base = values[0]!.get(p.name)!; let lo = Infinity, hi = -Infinity; for (const m of values) { const v = m.get(p.name)! / base; if (v < lo) lo = v; if (v > hi) hi = v; } tolUsed[p.ref] = `${spiceText(base)} ±${+(Math.max(1 - lo, hi - 1) * 100).toFixed(2)} %`; }
  const result: any = { monte_carlo: { runs, finished: done, failed: errors || undefined, stopped_early: done + errors < runs ? "the time ran out" : undefined, distribution: mc.distribution === "gaussian" ? "gaussian (tolerance at 3 sigma)" : "uniform", seed: Number.isFinite(mc.seed) ? Number(mc.seed) : 1, yield_pct: joint, measures: summary, varied: tolUsed, errors: errText.length ? errText : undefined } };
  if (!Object.keys(summary).length) result.monte_carlo.note = "Nothing was measured: add .meas lines to the netlist or the schematic's simulation text, or pass probes.";
  // the picture: the first quantity's distribution as a step plot (text drawn as paths like the other plots)
  const first = (mc.plot && per[mc.plot]) ? mc.plot : Object.keys(per)[0];
  const svg = first ? histogramSvgSteps(per[first]!, stats[first]!, `Monte Carlo, ${done} runs: ${first}`) : null;
  return { result, svg };
}

/** A histogram as one stepped trace (plotSvg draws lines; a bar's top is a flat step). */
export function histogramSvgSteps(values: (number | null)[], st: Stats, heading: string): string {
  const ok = values.filter((v): v is number => v !== null && isFinite(v)); let lo = st.min, hi = st.max;
  if (st.limits) { if (st.limits[0] !== null) lo = Math.min(lo, st.limits[0]); if (st.limits[1] !== null) hi = Math.max(hi, st.limits[1]); }
  if (!(hi > lo)) { const d = Math.abs(hi) * 0.01 || 1; lo -= d; hi += d; }
  const bins = Math.max(5, Math.min(30, Math.round(Math.sqrt(ok.length) * 1.5))); const c = new Array(bins).fill(0);
  for (const v of ok) c[Math.min(bins - 1, Math.max(0, Math.floor(((v - lo) / (hi - lo)) * bins)))]++;
  const x: number[] = [], y: number[] = []; const w = (hi - lo) / bins;
  for (let i = 0; i < bins; i++) { x.push(lo + i * w, lo + (i + 1) * w); y.push(c[i], c[i]); }
  const traces = [{ name: "runs", color: "#0969da", y }];
  if (st.limits) for (const l of st.limits) if (l !== null) { /* the limits are shown in the heading */ }
  return plotSvg(x, [{ title: "Runs", unit: "", traces }], "", false, `${heading}${st.limits ? ` (limits ${st.limits.map((l) => (l === null ? "-" : eng(l))).join(" to ")}, yield ${((st.yield || 0) * 100).toFixed(1)} %)` : ""}`);
}

export function smokeOf(netlist: string, run: SimRun, items: { name: string; ref: string; fields?: Record<string, string> }[], derate: number): any {
  const vectors = new Map<string, number[]>(); for (const v of run.vectors) vectors.set(v.name.toLowerCase(), v.re);
  const x = run.kind === "tran" ? run.vectors[0]!.re : null;
  const r = smokeCheck(netlist, items, vectors, x, derate);
  const unit = (q: string) => (q === "power" ? "W" : q === "current" ? "A" : "V");
  const row = (s: any) => ({ ref: s.ref, quantity: s.quantity, peak: eng(s.peak, unit(s.quantity)), average: s.average === undefined ? undefined : eng(s.average, unit(s.quantity)), rating: eng(s.rating, unit(s.quantity)), derated_limit: eng(s.derated, unit(s.quantity)), use_pct: Math.round(s.use * 100), rating_from: s.source || undefined });
  return { smoke: { derating_pct: Math.round(derate * 100), checked_parts: r.checked, overstressed: r.over.map(row), highest: r.rows.filter((s) => !s.over).slice(0, 12).map(row), unrated: r.unrated.length ? r.unrated.slice(0, 40) : undefined,
    note: r.unrated.length ? "Unrated parts have no rating to check against: give them a Voltage, Power or Current field (\"16V\", \"0.1W\", \"2A\"); a capacitor's voltage can also be written in its value (\"10u 16V\") and a resistor's power comes from its package size." : undefined } };
}

/** The simulate tool's optimize mode (sim/optimize.ts): part values (an R, C or L by its reference) or .param values
 *  moved inside their bounds until the goals are met, the best set of values and its measurements returned. */
export async function optimizeRuns(netlist: string, items: { name: string; ref: string }[], probes: string[], o: any, run: Runner, deadline: number): Promise<any> {
  const num = (v: unknown): number | null => (typeof v === "number" ? v : parseSpiceNumber(String(v ?? "")));
  const els = passiveElements(netlist); const byRef = new Map(items.map((i) => [i.ref.toLowerCase(), i.name]));
  const params: (OptParam & { element?: string })[] = [];
  for (const p of Array.isArray(o.params) ? o.params.slice(0, 8) : []) {
    const name = String(p.name || p.ref || "").trim(); const min = num(p.min), max = num(p.max);
    if (!name || min === null || max === null) throw new ToolError("optimize.params: each is {name, min, max, series?}: a part reference (R1) or a .param name, with SPICE values (\"1k\", 4.7e-6).");
    const elName = byRef.get(name.toLowerCase()) || name; const el = els.find((e) => e.name.toLowerCase() === elName.toLowerCase());
    const series = typeof p.series === "string" && /^E(6|12|24|48|96|192)$/i.test(p.series) ? (p.series.toUpperCase() as OptParam["series"]) : null;
    const start = el ? el.value : num(p.start) ?? undefined;
    if (!el && !new RegExp(`\\{\\s*${name}\\b|=\\s*${name}\\b`, "i").test(netlist)) throw new ToolError(`optimize: "${name}" is neither a resistor, capacitor or inductor of the circuit nor a {${name}} parameter it uses.`);
    params.push({ name, min, max, start: start ?? undefined, series, element: el ? el.name : undefined });
  }
  if (!params.length) throw new ToolError("optimize.params lists the values to move, e.g. [{\"name\": \"R2\", \"min\": \"1k\", \"max\": \"100k\", \"series\": \"E96\"}].");
  const goals: OptGoal[] = [];
  for (const g of Array.isArray(o.goals) ? o.goals.slice(0, 6) : []) {
    const measure = String(g.measure || "").trim(); if (!measure) continue;
    const target = g.target === undefined ? undefined : num(g.target);
    goals.push({ measure: measure.toLowerCase(), ...(target !== null && target !== undefined ? { target } : g.maximize ? { maximize: true } : { minimize: true }), weight: typeof g.weight === "number" ? g.weight : 1 });
  }
  if (!goals.length) throw new ToolError("optimize.goals lists what to aim for: [{measure: \"vout\" (a .meas name, or a probe figure like \"V(out).end\"), target: 3.3}] or {measure, minimize: true}.");
  const withAll = (values: Record<string, number>) => {
    const pv = new Map<string, number>(); const lines: string[] = [];
    for (const p of params) { const v = values[p.name]!; if (p.element) pv.set(p.element, v); else lines.push(`.param ${p.name}=${spiceText(v)}`); }
    let text = withValues(netlist, pv);
    if (lines.length) { const ls = text.split("\n").filter((l) => !params.some((p) => !p.element && new RegExp(`^\\s*\\.param\\s+${p.name}\\s*=`, "i").test(l))); let end = ls.findIndex((l) => /^\s*\.end\s*$/i.test(l)); if (end < 0) end = ls.length; ls.splice(end, 0, ...lines); text = ls.join("\n"); }
    return text;
  };
  const evaluate = async (values: Record<string, number>) => {
    const r = await run(withAll(values)); const m: Record<string, number | null> = {};
    for (const x of parseMeas(r.info)) m[x.name] = x.value;
    for (const pr of probes.concat(goals.map((g) => g.measure.replace(/\.(end|min|max|peak_db|peak_hz|f_minus_3db)$/i, "")))) { const v = findVector(r, pr); if (v) for (const [k, x] of Object.entries(figuresOf(r, v, pr))) m[k.toLowerCase()] = x; }
    return m;
  };
  const res = await optimize(params, goals, evaluate, { maxEvaluations: Number(o.max_runs) || 60, deadline });
  const show = (st: { values: Record<string, number>; measures: Record<string, number | null>; cost: number }) => ({ values: Object.fromEntries(Object.entries(st.values).map(([k, v]) => [k, eng(v)])), measures: Object.fromEntries(goals.map((g) => [g.measure, st.measures[g.measure] === null || st.measures[g.measure] === undefined ? null : eng(st.measures[g.measure]!)])), cost: +st.cost.toPrecision(4) });
  return { optimize: { runs: res.evaluations, converged: res.converged, stopped: res.stopped, goals: goals.map((g) => ({ measure: g.measure, aim: g.target !== undefined ? `= ${eng(g.target)}` : g.maximize ? "as large as possible" : "as small as possible" })),
    start: show(res.start), best: show(res.best), ideal: res.snapped ? show(res.ideal) : undefined, standard_values: res.snapped ? "best holds standard values of each series (the best of the values just below and above the ideal); ideal is the unrounded optimum" : undefined,
    note: "Nothing in the design was changed. Set the values with apply_changes (set_field Value on each part) once the person agrees." } };
}
