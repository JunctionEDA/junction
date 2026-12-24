// fab/bezier.ts — libs/kimath/src/bezier_curves.cpp BEZIER_POLY::GetPoly( std::vector<VECTOR2D>&, double ): quadratic
// curves by getQuadPoly (Raph Levien's parabola integral approximation), cubic ones by getCubicPoly (Hain et al.'s
// parabolic approximation, split at the inflection points).  The points are doubles; callers round as KiCad does.
type Pt = [number, number];

// bezier_curves.cpp approx_int / approx_inv_int
function approxInt(x: number): number { const d = 0.6744897501960817, d4 = d * d * d * d; return x / (1.0 - d + Math.pow(d4 + x * x * 0.25, 0.25)); }
function approxInvInt(x: number): number { const p = 0.39538816; return x * (1.0 - p + Math.sqrt(p * p + 0.25 * x * x)); }

/** BEZIER_POLY::getQuadPoly */
function quadPoly(c: Pt[], maxError: number): Pt[] {
  const ddx = 2 * c[1][0] - c[0][0] - c[2][0], ddy = 2 * c[1][1] - c[0][1] - c[2][1];
  const u0 = (c[1][0] - c[0][0]) * ddx + (c[1][1] - c[0][1]) * ddy;
  const u2 = (c[2][0] - c[1][0]) * ddx + (c[2][1] - c[1][1]) * ddy;
  const cross = (c[2][0] - c[0][0]) * ddy - (c[2][1] - c[0][1]) * ddx;
  const x0 = u0 / cross, x2 = u2 / cross;
  const scale = Math.abs(cross) / (Math.hypot(ddx, ddy) * Math.abs(x2 - x0));
  const a0 = approxInt(x0), a2 = approxInt(x2);
  // int n = std::ceil( … ): a straight curve gives NaN, and the loop below does not run
  const n = Math.ceil(0.5 * Math.abs(a2 - a0) * Math.sqrt(scale / maxError));
  const v0 = approxInvInt(a0), v2 = approxInvInt(a2);
  const out: Pt[] = [c[0]];
  const ev = (t: number): Pt => { const o = 1 - t; return [o * o * c[0][0] + 2 * o * t * c[1][0] + t * t * c[2][0], o * o * c[0][1] + 2 * o * t * c[1][1] + t * t * c[2][1]]; };
  for (let ii = 0; ii < n; ++ii) { const u = approxInvInt(a0 + (a2 - a0) * ii / n); out.push(ev((u - v0) / (v2 - v0))); }
  out.push(c[2]);
  return out;
}

/** BEZIER_POLY::getCubicPoly */
function cubicPoly(s: Pt, c1: Pt, c2: Pt, e: Pt, maxError: number): Pt[] {
  type P = [number, number]; type B = P[];
  const lerp = (a: P, b: P, t: number): P => [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  const cr = (a: P, b: P): number => a[0] * b[1] - a[1] * b[0];
  const dot = (a: P, b: P): number => a[0] * b[0] + a[1] * b[1];
  const dif = (a: P, b: P): P => [a[0] - b[0], a[1] - b[1]];
  const isFlat = (c: B, err: number): boolean => {
    const delta = dif(c[3], c[0]), d21 = dif(c[1], c[0]), d31 = dif(c[2], c[0]);
    const c1x = cr(delta, d21), c2x = cr(delta, d31), inv = 1 / dot(delta, delta);
    const d1 = c1x * c1x * inv, d2 = c2x * c2x * inv, f = c1x * c2x > 0 ? 3 / 4 : 4 / 9, f2 = f * f, tol = err * err;
    return d1 * f2 <= tol && d2 * f2 <= tol;
  };
  const evalAt = (c: B, t: number): P => { const o = 1 - t; const a = o * o * o, b = 3 * t * o * o, d = 3 * t * t * o, g = t * t * t; return [a * c[0][0] + b * c[1][0] + d * c[2][0] + g * c[3][0], a * c[0][1] + b * c[1][1] + d * c[2][1] + g * c[3][1]]; };
  const subdivide = (c: B, t: number): [B, B] => {
    const l1 = lerp(c[0], c[1], t), tmp = lerp(c[1], c[2], t), l2 = lerp(l1, tmp, t), r2 = lerp(c[2], c[3], t), r1 = lerp(tmp, r2, t), sh = lerp(l2, r1, t);
    return [[c[0], l1, l2, sh], [sh, r1, r2, c[3]]];
  };
  const thirdDev = (c: B): number => {
    const d = dif(c[1], c[0]); const l2 = dot(d, d); if (l2 < 1e-6) return 0; const l = Math.sqrt(l2);
    const r = (c[1][1] - c[0][1]) / l, ss = (c[0][0] - c[1][0]) / l, u = (c[1][0] * c[0][1] - c[0][0] * c[1][1]) / l;
    return Math.abs(r * c[2][0] + ss * c[2][1] + u);
  };
  const recursive = (c0: B, out: P[], thr: number): void => {
    const stack: B[] = [c0];
    while (stack.length) {
      const b = stack[stack.length - 1];
      if (b[3][0] === b[0][0] && b[3][1] === b[0][1]) stack.pop();
      else if (isFlat(b, thr)) { out.push(b[3]); stack.pop(); }
      else { const [l, r] = subdivide(b, 0.5); stack[stack.length - 1] = r; stack.push(l); }
    }
  };
  const isNaNB = (c: B): boolean => c.some((p) => isNaN(p[0]) || isNaN(p[1]));
  const parabolic = (c0: B, out: P[], err: number): void => {
    let c = c0;
    for (;;) {
      if (isNaNB(c)) break;
      if (isFlat(c, err)) { out.push(c[3]); break; }
      const d = thirdDev(c); if (d === 0) { recursive(c, out, err); break; }
      const t = 2 * Math.sqrt(err / (3 * d)); if (t > 1) { recursive(c, out, err); break; }
      const [b1, b2] = subdivide(c, t);
      if (isFlat(b1, err)) out.push(b1[3]); else recursive(b1, out, err);
      c = b2;
    }
  };
  const inflections = (c: B): { n: number; t1: number; t2: number } => {
    const A: P = [-c[0][0] + 3 * c[1][0] - 3 * c[2][0] + c[3][0], -c[0][1] + 3 * c[1][1] - 3 * c[2][1] + c[3][1]];
    const Bv: P = [3 * c[0][0] - 6 * c[1][0] + 3 * c[2][0], 3 * c[0][1] - 6 * c[1][1] + 3 * c[2][1]];
    const C: P = [-3 * c[0][0] + 3 * c[1][0], -3 * c[0][1] + 3 * c[1][1]];
    const a = 3 * cr(A, Bv), b = 3 * cr(A, C), cc = cr(Bv, C), r2 = b * b - 4 * a * cc;
    if (r2 >= 0 && a !== 0) {
      const r = Math.sqrt(r2); let t1 = (-b + r) / (2 * a), t2 = (-b - r) / (2 * a);
      const in1 = t1 > 0 && t1 < 1, in2 = t2 > 0 && t2 < 1;
      if (in1 && in2) { if (t1 > t2) [t1, t2] = [t2, t1]; return t2 - t1 > 0.00001 ? { n: 2, t1, t2 } : { n: 1, t1, t2 }; }
      if (in1) return { n: 1, t1, t2: 0 }; if (in2) return { n: 1, t1: t2, t2: 0 };
    }
    return { n: 0, t1: 0, t2: 0 };
  };
  const numInflections = (c: B): number => {
    const d21 = dif(c[1], c[0]), d32 = dif(c[2], c[1]), d43 = dif(c[3], c[2]);
    if (cr(d21, d32) * cr(d32, d43) < 0) return 1; if (cr(d21, d32) * cr(d21, d43) > 0) return 0;
    if ((dot(d21, d32) > 0) !== (dot(d32, d43) > 0)) return 0; return -1;
  };
  const ctrl: B = [[s[0], s[1]], [c1[0], c1[1]], [c2[0], c2[1]], [e[0], e[1]]];
  const out: P[] = [ctrl[0]];
  if (numInflections(ctrl) === 0) parabolic(ctrl, out, maxError);
  else {
    const f = inflections(ctrl);
    if (f.n === 2) {
      const [sub1, tmp1] = subdivide(ctrl, f.t1); parabolic(sub1, out, maxError);
      const g = inflections(tmp1);
      if (g.n === 0) out.push(tmp1[3]);
      else { const [sub2, sub3] = subdivide(tmp1, g.t1); recursive(sub2, out, maxError); parabolic(sub3, out, maxError); }
    } else if (f.n === 1) { const [sub1, sub2] = subdivide(ctrl, f.t1); parabolic(sub1, out, maxError); parabolic(sub2, out, maxError); }
    else parabolic(ctrl, out, maxError);
  }
  return out;
}

/** BEZIER_POLY::GetPoly: 3 control points are a quadratic curve, 4 a cubic one; a max error of 0 or less is 10. */
export function bezierPolyD(ctrl: Pt[], maxError: number): Pt[] {
  if (maxError <= 0) maxError = 10;
  if (ctrl.length === 3) return quadPoly(ctrl, maxError);
  return cubicPoly(ctrl[0], ctrl[1], ctrl[2], ctrl[3], maxError);
}
