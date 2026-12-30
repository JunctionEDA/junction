// region.mjs: the regions of a sketch, as Onshape finds them: curves are cut where they cross or touch, every bounded
// area is a region, an area inside another one is a hole in it.  Curves (mm, in the sketch's plane):
//   { name, a:[x,y], b:[x,y] } | { name, a, b, c:[x,y], r, ccw } (an arc from a to b) | { name, c, r } (a circle)
// -> [{ outer: [piece], inners: [[piece]] }], piece = a curve with `from`/`to` in the direction the loop runs
const EPS = 1e-5;
const TAU = 2 * Math.PI, mod = (a) => ((a % TAU) + TAU) % TAU;
const d2 = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const ang = (c, p) => Math.atan2(p[1] - c[1], p[0] - c[0]);

/** An arc through three points: centre, radius, direction. */
export function arcThrough(a, m, b) {
  const ax = m[0] - a[0], ay = m[1] - a[1], bx = b[0] - a[0], by = b[1] - a[1], d = 2 * (ax * by - ay * bx);
  if (Math.abs(d) < 1e-9) return null;
  const s = ax * ax + ay * ay, t = bx * bx + by * by, x = (by * s - ay * t) / d, y = (ax * t - bx * s) / d;
  return { c: [a[0] + x, a[1] + y], r: Math.hypot(x, y), ccw: d > 0 };
}
const sweep = (k) => k.a ? (k.ccw ? mod(ang(k.c, k.b) - ang(k.c, k.a)) : mod(ang(k.c, k.a) - ang(k.c, k.b))) || TAU : TAU;
/** Parameter 0..1 of a point on a curve, or null when it is not on it. */
function param(k, p) {
  if (!k.c) { const l = d2(k.a, k.b), t = ((p[0] - k.a[0]) * (k.b[0] - k.a[0]) + (p[1] - k.a[1]) * (k.b[1] - k.a[1])) / l; return t < -EPS || t > l + EPS ? null : Math.min(1, Math.max(0, t / l)); }
  if (!k.a) return mod(ang(k.c, p)) / TAU;
  const s = sweep(k), t = k.ccw ? mod(ang(k.c, p) - ang(k.c, k.a)) : mod(ang(k.c, k.a) - ang(k.c, p)); if (t <= s) return t / s;
  return (TAU - t) * k.r < EPS ? 0 : (t - s) * k.r < EPS ? 1 : null;
}
export function at(k, t) {
  if (!k.c) return [k.a[0] + (k.b[0] - k.a[0]) * t, k.a[1] + (k.b[1] - k.a[1]) * t];
  const g = k.a ? ang(k.c, k.a) + (k.ccw ? 1 : -1) * sweep(k) * t : TAU * t; return [k.c[0] + k.r * Math.cos(g), k.c[1] + k.r * Math.sin(g)];
}
/** Points where two curves meet. */
function meet(k, l) {
  let out = [];
  if (!k.c && !l.c) {
    const dx = k.b[0] - k.a[0], dy = k.b[1] - k.a[1], ex = l.b[0] - l.a[0], ey = l.b[1] - l.a[1], d = dx * ey - dy * ex, n = Math.hypot(dx, dy) * Math.hypot(ex, ey);
    if (Math.abs(d) < 1e-10 * n) out = [k.a, k.b, l.a, l.b];   // parallel: only where they lie on each other
    else { const t = ((l.a[0] - k.a[0]) * ey - (l.a[1] - k.a[1]) * ex) / d; out = [[k.a[0] + dx * t, k.a[1] + dy * t], k.a, k.b, l.a, l.b]; }
  } else if (k.c && l.c) {
    const d = d2(k.c, l.c); if (d < EPS && Math.abs(k.r - l.r) < EPS) out = [k.a, k.b, l.a, l.b].filter(Boolean);
    else if (d <= k.r + l.r + EPS && d >= Math.abs(k.r - l.r) - EPS) { const x = (d * d + k.r * k.r - l.r * l.r) / (2 * d), h = Math.sqrt(Math.max(0, k.r * k.r - x * x)), u = [(l.c[0] - k.c[0]) / d, (l.c[1] - k.c[1]) / d]; out = [[k.c[0] + u[0] * x - u[1] * h, k.c[1] + u[1] * x + u[0] * h], [k.c[0] + u[0] * x + u[1] * h, k.c[1] + u[1] * x - u[0] * h], k.a, k.b, l.a, l.b].filter(Boolean); }
  } else {
    if (k.c) return meet(l, k);
    const dx = k.b[0] - k.a[0], dy = k.b[1] - k.a[1], n = Math.hypot(dx, dy), ux = dx / n, uy = dy / n, t = (l.c[0] - k.a[0]) * ux + (l.c[1] - k.a[1]) * uy, h = (l.c[0] - k.a[0]) * -uy + (l.c[1] - k.a[1]) * ux;
    if (Math.abs(h) <= l.r + EPS) { const s = Math.sqrt(Math.max(0, l.r * l.r - h * h)); out = [[k.a[0] + ux * (t - s), k.a[1] + uy * (t - s)], [k.a[0] + ux * (t + s), k.a[1] + uy * (t + s)], k.a, k.b, l.a, l.b].filter(Boolean); }
  }
  const on = (c, p) => { const t = param(c, p); return t !== null && d2(at(c, t), p) < EPS * 3; };
  return out.filter((p) => on(k, p) && on(l, p));
}
const boxOf = (k) => k.c ? [k.c[0] - k.r, k.c[1] - k.r, k.c[0] + k.r, k.c[1] + k.r] : [Math.min(k.a[0], k.b[0]), Math.min(k.a[1], k.b[1]), Math.max(k.a[0], k.b[0]), Math.max(k.a[1], k.b[1])];

export function regions(curves) {
  const nodes = [], grid = new Map(), cell = (v) => Math.round(v / (EPS * 20));
  const node = (p) => { const x = cell(p[0]), y = cell(p[1]); for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const n of grid.get((x + i) + "," + (y + j)) || []) if (d2(nodes[n], p) < EPS * 4) return n; const n = nodes.push(p) - 1, k = x + "," + y; if (!grid.has(k)) grid.set(k, []); grid.get(k).push(n); return n; };
  const boxes = curves.map(boxOf), cuts = curves.map((k) => k.a ? [0, 1] : []), order = curves.map((_, i) => i).sort((i, j) => boxes[i][0] - boxes[j][0]);
  for (let x = 0; x < order.length; x++) for (let y = x + 1; y < order.length; y++) {
    const i = order[x], j = order[y], A = boxes[i], B = boxes[j]; if (B[0] > A[2] + EPS) break; if (B[1] > A[3] + EPS || A[1] > B[3] + EPS) continue;
    for (const p of meet(curves[i], curves[j])) { cuts[i].push(param(curves[i], p)); cuts[j].push(param(curves[j], p)); }
  }
  // pieces between two cuts; the same piece drawn twice counts once
  let pieces = []; const seen = new Set();
  curves.forEach((k, i) => {
    const len = k.c ? sweep(k) * k.r : d2(k.a, k.b), ts = [...new Set(cuts[i])].sort((a, b) => a - b).filter((t, n, all) => !n || (t - all[n - 1]) * len > EPS);
    if (!k.a) { if (!ts.length) ts.push(0); ts.push(ts[0] + 1); }
    for (let n = 0; n + 1 < ts.length; n++) {
      const p = at(k, ts[n]), q = at(k, ts[n + 1]), m = at(k, (ts[n] + ts[n + 1]) / 2), u = node(p), v = node(q), key = [Math.min(u, v), Math.max(u, v), cell(m[0]), cell(m[1])].join();
      if (seen.has(key)) continue; seen.add(key); pieces.push({ k, u, v, m, whole: !k.a && ts.length === 2, ccw: k.a ? k.ccw : true });
    }
  });
  // an edge that leads nowhere bounds nothing
  for (;;) { const deg = new Map(); for (const p of pieces) { deg.set(p.u, (deg.get(p.u) || 0) + 1); deg.set(p.v, (deg.get(p.v) || 0) + 1); } const kept = pieces.filter((p) => deg.get(p.u) > 1 && deg.get(p.v) > 1); if (kept.length === pieces.length) break; pieces = kept; }
  // half edges, turning at every node to the next one clockwise: the loops of the areas on their left
  const half = []; for (const p of pieces) { const a = { p, from: p.u, to: p.v, fwd: true }, b = { p, from: p.v, to: p.u, fwd: false }; a.twin = b; b.twin = a; half.push(a, b); }
  const dir = (h) => { const k = h.p.k, o = nodes[h.from]; if (!k.c) { const q = nodes[h.to]; return [Math.atan2(q[1] - o[1], q[0] - o[0]), 0]; } const c = h.p.ccw === h.fwd; return [ang(k.c, o) + (c ? Math.PI / 2 : -Math.PI / 2), (c ? 1 : -1) / k.r]; };
  const outAt = new Map(); for (const h of half) { const [a, bend] = dir(h); h.a = mod(a + 1e-7); h.bend = bend; if (!outAt.has(h.from)) outAt.set(h.from, []); outAt.get(h.from).push(h); }
  for (const l of outAt.values()) { l.sort((x, y) => Math.abs(x.a - y.a) > 2e-6 ? x.a - y.a : x.bend - y.bend); l.forEach((h, i) => { h.i = i; h.ring = l; }); }
  const loops = [];
  for (const h of half) {
    if (h.done) continue; const l = []; let e = h, area = 0;
    do { e.done = true; l.push(e); const p = nodes[e.from], q = nodes[e.to]; area += (p[0] * q[1] - q[0] * p[1]) / 2; if (e.p.k.c) { const s = e.p.whole ? TAU : sweep({ a: p, b: q, c: e.p.k.c, r: e.p.k.r, ccw: e.p.ccw === e.fwd }); area += (e.p.ccw === e.fwd ? 1 : -1) * e.p.k.r ** 2 * (s - Math.sin(s)) / 2; } e = e.twin.ring[(e.twin.i + e.twin.ring.length - 1) % e.twin.ring.length]; } while (e !== h);
    loops.push({ l, area });
  }
  const inside = (p, loop) => {   // crossings of a ray to the right, slightly tilted by the odd number
    let n = 0; const y = p[1] + 1.234567e-6;
    for (const e of loop.l) {
      const a = nodes[e.p.u], b = nodes[e.p.v], k = e.p.k;
      if (!k.c) { if ((a[1] > y) !== (b[1] > y) && a[0] + (y - a[1]) / (b[1] - a[1]) * (b[0] - a[0]) > p[0]) n++; continue; }
      const h = y - k.c[1]; if (Math.abs(h) >= k.r) continue; const s = Math.sqrt(k.r * k.r - h * h), arc = e.p.whole ? { c: k.c, r: k.r } : { a, b, c: k.c, r: k.r, ccw: e.p.ccw };
      for (const x of [k.c[0] - s, k.c[0] + s]) if (x > p[0] && param(arc, [x, y]) !== null) n++;
    }
    return n % 2 === 1;
  };
  const piece = (e) => ({ name: e.p.k.name, from: nodes[e.from], to: nodes[e.to], mid: e.p.m, c: e.p.k.c, r: e.p.k.r, whole: e.p.whole, ccw: e.p.ccw === e.fwd, key: e.p });
  const outer = loops.filter((x) => x.area > EPS), holes = loops.filter((x) => x.area < -EPS), out = outer.map((o) => ({ outer: o.l.map(piece), inners: [], area: o.area, loop: o }));
  for (const h of holes) {
    const own = new Set(h.l.map((e) => e.p)), p = h.l[0].p.m; let best = null;
    for (const r of out) if ((!best || r.area < best.area) && !r.loop.l.some((e) => own.has(e.p)) && inside(p, r.loop)) best = r;
    if (best) { best.inners.push(h.l.map(piece)); }
  }
  return out;
}
