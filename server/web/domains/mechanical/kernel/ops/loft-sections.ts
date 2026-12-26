// loft-sections.ts — what Loft cannot ask of the kernel's own builder (BRepOffsetAPI_ThruSections passes a
// surface through sections and nothing else): guide curves, and a direction to leave the first profile and
// arrive at the last in (square to the profile, or carrying on the faces around a face used as a profile).
//
// The answer is more sections.  Every profile is walked the same way round from matching starts and cut into
// matching pieces (corner to corner when the profiles have as many corners; otherwise every profile is cut
// where any of them has a corner).  Matching points of the profiles are joined by a smooth curve that leaves
// and arrives as asked; six sections between each two profiles are read off those curves; each is then
// stretched and turned about its middle so that it passes through the guides; and the kernel puts its surface
// through all of them.  The pieces of the sections are splines through nine points each (straight pieces stay
// straight), so a profile is matched to about a millionth of its size, not exactly.
import { add, cross, dot, length, normalize, scale, sub, type Vec3 } from "../../core/geometry";
import type { EvalContext, Shape } from "../types";
import { measured } from "./blend-sections";
import { samplePoints, segment, splineThrough } from "./curves";
import { chains, edgeEnds, normalNear } from "./surface";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type LoftCondition = "none" | "normal" | "tangent";
export interface LoftEnd { kind: LoftCondition; magnitude: number }
export interface LoftProfile {
  wire: Shape;
  /** the face of a body round this edge of the profile, other than the profile's own: what "tangent" carries on */
  beside?: (edge: Shape) => Shape | null;
}

const M = 8;          // spans per piece of a section
const BETWEEN = 6;    // sections between two profiles
const lerp = (a: Vec3, b: Vec3, f: number): Vec3 => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
const mean = (pts: readonly Vec3[]): Vec3 => scale(pts.reduce((s, p) => add(s, p), [0, 0, 0] as Vec3), 1 / (pts.length || 1));

/** A profile as a function of how far round it (0 … 1 of its length), with where its corners are. */
interface Loop { closed: boolean; at(s: number): Vec3; edgeAt(s: number): Shape; breaks: number[]; length: number }

function loopOf(ctx: EvalContext, wire: Shape): Loop {
  const k = ctx.k;
  const all = chains(ctx, k.sub(wire, "edge"));
  if (all.length !== 1) throw ctx.fail("A profile's curves do not join into one chain.");
  const chain = all[0];
  let tip = chain.start;
  const segs = chain.edges.map((edge) => {
    const ends = edgeEnds(ctx, edge), m = measured(ctx, edge);
    const forward = length(sub(ends[0], tip)) <= length(sub(ends[1], tip));
    tip = forward ? ends[1] : ends[0];
    return { edge, forward, m };
  });
  const total = segs.reduce((s, x) => s + x.m.length, 0);
  if (!(total > 1e-9)) throw ctx.fail("A profile has no length.");
  const starts: number[] = []; let acc = 0;
  for (const s of segs) { starts.push(acc / total); acc += s.m.length; }
  const closed = chain.closed || (segs.length === 1 && length(sub(chain.start, chain.end)) < 1e-6);
  const find = (s: number) => { let i = segs.length - 1; while (i > 0 && starts[i] > s + 1e-12) i--; return i; };
  const wrap = (s: number) => (closed ? ((s % 1) + 1) % 1 : Math.max(0, Math.min(1, s)));
  return {
    closed, length: total,
    breaks: closed ? starts.slice() : [...starts, 1],
    edgeAt: (s) => segs[find(wrap(s))].edge,
    at: (s) => {
      const w = wrap(s), i = find(w), sg = segs[i];
      const f = Math.max(0, Math.min(1, ((w - starts[i]) * total) / sg.m.length));
      return sg.m.point(sg.m.at(sg.forward ? f : 1 - f)).p;
    },
  };
}

/** A loop walked from `s0` in direction `dir` (+1 / −1). */
function turned(l: Loop, s0: number, dir: number): Loop {
  if (!l.closed) {
    if (dir > 0) return l;
    return { ...l, at: (s) => l.at(1 - s), edgeAt: (s) => l.edgeAt(1 - s), breaks: l.breaks.map((b) => 1 - b).sort((a, b) => a - b) };
  }
  const map = (s: number) => s0 + dir * s;
  const breaks = l.breaks.map((b) => ((((b - s0) * dir) % 1) + 1) % 1).map((b) => (b > 1 - 1e-9 ? 0 : b)).sort((a, b) => a - b);
  // a round profile with one seam, started elsewhere, has its one corner at the start
  return { ...l, at: (s) => l.at(map(s)), edgeAt: (s) => l.edgeAt(map(s)), breaks: l.breaks.length <= 1 ? [0] : breaks };
}

const dense = (l: Loop, n = 96): Vec3[] => Array.from({ length: n }, (_, i) => l.at(l.closed ? i / n : i / (n - 1)));
function areaVector(pts: readonly Vec3[]): Vec3 {
  let a: Vec3 = [0, 0, 0];
  const c = mean(pts);
  for (let i = 0; i < pts.length; i++) a = add(a, cross(sub(pts[i], c), sub(pts[(i + 1) % pts.length], c)));
  return a;
}

/** A smooth curve through values at knots, with the slope at either end given or left free: its value at `t`. */
function rowCurve(tau: readonly number[], y: readonly Vec3[], d0: Vec3 | null, d1: Vec3 | null): (t: number) => Vec3 {
  const n = y.length;
  if (n === 2 && !d0 && !d1) return (t) => lerp(y[0], y[1], (t - tau[0]) / (tau[1] - tau[0]));
  const h = tau.slice(1).map((t, i) => t - tau[i]);
  // slopes d_i from the tridiagonal system of a C2 cubic spline, one coordinate at a time
  const d: Vec3[] = y.map(() => [0, 0, 0] as Vec3);
  for (let c = 0; c < 3; c++) {
    const a = new Array(n).fill(0), b = new Array(n).fill(0), cc = new Array(n).fill(0), r = new Array(n).fill(0);
    if (d0) { b[0] = 1; r[0] = d0[c]; } else { b[0] = 2; cc[0] = 1; r[0] = (3 * (y[1][c] - y[0][c])) / h[0]; }
    for (let i = 1; i < n - 1; i++) {
      a[i] = h[i]; b[i] = 2 * (h[i - 1] + h[i]); cc[i] = h[i - 1];
      r[i] = 3 * ((h[i] * (y[i][c] - y[i - 1][c])) / h[i - 1] + (h[i - 1] * (y[i + 1][c] - y[i][c])) / h[i]);
    }
    if (d1) { b[n - 1] = 1; r[n - 1] = d1[c]; } else { a[n - 1] = 1; b[n - 1] = 2; r[n - 1] = (3 * (y[n - 1][c] - y[n - 2][c])) / h[n - 2]; }
    for (let i = 1; i < n; i++) { const w = a[i] / b[i - 1]; b[i] -= w * cc[i - 1]; r[i] -= w * r[i - 1]; }
    d[n - 1][c] = r[n - 1] / b[n - 1];
    for (let i = n - 2; i >= 0; i--) d[i][c] = (r[i] - cc[i] * d[i + 1][c]) / b[i];
  }
  return (t) => {
    let i = 0; while (i < n - 2 && t > tau[i + 1]) i++;
    const u = (t - tau[i]) / h[i], u2 = u * u, u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
    return [0, 1, 2].map((c) => h00 * y[i][c] + h10 * h[i] * d[i][c] + h01 * y[i + 1][c] + h11 * h[i] * d[i + 1][c]) as Vec3;
  };
}

/** A vector turned about an axis-angle vector (Rodrigues). */
function rotate(v: Vec3, rv: Vec3): Vec3 {
  const a = length(rv);
  if (a < 1e-12) return v;
  const k = scale(rv, 1 / a), c = Math.cos(a), s = Math.sin(a);
  return add(add(scale(v, c), scale(cross(k, v), s)), scale(k, dot(k, v) * (1 - c)));
}

/** A polyline with length along it. */
function polyline(pts: Vec3[]): { at(u: number): Vec3; nearest(p: Vec3): { u: number; d: number } } {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + length(sub(pts[i], pts[i - 1])));
  const total = cum[cum.length - 1] || 1;
  return {
    at: (u) => {
      const s = Math.max(0, Math.min(1, u)) * total;
      let i = 1; while (i < pts.length - 1 && cum[i] < s) i++;
      return lerp(pts[i - 1], pts[i], (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1));
    },
    nearest: (p) => {
      let best = { u: 0, d: Infinity };
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], ab = sub(pts[i], a), l2 = dot(ab, ab) || 1;
        const f = Math.max(0, Math.min(1, dot(sub(p, a), ab) / l2));
        const d = length(sub(p, add(a, scale(ab, f))));
        if (d < best.d) best = { u: (cum[i - 1] + f * (cum[i] - cum[i - 1])) / total, d };
      }
      return best;
    },
  };
}

export interface Sections {
  /** the sections in order: the first and last stand where the first and last profiles do */
  wires: Shape[];
  /** the first section's pieces, each with the curve of the first profile it follows */
  first: { edge: Shape; source: Shape }[];
  closed: boolean;
}

/** The sections of a loft through `profiles` that follows `guides` and leaves and arrives as `start` and `end` say. */
export function loftSections(ctx: EvalContext, profiles: readonly LoftProfile[], guides: readonly Shape[], start: LoftEnd, end: LoftEnd, ruled = false): Sections {
  const oc = ctx.oc as any;
  if (profiles.length < 2) throw ctx.fail("Pick two or more profiles to loft through.");
  // ---- the profiles, walked the same way round from matching starts
  const raw = profiles.map((p) => loopOf(ctx, p.wire));
  const closed = raw[0].closed;
  if (raw.some((l) => l.closed !== closed)) throw ctx.fail("The profiles must all be closed, or all open.");
  const loops: Loop[] = [], centres: Vec3[] = [], areas: Vec3[] = [];
  raw.forEach((l, i) => {
    let pts = dense(l), c = mean(pts), a = areaVector(pts), out = l;
    if (i > 0) {
      const before = loops[i - 1];
      if (closed) {
        const dir = dot(a, areas[i - 1]) < 0 ? -1 : 1;
        const want = sub(before.at(0), centres[i - 1]);
        const cands = l.breaks.length > 1 ? l.breaks : Array.from({ length: 96 }, (_, j) => j / 96);
        let s0 = cands[0], best = Infinity;
        for (const s of cands) { const d = length(sub(sub(l.at(s), c), want)); if (d < best - 1e-9) { best = d; s0 = s; } }
        out = turned(l, s0, dir);
        if (dir < 0) a = scale(a, -1);
      } else {
        const a0 = before.at(0), a1 = before.at(1), b0 = l.at(0), b1 = l.at(1);
        if (length(sub(b0, a0)) + length(sub(b1, a1)) > length(sub(b1, a0)) + length(sub(b0, a1)) + 1e-9) out = turned(l, 0, -1);
      }
      pts = dense(out); c = mean(pts);
    }
    loops.push(out); centres.push(c); areas.push(a);
  });
  // ---- matching pieces
  const same = loops.every((l) => l.breaks.length === loops[0].breaks.length);
  let cuts: number[][];
  if (same) cuts = loops.map((l) => l.breaks.slice());
  else {
    const all = loops.flatMap((l) => l.breaks).sort((a, b) => a - b);
    const merged: number[] = [];
    for (const b of all) if (!merged.length || b - merged[merged.length - 1] > 0.01) merged.push(b);
    if (closed && merged.length > 1 && 1 - merged[merged.length - 1] < 0.01) merged.pop();
    cuts = loops.map(() => merged.slice());
  }
  const pieces = closed ? cuts[0].length : cuts[0].length - 1;
  if (pieces < 1) throw ctx.fail("A profile has no curve to loft.");
  const span = (i: number, j: number): [number, number] => {
    const c = cuts[i];
    return closed ? [c[j], j + 1 < c.length ? c[j + 1] : c[0] + 1] : [c[j], c[j + 1]];
  };
  // points[i][j][m]
  const points: Vec3[][][] = loops.map((l, i) => Array.from({ length: pieces }, (_, j) => { const [a, b] = span(i, j); return Array.from({ length: M + 1 }, (_, m) => l.at(a + ((b - a) * m) / M)); }));
  /** how far round profile `i` (0 … 1) as pieces and a fraction of one: j + f */
  const lambdaOf = (i: number, s: number): number => {
    for (let j = 0; j < pieces; j++) { const [a, b] = span(i, j); const x = closed && s < a - 1e-12 ? s + 1 : s; if (x >= a - 1e-12 && x <= b + 1e-12) return j + (x - a) / (b - a || 1); }
    return 0;
  };
  // ---- along the loft: knots by the distance between profiles
  const tau = [0];
  for (let i = 1; i < loops.length; i++) tau.push(tau[i - 1] + Math.max(1e-9, length(sub(centres[i], centres[i - 1]))));
  const size = Math.max(...loops.map((l) => l.length)) / Math.PI;
  const leave = (which: "start" | "end"): ((j: number, m: number) => Vec3) | null => {
    const e = which === "start" ? start : end;
    if (e.kind === "none") return null;
    const i = which === "start" ? 0 : loops.length - 1, towards = which === "start" ? sub(centres[1], centres[0]) : sub(centres[i], centres[i - 1]);
    const mag = Number.isFinite(e.magnitude) && e.magnitude > 0 ? e.magnitude : 1;
    if (e.kind === "normal") {
      let n = normalize(areas[i]);
      if (length(areas[i]) < 1e-9) throw ctx.fail("A profile that is not a closed loop has no normal: choose another condition.");
      if (dot(n, towards) < 0) n = scale(n, -1);
      return () => scale(n, mag);
    }
    const beside = profiles[i].beside;
    if (!beside) throw ctx.fail("“Tangent to faces” needs a face of a part as that profile: its neighbours are what the loft carries on.");
    return (j, m) => {
      const [a, b] = span(i, j), s = a + ((b - a) * m) / M, l = loops[i];
      // just inside the piece, so the point is on one edge (not on a corner between two)
      const si = a + (b - a) * Math.max(0.02, Math.min(0.98, m / M));
      const face = beside(l.edgeAt(si));
      if (!face) throw ctx.fail("A curve of the profile face has no face beside it to be tangent to.");
      const p = l.at(s), t = normalize(sub(l.at(si + 1e-4), l.at(si - 1e-4)));
      let d = normalize(cross(normalNear(ctx, face, l.at(si)), t));
      if (dot(d, towards) < 0) d = scale(d, -1);
      void p;
      return scale(d, mag);
    };
  };
  const d0 = ruled ? null : leave("start"), d1 = ruled ? null : leave("end");
  const rows = Array.from({ length: pieces }, (_, j) => Array.from({ length: M + 1 }, (_, m) => rowCurve(tau, loops.map((_, i) => points[i][j][m]), d0 ? d0(j, m) : null, d1 ? d1(j, m) : null)));
  // ---- guides: where each meets each profile
  const guideData = guides.map((g) => {
    const line = polyline(samplePoints(ctx, g, 256));
    const where = loops.map((l, i) => {
      let s = 0, best = Infinity;
      for (let q = 0; q < 256; q++) { const x = closed ? q / 256 : q / 255, d = line.nearest(l.at(x)).d; if (d < best) { best = d; s = x; } }
      let lo = s - 1 / 256, hi = s + 1 / 256;
      if (!closed) { lo = Math.max(0, lo); hi = Math.min(1, hi); }
      for (let q = 0; q < 40; q++) { const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3; if (line.nearest(l.at(m1)).d < line.nearest(l.at(m2)).d) hi = m2; else lo = m1; }
      s = (lo + hi) / 2;
      const hit = line.nearest(l.at(s));
      if (hit.d > Math.max(1e-3, 0.01 * size)) throw ctx.fail(`A guide does not touch profile ${i + 1} (it passes ${hit.d.toFixed(2)} mm away). A guide must meet every profile.`);
      return { u: hit.u, lambda: lambdaOf(i, closed ? ((s % 1) + 1) % 1 : s) };
    });
    // round a closed profile the short way from one profile to the next
    if (closed) for (let i = 1; i < where.length; i++) { while (where[i].lambda - where[i - 1].lambda > pieces / 2) where[i].lambda -= pieces; while (where[i - 1].lambda - where[i].lambda > pieces / 2) where[i].lambda += pieces; }
    return { line, where };
  });
  // ---- the sections
  const stations: { i: number; f: number }[] = [];
  for (let i = 0; i + 1 < loops.length; i++) for (let q = 0; q <= BETWEEN; q++) stations.push({ i, f: q / (BETWEEN + 1) });
  stations.push({ i: loops.length - 2, f: 1 });
  const wires: Shape[] = [];
  let first: { edge: Shape; source: Shape }[] = [];
  stations.forEach((st, index) => {
    const t = tau[st.i] + (tau[st.i + 1] - tau[st.i]) * st.f;
    let sec: Vec3[][] = rows.map((row) => row.map((fn) => fn(t)));
    if (guideData.length && st.f > 1e-9 && st.f < 1 - 1e-9) {
      const c = mean(sec.flat());
      const baseAt = (lambda: number): Vec3 => {
        const w = closed ? ((lambda % pieces) + pieces) % pieces : Math.max(0, Math.min(pieces - 1e-9, lambda));
        const j = Math.min(pieces - 1, Math.floor(w)), x = (w - j) * M, m = Math.min(M - 1, Math.floor(x));
        return lerp(sec[j][m], sec[j][m + 1], x - m);
      };
      const fixes = guideData.map((g) => {
        const a = g.where[st.i], b = g.where[st.i + 1];
        // the guide's point level with this section: where it crosses the plane through the section's middle,
        // square to the way the loft is going (half way along its stretch when it does not cross)
        const going = normalize(sub(centres[st.i + 1], centres[st.i]));
        const side = (u: number) => dot(sub(g.line.at(u), c), going);
        let ua = a.u, ub = b.u, uf = a.u + (b.u - a.u) * st.f;
        if (side(ua) * side(ub) < 0) { for (let q = 0; q < 50; q++) { const um = (ua + ub) / 2; if (side(ua) * side(um) <= 0) ub = um; else ua = um; } uf = (ua + ub) / 2; }
        const fu = Math.abs(b.u - a.u) > 1e-12 ? (uf - a.u) / (b.u - a.u) : st.f;
        const lambda = a.lambda + (b.lambda - a.lambda) * fu, G = g.line.at(uf);
        const from = sub(baseAt(lambda), c), to = sub(G, c);
        const lf = length(from) || 1, lt = length(to);
        const axis = cross(from, to), sin = length(axis) / (lf * (lt || 1)), ang = Math.atan2(sin, dot(from, to) / (lf * (lt || 1)));
        return { lambda: closed ? ((lambda % pieces) + pieces) % pieces : lambda, s: lt / lf, rv: length(axis) > 1e-12 ? scale(normalize(axis), ang) : ([0, 0, 0] as Vec3) };
      }).sort((x, y) => x.lambda - y.lambda);
      const fixAt = (lambda: number): { s: number; rv: Vec3 } => {
        if (fixes.length === 1) return fixes[0];
        let a = fixes[fixes.length - 1], b = fixes[0], la = a.lambda - pieces, lb = b.lambda;
        for (let q = 0; q < fixes.length; q++) if (fixes[q].lambda <= lambda) { a = fixes[q]; la = a.lambda; const nx = fixes[q + 1]; if (nx) { b = nx; lb = nx.lambda; } else { b = fixes[0]; lb = b.lambda + pieces; } }
        if (!closed) { if (lambda <= fixes[0].lambda) return fixes[0]; if (lambda >= fixes[fixes.length - 1].lambda) return fixes[fixes.length - 1]; }
        const w = (lambda - la) / (lb - la || 1), e = (1 - Math.cos(Math.PI * Math.max(0, Math.min(1, w)))) / 2;
        return { s: a.s + (b.s - a.s) * e, rv: lerp(a.rv, b.rv, e) };
      };
      sec = sec.map((piece, j) => piece.map((p, m) => { const fx = fixAt(j + m / M); return add(c, scale(rotate(sub(p, c), fx.rv), fx.s)); }));
      // the pieces still meet: the end of one is the start of the next
      for (let j = 0; j < pieces; j++) { const nx = j + 1 < pieces ? j + 1 : closed ? 0 : -1; if (nx >= 0) sec[j][M] = sec[nx][0]; }
    }
    // each piece as an edge: straight when its points are in line, else a spline that runs on smoothly from its neighbour
    const straight = (pts: Vec3[]) => { const a = pts[0], d = sub(pts[M], a), l = length(d); if (l < 1e-9) return false; return pts.every((p) => length(cross(sub(p, a), d)) / l < 1e-7 * Math.max(1, l)); };
    const joint = (j: number): Vec3 | null => {
      const prev = j > 0 ? j - 1 : closed ? pieces - 1 : -1;
      if (prev < 0) return null;
      const a = sub(sec[j][0], sec[prev][M - 1]), b = sub(sec[j][1], sec[j][0]);
      if (length(a) < 1e-12 || length(b) < 1e-12 || dot(normalize(a), normalize(b)) < Math.cos(0.35)) return null;
      if (straight(sec[prev]) || straight(sec[j])) return null;
      return normalize(sub(sec[j][1], sec[prev][M - 1]));
    };
    // when one end of a piece runs on from its neighbour, the other leaves as its first three points say
    const ends = (pts: Vec3[], a: Vec3 | null, b: Vec3 | null): { start?: Vec3 | null; end?: Vec3 | null } => {
      if (!a && !b) return {};
      const est = (p0: Vec3, p1: Vec3, p2: Vec3): Vec3 => normalize(add(add(scale(p0, -3), scale(p1, 4)), scale(p2, -1)));
      return { start: a || est(pts[0], pts[1], pts[2]), end: b || scale(est(pts[M], pts[M - 1], pts[M - 2]), -1) };
    };
    const mw = ctx.tmp(new oc.BRepBuilderAPI_MakeWire());
    for (let j = 0; j < pieces; j++) {
      const pts = sec[j];
      if (length(sub(pts[0], pts[M])) < 1e-9 && pieces > 1) throw ctx.fail("A section of the loft closes up to nothing. Move the guides, or lower the magnitude.");
      const nextJ = j + 1 < pieces ? j + 1 : closed ? 0 : -1;
      const e = straight(pts) ? segment(ctx, pts[0], pts[M]) : pieces === 1 && closed
        ? splineThrough(ctx, pts.slice(0, M), { closed: true })
        : splineThrough(ctx, pts, ends(pts, joint(j), nextJ >= 0 ? joint(nextJ) : null));
      mw.Add(oc.TopoDS.Edge(e));
      if (!mw.IsDone()) throw ctx.fail("A section of the loft could not be built.");
    }
    const wire: Shape = ctx.own(mw.Wire());
    wires.push(wire);
    if (index === 0) {
      // the wire's own edges (joining them may have copied them), each matched to its piece by where its middle is
      const mine = ctx.k.sub(wire, "edge").map((edge) => { const m = measured(ctx, edge); return { edge, mid: m.point(m.at(0.5)).p }; });
      first = sec.map((pts, j) => {
        const [a, b] = span(0, j), at = pts[M / 2];
        const hit = mine.reduce((x, y) => (length(sub(y.mid, at)) < length(sub(x.mid, at)) ? y : x));
        return { edge: hit.edge, source: loops[0].edgeAt((a + b) / 2) };
      });
    }
  });
  return { wires, first, closed };
}
