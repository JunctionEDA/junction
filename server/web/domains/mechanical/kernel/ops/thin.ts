// thin.ts — the "thin" option of Extrude and Revolve: a wall of a thickness along a profile's curves instead
// of the solid region.
//
//   • A closed region: the swept solid with its caps removed, hollowed (kernel/ops/thick.ts).  The wall's faces
//     offset from a side are `<side>:inner` (inside the outline) or `<side>:outer`.
//   • Open sketch curves (the ones on no closed loop): each chain becomes a flat strip, the curve and its offset
//     in the sketch's plane closed by two straight ends, and the strip is swept like any region.  Its faces are
//     named as a region's sides are: `<id>:side:<entity>` on the curve, `<id>:side:<entity>:inner` /
//     `:outer` on an offset of it, `<id>:side:<entity>:end1` / `:end2` on the two ends of the chain.
//
// Sides: "inside" and "outside" put the whole wall on one side, "both" half on each (mid-plane), "two" puts
// `thickness` inside and `thickness2` outside.  For an open chain "inside" is the right of the curve as it was
// drawn (from its first point to its last) and "outside" the left.
import type { TopoDS_Edge, TopoDS_Face } from "replicad-opencascadejs";
import { add, cross, dot, length, normalize, scale, sub, toPlane, type Vec3 } from "../../core/geometry";
import type { NamedResult } from "../occ";
import type { EvalContext, Shape, SketchGeometry } from "../types";
import { chainEdges } from "./curves";
import type { ProfileRegion } from "./profile";
import { sketchEdge } from "./sweep-path";
import { thickWall } from "./thick";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export type ThinSide = "inside" | "outside" | "both" | "two";

/** How far the wall reaches inside and outside the profile's curves. */
export function thinReach(thickness: number, side: ThinSide, thickness2: number): { inner: number; outer: number } {
  if (side === "outside") return { inner: 0, outer: thickness };
  if (side === "both") return { inner: thickness / 2, outer: thickness / 2 };
  if (side === "two") return { inner: thickness, outer: thickness2 };
  return { inner: thickness, outer: 0 };
}

/**
 * The wall of a swept region: `solid` is the region's sweep, whose faces named `<id>:start:…` and `<id>:end:…`
 * are its caps (a full revolve has none and becomes a closed hollow).
 */
export function thinOf(ctx: EvalContext, solid: NamedResult, reach: { inner: number; outer: number }): NamedResult {
  const k = ctx.k, id = ctx.feature.id;
  const named = k.namedFaces(solid.shape, solid.names, id);
  const caps = named.filter((f) => f.name.startsWith(`${id}:start:`) || f.name.startsWith(`${id}:end:`)).map((f) => f.shape);
  const wall = (offset: number, tag: string): NamedResult => {
    const r = thickWall(k, solid.shape, named, caps, offset, id, ctx.own);
    const from = `${id}:from(`;
    return { shape: r.shape, names: (f, i) => { const nm = r.names(f, i); return nm && nm.startsWith(from) && nm.endsWith(")") ? `${nm.slice(from.length, -1)}:${tag}` : nm; } };
  };
  if (reach.inner > 1e-9 && !(reach.outer > 1e-9)) return wall(-reach.inner, "inner");
  if (reach.outer > 1e-9 && !(reach.inner > 1e-9)) return wall(reach.outer, "outer");
  const a = wall(-reach.inner, "inner"), b = wall(reach.outer, "outer");
  const r = k.boolean("fuse", { shape: a.shape, faces: k.namedFaces(a.shape, a.names, id) }, { shape: b.shape, faces: k.namedFaces(b.shape, b.names, id) }, id, ctx.own);
  const solids = k.solids(r.shape);
  if (solids.length !== 1) throw ctx.fail("The wall could not be made. Try a thinner wall.");
  return { shape: solids[0], names: r.names };
}

interface Piece { entity: string; edge: Shape }

function ends(ctx: EvalContext, e: Shape): { a: Vec3; b: Vec3; mid: Vec3; ta: Vec3; tb: Vec3; straight: boolean } {
  const oc = ctx.oc as Any, k = ctx.k;
  const ad = ctx.tmp(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(e)));
  const u0 = ad.FirstParameter(), u1 = ad.LastParameter();
  const at = (u: number): Vec3 => { const p = ad.Value(u); const v = k.xyz(p); p.delete(); return v; };
  const tan = (u: number): Vec3 => { const p = ctx.tmp(new oc.gp_Pnt(0, 0, 0)), v = ctx.tmp(new oc.gp_Vec(0, 0, 0)); ad.D1(u, p, v); return normalize(k.xyz(v)); };
  return { a: at(u0), b: at(u1), mid: at((u0 + u1) / 2), ta: tan(u0), tb: tan(u1), straight: ad.GetType() === oc.GeomAbs_CurveType.GeomAbs_Line };
}

/** The edges of a wire in the order they are walked from its first point, each with whether it runs backwards. */
function walk(ctx: EvalContext, wire: Shape): { edge: Shape; a: Vec3; b: Vec3; ta: Vec3; tb: Vec3; mid: Vec3; straight: boolean }[] {
  const k = ctx.k;
  const es = k.sub(wire, "edge").map((edge) => ({ edge, ...ends(ctx, edge) }));
  if (es.length < 2) return es;
  const near = (p: Vec3, q: Vec3) => length(sub(p, q)) < 1e-5;
  // the first edge is one with an end no other edge shares
  const free = (p: Vec3, self: number) => !es.some((o, j) => j !== self && (near(o.a, p) || near(o.b, p)));
  let i = es.findIndex((e, j) => free(e.a, j) || free(e.b, j));
  if (i < 0) i = 0;
  const flip = (e: (typeof es)[number]) => ({ ...e, a: e.b, b: e.a, ta: scale(e.tb, -1), tb: scale(e.ta, -1) });
  const out = [free(es[i].a, i) ? es[i] : flip(es[i])];
  const used = new Set([i]);
  for (;;) {
    const tail = out[out.length - 1].b;
    const j = es.findIndex((e, n) => !used.has(n) && (near(e.a, tail) || near(e.b, tail)));
    if (j < 0) break;
    used.add(j);
    out.push(near(es[j].a, tail) ? es[j] : flip(es[j]));
  }
  return out;
}

/** A wire moved sideways by `d` in the sketch's plane (positive: to the left of the way it is walked), or null. */
function offsetWire(ctx: EvalContext, wire: Shape, normal: Vec3, d: number): Shape | null {
  const oc = ctx.oc as Any, k = ctx.k;
  const path = walk(ctx, wire);
  const left = (t: Vec3) => normalize(cross(normal, t));
  const first = path[0];
  const collinear = path.every((e) => e.straight && Math.abs(dot(e.ta, first.ta)) > 1 - 1e-9);
  if (collinear) {
    const t = ctx.tmp(new oc.gp_Trsf());
    t.SetTranslation(ctx.tmp(k.vec(scale(left(first.ta), d))));
    return ctx.own(ctx.tmp(new oc.BRepBuilderAPI_Transform(wire, t, true, false)).Shape());
  }
  const want = add(first.a, scale(left(first.ta), d));
  for (const sign of [1, -1]) {
    try {
      const mk = ctx.tmp(new oc.BRepOffsetAPI_MakeOffset());
      mk.Init(oc.GeomAbs_JoinType.GeomAbs_Intersection, true);
      mk.AddWire(oc.TopoDS.Wire(wire));
      mk.Perform(sign * d, 0);
      if (!mk.IsDone()) continue;
      const out = ctx.own(mk.Shape());
      const wires = k.sub(out, "wire");
      if (wires.length !== 1 || !k.sub(out, "edge").length) continue;
      // the right side is the one whose end lies where the first point moved to
      const p = walk(ctx, wires[0]);
      if (Math.min(length(sub(p[0].a, want)), length(sub(p[p.length - 1].b, want))) < 1e-4 + Math.abs(d) * 1e-3) return wires[0];
    } catch { /* try the other sign */ }
  }
  return null;
}

/**
 * The open curves of a sketch (construction curves aside) as flat strips to sweep: one region per chain.
 */
export function openWallRegions(ctx: EvalContext, sketch: SketchGeometry, reach: { inner: number; outer: number }): ProfileRegion[] {
  const oc = ctx.oc as Any, k = ctx.k;
  const frame = sketch.frame;
  const pieces: Piece[] = [];
  for (const id of sketch.open.slice().sort()) {
    const e = sketch.data.entities[id] as Any;
    if (!e || e.type === "point" || e.construction) continue;
    const s = sketchEdge(ctx, sketch.featureId, id);
    for (const edge of s.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_WIRE ? k.sub(s, "edge") : [s]) pieces.push({ entity: id, edge });
  }
  if (!pieces.length) return [];
  const mids = pieces.map((p) => ({ entity: p.entity, ...ends(ctx, p.edge) }));
  // which sketch curve a strip's edge came from: the one it lies beside
  const entityNear = (mid: Vec3): string => {
    let best = mids[0], bd = Infinity;
    for (const m of mids) { const d = length(sub(m.mid, mid)); if (d < bd) { bd = d; best = m; } }
    return best.entity;
  };
  const out: ProfileRegion[] = [];
  for (const wire of chainEdges(ctx, pieces.map((p) => p.edge))) {
    const path = walk(ctx, wire);
    if (!path.length) continue;
    if (length(sub(path[0].a, path[path.length - 1].b)) < 1e-6) continue;   // closed after all: it is a region's business
    // inside is the right of the curve as walked (a negative offset), outside the left
    const side = (d: number, tag: string | null): { wire: Shape; tag: string | null } => {
      if (!(Math.abs(d) > 1e-9)) return { wire, tag: null };
      const w = offsetWire(ctx, wire, frame.normal, d);
      if (!w) throw ctx.fail("The wall along an open curve could not be made. Try a thinner wall, or a simpler curve.");
      return { wire: w, tag };
    };
    const A = side(-reach.inner, "inner"), B = side(reach.outer, "outer");
    const pa = walk(ctx, A.wire), pb = walk(ctx, B.wire);
    // both run the way the curve was walked
    const start = path[0].a, startLeft = normalize(cross(frame.normal, path[0].ta));
    const from = (p: ReturnType<typeof walk>, d: number) => (length(sub(p[0].a, add(start, scale(startLeft, d)))) <= length(sub(p[p.length - 1].b, add(start, scale(startLeft, d)))) ? { a: p[0].a, b: p[p.length - 1].b } : { a: p[p.length - 1].b, b: p[0].a });
    const ea = from(pa, -reach.inner), eb = from(pb, reach.outer);
    const line = (p: Vec3, q: Vec3): Shape => ctx.own(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(ctx.tmp(k.pnt(p)), ctx.tmp(k.pnt(q)))).Edge());
    const cap1 = line(eb.a, ea.a), cap2 = line(ea.b, eb.b);
    const all = [...pa.map((e) => e.edge), cap2, ...pb.map((e) => e.edge), cap1];
    const loops = chainEdges(ctx, all, 1e-4);
    if (loops.length !== 1) throw ctx.fail("The wall along an open curve could not be closed. Try a thinner wall.");
    const pln = ctx.tmp(new oc.gp_Pln(ctx.tmp(k.pnt(frame.origin)), ctx.tmp(k.dir(frame.normal))));
    const mf = ctx.tmp(new oc.BRepBuilderAPI_MakeFace(pln, oc.TopoDS.Wire(loops[0]), true));
    if (!mf.IsDone()) throw ctx.fail("The wall along an open curve could not be made. Try a thinner wall.");
    let face: Shape = ctx.own(mf.Face());
    // the strip must face the way the sketch does and enclose its area, whichever way the loop ran
    const g = ctx.tmp(new oc.GProp_GProps());
    oc.BRepGProp.SurfaceProperties(face, g, false, false);
    const want = (reach.inner + reach.outer) * path.reduce((s, e) => s + length(sub(e.b, e.a)), 0);
    if (!(g.Mass() > 0) || g.Mass() > 4 * want + 1) {
      const rev = ctx.tmp(new oc.BRepBuilderAPI_MakeFace(pln, oc.TopoDS.Wire(ctx.own(loops[0].Reversed())), true));
      if (!rev.IsDone()) throw ctx.fail("The wall along an open curve could not be made. Try a thinner wall.");
      face = ctx.own(rev.Face());
    }
    const first = entityNear(path[0].mid), last = entityNear(path[path.length - 1].mid);
    const capIs = (e: Shape, c: Shape) => { const m = ends(ctx, e).mid, n = ends(ctx, c).mid; return length(sub(m, n)) < 1e-6; };
    const sideMids = (p: ReturnType<typeof walk>) => p.map((e) => e.mid);
    const ma = sideMids(pa), mb = sideMids(pb);
    const edges = k.sub(face, "edge").map((e) => {
      const m = ends(ctx, e).mid;
      let entity: string;
      if (capIs(e, cap1)) entity = `${first}:end1`;
      else if (capIs(e, cap2)) entity = `${last}:end2`;
      else {
        const onA = ma.some((q) => length(sub(q, m)) < 1e-6), onB = mb.some((q) => length(sub(q, m)) < 1e-6);
        const tag = onA && !onB ? A.tag : onB && !onA ? B.tag : null;
        // an offset edge lies beside its source: step back onto the curve (either way round) to find which
        const back = tag === "inner" ? reach.inner : tag === "outer" ? reach.outer : 0;
        const side = normalize(cross(frame.normal, ends(ctx, e).ta));
        const gap = (q: Vec3) => Math.min(...mids.map((x) => length(sub(x.mid, q))));
        const g1 = add(m, scale(side, back)), g2 = add(m, scale(side, -back));
        const ent = entityNear(gap(g1) <= gap(g2) ? g1 : g2);
        entity = tag ? `${ent}:${tag}` : ent;
      }
      return { entity, edge: e as TopoDS_Edge };
    });
    const outline = [...pa.flatMap((e) => [e.a, e.mid, e.b]), ...pb.flatMap((e) => [e.a, e.mid, e.b])];
    const id = `open.${[...new Set(path.map((e) => entityNear(e.mid)))].sort()[0]}`;
    out.push({ id, region: { id, outer: { edges: [], polygon: outline.map((q) => toPlane(frame, q)), area: 0 }, holes: [] } as Any, face: face as TopoDS_Face, edges, frame, from: null, outline });
  }
  return out;
}
