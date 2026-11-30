// web/domains/pcb/sim/si-coupling — the coupling of two tracks side by side, from a 2D field solve of their
// cross-section: the potential solved on a grid (red-black SOR, as router/fieldsolve does for one track) with one
// track at 1 V and the other at 0, and with both at 1 V, once in the dielectric and once in air.  The Maxwell
// capacitance matrices give the capacitive coupling Cm/C, and the air one (L = mu0 eps0 C_air^-1) the inductive
// coupling Lm/L.  From those come the backward (near-end) coefficient Kb = (Lm/L + Cm/C) / 4 and the forward
// (far-end) one Kf = (Cm/C - Lm/L) / 2, which is zero in a stripline and negative in a microstrip.
import type { Trace } from "../router/impedance";

export interface Coupling { kb: number; kf: number; cm_c: number; lm_l: number }

function energy(tr: Trace, w: number, s: number, res: number, va: number, vb: number, withDielectric: boolean): number {
  const t = tr.t; const strip = tr.kind === "stripline";
  // y down: the tracks' top face at y = -t, their bottom at 0; the plane under them at h; a stripline's upper plane
  // the rest of the stack above
  const hDown = tr.h; const hUp = strip ? Math.max(tr.h, tr.b - t - tr.h) : 0;
  const half = s / 2 + w + Math.max(0.5, 4 * tr.h);
  const top = strip ? -t - hUp : -t - Math.max(0.4, 3 * tr.h);
  const nx = Math.round((2 * half) / res) + 1, ny = Math.round((hDown - top) / res) + 1;
  const V = new Float64Array(nx * ny), eps = new Float64Array(nx * ny), fixed = new Uint8Array(nx * ny);
  const X = (i: number) => -half + i * res, Y = (j: number) => top + j * res;
  const ww = Math.max(w, 1.01 * res); const xa0 = -s / 2 - ww, xa1 = -s / 2, xb0 = s / 2, xb1 = s / 2 + ww;
  for (let j = 0; j < ny; j++) {
    const y = Y(j); const inDiel = strip ? true : y >= -1e-9;
    for (let i = 0; i < nx; i++) {
      const id = j * nx + i; const x = X(i); eps[id] = withDielectric && inDiel ? tr.er : 1;
      if (j === ny - 1 || (strip && j === 0)) { fixed[id] = 1; V[id] = 0; continue; }
      if (i === 0 || i === nx - 1 || j === 0) { fixed[id] = 1; V[id] = 0; continue; }
      if (y >= -Math.max(t, 1.01 * res) - 1e-9 && y <= 1e-9) {   // at least one row of the grid, however thin the copper
        if (x >= xa0 - 1e-9 && x <= xa1 + 1e-9) { fixed[id] = 1; V[id] = va; continue; }
        if (x >= xb0 - 1e-9 && x <= xb1 + 1e-9) { fixed[id] = 1; V[id] = vb; continue; }
      }
    }
  }
  const om = 2 / (1 + Math.sin(Math.PI / Math.max(nx, ny)));
  for (let it = 0; it < 4000; it++) {
    let delta = 0;
    for (let colour = 0; colour < 2; colour++) for (let j = 1; j < ny - 1; j++) for (let i = 1 + ((j + colour) & 1); i < nx - 1; i += 2) {
      const id = j * nx + i; if (fixed[id]) continue;
      const e0 = eps[id]; const ew = (e0 + eps[id - 1]) / 2, ee = (e0 + eps[id + 1]) / 2, en = (e0 + eps[id - nx]) / 2, es = (e0 + eps[id + nx]) / 2;
      const nv = (ew * V[id - 1] + ee * V[id + 1] + en * V[id - nx] + es * V[id + nx]) / (ew + ee + en + es);
      const d = om * (nv - V[id]); V[id] += d; if (Math.abs(d) > delta) delta = Math.abs(d);
    }
    if (delta < 1e-4) break;
  }
  let e = 0;
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) { const id = j * nx + i; const gx = V[id + 1] - V[id], gy = V[id + nx] - V[id]; e += eps[id] * (gx * gx + gy * gy); }
  return e;
}

const cache = new Map<string, Coupling>();

/** Kb, Kf, Cm/C and Lm/L of two tracks of width w (mm), s apart edge to edge, on the trace's layer. */
export function coupling(tr: Trace, w: number, s: number): Coupling {
  // geometries within 10 um of width and 25 um of gap share a solve
  w = Math.round(w * 100) / 100; s = Math.max(0.02, Math.round(s * 40) / 40);
  const key = `${tr.kind}|${tr.h.toFixed(4)}|${tr.b.toFixed(4)}|${tr.t.toFixed(4)}|${tr.er.toFixed(3)}|${w}|${s}`;
  const hit = cache.get(key); if (hit) return hit;
  // a fifth of the smallest feature, coarser when the grid would pass 40 000 cells (the coupling ratio settles fast)
  let res = Math.max(0.006, Math.min(0.03, Math.min(w, s, tr.h) / 5));
  const span = (s + 2 * w + 2 * Math.max(0.5, 4 * tr.h)) * (tr.kind === "stripline" ? tr.b : tr.h + tr.t + Math.max(0.4, 3 * tr.h));
  while (span / (res * res) > 12000) res *= 1.2;
  const ratio = (diel: boolean): number => {
    const e10 = energy(tr, w, s, res, 1, 0, diel), e11 = energy(tr, w, s, res, 1, 1, diel);
    // e10 = C11, e11 = 2 C11 + 2 C12 (Maxwell, C12 < 0): -C12 / C11
    const c12 = (e11 - 2 * e10) / 2; const r = -c12 / e10; return Number.isFinite(r) ? Math.max(0, Math.min(0.95, r)) : 0;
  };
  const cm = ratio(true), lm = ratio(false);
  const out = { kb: (lm + cm) / 4, kf: (cm - lm) / 2, cm_c: cm, lm_l: lm };
  cache.set(key, out); if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return out;
}
