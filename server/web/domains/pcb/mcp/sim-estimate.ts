// mcp/sim-estimate.ts — glue between the simulate tool and the simulator's shared core (jx_sim on the schematic
// engine: eeschema/sim/sim_model_estimate.cpp and sim_probe.cpp).  The engine estimates the models and solves the
// wire currents; this file only splices its subcircuits into the netlist that is run and picks the vector values at
// one point of the run for the probe.  No number here is made up: every one comes from ngspice or the C++.

/** One part of the engine's "estimate" answer (SIM_MODEL_ESTIMATE::ToJson plus the instance line). */
export interface EstimatedPart {
  ref: string; kind: string; estimated: boolean; simulated: boolean; source: string; note: string;
  params: { name: string; value: number; unit: string; from: string }[];
  subckt?: string; spice?: string; line?: string; item?: string; currents?: Record<string, string>;
}

const lower = (s: string) => s.toLowerCase();

/**
 * The netlist with the engine's estimated models in it: the line the netlister wrote for each part that had no
 * model (an element with no model, which ngspice refuses) is dropped, and the estimate's subcircuit and instance
 * take its place before the .control / .end lines.  `items` are the netlister's items (name, ref).
 */
export function mergeEstimates(netlist: string, parts: EstimatedPart[], items: { name: string; ref: string }[]): { netlist: string; estimated: Record<string, unknown>[]; skipped: Record<string, unknown>[] } {
  const drop = new Set<string>();
  for (const p of parts) {
    for (const it of items) if (it.ref === p.ref && it.name) drop.add(lower(it.name));
    if (p.item) drop.add(lower(p.item));
  }
  const lines = netlist.split("\n").filter((l) => { const t = l.trim(); if (!t || t[0] === "." || t[0] === "*" || t[0] === "+") return true; return !drop.has(lower(t.split(/\s+/)[0]!)); });
  const add: string[] = []; const estimated: Record<string, unknown>[] = []; const skipped: Record<string, unknown>[] = [];
  for (const p of parts) {
    if (p.simulated && p.spice && p.line) {
      add.push(p.spice.trimEnd(), p.line.trimEnd());
      estimated.push({ ref: p.ref, kind: p.kind, source: p.source, note: p.note, params: Object.fromEntries(p.params.map((q) => [q.name, `${+q.value.toPrecision(4)}${q.unit ? " " + q.unit : ""} (${q.from})`])) });
    } else skipped.push({ ref: p.ref, kind: p.kind, why: p.note });
  }
  let at = lines.findIndex((l) => /^\s*\.(control|end)\b/i.test(l)); if (at < 0) at = lines.length;
  lines.splice(at, 0, ...add);
  return { netlist: lines.join("\n"), estimated, skipped };
}

/**
 * Every real vector's value at one point of a run: the operating point, or the sample of a transient or DC sweep
 * nearest `at` (the last one when `at` is not given).  The sweep is the first vector.
 */
export function vectorsAt(run: { kind: string; vectors: { name: string; re: number[] }[] }, at?: number): { index: number; at: number | null; values: Record<string, number> } {
  const sweep = run.vectors[0]; let index = 0;
  if (run.kind !== "op" && sweep && sweep.re.length) {
    index = sweep.re.length - 1;
    if (typeof at === "number" && Number.isFinite(at)) { let best = Infinity; sweep.re.forEach((x, i) => { const d = Math.abs(x - at); if (d < best) { best = d; index = i; } }); }
  }
  const values: Record<string, number> = {};
  for (const v of run.vectors) { const x = v.re[Math.min(index, v.re.length - 1)]; if (typeof x === "number" && Number.isFinite(x)) values[v.name] = x; }
  return { index, at: run.kind === "op" || !sweep ? null : sweep.re[index] ?? null, values };
}
