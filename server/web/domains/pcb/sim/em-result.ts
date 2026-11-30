// web/domains/pcb/sim/em-result — what an openEMS run (server/em/junction_em.py) says about the board, in words:
// whether the antenna or feed is matched over its band, how far a resonance sits from it and which way to trim,
// an L network that would match the input impedance at the band's centre, and the S11 plot as SVG.
/* eslint-disable @typescript-eslint/no-explicit-any */

export interface EmSummary {
  best_db: number; best_hz: number; band_hz: [number, number]; worst_in_band_db: number; centre_db: number; zin_centre: [number, number];
  vswr_centre: number | null; minus10_hz?: [number, number]; minus10_bandwidth_hz?: number; s21_centre_db?: number; s21_worst_in_band_db?: number;
  accepted_centre: number; farfield?: { at_hz: number; directivity_dbi: number | null; radiation_efficiency: number | null; gain_dbi: number | null; total_efficiency: number | null };
  farfield_note?: string; farfield_error?: string;
}
export interface EmResult { f: number[]; s11_db: number[]; s21_db?: number[]; zin_re: number[]; zin_im: number[]; summary: EmSummary; info: any; pattern?: any;
  /** the complex S-parameters (real, imaginary) against the reference z0, for a Touchstone file: S11 always, the rest
   *  of a two-port when both ports were excited (the line solve; openEMS with every port driven in turn) */
  sparams?: { z0: number; ports: 1 | 2; s11: [number, number][]; s21?: [number, number][]; s12?: [number, number][]; s22?: [number, number][] } }

const ghz = (hz: number): string => `${(hz / 1e9).toFixed(3)} GHz`;
const E24 = [1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0, 3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1];
/** The nearest E24 value, written as a part value ("2.2 pF", "3.9 nH"). */
export function partValue(v: number, unit: "F" | "H"): string {
  if (!(v > 0) || !isFinite(v)) return "-";
  const exp = Math.floor(Math.log10(v)); const m = v / 10 ** exp;
  let best = E24[0], d = Infinity; for (const e of E24.concat([10])) if (Math.abs(Math.log(e / m)) < d) { d = Math.abs(Math.log(e / m)); best = e; }
  const val = best * 10 ** exp;
  const pre: [number, string][] = [[1e-15, "f"], [1e-12, "p"], [1e-9, "n"], [1e-6, "u"], [1e-3, "m"], [1, ""]];
  let [s, p] = pre[0]; for (const q of pre) if (val >= q[0] * 0.999) [s, p] = q;
  const n = val / s; return `${n >= 10 ? Math.round(n) : Math.round(n * 10) / 10} ${p}${unit}`;
}
const reactance = (x: number, f: number): { kind: "L" | "C"; value: number; text: string } => {
  const w = 2 * Math.PI * f;
  if (x > 0) { const L = x / w; return { kind: "L", value: L, text: partValue(L, "H") }; }
  const C = -1 / (w * x); return { kind: "C", value: C, text: partValue(C, "F") };
};

/** The two L networks that bring z (ohms) to z0 at f, as the parts to fit: [element next to the source, element next to the load]. */
export function lMatch(r: number, x: number, z0: number, f: number): { topology: string; parts: string[] }[] {
  const out: { topology: string; parts: string[] }[] = [];
  if (!(r > 0)) return out;
  // shunt at the load, series towards the source (works when r > z0, or with |z| large)
  const g = r / (r * r + x * x), b = -x / (r * r + x * x);          // load admittance
  if (g <= 1 / z0) {
    for (const sgn of [1, -1]) {
      const bShunt = -b + sgn * Math.sqrt(g / z0 - g * g);            // admittance becomes g + j(b + bShunt) with Re(1/y) = z0
      const y = { re: g, im: b + bShunt }; const zr = y.re / (y.re * y.re + y.im * y.im), zi = -y.im / (y.re * y.re + y.im * y.im);
      const xs = -zi; if (Math.abs(zr - z0) > 0.5) continue;
      const sh = bShunt === 0 ? null : reactance(-1 / bShunt, f), se = Math.abs(xs) < 1e-6 ? null : reactance(xs, f);
      out.push({ topology: "series part, then shunt part to ground at the antenna", parts: [se ? `series ${se.kind} ${se.text}` : "series 0 ohm", sh ? `shunt ${sh.kind} ${sh.text}` : "no shunt"] });
    }
  }
  // series at the load, shunt towards the source (works when r < z0)
  if (r <= z0) {
    for (const sgn of [1, -1]) {
      const xt = sgn * Math.sqrt(r * (z0 - r));                       // load + series reactance gives r + j xt, whose admittance has Re = 1/z0
      const xSeries = xt - x; const y = { re: r / (r * r + xt * xt), im: -xt / (r * r + xt * xt) }; const bShunt = -y.im;
      const se = Math.abs(xSeries) < 1e-6 ? null : reactance(xSeries, f), sh = Math.abs(bShunt) < 1e-12 ? null : reactance(-1 / bShunt, f);
      out.push({ topology: "shunt part to ground at the chip side, then series part to the antenna", parts: [sh ? `shunt ${sh.kind} ${sh.text}` : "no shunt", se ? `series ${se.kind} ${se.text}` : "series 0 ohm"] });
    }
  }
  return out.slice(0, 2);
}

/** The verdict in sentences, and the facts it rests on. */
export function emVerdict(res: EmResult, mode: string, z0 = 50): { ok: boolean; verdict: string[]; match?: { at_hz: number; zin: [number, number]; networks: { topology: string; parts: string[] }[] } } {
  const s = res.summary; const v: string[] = []; const [b0, b1] = s.band_hz; const fc = (b0 + b1) / 2;
  const ok = s.worst_in_band_db <= -10;
  if (mode === "antenna") {
    if (ok) v.push(`Matched across the band: S11 is ${s.worst_in_band_db} dB or better from ${ghz(b0)} to ${ghz(b1)} (best ${s.best_db} dB at ${ghz(s.best_hz)}).`);
    else if (s.best_db <= -10 && (s.best_hz < b0 || s.best_hz > b1)) {
      const shift = (s.best_hz - fc) / fc;
      v.push(`Detuned: it resonates at ${ghz(s.best_hz)} (${s.best_db} dB), ${Math.abs(shift * 100).toFixed(1)} % ${shift < 0 ? "below" : "above"} the band, and only reaches ${s.worst_in_band_db} dB inside it.`);
      v.push(shift < 0 ? `Make the radiating arm about ${Math.abs(shift * 100).toFixed(1)} % shorter (a resonance moves about as the inverse of the length), or retune the matching network.` : `Make the radiating arm about ${Math.abs(shift * 100).toFixed(1)} % longer, or retune the matching network.`);
    } else v.push(`Not matched: S11 in the band is only ${s.worst_in_band_db} dB (best ${s.best_db} dB at ${ghz(s.best_hz)}); ${Math.round((1 - s.accepted_centre) * 100)} % of the power comes back at the band's centre.`);
    if (s.minus10_bandwidth_hz) v.push(`The -10 dB band runs from ${ghz(s.minus10_hz![0])} to ${ghz(s.minus10_hz![1])} (${Math.round(s.minus10_bandwidth_hz / 1e6)} MHz).`);
    const ff = s.farfield;
    if (ff) {
      const bits = [ff.gain_dbi != null ? `peak gain ${ff.gain_dbi} dBi` : null, ff.directivity_dbi != null ? `directivity ${ff.directivity_dbi} dBi` : null,
        ff.radiation_efficiency != null ? `radiation efficiency ${Math.round(ff.radiation_efficiency * 100)} %` : null, ff.total_efficiency != null ? `total efficiency ${Math.round(ff.total_efficiency * 100)} % (with the mismatch)` : null].filter(Boolean);
      if (bits.length) v.push(`At ${ghz(ff.at_hz)}: ${bits.join(", ")}.`);
    }
    if (s.farfield_note) v.push(s.farfield_note);
  } else {
    v.push(ok ? `The feed is matched: S11 is ${s.worst_in_band_db} dB or better across ${ghz(b0)} to ${ghz(b1)} (a ${z0} ohm line and its ports).` : `The feed reflects: S11 reaches ${s.worst_in_band_db} dB in the band (-10 dB is the usual limit, -15 dB for a good feed), so the line or a part on it is not ${z0} ohm.`);
    if (s.s21_worst_in_band_db != null) v.push(`Insertion loss in the band: ${Math.abs(s.s21_worst_in_band_db).toFixed(2)} dB at worst.`);
  }
  v.push(`Input impedance at ${ghz(fc)}: ${s.zin_centre[0]} ${s.zin_centre[1] < 0 ? "-" : "+"} j${Math.abs(s.zin_centre[1])} ohm${s.vswr_centre ? ` (VSWR ${s.vswr_centre})` : ""}.`);
  const out: ReturnType<typeof emVerdict> = { ok, verdict: v };
  if (!ok && mode === "antenna") { const nets = lMatch(s.zin_centre[0], s.zin_centre[1], z0, fc); if (nets.length) out.match = { at_hz: fc, zin: s.zin_centre, networks: nets }; }
  return out;
}

/** S11 (and S21) over the sweep as an SVG, the band shaded and the -10 dB line drawn. `text` draws a label (the
 *  MCP picture uses stroke-font paths, the dialog plain <text>). */
export function emPlotSvg(res: EmResult, title: string, text?: (s: string, x: number, y: number, size: number, anchor: "start" | "middle" | "end", fill: string) => string, dark = false): string {
  const W = 760, H = 380, L = 64, R = 20, T = 40, B = 48; const pw = W - L - R, ph = H - T - B;
  const f = res.f; const f0 = f[0], f1 = f[f.length - 1];
  let lo = Math.min(-30, ...res.s11_db, ...(res.s21_db || [])); lo = Math.max(-60, Math.floor(lo / 10) * 10);
  const X = (hz: number) => L + ((hz - f0) / (f1 - f0)) * pw, Y = (db: number) => T + (Math.min(0, Math.max(lo, db)) / lo) * ph;
  const fg = dark ? "#e6e6e6" : "#202020", grid = dark ? "#3a3a3a" : "#dddddd", band = dark ? "rgba(90,160,255,0.16)" : "rgba(40,110,220,0.10)";
  const t = text || ((s, x, y, size, anchor, fill) => `<text x="${x}" y="${y}" font-size="${size}" font-family="sans-serif" text-anchor="${anchor}" fill="${fill}">${s.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</text>`);
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="${dark ? "#1b1b1b" : "#ffffff"}"/>`;
  const [b0, b1] = res.summary.band_hz; svg += `<rect x="${X(Math.max(b0, f0))}" y="${T}" width="${Math.max(1, X(Math.min(b1, f1)) - X(Math.max(b0, f0)))}" height="${ph}" fill="${band}"/>`;
  for (let db = 0; db >= lo; db -= 10) { svg += `<line x1="${L}" x2="${L + pw}" y1="${Y(db)}" y2="${Y(db)}" stroke="${grid}" stroke-width="1"/>` + t(`${db}`, L - 8, Y(db) + 4, 12, "end", fg); }
  const step = (() => { const span = (f1 - f0) / 1e9; for (const s of [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5]) if (span / s <= 8) return s; return 10; })();
  for (let g = Math.ceil(f0 / 1e9 / step) * step; g <= f1 / 1e9 + 1e-9; g += step) svg += `<line x1="${X(g * 1e9)}" x2="${X(g * 1e9)}" y1="${T}" y2="${T + ph}" stroke="${grid}" stroke-width="1"/>` + t(`${Math.round(g * 1000) / 1000}`, X(g * 1e9), T + ph + 18, 12, "middle", fg);
  svg += `<line x1="${L}" x2="${L + pw}" y1="${Y(-10)}" y2="${Y(-10)}" stroke="#d04040" stroke-width="1" stroke-dasharray="6 4"/>`;
  const path = (ys: number[]) => ys.map((db, i) => `${i ? "L" : "M"}${X(f[i]).toFixed(1)},${Y(db).toFixed(1)}`).join("");
  svg += `<path d="${path(res.s11_db)}" fill="none" stroke="${dark ? "#6fb0ff" : "#1f5fc4"}" stroke-width="2"/>`;
  if (res.s21_db) svg += `<path d="${path(res.s21_db)}" fill="none" stroke="${dark ? "#f0a040" : "#c06000"}" stroke-width="2"/>`;
  svg += `<rect x="${L}" y="${T}" width="${pw}" height="${ph}" fill="none" stroke="${fg}" stroke-width="1"/>`;
  svg += t(title, L, 24, 14, "start", fg) + t("Frequency (GHz)", L + pw / 2, H - 10, 12, "middle", fg) + t("dB", 18, T + ph / 2, 12, "middle", fg);
  svg += t(res.s21_db ? "S11 (blue), S21 (orange)" : "S11", L + pw, 24, 12, "end", fg);
  return svg + "</svg>";
}
