// aimed.ts — what a picked thing of the model says about WHERE: a point of it and, when it has one, a direction.
//
//   a round hole, a pin, the rim of either, a cone or a round fillet about them    "axis": its centre and its axis
//   a flat face, a plane                                                           "face": its middle and its normal
//   a straight edge, a sketch line, a reference axis                               "edge": its middle and the way it runs
//   a vertex, a point, anything else                                               "point": just the point
//
// Moving a board part to something of the model (boardmove/) and a part that follows it (boardlink/solve.ts) both
// read their target through here, so what the dialog showed is what the part stays on.
import { DEFAULT_PLANES, add, cross, length, normalize, scale, sub, toWorld, type Vec3 } from "../../core/geometry";
import type { RefTarget } from "../../features/_refs";
import type { Aimed } from "../../boardmove/place";
import { measureEntity } from "../../services/_measure-kernel";
import { pointOf } from "../../sketch/format";
import type { ServiceContext } from "../service";
import type { ModelState, Shape } from "../types";

const mid = (a: Vec3, b: Vec3): Vec3 => scale(add(a, b), 0.5);

/** The named face, edge or vertex: in its own body first, then in any (a body merged into another keeps its names). */
function find(state: ModelState, ref: { kind: "face" | "edge" | "vertex"; body: string; name: string }): Shape | null {
  const own = state.bodies.find((b) => b.id === ref.body);
  for (const b of own ? [own, ...state.bodies.filter((x) => x !== own)] : state.bodies) {
    const list = ref.kind === "face" ? b.topo.faces : ref.kind === "edge" ? b.topo.edges : b.topo.vertices;
    const hit = list.find((x) => x.name === ref.name);
    if (hit) return hit.shape;
  }
  return null;
}

/** A face that is round about an axis but no cylinder (a countersink, a rounded rim): the axis its round edges share. */
function roundAbout(ctx: ServiceContext, face: Shape): { at: Vec3; way: Vec3 } | null {
  let at: Vec3 | null = null, way: Vec3 | null = null, far = 0, last: Vec3 | null = null;
  for (const e of ctx.k.sub(face, "edge")) {
    const c = measureEntity(ctx.k, e, "edge");
    if (c.curve !== "circle" || !c.center || !c.axis) continue;
    if (!at || !way) { at = c.center; way = c.axis; last = c.center; continue; }
    const d = sub(c.center, at);
    if (length(cross(c.axis, way)) > 1e-6 || length(cross(d, way)) > 1e-6) return null;   // a fillet along a straight edge: two arcs side by side
    if (length(d) > far) { far = length(d); last = c.center; }
  }
  return at && way && last ? { at: mid(at, last), way } : null;
}

/** What `target` says.  Throws (`ctx.fail`) with a sentence when it is not in the model as it is built now. */
export function aimedAt(ctx: ServiceContext, target: RefTarget): Aimed {
  const { state } = ctx;
  if (target.kind === "plane") {
    const p = DEFAULT_PLANES[target.plane];
    if (!p) throw ctx.fail("That plane is not one of Top, Front or Right.");
    return { kind: "face", at: p.frame.origin, way: p.frame.normal };
  }
  if (target.kind === "datum") {
    const d = state.datums?.[target.feature];
    if (!d) throw ctx.fail("The reference geometry is missing, suppressed or failed.");
    if (d.kind === "point" && d.at) return { kind: "point", at: d.at, way: null };
    if (d.kind === "axis" && d.origin && d.dir) return { kind: "edge", at: d.origin, way: normalize(d.dir) };
    if (d.kind === "plane" && d.frame) return { kind: "face", at: d.centre || d.frame.origin, way: d.frame.normal };
    throw ctx.fail("Pick a point, an axis or a plane: a curve has no one place to line up with.");
  }
  if (target.kind === "sketch") {
    const sk = state.sketches[target.feature], e = sk?.data.entities[target.entity];
    if (!sk || !e) throw ctx.fail("The sketch curve is missing: its sketch was edited, suppressed or is not built.");
    const at = (id: string): Vec3 => { const p = pointOf(sk.data, id); if (!p) throw ctx.fail("The sketch curve has no place yet."); return toWorld(sk.frame, p); };
    if (e.type === "point") return { kind: "point", at: at(target.entity), way: null };
    if (e.type === "line") { const a = at(e.a), b = at(e.b); return length(sub(b, a)) > 1e-9 ? { kind: "edge", at: mid(a, b), way: normalize(sub(b, a)) } : { kind: "point", at: a, way: null }; }
    if (e.type === "circle" || e.type === "arc" || e.type === "ellipse" || e.type === "ellipticalArc") return { kind: "axis", at: at(e.center), way: sk.frame.normal };
    throw ctx.fail("Pick a line, a circle, an arc or a point of the sketch.");
  }
  const shape = find(state, target as { kind: "face" | "edge" | "vertex"; body: string; name: string });
  if (!shape) throw ctx.fail(`The ${target.kind} is no longer in the model.`);
  const i = measureEntity(ctx.k, shape, target.kind);
  if (i.kind === "vertex") return { kind: "point", at: i.point!, way: null };
  if (i.kind === "edge") {
    if (i.curve === "circle" && i.center && i.axis) return { kind: "axis", at: i.center, way: i.axis };
    if (i.curve === "line" && i.start && i.end && i.direction) return { kind: "edge", at: mid(i.start, i.end), way: i.direction };
    return { kind: "point", at: i.centroid, way: null };
  }
  if (i.surface === "plane" && i.normal) return { kind: "face", at: i.centroid, way: i.normal };
  if (i.surface === "cylinder" && i.center && i.axis) return { kind: "axis", at: i.center, way: i.axis };
  if (i.surface === "sphere" && i.center) return { kind: "point", at: i.center, way: null };
  const round = roundAbout(ctx, shape);
  if (round) return { kind: "axis", at: round.at, way: round.way };
  return { kind: "point", at: i.centroid, way: null };
}

/**
 * The same direction whichever way the kernel happened to turn the shape it came from: a part that keeps its
 * distance along it must not jump to the other side when the model is rebuilt.  (A face's normal is outward and
 * needs none of this.)
 */
export function steady(way: Vec3): Vec3 {
  let i = 0;
  for (let a = 1; a < 3; a++) if (Math.abs(way[a]) > Math.abs(way[i]) + 1e-9) i = a;
  return way[i] < 0 ? scale(way, -1) : way;
}
