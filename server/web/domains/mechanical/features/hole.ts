// hole.ts — the Hole feature: simple, counterbored or countersunk holes, plain, for a bolt or tapped, through
// everything, to a depth, up to the next face or up to a picked face.
//
// Where the holes go:
//   • "Sketch with points": every point of the sketch that no curve is built on (a spline's through-points, an
//     ellipse's centre, the corners of text are not such points), and the centre of every circle that is not a
//     construction circle;
//   • "Locations": single places picked one by one: a sketch point or circle (its centre), a vertex, a round
//     edge (its centre), a reference point, a mate connector or a reference plane (its origin).
// A hole drills against its sketch's normal (a sketch on a face drills into the body), against a mate
// connector's z axis, along a round edge's axis into the material, or along "Direction" for a vertex or a point.
//
// Where a hole starts: at its point ("Sketch plane"), or on the part's face nearest the point along the drill's
// axis ("Part"), so a sketch above or inside the part still gives a hole whose counterbore sits on the surface.
//
// Sizes come from tables (features/_hole-standards.ts): ISO metric coarse and fine M1 … M64, UNC, UNF, and the
// pipe taps NPT and BSPP; a clearance hole for a bolt (close, normal, free) or the tap drill for a thread.  A
// tapped hole says so: the thread's designation, pitch, depth and class are kept on the hole's wall (the model's
// extras, THREAD_EXTRA; the `thread-attributes` service reads them), it is drawn as a cosmetic thread (this
// feature's reference curve) or modelled (kernel/ops/cf-hw-thread.ts), and the feature reports the callout a
// drawing writes ("4x ∅5 ↧15 M6 - 6H ↧12"), also kept under HOLE_EXTRA.
//
// Names: `<id>:<place>:wall`, `:floor`, `:cbore`, `:cbore-floor`, `:csink`; a modelled thread's faces are
// `<id>:<place>:crest`, `:root`, `:flank`, `:flank-back`, `:start`, `:end`.  The place is the sketch point the
// hole stands on (a circle's centre point), or a short word made from a picked vertex's, edge's or reference's
// own name, so a hole keeps its names when the sketch or the model is edited.
import { defineFeature, type ParamField } from "../core/feature";
import { add, dot, isGeomRef, length as norm, normalize, scale, sub, toWorld, type GeomRef, type Vec3 } from "../core/geometry";
import type { EvalContext } from "../kernel/types";
import { combine, scoped, type Tool } from "../kernel/ops/combine";
import { holeTool, type HoleFit, type HoleKind, type HoleSize } from "../kernel/ops/holes";
import { cosmeticThread, depthToFace, materialSpans, nearestEntry, squareTo } from "../kernel/ops/hole-place";
import { reachPast } from "../kernel/ops/shapes";
import { axisOf, edgeInfo, pointOf as placeOf } from "../kernel/ops/ref-geom";
import { cylinderOf, inside } from "../kernel/ops/cf-hw";
import { threadInto } from "../kernel/ops/cf-hw-thread";
import { setCurve } from "../kernel/ops/curves";
import { pointOf } from "../sketch/format";
import { pointsOf } from "../sketch/refs";
import { shortHash } from "./_profile";
import type { RefTarget } from "./_refs";
import { form60 } from "./_cf-hw";
import {
  chosenSize, fitDiameter, HOLE_EXTRA, HOLE_SERIES, HOLE_SERIES_IDS, holeCallout, seriesOf, sizeDefaults, sizeKey, THREAD_EXTRA, threadCallout,
  type HoleStore, type ThreadAttribute, type ThreadStore,
} from "./_hole-standards";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type HoleEnd = "through" | "blind" | "upToNext" | "upToFace";

export interface HoleParams {
  [key: string]: any;
  /** a sketch whose points place the holes */
  points: { sketch: string; regions: string[] | null } | null;
  /** single places: sketch points and circles, vertices, round edges, reference points, mate connectors */
  locations?: RefTarget[];
  /** which way holes at vertices and reference points drill: a face (into it), an edge or an axis */
  direction?: RefTarget | null;
  /** "sketch": at the point itself; "part": on the part's face nearest the point along the drill's axis */
  startFrom?: "sketch" | "part";
  holeType: HoleKind;
  /** the size table: "iso", "isoFine", "unc", "unf", "npt", "bspp" or "custom" (features/_hole-standards.ts) */
  series?: string;
  /** the ISO coarse size ("M3"), or "custom"; the other series keep theirs in `size_<series>` */
  standard: string;
  fit: HoleFit;
  diameter: number;
  cboreDiameter: number;
  cboreDepth: number;
  csinkDiameter: number;
  csinkAngle: number;
  endType: HoleEnd;
  depth: number;
  /** the face "upToFace" stops at */
  endFace?: GeomRef | null;
  tipAngle: number;
  /** a tapped hole's thread: the whole hole, or `threadDepth` from the mouth */
  threadFull?: boolean;
  threadDepth?: number;
  /** tolerance class; empty for the standard's own (6H, 2B) */
  threadClass?: string;
  /** how the thread is shown: a cosmetic curve, modelled helical faces, or the attribute alone */
  threadStyle?: "cosmetic" | "modelled" | "none";
  leftHand?: boolean;
  flip: boolean;
  targets: string[];
}

const custom = (p: { [k: string]: any }) => seriesOf(p) === "custom";
const pipe = (p: { [k: string]: any }) => !custom(p) && !!HOLE_SERIES[seriesOf(p)]?.pipe;
const tapped = (p: { [k: string]: any }) => !custom(p) && (pipe(p) || p.fit === "tapped");
const hasDepth = (p: { [k: string]: any }) => p.endType === "blind" || p.endType === "upToFace";

const sizeFields: ParamField[] = HOLE_SERIES_IDS.map((s): ParamField => ({
  key: sizeKey(s), label: "Size", kind: "enum",
  options: [...(s === "iso" ? [{ value: "custom", label: "Custom" }] : []), ...HOLE_SERIES[s].sizes.map((z) => ({ value: z.id, label: z.id }))],
  visible: (p) => (p.series || "iso") === s,
}));

interface Place { key: string; at: Vec3; dir: Vec3 | null; x?: Vec3; round?: { axis: Vec3; body: any } }

export default defineFeature<HoleParams>({
  type: "hole",
  title: "Hole",
  hint: "Drilled, counterbored, countersunk or tapped holes at sketch points, vertices or mate connectors, to standard sizes",
  keywords: "hole drill bore counterbore countersink tap tapped thread clearance metric unc unf npt bspp pipe callout",
  icon: '<path class="f" d="M2.5 9.5l5-4.5h14l-5 4.5zM2.5 9.5h14v9h-14zM21.5 5v9l-5 4.5v-9z"/><path d="M2.5 9.5l5-4.5h14l-5 4.5zM2.5 9.5v9h14v-9M21.5 5v9l-5 4.5"/><ellipse class="s" cx="12" cy="7.2" rx="3.4" ry="1.3"/>',
  toolbarOrder: 36, toolbarSection: "modify", toolbarKeep: 88,
  defaults: () => ({
    points: null, locations: [], direction: null, startFrom: "part", holeType: "simple", series: "iso", standard: "M3", ...sizeDefaults(), fit: "normal",
    diameter: 3.4, cboreDiameter: 6.5, cboreDepth: 3.3, csinkDiameter: 6.9, csinkAngle: 90,
    endType: "through", depth: 10, endFace: null, tipAngle: 118, threadFull: true, threadDepth: 8, threadClass: "", threadStyle: "cosmetic", leftHand: false, flip: false, targets: [],
  }),
  schema: [
    { key: "points", label: "Sketch with points", kind: "profile", hint: "A hole goes at each loose point and at the centre of each circle. Leave empty to pick single locations instead." },
    { key: "locations", label: "Locations", kind: "refs", of: ["vertex", "edge"], sketch: true, datums: ["point", "plane"], hint: "Single places: a sketch point or circle (its centre), a vertex, a round edge (its centre), a reference point or a mate connector. A mate connector drills against its z axis." },
    { key: "direction", label: "Direction", kind: "refs", of: ["face", "edge"], single: true, planes: true, datums: ["axis", "plane"], hint: "For holes at vertices and reference points: a flat face or plane (drills into it), a straight edge or an axis. Sketch points, round edges and mate connectors bring their own.", visible: (p) => Array.isArray(p.locations) && p.locations.length > 0 },
    { key: "startFrom", label: "Start", kind: "enum", options: [{ value: "part", label: "Part" }, { value: "sketch", label: "Sketch plane" }], hint: "Part: each hole starts on the part's face nearest its point along the drill's axis. Sketch plane: at the point itself." },
    { key: "holeType", label: "Type", kind: "enum", options: [{ value: "simple", label: "Simple" }, { value: "cbore", label: "Counterbore" }, { value: "csink", label: "Countersink" }] },
    { key: "series", label: "Standard", kind: "enum", options: [...HOLE_SERIES_IDS.map((s) => ({ value: s, label: HOLE_SERIES[s].label })), { value: "custom", label: "Custom" }] },
    ...sizeFields,
    { key: "fit", label: "For", kind: "enum", options: [{ value: "close", label: "Close" }, { value: "normal", label: "Normal" }, { value: "loose", label: "Free" }, { value: "tapped", label: "Tapped" }], hint: "Close, normal or free clearance for a bolt; Tapped drills the tap drill and records the thread.", visible: (p) => !custom(p) && !pipe(p) },
    { key: "diameter", label: "Diameter", kind: "number", unit: "mm", min: 0.01, step: 0.1, visible: custom },
    { key: "cboreDiameter", label: "Counterbore Ø", kind: "number", unit: "mm", min: 0.01, step: 0.1, visible: (p) => custom(p) && p.holeType === "cbore" },
    { key: "cboreDepth", label: "Counterbore depth", kind: "number", unit: "mm", min: 0.01, step: 0.1, visible: (p) => custom(p) && p.holeType === "cbore" },
    { key: "csinkDiameter", label: "Countersink Ø", kind: "number", unit: "mm", min: 0.01, step: 0.1, visible: (p) => custom(p) && p.holeType === "csink" },
    { key: "csinkAngle", label: "Countersink angle", kind: "number", unit: "deg", min: 1, max: 179, step: 1, visible: (p) => custom(p) && p.holeType === "csink" },
    { key: "endType", label: "End", kind: "enum", options: [{ value: "through", label: "Through all" }, { value: "blind", label: "Depth" }, { value: "upToNext", label: "Up to next" }, { value: "upToFace", label: "Up to face" }], hint: "Up to next: through the first wall the hole meets. Up to face: to a picked face." },
    { key: "depth", label: "Depth", kind: "number", unit: "mm", min: 0.01, step: 1, visible: (p) => p.endType === "blind" },
    { key: "endFace", label: "Up to", kind: "refs", of: ["face"], single: true, visible: (p) => p.endType === "upToFace" },
    { key: "tipAngle", label: "Drill point", kind: "number", unit: "deg", min: 1, max: 180, step: 1, hint: "180 for a flat bottom.", visible: hasDepth },
    { key: "threadFull", label: "Thread whole depth", kind: "boolean", visible: tapped },
    { key: "threadDepth", label: "Thread depth", kind: "number", unit: "mm", min: 0.01, step: 1, hint: "From the hole's mouth (below a counterbore or countersink).", visible: (p) => tapped(p) && p.threadFull === false },
    { key: "threadClass", label: "Thread class", kind: "text", hint: "Empty for the standard's own: 6H (metric), 2B (unified).", visible: (p) => tapped(p) && !pipe(p) },
    { key: "threadStyle", label: "Thread shown", kind: "enum", options: [{ value: "cosmetic", label: "Cosmetic" }, { value: "modelled", label: "Modelled" }, { value: "none", label: "Not drawn" }], hint: "Cosmetic: a light helix curve. Modelled: real helical faces (slower, for printing). Either way the hole carries the thread's data.", visible: tapped },
    { key: "leftHand", label: "Left-handed", kind: "boolean", visible: tapped },
    { key: "flip", label: "Opposite direction", kind: "boolean" },
    { key: "targets", label: "Bodies to drill", kind: "bodies", hint: "Leave empty for every body." },
  ],

  evaluate(ctx: EvalContext, p: HoleParams) {
    const k = ctx.k, id = ctx.feature.id;
    const picked = Array.isArray(p.locations) ? p.locations.filter((t) => !!t && typeof t === "object") : [];
    const sketchId = p.points && p.points.sketch ? p.points.sketch : null;
    if (!sketchId && !picked.length) throw ctx.fail("Pick a sketch whose points place the holes, or single locations: sketch points, vertices, round edges or mate connectors.");

    // ---- where the holes go
    const places: Place[] = [];
    const seen = new Set<string>();
    const push = (pl: Place) => { if (!seen.has(pl.key)) { seen.add(pl.key); places.push(pl); } };
    let fallback: Vec3 | null = null;
    if (sketchId) {
      const sketch = ctx.sketch(sketchId), data = sketch.data;
      // loose points and circle centres: a point any other curve is built on (a line's ends, an arc's centre and
      // ends, a spline's through-points and handles, a Bézier's poles, an ellipse's or conic's points, the corners
      // of text or an image) is part of that curve, not a place for a hole
      const used = new Set<string>();
      for (const e of Object.values(data.entities)) if (e.type !== "point" && e.type !== "circle") for (const pid of pointsOf(e)) used.add(pid);
      const down = scale(sketch.frame.normal, -1);
      fallback = down;
      let any = false;
      for (const [eid, e] of Object.entries(data.entities).sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (e.type === "point" && !used.has(eid) && !Object.values(data.entities).some((c) => c.type === "circle" && c.center === eid && c.construction)) {
          any = true;
          push({ key: eid, at: toWorld(sketch.frame, pointOf(data, eid)!), dir: down, x: sketch.frame.x });
        }
      }
      if (!any && !picked.length) throw ctx.fail("The sketch has no point to put a hole at. Draw a circle (or a point) where each hole goes.");
    }
    for (const t of picked) {
      if (t.kind === "sketch") {
        const s = ctx.sketch(t.feature), e = s.data.entities[t.entity] as any;
        const pid = e && e.type === "point" ? t.entity : e && (e.type === "circle" || e.type === "arc") ? e.center : null;
        const q = pid ? pointOf(s.data, pid) : null;
        if (!pid || !q) throw ctx.fail("A location in a sketch must be a point, a circle or an arc (its centre).");
        push({ key: t.feature === sketchId || !seen.has(pid) ? pid : `${shortHash(t.feature)}.${pid}`, at: toWorld(s.frame, q), dir: scale(s.frame.normal, -1), x: s.frame.x });
      } else if (t.kind === "datum") {
        const d = ctx.datum(t.feature);
        const key = `at.${shortHash(t.feature)}`;
        if (d.kind === "plane" && d.frame) push({ key, at: d.mate ? d.frame.origin : d.centre || d.frame.origin, dir: scale(d.frame.normal, -1), x: d.frame.x });
        else if (d.kind === "point" && d.at) push({ key, at: d.at, dir: null });
        else throw ctx.fail("A location must be a point, a vertex, a round edge or a mate connector.");
      } else if (isGeomRef(t) && (t.kind === "vertex" || t.kind === "edge")) {
        const r = ctx.resolve(t);
        const key = `at.${shortHash(`${t.body}\u0000${t.name}`)}`;
        if (r.kind === "edge") {
          const e = edgeInfo(ctx, r.shape);
          if (e.kind !== "circle") throw ctx.fail("An edge used as a location must be round: the hole goes at its centre. Pick a vertex or a sketch point for anywhere else.");
          push({ key, at: e.centre!, dir: null, round: { axis: normalize(e.axis!), body: r.body } });
        } else push({ key, at: placeOf(ctx, t, "location"), dir: null });
      } else throw ctx.fail("A location must be a sketch point, a vertex, a round edge, a reference point or a mate connector.");
    }
    if (!places.length) throw ctx.fail("There is no place to put a hole at.");

    // which way the places that bring no direction drill
    if (p.direction) {
      const t = p.direction;
      const a = axisOf(ctx, t, "direction").dir;
      const intoIt = t.kind === "plane" || (t.kind === "datum" && ctx.datum(t.feature).kind === "plane") || (isGeomRef(t) && t.kind === "face" && !!k.faceFrame(ctx.resolve(t).shape as any));
      fallback = normalize(intoIt ? scale(a, -1) : a);
    }
    const bodies = scoped(ctx, p.targets);
    if (!bodies.length) throw ctx.fail("There is no body to drill.");
    const shapes = bodies.map((b) => b.shape);
    for (const pl of places) {
      if (pl.dir) continue;
      if (pl.round && !p.direction) {
        // along the round edge's axis, into the material it bounds
        const eps = 1e-3, a = pl.round.axis;
        pl.dir = inside(ctx, pl.round.body.shape, add(pl.at, scale(a, eps))) && !inside(ctx, pl.round.body.shape, add(pl.at, scale(a, -eps))) ? a
          : inside(ctx, pl.round.body.shape, add(pl.at, scale(a, -eps))) ? scale(a, -1) : fallback ? (dot(fallback, a) < 0 ? scale(a, -1) : a) : scale(a, -1);
        continue;
      }
      if (!fallback) throw ctx.fail("A hole at a vertex or a reference point needs a direction: pick a face (the hole drills into it), an edge or an axis.");
      pl.dir = fallback;
    }

    // ---- the size
    const chosen = chosenSize(p);
    if (typeof chosen === "string") throw ctx.fail(chosen);
    const isTapped = !!chosen && (!!chosen.series.pipe || p.fit === "tapped");
    let size: HoleSize;
    if (!chosen) size = { diameter: p.diameter, cboreDiameter: p.cboreDiameter, cboreDepth: p.cboreDepth, csinkDiameter: p.csinkDiameter, csinkAngle: p.csinkAngle };
    else size = { diameter: fitDiameter(chosen.size, p.fit || "normal"), cboreDiameter: chosen.size.cbore[0], cboreDepth: chosen.size.cbore[1], csinkDiameter: chosen.size.csink, csinkAngle: chosen.size.csinkAngle };
    const kind: HoleKind = p.holeType || "simple";
    const end: HoleEnd = p.endType || "through";
    if (end === "blind" && !(p.depth > 0)) throw ctx.fail("The depth must be more than zero.");
    const upFace = end === "upToFace" ? (p.endFace && p.endFace.name ? ctx.resolve(p.endFace) : null) : null;
    if (end === "upToFace" && (!upFace || upFace.kind !== "face")) throw ctx.fail("Pick the face to drill up to.");
    const fromPart = p.startFrom === "part";
    const r = size.diameter / 2;

    // ---- one tool per place
    const made: { key: string; at: Vec3; dir: Vec3; x: Vec3; depth: number | null }[] = [];
    let offPart = 0;
    const tools: Tool[] = places.map((pl) => {
      const dir = normalize(scale(pl.dir!, p.flip ? -1 : 1));
      const x = squareTo(dir, pl.x);
      const reach = reachPast(k, shapes, pl.at);
      const spans = fromPart || end === "upToNext" ? materialSpans(ctx, shapes, pl.at, dir, reach) : [];
      let s = 0;
      if (fromPart) { const entry = nearestEntry(spans); if (entry) s = entry.t; else offPart++; }
      const start = add(pl.at, scale(dir, s));
      let depth: number, through = false, calloutDepth: number | null;
      if (end === "blind") calloutDepth = depth = Number(p.depth);
      else if (end === "upToFace") {
        const d = depthToFace(ctx, upFace!.shape, start, dir, reach * 2);
        if (d === null) throw ctx.fail("A hole does not reach the face to drill up to. Flip the direction or pick another face.");
        calloutDepth = depth = d;
      } else if (end === "upToNext") {
        const i = spans.findIndex((sp) => sp[1] > s + 1e-6);
        if (i < 0) throw ctx.fail("A hole has nothing in front of it to drill through. Flip the direction, or use a depth.");
        const next = spans[i + 1];
        depth = spans[i][1] - s + Math.min(Math.max(r, 0.1), next ? (next[0] - spans[i][1]) / 2 : Infinity);
        calloutDepth = null; through = true;
      } else { depth = reachPast(k, shapes, start); calloutDepth = null; through = true; }
      made.push({ key: pl.key, at: start, dir, x, depth: calloutDepth });
      return { ...holeTool(k, { kind, size, depth, through, tipAngle: p.tipAngle || 118 }, start, dir, x, `${id}:${pl.key}`, ctx.own), suffix: pl.key };
    });
    if (offPart) ctx.warn(`${offPart} ${offPart === 1 ? "hole's axis meets" : "holes' axes meet"} no material: ${offPart === 1 ? "it starts" : "they start"} at the point itself.`);
    combine(ctx, tools, "remove", p.targets);

    // ---- the thread of a tapped hole: its data on the wall, and how it is shown
    const threads: ThreadStore = {};
    let threadText: string | null = null;
    if (isTapped && chosen) {
      const z = chosen.size, cls = chosen.series.pipe ? chosen.series.internalClass : String(p.threadClass || "").trim() || chosen.series.internalClass;
      const style = p.threadStyle || "cosmetic";
      const top = kind === "cbore" ? size.cboreDepth : kind === "csink" ? (size.csinkDiameter / 2 - r) / Math.tan(((size.csinkAngle || 90) * Math.PI) / 360) : 0;
      const wanted = chosen.series.pipe && p.threadFull !== false ? z.pipeLength ?? null : p.threadFull === false ? Number(p.threadDepth) : null;
      if (wanted !== null && !(wanted > 0)) throw ctx.fail("The thread depth must be more than zero.");
      const form = form60(z.pitch);
      const curves: any[] = [];
      for (const h of made) {
        const mouth = add(h.at, scale(h.dir, top));
        const holeDepth = h.depth === null ? null : h.depth - top;
        const depth = wanted === null ? holeDepth : holeDepth === null ? wanted : Math.min(wanted, holeDepth);
        const wallName = `${id}:${h.key}:wall`;
        const callout = threadCallout(z.designation, cls, depth);
        threadText = threadText ?? callout;
        let modelled = false;
        // each body the hole's wall is in (a hole through two parts has a wall in each)
        for (const body of ctx.bodies().filter((b) => b.topo.faces.some((f) => f.name === wallName))) {
          let cyl;
          try { cyl = cylinderOf(ctx, { kind: "face", body: body.id, name: wallName }, "the hole's wall"); } catch { continue; }
          const span = cyl.hi - cyl.lo;
          const loEnd = add(cyl.origin, scale(cyl.dir, cyl.lo)), hiEnd = add(cyl.origin, scale(cyl.dir, cyl.hi));
          const fromHi = norm(sub(hiEnd, mouth)) < norm(sub(loEnd, mouth));
          // how far this wall is threaded: the thread's depth less what lies between the mouth and this wall
          const before = Math.abs(dot(sub(fromHi ? hiEnd : loEnd, mouth), h.dir));
          const length = Math.min(span, depth === null ? span : depth - before);
          if (!(length > 1e-6)) continue;
          if (style === "modelled") {
            const { result } = threadInto(ctx, { shape: cyl.body.shape, faces: cyl.body.topo.faces }, {
              origin: cyl.origin, dir: cyl.dir, x: cyl.x, radius: cyl.radius, lo: cyl.lo, hi: cyl.hi, hole: true,
              pitch: z.pitch, starts: 1, left: !!p.leftHand, depth: form.depth, majorFlat: form.majorFlat, minorFlat: form.minorFlat,
              major: z.d / 2, taper: z.taper ? -z.taper : 0, length, fromHi, leadIn: form.depth, runout: length < span - 1e-6 || h.depth !== null ? z.pitch : 0,
              prefix: `${id}:${h.key}`,
            });
            const solids = k.solids(result.shape).map((s) => ({ s, v: k.volume(s) })).sort((a, b) => b.v - a.v);
            if (!solids.length) throw ctx.fail("The thread left nothing of the body.");
            ctx.replaceBody(cyl.body, solids[0].s, result.names);
            modelled = true;
          } else if (style === "cosmetic") {
            const from = fromHi ? hiEnd : loEnd, along = fromHi ? scale(cyl.dir, -1) : cyl.dir;
            // drawn like an edge of the part, so it is not seen through the boss the hole is in: a hair inside the
            // wall, clear of the flat facets the wall is drawn with
            curves.push(...cosmeticThread(ctx, from, along, cyl.x, cyl.radius - Math.min(0.04 * cyl.radius, 0.08), z.pitch, length, !!p.leftHand, length < span - 1e-6));
          }
        }
        const attr: ThreadAttribute = {
          feature: id, key: `${id}:${h.key}`, face: modelled ? `${id}:${h.key}:crest` : wallName, internal: true, designation: z.designation, standard: chosen.seriesId,
          major: z.d, pitch: z.pitch, class: cls, depth, tapDrill: z.tap, modelled, hand: p.leftHand ? "left" : "right", at: mouth, dir: h.dir, callout,
        };
        if (chosen.series.unified || chosen.seriesId === "npt" || chosen.seriesId === "bspp") attr.tpi = Math.round((25.4 / z.pitch) * 100) / 100;
        threads[attr.key] = attr;
      }
      if (curves.length) setCurve(ctx, curves, { onSurface: true });   // on the hole's wall: not seen through the part round it
      ctx.setExtra(THREAD_EXTRA, { ...(ctx.extra<ThreadStore>(THREAD_EXTRA) || {}), ...threads });
    }

    // ---- the callout a drawing writes
    const depths = new Set(made.map((h) => (h.depth === null ? "t" : h.depth.toFixed(4))));
    const callout = holeCallout({
      count: made.length, kind, diameter: size.diameter, depth: depths.size === 1 ? made[0].depth : end === "blind" ? Number(p.depth) : null,
      cboreDiameter: size.cboreDiameter, cboreDepth: size.cboreDepth, csinkDiameter: size.csinkDiameter, csinkAngle: size.csinkAngle, thread: threadText,
    });
    ctx.setExtra(HOLE_EXTRA, { ...(ctx.extra<HoleStore>(HOLE_EXTRA) || {}), [id]: { feature: id, callout, count: made.length, holes: made.map((h) => ({ key: h.key, at: h.at, dir: h.dir, depth: h.depth })), diameter: size.diameter, kind, ...(threadText ? { thread: threadText } : {}) } });
    ctx.info(callout);
  },
});
