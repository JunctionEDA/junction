// sm-flange.ts — Flange: a bend and a new wall on edges of a sheet metal wall.  The flange's length is measured
// from the outside corner (or as the flat wall), or it runs up to a point or a plane; its angle is a number, or
// it is turned to lie along a face or a line; its bend lines up with the edge on the outside, the inside or the
// middle of the sheet; and it may be kept back from the edge's ends (which are then relieved).  Its ends are
// square, cut at an angle, or, where two edges of one Flange meet at a corner of the wall, mitred: both are
// trimmed (or grown) to the plane that halves the corner, the minimal gap apart, so they cannot run into each
// other however they lean.  A corner where two flanges meet gets the model's corner relief.
import { defineFeature } from "../core/feature";
import type { GeomRef } from "../core/geometry";
import type { EvalContext } from "../kernel/types";
import { commit, mpt, mvec, placements, type SMModel, type Side } from "../kernel/ops/sheetmetal";
import { flange, type FlangeOptions, type Trim } from "../kernel/ops/sheetmetal-ops";
import { edgeInfo, planeOf, pointOf } from "../kernel/ops/ref-geom";
import { isGeomRef, type Vec2, type Vec3 } from "../core/geometry";
import type { RefTarget } from "./_refs";
import { autoCorners, bendFields, kOf, radiusOf, sideOfPick, SM_SECTION, wallPicks } from "./_sm";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface FlangeParams {
  [key: string]: any;
  edges: GeomRef[]; alignment: "outer" | "inner" | "middle" | "none";
  length: number; measure: "outside" | "flat"; angle: number; flip: boolean;
  lengthType: "blind" | "upTo"; upTo: RefTarget | null; upToOffset: number;
  angleType: "value" | "align"; alignTo: RefTarget | null;
  offset: boolean; start: number; end: number;
  mitre: "none" | "auto" | "angle"; mitreStart: number; mitreEnd: number;
  useModelRadius: boolean; radius: number; useModelK: boolean; kFactor: number;
}

export const ALIGN_OPTIONS = [
  { value: "outer", label: "Outer" }, { value: "inner", label: "Inner" }, { value: "middle", label: "Middle" }, { value: "none", label: "Bend outside" },
];

export default defineFeature<FlangeParams>({
  type: "sm-flange",
  title: "Flange",
  icon: '<path class="f" d="M3 19l5-3h11l-5 3z"/><path d="M3 19l5-3h11l-5 3zM14 19V8l5-3v11"/><path class="t" d="M14 8h-0"/>',
  hint: "Add a bend and a wall on edges of a sheet metal part",
  keywords: "flange sheet metal wall edge bend",
  toolbarSection: SM_SECTION, toolbarOrder: 20, toolbarKeep: 68,
  defaults: () => ({ edges: [], alignment: "outer", lengthType: "blind", length: 20, measure: "outside", upTo: null, upToOffset: 0, angleType: "value", angle: 90, alignTo: null, flip: false, offset: false, start: 0, end: 0, mitre: "none", mitreStart: 0, mitreEnd: 0, useModelRadius: true, radius: 1, useModelK: true, kFactor: 0.45 }),
  schema: [
    { key: "edges", label: "Edges", kind: "refs", of: ["edge", "face"], hint: "Edges of walls, or their edge faces." },
    { key: "alignment", label: "Alignment", kind: "enum", options: ALIGN_OPTIONS, hint: "Where the flange's outside lies against the picked edge." },
    { key: "lengthType", label: "End", kind: "enum", options: [{ value: "blind", label: "Length" }, { value: "upTo", label: "Up to" }] },
    { key: "length", label: "Length", kind: "number", unit: "mm", min: 0.01, step: 1, visible: (p) => p.lengthType !== "upTo" },
    { key: "measure", label: "Measured", kind: "enum", options: [{ value: "outside", label: "To the outside corner" }, { value: "flat", label: "Flat wall only" }], visible: (p) => p.lengthType !== "upTo" },
    { key: "upTo", label: "Up to", kind: "refs", of: ["vertex", "face"], single: true, planes: true, datums: ["plane", "point"], sketch: true, hint: "The flange ends at this plane or flat face, or level with this point or vertex.", visible: (p) => p.lengthType === "upTo" },
    { key: "upToOffset", label: "Offset", kind: "number", unit: "mm", step: 1, hint: "Past the entity (negative: short of it).", visible: (p) => p.lengthType === "upTo" },
    { key: "angleType", label: "Angle", kind: "enum", options: [{ value: "value", label: "Angle" }, { value: "align", label: "Align to geometry" }] },
    { key: "angle", label: "Angle", kind: "number", unit: "deg", min: 0.5, max: 180, step: 5, visible: (p) => p.angleType !== "align" },
    { key: "alignTo", label: "Align to", kind: "refs", of: ["face", "edge"], single: true, planes: true, datums: ["plane", "axis"], sketch: true, hint: "The flange is turned to lie parallel to this plane or flat face, or along this straight edge or line. It must run along the flanged edge.", visible: (p) => p.angleType === "align" },
    { key: "flip", label: "Opposite direction", kind: "boolean" },
    { key: "offset", label: "Offset ends", kind: "boolean", hint: "Keep the flange back from the edge's ends: a partial flange." },
    { key: "start", label: "Start offset", kind: "number", unit: "mm", min: 0, step: 1, visible: (p) => !!p.offset },
    { key: "end", label: "End offset", kind: "number", unit: "mm", min: 0, step: 1, visible: (p) => !!p.offset },
    { key: "mitre", label: "Ends", kind: "enum", options: [{ value: "none", label: "Square" }, { value: "auto", label: "Mitre where flanges meet" }, { value: "angle", label: "Mitre angle" }], hint: "Mitre where flanges meet: two edges of this Flange that share a corner of the wall are both cut (or grown) to the plane that halves the corner, the minimal gap apart, so flanges that lean in over the wall do not run into each other and flanges that lean out close up. Only between edges picked in one Flange." },
    { key: "mitreStart", label: "Start mitre", kind: "number", unit: "deg", min: -80, max: 80, step: 5, hint: "From square; more than zero narrows the flange towards its tip.", visible: (p) => p.mitre === "angle" },
    { key: "mitreEnd", label: "End mitre", kind: "number", unit: "deg", min: -80, max: 80, step: 5, visible: (p) => p.mitre === "angle" },
    ...bendFields,
  ],

  evaluate(ctx: EvalContext, p: FlangeParams) {
    const { model, picks } = wallPicks(ctx, p.edges, "Pick the edges to flange.");
    let m: SMModel = model;
    const walls = new Set<string>();
    if (picks.some((x) => !x.edge)) throw ctx.fail("Pick edges of walls (or their thin edge faces), not their flat faces.");
    // the edges as they are before any of them is flanged: what the mitres between them are worked out from
    const first = picks.map((pick) => sideOfPick(ctx, model, pick));
    const mitred: { wall: string; at: Vec2 }[] = [];
    picks.forEach((pick, i) => {
      const side = sideOfPick(ctx, m, pick);
      // the bend goes towards the face the edge was picked on
      let sign = (pick.top ? 1 : -1) * (p.flip ? -1 : 1), angle = Math.min(180, Math.max(0.5, p.angle || 90));
      if (p.angleType === "align") ({ sign, angle } = alignedAngle(ctx, m, side, p.alignTo, sign));
      const o: FlangeOptions = {
        angle: sign * angle, radius: radiusOf(m, p), k: kOf(m, p), alignment: p.alignment || "outer",
        length: p.length, flat: p.measure === "flat", start: p.offset ? p.start || 0 : 0, end: p.offset ? p.end || 0 : 0,
        mitre: p.mitre === "angle" ? [p.mitreStart || 0, p.mitreEnd || 0] : undefined,
      };
      if (p.mitre === "auto") {
        const at = [mitrePlane(m, first, i, 0), mitrePlane(m, first, i, 1)];
        o.trim = [at[0] && at[0].trim, at[1] && at[1].trim];
        // the next edge round a corner is cut back when its own flange is made: this bend stops short of that
        const back = cutBack(m, o);
        o.hold = [at[0] && at[0].other > i ? back : 0, at[1] && at[1].other > i ? back : 0];
        for (const x of at) if (x) mitred.push({ wall: side.wall, at: x.corner });
      }
      if (p.lengthType === "upTo") { o.flat = true; o.length = lengthUpTo(ctx, m, side, o, p.upTo, p.upToOffset || 0); }
      m = flange(ctx.k, m, side, o, ctx.feature.id, ctx.own);
      walls.add(side.wall);
    });
    commit(ctx, autoCorners(ctx, m, Array.from(walls), mitred));
  },
});

/** How far a flange's bend line lies in from the edge it is on (what the wall is cut back by). */
function cutBack(m: SMModel, o: FlangeOptions): number {
  const t = m.thickness, abs = Math.abs(o.angle), tan = Math.tan((Math.min(abs, 90) * Math.PI) / 360);
  const outer = abs > 90 ? o.radius + t : (o.radius + t) * tan, inner = abs > 90 ? o.radius : o.radius * tan;
  return o.alignment === "none" ? 0 : o.alignment === "outer" ? outer : o.alignment === "inner" ? inner : (outer + inner) / 2;
}

const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit2 = (a: Vec2): Vec2 => { const l = Math.hypot(a[0], a[1]) || 1; return [a[0] / l, a[1] / l]; };
const dirOf = (s: Side): Vec2 => unit2([s.p1[0] - s.p0[0], s.p1[1] - s.p0[1]]);
const inOf = (s: Side): Vec2 => { const d = dirOf(s); return [-d[1], d[0]]; };

/** Is a reference a plane (a flat face, a reference plane, a default plane) rather than a point or a line? */
function planeLike(ctx: EvalContext, t: RefTarget): boolean {
  if (t.kind === "plane") return true;
  if (t.kind === "datum") return ctx.datum(t.feature).kind === "plane";
  return isGeomRef(t) && t.kind === "face";
}

/**
 * The bend angle that lays a flange parallel to a plane, or along a line.  The flange leaves the edge square
 * to it, turned by the angle from the wall's plane towards the wall's top (sign +1) or its bottom; of the two
 * ways there are, the one on the side asked for is taken.
 */
function alignedAngle(ctx: EvalContext, m: SMModel, side: Side, to: RefTarget | null, want: number): { sign: number; angle: number } {
  if (!to) throw ctx.fail("Pick the face, plane or line the flange is aligned to.");
  const W = placements(m).mat.get(side.wall)!, n = inOf(side), d = dirOf(side);
  const out = mvec(W, [-n[0], -n[1], 0]), z = mvec(W, [0, 0, 1]), along = mvec(W, [d[0], d[1], 0]);
  let angle: number;
  if (planeLike(ctx, to)) {
    const N = planeOf(ctx, to, "plane to align to").normal;
    if (Math.abs(dot3(N, along)) > 1e-4) throw ctx.fail("The plane to align to must run along the flanged edge (a flange turns about its edge).");
    // out·cos + (±z)·sin is square to N
    angle = Math.atan2(-dot3(out, N), want * dot3(z, N));
  } else {
    let D: Vec3;
    if (to.kind === "datum") { const a = ctx.datum(to.feature); if (a.kind !== "axis" || !a.dir) throw ctx.fail("Align to a plane, a flat face, an axis or a straight edge."); D = a.dir; }
    else { const e = edgeInfo(ctx, to.kind === "sketch" ? sketchLine(ctx, to) : ctx.resolve(to as never).shape); if (e.kind !== "line" || !e.dir) throw ctx.fail("Align to a straight edge or line."); D = e.dir; }
    if (Math.abs(dot3(D, along)) > 1e-4) throw ctx.fail("The line to align to must be square to the flanged edge (a flange turns about its edge).");
    angle = Math.atan2(want * dot3(z, D), dot3(out, D));
  }
  while (angle <= 1e-9) angle += Math.PI;
  while (angle > Math.PI + 1e-9) angle -= Math.PI;
  const deg = (angle * 180) / Math.PI;
  if (deg < 0.5) throw ctx.fail("The flange would lie flat in the wall's plane: there is nothing to bend.");
  return { sign: want, angle: Math.min(180, deg) };
}
function sketchLine(ctx: EvalContext, t: { feature: string; entity: string }) {
  const s = ctx.sketch(t.feature), e = s.data.entities[t.entity] as any;
  if (!e || e.type !== "line") throw ctx.fail("Align to a straight edge or line.");
  const a = s.data.entities[e.a] as any, b = s.data.entities[e.b] as any, f = s.frame;
  const w = (q: any): Vec3 => [f.origin[0] + f.x[0] * q.x + f.y[0] * q.y, f.origin[1] + f.x[1] * q.x + f.y[1] * q.y, f.origin[2] + f.x[2] * q.x + f.y[2] * q.y];
  const P = w(a), Q = w(b), oc = ctx.oc as any;
  return ctx.own(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(ctx.tmp(ctx.k.pnt(P)), ctx.tmp(ctx.k.pnt(Q)))).Edge());
}

/** How long the flange's flat wall must be for its end to reach a plane, or to come level with a point. */
function lengthUpTo(ctx: EvalContext, m: SMModel, side: Side, o: FlangeOptions, to: RefTarget | null, offset: number): number {
  if (!to) throw ctx.fail("Pick the point, vertex, plane or face the flange runs up to.");
  // where a flange 1 long would be: its wall's own frame, y away from the bend
  const probe = flange(ctx.k, m, side, { ...o, flat: true, length: 1, mitre: undefined, trim: undefined }, "probe", ctx.own);
  const b = probe.bends[probe.bends.length - 1], W = placements(probe).mat.get(b.b!.wall)!;
  // (that wall's own frame: the bend ends on its x axis, and it runs along +y)
  const O = mpt(W, [0, 0, 0]), y = mvec(W, [0, 1, 0]);
  let len: number;
  if (planeLike(ctx, to)) {
    const f = planeOf(ctx, to, "plane to run up to"), den = dot3(y, f.normal);
    if (Math.abs(den) < 1e-6) throw ctx.fail("The flange runs parallel to that plane and never reaches it.");
    len = dot3([f.origin[0] - O[0], f.origin[1] - O[1], f.origin[2] - O[2]], f.normal) / den;
  } else { const P = pointOf(ctx, to, "point to run up to"); len = dot3([P[0] - O[0], P[1] - O[1], P[2] - O[2]], y); }
  len += offset;
  if (!(len > 0.01)) throw ctx.fail("The flange does not reach that: it lies behind where the flange's bend ends. Pick something further away, or turn the flange the other way.");
  return len;
}

/**
 * The plane a flange is kept behind at one end of its edge: where another edge of the same Flange meets it at
 * a corner of the wall, the plane square to the wall that halves the corner, moved half the minimal gap
 * towards this flange.
 */
function mitrePlane(m: SMModel, sides: Side[], i: number, end: 0 | 1): { trim: Trim; corner: Vec2; other: number } | null {
  const s = sides[i], ds = dirOf(s), ns = inOf(s), E = end ? s.p1 : s.p0;
  const reach = 3 * (m.radius + m.thickness) + 0.01;
  for (let j = 0; j < sides.length; j++) {
    const o = sides[j];
    if (j === i || o.wall !== s.wall) continue;
    const dO = dirOf(o), det = ds[0] * dO[1] - ds[1] * dO[0];
    if (Math.abs(det) < 1e-3) continue;
    const tt = ((o.p0[0] - s.p0[0]) * dO[1] - (o.p0[1] - s.p0[1]) * dO[0]) / det;
    const C: Vec2 = [s.p0[0] + ds[0] * tt, s.p0[1] + ds[1] * tt];
    const near = (q: Vec2) => Math.hypot(q[0] - C[0], q[1] - C[1]) < reach;
    if (!near(E) || !(near(o.p0) || near(o.p1))) continue;
    const no = inOf(o);
    let N = unit2([ns[0] - no[0], ns[1] - no[1]]);
    // this flange's side of the plane is the one its own edge is on
    const back: Vec2 = end ? [-ds[0], -ds[1]] : ds;
    if (N[0] * back[0] + N[1] * back[1] > 0) N = [-N[0], -N[1]];
    return { trim: { at: [C[0] - (N[0] * m.gap) / 2, C[1] - (N[1] * m.gap) / 2], n: N }, corner: C, other: j };
  }
  return null;
}
