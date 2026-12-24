// system/space.ts — the boards of a system in space: where every board, part and pin is once the board is placed,
// the bodies the collision check and the 3D view use, and the placement that makes two connectors meet.
//
// System space is millimetres, x to the right and y down as the board editor shows a board (so a board placed at
// rotation 0, not flipped, looks in the layout view as it does in its editor), z up out of the screen.  A board is
// placed by the centre of its outline: the board's point p goes to R(rot) · M(flip) · (p − centre) + (x, y), where
// M mirrors x when the board is flipped (its back then faces up) and R turns as KiCad does (counter-clockwise on
// screen).  Its back face is at z and its front at z + thickness; flipped, the front is at z and faces down.
import type { Pt } from "../exports/board-geometry";
import type { BoardFacts, PartFact, PinFact } from "./boards";
import { matePin, num, placementOf, type Placement, type SystemBoard, type SystemLink } from "./format";

const r3 = (v: number): number => Math.round(v * 1000) / 1000;

export function centreOf(b: BoardFacts): Pt { return [(b.box[0] + b.box[2]) / 2, (b.box[1] + b.box[3]) / 2]; }

/** A board point in system space (x, y). */
export function toSystem(pl: Placement, b: BoardFacts, p: Pt): Pt {
  const c = centreOf(b); let x = p[0] - c[0]; const y = p[1] - c[1];
  if (pl.flip) x = -x;
  const a = (pl.rot * Math.PI) / 180, co = Math.cos(a), si = Math.sin(a);
  return [pl.x + x * co + y * si, pl.y - x * si + y * co];
}
/** A system point back on the board. */
export function toBoard(pl: Placement, b: BoardFacts, p: Pt): Pt {
  const c = centreOf(b); const dx = p[0] - pl.x, dy = p[1] - pl.y;
  const a = (pl.rot * Math.PI) / 180, co = Math.cos(a), si = Math.sin(a);
  let x = dx * co - dy * si; const y = dx * si + dy * co;
  if (pl.flip) x = -x;
  return [x + c[0], y + c[1]];
}

/** Which way a part's face points in system space: +1 up, −1 down. */
export function facing(pl: Placement, side: "front" | "back"): 1 | -1 { return (side === "front") !== pl.flip ? 1 : -1; }
/** The z of the board face a part sits on. */
export function faceZ(pl: Placement, b: BoardFacts, side: "front" | "back"): number { return facing(pl, side) > 0 ? pl.z + b.thickness : pl.z; }

/** A solid in system space: a prism over a polygon from z0 to z1. */
export interface Body { id: string; board: string; kind: "board" | "part"; ref?: string; pts: Pt[]; z0: number; z1: number; box: [number, number, number, number] }
const boxOf = (pts: Pt[]): [number, number, number, number] => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  return [x0, y0, x1, y1];
};

/** The bodies of a placed board: the laminate and each part. */
export function boardBodies(sb: SystemBoard, b: BoardFacts): Body[] {
  const pl = placementOf(sb); const out: Body[] = [];
  for (const [i, loop] of b.outline.entries()) { const pts = loop.map((p) => toSystem(pl, b, p)); out.push({ id: `${sb.id}:board:${i}`, board: sb.id, kind: "board", pts, z0: pl.z, z1: pl.z + b.thickness, box: boxOf(pts) }); if (i === 0) break; }
  for (const p of b.parts) {
    if (!p.pts.length || !(p.height > 0)) continue;
    const pts = p.pts.map((q) => toSystem(pl, b, q)); const z = faceZ(pl, b, p.side), d = facing(pl, p.side);
    out.push({ id: `${sb.id}:part:${p.ref}`, board: sb.id, kind: "part", ref: p.ref, pts, z0: d > 0 ? z : z - p.height, z1: d > 0 ? z + p.height : z, box: boxOf(pts) });
  }
  return out;
}

// ---------------------------------------------------------------- polygons

function segX(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o = (p: Pt, q: Pt, r: Pt) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = o(c, d, a), d2 = o(c, d, b), d3 = o(a, b, c), d4 = o(a, b, d);
  return ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) && ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9));
}
export function inside(pts: Pt[], p: Pt): boolean {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
}
/** Whether two polygons overlap (more than touch). */
export function polysOverlap(a: Pt[], b: Pt[]): boolean {
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) if (segX(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length])) return true;
  const mid = (p: Pt[]): Pt => { const s = p.reduce((m, q) => [m[0] + q[0], m[1] + q[1]] as Pt, [0, 0] as Pt); return [s[0] / p.length, s[1] / p.length]; };
  return (a.length > 2 && inside(b, mid(a))) || (b.length > 2 && inside(a, mid(b))) || (a.length > 2 && inside(b, a[0])) || (b.length > 2 && inside(a, b[0]));
}

/** Two bodies that are in each other, and how deep in z. */
export interface Collision { a: Body; b: Body; depth: number; at: Pt }
/** Every pair of bodies of different boards that overlap by more than `tol` mm in z, skipping the pairs in `skip`. */
export function collisions(bodies: Body[], skip: (a: Body, b: Body) => boolean = () => false, tol = 0.05): Collision[] {
  const out: Collision[] = [];
  for (let i = 0; i < bodies.length; i++) for (let j = i + 1; j < bodies.length; j++) {
    const a = bodies[i], b = bodies[j]; if (a.board === b.board) continue;
    const depth = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0); if (depth <= tol) continue;
    if (a.box[2] <= b.box[0] || b.box[2] <= a.box[0] || a.box[3] <= b.box[1] || b.box[3] <= a.box[1]) continue;
    if (skip(a, b) || !polysOverlap(a.pts, b.pts)) continue;
    const x0 = Math.max(a.box[0], b.box[0]), x1 = Math.min(a.box[2], b.box[2]), y0 = Math.max(a.box[1], b.box[1]), y1 = Math.min(a.box[3], b.box[3]);
    out.push({ a, b, depth: r3(depth), at: [r3((x0 + x1) / 2), r3((y0 + y1) / 2)] });
  }
  return out;
}

// ---------------------------------------------------------------- making two connectors meet

/** The pin pairs of a link: pin of a, the pin of b it meets (pins b does not have are left out). */
export function linkPairs(link: SystemLink, pa: PartFact, pb: PartFact): [PinFact, PinFact][] {
  const out: [PinFact, PinFact][] = []; const count = Math.max(pa.pins.length, pb.pins.length);
  const byPin = new Map(pb.pins.map((p) => [p.pin, p]));
  for (const p of pa.pins) { const q = matePin(link, p.pin, count); const hit = q === null ? undefined : byPin.get(q); if (hit) out.push([p, hit]); }
  return out;
}

/**
 * Where board b goes so the link's connector on it meets the connector on a: b is turned over when the two
 * connectors would face the same way, turned and moved so its pins sit over the pins they meet (a least squares
 * fit of the pin pairs, so a reversed or custom mapping turns the board the right way), and lifted so the boards'
 * facing surfaces are `gap` apart (the link's gap, or both connectors' heights).
 */
export function matedPlacement(link: SystemLink, a: SystemBoard, fa: BoardFacts, pa: PartFact, b: SystemBoard, fb: BoardFacts, pb: PartFact): Placement {
  const pla = placementOf(a); const dirA = facing(pla, pa.side);
  // b's connector has to face back at a's
  const flip = (pb.side === "front") === (dirA > 0);
  const gap = link.gap !== undefined && num(link.gap) > 0 ? num(link.gap) : Math.max(0.1, pa.height + pb.height);
  const pairs = linkPairs(link, pa, pb);
  const tgt: Pt[] = pairs.length ? pairs.map(([p]) => toSystem(pla, fa, [p.x, p.y])) : [toSystem(pla, fa, [pa.x, pa.y])];
  const base: Placement = { x: 0, y: 0, z: 0, rot: 0, flip };
  const src: Pt[] = pairs.length ? pairs.map(([, q]) => toSystem(base, fb, [q.x, q.y])) : [toSystem(base, fb, [pb.x, pb.y])];
  // 2D rigid fit: the angle that best turns src onto tgt about their centroids
  const mean = (ps: Pt[]): Pt => { let x = 0, y = 0; for (const p of ps) { x += p[0]; y += p[1]; } return [x / ps.length, y / ps.length]; };
  const ct = mean(tgt), cs = mean(src);
  let sdot = 0, scross = 0;
  for (let i = 0; i < src.length; i++) { const u = [src[i][0] - cs[0], src[i][1] - cs[1]], v = [tgt[i][0] - ct[0], tgt[i][1] - ct[1]]; sdot += u[0] * v[0] + u[1] * v[1]; scross += u[0] * v[1] - u[1] * v[0]; }
  // with a single pin (or pins in one spot) keep b's own turn
  let rot = src.length > 1 && Math.hypot(sdot, scross) > 1e-9 ? -(Math.atan2(scross, sdot) * 180) / Math.PI : num(b.rot);
  rot = Math.round(rot * 1000) / 1000; if (Math.abs(rot - Math.round(rot)) < 0.01) rot = Math.round(rot); rot = ((rot % 360) + 360) % 360; if (rot > 180) rot -= 360;
  const turned: Placement = { x: 0, y: 0, z: 0, rot, flip };
  const ts = mean((pairs.length ? pairs.map(([, q]) => [q.x, q.y] as Pt) : [[pb.x, pb.y] as Pt]).map((p) => toSystem(turned, fb, p)));
  // a's face the connector is on; b's facing surface sits gap above (or below) it
  const za = faceZ(pla, fa, pa.side);
  const zFace = za + dirA * gap;
  // b's connector face is zFace; b's back face (z) follows from which face that is
  const z = dirA > 0 ? zFace : zFace - fb.thickness;
  return { x: r3(ct[0] - ts[0]), y: r3(ct[1] - ts[1]), z: r3(z), rot, flip };
}

/** How far the link's pins are from meeting (mm, in the plane) and whether the connectors face each other at the gap. */
export function linkFit(link: SystemLink, a: SystemBoard, fa: BoardFacts, pa: PartFact, b: SystemBoard, fb: BoardFacts, pb: PartFact): { offset: number; facing: boolean; gap: number } {
  const pla = placementOf(a), plb = placementOf(b);
  const pairs = linkPairs(link, pa, pb);
  let offset = 0;
  for (const [p, q] of pairs) { const u = toSystem(pla, fa, [p.x, p.y]), v = toSystem(plb, fb, [q.x, q.y]); offset = Math.max(offset, Math.hypot(u[0] - v[0], u[1] - v[1])); }
  if (!pairs.length) { const u = toSystem(pla, fa, [pa.x, pa.y]), v = toSystem(plb, fb, [pb.x, pb.y]); offset = Math.hypot(u[0] - v[0], u[1] - v[1]); }
  const da = facing(pla, pa.side), db = facing(plb, pb.side);
  const za = faceZ(pla, fa, pa.side), zb = faceZ(plb, fb, pb.side);
  const gap = (zb - za) * da;
  return { offset: r3(offset), facing: da === -db && gap > 0, gap: r3(gap) };
}
