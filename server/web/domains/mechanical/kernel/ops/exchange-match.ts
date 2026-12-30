// exchange-match.ts — a newer version of an imported file, held against the one it replaces: which solid is which,
// and which face is which.
//
// The Import feature names a face by its place in the file (features/import-file.ts), and a CAD system that writes
// a model again lists its solids and faces in whatever order it likes.  So that the features and mates that refer
// to the old file go on pointing at the same walls and holes, the new file's faces are matched to the old one's by
// what they are and where they are, and the feature keeps the answer (its parameter `names`): the name each face
// is to have.  A face with no counterpart gets a number nobody had, so a reference to a face that is gone fails and
// is reported; it never lands on another face.
//
// How faces are matched, inside a pair of solids, each face once:
//   1. the same face: the same kind of surface, in the same place, as large as it was;
//   2. the same surface with another outline (a wall with a new hole in it): the same plane, or the same axis and
//      radius, and the two faces overlap;
//   3. a face that moved or changed its size, known by its neighbours: the wall between the same faces as before,
//      of the same kind and turned about the same way.  This is repeated, as every match gives its neighbours one
//      more to be known by.
// A solid that moved as a whole (a lid, on a case that became higher) is first put back where it was.
// Solids are matched by exact place and size first, then by how many of their faces can be matched, their name and
// how much their boxes overlap.
//
// What it cannot know: a hole that was deleted while another of the same size was drilled near it is taken for the
// same hole, moved.  A match is therefore refused when a face would have gone further than a third of the part.
import { cross, dot, length, sub, type Vec3 } from "../../core/geometry";
import type { Shape } from "../types";
import { ShapeIndex, type Kernel } from "../occ";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

/** What the solids and faces of an imported file are called when it replaced an earlier version (the Import feature's `names`). */
export interface ImportNames {
  /** the number the next solid nobody has seen gets */
  next: number;
  /**
   * one per solid, in the file's order: its number (`s`), whether its body carries the feature's bare id (it was
   * the only one when it was first imported), the numbers of its faces in the file's order as ranges ("1-6,9,7-8"),
   * and the number the next new face gets
   */
  solids: { s: number; bare?: boolean; f: string; next: number }[];
}

/** Whole numbers as ranges: [1, 2, 3, 9, 7, 8] → "1-3,9,7-8". */
export function packNumbers(list: readonly number[]): string {
  const out: string[] = [];
  for (let i = 0; i < list.length;) {
    let j = i; while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++;
    out.push(j > i ? `${list[i]}-${list[j]}` : String(list[i])); i = j + 1;
  }
  return out.join(",");
}
export function unpackNumbers(text: string): number[] {
  const out: number[] = [];
  for (const piece of String(text || "").split(",")) {
    const m = /^\s*(\d+)(?:-(\d+))?\s*$/.exec(piece); if (!m) continue;
    const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
    if (b < a || b - a > 1000000) continue;
    for (let n = a; n <= b; n++) out.push(n);
  }
  return out;
}

/** How the body of solid `i` (of `count`) of a feature's file is called: the suffix of its id, and the name of each of its faces. */
export function importedBody(names: ImportNames | null | undefined, feature: string, i: number, count: number): { suffix: string | undefined; face: (index: number) => string } {
  const known = names && Array.isArray(names.solids) && typeof names.next === "number" ? names : null;
  const mine = known ? known.solids[i] : undefined;
  const n = mine ? mine.s : known ? known.next + i - known.solids.length : i + 1, tag = `s${n}`;
  const faces = mine ? unpackNumbers(mine.f) : [];
  return {
    suffix: mine ? (mine.bare ? undefined : tag) : known || count > 1 ? tag : undefined,
    face: (index) => `${feature}:${tag}:f${index < faces.length ? faces[index] : mine ? mine.next + index - faces.length : index + 1}`,
  };
}

/** One body of an Import feature as the engine built it: its id, name and shape, and its faces in the file's order with their names. */
export interface ImportedBody { id: string; name: string; shape: Shape; faces: readonly { name: string; shape: Shape }[] }

export interface ImportMatch {
  /** what the Import feature is to keep as `names` */
  names: ImportNames;
  /** for each new solid the old one it replaces, or -1 */
  solids: number[];
  /** the old solids nothing replaces */
  gone: number[];
  faces: { kept: number; lost: number; added: number };
  /** nothing differs: every solid and face is where it was, as large as it was */
  same: boolean;
}

interface Mark { kind: string; at: Vec3; area: number; dir: Vec3 | null; off: number; axis: Vec3 | null; lo: Vec3; hi: Vec3; near: Set<number> }
interface Solid { name: string; volume: number; at: Vec3; lo: Vec3; hi: Vec3; size: number; faces: Mark[] }

const PLACE = 0.005, ALONG = 1 - 1e-7;   // millimetres, and the cosine of two directions that are one

function boxOf(k: Kernel, shape: Shape): { lo: Vec3; hi: Vec3 } {
  const oc = k.oc as Any, box = new oc.Bnd_Box();
  try {
    oc.BRepBndLib.Add(shape, box, false);
    if (box.IsVoid()) return { lo: [0, 0, 0], hi: [0, 0, 0] };
    const a = box.CornerMin(), b = box.CornerMax(), out = { lo: k.xyz(a), hi: k.xyz(b) };
    a.delete(); b.delete();
    return out;
  } finally { box.delete(); }
}

function markOf(k: Kernel, shape: Shape): Mark {
  const oc = k.oc as Any, T = oc.GeomAbs_SurfaceType, trash: Any[] = [];
  const t = <X>(x: X): X => { trash.push(x); return x; };
  try {
    const face = oc.TopoDS.Face(shape), g = t(new oc.GProp_GProps());
    oc.BRepGProp.SurfaceProperties(face, g, false, false);
    const out: Mark = { kind: "other", at: k.xyz(t(g.CentreOfMass())), area: g.Mass(), dir: null, off: 0, axis: null, ...boxOf(k, face), near: new Set() };
    const ad = t(new oc.BRepAdaptor_Surface(face, true)), type = ad.GetType();
    if (type === T.GeomAbs_Plane) {
      const f = k.faceFrame(face);
      out.kind = "plane";
      if (f) { out.dir = f.normal; out.off = dot(f.origin, f.normal); }
    } else if (type === T.GeomAbs_Cylinder) {
      const c = t(ad.Cylinder()), ax = t(c.Axis());
      out.kind = "cylinder"; out.off = c.Radius(); out.dir = k.xyz(t(ax.Direction())); out.axis = k.xyz(t(ax.Location()));
    } else if (type === T.GeomAbs_Sphere) {
      const s = t(ad.Sphere());
      out.kind = "sphere"; out.off = s.Radius(); out.axis = k.xyz(t(s.Location()));
    } else if (type === T.GeomAbs_Cone) out.kind = "cone";
    else if (type === T.GeomAbs_Torus) out.kind = "torus";
    return out;
  } finally { for (const x of trash.reverse()) { try { x.delete(); } catch (e) { /* gone */ } } }
}

/** A solid's place and size, and its faces with the faces each one meets at an edge. */
function solidOf(k: Kernel, body: ImportedBody): Solid {
  return k.withScope(() => {
    const oc = k.oc as Any, g = new oc.GProp_GProps();
    let volume = 0, at: Vec3 = [0, 0, 0];
    try { oc.BRepGProp.VolumeProperties(body.shape, g, true, false, false); volume = g.Mass(); const c = g.CentreOfMass(); at = k.xyz(c); c.delete(); } finally { g.delete(); }
    const faces = body.faces.map((f) => markOf(k, f.shape));
    const edges = new ShapeIndex<number[]>(k);
    body.faces.forEach((f, i) => {
      for (const e of k.sub(f.shape, "edge")) {
        const on = edges.get(e);
        if (!on) { edges.add(e, [i]); continue; }
        for (const o of on) if (o !== i) { faces[o].near.add(i); faces[i].near.add(o); }
        if (!on.includes(i)) on.push(i);
      }
    });
    const { lo, hi } = boxOf(k, body.shape);
    return { name: body.name, volume, at, lo, hi, size: Math.max(1, length(sub(hi, lo))), faces };
  });
}

const apart = (a: Vec3, b: Vec3): number => length(sub(a, b));
const ratio = (a: number, b: number): number => (Math.max(a, b) > 0 ? Math.min(a, b) / Math.max(a, b) : 1);
const touch = (a: { lo: Vec3; hi: Vec3 }, b: { lo: Vec3; hi: Vec3 }, by = PLACE): boolean => [0, 1, 2].every((i) => a.lo[i] <= b.hi[i] + by && b.lo[i] <= a.hi[i] + by);
/** how much of two boxes is shared: 0 (apart) to 1 (the same box) */
function shared(a: { lo: Vec3; hi: Vec3 }, b: { lo: Vec3; hi: Vec3 }): number {
  let both = 1, one = 1, two = 1;
  for (let i = 0; i < 3; i++) { both *= Math.max(0, Math.min(a.hi[i], b.hi[i]) - Math.max(a.lo[i], b.lo[i])); one *= Math.max(1e-6, a.hi[i] - a.lo[i]); two *= Math.max(1e-6, b.hi[i] - b.lo[i]); }
  return both / Math.max(1e-9, one + two - both);
}

/** a cylinder's axis goes either way; a plane's normal does not */
const alike = (a: Mark, b: Mark): number => (!a.dir || !b.dir ? 1 : a.kind === "plane" ? dot(a.dir, b.dir) : Math.abs(dot(a.dir, b.dir)));
const sameFace = (a: Mark, b: Mark): boolean => a.kind === b.kind && apart(a.at, b.at) <= PLACE && Math.abs(a.area - b.area) <= Math.max(0.01, 1e-4 * a.area) && alike(a, b) >= ALONG && Math.abs(a.off - b.off) <= PLACE;
function sameSurface(a: Mark, b: Mark): boolean {
  if (a.kind !== b.kind || Math.abs(a.off - b.off) > PLACE) return false;
  if (a.kind === "plane") return alike(a, b) >= ALONG && touch(a, b);
  if (a.kind === "sphere") return apart(a.axis!, b.axis!) <= PLACE;
  if (a.kind !== "cylinder") return false;
  // the same axis line, whatever point of it each file gives
  return alike(a, b) >= ALONG && length(cross(sub(b.axis!, a.axis!), a.dir!)) <= PLACE && touch(a, b);
}

/** The marks of a solid, moved. */
function shifted(faces: readonly Mark[], by: Vec3): Mark[] {
  if (!by[0] && !by[1] && !by[2]) return faces.slice();
  const to = (p: Vec3): Vec3 => [p[0] + by[0], p[1] + by[1], p[2] + by[2]];
  return faces.map((f) => ({ ...f, at: to(f.at), lo: to(f.lo), hi: to(f.hi), axis: f.axis ? to(f.axis) : null, off: f.kind === "plane" && f.dir ? f.off + dot(f.dir, by) : f.off }));
}

/**
 * How far a solid was moved as a whole: not at all, or as its middle or a corner of its box went, whichever puts
 * most of its faces on faces of the new one.
 */
function shiftOf(was: Solid, now: Solid): Vec3 {
  let best: Vec3 = [0, 0, 0], most = -1;
  for (const by of [[0, 0, 0] as Vec3, sub(now.at, was.at), sub(now.lo, was.lo), sub(now.hi, was.hi)]) {
    const A = shifted(was.faces, by);
    let n = 0;
    for (const b of now.faces) { let hit = 0; for (const a of A) { if (sameFace(a, b)) { hit = 2; break; } if (!hit && sameSurface(a, b)) hit = 1; } n += hit; }
    if (n > most) { most = n; best = by; }
  }
  return best;
}

/** For each new face the old face it is, or -1. */
function matchFaces(was: Solid, now: Solid): number[] {
  const A = shifted(was.faces, shiftOf(was, now)), B = now.faces, of: number[] = B.map(() => -1), by: number[] = A.map(() => -1);
  const pair = (a: number, b: number): void => { of[b] = a; by[a] = b; };
  const free = (list: number[]): number[] => list.map((v, i) => (v < 0 ? i : -1)).filter((i) => i >= 0);
  /** take the cheapest pairs first, each face once */
  const settle = (cost: (a: Mark, b: Mark, i: number, j: number) => number | null): number => {
    const offers: [number, number, number][] = [];
    const left = free(of);
    for (const i of free(by)) for (const j of left) { const c = cost(A[i], B[j], i, j); if (c !== null) offers.push([c, i, j]); }
    offers.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
    let n = 0;
    for (const [, i, j] of offers) if (by[i] < 0 && of[j] < 0) { pair(i, j); n++; }
    return n;
  };
  settle((a, b) => (sameFace(a, b) ? apart(a.at, b.at) : null));
  settle((a, b) => (sameSurface(a, b) ? (1 - ratio(a.area, b.area)) + apart(a.at, b.at) / was.size : null));
  // by the neighbours it had: at least half of them, and half of those it has now
  for (let round = 0; round < 12; round++) {
    const n = settle((a, b, i, j) => {
      if (a.kind !== b.kind) return null;
      const turned = alike(a, b), far = apart(a.at, b.at) / was.size;
      if (turned < 0.9 || far > 1 / 3) return null;
      let common = 0; for (const x of a.near) if (by[x] >= 0 && b.near.has(by[x])) common++;
      const most = Math.max(a.near.size, b.near.size);
      if (!common || common * 2 < most) return null;
      // a hole is told from another by its radius too
      const size = a.kind === "cylinder" || a.kind === "sphere" ? ratio(a.off, b.off) : 1;
      if (size < 0.5) return null;
      return (1 - common / most) * 2 + (1 - turned) * 4 + far * 2 + (1 - size) * 2 + (1 - ratio(a.area, b.area)) * 0.25;
    });
    if (!n) break;
  }
  return of;
}

/** For each new solid the old one it is, or -1. */
function matchSolids(was: Solid[], now: Solid[]): number[] {
  const of = now.map(() => -1), used = was.map(() => false);
  const pair = (i: number, j: number): void => { of[j] = i; used[i] = true; };
  now.forEach((b, j) => { const i = was.findIndex((a, x) => !used[x] && a.faces.length === b.faces.length && apart(a.at, b.at) <= PLACE && Math.abs(a.volume - b.volume) <= Math.max(0.01, 1e-5 * a.volume)); if (i >= 0) pair(i, j); });
  const left = was.filter((_a, i) => !used[i]).length * now.filter((_b, j) => of[j] < 0).length;
  // a name says something when only one solid has it, on both sides
  const once = (list: Solid[], name: string): boolean => !!name && list.filter((x) => x.name === name).length === 1;
  const offers: [number, number, number][] = [];
  was.forEach((a, i) => {
    if (used[i]) return;
    now.forEach((b, j) => {
      if (of[j] >= 0) return;
      // with many solids left the faces are not tried pair by pair: their number and the volume stand in
      const faces = left <= 100 ? matchFaces(a, b).filter((x) => x >= 0).length / Math.max(a.faces.length, b.faces.length, 1) : (ratio(a.faces.length, b.faces.length) + ratio(a.volume, b.volume)) / 2;
      const score = faces + (a.name === b.name && once(was, a.name) && once(now, b.name) ? 0.35 : 0) + 0.25 * shared(a, b) + 0.1 * ratio(a.volume, b.volume);
      if (score >= 0.6) offers.push([score, i, j]);
    });
  });
  offers.sort((x, y) => y[0] - x[0] || x[1] - y[1] || x[2] - y[2]);
  for (const [, i, j] of offers) if (!used[i] && of[j] < 0) pair(i, j);
  return of;
}

const numbersIn = (name: string): { s: number; f: number } | null => { const m = /:s(\d+):f(\d+)$/.exec(name); return m ? { s: Number(m[1]), f: Number(m[2]) } : null; };

/**
 * Match a newer version of a file to the one an Import feature has now.  `was` are the feature's bodies as it
 * builds them (their faces under the names they have), `now` the new file's bodies as a fresh import has them,
 * `before` the feature's `names`, if this is not the first time.
 */
export function matchImport(k: Kernel, feature: string, was: readonly ImportedBody[], now: readonly ImportedBody[], before?: ImportNames | null): ImportMatch {
  const A = was.map((b) => solidOf(k, b)), B = now.map((b) => solidOf(k, b));
  const of = matchSolids(A, B);
  const oldNumber = was.map((b, i) => (b.faces.length && numbersIn(b.faces[0].name)?.s) || i + 1);
  let next = Math.max(before?.next || 0, 1, ...oldNumber.map((n) => n + 1));
  const faces = { kept: 0, lost: 0, added: 0 };
  let same = was.length === now.length;
  const solids = B.map((b, j): ImportNames["solids"][number] => {
    const i = of[j];
    if (i < 0) { same = false; faces.added += b.faces.length; return { s: next++, f: packNumbers(b.faces.map((_f, n) => n + 1)), next: b.faces.length + 1 }; }
    const a = A[i], numbers = was[i].faces.map((f, n) => numbersIn(f.name)?.f || n + 1), kept = before?.solids.find((x) => x.s === oldNumber[i]);
    let free = Math.max(kept?.next || 0, 1, ...numbers.map((n) => n + 1));
    const m = matchFaces(a, b);
    if (a.faces.length !== b.faces.length || a.name !== b.name || m.some((x, n) => x < 0 || !sameFace(a.faces[x], b.faces[n]))) same = false;
    const hit = m.filter((x) => x >= 0).length;
    faces.kept += hit; faces.lost += a.faces.length - hit; faces.added += b.faces.length - hit;
    const f = m.map((x) => (x >= 0 ? numbers[x] : free++));
    return { s: oldNumber[i], ...(was[i].id === feature ? { bare: true } : {}), f: packNumbers(f), next: free };
  });
  const gone = was.map((_b, i) => i).filter((i) => !of.includes(i));
  for (const i of gone) faces.lost += was[i].faces.length;
  return { names: { next, solids }, solids: of, gone, faces, same: same && !gone.length };
}
