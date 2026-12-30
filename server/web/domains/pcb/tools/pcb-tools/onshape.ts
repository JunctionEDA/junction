// pcb-tools/onshape.ts — the live link between a board and an Onshape Part Studio: what changed on which side.
//
// The board goes to Onshape as a JSON tab (boardData, "junction-board/1") from which the feature "Junction board"
// builds it, and a script reads the geometry back (parseRead).  Whatever somebody does in Onshape after that feature (a
// Transform on a part, a cut, a hole) stays there and is done again to whatever Junction writes next.  So three things
// are held apart for every item: `base`, what the JSON tab says; the edit, what Onshape makes of it; and the board.
//   - An item Onshape leaves as it was built follows the board.
//   - An edit that is new is a change for the board's review (the IDX exchange's inbox, mcad-idx.ts).
//   - An edit that was decided there, or that the board has moved on from, is no news.  The base is then chosen so that
//     the edit lands where the board has the item: nothing is moved twice, and nothing is asked twice.
//
// Frames: items are in board coordinates (mm, Y down).  The JSON tab and the read-back are in the studio's: mm, Y up, the
// board from z = 0 to its thickness, the origin a point of the board that is fixed when the link is made.
//
// Pure: no network here (mcp/onshape-sync.ts makes the steps).  The feature and the read-back script are in
// server/onshape, with an example of both formats for every kind of edit in its test/fixtures.
import type { BoardDoc, Pt } from "./types";
import { arcPoints } from "./distances";
import { idxItems, itemDiff, keepHeights, samePoly, segments, writeIdx, type IdxDiff, type IdxItem, type IdxState, type KeepoutType, type Seg } from "./mcad-idx";
import { heightModels } from "./mcad-heights";
import { K } from "./state";
import { norm180 } from "./util";

/** The name the exchange knows this link by (IdxInbox.from). */
export const SYSTEM = "Onshape";
/** Goes up when boardData lays the same items out in another way (the sides of a part are known by their number). */
export const WRITER = 1;

const TOL = 0.005;          // mm: places and sizes this near are the same
const TOL_TURN = 0.01;      // degrees
const TOL_CURVE = 0.01;     // mm: outlines (samePoly's own limit, so both agree on what is a change)
const AFTER_SEND = 0.02;    // mm and degrees: what our own change of the base may be off by when it is read back
const HOLE_MAX = 10;        // mm: a wider round opening made in Onshape is a cutout, not a drilled hole
const NOTES_MAX = 12, NOTE_DAYS = 14;

const RAD = Math.PI / 180, TURN = 2 * Math.PI;
const r4 = (v: number): number => { const x = Math.round(v * 1e4) / 1e4; return x === 0 ? 0 : x; };
const dist = (a: Pt, b: Pt): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
const near = (a: number | undefined, b: number | undefined, t: number): boolean => Math.abs((a || 0) - (b || 0)) <= t;
const area = (P: Pt[]): number => { let a = 0; for (let i = 0; i < P.length; i++) { const p = P[i], q = P[(i + 1) % P.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };
/** The points in the direction every outline here runs in (positive area by the numbers). */
const wound = (P: Pt[]): Pt[] => (area(P) < 0 ? P.slice().reverse() : P);
const inside = (p: Pt, P: Pt[]): boolean => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const a = P[i], b = P[j]; if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
const boxOf = (P: Pt[]): [number, number, number, number] => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const p of P) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); } return [x0, y0, x1, y1]; };
const middle = (P: Pt[]): Pt => { const b = boxOf(P); return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; };

/** A board point in the studio, and back. */
export const toStudio = (p: Pt, origin: Pt): Pt => [r4(p[0] - origin[0]), r4(origin[1] - p[1])];
export const toBoard = (p: Pt, origin: Pt): Pt => [r4(p[0] + origin[0]), r4(origin[1] - p[1])];

// ---------------------------------------------------------------- outlines as lines and arcs

/** A piece of an outline: a line from a to b, or an arc (a circle when a is b) round c, from the angle a0 on by sw. */
interface Curve { a: Pt; b: Pt; c?: Pt; r?: number; a0?: number; sw?: number }
const up = (v: number): number => ((v % TURN) + TURN) % TURN;
function arcOf(a: Pt, m: Pt, b: Pt): Curve {
  const g = K.arcFrom3(a, m, b); if (!g || !(g.r < 1e5)) return { a, b };
  const at = (p: Pt): number => Math.atan2(p[1] - g.y, p[0] - g.x), a0 = at(a), s = up(at(b) - a0);
  return { a, b, c: [g.x, g.y], r: g.r, a0, sw: up(at(m) - a0) <= s ? s : s - TURN };
}
const circleOf = (c: Pt, r: number): Curve => { const a: Pt = [c[0] + r, c[1]]; return { a, b: a, c, r, a0: 0, sw: TURN }; };
const along = (u: Curve, t: number): Pt => u.c ? [u.c[0] + u.r! * Math.cos(u.a0! + u.sw! * t), u.c[1] + u.r! * Math.sin(u.a0! + u.sw! * t)] : [u.a[0] + (u.b[0] - u.a[0]) * t, u.a[1] + (u.b[1] - u.a[1]) * t];
const turned = (u: Curve): Curve => u.c ? { a: u.b, b: u.a, c: u.c, r: u.r, a0: u.a0! + u.sw!, sw: -u.sw! } : { a: u.b, b: u.a };
const longness = (u: Curve): number => (u.c ? Math.abs(u.sw!) * u.r! : dist(u.a, u.b));
/** Where on the curve the point is nearest (0 .. 1), and how far off. */
function whereOn(u: Curve, p: Pt): { t: number; d: number } {
  if (!u.c) { const dx = u.b[0] - u.a[0], dy = u.b[1] - u.a[1], l = dx * dx + dy * dy, t = l ? Math.max(0, Math.min(1, ((p[0] - u.a[0]) * dx + (p[1] - u.a[1]) * dy) / l)) : 0; return { t, d: Math.hypot(p[0] - u.a[0] - t * dx, p[1] - u.a[1] - t * dy) }; }
  const span = Math.abs(u.sw!), rel = up(Math.sign(u.sw!) * (Math.atan2(p[1] - u.c[1], p[0] - u.c[0]) - u.a0!));
  if (rel <= span + 1e-9) return { t: Math.min(1, rel / span), d: Math.abs(dist(p, u.c) - u.r!) };
  const da = dist(p, u.a), db = dist(p, u.b); return da <= db ? { t: 0, d: da } : { t: 1, d: db };
}
const AT_LINE = [0, 0.5], AT_ARC = [0, 0.25, 0.5, 0.75];
function lieOn(A: Curve[], B: Curve[], tol: number): boolean {
  let hint = 0;   // both run the same way round, so the next point is on the same piece or the next
  const on = (p: Pt): boolean => { for (let i = 0; i < B.length; i++) { const j = (hint + i) % B.length; if (whereOn(B[j], p).d <= tol) { hint = j; return true; } } return false; };
  return A.every((u) => (u.c ? AT_ARC : AT_LINE).every((t) => on(along(u, t))));
}
/** The points of a closed outline, arcs in the chords the board's own Edge.Cuts are read in (drc.ts edgeShapes). */
function pointsOf(C: Curve[]): Pt[] {
  const out: Pt[] = [];
  for (const u of C) {
    if (!u.c) out.push(u.a);
    else if (C.length === 1) for (let i = 0; i < 48; i++) out.push([u.c[0] + u.r! * Math.cos(i * Math.PI / 24), u.c[1] + u.r! * Math.sin(i * Math.PI / 24)]);
    else out.push(...arcPoints({ x: u.c[0], y: u.c[1], r: u.r!, a0: u.a0!, a1: u.a0! + u.sw!, anticlockwise: u.sw! < 0 }, u.a, u.b).slice(0, -1));
  }
  return tidy(out);
}
/** As mcad-idx.ts keeps an outline: rounded, one direction, no point on the straight line between its neighbours. */
function tidy(P0: Pt[]): Pt[] {
  const P: Pt[] = []; for (const p of wound(P0)) if (!P.length || dist(P[P.length - 1], p) > 1e-6) P.push(p);
  while (P.length > 1 && dist(P[0], P[P.length - 1]) <= 1e-6) P.pop();
  const out = P.filter((b, i) => { const a = P[(i + P.length - 1) % P.length], c = P[(i + 1) % P.length]; return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / (dist(a, c) || 1) > 1e-4; });
  return (P.length < 4 || out.length < 3 ? P : out).map((p) => [r4(p[0]), r4(p[1])]);
}
const curvesFrom = (S: Seg[]): Curve[] => S.map((s) => s.k === "line" ? { a: s.a, b: s.b } : s.k === "arc" ? arcOf(s.a, s.m, s.b) : circleOf(s.c, s.r));
const CURVES = new WeakMap<IdxItem, Curve[]>();
function curvesOf(it: IdxItem): Curve[] { let c = CURVES.get(it); if (!c) { c = curvesFrom(segments(wound(it.poly || []))); CURVES.set(it, c); } return c; }
const sameOutline = (a: IdxItem, b: IdxItem): boolean => (lieOn(curvesOf(a), curvesOf(b), TOL_CURVE) && lieOn(curvesOf(b), curvesOf(a), TOL_CURVE)) || (!!a.poly && !!b.poly && samePoly(a.poly, b.poly));

// ---------------------------------------------------------------- the same, or not

type Place = Pick<IdxItem, "x" | "y" | "rot" | "side">;
function samePlace(a: Place, b: Place, tol = TOL, turn = TOL_TURN): boolean { return near(a.x, b.x, tol) && near(a.y, b.y, tol) && Math.abs(norm180((a.rot || 0) - (b.rot || 0))) <= turn && (a.side || "top") === (b.side || "top"); }
// a KiCad rule area has no height and no kind "other" (it comes back as one for parts), so neither can be a change
const keepsOut = (k: KeepoutType | undefined): string => (k === "route" || k === "via" ? k : "component");
const onTop = (i: IdxItem): boolean => (i.z1 ?? 1) > 0.01, onBottom = (i: IdxItem): boolean => (i.z0 ?? -1) < -0.01;
/** Whether an item is the same in both, as far as moving things on a board goes. */
export function sameItem(a: IdxItem, b: IdxItem): boolean {
  if (a === b) return true; if (a.kind !== b.kind) return false;
  if (a.kind === "component") return samePlace(a, b);
  if (a.kind === "hole") return near(a.x, b.x, TOL) && near(a.y, b.y, TOL) && near(a.d, b.d, TOL);
  if (a.kind === "keepout" && (keepsOut(a.keepout) !== keepsOut(b.keepout) || onTop(a) !== onTop(b) || onBottom(a) !== onBottom(b))) return false;
  return sameOutline(a, b);
}
/** Whether what the JSON tab says of an item is out of date. */
function stale(b: IdxItem, n: IdxItem): boolean {
  if (!sameItem(b, n)) return true;
  if (b.kind === "component") return b.name !== n.name || !near(b.height, n.height, 0.01) || !samePoly(b.poly, n.poly);
  if (b.kind === "hole") return b.name !== n.name || !!b.plated !== !!n.plated;
  if (b.kind === "keepout") return b.name !== n.name || !near(b.z0, n.z0, 0.01) || !near(b.z1, n.z1, 0.01);
  return b.kind === "board" && !near(b.thickness, n.thickness, 0.001);
}

// ---------------------------------------------------------------- the JSON tab

/** Where the loop goes next: [x, y] a line to there, [x, y, mx, my] an arc to there through (mx, my). */
export type EdgeEl = number[];
interface Shape { edge?: EdgeEl[]; circle?: [number, number, number] }
const elOf = (s: Seg): EdgeEl => (s.k === "arc" ? [s.b[0], s.b[1], s.m[0], s.m[1]] : s.k === "line" ? [s.b[0], s.b[1]] : []).map(r4);
function shapeOf(poly: Pt[], origin: Pt): Shape {
  const S = segments(wound(poly.map((p) => toStudio(p, origin))));
  if (S.length === 1 && S[0].k === "circle") return { circle: [r4(S[0].c[0]), r4(S[0].c[1]), r4(S[0].r)] };
  return { edge: S.map(elOf) };
}
export interface PartGeom { x: number; y: number; rot: number; side: "top" | "bottom"; h: number; edge: EdgeEl[] }
/** A part as the JSON tab has it: its outline in its own frame (mcad/junction_mcad/cadmath.py part_outline), running
 *  counter-clockwise.  Its turn is read back from two sides that meet at an angle (a round side counts as the line between
 *  its ends), so an outline that has none, a round can say, keeps its chords. */
export function partGeom(it: IdxItem, origin: Pt): PartGeom {
  const side = it.side === "bottom" ? "bottom" : "top", poly = it.poly && it.poly.length > 2 ? it.poly : [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
  const P = wound(side === "bottom" ? poly : poly.map((p) => [p[0], -p[1]])), S = segments(P), [x, y] = toStudio([it.x || 0, it.y || 0], origin);
  const dirs = S.flatMap((s) => (s.k !== "circle" && dist(s.a, s.b) > 0.05 ? [Math.atan2(s.b[1] - s.a[1], s.b[0] - s.a[0])] : []));
  const angled = dirs.some((a) => Math.abs(Math.sin(a - dirs[0])) > 0.2);
  return { x, y, rot: r4(it.rot || 0), side, h: it.height && it.height > 0.01 ? r4(it.height) : 0.1, edge: angled ? S.map(elOf) : tidy(P) };
}

/** The text of the JSON tab for these items ("junction-board/1"). */
export function boardData(items: IdxItem[], o: { origin: Pt; name: string; seq: number; notes?: string[] }): string {
  const board = items.find((i) => i.kind === "board"), t = board && board.thickness ? r4(board.thickness) : 1.6, of = (k: IdxItem["kind"]): IdxItem[] => items.filter((i) => i.kind === k);
  return JSON.stringify({
    format: "junction-board/1", seq: o.seq, board: o.name, origin: [r4(o.origin[0]), r4(o.origin[1])],
    pcb: { key: "BOARD", t, ...(board && board.poly ? shapeOf(board.poly, o.origin) : { edge: [] }) },
    cutouts: of("cutout").map((c) => ({ key: c.key, ...shapeOf(c.poly || [], o.origin) })),
    holes: of("hole").map((h) => { const [x, y] = toStudio([h.x!, h.y!], o.origin); return { key: h.key, name: h.name, x, y, d: r4(h.d!), plated: !!h.plated }; }),
    parts: of("component").map((p) => ({ key: p.key, name: p.name, ...partGeom(p, o.origin) })),
    keepouts: of("keepout").map((k) => ({ key: k.key, name: k.name, kind: k.keepout || "other", z0: r4((k.z0 ?? -t - 25) + t), z1: r4((k.z1 ?? 25) + t), edge: ringOf(k.poly || [], o.origin) })),
    notes: o.notes || [] });
}
/** A keep-out's outline; the format has no circle for one, so a round one is two arcs. */
function ringOf(poly: Pt[], origin: Pt): EdgeEl[] {
  const s = shapeOf(poly, origin); if (s.edge) return s.edge;
  const [x, y, r] = s.circle!; return [[r4(x - r), y, x, r4(y + r)], [r4(x + r), y, x, r4(y - r)]];
}

/** Whether two outlines touch, cross, or lie one in the other. */
function meet(A: Pt[], B: Pt[]): boolean {
  const a = boxOf(A), b = boxOf(B); if (a[0] > b[2] + 0.01 || b[0] > a[2] + 0.01 || a[1] > b[3] + 0.01 || b[1] > a[3] + 0.01) return false;
  const on = (P: Pt[], Q: Pt[]): boolean => P.some((p) => inside(p, Q) || Q.some((q, i) => whereOn({ a: q, b: Q[(i + 1) % Q.length] }, p).d < 0.01)), side = (p: Pt, q: Pt, r: Pt): boolean => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]) > 0;
  return on(A, B) || on(B, A) || A.some((p, i) => { const q = A[(i + 1) % A.length]; return B.some((r, j) => { const u = B[(j + 1) % B.length]; return side(p, q, r) !== side(p, q, u) && side(r, u, p) !== side(r, u, q); }); });
}
export interface Filter { parts?: "all" | "tall" | "none"; minHeight?: number }
/** The items that go to Onshape: the parts the link's options ask for that stand on the board (a test point has no
 *  height), and the holes and cutouts that are ones there too (one cut into by the outline or by a bigger one, a mouse
 *  bite say, has another shape in the board and would read as changed). */
export function sentItems(items: IdxItem[], o: Filter = {}): IdxItem[] {
  const board = items.find((i) => i.kind === "board"), cuts: IdxItem[] = [], kept = new Set<IdxItem>();
  for (const c of items.filter((i) => i.kind === "cutout" && !!i.poly).sort((a, b) => Math.abs(area(b.poly!)) - Math.abs(area(a.poly!)))) if (!cuts.some((u) => meet(u.poly!, c.poly!))) { cuts.push(c); kept.add(c); }
  const rims = (board ? [board] : []).concat(cuts);
  for (const h of items.filter((i) => i.kind === "hole").sort((a, b) => b.d! - a.d!)) {
    const c: Pt = [h.x!, h.y!], r = h.d! / 2;
    if ((board && !inside(c, board.poly!)) || cuts.some((u) => inside(c, u.poly!)) || rims.some((e) => curvesOf(e).some((u) => whereOn(u, c).d < r + 0.01))) continue;
    let free = true; for (const k of kept) if (k.kind === "hole" && dist(c, [k.x!, k.y!]) < r + k.d! / 2 + 0.01) { free = false; break; }
    if (free) kept.add(h);
  }
  return items.filter((i) => i.kind === "hole" || i.kind === "cutout" ? kept.has(i) : i.kind !== "component" || (i.height !== 0 && (o.parts === "none" ? false : o.parts === "tall" ? (i.height || 0) > (o.minHeight || 0) : true)));
}

// ---------------------------------------------------------------- the read-back

export type ReadEdge = [string, ...number[]];
export type ReadFace = number[];                       // [number of the face, normal x y z, a point on it x y z]
export interface ReadKeepout { k: string; same?: number; id?: string; name?: string; kind?: string; z?: [number, number]; edge?: ReadEdge[] }
export interface Read {
  v: number; seq: number; status: "ok" | "missing" | "error"; problems: { k: string; t: string }[];
  pcb: { n: number; z: [number, number]; top: ReadEdge[]; bottom: ReadEdge[]; sides: ReadFace[] };
  parts: [string, 0 | ReadFace[]][]; keepouts: ReadKeepout[]; others: { id: string; name?: string; box: number[] }[];
}
/** The answer of readback.fs (its text, or the same already parsed), with every list there. */
export function parseRead(src: unknown): Read {
  let j = src as Partial<Read> | null; if (typeof src === "string") { try { j = JSON.parse(src) as Partial<Read>; } catch { j = null; } }
  if (!j || typeof j !== "object" || typeof j.status !== "string") throw new Error("Onshape's answer could not be read.");
  if (Number(j.v) > 1) throw new Error("The Junction features in the Onshape document are newer than this Junction. Reload the page, or update Junction.");
  const p = j.pcb || ({} as Partial<Read["pcb"]>), list = <T>(v: T[] | undefined): T[] => (Array.isArray(v) ? v : []);
  return { v: 1, seq: Number(j.seq) || 0, status: j.status, problems: list(j.problems), pcb: { n: Number(p.n) || 0, z: Array.isArray(p.z) ? p.z : [0, 0], top: list(p.top), bottom: list(p.bottom), sides: list(p.sides) }, parts: list(j.parts), keepouts: list(j.keepouts), others: list(j.others) };
}

interface Loop { curves: Curve[]; poly: Pt[]; area: number }
/** Loose edges joined into closed outlines, each running the way outlines here do.  `map` places a point of the
 *  read-back; it may mirror (the studio's Y is up, the board's down). */
export function loopsOf(edges: ReadEdge[], map: (p: Pt) => Pt = (p) => p): { loops: Loop[]; open: boolean } {
  const near2 = (a: Pt, b: Pt): boolean => dist(a, b) <= 0.002, loops: Loop[] = [], strands: Curve[][] = [];
  const close = (C: Curve[]): void => { const flat = pointsOf(C), a = Math.abs(area(flat)); let s = 0; for (const u of C) for (const t of [0, 1 / 3, 2 / 3]) { const p = along(u, t), q = along(u, t + 1 / 3); s += p[0] * q[1] - q[0] * p[1]; } loops.push({ curves: s < 0 ? C.map(turned).reverse() : C, poly: flat, area: a }); };
  for (const [k, ...v] of edges) {
    const p = (i: number): Pt => map([v[i], v[i + 1]]);
    if (k === "C") close([circleOf(p(0), v[2])]);
    else if (k === "L") strands.push([{ a: p(0), b: p(2) }]);
    else if (k === "A") strands.push([arcOf(p(0), p(4), p(2))]);
    else if (k === "S") { const s: Curve[] = []; for (let i = 0; i + 3 < v.length; i += 2) s.push({ a: p(i), b: p(i + 2) }); if (s.length) strands.push(s); }
  }
  let open = false;
  while (strands.length) {
    let cur = strands.pop()!;
    for (;;) {
      const end = cur[cur.length - 1].b; if (near2(end, cur[0].a)) { close(cur); break; }
      const i = strands.findIndex((s) => near2(s[0].a, end) || near2(s[s.length - 1].b, end)); if (i < 0) { open = true; break; }
      const s = strands.splice(i, 1)[0]; cur = cur.concat(near2(s[0].a, end) ? s : s.map(turned).reverse());
    }
  }
  return { loops, open };
}

// ---------------------------------------------------------------- where a part is

type V3 = [number, number, number];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
/** A turn read off rounded normals: the round number it stands for when it is as near as the rounding allows. */
function snapTurn(v: number, coarse: boolean): number { const c = Math.round(v * 100) / 100; return Math.abs(v - c) <= (coarse ? 0.0045 : 0.0003) ? c : r4(v); }
export type Found = { x: number; y: number; rot: number; side: "top" | "bottom"; lift: number } | { why: "tilted" | "unknown" };
/** The place of a part (studio frame) from flat faces of its body, `g` being the part as it was built.  lift: how far
 *  it stands off the board (0 = on it). */
export function placeOf(faces: ReadFace[], g: PartGeom, t: number): Found {
  const known: { n: V3; d: number; N: V3; q: V3; side: boolean }[] = [];
  for (const f of faces) {
    const N = unit([f[1], f[2], f[3]]), q: V3 = [f[4], f[5], f[6]];
    if (f[0] === -1) known.push({ n: [0, 0, 1], d: g.h, N, q, side: false }); else if (f[0] === -2) known.push({ n: [0, 0, -1], d: 0, N, q, side: false });
    else { const b = g.edge[f[0]], a = g.edge[(f[0] + g.edge.length - 1) % g.edge.length]; if (!b) continue; const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, n: V3 = [(b[1] - a[1]) / l, -(b[0] - a[0]) / l, 0]; known.push({ n, d: n[0] * b[0] + n[1] * b[1], N, q, side: true }); }
  }
  // the turn, from the two faces that meet at the best angle
  let best: [number, number] | null = null, bestS = 0.05;
  for (let i = 0; i < known.length; i++) for (let j = i + 1; j < known.length; j++) { const s = Math.hypot(...cross(known[i].n, known[j].n)); if (s > bestS + 1e-6) { bestS = s; best = [i, j]; } }
  if (!best) return { why: "unknown" };
  const [i, j] = best, e = (a: V3, b: V3): V3[] => { const z = unit(cross(a, b)); return [a, cross(z, a), z]; }, L = e(known[i].n, known[j].n), W = e(known[i].N, known[j].N);
  const put = (v: V3): V3 => { const c = L.map((u) => dot(u, v)); return [0, 1, 2].map((k) => W[0][k] * c[0] + W[1][k] * c[1] + W[2][k] * c[2]) as V3; };
  if (known.some((k) => { const v = put(k.n); return Math.hypot(v[0] - k.N[0], v[1] - k.N[1], v[2] - k.N[2]) > 2e-3; })) return { why: "unknown" };   // no rigid move: its faces were changed
  const Z = put([0, 0, 1]), X = put([1, 0, 0]); if (Math.hypot(Z[0], Z[1]) > 1e-3) return { why: "tilted" };
  const coarse = faces.every((f) => [1, 2, 3].every((k) => Math.abs(f[k] * 1e4 - Math.round(f[k] * 1e4)) < 1e-6));
  const side = Z[2] > 0 ? "top" : "bottom", rot = norm180(g.rot + snapTurn(norm180(Math.atan2(X[1], X[0]) / RAD - g.rot), coarse)), c = Math.cos(rot * RAD), s = Math.sin(rot * RAD), m = side === "top" ? 1 : -1;
  // with the turn exact, each side says how far the part's origin is from it: two equations or more
  let a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0;
  for (const k of known) if (k.side) { const nx = k.n[0] * c - m * k.n[1] * s, ny = k.n[0] * s + m * k.n[1] * c, w = nx * k.q[0] + ny * k.q[1] - k.d; a11 += nx * nx; a12 += nx * ny; a22 += ny * ny; b1 += nx * w; b2 += ny * w; }
  const det = a11 * a22 - a12 * a12; if (det < 1e-3) return { why: "unknown" };
  let lift = 0; const flat = known.find((k) => !k.side); if (flat) lift = flat.q[2] - (side === "top" ? t : 0) - m * flat.d;
  return { x: r4((b1 * a22 - b2 * a12) / det), y: r4((b2 * a11 - b1 * a12) / det), rot: r4(rot), side, lift: r4(lift) };
}

// A place as a map of the plane: p -> o + turn(a) · (x, m·y), m = -1 for a part turned over.
interface Frame { o: Pt; a: number; m: number }
const frameOf = (p: Place): Frame => ({ o: [p.x || 0, -(p.y || 0)], a: p.rot || 0, m: p.side === "bottom" ? -1 : 1 });
const through = (f: Frame, p: Pt): Pt => { const c = Math.cos(f.a * RAD), s = Math.sin(f.a * RAD), y = f.m * p[1]; return [f.o[0] + p[0] * c - y * s, f.o[1] + p[0] * s + y * c]; };
const times = (f: Frame, g: Frame): Frame => ({ o: through(f, g.o), a: f.a + f.m * g.a, m: f.m * g.m });
const back = (f: Frame): Frame => { const g: Frame = { o: [0, 0], a: -f.m * f.a, m: f.m }, o = through(g, f.o); return { o: [-o[0], -o[1]], a: g.a, m: g.m }; };
const placeFrom = (f: Frame): Required<Place> => ({ x: r4(f.o[0]), y: r4(-f.o[1]), rot: r4(norm180(f.a)), side: f.m < 0 ? "bottom" : "top" });

/** What Onshape made of an item when it was last read and settled: from the base `b` it made `e` (null: it is gone).
 *  For a part, `how` says how its feature follows a new base, as far as that has shown: "own" = moved in the studio's
 *  axes and turned about the part's own origin (Junction move part, a plain Transform), "part" = hung on the part's own
 *  geometry, "space" = about an axis that stays where it is, "fixed" = put at a place, wherever it comes from. */
export type How = "own" | "part" | "space" | "fixed";
export interface Edit { b?: IdxItem; e: IdxItem | null; how?: How }
const HOWS: How[] = ["own", "part", "space"];
/** Where the edit puts the part from another base. */
export function editFrom(d: Edit, how: How, b: Place): Required<Place> {
  const B = frameOf(d.b!), E = frameOf(d.e!), N = frameOf(b);
  if (how === "fixed") return placeFrom(E);
  if (how === "space") return placeFrom(times(times(E, back(B)), N));
  if (how === "part") return placeFrom(times(N, times(back(B), E)));
  return placeFrom({ o: [N.o[0] + E.o[0] - B.o[0], N.o[1] + E.o[1] - B.o[1]], a: N.a + E.a - B.a, m: N.m * E.m * B.m });
}
/** The base from which the edit puts the part at `want`. */
export function baseFor(d: Edit, how: How, want: Place): Required<Place> {
  const B = frameOf(d.b!), E = frameOf(d.e!), W = frameOf(want);
  if (how === "fixed") return placeFrom(W);
  if (how === "space") return placeFrom(times(times(B, back(E)), W));
  if (how === "part") return placeFrom(times(W, times(back(E), B)));
  return placeFrom({ o: [W.o[0] - E.o[0] + B.o[0], W.o[1] - E.o[1] + B.o[1]], a: W.a - E.a + B.a, m: W.m * E.m * B.m });
}
/** The part at another place.  On the other side its outline is seen from behind, as KiCad stores a flipped footprint. */
function putAt(it: IdxItem, p: Place): IdxItem {
  const flip = (p.side || "top") !== (it.side || "top");
  return { ...it, x: p.x, y: p.y, rot: p.rot, side: p.side, ...(flip && it.poly ? { poly: wound(it.poly.map((q) => [q[0], r4(-q[1])])) } : {}) };
}

// ---------------------------------------------------------------- the board as Onshape has it now

/** key: the item it is about, if one.  tell: whoever works in Onshape should hear of it (a note on the feature). */
export interface Problem { key?: string; text: string; tell?: string }
export interface Evaluated {
  items: Map<string, IdxItem | null>;   // every item of the base as Onshape has it now, null when it is gone there
  made: IdxItem[];                      // holes, cutouts and keep-outs made in Onshape
  unread: Set<string>;                  // items whose state there cannot be a board's (tilted, off the board, cut apart)
  problems: Problem[]; info: string[];
}
const mm = (v: number): string => `${Number(v.toFixed(2))} mm`;
const WORD: Record<IdxItem["kind"], string> = { board: "The outline", cutout: "Cutout", component: "Part", hole: "Hole", keepout: "Keep-out" };

/** What the read-back says of the items of the JSON tab, in board coordinates. */
export function evaluate(read: Read, s: LinkState): Evaluated {
  const out: Evaluated = { items: new Map(), made: [], unread: new Set(), problems: [], info: [] };
  const board = s.base.find((i) => i.kind === "board"), t = board && board.thickness ? board.thickness : 1.6, parts = s.base.filter((i) => i.kind === "component"), o = s.origin;
  const said = new Map(read.problems.map((p) => [p.k, p.t])); for (const p of read.problems) if (p.t) out.problems.push({ key: p.k || undefined, text: p.t });
  const say = (it: IdxItem, text: string, tell?: string): void => { out.unread.add(it.key); out.items.set(it.key, it); out.problems.push({ key: it.key, text, tell: tell ?? text }); };

  // every part's place in the studio
  const got = new Map(read.parts), found = new Map<IdxItem, Found | null>();
  for (const p of parts) { const f = got.get(p.key); if (f === undefined) { found.set(p, null); continue; } const g = partGeom(p, o); found.set(p, f === 0 ? { x: g.x, y: g.y, rot: g.rot, side: g.side, lift: 0 } : placeOf(f, g, t)); }
  const asBuilt = (p: IdxItem, f: Found | null): boolean => { if (!f || "why" in f) return false; const g = partGeom(p, o); return Math.abs(f.lift) <= 0.01 && samePlace(f, g); };

  // the whole board moved in the studio: places are then read from the board, not from the studio
  const mv = board && read.pcb.n === 1 ? wholeMove(read.pcb, board, o, parts.flatMap((p) => { const f = found.get(p)!, g = partGeom(p, o); return f && !("why" in f) && !asBuilt(p, f) ? [times(stud(f), back(stud(g)))] : []; })) : null;
  let T: Frame | null = null, dz = 0, along2 = false;
  if (mv === "tilted") { for (const i of s.base) out.items.set(i.key, i), out.unread.add(i.key); const text = "The board stands at an angle in Onshape. Junction can read it only when it lies flat: turn the enclosure instead, or do it in an assembly."; out.problems.push({ text, tell: text }); return out; }
  if (mv) {
    T = mv.T; dz = mv.dz; const moved = parts.filter((p) => { const f = found.get(p); return f && !("why" in f) && Math.abs(f.lift - dz) <= 0.01 && samePlace(placeStud(times(back(T!), stud(f))), partGeom(p, o)); }).length, stayed = parts.filter((p) => asBuilt(p, found.get(p)!)).length;
    along2 = moved >= stayed;
    if (!along2) { const text = "The board was moved in Onshape without its parts. Junction takes it as not moved: undo that move, or move everything together."; out.problems.push({ text, tell: text }); }
  }
  const inBoard = T ? ((b: Frame) => (p: Pt): Pt => toBoard(through(b, p), o))(back(T)) : (p: Pt): Pt => toBoard(p, o);

  for (const p of parts) {
    const f = found.get(p);
    if (!f) { if (said.has(p.key)) { out.unread.add(p.key); out.items.set(p.key, p); } else out.items.set(p.key, null); continue; }
    if ("why" in f) { say(p, f.why === "tilted" ? `${p.name} was tilted in Onshape. A part on the board can be moved, turned and flipped, not tilted, so the board keeps its place.` : `${p.name} was changed in Onshape in a way that no longer shows where it is. The board keeps its place.`, f.why === "tilted" ? `${p.name} is tilted here. The board cannot follow that.` : `${p.name} was reshaped here. The board cannot follow that.`); continue; }
    const at = T && along2 ? placeStud(times(back(T), stud(f))) : f, lift = f.lift - (along2 ? dz : 0);
    if (Math.abs(lift) > 0.01) { say(p, `${p.name} is ${mm(Math.abs(lift))} ${lift > 0 === (at.side === "top") ? "off" : "inside"} the board in Onshape. The board keeps its place.`, `${p.name} is ${mm(Math.abs(lift))} ${lift > 0 === (at.side === "top") ? "off" : "inside"} the board here. The board cannot follow that.`); continue; }
    const [x, y] = toBoard([at.x!, at.y!], o), to = { x, y, rot: r4(at.rot!), side: at.side };
    out.items.set(p.key, samePlace(p, to, 2e-4, 2e-4) ? p : putAt(p, to));
  }

  evaluateBoard(read, s, board, t, inBoard, out);

  // keep-outs: ours as they are now, and the ones made with the feature Junction keep-out
  const ko = new Map(read.keepouts.filter((k) => k.k).map((k) => [k.k, k])), upTo = (v: number): number => r4(v - (along2 ? dz : 0) - t);
  const area2 = (k: ReadKeepout): Pt[] | null => { const { loops } = loopsOf(k.edge || [], along2 ? inBoard : (p) => toBoard(p, o)); const l = loops.sort((a, b) => b.area - a.area)[0]; return l ? l.poly : null; };
  const kindOf = (v: string | undefined): KeepoutType => (v === "route" || v === "via" || v === "component" ? v : "other");
  for (const b of s.base) {
    if (b.kind !== "keepout") continue; const k = ko.get(b.key);
    if (!k) { if (said.has(b.key)) { out.unread.add(b.key); out.items.set(b.key, b); } else out.items.set(b.key, null); continue; }
    const poly = k.same ? null : area2(k); if (!poly) { out.items.set(b.key, b); continue; }
    const z = k.z || [0, 0]; out.items.set(b.key, { ...b, poly, keepout: k.kind ? kindOf(k.kind) : b.keepout, z0: upTo(z[0]), z1: upTo(z[1]) });
  }
  for (const k of read.keepouts) {
    if (k.k || !k.id) continue; const poly = area2(k), z = k.z || [t, t + 25]; if (!poly) continue;
    out.made.push({ key: `ONSHAPE_KEEPOUT_${k.id}`, kind: "keepout", name: (k.name || "").trim() || "Keep-out", poly, keepout: kindOf(k.kind), z0: upTo(z[0]), z1: upTo(z[1]) });
  }
  return out;
}
const stud = (p: Place): Frame => ({ o: [p.x || 0, p.y || 0], a: p.rot || 0, m: p.side === "bottom" ? -1 : 1 });   // a place in studio coordinates
const placeStud = (f: Frame): Required<Place> => ({ x: r4(f.o[0]), y: r4(f.o[1]), rot: r4(norm180(f.a)), side: f.m < 0 ? "bottom" : "top" });

/** How the whole board was moved in the studio, from its flat sides (they carry the number of their edge); null: not. */
function wholeMove(pcb: Read["pcb"], board: IdxItem, origin: Pt, others: Frame[]): { T: Frame; dz: number } | "tilted" | null {
  const E = shapeOf(board.poly!, origin).edge || [], t = board.thickness || 1.6;
  if (pcb.sides.length && pcb.sides.every((s) => Math.abs(s[3]) > 1e-3 || Math.hypot(s[1], s[2]) < 0.5)) return "tilted";
  const S = pcb.sides.flatMap((f) => { const b = E[f[0]], a = E[(f[0] + E.length - 1) % E.length]; if (!b || b.length !== 2 || Math.abs(f[3]) > 1e-3) return []; const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, n: Pt = [(b[1] - a[1]) / l, -(b[0] - a[0]) / l]; return [{ n, d: n[0] * b[0] + n[1] * b[1], N: [f[1], f[2]] as Pt, q: [f[4], f[5]] as Pt }]; });
  const agree = (T: Frame): number => S.filter((k) => { const o = through(T, [0, 0]), e = through(T, k.n), nx = e[0] - o[0], ny = e[1] - o[1]; return Math.hypot(nx - k.N[0], ny - k.N[1]) < 1e-3 && Math.abs(nx * (k.q[0] - o[0]) + ny * (k.q[1] - o[1]) - k.d) < 0.01; }).length;
  const lifted = Math.abs(pcb.z[0]) > 0.01 && Math.abs(pcb.z[1] - pcb.z[0] - t) <= 0.01 ? pcb.z[0] : 0, still: Frame = { o: [0, 0], a: 0, m: 1 }, stay = agree(still);
  const moved = (T: Frame): { T: Frame; dz: number } => ({ T, dz: lifted });
  if (S.length && stay < S.length) {   // a move along one side leaves that side where it was, so the most sides decide
    let best: Frame | null = null, n = Math.max(stay, 1, Math.ceil(S.length * 0.6) - 1);
    for (let i = 0; i < S.length; i++) for (let j = i + 1; j < S.length; j++) {
      const p = S[i], q = S[j], det = p.N[0] * q.N[1] - p.N[1] * q.N[0]; if (Math.abs(det) < 0.05) continue;
      const a = snapTurn(norm180((Math.atan2(p.N[1], p.N[0]) - Math.atan2(p.n[1], p.n[0])) / RAD), false), v = p.N[0] * p.q[0] + p.N[1] * p.q[1] - p.d, w = q.N[0] * q.q[0] + q.N[1] * q.q[1] - q.d;
      const T: Frame = { o: [(v * q.N[1] - w * p.N[1]) / det, (w * p.N[0] - v * q.N[0]) / det], a, m: 1 }, c = agree(T); if (c > n) { n = c; best = T; }
    }
    if (best) return moved(best);
  } else if (!S.length && others.length) {
    // no flat side (a round board): moved if the outline, moved back as the parts were, is the outline
    const outer = (map: (p: Pt) => Pt): Loop | undefined => loopsOf(pcb.top, map).loops.sort((a, b) => b.area - a.area)[0];
    const fits = (T: Frame): boolean => { const l = outer((p) => toBoard(through(back(T), p), origin)); return !!l && lieOn(l.curves, curvesOf(board), TOL_CURVE) && lieOn(curvesOf(board), l.curves, TOL_CURVE); };
    if (!fits(still)) for (const T of others.slice(0, 3)) if (T.m > 0 && fits(T)) return moved(T);
  }
  return lifted ? moved(still) : null;
}

/** The outline, the cutouts and the holes, from the edges of the board's two faces. */
function evaluateBoard(read: Read, s: LinkState, board: IdxItem | undefined, t: number, map: (p: Pt) => Pt, out: Evaluated): void {
  const flat = s.base.filter((i) => i.kind === "cutout" || i.kind === "hole"), as = (l: Loop, it: IdxItem): IdxItem => { const n = { ...it, poly: l.poly }; CURVES.set(n, l.curves); return n; };
  const keep = (): void => { for (const i of (board ? [board] : []).concat(flat)) { out.items.set(i.key, i); out.unread.add(i.key); } out.made.push(...s.made.filter((m) => m.kind !== "keepout")); };
  if (!board) return keep();
  if (read.pcb.n !== 1) {
    const text = read.pcb.n < 1 ? "The board itself is gone in Onshape (deleted, or used up by another feature). Junction keeps its outline and holes." : `The board is in ${read.pcb.n} pieces in Onshape. A board has to stay in one piece, so its outline and holes were not taken.`;
    out.problems.push({ key: board.key, text, tell: read.pcb.n < 1 ? undefined : `The board is in ${read.pcb.n} pieces here. Junction takes its outline and holes again when it is one piece.` }); return keep();
  }
  const top = loopsOf(read.pcb.top, map), bottom = loopsOf(read.pcb.bottom, map), big = (l: Loop[]): Loop | undefined => l.slice().sort((a, b) => b.area - a.area)[0];
  const T = big(top.loops), B = big(bottom.loops), same = (a: Loop, b: Loop): boolean => Math.abs(a.area - b.area) <= 0.02 * Math.sqrt(a.area + 1) + 0.02 && lieOn(a.curves, b.curves, TOL_CURVE) && lieOn(b.curves, a.curves, TOL_CURVE);
  if (!T || !B) { out.problems.push({ key: board.key, text: "The board's faces are not flat in Onshape. Junction keeps its outline and holes." }); return keep(); }
  if (Math.abs(read.pcb.z[1] - read.pcb.z[0] - t) > 0.01) { const now = mm(read.pcb.z[1] - read.pcb.z[0]); out.problems.push({ key: board.key, text: `The board is ${now} thick in Onshape and ${mm(t)} in Junction. The thickness is set in Board Setup > Physical Stackup.`, tell: `The board is ${now} thick here and ${mm(t)} in Junction, where its thickness is set.` }); }
  // the outline; with a chamfer or a step on the edge the two faces differ, and the one that is the board's own counts
  const mine: Loop = { curves: curvesOf(board), poly: board.poly!, area: Math.abs(area(board.poly!)) };
  const outer = same(T, B) ? T : same(T, mine) || same(B, mine) ? mine : T.area > B.area ? T : B; if (!same(T, B)) out.info.push("The board's edge is not straight up and down in Onshape (a chamfer or a step): that stays in Onshape.");
  out.items.set(board.key, same(outer, mine) ? board : as(outer, board));
  // what goes through: a loop both faces have; round ones of two sizes round one middle are a countersunk or stepped hole
  const under = bottom.loops.filter((l) => l !== B), inner: Loop[] = []; let pocket = false;
  const round = (l: Loop): Curve | null => (l.curves.length === 1 && l.curves[0].c ? l.curves[0] : null);
  for (const l of top.loops) {
    if (l === T) continue; let i = under.findIndex((u) => same(l, u)); if (i >= 0) { inner.push(l); under.splice(i, 1); continue; }
    const c = round(l); i = c ? under.findIndex((u) => { const w = round(u); return !!w && dist(w.c!, c.c!) <= TOL * 2; }) : -1;
    if (i >= 0) { const u = under.splice(i, 1)[0]; inner.push(u.area < l.area ? u : l); } else pocket = true;
  }
  if (pocket || under.length) out.info.push("A pocket that does not go through the board stays in Onshape.");

  // which is which: first everything that is where it was, then what is nearest
  const used = new Set<Loop>(), left: IdxItem[] = [], mades = s.made.filter((m) => m.kind !== "keepout"), isMade = new Set(mades), set = (it: IdxItem, now: IdxItem): void => { if (isMade.has(it)) out.made.push(now); else out.items.set(it.key, now); };
  const fits = (l: Loop, it: IdxItem): boolean => { const c = round(l); return it.kind === "hole" ? !!c && dist(c.c!, [it.x!, it.y!]) <= TOL && near(2 * c.r!, it.d, TOL) : near(l.area, Math.abs(area(it.poly!)), 0.02 * Math.sqrt(l.area + 1) + 0.02) && lieOn(l.curves, curvesOf(it), TOL_CURVE) && lieOn(curvesOf(it), l.curves, TOL_CURVE); };
  for (const it of flat.concat(mades)) { const l = inner.find((x) => fits(x, it)); if (l) { used.add(l); set(it, it); } else left.push(it); }
  const pairs: { it: IdxItem; l: Loop; cost: number }[] = [];
  for (const it of left) for (const l of inner) {
    if (used.has(l)) continue; const c = round(l);
    if (it.kind === "hole") { if (!c) continue; const d = dist(c.c!, [it.x!, it.y!]), w = Math.abs(2 * c.r! - it.d!); if (d <= TOL * 2 || w <= TOL || (d <= 5 && w <= 1)) pairs.push({ it, l, cost: d + 5 * w }); }
    else { const a = boxOf(it.poly!), b = boxOf(l.poly), over = a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3], sized = near(l.area, Math.abs(area(it.poly!)), 0.01 * l.area); if (over || sized) pairs.push({ it, l, cost: dist(middle(it.poly!), middle(l.poly)) + (over ? 0 : 5) }); }
  }
  pairs.sort((a, b) => a.cost - b.cost); const placed = new Set<IdxItem>();
  for (const { it, l } of pairs) {
    if (used.has(l) || placed.has(it)) continue; used.add(l); placed.add(it); const c = round(l);
    set(it, it.kind === "hole" ? { ...it, x: r4(c!.c![0]), y: r4(c!.c![1]), d: r4(2 * c!.r!) } : as(l, it));
  }
  for (const it of left) if (!placed.has(it) && !isMade.has(it)) out.items.set(it.key, null);
  let n = s.made.concat(Object.values(s.adopted).map((key) => ({ key }) as IdxItem)).reduce((m, i) => Math.max(m, Number((/_(\d+)$/.exec(i.key) || [])[1]) || 0), s.count || 0);
  for (const l of inner) {
    if (used.has(l)) continue; const c = round(l); n++;
    if (c && 2 * c.r! <= HOLE_MAX) out.made.push({ key: `ONSHAPE_HOLE_${n}`, kind: "hole", name: "from Onshape", x: r4(c.c![0]), y: r4(c.c![1]), d: r4(2 * c.r!), plated: false });
    else out.made.push(as(l, { key: `ONSHAPE_CUTOUT_${n}`, kind: "cutout", name: "from Onshape" } as IdxItem));
  }
}

// ---------------------------------------------------------------- the link's state

/** A change of Onshape's in the review: `id` in its file, `k` the link's key, `key` the board's, `e` as Onshape has it,
 *  `item` as the board would get it, `was` as the board has it; `note` is for the feature in Onshape if it is turned down. */
export interface HeldChange { id: string; k: string; key: string; kind: "added" | "changed" | "removed"; e: IdxItem | null; item: IdxItem | null; was: IdxItem | null; text: string; note: string }
export interface Held { date: string; file: string; changes: HeldChange[] }
export interface Turned { item: IdxItem | null; note: string; at: string }
/** The link's own record (stored with the link; only the host writes it, checked by its `rev`). */
export interface LinkState {
  v: 1; seq: number; origin: Pt; writer: number;
  base: IdxItem[];                      // what the JSON tab holds, in board coordinates
  edits: Record<string, Edit>;          // the edits in Onshape that are settled: decided in the review, or in step
  made: IdxItem[];                      // what was made in Onshape, under the keys given to it here
  adopted: Record<string, string>;      // the board's key of a made item that was taken -> its key here
  turnedDown: Record<string, Turned>;   // differences that stay, with what the feature says about them
  held: Held | null;                    // in the review now
  last?: Held | null;                   // the review before it: undoing that puts its changes back up for review
  answering?: { date: string; at: string } | null;   // somebody is taking the review of that date right now (claimReview)
  notes: string[];                      // as last sent
  sending: { seq: number; base: IdxItem[]; notes: string[]; at: string } | null;   // written before the JSON tab is, cleared after
  count?: number;                       // the last number given to something made in Onshape
}

export interface StartOptions extends Filter { name: string; heights?: Map<string, number> }
/** The first data of a link, and its state.  The origin is the lower left corner of the outline's box.  `rough`: parts
 *  that have a 3D model go out with an estimated height, because the model has not been read yet; a sync later knows it. */
export function startLink(doc: BoardDoc, o: StartOptions): { data: string; state: LinkState; rough: boolean } {
  const items = idxItems(doc, { heights: o.heights }), board = items.find((i) => i.kind === "board");
  if (!board) throw new Error("The board has no closed outline yet. Draw it on Edge.Cuts first, then link the board.");
  const b = boxOf(board.poly!), origin: Pt = [r4(b[0]), r4(b[3])], base = sentItems(items, o);
  const modelled = (id: string): boolean => { const it = doc.items.get(id); return !!it && heightModels(doc, it).length > 0; };
  return { rough: base.some((i) => i.kind === "component" && !!i.heightGuess && modelled(i.key)), data: boardData(base, { origin, name: o.name, seq: 1 }), state: { v: 1, seq: 1, origin, writer: WRITER, base, edits: {}, made: [], adopted: {}, turnedDown: {}, held: null, notes: [], sending: null } };
}

// ---------------------------------------------------------------- what to do about it

export interface Change extends HeldChange { comment?: string }
export interface Plan {
  state: LinkState;           // edits, made, adopted and turnedDown brought up to date; base, notes and seq as they were
  base: IdxItem[]; notes: string[];   // what the JSON tab should hold
  send: boolean; count: number;       // whether that differs from what it holds, and in how many items
  changes: Change[];          // new in Onshape: for the review
  problems: Problem[]; info: string[];
  diff: IdxDiff;              // what goes out: `was` as Onshape has it, `now` the board
}
export interface PlanOptions extends Filter { now: Date; force?: boolean }

/** Onshape as it should be, going by the state alone (no answer from Onshape at hand). */
function predicted(s: LinkState): Evaluated {
  const items = new Map<string, IdxItem | null>();
  for (const b of s.base) { const d = s.edits[b.key]; items.set(b.key, !d ? b : !d.e || !d.b || b.kind !== "component" || sameItem(d.b, b) ? d.e : putAt(b, editFrom(d, d.how || "own", b))); }
  for (const c of s.held ? s.held.changes : []) if (items.has(c.k)) items.set(c.k, c.e);
  return { items, made: s.made, unread: new Set(), problems: [], info: [] };
}

/** Whether the edit is one that is known already; how it follows the base, if that shows. */
function known(d: Edit | undefined, b: IdxItem, e: IdxItem | null): { how?: How } | null {
  if (!d) return null; if (!d.e || !e) return !d.e && !e ? {} : null;
  if (!d.b || sameItem(d.b, b)) return sameItem(d.e, e) ? { how: d.how } : null;
  // the base was changed since, by us: is this the same edit, done to the new base?
  if (b.kind !== "component") return sameItem(d.e, e) || strange(e, b).every((u) => strange(d.e!, d.b!).some((w) => alike(u, w))) ? {} : null;
  const fits = HOWS.filter((h) => samePlace(editFrom(d, h, b), e, AFTER_SEND, AFTER_SEND));
  if (fits.length) return { how: fits.length === HOWS.length ? d.how : d.how && fits.includes(d.how) ? d.how : fits[0] };
  return samePlace(d.e, e, AFTER_SEND, AFTER_SEND) ? { how: "fixed" } : null;
}
/** The pieces of an outline that are not on another one: what a cut or an added tab brought. */
const strange = (e: IdxItem, b: IdxItem): Curve[] => { const B = curvesOf(b); return curvesOf(e).filter((u) => [0, 0.5, 1].some((t) => !B.some((w) => whereOn(w, along(u, t)).d <= TOL_CURVE))); };
/** Two pieces of the same line or circle, however long. */
function alike(u: Curve, w: Curve): boolean {
  if (u.c || w.c) return !!u.c && !!w.c && dist(u.c, w.c) <= AFTER_SEND && near(u.r, w.r, AFTER_SEND);
  const l = dist(w.a, w.b) || 1, off = (p: Pt): number => Math.abs((p[0] - w.a[0]) * (w.b[1] - w.a[1]) - (p[1] - w.a[1]) * (w.b[0] - w.a[0])) / l; return off(u.a) <= AFTER_SEND && off(u.b) <= AFTER_SEND;
}

/** A cutout drawn on Edge.Cuts: the board only counts them, from left to right.  (A slot of a pad has a key for good.) */
const loose = (i: IdxItem): boolean => i.kind === "cutout" && !i.owner;
/** The board's items under the keys the link knows them by; a cutout is known by its shape. */
function keyed(items: IdxItem[], s: LinkState, made: IdxItem[]): { at: Map<string, IdxItem>; board: Map<string, string>; adopted: Record<string, string> } {
  const at = new Map<string, IdxItem>(), board = new Map<string, string>(), adopted: Record<string, string> = {}, inBase = new Set(s.base.map((b) => b.key)), mine = new Map(made.map((m) => [m.key, m]));
  const put = (k: string, it: IdxItem): void => { let n = it; if (it.key !== k) { n = { ...it, key: k }; const c = CURVES.get(it); if (c) CURVES.set(n, c); } at.set(k, n); board.set(k, it.key); };
  for (const [key, k] of Object.entries(s.adopted)) if (mine.has(k)) adopted[key] = k;
  const free = made.filter((m) => !loose(m) && !Object.values(adopted).includes(m.key));
  for (const it of items) {
    if (loose(it)) continue;
    if (!adopted[it.key] && !inBase.has(it.key) && (it.kind === "hole" || it.kind === "keepout")) { const i = free.findIndex((m) => m.kind === it.kind && sameItem(m, it)); if (i >= 0) adopted[it.key] = free.splice(i, 1)[0].key; }
    put(adopted[it.key] || it.key, it);
  }
  let cuts = items.filter(loose), names = s.base.concat(made).filter(loose);
  const pair = (test: (c: IdxItem, n: IdxItem) => boolean): void => { cuts = cuts.filter((c) => { const i = names.findIndex((n) => test(c, n)); if (i < 0) return true; const k = names.splice(i, 1)[0].key; put(k, c); if (mine.has(k)) adopted[k] = k; return false; }); };
  pair((c, n) => sameItem(c, n));
  names = names.filter((n) => !mine.has(n.key) || s.adopted[n.key]);
  pair((c, n) => { const a = boxOf(c.poly!), b = boxOf(n.poly!); return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]; });
  let n = 0; for (const c of cuts) { do n++; while (inBase.has(`CUTOUT_${n}`) || at.has(`CUTOUT_${n}`)); put(`CUTOUT_${n}`, c); }
  return { at, board, adopted };
}

const size = (P: Pt[]): string => { const b = boxOf(P); return `${Number((b[2] - b[0]).toFixed(1))} × ${mm(Number((b[3] - b[1]).toFixed(1)))}`; };
const spot = (p: Pt): string => `(${Number(p[0].toFixed(2))}, ${Number(p[1].toFixed(2))})`;
const both = (l: string[]): string => (l.length < 2 ? l.join("") : `${l.slice(0, -1).join(", ")} and ${l[l.length - 1]}`);
/** A change's text in the middle of a sentence (a part keeps its capital). */
export const clause = (t: string): string => (/^(A|The|Hole|Keep-out) /.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t);
/** A move in words, as seen on the board from above. */
function moveText(a: Place, b: Place): string {
  const dx = r4((b.x || 0) - (a.x || 0)), dy = r4((b.y || 0) - (a.y || 0)), turn = norm180((b.rot || 0) - (a.rot || 0)), way = [Math.abs(dx) > TOL ? `${mm(Math.abs(dx))} ${dx > 0 ? "right" : "left"}` : "", Math.abs(dy) > TOL ? `${mm(Math.abs(dy))} ${dy > 0 ? "down" : "up"}` : ""].filter(Boolean);
  return both([way.length ? `moved ${way.join(" and ")}` : "", Math.abs(turn) > TOL_TURN ? `turned ${Number(Math.abs(turn).toFixed(2))}° ${turn > 0 ? "counter-clockwise" : "clockwise"}` : "", (a.side || "top") !== (b.side || "top") ? `put on the ${b.side || "top"} side` : ""].filter(Boolean));
}
/** A change in plain words; `at` gives a point in the frame of the reader (the board's, or the studio's). */
export function changeText(kind: HeldChange["kind"], now: IdxItem | null, was: IdxItem | null, at: (p: Pt) => Pt = (p) => p): string {
  const it = (now || was)!;
  if (it.kind === "component") return kind === "removed" ? `${it.name} was deleted` : `${it.name} was ${moveText(was || it, it)}`;
  if (it.kind === "hole") {
    if (kind === "added") return `A new ${mm(it.d!)} hole at ${spot(at([it.x!, it.y!]))}`; if (kind === "removed") return `Hole ${it.name} at ${spot(at([it.x!, it.y!]))} was filled`;
    return `Hole ${it.name} was ${both([moveText(was!, it), near(was!.d, it.d, TOL) ? "" : `made ${mm(it.d!)} wide`].filter(Boolean))}`;
  }
  if (it.kind === "keepout") return kind === "added" ? `A new keep-out "${it.name}", ${size(it.poly!)}, near ${spot(at(middle(it.poly!)))}` : `Keep-out "${it.name}" was ${kind === "removed" ? "deleted" : "changed"}`;
  if (it.kind === "cutout") return kind === "added" ? `A new cutout, ${size(it.poly!)}, near ${spot(at(middle(it.poly!)))}` : `The cutout near ${spot(at(middle((was || it).poly!)))} was ${kind === "removed" ? "filled" : "changed"}`;
  const odd = was ? strange(it, was) : [], P = odd.flatMap((u) => [0, 0.5, 1].map((t) => along(u, t))), grew = Math.abs(area(it.poly!)) - Math.abs(area((was || it).poly!));
  return P.length ? `The outline was ${grew < -1e-3 ? "cut" : grew > 1e-3 ? "extended" : "changed"} near ${spot(at(middle(P)))}, ${size(P)}` : "The outline was changed";
}

/** A short name for a change, the same as long as it asks for the same: an answer can never hit another one. */
function hash(v: unknown): string { let h = 0x811c9dc5; for (const c of JSON.stringify(v)) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0; return h.toString(16).padStart(8, "0"); }

/** Everything the answer of Onshape (or, without one, the state) and the board as it is now ask for. */
export function plan(s: LinkState, ev0: Evaluated | null, items: IdxItem[], o: PlanOptions): Plan {
  items = keepHeights(items, s.base);   // a part whose 3D model could not be read this time keeps the height it was sent with
  // while the outline is being redrawn there is none, or the largest cutout passes for it
  const rim = items.find((i) => i.kind === "board"); if (rim && s.base.some((b) => b.kind === "cutout" && sameOutline(b, rim))) items = items.filter((i) => i !== rim && i.kind !== "cutout");
  const open = !items.some((i) => i.kind === "board"), ev = ev0 || predicted(s), { at, board, adopted } = keyed(items, s, ev.made), stamp = o.now.toISOString(), wanted = new Set(sentItems(items, o).map((i) => i.key));
  const edits: Record<string, Edit> = {}, turnedDown: Record<string, Turned> = {}, next: IdxItem[] = [], changes: Change[] = [], problems = ev.problems.slice(), info = ev.info.slice(), diff: IdxDiff = { added: [], removed: [], changed: [] };
  const studio = (p: Pt): Pt => toStudio(p, s.origin), boardKey = (k: string): string => board.get(k) || k, baseOf = new Map(s.base.map((b) => [b.key, b]));
  const propose = (k: string, kind: Change["kind"], e: IdxItem | null, item: IdxItem | null, was: IdxItem | null, comment?: string): void => { changes.push({ id: `ONSHAPE_${hash([k, kind, e && [e.x, e.y, e.rot, e.side, e.d, e.poly]])}`, k, key: kind === "added" ? k : boardKey(k), kind, e, item: item && { ...item, key: kind === "added" ? k : boardKey(k) }, was: was && { ...was, key: boardKey(k) }, text: changeText(kind, item || e, was), note: changeText(kind, item || e, was, studio), comment }); };
  /** What the JSON tab says of an item from now on; within the tolerance it keeps saying what it says. */
  const say = (b: IdxItem | undefined, n: IdxItem, e?: IdxItem | null): void => { if (b && !stale(b, n)) { next.push(b); return; } next.push(n); const now = at.get(n.key) || n; if (b) diff.changed.push({ was: e || b, now, what: [] }); else diff.added.push(now); };

  for (const b of s.base) {
    const k = b.key, n = at.get(k), e = ev.items.has(k) ? ev.items.get(k)! : b, part = b.kind === "component", d = s.edits[k];
    if (!n || (b.kind !== "board" && !wanted.has(boardKey(k)))) {
      if (b.kind === "board") { next.push(b); problems.push({ key: k, text: "The board has no closed outline now. Onshape keeps the last one until it is closed again." }); }
      else if (b.kind === "cutout" && open) next.push(b);
      else diff.removed.push(e || b);
      continue;
    }
    if (ev.unread.has(k)) { if (ev0) say(b, n); else next.push(b); continue; }                      // nothing to go by: it follows the board
    if (e && sameItem(e, b)) { say(b, n); continue; }                                              // as built: it follows the board
    if (!e && part) { say(b, n); info.push(`${b.name} was deleted in Onshape. The board keeps it: parts are removed in the schematic.`); continue; }
    const same = known(d, b, e), here = part ? putAt({ ...n }, { x: b.x, y: b.y, rot: b.rot, side: b.side }) : b;
    const keep = (how?: How): void => { edits[k] = { b, e, ...(how ? { how } : {}) }; };
    if (e && sameItem(e, n)) {                                                                     // both have it
      keep(same ? same.how : d && d.how);
      const w = s.turnedDown[k]; if (part && same && w && o.now.getTime() - Date.parse(w.at) < NOTE_DAYS * 864e5) turnedDown[k] = w;   // it went back: the note stays a while
      say(b, part ? here : { ...b, name: n.name, thickness: n.thickness, plated: n.plated }, e); continue;
    }
    if (same) {                                                                                    // decided, or the board moved on
      keep(same.how); if (s.turnedDown[k]) turnedDown[k] = s.turnedDown[k];
      if (part && same.how === "fixed") { turnedDown[k] = { item: e, at: (s.turnedDown[k] || { at: stamp }).at, note: `${b.name} is held at its place by a feature here and does not follow the board, which has it at ${spot(studio([n.x!, n.y!]))}. Delete or change that feature.` }; info.push(`${b.name} does not follow the board in Onshape: a feature there holds it at its place.`); }
      say(b, part ? putAt({ ...n }, baseFor(edits[k], same.how || "own", n)) : n, e); continue;
    }
    // new in Onshape: for the review; until it is decided the base stays
    const both2 = !sameItem(b, n);
    if (!e) { propose(k, "removed", null, null, n); next.push(b); continue; }
    if (part) { propose(k, "changed", e, putAt({ ...n }, e), n, both2 ? "the board has moved it too since it was last sent" : undefined); say(b, here, e); continue; }
    if (b.kind === "hole") propose(k, "changed", e, { ...n, x: e.x, y: e.y, d: e.d }, n, both2 ? "the board has moved it too since it was last sent" : undefined);
    else {
      let poly = e.poly!, comment: string | undefined, whole: IdxItem | null = null;
      if (both2 && b.kind !== "keepout") { whole = splice(b, e, n); if (whole) poly = whole.poly!; else comment = "both sides changed it in the same place: taking this drops the board's own change there"; }
      const item: IdxItem = { ...n, poly, ...(b.kind === "keepout" && (keepsOut(e.keepout) !== keepsOut(n.keepout) || onTop(e) !== onTop(n) || onBottom(e) !== onBottom(n)) ? { keepout: e.keepout, z0: e.z0, z1: e.z1 } : {}) };
      if (whole && sameItem(item, n)) { keep(); say(b, n, e); continue; }                          // the board has the same change already
      propose(k, "changed", e, item, n, comment);
    }
    say(b, { ...b, name: n.name, thickness: n.thickness, plated: n.plated }, e);
  }

  for (const e of ev.made) {
    const k = e.key, n = at.get(k), d = s.edits[k], old = s.turnedDown[k], what = e.kind === "hole" ? `The ${mm(e.d!)} hole at ${spot(studio([e.x!, e.y!]))}` : e.kind === "cutout" ? `The cutout near ${spot(studio(middle(e.poly!)))}` : `Keep-out "${e.name}"`;
    const behind = (why: string): void => { turnedDown[k] = { item: e, at: stamp, note: `${what} was ${why} in Junction. Delete the feature that makes it here.` }; edits[k] = { e }; };
    if (n) {
      if (sameItem(e, n)) { edits[k] = { e }; continue; }                                          // both have it, and it is not sent
      if (d && d.e && sameItem(d.e, e)) {                                                          // the board moved on: its own goes out, the one made there stays behind
        const own = boardKey(k); delete adopted[own]; behind("changed"); if (e.kind === "cutout" || wanted.has(own)) { const m = { ...n, key: e.kind === "cutout" ? freeCut(baseOf, at) : own }; at.set(m.key, n); next.push(m); diff.added.push(n); } continue;
      }
      propose(k, "changed", e, e.kind === "hole" ? { ...n, x: e.x, y: e.y, d: e.d } : { ...n, poly: e.poly }, n); if (d) edits[k] = d; continue;
    }
    if (old && old.item && sameItem(old.item, e)) { turnedDown[k] = old; edits[k] = { e }; continue; }   // turned down, or left behind
    if (d && d.e && sameItem(d.e, e)) { behind("removed"); continue; }                             // it was taken, and is gone from the board
    propose(k, "added", e, e, null);
  }
  const names = new Set(s.base.map((b) => b.key).concat(ev.made.map((m) => m.key)));
  for (const [k, n] of at) if (!names.has(k) && !next.some((x) => x.key === k) && (n.kind === "cutout" || n.kind === "board" || wanted.has(boardKey(k)))) say(undefined, n);

  // new decisions first; a problem that is there now is told as well
  const told = Object.values(turnedDown).sort((a, b) => b.at.localeCompare(a.at)).map((w) => w.note), notes = Array.from(new Set((ev0 ? problems.flatMap((p) => (p.tell ? [p.tell] : [])) : s.notes.filter((x) => !Object.values(s.turnedDown).some((w) => w.note === x))).concat(told))).slice(0, NOTES_MAX);
  const count = diff.added.length + diff.removed.length + diff.changed.length, state: LinkState = { ...s, edits, made: ev.made, adopted, turnedDown, count: ev.made.reduce((m, i) => Math.max(m, Number((/^ONSHAPE_(?:HOLE|CUTOUT)_(\d+)$/.exec(i.key) || [])[1]) || 0), s.count || 0) };
  return { state, base: next, notes, send: count > 0 || o.force === true || s.writer !== WRITER || JSON.stringify(notes) !== JSON.stringify(s.notes), count, changes, problems, info, diff };
}
function freeCut(a: Map<string, unknown>, b: Map<string, unknown>): string { let n = 1; while (a.has(`CUTOUT_${n}`) || b.has(`CUTOUT_${n}`)) n++; return `CUTOUT_${n}`; }

/** The board's outline with Onshape's change put into it, when the board's own changes are elsewhere; else null. */
function splice(b: IdxItem, e: IdxItem, n: IdxItem): IdxItem | null {
  const E = curvesOf(e), base = curvesOf(b), odd = E.map((u) => [0, 0.5, 1].some((t) => !base.some((w) => whereOn(w, along(u, t)).d <= TOL_CURVE))), first = odd.findIndex((x, i) => x && !odd[(i + E.length - 1) % E.length]);
  if (!odd.some(Boolean)) return n; if (first < 0) return null;
  /** A closed outline cut open at a point, or an open one cut in two there. */
  const cut = (C: Curve[], p: Pt): [Curve[], Curve[]] | null => {
    let at = -1, w = { t: 0, d: TOL_CURVE }; C.forEach((u, i) => { const q = whereOn(u, p); if (q.d <= w.d - (at < 0 ? 0 : 1e-9)) { w = q; at = i; } }); if (at < 0) return null;
    const u = C[at], part = (from: number, to: number): Curve => (u.c ? { a: along(u, from), b: along(u, to), c: u.c, r: u.r, a0: u.a0! + u.sw! * from, sw: u.sw! * (to - from) } : { a: along(u, from), b: along(u, to) });
    const l = longness(u), head = w.t * l > 1e-3 ? [part(0, w.t)] : [], tail = (1 - w.t) * l > 1e-3 ? [part(w.t, 1)] : []; return [C.slice(0, at).concat(head), tail.concat(C.slice(at + 1))];
  };
  const between = (C: Curve[], p: Pt, q: Pt): [Curve[], Curve[]] | null => { const o = cut(C, p); return o && cut(o[1].concat(o[0]), q); }, long = (C: Curve[]): number => C.reduce((a, u) => a + longness(u), 0);
  let N = curvesOf(n);
  for (let i = 0; i < E.length;) {
    const j = (first + i) % E.length; if (!odd[j]) { i++; continue; }
    const chain: Curve[] = []; while (i < E.length && odd[(first + i) % E.length]) chain.push(E[(first + i++) % E.length]);
    const p = chain[0].a, q = chain[chain.length - 1].b, was = between(base, p, q), now = between(N, p, q);
    // what is replaced has to be the same stretch in both, or the board's own change there would be lost
    if (!was || !now || Math.abs(long(was[0]) - long(now[0])) > 0.05 || !lieOn(now[0], was[0], TOL_CURVE)) return null;
    N = chain.concat(now[1]);
  }
  const out: IdxItem = { ...n, poly: pointsOf(N) }; CURVES.set(out, N); return out;
}

/** What the board has that Onshape does not yet (what waits for the review, or was turned down, is not in it).
 *  `measured`: parts that went out with an estimated height and whose 3D model has been read since.  Nobody changed
 *  them, and the next sync takes their height along. */
export function unsent(doc: BoardDoc, s: LinkState, o: Filter & { heights?: Map<string, number> } = {}): IdxDiff & { measured: IdxItem[] } {
  const d = plan(s, null, idxItems(doc, { heights: o.heights }), { ...o, now: new Date() }).diff, guessed = new Set(s.base.filter((b) => b.heightGuess).map((b) => b.key));
  const measured = (c: { was: IdxItem; now: IdxItem }): boolean => guessed.has(c.now.key) && c.now.heightFrom === "model" && !stale({ ...c.was, height: c.now.height }, c.now);
  return { added: d.added, removed: d.removed, changed: d.changed.filter((c) => !measured(c)).map((c) => ({ ...c, what: itemDiff(c.was, c.now) })), measured: d.changed.filter(measured).map((c) => c.now) };
}

// ---------------------------------------------------------------- the review

/** The changes as an IDX file for the exchange's inbox.  A part's height is the board's own business: it goes along as an
 *  estimate, which is never taken for a change. */
export function changeFile(changes: Change[], date: Date): string {
  const own = (i: IdxItem | null): IdxItem | undefined => (i && i.kind === "component" ? { ...i, heightGuess: true } : i || undefined);
  return writeIdx({ kind: "changes", items: [], system: SYSTEM, date, description: "Changes made in Onshape", changes: changes.map((c) => ({ id: c.id, comment: c.comment, ...(c.kind === "removed" ? { deleted: own(c.was) } : { item: own(c.item), was: own(c.was) }) })) });
}
/** Whether two sets of changes ask for the same, of the same board. */
export function sameChanges(a: HeldChange[], b: HeldChange[]): boolean {
  const same = (x: IdxItem | null, y: IdxItem | null): boolean => (x && y ? sameItem(x, y) : !x && !y);
  return a.length === b.length && a.every((x) => b.some((y) => y.k === x.k && y.kind === x.kind && y.key === x.key && same(x.item, y.item) && same(x.was, y.was)));
}

/** Two people may answer the same review at the same moment, and the project file cannot tell who was first; the link's
 *  state can, as it is only written on top of the revision it was read at.  The state to write before the board is
 *  changed; null when somebody else has the answer in hand. */
export function claimReview(s: LinkState, date: string, now: Date): LinkState | null {
  const a = s.answering; if (a && a.date === date && now.getTime() - Date.parse(a.at) < 60_000) return null;
  return { ...s, answering: { date, at: now.toISOString() } };
}

export interface Learned { state: LinkState; waiting: boolean; taken: HeldChange[]; refused: { c: HeldChange; reason: string }[] }
/** What became of the changes that were in the review.  The answer is in the project file (afterProposal leaves it);
 *  without one, a change the board has now was taken, and any other is still to be decided. */
export function learn(s: LinkState, x: IdxState, items: IdxItem[], now: Date): Learned {
  const out = (state: LinkState, waiting: boolean, taken: HeldChange[] = [], refused: Learned["refused"] = []): Learned => ({ state, waiting, taken, refused }), box = x.inbox && x.inbox.from === SYSTEM ? x.inbox : null;
  if (!s.held) {
    if (!box || !s.last || s.last.date !== box.date) return out(s, false);
    const edits = { ...s.edits }, turnedDown = { ...s.turnedDown }; for (const c of s.last.changes) { delete edits[c.k]; delete turnedDown[c.k]; }   // the review was undone: it is all open again
    return out({ ...s, edits, turnedDown, held: s.last, last: null }, true);
  }
  if (box && box.date === s.held.date) return out(s, true);
  const a = x.answer && x.answer.from === SYSTEM && x.answer.date === s.held.date ? x.answer : null, edits = { ...s.edits }, turnedDown = { ...s.turnedDown }, taken: HeldChange[] = [], refused: Learned["refused"] = [], baseOf = new Map(s.base.map((b) => [b.key, b]));
  for (const c of s.held.changes) {
    const d = a ? a.decided.find((y) => y.id === c.id) : undefined, has = (it: IdxItem): boolean => items.some((i) => i.kind === it.kind && (c.kind !== "changed" || i.key === c.key || i.kind === "cutout") && sameItem(i, it)), here = c.kind === "removed" ? !has(c.was!) : has(c.item!);
    if (!d && !here) continue;
    edits[c.k] = { ...(baseOf.has(c.k) ? { b: baseOf.get(c.k) } : {}), e: c.e };
    if (d ? d.accepted : here) { taken.push(c); delete turnedDown[c.k]; continue; }
    const reason = (d!.comment || "").trim().replace(/^Rejected in ECAD$/, ""); refused.push({ c, reason });
    turnedDown[c.k] = { item: c.e, at: now.toISOString(), note: `Turned down in Junction: ${clause(c.note)}.${reason ? ` Reason: ${reason.replace(/\.?$/, ".")}` : ""}` };
  }
  return out({ ...s, edits, turnedDown, held: null, last: s.held, answering: null }, false, taken, refused);
}
