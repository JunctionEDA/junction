// web/domains/pcb/sim/em-line.ts — the feed check without a 3D solve: each track's cross-section through the
// 2D field solver (router/fieldsolve: the gap to the pour beside it, the planes cut away under it, the stack of
// dielectrics), the sections cascaded as lossy transmission lines with the vias and the matching parts between them,
// and S11 / S21 / input impedance read from the chain's ABCD matrix.  A feed of tracks a few millimetres long is a
// transmission line to well under a percent at 2.4 GHz, which is what a 3D solve of it also finds; it runs in well
// under a second, in the browser.  What it leaves out (radiation, coupling between parts of the feed, branches off it)
// is said in the notes, and the 3D solve (openEMS) is there for those.
import { feedImpedance } from "../router/fieldsolve";
import type { FeedCircuit } from "./em-model";
import type { EmResult, EmSummary } from "./em-result";

type C = [number, number];
const add = (a: C, b: C): C => [a[0] + b[0], a[1] + b[1]];
const mul = (a: C, b: C): C => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
const div = (a: C, b: C): C => { const d = b[0] * b[0] + b[1] * b[1]; return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d]; };
const cosh = (z: C): C => [Math.cosh(z[0]) * Math.cos(z[1]), Math.sinh(z[0]) * Math.sin(z[1])];
const sinh = (z: C): C => [Math.sinh(z[0]) * Math.cos(z[1]), Math.cosh(z[0]) * Math.sin(z[1])];
type M = [C, C, C, C];                         // A B C D
const mm = (p: M, q: M): M => [add(mul(p[0], q[0]), mul(p[1], q[2])), add(mul(p[0], q[1]), mul(p[1], q[3])), add(mul(p[2], q[0]), mul(p[3], q[2])), add(mul(p[2], q[1]), mul(p[3], q[3]))];
const C0 = 299792458;

/** Microstrip (Hammerstad) for a track the field solver does not take: an inner layer, or a track with no section. */
function closedForm(w: number, h: number, er: number): { z: number; eeff: number } {
  const u = w / Math.max(h, 1e-3); const ee = (er + 1) / 2 + (er - 1) / 2 / Math.sqrt(1 + 12 / u);
  const z = u <= 1 ? 60 / Math.sqrt(ee) * Math.log(8 / u + u / 4) : 120 * Math.PI / (Math.sqrt(ee) * (u + 1.393 + 0.667 * Math.log(u + 1.444)));
  return { z, eeff: ee };
}

export interface LineSolve { result: EmResult; sections: { layer: string; len_mm: number; w_mm: number; z0: number; eeff: number; gap_mm?: number }[] }

export function solveFeed(c: FeedCircuit, fmin: number, fmax: number, band: [number, number], points = 401): LineSolve {
  const cache = new Map<string, { z: number; eeff: number }>();
  const sections: LineSolve["sections"] = [];
  const lines = c.elements.map((e) => {
    if (e.kind !== "line") return null;
    let zr: { z: number; eeff: number };
    if (e.section) { const key = JSON.stringify(e.section); zr = cache.get(key) || feedImpedance(e.section, 0.02); cache.set(key, zr); }
    else zr = closedForm(e.w, e.h || 0.2, e.er);
    const er = e.section ? e.section.dielectrics.slice(0, e.section.reference + 1).reduce((a, d) => a + d.th * d.er, 0) / Math.max(1e-6, e.section.dielectrics.slice(0, e.section.reference + 1).reduce((a, d) => a + d.th, 0)) : e.er;
    // the share of the field in the dielectric sets how much of its loss the line sees
    const q = er > 1.001 ? Math.max(0, Math.min(1, (er * (zr.eeff - 1)) / (zr.eeff * (er - 1)))) : 0;
    sections.push({ layer: e.layer, len_mm: Math.round(e.len * 1000) / 1000, w_mm: e.w, z0: Math.round(zr.z * 10) / 10, eeff: Math.round(zr.eeff * 100) / 100, gap_mm: e.section && e.section.gap ? e.section.gap : undefined });
    return { ...zr, q, tand: e.tand };
  });
  const z0 = c.z0;
  const f: number[] = [], s11: number[] = [], s21: number[] = [], zre: number[] = [], zim: number[] = [];
  const sp: NonNullable<EmResult["sparams"]> = { z0, ports: 2, s11: [], s21: [], s12: [], s22: [] };
  for (let i = 0; i < points; i++) {
    const fi = fmin + (fmax - fmin) * i / (points - 1); const w = 2 * Math.PI * fi;
    let T: M = [[1, 0], [0, 0], [0, 0], [1, 0]];
    c.elements.forEach((e, k) => {
      let E: M;
      if (e.kind === "line") {
        const L = lines[k]!; const beta = w * Math.sqrt(L.eeff) / C0; const alpha = (beta / 2) * L.q * L.tand;  // Np/m
        const gl: C = [alpha * e.len / 1000, beta * e.len / 1000]; const Z: C = [L.z, 0];
        E = [cosh(gl), mul(Z, sinh(gl)), div(sinh(gl), Z), cosh(gl)];
      } else if (e.kind === "via") {
        E = [[1, 0], [0, w * e.L], [0, 0], [1, 0]];
      } else {
        let Z: C | null;
        if (e.short) Z = [0, 0]; else if (e.open) Z = null;
        else if (e.C) Z = [0, -1 / (w * e.C)]; else if (e.L) Z = [0, w * e.L]; else Z = [e.R || 0, 0];
        if (e.kind === "series") E = Z === null ? [[1, 0], [1e12, 0], [0, 0], [1, 0]] : [[1, 0], Z, [0, 0], [1, 0]];
        else E = Z === null ? [[1, 0], [0, 0], [0, 0], [1, 0]] : [[1, 0], [0, 0], div([1, 0], Z[0] === 0 && Z[1] === 0 ? [1e-9, 0] : Z), [1, 0]];
      }
      T = mm(T, E);
    });
    const [A, B, Cc, D] = T; const zl: C = [z0, 0];
    const den = add(add(A, div(B, zl)), add(mul(Cc, zl), D));
    const g = div(add(add(A, div(B, zl)), [-(mul(Cc, zl)[0] + D[0]), -(mul(Cc, zl)[1] + D[1])]), den);
    const t = div([2, 0], den); const zin = div(add(mul(A, zl), B), add(mul(Cc, zl), D));
    // the rest of the two-port, for a Touchstone file: S12 = 2 (AD - BC) / den, S22 = (-A + B/Z0 - C Z0 + D) / den
    const det = add(mul(A, D), mul([-1, 0], mul(B, Cc))); const s12 = div(mul([2, 0], det), den);
    const s22 = div(add(add([-A[0], -A[1]], div(B, zl)), add([-(mul(Cc, zl)[0]), -(mul(Cc, zl)[1])], D)), den);
    const q = (c: C): [number, number] => [Number(c[0].toPrecision(9)), Number(c[1].toPrecision(9))];
    sp.s11.push(q(g)); sp.s21!.push(q(t)); sp.s12!.push(q(s12)); sp.s22!.push(q(s22));
    f.push(fi); s11.push(Math.round(20 * Math.log10(Math.max(Math.hypot(g[0], g[1]), 1e-12)) * 1000) / 1000);
    s21.push(Math.round(20 * Math.log10(Math.max(Math.hypot(t[0], t[1]), 1e-12)) * 1000) / 1000);
    zre.push(Math.round(zin[0] * 1000) / 1000); zim.push(Math.round(zin[1] * 1000) / 1000);
  }
  return { result: { f, s11_db: s11, s21_db: s21, zin_re: zre, zin_im: zim, summary: summarise(f, s11, s21, zre, zim, band), info: { mode: "line", engine: "line" }, sparams: sp }, sections };
}

/** The same numbers the 3D runner reports (em/junction_em.py read_back). */
export function summarise(f: number[], s11: number[], s21: number[] | null, zre: number[], zim: number[], band: [number, number]): EmSummary {
  const n = f.length; let iMin = 0; for (let i = 1; i < n; i++) if (s11[i] < s11[iMin]) iMin = i;
  const mid = (band[0] + band[1]) / 2; let iC = 0; for (let i = 1; i < n; i++) if (Math.abs(f[i] - mid) < Math.abs(f[iC] - mid)) iC = i;
  const inb = f.map((v) => v >= band[0] && v <= band[1]); if (!inb.some(Boolean)) inb[iC] = true;
  const g = 10 ** (s11[iC] / 20); const r2 = (v: number) => Math.round(v * 100) / 100;
  const out: EmSummary = { best_db: r2(s11[iMin]), best_hz: f[iMin], band_hz: band, worst_in_band_db: r2(Math.max(...s11.filter((_, i) => inb[i]))), centre_db: r2(s11[iC]),
    zin_centre: [r2(zre[iC]), r2(zim[iC])], vswr_centre: g < 0.999 ? r2((1 + g) / (1 - g)) : null, accepted_centre: Math.round((1 - g * g) * 1000) / 1000 };
  if (s11[iMin] <= -10) { let a = iMin, b = iMin; while (a > 0 && s11[a - 1] <= -10) a--; while (b < n - 1 && s11[b + 1] <= -10) b++; out.minus10_hz = [f[a], f[b]]; out.minus10_bandwidth_hz = f[b] - f[a]; }
  if (s21) { out.s21_centre_db = r2(s21[iC]); out.s21_worst_in_band_db = r2(Math.min(...s21.filter((_, i) => inb[i]))); }
  return out;
}
