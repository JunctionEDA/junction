// extrude.ts — the Extrude feature: sweep the closed regions of a sketch along the sketch's normal, as new
// bodies, added to the bodies they touch, removed from them, or intersected with them.
//
// The profile may also be flat faces of the bodies already there (kernel/ops/profile.ts), alone or beside a
// sketch: each face is swept along its own normal, out of its solid for New and Add and into it for Remove and
// Intersect ("Opposite direction" turns either round), with the same end conditions, draft and thin wall.
//
// End conditions: a depth ("blind"), a depth split evenly about the sketch ("symmetric"), through everything,
// up to a face (with an offset), up to a vertex or point, up to a part, up to the next body in the way; an
// optional second direction with an end condition of its own, a draft angle, and a thin wall instead of a solid
// region (kernel/ops/thin.ts: along a closed region's outline, or along the sketch's open curves).
//
// Where it starts: on the sketch, at a distance from it ("Offset"), or on a flat face or plane ("Face": the
// profile is carried along the direction onto that plane).  Which way it goes: along the sketch's normal, or
// along a picked edge, axis or sketch line ("Along"), the depth then being measured along that line.
//
// Names (CONTRACT.md "Geometry names"): caps `<id>:start:<region>` / `<id>:end:<region>`, sides
// `<id>:side:<sketch entity>`; a face the extrusion stops on is its end cap.  A thin wall's faces are
// `<id>:side:<entity>` on the outline and `<id>:side:<entity>:inner` / `:outer` offset from it.  Every end condition names the same faces the same way, so switching from a depth to
// "up to face" keeps the references later features hold.
import { defineFeature } from "../core/feature";
import { add, dot, normalize, scale, sub, type GeomRef, type Vec3 } from "../core/geometry";
import type { EvalContext, NamedShape, Shape } from "../kernel/types";
import { resolveProfile, type ProfileRegion } from "../kernel/ops/profile";
import { profileSketch, type ProfileValue } from "./_profile";
import type { RefTarget } from "./_refs";
import type { NamedResult } from "../kernel/occ";
import { combine, OPERATION_OPTIONS, scoped, type Operation, type Tool } from "../kernel/ops/combine";
import { draftFaces } from "../kernel/ops/draft";
import { trimAtBodies, trimAtPlane } from "../kernel/ops/extent";
import { moveNamed, reachPast, trsfOf } from "../kernel/ops/shapes";
import { axisOf, planeOf, pointOf } from "../kernel/ops/ref-geom";
import { openWallRegions, thinOf, thinReach, type ThinSide } from "../kernel/ops/thin";
import { extrudeSurface, isSurface, withSurfaceType } from "../kernel/ops/surface-sweeps";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type EndType = "blind" | "symmetric" | "through" | "upToFace" | "upToNext" | "upToVertex" | "upToBody";
export type SecondEnd = "blind" | "through" | "upToFace" | "upToVertex" | "upToNext";

export interface ExtrudeParams {
  [key: string]: any;
  /** "surface": a sheet from the sketch's curves instead of a solid from its regions (kernel/ops/surface-sweeps.ts) */
  bodyType?: "solid" | "surface";
  /** the sketch and which of its regions (null: all of them), and / or flat faces of bodies (features/_profile.ts) */
  profile: ProfileValue | null;
  operation: Operation;
  /** how far the extrusion goes */
  endType: EndType;
  depth: number;
  /** the face "upToFace" stops at */
  face?: GeomRef | null;
  /** the vertex, sketch point or reference point "upToVertex" stops level with */
  vertex?: RefTarget | null;
  /** the part "upToBody" stops at */
  upBody?: string[];
  /** added to an "up to" end: positive goes on past the face, vertex or part, negative stops short of it */
  endOffset?: number;
  /** extrude against the sketch normal instead of along it */
  flip: boolean;
  /** where it starts: on the sketch, `startOffset` along the direction from it, or on the flat face or plane `startFace` */
  startType?: "sketch" | "offset" | "face";
  startOffset?: number;
  startFace?: RefTarget | null;
  /** which way: the sketch's normal, or along `direction` (an edge, an axis, a sketch line; a face gives its normal) */
  directionType?: "normal" | "along";
  direction?: RefTarget | null;
  /** a second extent on the other side of the sketch, with an end of its own */
  second?: boolean;
  secondType?: SecondEnd;
  secondDepth?: number;
  secondFace?: GeomRef | null;
  secondVertex?: RefTarget | null;
  /** taper the sides: degrees, positive narrows the extrusion as it goes */
  draft?: boolean;
  draftAngle?: number;
  /** a wall of this thickness along the region's outline (or the sketch's open curves) instead of the whole region */
  thin?: boolean;
  thickness?: number;
  /** "two": `thickness` inside and `thickness2` outside */
  thinSide?: ThinSide;
  thickness2?: number;
  /** the bodies Add, Remove and Intersect act on; empty means every body */
  targets: string[];
}

const END_OPTIONS = [
  { value: "blind", label: "Depth" }, { value: "symmetric", label: "Symmetric" }, { value: "through", label: "Through all" },
  { value: "upToFace", label: "Up to face" }, { value: "upToNext", label: "Up to next" }, { value: "upToVertex", label: "Up to vertex" }, { value: "upToBody", label: "Up to part" },
];
const SECOND_OPTIONS = [
  { value: "blind", label: "Depth" }, { value: "through", label: "Through all" }, { value: "upToFace", label: "Up to face" }, { value: "upToVertex", label: "Up to vertex" }, { value: "upToNext", label: "Up to next" },
];
const two = (p: { [k: string]: any }) => !!p.second && p.endType !== "symmetric";
const POINT = { kind: "refs" as const, of: ["vertex" as const], single: true, sketch: true, datums: ["point" as const, "plane" as const] };

export default defineFeature<ExtrudeParams>({
  type: "extrude",
  title: "Extrude",
  icon: '<path class="f" d="M3.5 12h10.5v9.5H3.5z"/><path d="M3.5 12h10.5v9.5H3.5zM3.5 12l4.5-4h10.5L14 12M18.5 8v9.5l-4.5 4"/><path d="M11 9.5V2M8.2 4.8L11 2l2.8 2.8"/>',
  toolbarOrder: 20, toolbarSection: "solid", toolbarKeep: 100,
  defaults: () => ({
    bodyType: "solid", profile: null, operation: "new", endType: "blind", depth: 10, face: null, vertex: null, upBody: [], endOffset: 0, flip: false,
    startType: "sketch", startOffset: 0, startFace: null, directionType: "normal", direction: null,
    second: false, secondType: "blind", secondDepth: 10, secondFace: null, secondVertex: null,
    draft: false, draftAngle: 3, thin: false, thickness: 1, thinSide: "inside", thickness2: 1, targets: [],
  }),
  schema: withSurfaceType([
    { key: "profile", label: "Sketch or faces", kind: "profile", faces: true, hint: "A sketch (then its regions), or flat faces of a part: each is extruded along its own normal. With Thin wall, a sketch's open curves become walls too." },
    { key: "operation", label: "Result", kind: "enum", options: OPERATION_OPTIONS },
    { key: "endType", label: "End", kind: "enum", options: END_OPTIONS },
    { key: "depth", label: "Depth", kind: "number", unit: "mm", min: 0.001, step: 1, visible: (p) => p.endType === "blind" || p.endType === "symmetric" || !p.endType },
    { key: "face", label: "Up to", kind: "refs", of: ["face"], single: true, visible: (p) => p.endType === "upToFace" },
    { key: "vertex", label: "Up to", ...POINT, hint: "A vertex, a sketch point, a reference point or a mate connector: the extrusion ends level with it.", visible: (p) => p.endType === "upToVertex" },
    { key: "upBody", label: "Up to part", kind: "bodies", hint: "The part the extrusion stops at.", visible: (p) => p.endType === "upToBody" },
    { key: "endOffset", label: "End offset", kind: "number", unit: "mm", step: 1, hint: "Positive goes on past the face, vertex or part; negative stops short of it.", visible: (p) => p.endType === "upToFace" || p.endType === "upToVertex" || p.endType === "upToBody" },
    { key: "flip", label: "Opposite direction", kind: "boolean", visible: (p) => p.endType !== "symmetric" },
    { key: "startType", label: "Start", kind: "enum", options: [{ value: "sketch", label: "Sketch plane" }, { value: "offset", label: "Offset" }, { value: "face", label: "Face" }], hint: "Offset: at a distance from the sketch. Face: on a flat face or plane, the profile carried onto it along the direction." },
    { key: "startOffset", label: "Start offset", kind: "number", unit: "mm", step: 1, hint: "Along the extrusion's direction; negative starts behind the sketch.", visible: (p) => p.startType === "offset" },
    { key: "startFace", label: "Start from", kind: "refs", of: ["face"], single: true, planes: true, datums: ["plane"], visible: (p) => p.startType === "face" },
    { key: "directionType", label: "Direction", kind: "enum", options: [{ value: "normal", label: "Normal" }, { value: "along", label: "Along" }], hint: "Normal: square to the sketch. Along: along a picked edge, axis or sketch line." },
    { key: "direction", label: "Along", kind: "refs", of: ["edge", "face"], single: true, sketch: true, datums: ["axis", "plane"], planes: true, hint: "A straight edge, a sketch line, an axis, or a face (its normal). The depth is measured along it.", visible: (p) => p.directionType === "along" },
    { key: "second", label: "Second direction", kind: "boolean", visible: (p) => p.endType !== "symmetric" },
    { key: "secondType", label: "Second end", kind: "enum", options: SECOND_OPTIONS, visible: two },
    { key: "secondDepth", label: "Second depth", kind: "number", unit: "mm", min: 0.001, step: 1, visible: (p) => two(p) && (p.secondType === "blind" || !p.secondType) },
    { key: "secondFace", label: "Second up to", kind: "refs", of: ["face"], single: true, visible: (p) => two(p) && p.secondType === "upToFace" },
    { key: "secondVertex", label: "Second up to", ...POINT, visible: (p) => two(p) && p.secondType === "upToVertex" },
    { key: "draft", label: "Draft", kind: "boolean" },
    { key: "draftAngle", label: "Draft angle", kind: "number", unit: "deg", min: -89, max: 89, step: 0.5, hint: "Positive narrows the extrusion as it goes (away from the sketch on both sides, when it goes both ways). Up to 89°.", visible: (p) => !!p.draft },
    { key: "thin", label: "Thin wall", kind: "boolean", hint: "A wall along the outline instead of the whole region; a sketch's open curves become walls too." },
    { key: "thickness", label: "Wall", kind: "number", unit: "mm", min: 0.001, step: 0.5, visible: (p) => !!p.thin },
    { key: "thinSide", label: "Wall side", kind: "enum", options: [{ value: "inside", label: "Inside" }, { value: "outside", label: "Outside" }, { value: "both", label: "Mid-plane" }, { value: "two", label: "Two sides" }], hint: "Mid-plane: half the wall each side of the curve. Two sides: a thickness for each. Along an open curve, Inside is its right as it was drawn.", visible: (p) => !!p.thin },
    { key: "thickness2", label: "Outside wall", kind: "number", unit: "mm", min: 0.001, step: 0.5, visible: (p) => !!p.thin && p.thinSide === "two" },
    { key: "targets", label: "Bodies to change", kind: "bodies", hint: "Leave empty for every body.", visible: (p) => p.operation !== "new" },
  ], ["operation", "face", "vertex", "upBody", "endOffset", "startType", "startOffset", "startFace", "directionType", "direction", "secondFace", "secondVertex", "draft", "draftAngle", "thin", "thickness", "thinSide", "thickness2", "targets"]),

  evaluate(ctx: EvalContext, p: ExtrudeParams) {
    if (isSurface(p)) return extrudeSurface(ctx, p);
    const k = ctx.k, oc = ctx.oc as any, id = ctx.feature.id;
    const end: EndType = p.endType || "blind";
    const op: Operation = p.operation || "new";
    if ((end === "blind" || end === "symmetric") && !(p.depth > 0)) throw ctx.fail("The depth must be more than zero.");
    if (end === "through" && (op === "new" || op === "add")) throw ctx.fail("Through all removes or intersects. To make material, use a depth or Up to face.");
    if (end === "upToFace" && (!p.face || !p.face.name)) throw ctx.fail("Pick the face to extrude up to.");
    if (end === "upToVertex" && !p.vertex) throw ctx.fail("Pick the vertex or point to extrude up to.");
    if (end === "upToBody" && !(p.upBody && p.upBody.length)) throw ctx.fail("Pick the part to extrude up to.");
    const second = two(p);
    const secondType: SecondEnd = p.secondType || "blind";
    if (second && secondType === "blind" && !(Number(p.secondDepth) > 0)) throw ctx.fail("The second depth must be more than zero.");
    if (second && secondType === "upToFace" && (!p.secondFace || !p.secondFace.name)) throw ctx.fail("Pick the face the second direction goes up to.");
    if (second && secondType === "upToVertex" && !p.secondVertex) throw ctx.fail("Pick the vertex or point the second direction goes up to.");
    if (p.thin && !(Number(p.thickness) > 0)) throw ctx.fail("The wall must be thicker than zero.");
    if (p.thin && p.thinSide === "two" && !(Number(p.thickness2) > 0)) throw ctx.fail("The outside wall must be thicker than zero.");
    if (p.draft && !(Math.abs(Number(p.draftAngle)) > 0 && Math.abs(Number(p.draftAngle)) <= 89)) throw ctx.fail("The draft angle must be between 0° and 89°.");
    const reachOf = thinReach(Number(p.thickness), p.thinSide || "inside", Number(p.thickness2));

    // the regions; with a thin wall the sketch's open curves are walls too (kernel/ops/thin.ts)
    const sketchId = profileSketch(p.profile);
    const wantsAll = !(p.profile && Array.isArray(p.profile.regions) && p.profile.regions.length);
    const strips: ProfileRegion[] = p.thin && sketchId && wantsAll ? openWallRegions(ctx, ctx.sketch(sketchId), reachOf) : [];
    let regions: ProfileRegion[];
    try { regions = resolveProfile(ctx, p.profile, "extrude").regions; } catch (e) { if (!strips.length) throw e; regions = []; }
    const isStrip = new Set(strips.map((r) => r.id));
    regions = [...regions, ...strips];

    const upFace = end === "upToFace" ? ctx.resolve(p.face as GeomRef) : null;
    if (upFace && upFace.kind !== "face") throw ctx.fail("Up to face needs a face.");
    const secondFace = second && secondType === "upToFace" ? ctx.resolve(p.secondFace as GeomRef) : null;
    if (secondFace && secondFace.kind !== "face") throw ctx.fail("Up to face needs a face.");
    const upVertex = end === "upToVertex" ? pointOf(ctx, p.vertex, "vertex to extrude up to") : null;
    const secondVertex = second && secondType === "upToVertex" ? pointOf(ctx, p.secondVertex, "vertex the second direction goes up to") : null;
    const upBodies = end === "upToBody" ? (p.upBody || []).map((b) => { const body = ctx.body(b); if (!body) throw ctx.fail("The part to extrude up to is gone. Edit the feature and pick it again."); return body; }) : [];
    const endOffset = end === "upToFace" || end === "upToVertex" || end === "upToBody" ? Number(p.endOffset) || 0 : 0;
    const along: Vec3 | null = p.directionType === "along" ? normalize(axisOf(ctx, p.direction, "direction to extrude along").dir) : null;
    const startPlane = p.startType === "face" ? planeOf(ctx, p.startFace, "face or plane to start from") : null;
    const startOffset = p.startType === "offset" ? Number(p.startOffset) || 0 : 0;

    const tools: Tool[] = [];
    const solids = ctx.bodies().map((b) => b.shape);
    /** a shape moved along a vector, its faces all called `name`: what a trim against a moved part cuts with */
    const shifted = (shape: Shape, by: Vec3, name: string): { shape: Shape; topo: { faces: NamedShape[] } } => {
      const moved: Shape = ctx.own(ctx.own(new oc.BRepBuilderAPI_Transform(shape, trsfOf(k, { translate: by }, ctx.own), true, false)).Shape());
      return { shape: moved, topo: { faces: k.sub(moved, "face").map((f) => ({ name, shape: f })) } };
    };
    for (const region of regions) {
      // a sketch goes along its normal; a face out of its solid to make material and into it to take it away
      const into = !!region.from && (op === "remove" || op === "intersect");
      let base: Vec3 = region.frame.normal;
      if (along) {
        const side = dot(along, region.frame.normal);
        if (Math.abs(side) < 1e-6) throw ctx.fail("The direction lies in the profile's plane. Pick an edge or axis that leaves the plane.");
        base = side < 0 ? scale(along, -1) : along;
      }
      const n: Vec3 = scale(base, (p.flip && end !== "symmetric" ? -1 : 1) * (into ? -1 : 1));
      const centre = k.centre(region.face, "face");
      // where it starts along n, from the profile's plane: an offset, or the distance to the start plane
      let a0 = startOffset, spread = 0;
      const tilted = !!startPlane && Math.abs(Math.abs(dot(startPlane.normal, n)) - 1) > 1e-9;
      if (startPlane) {
        const slope = dot(startPlane.normal, n);
        if (Math.abs(slope) < 1e-6) throw ctx.fail("The face to start from is parallel to the extrusion's direction. Pick a face the extrusion crosses.");
        const reach = (q: Vec3) => dot(sub(startPlane.origin, q), startPlane.normal) / slope;
        const all = [centre, ...region.outline].map(reach);
        a0 = Math.min(...all); spread = Math.max(...all) - a0;
      }
      const startPt = add(centre, scale(n, startPlane ? dot(sub(startPlane.origin, centre), startPlane.normal) / dot(startPlane.normal, n) : a0));
      // the depth can be dragged: an arrow at the middle of the first region, where the extrusion ends
      if (region === regions[0] && (end === "blind" || end === "symmetric")) ctx.handle({ key: "depth", value: Number(p.depth), origin: startPt, dir: n, scale: end === "symmetric" ? 2 : 1, ...(end === "blind" ? { flip: "flip" } : {}) });
      const far = reachPast(k, solids, region.frame.origin) + Math.abs(a0) + spread;
      // how far forward (along n) and back the extrusion reaches before any trimming
      const blindEnd = end === "blind" || end === "symmetric";
      const fwd = (end === "blind" ? p.depth : end === "symmetric" ? p.depth / 2 : far) + (tilted && blindEnd ? spread : 0);
      const back = end === "symmetric" ? p.depth / 2 : second ? (secondType === "blind" ? Number(p.secondDepth) : far) : 0;
      const prism = (by: Vec3): NamedResult => {
        const solid = k.prism(region.face, by, id, region.id, region.edges, ctx.own);
        return p.thin && !isStrip.has(region.id) ? thinOf(ctx, solid, reachOf) : solid;
      };
      // the neutral plane is the sketch (or the face); a positive angle narrows the extrusion away from it
      const drafted = (t: NamedResult, pull: Vec3): NamedResult => {
        const named = k.namedFaces(t.shape, t.names, id);
        const sides = named.filter((f) => !f.name.startsWith(`${id}:start:`) && !f.name.startsWith(`${id}:end:`)).map((f) => f.shape);
        return draftFaces(k, t.shape, named, sides, pull, Number(p.draftAngle), { origin: region.frame.origin, normal: region.frame.normal }, id, ctx.own);
      };
      let t: NamedResult;
      if (p.draft && back) {
        // both sides of the sketch taper away from it: each half is made and drafted on its own, then joined.
        // The half behind the sketch ends in the start cap, as the undrafted extrusion does.
        const ahead = drafted(prism(scale(n, fwd)), n);
        const behind = drafted(prism(scale(n, -back)), scale(n, -1));
        const endTag = `${id}:end:`, flipped = (nm: string | null) => (nm && nm.startsWith(endTag) ? `${id}:start:${nm.slice(endTag.length)}` : nm);
        const r = k.boolean("fuse", { shape: ahead.shape, faces: k.namedFaces(ahead.shape, ahead.names, id) },
          { shape: behind.shape, faces: k.namedFaces(behind.shape, behind.names, id).map((f) => ({ name: flipped(f.name)!, shape: f.shape })) }, id, ctx.own);
        const joined = k.solids(r.shape);
        if (joined.length !== 1) throw ctx.fail("The two drafted halves of the extrusion could not be joined. Try a smaller draft angle.");
        t = { shape: joined[0], names: r.names };
        if (a0) t = moveNamed(k, t.shape, t.names, { translate: scale(n, a0) }, ctx.own);
      } else {
        t = prism(scale(n, fwd + back));
        if (p.draft) { t = drafted(t, n); if (a0 - back) t = moveNamed(k, t.shape, t.names, { translate: scale(n, a0 - back) }, ctx.own); }
        else if (a0 - back) t = moveNamed(k, t.shape, t.names, { translate: scale(n, a0 - back) }, ctx.own);
      }
      const endName = `${id}:end:${region.id}`, startName = `${id}:start:${region.id}`;
      const size = far * 2 + 10;
      // a start face that is not square to the direction: the extrusion begins on it, and a depth ends parallel to it
      if (startPlane && tilted) {
        const inside = add(startPt, scale(n, 1e-3 + (blindEnd ? Math.min(Number(p.depth) / 2, 1) : 1)));
        if (!back) t = trimAtPlane(ctx, t, { origin: startPt, normal: startPlane.normal }, inside, startName, size);
        if (end === "blind") t = trimAtPlane(ctx, t, { origin: add(startPt, scale(n, Number(p.depth))), normal: startPlane.normal }, startPt, endName, size);
      }
      // where the extrusion begins, for the trims that keep what touches it
      const startFace: Shape = a0 || tilted ? ctx.own(ctx.own(new oc.BRepBuilderAPI_MakeVertex(ctx.own(k.pnt(add(startPt, scale(n, 1e-6)))))).Vertex()) : region.face;
      let pieces: NamedResult[];
      if (end === "upToFace" && upFace) {
        const frame = k.faceFrame(upFace.shape as any);
        if (frame) pieces = [trimAtPlane(ctx, t, { origin: add(frame.origin, scale(n, endOffset)), normal: frame.normal }, startPt, endName, size)];
        else pieces = trimAtBodies(ctx, t, [endOffset ? shifted(upFace.body.shape, scale(n, endOffset), endName) : upFace.body], op === "remove" && !endOffset, startFace, endName);
      } else if (end === "upToVertex" && upVertex) {
        pieces = [trimAtPlane(ctx, t, { origin: add(upVertex, scale(n, endOffset)), normal: n }, startPt, endName, size)];
      } else if (end === "upToBody") {
        const stops = upBodies.map((b) => (endOffset ? shifted(b.shape, scale(n, endOffset), endName) : b));
        try { pieces = trimAtBodies(ctx, t, stops, false, startFace, endName); }
        catch (e) { try { pieces = trimAtBodies(ctx, t, stops, true, startFace, endName); } catch { throw e; } }
      } else if (end === "upToNext") {
        // adding, the extrusion stops at whatever body is in its way, in the merge scope or not (the scope
        // only says which bodies it is then joined to); removing, it runs to the end of the material it cuts
        const others = op === "remove" || op === "intersect" ? scoped(ctx, p.targets) : ctx.bodies();
        pieces = trimAtBodies(ctx, t, others, op === "remove" || op === "intersect", startFace, endName);
      } else pieces = [t];
      // the second direction's own end: the far end behind the start is trimmed the same ways, as the start cap
      if (second && secondType !== "blind" && secondType !== "through") {
        pieces = pieces.flatMap((piece): NamedResult[] => {
          if (secondType === "upToFace" && secondFace) {
            const frame = k.faceFrame(secondFace.shape as any);
            if (frame) return [trimAtPlane(ctx, piece, { origin: frame.origin, normal: frame.normal }, startPt, startName, size)];
            return trimAtBodies(ctx, piece, [secondFace.body], op === "remove", startFace, startName);
          }
          if (secondType === "upToVertex" && secondVertex) return [trimAtPlane(ctx, piece, { origin: secondVertex, normal: n }, startPt, startName, size)];
          const others = op === "remove" || op === "intersect" ? scoped(ctx, p.targets) : ctx.bodies();
          return trimAtBodies(ctx, piece, others, op === "remove" || op === "intersect", startFace, startName);
        });
      }
      for (const piece of pieces) tools.push({ ...piece, suffix: region.id });
    }
    combine(ctx, tools, op, p.targets);
  },
});
