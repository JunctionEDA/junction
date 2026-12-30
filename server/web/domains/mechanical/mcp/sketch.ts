// sketch.ts — the sketch shapes an AI assistant draws with, beyond the plain ones of model.ts: slots, centre and
// rounded rectangles, arcs, circles given by points or by what they touch, open paths and points; the constraints
// and dimensions that make a shape hold its size when a person later drags it; constraints given by hand; and what
// the sketch then is (how many closed regions it encloses, whether it is fully defined, what conflicts).
//
// The document stores solved coordinates (CONTRACT.md "The sketch"), so the entities written here are already
// where the constraints want them: the solver (sketch/solver, PlaneGCS) is run to check that and to count the
// freedoms left, never to find the shape.  Without a solver the shapes are written all the same and the report
// leaves the freedoms out.
import type { JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { SketchConstraint, SketchData, SketchEntity, SketchRef } from "../sketch/format";
import { readDxf } from "../sketch/import-dxf";
import { DRAWING_UNIT_MM, placeShapes, sketchEntities, type DrawingUnit } from "../sketch/import-shapes";
import { readSvg } from "../sketch/import-svg";
import { findRegions } from "../sketch/planar";
import { ORIGIN, constraintText, dist, measure, mid, pointsOf, resolveEntity } from "../sketch/refs";
import type { SketchSolver } from "../sketch/solver/solve";
import type { Vec2 } from "../core/geometry";
import { nearestOn } from "../sketch/infer";
import { Draft } from "../sketch/model";
import { chamfer, cornerSides, extend, fillet, mirror, offset, slotAround, split, trim } from "../sketch/ops";
import { circularPattern, editPattern, isPattern, linearPattern } from "../sketch/pattern";
import { circumcentre } from "../sketch/shapes";
import { fixedPair, isTouchable, touchingThree, touchingTwo, touchingTwoOfRadius, type Touchable, type TouchingCircle } from "../sketch/tangent-circles";
import { transformEntities } from "../sketch/transform";

const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const xy = (v: unknown): Vec2 | null => (Array.isArray(v) && v.length === 2 && num(v[0]) && num(v[1]) ? [v[0], v[1]] : null);
/** A number as a message says it. */
const short = (v: number): string => String(Math.round(v * 1000) / 1000 + 0);

/** The page of cad_reference topic "sketch-shapes": every shape, one to a line. */
export const SKETCH_SHAPES_PAGE = `# Sketch shapes

What shapes: [...] takes in a sketch edit (cad_edit_features op "add" or "set" on a sketch) and in the "add" sketch
tool. Millimetres in the sketch plane, degrees counter-clockwise from x. Numbers only: a size that follows a
variable is a dimension (constraints). Any shape takes construction: true (drawn, encloses nothing).

Lines and rectangles
- { type: "line", x1, y1, x2, y2 }
- { type: "polyline", points: [[x, y], ...], closed? }: an open path unless closed.
- { type: "polygon", points: [[x, y], ...] }: closed.
- { type: "rectangle", x1, y1, x2, y2 }: two opposite corners.
- { type: "center_rectangle", cx, cy, width, height }
- { type: "rounded_rectangle", x1, y1, x2, y2, radius }
- { type: "regular_polygon", cx, cy, r, sides, circumscribed? }: r to the corners, or to the sides when circumscribed.

Circles and arcs
- { type: "circle", cx, cy, r }
- { type: "circle", through: [[x, y], [x, y]] }: the two ends of a diameter; with three points, the circle through them.
- { type: "circle", tangent: [ids], r?, near?: [x, y] }: touches two curves (give r) or three, and is kept tangent to
  them by constraints. ids: lines, circles and arcs of the shapes before it, or of the sketch (tool "add"). near is
  about where its centre is, for when more than one circle fits.
- { type: "arc", cx, cy, r, start, end }: from angle start to end.
- { type: "arc", through: [[x, y], [x, y], [x, y]] }: start, a point on it, end.
- { type: "ellipse", cx, cy, rx, ry, angle? }

Slots
- { type: "slot", x1, y1, x2, y2, width, overall? }: the centres of its two ends, or with overall: true its far ends.
- { type: "arc_slot", cx, cy, r, start, end, width }: along an arc of radius r.
- { type: "arc_slot", through: [[x, y], [x, y], [x, y]], width }: its start, a point on its centre line, its end.
With define: true a slot is held by its width and its length (overall, when it was given so).

Curves
- { type: "spline", points, closed? }: through the points. { type: "bezier", points }: control points.
- { type: "conic", x1, y1, ax, ay, x2, y2, rho? }: ax, ay is where the end tangents meet; rho 0 to 1, 0.5 a parabola.

Points, text, files, pictures
- { type: "point", x, y }: a hole position.
- { type: "text", x, y, height, text, bold?, italic? }: x, y the start of the baseline, height a capital's.
- { type: "dxf" | "svg", content, unit?, scale?, anchor?, x?, y? }: a drawing file's text as lines, arcs, circles and
  curves; unit mm, cm, m, in or px, the file's own when left out; anchor "corner" or "center" puts that of the
  drawing on x, y.
- { type: "image", x, y, width? | height?, content }: content a PNG as base64 or a data: URL; its lower-left corner at
  x, y; a size left out follows the picture. What lithophane and halftone read.
`;
export const SHAPE_TYPES = ["rectangle", "center_rectangle", "rounded_rectangle", "circle", "slot", "polygon", "polyline", "regular_polygon", "line", "arc", "ellipse", "spline", "bezier", "text", "point", "dxf", "svg", "arc_slot", "conic", "image"];

/** The constraint types the sketcher knows (CONTRACT.md); a dimension has a value. */
export const CONSTRAINT_TYPES = ["coincident", "horizontal", "vertical", "parallel", "perpendicular", "tangent", "equal", "midpoint", "concentric", "collinear", "symmetric", "fix", "normal", "curvature", "quadrant", "pierce", "distance", "radius", "diameter", "angle", "arclength"];
const DIMENSIONS = ["distance", "radius", "diameter", "angle", "arclength"];

export interface ShapeIds extends JsonObject {
  shape: number; type: string; points: string[]; curves: string[];
  /** the constraints a shape brings with it: a circle given by what it touches stays tangent to it */
  constraints?: string[];
  /** the curves a circle was given by */
  touches?: string[];
  /** a slot given by its far ends: its length is the overall one */
  overall?: boolean;
}
export interface Builder {
  entities: { [id: string]: SketchEntity };
  constraints: { [id: string]: SketchConstraint };
  shapes: ShapeIds[];
  problems: string[];
}

/** Draw a shape of this file; false for a type that is not one of them (model.ts draws the plain ones itself). */
export function extraShape(s: JsonObject, where: string, id: (prefix: string) => string, out: { [id: string]: SketchEntity }, problems: string[]): boolean {
  const point = (x: number, y: number): string => { const i = id("p"); out[i] = { type: "point", x: round(x), y: round(y) }; return i; };
  const type = s.type;
  if (type === "center_rectangle") {
    if (![s.cx, s.cy, s.width, s.height].every(num) || !((s.width as number) > 0) || !((s.height as number) > 0)) { problems.push(`${where}: a center_rectangle needs cx, cy, and width and height above zero`); return true; }
    const [cx, cy, w, h] = [s.cx, s.cy, s.width, s.height] as number[];
    const pts = [point(cx - w / 2, cy - h / 2), point(cx + w / 2, cy - h / 2), point(cx + w / 2, cy + h / 2), point(cx - w / 2, cy + h / 2)];
    for (let i = 0; i < 4; i++) out[id("l")] = { type: "line", a: pts[i], b: pts[(i + 1) % 4] };
    return true;
  }
  if (type === "rounded_rectangle") {
    if (![s.x1, s.y1, s.x2, s.y2, s.radius].every(num)) { problems.push(`${where}: a rounded_rectangle needs x1, y1, x2, y2 and radius`); return true; }
    const x1 = Math.min(s.x1 as number, s.x2 as number), x2 = Math.max(s.x1 as number, s.x2 as number), y1 = Math.min(s.y1 as number, s.y2 as number), y2 = Math.max(s.y1 as number, s.y2 as number), r = s.radius as number;
    if (!(r > 0) || 2 * r >= Math.min(x2 - x1, y2 - y1)) { problems.push(`${where}: the radius must be above zero and less than half the shorter side (${Math.min(x2 - x1, y2 - y1) / 2})`); return true; }
    // counter-clockwise from the bottom edge; each corner arc runs counter-clockwise from start to end
    const b1 = point(x1 + r, y1), b2 = point(x2 - r, y1), r1 = point(x2, y1 + r), r2 = point(x2, y2 - r), t1 = point(x2 - r, y2), t2 = point(x1 + r, y2), l1 = point(x1, y2 - r), l2 = point(x1, y1 + r);
    const cbr = point(x2 - r, y1 + r), ctr = point(x2 - r, y2 - r), ctl = point(x1 + r, y2 - r), cbl = point(x1 + r, y1 + r);
    out[id("l")] = { type: "line", a: b1, b: b2 }; out[id("a")] = { type: "arc", center: cbr, start: b2, end: r1 };
    out[id("l")] = { type: "line", a: r1, b: r2 }; out[id("a")] = { type: "arc", center: ctr, start: r2, end: t1 };
    out[id("l")] = { type: "line", a: t1, b: t2 }; out[id("a")] = { type: "arc", center: ctl, start: t2, end: l1 };
    out[id("l")] = { type: "line", a: l1, b: l2 }; out[id("a")] = { type: "arc", center: cbl, start: l2, end: b1 };
    return true;
  }
  if (type === "slot") {
    if (![s.x1, s.y1, s.x2, s.y2, s.width].every(num) || !((s.width as number) > 0)) { problems.push(`${where}: a slot needs x1, y1, x2, y2 (the centres of its two ends, or with overall: true its far ends) and width above zero`); return true; }
    let [x1, y1, x2, y2] = [s.x1, s.y1, s.x2, s.y2] as number[];
    const r = (s.width as number) / 2, l = Math.hypot(x2 - x1, y2 - y1);
    if (l < 1e-9) { problems.push(`${where}: the two ends of the slot are the same point; draw a circle instead`); return true; }
    const nx = -(y2 - y1) / l, ny = (x2 - x1) / l;
    if (s.overall === true) {
      if (2 * r > l - 1e-9) { problems.push(`${where}: a slot is longer than it is wide: its far ends are ${short(l)} apart, so the width has to be less than that`); return true; }
      [x1, y1, x2, y2] = [x1 + ny * r, y1 - nx * r, x2 - ny * r, y2 + nx * r];   // the centres are half the width in from the far ends
    }
    const c1 = point(x1, y1), c2 = point(x2, y2);
    const a = point(x1 - nx * r, y1 - ny * r), b = point(x2 - nx * r, y2 - ny * r), c = point(x2 + nx * r, y2 + ny * r), d = point(x1 + nx * r, y1 + ny * r);
    out[id("l")] = { type: "line", a, b }; out[id("a")] = { type: "arc", center: c2, start: b, end: c };
    out[id("l")] = { type: "line", a: c, b: d }; out[id("a")] = { type: "arc", center: c1, start: d, end: a };
    return true;
  }
  if (type === "arc" && Array.isArray(s.through)) {
    const k = arcThrough(s.through, `${where}: an arc through points`, `${where}: the three points of the arc are in one line`, problems); if (!k) return true;
    const pa = point(k.a[0], k.a[1]), pb = point(k.b[0], k.b[1]);
    out[id("a")] = { type: "arc", center: point(k.c[0], k.c[1]), start: k.ccw ? pa : pb, end: k.ccw ? pb : pa };
    return true;
  }
  if (type === "arc_slot") {
    let [cx, cy, r, a0, a1] = [0, 0, 0, 0, 0];
    if (s.through !== undefined) {
      const k = arcThrough(s.through, `${where}: an arc_slot through points`, `${where}: the three points of the slot are in one line: draw a slot instead`, problems); if (!k) return true;
      [[cx, cy], r] = [k.c, dist(k.c, k.a)];
      [a0, a1] = (k.ccw ? [k.a, k.b] : [k.b, k.a]).map((p) => Math.atan2(p[1] - cy, p[0] - cx));
    } else {
      if (![s.cx, s.cy, s.r, s.start, s.end].every(num) || !((s.r as number) > 0)) { problems.push(`${where}: an arc_slot needs cx, cy, r (of its centre line), start and end angles in degrees (counter-clockwise), or through: [its start, a point on its centre line, its end], and a width`); return true; }
      [cx, cy, r, a0, a1] = [s.cx, s.cy, s.r, ((s.start as number) * Math.PI) / 180, ((s.end as number) * Math.PI) / 180] as number[];
    }
    if (!num(s.width) || !(s.width > 0) || !(s.width < 2 * r)) { problems.push(`${where}: an arc_slot needs a width above zero and less than twice the radius of its centre line (${short(2 * r)})`); return true; }
    const h = s.width / 2, turn = (((a1 - a0) % TAU) + TAU) % TAU;
    if (turn < 1e-9 || turn > TAU - 1e-9) { problems.push(`${where}: the two ends of the arc_slot are the same point; for a ring draw two circles on one centre`); return true; }
    if (turn > Math.PI && 2 * r * Math.sin(turn / 2) < s.width + 1e-9) { problems.push(`${where}: the two ends of the arc_slot run into each other: make it narrower, or end it sooner`); return true; }
    const at = (rad: number, t: number) => point(cx + rad * Math.cos(t), cy + rad * Math.sin(t));
    const c = point(cx, cy), es = at(r, a0), ee = at(r, a1), is = at(r - h, a0), ie = at(r - h, a1), os = at(r + h, a0), oe = at(r + h, a1);
    out[id("a")] = { type: "arc", center: c, start: os, end: oe }; out[id("a")] = { type: "arc", center: ee, start: oe, end: ie };
    out[id("a")] = { type: "arc", center: c, start: is, end: ie }; out[id("a")] = { type: "arc", center: es, start: is, end: os };
    return true;
  }
  if (type === "conic") {
    if (![s.x1, s.y1, s.ax, s.ay, s.x2, s.y2].every(num) || (s.rho !== undefined && !(num(s.rho) && s.rho > 0 && s.rho < 1))) { problems.push(`${where}: a conic needs x1, y1 (start), ax, ay (where its end tangents meet), x2, y2 (end) and rho between 0 and 1 (0.5 when left out)`); return true; }
    out[id("k")] = { type: "conic", start: point(s.x1 as number, s.y1 as number), apex: point(s.ax as number, s.ay as number), end: point(s.x2 as number, s.y2 as number), rho: num(s.rho) ? s.rho : 0.5 };
    return true;
  }
  if (type === "arc") {
    if (![s.cx, s.cy, s.r, s.start, s.end].every(num) || !((s.r as number) > 0)) { problems.push(`${where}: an arc needs cx, cy, a radius r above zero, and start and end angles in degrees (counter-clockwise from start to end)`); return true; }
    const [cx, cy, r] = [s.cx, s.cy, s.r] as number[], a0 = ((s.start as number) * Math.PI) / 180, a1 = ((s.end as number) * Math.PI) / 180;
    out[id("a")] = { type: "arc", center: point(cx, cy), start: point(cx + r * Math.cos(a0), cy + r * Math.sin(a0)), end: point(cx + r * Math.cos(a1), cy + r * Math.sin(a1)) };
    return true;
  }
  if (type === "polyline") {
    const pts = s.points;
    if (!Array.isArray(pts) || pts.length < 2 || !pts.every((p) => Array.isArray(p) && p.length === 2 && num(p[0]) && num(p[1]))) { problems.push(`${where}: a polyline needs points: [[x, y], ...] with at least two`); return true; }
    const ids = (pts as number[][]).map((p) => point(p[0], p[1]));
    for (let i = 0; i + 1 < ids.length; i++) out[id("l")] = { type: "line", a: ids[i], b: ids[i + 1] };
    if (s.closed && ids.length >= 3) out[id("l")] = { type: "line", a: ids[ids.length - 1], b: ids[0] };
    return true;
  }
  if (type === "dxf" || type === "svg") {
    // a drawing file's text, read into lines, arcs, circles, ellipses and curves (sketch/import-*.ts)
    if (typeof s.content !== "string" || !s.content.trim()) { problems.push(`${where}: a ${type} shape needs content (the file's text); unit ("mm", "cm", "m", "in", "px"), scale, anchor ("file", "corner", "center") and x, y are optional`); return true; }
    try {
      const drawing = type === "dxf" ? readDxf(s.content) : readSvg(s.content);
      const unit = typeof s.unit === "string" && s.unit in DRAWING_UNIT_MM ? DRAWING_UNIT_MM[s.unit as DrawingUnit] : drawing.unitMm || 1;
      const anchor = s.anchor === "corner" || s.anchor === "center" ? s.anchor : "file";
      const placed = placeShapes(drawing.shapes, { unitMm: unit, scale: num(s.scale) && (s.scale as number) > 0 ? (s.scale as number) : 1, anchor, x: num(s.x) ? (s.x as number) : 0, y: num(s.y) ? (s.y as number) : 0 });
      const made = sketchEntities(placed, id);
      if (!made.curves.length && !made.points.length) { problems.push(`${where}: the ${type} has nothing with a size in it`); return true; }
      Object.assign(out, made.entities);
    } catch (e) { problems.push(`${where}: ${e instanceof Error ? e.message : String(e)}`); }
    return true;
  }
  if (type === "image") {
    // a picture in the sketch, as the sketcher's Image tool stores it: what the lithophane and halftone read.
    // Only PNG: the MCP host rebuilds the model in node, which has no decoder for other formats, and a PNG's
    // pixel size is in its header, so the aspect is known without unpacking it.
    const given = typeof s.content === "string" ? s.content.trim() : "";
    if (!given || ![s.x, s.y].every(num)) { problems.push(`${where}: an image needs x, y (its lower-left corner) and content (a PNG as base64, or a data:image/png;base64 URL); width or height in mm, the other follows the picture`); return true; }
    const src = given.startsWith("data:") ? given : `data:image/png;base64,${given.replace(/\s+/g, "")}`;
    if (src.length > 8 * 1024 * 1024) { problems.push(`${where}: the picture is too large (over 8 MB as base64)`); return true; }
    const m = /^data:[^;,]*;base64,([A-Za-z0-9+/=\s]+)$/s.exec(src);
    let px: { w: number; h: number } | null = null;
    try {
      const head = m ? atob(m[1].replace(/\s+/g, "").slice(0, 48)) : "";
      if (head.length >= 24 && [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => head.charCodeAt(i) === v)) {
        const u32 = (o: number) => ((head.charCodeAt(o) << 24) | (head.charCodeAt(o + 1) << 16) | (head.charCodeAt(o + 2) << 8) | head.charCodeAt(o + 3)) >>> 0;
        px = { w: u32(16), h: u32(20) };
      }
    } catch (e) { /* not base64: refused below */ }
    if (!px || !(px.w > 0) || !(px.h > 0)) { problems.push(`${where}: content must be a PNG (base64, or a data:image/png;base64 URL). Another format can be placed with the sketch's Image tool in the editor.`); return true; }
    const w0 = num(s.width) && (s.width as number) > 0 ? (s.width as number) : null, h0 = num(s.height) && (s.height as number) > 0 ? (s.height as number) : null;
    const w = w0 !== null ? w0 : h0 !== null ? (h0 * px.w) / px.h : 60;
    const h = h0 !== null ? h0 : (w * px.h) / px.w;
    out[id("i")] = { type: "image", a: point(s.x as number, s.y as number), b: point((s.x as number) + w, (s.y as number) + h), src, construction: true };
    return true;
  }
  if (type === "point") {
    if (![s.x, s.y].every(num)) { problems.push(`${where}: a point needs x and y`); return true; }
    point(s.x as number, s.y as number);
    return true;
  }
  return false;
}

const round = (v: number): number => { const r = Math.round(v * 1e9) / 1e9; return Object.is(r, -0) ? 0 : r; };
const TAU = Math.PI * 2;

/** The arc from the first of three points through the second to the third.  `ccw`: it runs counter-clockwise that way, as arcs are stored. */
function arcThrough(given: unknown, what: string, straight: string, problems: string[]): { c: Vec2; a: Vec2; b: Vec2; ccw: boolean } | null {
  const t = Array.isArray(given) ? given.map(xy) : [];
  if (t.length !== 3 || t.some((p) => !p)) { problems.push(`${what} needs through: [[x, y], [x, y], [x, y]] (its start, a point on it, its end)`); return null; }
  const [a, m, b] = t as Vec2[], turn = (m[0] - a[0]) * (b[1] - a[1]) - (m[1] - a[1]) * (b[0] - a[0]), c = circumcentre(a, m, b);
  if (!c || Math.abs(turn) < 5e-10) { problems.push(straight); return null; }
  return { c, a, b, ccw: turn > 0 };
}

/**
 * A circle given another way than by its centre and radius: `through` the two ends of a diameter or three points on
 * it, or `tangent` to two curves with a radius `r`, or to three.  `entities` is the sketch so far.  Where several
 * circles fit, the one whose centre is nearest `near` is meant; without it the one that touches the curves where they
 * are drawn, if there is only one, and otherwise the problem lists them.
 */
export function givenCircle(s: JsonObject, where: string, entities: { [id: string]: SketchEntity }, problems: string[]): { c: Vec2; r: number; touches?: string[] } | null {
  const bad = (text: string): null => { problems.push(`${where}: ${text}`); return null; };
  if (s.cx !== undefined || s.cy !== undefined || (s.through !== undefined && s.tangent !== undefined)) return bad("give a circle by cx, cy and r, or by through, or by tangent, not by two of them");
  if (s.through !== undefined) {
    const t = Array.isArray(s.through) ? s.through.map(xy) : [];
    if ((t.length !== 2 && t.length !== 3) || t.some((p) => !p)) return bad("a circle through points needs through: [[x, y], [x, y]] (the two ends of a diameter) or three points on it");
    if (s.r !== undefined) return bad("the points a circle passes through set its size: leave r out");
    const [a, b, m] = t as Vec2[], c = m ? circumcentre(a, b, m) : mid(a, b);
    return !c ? bad("no circle passes through those three points: they are in one line, or two of them are the same") : dist(a, b) < 1e-9 ? bad("the two ends of the diameter are the same point") : { c, r: dist(c, a) };
  }

  const ids = s.tangent, near = xy(s.near), { r } = s;
  if (!Array.isArray(ids) || (ids.length !== 2 && ids.length !== 3) || !ids.every((x): x is string => typeof x === "string")) return bad("tangent is a list of two or three ids of lines, circles or arcs: of the sketch, or of the shapes before this one");
  if (s.near !== undefined && !near) return bad("near is [x, y], about where the centre of the circle is");
  if (r !== undefined && !(num(r) && r > 0)) return bad("r is a radius above zero");
  const data: SketchData = { version: 1, entities, constraints: {} }, curves: Touchable[] = [];
  for (const [i, id] of ids.entries()) {
    const e = entities[id], k = e ? resolveEntity(data, id) : null;
    if (!e) return bad(`there is no "${id}" for the circle to touch. The lines, circles and arcs there are: ${Object.keys(entities).filter((x) => ["line", "circle", "arc"].includes(entities[x].type)).slice(0, 60).join(", ") || "(none)"}`);
    if (e.pending === true) return bad(`"${id}" follows the model and has no shape until the model is rebuilt: draw the circle in a later edit`);
    if (!isTouchable(k) || (k.kind === "line" && dist(k.a, k.b) < 1e-9)) return bad(`the circle cannot be tangent to "${id}" (${e.type === "line" ? "a line of no length" : e.type}): lines, circles and arcs can be touched`);
    for (let j = 0; j < i; j++) {
      if (ids[j] === id) return bad(`"${id}" is named twice in tangent`);
      if (fixedPair(curves[j], k) === "same") return bad(`"${ids[j]}" and "${id}" are ${k.kind === "line" ? "in one line" : "parts of one circle"}, so they say the same: name another curve`);
    }
    curves.push(k);
  }
  const names = `${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]}`, made = (k: TouchingCircle) => ({ c: k.c, r: k.r, touches: ids });

  let all: TouchingCircle[];
  if (curves.length === 3) {
    all = touchingThree(curves[0], curves[1], curves[2]);
    if (!all.length) return bad(`no circle touches all of ${names}`);
  } else {
    const [a, b] = curves, fixed = fixedPair(a, b);
    if (fixed) {
      // two parallel lines, or two circles on one centre: they set the size, and only the place along them is open
      if (!near) return bad(`${names} are ${fixed === "parallel" ? "parallel" : "on one centre"}: give near: [x, y], about where the circle goes`);
      const round2 = a.kind !== "line", o = round2 ? a.c : near, across: Vec2 = [2 * o[0] - near[0], 2 * o[1] - near[1]];
      const fits = [touchingTwo(a, b, [near, near], near), round2 ? touchingTwo(a, b, [near, across], near) : null].filter((k): k is TouchingCircle => !!k);
      if (!fits.length) return bad(`near is the centre of ${names}: give a place to one side of it`);
      const k = r === undefined ? fits[0] : fits.find((x) => Math.abs(x.r - r) < 1e-6 * Math.max(1, r));
      return k ? made(k) : bad(`${names} are ${fixed === "parallel" ? "parallel" : "on one centre"}, so a circle that touches both has the radius ${fits.map((x) => short(x.r)).join(" (between them) or ")}${fits.length > 1 ? " (round the inner one)" : ""}: leave r out${fits.length > 1 ? ", or give one of those" : ""}`);
    }
    if (r === undefined) return bad(`${names} leave the size open: give r, the radius, or a third curve`);
    all = touchingTwoOfRadius(a, b, r);
    if (!all.length) {
      const gap = measure(data, { type: "distance", refs: [{ entity: ids[0] }, { entity: ids[1] }] });
      return bad(`no circle of radius ${short(r)} touches both ${names}${gap !== null && 2 * r < gap ? `: they are ${short(gap)} apart, so r has to be at least ${short(gap / 2)}` : ""}`);
    }
  }
  const same = (x: number, y: number, k: TouchingCircle) => Math.abs(x - y) < 1e-6 * Math.max(1, k.r);
  const drawn = all.filter((k) => k.at.every((p, i) => (nearestOn(curves[i], p)?.d ?? 0) < 1e-6 * Math.max(1, k.r)));
  const list = (l: TouchingCircle[]) => l.map((k) => `(${short(k.c[0])}, ${short(k.c[1])})${curves.length === 3 ? ` with radius ${short(k.r)}` : ""}`).join(curves.length === 3 ? "; " : ", ");
  if (near || (curves.length === 3 && r !== undefined)) {
    // with three curves a radius tells circles with one centre apart
    const off = (k: TouchingCircle) => (near ? dist(k.c, near) : 0) + (curves.length === 3 && r !== undefined ? Math.abs(k.r - r) : 0);
    const by = [...all].sort((x, y) => off(x) - off(y)), best = by.filter((k) => same(off(k), off(by[0]), k)), on = best.filter((k) => drawn.includes(k));
    if (best.length === 1 || on.length === 1) return made(on[0] || best[0]);
    return bad(`${best.length} circles touch ${names} and fit that alike, centred at ${list(best)}: ${best.every((k) => dist(k.c, best[0].c) < 1e-6 * Math.max(1, k.r)) ? "give r as well, about its radius" : "give near: [x, y], nearer to one of them"}`);
  }
  if (drawn.length === 1 || all.length === 1) return made(drawn[0] || all[0]);
  return bad(`${(drawn.length ? drawn : all).length} circles${curves.length === 2 ? ` of radius ${short(r as number)}` : ""} touch ${names}${drawn.length ? "" : " (none of them where all are drawn)"}, centred at ${list(drawn.length ? drawn : all)}: give near: [x, y], about where the centre is`);
}

// ---------------------------------------------------------------- constraints that make the shapes hold

/**
 * The constraints and dimensions that define what was drawn: sides square to the axes, sizes as dimensions,
 * positions as distances from the sketch origin, and whatever is left pinned where it is.  The values are
 * measured from the entities, so they hold as drawn.
 */
export function defineShapes(data: SketchData, shapes: readonly ShapeIds[]): { [id: string]: SketchConstraint } {
  const out: { [id: string]: SketchConstraint } = {};
  let n = 0;
  const all = (): SketchData => ({ ...data, constraints: { ...data.constraints, ...out } });
  const add = (c: SketchConstraint): void => {
    if (DIMENSIONS.includes(c.type)) {
      // coordinates are kept to a millionth of a micrometre, so a width of 8 between two of them can come out as 8.000000001
      const v = measure(all(), c); if (v === null || !Number.isFinite(v)) return;
      const near = Math.round(v * 1e6) / 1e6; c.value = Math.abs(v - near) < 5e-9 ? near : round(v);
    }
    for (;;) { const id = (DIMENSIONS.includes(c.type) ? "d" : "k") + ++n; if (!(id in data.constraints) && !(id in data.entities) && !(id in out)) { out[id] = c; return; } }
  };
  const pt = (id: string): { x: number; y: number } => data.entities[id] as unknown as { x: number; y: number };
  const E = (entity: string, at?: SketchRef["at"]): SketchRef => (at ? { entity, at } : { entity });
  /** a point's place: on the origin, or its distances from it along x and y */
  const place = (p: string): void => {
    const { x, y } = pt(p);
    if (Math.abs(x) < 1e-9 && Math.abs(y) < 1e-9) { add({ type: "coincident", refs: [E(p), E(ORIGIN)] }); return; }
    add({ type: "distance", refs: [E(ORIGIN), E(p)], axis: "x" });
    add({ type: "distance", refs: [E(ORIGIN), E(p)], axis: "y" });
  };
  const pin = (ids: readonly string[]): void => { for (const p of ids) add({ type: "fix", refs: [E(p)] }); };
  /** curves that run on smoothly into each other, round to the first again */
  const smooth = (ids: readonly string[]): void => ids.forEach((c, i) => add({ type: "tangent", refs: [E(c), E(ids[(i + 1) % ids.length])] }));
  /** where one of two coordinates is enough: the one that changes most as the point goes the way that is open to it */
  const along = (p: string, dx: number, dy: number): void => add({ type: "distance", refs: [E(ORIGIN), E(p)], axis: Math.abs(dx) >= Math.abs(dy) ? "x" : "y" });
  /** the way `p` lies from `from`, how far being said already: level, upright, or at one distance from the origin (`line`: a line that runs the same way) */
  const aim = (from: string, p: string, line?: string): void => {
    const a = pt(from), b = pt(p), dx = b.x - a.x, dy = b.y - a.y, refs = line ? [E(line)] : [E(from), E(p)];
    if (Math.abs(dy) < 2e-9) add({ type: "horizontal", refs }); else if (Math.abs(dx) < 2e-9) add({ type: "vertical", refs }); else along(p, dy, dx);
  };
  for (const s of shapes) {
    const lines = s.curves.filter((c) => data.entities[c]?.type === "line");
    if ((s.type === "rectangle" || s.type === "center_rectangle") && lines.length === 4) {
      lines.forEach((l, i) => add({ type: i % 2 ? "vertical" : "horizontal", refs: [E(l)] }));
      add({ type: "distance", refs: [E(lines[0])] }); add({ type: "distance", refs: [E(lines[1])] });
      place(s.points[0]);
    } else if (s.type === "circle" && s.touches) {
      // tangent to what it touches: with two curves that leaves its radius, and with three nothing.  Where it touches
      // two just opposite each other (parallel lines, or the narrowest gap between two curves) they give the radius as
      // well, and what is left is its place across the way from one to the other.
      const o = pt(s.points[0]), ways = s.touches.map((id): Vec2 => {
        const k = resolveEntity(data, id), v: Vec2 = !k || k.kind === "point" || k.kind === "curve" ? [0, 0] : k.kind === "line" ? [k.a[1] - k.b[1], k.b[0] - k.a[0]] : [k.c[0] - o.x, k.c[1] - o.y], l = Math.hypot(v[0], v[1]) || 1;
        return [v[0] / l, v[1] / l];
      });
      if (ways.length === 2) { if (Math.abs(ways[0][0] * ways[1][1] - ways[0][1] * ways[1][0]) < 1e-4) along(s.points[0], -ways[0][1], ways[0][0]); else add({ type: "radius", refs: [E(s.curves[0])] }); }
    } else if (s.type === "circle" && s.curves.length === 1) {
      add({ type: "diameter", refs: [E(s.curves[0])] });
      place(s.points[0]);
    } else if (s.type === "slot" && s.curves.length === 4) {
      // round ends of one size, tangent to the sides; its width, its length (between the centres of the ends, or
      // overall when it was given by its far ends), the place of its first end and the way it runs
      const [c1, c2] = s.points, [bottom, right, top, left] = s.curves;
      smooth(s.curves); add({ type: "equal", refs: [E(left), E(right)] });
      add({ type: "distance", refs: [E(bottom), E(top)] });
      add(s.overall ? { type: "distance", refs: [E(left), E(right)], mode: "max" } : { type: "distance", refs: [E(c1), E(c2)] });
      place(c1); aim(c1, c2, bottom);
    } else if (s.type === "arc_slot" && s.curves.length === 4) {
      // the same along an arc: the radius of its centre line is how far the centre of an end is from the arc's
      const [c, start, end] = s.points, [outer, , inner] = s.curves;
      smooth(s.curves);
      add({ type: "distance", refs: [E(inner), E(outer)] }); add({ type: "distance", refs: [E(c), E(start)] });
      place(c); aim(c, start); aim(c, end);
    } else if (s.type === "point" || s.type === "text") pin(s.points.slice(0, s.type === "text" ? 2 : 1));
    else {
      // every other shape: axis-parallel sides say so, and its points stay where they were drawn.  What that says
      // twice (a side square to the axes between two pinned ends, an arc's three pinned points) is taken out
      // again by settleDefine once the solver can say which constraints repeat each other.
      for (const l of lines) {
        const e = data.entities[l] as { a: string; b: string };
        const a = pt(e.a), b = pt(e.b);
        if (Math.abs(a.y - b.y) < 1e-9 && Math.abs(a.x - b.x) > 1e-9) add({ type: "horizontal", refs: [E(l)] });
        else if (Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) > 1e-9) add({ type: "vertical", refs: [E(l)] });
      }
      // a circle's size is not in its points, nor an ellipse's minor radius: a fix on the ellipse holds both
      const held = new Set<string>();
      for (const c of s.curves) {
        const e = data.entities[c];
        if (e?.type === "circle") add({ type: "diameter", refs: [E(c)] });
        else if (e?.type === "ellipse") { add({ type: "fix", refs: [E(c)] }); for (const p of pointsOf(e)) held.add(p); }
      }
      pin(s.points.filter((p) => !held.has(p)));
    }
  }
  return out;
}

/**
 * The constraints define: true added, less those that say again what others say.  The solver names the
 * repeated ones; a side square to the axes or a dimension that repeats is dropped, and a pinned point that
 * repeats (an arc's end, already held by its centre and start) is held by its two distances from the origin
 * instead, so that the one of them that repeats can go and the point is still held where the other one says.
 * The sketch stays as defined as before, without the redundant constraints a person would see flagged.
 */
export function settleDefine(data: SketchData, added: ReadonlySet<string>, solver: SketchSolver): SketchData {
  let at: SketchData = { ...data, constraints: { ...data.constraints } };
  const mine = new Set(added);
  let n = 0;
  const fresh = (prefix: string): string => { for (;;) { const id = prefix + ++n; if (!(id in at.constraints) && !(id in at.entities)) return id; } };
  for (let pass = 0, most = 2 * added.size + 10; pass < most; pass++) {
    const r = solver.solve(at);
    if (!r.ok && r.conflicting.length) return data;   // define never conflicts: leave it as it was
    const repeat = r.redundant.filter((id) => mine.has(id));
    if (!repeat.length) return at;
    // one at a time: taking one out can make another needed
    const id = repeat[0], c = at.constraints[id];
    const next = { ...at.constraints };
    delete next[id]; mine.delete(id);
    const p = c.type === "fix" && c.refs.length === 1 ? data.entities[c.refs[0].entity] : null;
    if (p && p.type === "point") {
      const ref = c.refs[0];
      for (const axis of ["x", "y"] as const) {
        const d: SketchConstraint = { type: "distance", refs: [{ entity: ORIGIN }, ref], axis };
        const v = measure({ ...at, constraints: next }, d);
        if (v === null || !Number.isFinite(v)) continue;
        d.value = round(v);
        const nid = fresh("d"); next[nid] = d; mine.add(nid);
      }
    }
    at = { ...at, constraints: next };
  }
  return at;
}

/**
 * Constraints as an assistant writes them, checked and given ids.  `value` may be an expression (`expr`).
 * `{ id, value }` with the id of a dimension the sketch has gives that dimension another value.
 */
export function userConstraints(data: SketchData, given: unknown, evaluate: (text: string) => number, problems: string[]): { [id: string]: SketchConstraint } {
  const out: { [id: string]: SketchConstraint } = {};
  if (!Array.isArray(given)) { problems.push("constraints must be a list of { type, refs, value? }"); return out; }
  let n = 0;
  given.forEach((raw, i) => {
    const where = `constraint ${i + 1}`;
    if (isObject(raw) && typeof raw.id === "string" && raw.type === undefined) {
      const old = data.constraints[raw.id];
      if (!old) { problems.push(`${where}: there is no constraint "${raw.id}" in the sketch. Its constraints are: ${Object.keys(data.constraints).slice(0, 60).join(", ") || "(none)"}`); return; }
      if (!DIMENSIONS.includes(old.type)) { problems.push(`${where}: "${raw.id}" is a ${old.type} constraint, which has no value to change`); return; }
      const next: SketchConstraint = { ...old };
      if (typeof raw.value === "string" && raw.value.trim()) { try { next.value = round(evaluate(raw.value)); next.expr = raw.value.trim(); } catch (e) { problems.push(`${where}: "${raw.value}" has no value: ${e instanceof Error ? e.message : String(e)}`); return; } }
      else if (num(raw.value)) { next.value = raw.value; delete next.expr; }
      else { problems.push(`${where}: give "${raw.id}" its new value (millimetres, or degrees for an angle; a string is an expression that may use variables)`); return; }
      out[raw.id] = next;
      return;
    }
    if (!isObject(raw) || typeof raw.type !== "string") { problems.push(`${where} needs a type (${CONSTRAINT_TYPES.join(", ")})`); return; }
    if (!CONSTRAINT_TYPES.includes(raw.type)) { problems.push(`${where}: unknown constraint type "${raw.type}" (${CONSTRAINT_TYPES.join(", ")})`); return; }
    if (!Array.isArray(raw.refs) || !raw.refs.length) { problems.push(`${where}: refs must be a list of entity ids, or { entity, at: "start" | "end" | "center" } for a point of a curve; "$origin" is the sketch origin`); return; }
    const refs: SketchRef[] = [];
    for (const r of raw.refs) {
      const ref = typeof r === "string" ? { entity: r } : isObject(r) && typeof r.entity === "string" ? ({ entity: r.entity, ...(typeof r.at === "string" ? { at: r.at } : {}) } as SketchRef) : null;
      if (!ref || (ref.entity !== ORIGIN && !data.entities[ref.entity])) { problems.push(`${where}: there is no entity "${ref ? ref.entity : JSON.stringify(r)}" in the sketch. Its entities are: ${Object.keys(data.entities).slice(0, 60).join(", ")}`); return; }
      if (ref.at && !["start", "end", "center"].includes(ref.at)) { problems.push(`${where}: at is "start", "end" or "center"`); return; }
      refs.push(ref);
    }
    const c: SketchConstraint = { type: raw.type, refs };
    if (raw.axis === "x" || raw.axis === "y") c.axis = raw.axis;
    if (raw.type === "distance" && raw.mode === "max") c.mode = "max";
    if (raw.type === "pierce") {
      // the point is held where an edge of the model passes through the sketch plane: worked out on every rebuild
      const from = geomRef(raw.from);
      if (!from || from.kind !== "edge") { problems.push(`${where}: a pierce needs from: { kind: "edge", body, name } (the edge of the model that passes through the sketch plane) and refs: [a point]`); return; }
      c.from = from; c.projected = true;
    }
    if (DIMENSIONS.includes(raw.type)) {
      const v = raw.value !== undefined ? raw.value : raw.expr;
      if (typeof v === "string" && v.trim()) { try { c.value = round(evaluate(v)); c.expr = v.trim(); } catch (e) { problems.push(`${where}: "${v}" has no value: ${e instanceof Error ? e.message : String(e)}`); return; } }
      else if (num(v)) c.value = v;
      else { problems.push(`${where}: a ${raw.type} needs a value (millimetres, or degrees for an angle; a string is an expression that may use variables)`); return; }
      if (raw.driving === false) c.driving = false;
    }
    for (;;) { const id = (DIMENSIONS.includes(c.type) ? "d" : "k") + ++n; if (!(id in data.constraints) && !(id in data.entities) && !(id in out)) { out[id] = c; break; } }
  });
  return out;
}

// ---------------------------------------------------------------- sketch tools

const geomRef = (v: unknown): JsonObject | null => (isObject(v) && (v.kind === "edge" || v.kind === "vertex" || v.kind === "face") && typeof v.body === "string" && typeof v.name === "string" ? { kind: v.kind, body: v.body, name: v.name } : null);

export const SKETCH_TOOLS = ["add", "delete", "construction", "project", "intersect", "silhouette", "fillet", "chamfer", "offset", "slot", "mirror", "linear_pattern", "circular_pattern", "edit_pattern", "transform", "trim", "extend", "split"];

/** The page of cad_reference topic "sketch-tools". */
export const SKETCH_TOOLS_PAGE = `# Sketch tools

A sketch edit (cad_edit_features op "add" or "set" on a sketch) takes tools: [{ tool, ... }], run in order after
shapes, entities and define, and before constraints. Steps name entities by id; the result lists what each
made under sketches.<name>.tools. The sketch is solved afterwards.

Following the model: the entity is worked out again from its source on every rebuild and is fixed in the
sketch; a source that is gone leaves a warning on the sketch feature.
- { tool: "project", refs: [{ kind: "edge" | "vertex", body, name }, ...], ids?, construction? }: each edge or
  vertex projected onto the sketch plane (a line, arc, circle, ellipse or spline). A Board's outline too.
- { tool: "intersect", ref: { kind: "face", body, name } | body: "<body id>", count? }: where the sketch plane
  cuts a face or a whole body; count is how many curves the cut has (default 1).
- { tool: "silhouette", ref: <cylindrical face> }: the two outline lines of a cylinder lying along the plane.
- constraint { type: "pierce", refs: [point], from: <edge> }: the point where an edge passes through the plane.
Names come from cad_find_geometry. ids names the new entities (else u1, u2 … are made and reported).
Until the first rebuild a followed entity is stored as a point at 0,0; constraints may name its id at once.

Changing what is drawn:
- { tool: "add", shapes: [...], define? }: more shapes without replacing the sketch (topic "sketch-shapes").
- { tool: "delete", ids } (entities or constraints); { tool: "construction", ids, value?: false }.
- { tool: "fillet", corner: <point>, radius }, { tool: "chamfer", corner, distance, distance2? | angle?, along? }:
  a corner where two lines meet (a chamfer also one at an arc). distance is measured on the curve named by along
  (the one drawn first when left out), distance2 on the other; angle (degrees) is between the cut and along.
  Each keeps its dimensions, so it can be resized (constraints: [{ id, value }]).
- { tool: "offset", curves, distance, toward: [x, y] }: joined curves offset as one outline to the side toward
  lies on; one distance dimension drives it.
- { tool: "slot", curve: <line or arc>, width }: a slot round it; the curve becomes its construction centre line.
- { tool: "mirror", ids, about: <line> }: copies kept symmetric.
- { tool: "linear_pattern", ids, count, dx, dy }, { tool: "circular_pattern", ids, count, angle, about?: <point>,
  center?: [x, y] } (angle: the step in degrees; about the origin by default): the copies are owned by one
  "pattern" constraint that keeps them in step. { tool: "edit_pattern", id: <it>, count?, dx?, dy?, angle? }.
- { tool: "transform", ids, move?: [dx, dy], rotate?: degrees, scale?, about?: [x, y], copy? }.
- { tool: "trim" | "extend" | "split", curve, at: [x, y] }: at is on the stretch to cut away, near the end to
  lengthen, or where to split.

More dimensions: arclength (one arc); a distance whose refs are whole circles or arcs (no at) is to their edge
(to another circle, a line or a point): the nearest gap, or the farthest with mode: "max"; driving: false makes
any dimension a reference. More constraints: normal (line, curve), curvature, quadrant (point, circle).
The result's under_defined and over_defined list the entities still free to move and those whose constraints
conflict or repeat; fully_defined is true when nothing is free.
`;

/** What shapes come to (mcp/model.ts `shapesToEntities`): see there. */
export type DrawShapes = (list: unknown, into: { [id: string]: SketchEntity }, taken: (id: string) => boolean) => { entities: { [id: string]: SketchEntity }; constraints: { [id: string]: SketchConstraint }; problems: string[]; shapes: ShapeIds[] };

/**
 * The tool steps of a sketch edit, run in order on the sketch.  New ids are short and in sequence (p7, l5), as
 * the shapes' are.  `shapes` draws shapes, for the "add" step; `solver` lets that step's define: true leave out what
 * would be said twice.
 */
export function sketchTools(data: SketchData, given: unknown, shapes: DrawShapes, solver?: SketchSolver | null): { data: SketchData; done: string[]; problems: string[] } {
  const problems: string[] = [], done: string[] = [];
  if (!Array.isArray(given)) return { data, done, problems: ["tools must be a list of { tool, ... } (cad_reference topic \"sketch-tools\")"] };
  const d = new Draft(data);
  const counters: { [prefix: string]: number } = {};
  d.id = (prefix: string): string => { for (;;) { const n = (counters[prefix] = (counters[prefix] || 0) + 1), i = prefix + n; if (!(i in d.data.entities) && !(i in d.data.constraints)) return i; } };
  const ids = (v: unknown, where: string, what = "ids"): string[] | null => {
    const list = typeof v === "string" ? [v] : v;
    if (!Array.isArray(list) || !list.length || !list.every((x) => typeof x === "string")) { problems.push(`${where}: ${what} must be a list of entity ids`); return null; }
    const missing = (list as string[]).filter((x) => !(x in d.data.entities) && !(x in d.data.constraints));
    if (missing.length) { problems.push(`${where}: there is no "${missing[0]}" in the sketch. Its entities are: ${Object.keys(d.data.entities).slice(0, 60).join(", ") || "(none)"}`); return null; }
    return list as string[];
  };
  given.forEach((raw, i) => {
    const where = `tool ${i + 1}`;
    if (problems.length) return;
    if (!isObject(raw) || typeof raw.tool !== "string" || !SKETCH_TOOLS.includes(raw.tool)) { problems.push(`${where} needs a tool (${SKETCH_TOOLS.join(", ")})`); return; }
    const before = new Set([...Object.keys(d.data.entities), ...Object.keys(d.data.constraints)]);
    const t = raw.tool;
    let why: string | null = null;
    const one = (key: string, kinds: string[]): string | null => {
      const v = raw[key], e = typeof v === "string" ? d.data.entities[v] : undefined;
      if (!e || !kinds.includes(e.type)) { problems.push(`${where}: ${key} must be the id of a ${kinds.join(" or ")} in the sketch`); return null; }
      return v as string;
    };
    if (t === "add") {
      const made = shapes(raw.shapes, d.data.entities, (x) => x in d.data.constraints);
      if (made.problems.length) { problems.push(...made.problems.map((p) => `${where}: ${p}`)); return; }
      Object.assign(d.data.entities, made.entities); Object.assign(d.data.constraints, made.constraints);
      if (raw.define === true) {
        const held = defineShapes(d.data, made.shapes);
        Object.assign(d.data.constraints, held);
        if (solver) d.data = settleDefine(d.data, new Set(Object.keys(held)), solver);
      }
    } else if (t === "delete") { const list = ids(raw.ids, where); if (!list) return; d.remove(list); }
    else if (t === "construction") {
      const list = ids(raw.ids, where); if (!list) return;
      for (const id of list) { const e = d.data.entities[id]; if (!e) continue; const { construction: _c, ...rest } = e; d.set(id, (raw.value === false ? rest : { ...rest, construction: true }) as SketchEntity); }
    } else if (t === "project" || t === "intersect" || t === "silhouette") {
      const refs = t === "project" ? (Array.isArray(raw.refs) ? raw.refs : [raw.ref]).map(geomRef) : [typeof raw.body === "string" ? { kind: "face", body: raw.body, name: "" } : geomRef(raw.ref)];
      if (!refs.length || refs.some((r) => !r) || (t === "project" && refs.some((r) => r!.kind === "face")) || (t !== "project" && refs.some((r) => r!.kind !== "face"))) { problems.push(`${where}: ${t === "project" ? 'project needs refs: [{ kind: "edge" | "vertex", body, name }, ...]' : `${t} needs ref: { kind: "face", body, name }${t === "intersect" ? ' or body: "<body id>"' : ""}`} (names from cad_find_geometry)`); return; }
      const count = t === "silhouette" ? 2 : t === "intersect" ? Math.max(1, Math.min(64, Math.round(Number(raw.count) || 1))) : 1;
      const names = Array.isArray(raw.ids) ? (raw.ids as unknown[]).filter((x): x is string => typeof x === "string" && /^[A-Za-z][A-Za-z0-9_]{0,23}$/.test(x)) : [];
      for (const from of refs) for (let part = 0; part < count; part++) {
        let id = names.shift();
        if (id && (id in d.data.entities || id in d.data.constraints)) { problems.push(`${where}: the sketch already has "${id}"`); return; }
        if (!id) id = d.id("u");
        // a point until the first rebuild puts the real curve under this id (sketch/follow.ts)
        d.set(id, { type: "point", x: 0, y: 0, from: from as never, projected: true, pending: true, ...(t === "silhouette" ? { via: "silhouette" } : {}), ...(part ? { part } : {}), ...(raw.construction === true ? { construction: true } : {}) } as SketchEntity);
      }
    } else if (t === "fillet" || t === "chamfer") {
      const corner = one("corner", ["point"]); if (!corner) return;
      const size = t === "fillet" ? raw.radius : raw.distance;
      if (!num(size)) { problems.push(`${where}: ${t} needs ${t === "fillet" ? "radius" : "distance"}`); return; }
      if (t === "fillet") why = fillet(d, corner, size);
      else {
        // the second number is a distance or an angle, and `along` is the side the first one runs along
        const wrong = (["distance2", "angle"] as const).find((k) => raw[k] !== undefined && !num(raw[k])), sides = cornerSides(d.data, corner);
        if (wrong || (raw.distance2 !== undefined && raw.angle !== undefined)) { problems.push(`${where}: ${wrong ? `${wrong} is a number (${wrong === "angle" ? "degrees" : "mm"})` : "chamfer takes distance2 or angle, not both"}`); return; }
        if (raw.along !== undefined && sides && !sides.includes(raw.along as string)) { problems.push(`${where}: along is the side distance runs along: ${sides.join(" or ")} at this corner`); return; }
        why = chamfer(d, corner, size, num(raw.distance2) ? raw.distance2 : size, { along: typeof raw.along === "string" ? raw.along : undefined, angle: num(raw.angle) ? raw.angle : undefined });
      }
    } else if (t === "offset") {
      const list = ids(raw.curves, where, "curves"), toward = xy(raw.toward);
      if (!list) return;
      if (!num(raw.distance) || !toward) { problems.push(`${where}: offset needs distance and toward: [x, y] (a point on the side to offset to)`); return; }
      why = offset(d, list, raw.distance, toward);
    } else if (t === "slot") {
      const curve = one("curve", ["line", "arc"]); if (!curve) return;
      if (!num(raw.width)) { problems.push(`${where}: slot needs width`); return; }
      why = slotAround(d, curve, raw.width);
    } else if (t === "mirror") {
      const list = ids(raw.ids, where), about = list ? one("about", ["line"]) : null; if (!list || !about) return;
      why = mirror(d, list, about);
    } else if (t === "linear_pattern" || t === "circular_pattern") {
      const list = ids(raw.ids, where); if (!list) return;
      const count = Math.round(Number(raw.count));
      let made: { id: string } | string;
      if (t === "linear_pattern") {
        if (!num(raw.dx) && !num(raw.dy)) { problems.push(`${where}: linear_pattern needs count and the step dx, dy`); return; }
        made = linearPattern(d, list, count, num(raw.dx) ? raw.dx : 0, num(raw.dy) ? raw.dy : 0);
      } else {
        if (!num(raw.angle)) { problems.push(`${where}: circular_pattern needs count and angle (the step between instances, degrees)`); return; }
        let about = typeof raw.about === "string" ? raw.about : ORIGIN;
        const centre = xy(raw.center);
        if (centre) { about = d.point(centre); d.set(about, { ...d.data.entities[about], construction: true } as SketchEntity); }
        else if (about !== ORIGIN && d.data.entities[about]?.type !== "point") { problems.push(`${where}: about must be the id of a point in the sketch (or give center: [x, y])`); return; }
        made = circularPattern(d, list, count, about, raw.angle);
      }
      if (typeof made === "string") why = made;
    } else if (t === "edit_pattern") {
      if (typeof raw.id !== "string" || !isPattern(d.data.constraints[raw.id])) { problems.push(`${where}: id must be a pattern constraint of the sketch (${Object.keys(d.data.constraints).filter((k) => isPattern(d.data.constraints[k])).join(", ") || "it has none"})`); return; }
      const change: { count?: number; dx?: number; dy?: number; angle?: number } = {};
      if (raw.count !== undefined) change.count = Math.round(Number(raw.count));
      for (const key of ["dx", "dy", "angle"] as const) if (num(raw[key])) change[key] = raw[key] as number;
      why = editPattern(d, raw.id, change);
    } else if (t === "transform") {
      const list = ids(raw.ids, where); if (!list) return;
      const r = transformEntities(d, list, { move: xy(raw.move) || undefined, rotate: num(raw.rotate) ? raw.rotate : undefined, scale: num(raw.scale) ? raw.scale : undefined, about: xy(raw.about) || undefined, copy: raw.copy === true });
      if (typeof r === "string") why = r;
    } else {
      const curve = typeof raw.curve === "string" && d.data.entities[raw.curve] ? raw.curve : null, at = xy(raw.at);
      if (!curve || !at) { problems.push(`${where}: ${t} needs curve (an entity id) and at: [x, y]`); return; }
      why = t === "trim" ? trim(d, curve, at) : t === "extend" ? extend(d, curve, at) : split(d, curve, at);
    }
    if (why) { problems.push(`${where} (${t}): ${why}`); return; }
    const made = [...Object.keys(d.data.entities), ...Object.keys(d.data.constraints)].filter((k) => !before.has(k));
    const curves = made.filter((k) => d.data.entities[k] && (d.data.entities[k].type !== "point" || d.data.entities[k].projected === true)), cons = made.filter((k) => k in d.data.constraints);
    const points = made.filter((k) => d.data.entities[k] && !curves.includes(k) && !curves.some((c) => pointsOf(d.data.entities[c]).includes(k)));
    done.push(`${t}: ${[curves.length ? curves.join(" ") : "", points.length ? `points ${points.join(" ")}` : "", cons.length ? `constraints ${cons.map((k) => `${k} (${d.data.constraints[k].type})`).join(" ")}` : ""].filter(Boolean).join(" | ") || "done"}`);
  });
  return { data: problems.length ? data : d.data, done, problems };
}

// ---------------------------------------------------------------- what a sketch is

export interface SketchReport extends JsonObject {
  entities: number; constraints: number;
  /** closed regions a feature can use as a profile */
  regions: number;
  /** curves that are on no closed loop */
  open_curves?: number;
  /** freedoms left; 0 is fully defined (absent when the solver was not run) */
  freedoms?: number;
  fully_defined?: boolean;
  /** the constraints that cannot all hold, each as "id: type entities = value" */
  conflicting?: string[];
  redundant?: string[];
  /** the constraints the entities as they are stored do not meet (entities written by hand that contradict a dimension) */
  not_met?: string[];
  /** the curves and loose points that can still move, and the ones whose constraints conflict or repeat each other */
  under_defined?: string[];
  over_defined?: string[];
  /** entities that follow the model (Use, Intersection): worked out again on every rebuild */
  following?: number;
}

/**
 * How a sketch stands.  With a solver also its freedoms and conflicts; `solved` is the sketch as solved.
 * `conflicting` and `unmet` are the ids behind the report's `conflicting` and `not_met`.  `stored: false` when
 * `data` is not what is kept but what is about to be solved (and kept as solved): then nothing is unmet.
 */
export function sketchReport(data: SketchData, solver?: SketchSolver | null, stored = true): { report: SketchReport; solved: SketchData | null; ok: boolean; conflicting: string[]; unmet: string[] } {
  let regions = 0, open = 0;
  try { const r = findRegions(data); regions = r.regions.length; open = r.open.length; } catch (e) { /* a sketch the arrangement cannot read has no regions */ }
  const curves = Object.values(data.entities).filter((e) => e.type !== "point").length;
  const report: SketchReport = { entities: Object.keys(data.entities).length, constraints: Object.keys(data.constraints || {}).length, regions };
  if (open) report.open_curves = open;
  if (!curves && !Object.keys(data.entities).length) return { report, solved: null, ok: true, conflicting: [], unmet: [] };
  if (!solver) return { report, solved: null, ok: true, conflicting: [], unmet: [] };
  const r = solver.solve(data);
  // the constraints may be able to hold and still not hold as the entities are stored: a sketch like that is
  // not defined by them, whatever the count of freedoms says
  const unmet = r.ok && stored ? solver.unmet(data) : [];
  report.freedoms = r.dof; report.fully_defined = r.ok && r.dof === 0 && !unmet.length;
  if (r.conflicting.length) report.conflicting = r.conflicting.map((id) => constraintText(data, id));
  if (r.redundant.length) report.redundant = r.redundant;
  if (unmet.length) report.not_met = unmet.map((id) => constraintText(data, id));
  // how each entity stands (a solve per point: for sketches of an ordinary size)
  const at = r.ok ? r.data : data;
  if (r.ok && r.dof > 0 && Object.keys(at.entities).length <= 600) {
    const settled = solver.defined(at, r.dof), used = new Set<string>();
    for (const e of Object.values(at.entities)) for (const p of pointsOf(e)) used.add(p);
    const free = Object.keys(at.entities).filter((id) => !settled.has(id) && (at.entities[id].type !== "point" || !used.has(id)));
    if (free.length) report.under_defined = free.length > 40 ? [...free.slice(0, 40), `… ${free.length - 40} more`] : free;
  }
  const over = new Set<string>();
  for (const cid of [...r.conflicting, ...r.redundant]) for (const ref of (data.constraints[cid]?.refs || [])) if (ref.entity !== ORIGIN) over.add(ref.entity);
  if (over.size) report.over_defined = Array.from(over).slice(0, 40);
  const following = Object.values(data.entities).filter((e) => e.projected === true).length;
  if (following) report.following = following;
  return { report, solved: r.ok ? r.data : null, ok: r.ok, conflicting: r.conflicting, unmet };
}
