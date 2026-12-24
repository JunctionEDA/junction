// sim-analysis.ts — what PSpice's Advanced Analysis adds over a single simulation, for ngspice runs:
//   - .meas results read out of ngspice's listing ("name = value at= ..." / "targ= ... trig= ..." / "failed"),
//   - Monte Carlo: every resistor, capacitor and inductor drawn from its tolerance (its Tolerance field, else a
//     default per kind), uniform as PSpice's DEV is by default or Gaussian with the tolerance at 3 sigma, the runs
//     summarised per measured quantity (min, max, mean, sigma, and the yield against the limits given),
//   - smoke analysis: each part's voltage, current and power across the run against its ratings (fields such as
//     "Voltage", "Power" or "Current", a voltage written in the value like "10u 16V", or a resistor's package
//     rating), derated to a fraction of the maximum, as PSpice's smoke derating does.
// No DOM and no ngspice here: the simulator frame (frame.ts) and the MCP simulate tool (mcp/host.ts) run the
// circuits and hand the results to these functions.

const SI: Record<string, number> = { t: 1e12, g: 1e9, meg: 1e6, k: 1e3, m: 1e-3, mil: 25.4e-6, u: 1e-6, "µ": 1e-6, "μ": 1e-6, n: 1e-9, p: 1e-12, f: 1e-15 };
/** A SPICE number: "10k", "4.7u", "1meg", "2.2", "4k7", "100nF" (a unit after the prefix is ignored). Null when it is not one. */
export function parseSpiceNumber(text: string): number | null {
  const t = String(text || "").trim().toLowerCase().replace(/ω|ohms?|Ω/g, "");
  let m = /^([-+]?\d+)([kmunpgtf]|meg|µ|μ)(\d+)$/.exec(t);   // 4k7, 2u2
  if (m) { const mul = SI[m[2]]; return mul ? Number(`${m[1]}.${m[3]}`) * mul : null; }
  m = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)(meg|mil|[tgkmunpf]|µ|μ)?[a-z]*$/.exec(t);
  if (!m) return null; const v = Number(m[1]); if (!isFinite(v)) return null;
  return m[2] ? v * SI[m[2]] : v;
}
/** A value back as SPICE text (5 significant digits with a prefix). */
export function spiceText(v: number): string {
  if (!isFinite(v) || v === 0) return String(v);
  const P: [number, string][] = [[1e12, "T"], [1e9, "G"], [1e6, "Meg"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "u"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"]];
  const a = Math.abs(v); const [m, p] = P.find(([s]) => a >= s * 0.99995) || P[P.length - 1];
  return `${+(v / m).toPrecision(5)}${p}`;
}

export interface Meas { name: string; value: number | null; at?: number; failed?: boolean }
/** The .meas lines of an ngspice listing. */
export function parseMeas(out: string): Meas[] {
  const res: Meas[] = []; const seen = new Set<string>();
  for (const line of String(out || "").split(/\r?\n/)) {
    let m = /^\s*([A-Za-z_][\w.]*)\s*=\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)(?:\s+(?:at|targ)\s*=\s*([-+]?[\d.]+(?:[eE][-+]?\d+)?))?/.exec(line);
    if (m && !/^(?:ngspice|circuit|doing|note|warning|reference|temp|tnom|total|copyright)$/i.test(m[1])) {
      const name = m[1].toLowerCase(); if (seen.has(name)) continue; seen.add(name);
      res.push({ name, value: Number(m[2]), ...(m[3] ? { at: Number(m[3]) } : {}) }); continue;
    }
    m = /^\s*([A-Za-z_][\w.]*)\s*=\s*failed/i.exec(line) || /meas\s+\w+\s+([A-Za-z_][\w.]*)\s+failed/i.exec(line) || /^\s*Error:\s*measure\s+([A-Za-z_][\w.]*)\s/i.exec(line);
    if (m) { const name = m[1].toLowerCase(); if (!seen.has(name)) { seen.add(name); res.push({ name, value: null, failed: true }); } }
  }
  return res;
}
/** The .meas directive lines of a netlist (their names, in order). */
export function measNames(netlist: string): string[] {
  const out: string[] = [];
  for (const l of netlist.split("\n")) { const m = /^\s*\.meas(?:ure)?\s+\w+\s+([A-Za-z_][\w.]*)/i.exec(l); if (m) out.push(m[1].toLowerCase()); }
  return out;
}

// ---------------------------------------------------------------- tolerances and Monte Carlo
export interface Tolerances { R?: number; C?: number; L?: number; [refOrPrefix: string]: number | undefined }
export const DEFAULT_TOLERANCES: Required<Pick<Tolerances, "R" | "C" | "L">> = { R: 0.01, C: 0.1, L: 0.2 };
/** "1%", "±5 %", "0.1", "5" (percent) as a fraction; null when it is not a tolerance. */
export function parseTolerance(text: string | null | undefined): number | null {
  const t = String(text || "").trim().replace(/^±|^\+\/-/, "").trim(); if (!t) return null;
  const m = /^(\d+\.?\d*|\.\d+)\s*(%|ppm)?$/.exec(t); if (!m) return null;
  const v = Number(m[1]); return m[2] === "ppm" ? v * 1e-6 : m[2] === "%" || v >= 1 ? v / 100 : v;
}
/** A part's tolerance: given for its reference, else its Tolerance field, else given for its kind, else the default. */
export function toleranceOf(ref: string, kind: string, fields: Record<string, string> | undefined, given: Tolerances = {}): number {
  const r = given[ref]; if (typeof r === "number") return r;
  const f = fields ? parseTolerance(fields.Tolerance || fields.tolerance || fields.Tol || "") : null; if (f !== null) return f;
  const k = given[kind.toUpperCase()]; if (typeof k === "number") return k;
  return (DEFAULT_TOLERANCES as Record<string, number>)[kind.toUpperCase()] ?? 0;
}
/** A small seeded generator (mulberry32), so a Monte Carlo run can be repeated. */
export function rng(seed: number): () => number { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
/** One draw of a value's factor: uniform in [1-tol, 1+tol], or Gaussian with tol at 3 sigma (clipped there). */
export function drawFactor(r: () => number, tol: number, dist: "uniform" | "gaussian"): number {
  if (!(tol > 0)) return 1;
  if (dist === "gaussian") { let z = 0; do { const u = Math.max(1e-12, r()), v = r(); z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); } while (Math.abs(z) > 3); return 1 + (z / 3) * tol; }
  return 1 + (2 * r() - 1) * tol;
}

/** An element line of a netlist: its name, nodes and value text (passives only: R, C, L with a plain value). */
export interface Element { name: string; kind: "R" | "C" | "L"; nodes: [string, string]; value: number; index: number; token: number }
export function passiveElements(netlist: string): Element[] {
  const out: Element[] = []; const lines = netlist.split("\n");
  lines.forEach((l, index) => {
    const t = l.trim(); if (!/^[RCL]/i.test(t) || /^\./.test(t)) return;
    const toks = t.split(/\s+/); if (toks.length < 4) return;
    const v = parseSpiceNumber(toks[3]); if (v === null || !(v > 0)) return;
    out.push({ name: toks[0], kind: toks[0][0].toUpperCase() as "R" | "C" | "L", nodes: [toks[1], toks[2]], value: v, index, token: 3 });
  });
  return out;
}
/** The netlist with these elements' values replaced (by element name, in any case). */
export function withValues(netlist: string, values: Map<string, number>): string {
  const by = new Map(Array.from(values.entries()).map(([k, v]) => [k.toLowerCase(), v]));
  return netlist.split("\n").map((l) => {
    const t = l.trim(); const toks = t.split(/\s+/); const v = by.get((toks[0] || "").toLowerCase());
    if (v === undefined || toks.length < 4 || parseSpiceNumber(toks[3]) === null) return l;
    toks[3] = spiceText(v); return toks.join(" ");
  }).join("\n");
}
/** The values of run k (k = 0 is the nominal circuit). */
export function monteCarloValues(elements: { name: string; ref: string; kind: string; value: number; fields?: Record<string, string> }[], runs: number, o: { tolerances?: Tolerances; distribution?: "uniform" | "gaussian"; seed?: number } = {}): Map<string, number>[] {
  const r = rng(o.seed ?? 1); const dist = o.distribution || "uniform"; const out: Map<string, number>[] = [];
  for (let k = 0; k < runs; k++) {
    const m = new Map<string, number>();
    for (const e of elements) m.set(e.name, k === 0 ? e.value : e.value * drawFactor(r, toleranceOf(e.ref, e.kind, e.fields, o.tolerances), dist));
    out.push(m);
  }
  return out;
}

export interface Stats { n: number; min: number; max: number; mean: number; sigma: number; nominal: number | null; yield?: number; failed: number; limits?: [number | null, number | null] }
export function statsOf(values: (number | null)[], nominal: number | null, limits?: [number | null, number | null]): Stats {
  const ok = values.filter((v): v is number => v !== null && isFinite(v)); const n = ok.length;
  const mean = n ? ok.reduce((a, b) => a + b, 0) / n : NaN; const sigma = n > 1 ? Math.sqrt(ok.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1)) : 0;
  const out: Stats = { n, min: n ? Math.min(...ok) : NaN, max: n ? Math.max(...ok) : NaN, mean, sigma, nominal, failed: values.length - n };
  if (limits && (limits[0] !== null || limits[1] !== null)) {
    const pass = ok.filter((v) => (limits[0] === null || v >= limits[0]) && (limits[1] === null || v <= limits[1])).length;
    out.yield = values.length ? pass / values.length : 0; out.limits = limits;
  }
  return out;
}

/** A histogram of one quantity as an SVG (bars, the limits as red lines, the nominal as a dashed one). */
export function histogramSvg(values: (number | null)[], title: string, unit: string, st: Stats, fmt: (v: number) => string = (v) => spiceText(v) + unit, opts: { width?: number; height?: number; ink?: string; bar?: string; grid?: string; bg?: string } = {}): string {
  const W = opts.width || 420, H = opts.height || 170, L = 44, R = 12, T = 22, B = 30; const ink = opts.ink || "currentColor", bar = opts.bar || "#0969da", grid = opts.grid || "rgba(128,128,128,.35)";
  const ok = values.filter((v): v is number => v !== null && isFinite(v));
  let lo = st.min, hi = st.max; if (st.limits) { if (st.limits[0] !== null) lo = Math.min(lo, st.limits[0]); if (st.limits[1] !== null) hi = Math.max(hi, st.limits[1]); }
  if (!(hi > lo)) { const d = Math.abs(hi) * 0.01 || 1; lo -= d; hi += d; }
  const bins = Math.max(5, Math.min(30, Math.round(Math.sqrt(ok.length) * 1.5))); const counts = new Array(bins).fill(0);
  for (const v of ok) counts[Math.min(bins - 1, Math.max(0, Math.floor(((v - lo) / (hi - lo)) * bins)))]++;
  const top = Math.max(1, ...counts); const px = (v: number) => L + ((v - lo) / (hi - lo)) * (W - L - R); const bw = (W - L - R) / bins;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="sans-serif" font-size="10">`];
  if (opts.bg) out.push(`<rect width="${W}" height="${H}" fill="${opts.bg}"/>`);
  out.push(`<text x="${L}" y="13" fill="${ink}" font-size="11">${esc(title)}</text>`);
  out.push(`<path d="M${L} ${H - B}H${W - R}M${L} ${T}V${H - B}" stroke="${grid}"/>`);
  counts.forEach((c, i) => { const h = ((H - T - B) * c) / top; if (c) out.push(`<rect x="${(L + i * bw + 0.5).toFixed(1)}" y="${(H - B - h).toFixed(1)}" width="${Math.max(1, bw - 1).toFixed(1)}" height="${h.toFixed(1)}" fill="${bar}"/>`); });
  for (const lim of st.limits || []) if (lim !== null) out.push(`<path d="M${px(lim).toFixed(1)} ${T}V${H - B}" stroke="#d1242f" stroke-width="1.5"/>`);
  if (st.nominal !== null && isFinite(st.nominal)) out.push(`<path d="M${px(st.nominal).toFixed(1)} ${T}V${H - B}" stroke="${ink}" stroke-dasharray="3 2"/>`);
  for (let i = 0; i <= 4; i++) { const v = lo + ((hi - lo) * i) / 4; out.push(`<text x="${px(v).toFixed(1)}" y="${H - B + 13}" fill="${ink}" text-anchor="middle">${esc(fmt(v))}</text>`); }
  out.push(`<text x="${L - 4}" y="${T + 8}" fill="${ink}" text-anchor="end">${top}</text><text x="${L - 4}" y="${H - B}" fill="${ink}" text-anchor="end">0</text>`);
  out.push(`<text x="${W - R}" y="${H - 4}" fill="${ink}" text-anchor="end">${esc(`mean ${fmt(st.mean)}, σ ${fmt(st.sigma)}${st.yield !== undefined ? `, yield ${(st.yield * 100).toFixed(1)} %` : ""}`)}</text>`);
  out.push("</svg>"); return out.join("");
}

// ---------------------------------------------------------------- smoke
export interface Rating { voltage?: number; power?: number; current?: number; source: string }
/** A resistor's power rating from its package (thick film, the usual vendor figures). */
const R_POWER: Record<string, number> = { "01005": 0.031, "0201": 0.05, "0402": 0.0625, "0603": 0.1, "0805": 0.125, "1206": 0.25, "1210": 0.5, "2010": 0.75, "2512": 1 };
const fieldNum = (f: Record<string, string>, names: RegExp): number | null => { for (const [k, v] of Object.entries(f)) if (names.test(k.trim())) { const n = parseSpiceNumber(String(v).replace(/\s+/g, "").replace(/[vVwWaA]$/, "")); if (n !== null && n > 0) return n; } return null; };
/** What a part is rated for, from its fields, its value text and (for a resistor) its footprint. */
export function ratingOf(ref: string, kind: string, fields: Record<string, string> = {}): Rating {
  const out: Rating = { source: "" }; const src: string[] = [];
  const v = fieldNum(fields, /^(voltage|voltage rating|rated voltage|v ?rating|vmax|max voltage|working voltage)$/i);
  const p = fieldNum(fields, /^(power|power rating|rated power|p ?rating|pmax|max power|wattage)$/i);
  const i = fieldNum(fields, /^(current|current rating|rated current|i ?rating|imax|max current|isat|irms)$/i);
  if (v) { out.voltage = v; src.push("Voltage field"); }
  if (p) { out.power = p; src.push("Power field"); }
  if (i) { out.current = i; src.push("Current field"); }
  if (!out.voltage) { const m = /(\d+\.?\d*)\s*V\b/i.exec(fields.Value || ""); if (m && /^C/i.test(kind)) { out.voltage = Number(m[1]); src.push("value"); } }
  if (!out.power && /^R/i.test(kind)) { const m = /(?:^|[_\-:])(01005|0201|0402|0603|0805|1206|1210|2010|2512)(?:[_\-]|Metric|$)/.exec(fields.Footprint || ""); if (m) { out.power = R_POWER[m[1]]; src.push(`${m[1]} package`); } }
  out.source = src.join(", "); void ref; return out;
}
export interface SmokeRow { ref: string; name: string; quantity: "voltage" | "current" | "power"; peak: number; average?: number; rating: number; derated: number; use: number; over: boolean; source: string }
export interface SmokeResult { rows: SmokeRow[]; over: SmokeRow[]; unrated: string[]; checked: number }
/** The vector of a node's voltage ("0" is ground). */
function nodeV(vectors: Map<string, number[]>, node: string, n: number): number[] | null {
  if (node === "0" || /^gnd$/i.test(node)) return new Array(n).fill(0);
  const k = node.toLowerCase(); return vectors.get(`v(${k})`) || vectors.get(k) || null;
}
function currentOf(vectors: Map<string, number[]>, name: string): number[] | null {
  const k = name.toLowerCase(); return vectors.get(`i(${k})`) || vectors.get(`${k}#branch`) || vectors.get(`@${k}[i]`) || vectors.get(`@${k}[id]`) || null;
}
/**
 * Smoke: every part across the run (one point for an operating point, every time step of a transient) against its
 * ratings derated to `derate` of the maximum.  Resistors: power (average over a transient) from the voltage across
 * them; capacitors: the peak voltage across them; inductors and diodes: the peak current, when it was saved.
 */
export function smokeCheck(netlist: string, items: { name: string; ref: string; fields?: Record<string, string> }[], vectors: Map<string, number[]>, x: number[] | null, derate = 0.8): SmokeResult {
  const els: { name: string; kind: string; nodes: string[]; value: number | null }[] = [];
  for (const l of netlist.split("\n")) { const t = l.trim(); if (!/^[RCLD]/i.test(t)) continue; const k = t.split(/\s+/); if (k.length < 3) continue; els.push({ name: k[0], kind: k[0][0].toUpperCase(), nodes: [k[1], k[2]], value: k.length > 3 ? parseSpiceNumber(k[3]) : null }); }
  const byName = new Map(items.map((i) => [i.name.toLowerCase(), i]));
  const n = Math.max(1, ...Array.from(vectors.values()).map((v) => v.length));
  const rows: SmokeRow[] = [], unrated: string[] = []; let checked = 0;
  const avg = (ys: number[]): number => { if (!x || x.length < 2 || ys.length < 2) return ys.reduce((a, b) => a + b, 0) / Math.max(1, ys.length); let s = 0; for (let i = 1; i < ys.length; i++) s += ((ys[i] + ys[i - 1]) / 2) * (x[i] - x[i - 1]); return s / ((x[x.length - 1] - x[0]) || 1); };
  for (const e of els) {
    const it = byName.get(e.name.toLowerCase()); const ref = it ? it.ref : e.name; const r = ratingOf(ref, e.kind, it && it.fields);
    const va = nodeV(vectors, e.nodes[0], n), vb = nodeV(vectors, e.nodes[1], n);
    const across = va && vb ? va.map((v, i) => v - (vb[i] ?? 0)) : null;
    const push = (quantity: SmokeRow["quantity"], peak: number, rating: number | undefined, average?: number) => {
      if (!rating) return; const derated = rating * derate; const use = (average ?? peak) / derated;
      rows.push({ ref, name: e.name, quantity, peak, ...(average !== undefined ? { average } : {}), rating, derated, use, over: use > 1, source: r.source });
    };
    let any = false;
    if (e.kind === "R" && across && e.value) { const pw = across.map((v) => (v * v) / e.value!); push("power", Math.max(...pw), r.power, x ? avg(pw) : undefined); any = !!r.power; if (r.voltage) { push("voltage", Math.max(...across.map(Math.abs)), r.voltage); any = true; } }
    if (e.kind === "C" && across) { push("voltage", Math.max(...across.map(Math.abs)), r.voltage); any = !!r.voltage; }
    if (e.kind === "L" || e.kind === "D") { const i = currentOf(vectors, e.name); if (i) { push("current", Math.max(...i.map(Math.abs)), r.current); any = !!r.current; } if (e.kind === "D" && across && r.voltage) { push("voltage", Math.max(...across.map((v) => Math.max(0, -v))), r.voltage); any = true; } }
    if (any) checked++; else if (!/^#/.test(ref)) unrated.push(ref);
  }
  rows.sort((a, b) => b.use - a.use);
  return { rows, over: rows.filter((r) => r.over), unrated: Array.from(new Set(unrated)), checked };
}
