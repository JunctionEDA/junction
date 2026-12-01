// mcp/short.ts — shorter answers for the tools whose full answer runs to thousands of words (run_checks on a board with
// hundreds of violations, simulate_power on every rail): `limit` caps every list of the answer, `summary` keeps the
// verdict and the counts with only the first few rows.  The counts (by_kind, errors, more_*) always cover everything.

const VERBOSE = new Set(["tracks", "vias", "segments", "solver", "notes", "layers", "custom_rules", "heat_points", "air", "materials", "stackup"]);

/** Every list in the answer cut to `limit` rows (a list of numbers, a point, is left whole), with more_<key> saying how many were left out. */
export function capLists(v: any, limit: number, depth = 0): any {
  if (depth > 6 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => capLists(x, limit, depth + 1));
  const out: any = {};
  for (const [k, x] of Object.entries(v)) {
    if (Array.isArray(x) && x.length > limit && x.some((e) => e !== null && typeof e === "object")) {
      out[k] = x.slice(0, limit).map((e) => capLists(e, limit, depth + 1));
      const mk = v[`more_${k}`] === undefined || typeof v[`more_${k}`] === "number" ? `more_${k}` : `more_${k}_count`;   // (more_nets may already list names)
      out[mk] = (typeof v[mk] === "number" ? v[mk] : 0) + x.length - limit;
    } else if (!(k.startsWith("more_") && typeof out[k] === "number")) out[k] = capLists(x, limit, depth + 1);
  }
  return out;
}

/** run_checks: counts by kind always; violations errors first, cut to `limit` (5 with summary). */
export function shortChecks(res: any, a: { summary?: unknown; limit?: unknown }): any {
  if (!res || typeof res !== "object") return res;
  const summary = a.summary === true; const limit = typeof a.limit === "number" && a.limit >= 0 ? Math.floor(a.limit) : summary ? 5 : null;
  if (limit === null) return res;
  const out: any = Object.assign({}, res);
  for (const key of ["violations", "items", "rows"]) {
    const rows = res[key]; if (!Array.isArray(rows)) continue;
    if (key === "violations" && !res.by_kind) {   // the counts over every row, before the list is cut
      const by: Record<string, number> = {}, wb: Record<string, number> = {};
      for (const r of rows) { const d = r && r.severity === "error" ? by : wb; d[r.code] = (d[r.code] || 0) + 1; }
      out.by_kind = by; if (Object.keys(wb).length) out.warnings_by_kind = wb;
    }
    const sorted = rows.slice().sort((p: any, q: any) => Number(q && q.severity === "error") - Number(p && p.severity === "error"));
    out[key] = sorted.slice(0, limit);
    const total = key === "violations" && typeof res.errors === "number" && typeof res.warnings === "number" ? Math.max(rows.length, res.errors + res.warnings) : rows.length;
    if (total > limit) { out[`more_${key}`] = total - Math.min(limit, rows.length); delete out.truncated; }
  }
  if (summary) { delete out.custom_rules; if (typeof out.note === "string" && out.note.length > 200) out.note = out.note.slice(0, out.note.indexOf(".") + 1 || 200); }
  return out;
}

/** simulate_power / check_signal_integrity: with summary the verdict, the worst load, the findings and the counts;
 *  per-track, per-via and solver detail go.  `limit` caps every list (3 with summary). */
export function shortSim(res: any, a: { summary?: unknown; limit?: unknown }): any {
  if (!res || typeof res !== "object") return res;
  const summary = a.summary === true; const limit = typeof a.limit === "number" && a.limit >= 0 ? Math.floor(a.limit) : summary ? 3 : null;
  if (limit === null) return res;
  const strip = (o: any): any => {
    if (!o || typeof o !== "object" || Array.isArray(o)) return o;
    const r: any = {};
    for (const [k, v] of Object.entries(o)) {
      if (VERBOSE.has(k)) { if (Array.isArray(v) && v.length && (k === "tracks" || k === "vias")) { const over = v.filter((x: any) => x && x.over).length; if (over) r[`${k}_over_limit`] = over; } continue; }
      r[k] = k === "nets" && Array.isArray(v) ? v.map(strip) : v;
    }
    return r;
  };
  return capLists(summary ? strip(res) : res, limit);
}
