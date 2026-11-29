// fab/nearby.ts — ZONE_FILLER::connect_nearby_polys (pcbnew/zone_filler.cpp) with the VERTEX_CONNECTOR helper and the
// parts of VERTEX_SET / VERTEX it uses (libs/kimath geometry/vertex_set.h, vertex_set.cpp), ported line by line.
//
// While a zone fill is deflated by half its minimum width, two lobes that were joined by a neck exactly as wide as the
// minimum come apart.  KiCad links each convex vertex to the nearest convex vertex of another outline (or of a far
// part of the same outline) within the minimum width by a zero-width spike, so the re-inflation grows the neck back.
// Works on board nanometres, as KiCad does; the outlines are fractured (one outline per polygon, no holes).
import type { Pt } from "./prims";

/** ADVANCED_CFG::m_TriangulateSimplificationLevel. */
const SIMPLIFICATION_LEVEL = 50;

class Vertex {
  prev: Vertex | null = null;
  next: Vertex | null = null;
  z = 0;
  prevZ: Vertex | null = null;
  nextZ: Vertex | null = null;
  earBlocker: Vertex | null = null;
  constructor(readonly i: number, readonly x: number, readonly y: number, readonly parent: VertexSet, readonly userData: number) {}
  same(o: Vertex): boolean { return this.x === o.x && this.y === o.y; }
  remove(): void {
    this.next!.prev = this.prev; this.prev!.next = this.next;
    if (this.prevZ) this.prevZ.nextZ = this.nextZ;
    if (this.nextZ) this.nextZ.prevZ = this.prevZ;
    this.next = null; this.prev = null; this.nextZ = null; this.prevZ = null;
  }
  updateOrder(): void { if (!this.z) this.z = this.parent.zOrder(this.x, this.y); }
  updateList(): void {
    let p = this.next!;
    while (p !== this) {
      if (p.same(p.next!)) {
        p = p.prev!; p.next!.remove();
        if (p === p.next) break;
      }
      p.updateOrder(); p = p.next!;
    }
    this.updateOrder(); this.zSort();
  }
  zSort(): void {
    const queue: Vertex[] = [this];
    for (let p = this.next; p && p !== this; p = p.next) queue.push(p);
    queue.sort((a, b) => (a.z !== b.z ? a.z - b.z : a.x !== b.x ? a.x - b.x : a.y !== b.y ? a.y - b.y : a.i - b.i));
    let prevElem: Vertex | null = null;
    for (const elem of queue) { elem.earBlocker = null; if (prevElem) prevElem.nextZ = elem; elem.prevZ = prevElem; prevElem = elem; }
    prevElem!.nextZ = null;
  }
  inTriangle(a: Vertex, b: Vertex, c: Vertex): boolean {
    const x = this.x, y = this.y;
    return (c.x - x) * (a.y - y) - (a.x - x) * (c.y - y) >= 0 && (a.x - x) * (b.y - y) - (b.x - x) * (a.y - y) >= 0 && (b.x - x) * (c.y - y) - (c.x - x) * (b.y - y) >= 0;
  }
  /** VERTEX::isEar( aMatchUserData = true ): the vertex is convex and no reflex vertex of its outline lies in its ear. */
  isEarMatching(): boolean {
    let a = this.prev!; const b: Vertex = this; let c = this.next!;
    while (a.userData !== this.userData) a = a.prev!;
    while (c.userData !== this.userData) c = c.next!;
    const P = this.parent;
    if (P.area(a, b, c) >= 0) return false;
    const blocksEar = (p: Vertex): boolean => p.userData === this.userData && p !== a && p !== c && p.inTriangle(a, b, c) && P.area(p.prev!, p, p.next!) >= 0;
    if (this.earBlocker && this.earBlocker.next && blocksEar(this.earBlocker)) return false;
    const minTX = Math.min(a.x, b.x, c.x), minTY = Math.min(a.y, b.y, c.y), maxTX = Math.max(a.x, b.x, c.x), maxTY = Math.max(a.y, b.y, c.y);
    const minZ = P.zOrder(minTX, minTY), maxZ = P.zOrder(maxTX, maxTY);
    let p = this.nextZ;
    while (p && p.z <= maxZ) { if (blocksEar(p)) { this.earBlocker = p; return false; } p = p.nextZ; }
    p = this.prevZ;
    while (p && p.z >= minZ) { if (blocksEar(p)) { this.earBlocker = p; return false; } p = p.prevZ; }
    return true;
  }
}

class VertexSet {
  readonly vertices: Vertex[] = [];
  private bx = 0; private by = 0; private bw = 0; private bh = 0;
  private readonly simplification = SIMPLIFICATION_LEVEL * SIMPLIFICATION_LEVEL;
  setBoundingBox(x0: number, y0: number, x1: number, y1: number): void { this.bx = x0; this.by = y0; this.bw = x1 - x0; this.bh = y1 - y0; }
  /** VERTEX_SET::zOrder: the Morton code of the point in the bounding box, 15 bits a side. */
  zOrder(px: number, py: number): number {
    const lx = Math.min(1, Math.max(0, (px - this.bx) / this.bw)), ly = Math.min(1, Math.max(0, (py - this.by) / this.bh));
    let x = Math.trunc((Number.isNaN(lx) ? 0 : lx) * 32767), y = Math.trunc((Number.isNaN(ly) ? 0 : ly) * 32767);
    x = (x | (x << 8)) & 0x00ff00ff; x = (x | (x << 4)) & 0x0f0f0f0f; x = (x | (x << 2)) & 0x33333333; x = (x | (x << 1)) & 0x55555555;
    y = (y | (y << 8)) & 0x00ff00ff; y = (y | (y << 4)) & 0x0f0f0f0f; y = (y | (y << 2)) & 0x33333333; y = (y | (y << 1)) & 0x55555555;
    return (x | (y << 1)) >>> 0;
  }
  /** Twice the signed area of the triangle p, q, r. */
  area(p: Vertex, q: Vertex, r: Vertex): number { return (q.y - p.y) * (r.x - q.x) - (q.x - p.x) * (r.y - q.y); }
  insertVertex(i: number, x: number, y: number, last: Vertex | null, userData: number): Vertex {
    const p = new Vertex(i, x, y, this, userData); this.vertices.push(p);
    if (!last) { p.prev = p; p.next = p; } else { p.next = last.next; p.prev = last; last.next!.prev = p; last.next = p; }
    return p;
  }
  createList(points: Pt[], tail: Vertex | null, userData: number): Vertex | null {
    const n = points.length; let sum = 0;
    for (let i = 0; i < n; i++) { const p1 = points[i], p2 = points[(i + 1) % n]; sum += (p2[0] - p1[0]) * (p2[1] + p1[1]); }
    let lx = 0, ly = 0, first = true;
    const add = (i: number): void => {
      const pt = points[i];
      if (first || (pt[0] - lx) * (pt[0] - lx) + (pt[1] - ly) * (pt[1] - ly) > this.simplification) { tail = this.insertVertex(i, pt[0], pt[1], tail, userData); lx = pt[0]; ly = pt[1]; first = false; }
    };
    if (sum > 0) for (let i = n - 1; i >= 0; i--) add(i); else for (let i = 0; i < n; i++) add(i);
    if (tail && tail.same(tail.next!)) tail.next!.remove();
    return tail;
  }
}

interface Result { o1: number; o2: number; v1: number; v2: number }

/** VERTEX_CONNECTOR: the pairs of nearby convex vertices to join, in the std::set<RESULTS> order. */
function findResults(polys: Pt[][], dist: number): Result[] {
  const vs = new VertexSet();
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const o of polys) for (const p of o) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  vs.setBoundingBox(x0, y0, x1, y1);
  const outlineDistances: number[][] = [];
  let tail: Vertex | null = null;
  polys.forEach((outline, i) => {
    const d = [0]; const n = outline.length;
    for (let j = 0; j < n; j++) { const a = outline[j], b = outline[(j + 1) % n]; d.push(d[d.length - 1] + Math.hypot(b[0] - a[0], b[1] - a[1])); }
    outlineDistances.push(d);
    tail = vs.createList(outline, tail, i);
  });
  if (tail) (tail as Vertex).updateList();
  if (!vs.vertices.length) return [];
  const limit2 = dist * dist;
  const getPoint = (pt: Vertex): Vertex | null => {
    const maxZ = vs.zOrder(pt.x + dist, pt.y + dist), minZ = vs.zOrder(pt.x - dist, pt.y - dist);
    let minDist = Infinity; let ret: Vertex | null = null;
    const check = (p: Vertex): void => {
      // a nearby point along the same contour is already connected
      if (p.userData === pt.userData) {
        const ds = outlineDistances[p.userData]; const direct = Math.abs(ds[p.i] - ds[pt.i]);
        if (Math.min(direct, ds[ds.length - 1] - direct) < dist) return;
      }
      const dx = p.x - pt.x, dy = p.y - pt.y; const d2 = dx * dx + dy * dy;
      if (d2 > 0 && d2 < limit2 && d2 < minDist && p.isEarMatching()) { minDist = d2; ret = p; }
    };
    let p = pt.nextZ; while (p && p.z <= maxZ) { check(p); p = p.nextZ; }
    p = pt.prevZ; while (p && p.z >= minZ) { check(p); p = p.prevZ; }
    return ret;
  };
  const results = new Map<string, Result>();
  const front = vs.vertices[0]; if (!front.next) return [];
  const visited = new Set<Vertex>();
  let p = front.next;
  while (p && p !== front) {
    if (!p.isEarMatching()) { p = p.next!; continue; }
    let q: Vertex | null = null;
    if (!visited.has(p) && (q = getPoint(p))) {
      visited.add(p);
      const key = `${p.userData},${q.userData},${p.i},${q.i}`;
      if (!visited.has(q) && !results.has(key)) {
        results.set(key, { o1: p.userData, o2: q.userData, v1: p.i, v2: q.i });
        // don't connect several points in the same vicinity: skip two points before and after each end
        visited.add(p.prev!); visited.add(p.prev!.prev!); visited.add(p.next!); visited.add(p.next!.next!);
        visited.add(q.prev!); visited.add(q.prev!.prev!); visited.add(q.next!); visited.add(q.next!.next!);
        visited.add(q);
      }
    }
    p = p.next!;
  }
  return [...results.values()].sort((a, b) => a.o1 - b.o1 || a.o2 - b.o2 || a.v1 - b.v1 || a.v2 - b.v2);
}

/**
 * ZONE_FILLER::connect_nearby_polys( aPolys, aDistance ): fractured outlines in millimetres, each convex vertex joined
 * to its nearest partner within `distance` by a zero-width spike (the partner point inserted after it, then the vertex
 * again).  Returns new outlines; the input is not changed.
 */
export function connectNearbyPolys(outlines: Pt[][], distance: number): Pt[][] {
  if (outlines.length < 1) return outlines;
  const iu = outlines.map((o) => o.map((p) => [Math.round(p[0] * 1e6), Math.round(p[1] * 1e6)] as Pt));
  const results = findResults(iu, Math.trunc(distance * 1e6));
  if (!results.length) return outlines;
  const insertion = new Map<number, [number, Pt][]>();
  for (const r of results) {
    const pt1 = outlines[r.o1][r.v1], pt2 = outlines[r.o2][r.v2];
    let l = insertion.get(r.o1); if (!l) { l = []; insertion.set(r.o1, l); }
    l.push([r.v1, pt1], [r.v1, pt2]);
  }
  const out = outlines.map((o) => o.slice());
  for (const [o, verts] of [...insertion.entries()].sort((a, b) => a[0] - b[0])) {
    // stable: pt1 before pt2 at one index, indices from highest to lowest
    const sorted = verts.map((v, k) => ({ v, k })).sort((a, b) => b.v[0] - a.v[0] || a.k - b.k).map((e) => e.v);
    const line = out[o];
    for (const [vertex, pt] of sorted) line.splice(vertex + 1, 0, [pt[0], pt[1]]);
  }
  return out;
}
