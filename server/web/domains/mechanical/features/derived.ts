// derived.ts — the Derived feature: parts, surfaces, sketches and reference geometry of ANOTHER part studio of
// the project, in this one, following their source as it is edited.
//
// The feature stores which part studio (`source`, a document id) and what to take from it; never geometry.  The
// worker is handed the source as worker input in the transient parameter `$source`
// (document/derived-sources.ts DerivedFeed adds it; it is never stored), builds it with an engine kept for this
// feature (`ctx.build`: an edit of the source rebuilds only what changed there) and copies what is asked for,
// placed by the feature's offsets and turns (about X, then Y, then Z, then the move).
//
// Names, so that later features and mates keep their references while the source changes:
//   a body      `<feature id>:<the body's id in the source>`
//   a face      `<feature id>:d(<the face's name in the source>)`   (edges and vertices follow from the faces)
//   a sketch    the first one is the feature's own sketch (`<feature id>`), the others `<feature id>:<sketch feature id>`
//   a plane, mate connector, axis, point or curve: the same, by the feature that made it in the source
// They are as stable as the source's own names (CONTRACT.md "Geometry names").
import { defineFeature } from "../core/feature";
import type { Frame, Vec3 } from "../core/geometry";
import { ShapeIndex } from "../kernel/occ";
import type { FeatureInput } from "../kernel/protocol";
import type { Body, Datum, EvalContext, Shape, SketchRegion } from "../kernel/types";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface DerivedParams {
  [key: string]: any;
  /** the source part studio's document id */
  source: string | null;
  /** which parts: names or ids, separated by commas; empty: every part */
  parts: string;
  surfaces: boolean;
  /** which sketches and which reference geometry, by the name of the feature that made them, separated by commas */
  sketches: string;
  references: string;
  x: number; y: number; z: number; rx: number; ry: number; rz: number;
  /** the source as it was after this many edits (its sequence number); 0: live */
  at: number;
  /** the source's configuration to take (a choice by input id, document/configurations.ts); absent: its default */
  configuration?: { [input: string]: string | boolean | number } | null;
  /** the source as worker input, and the names people gave its parts (added for the worker; never stored) */
  $source?: { features: FeatureInput[]; rollback: number; names?: { [body: string]: string } };
  $sourceError?: string;
}

export const DERIVED_FEATURE = "derived";
const D2R = Math.PI / 180;
type M = [number, number, number, number, number, number, number, number, number, number, number, number];

/** The placement as the rows of a 3 × 4 matrix: turn about X, then Y, then Z, then move. */
export function placementOf(p: { x?: number; y?: number; z?: number; rx?: number; ry?: number; rz?: number }): M {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const [a, b, c] = [n(p.rx) * D2R, n(p.ry) * D2R, n(p.rz) * D2R];
  const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cc = Math.cos(c), sc = Math.sin(c);
  return [cc * cb, cc * sb * sa - sc * ca, cc * sb * ca + sc * sa, n(p.x), sc * cb, sc * sb * sa + cc * ca, sc * sb * ca - cc * sa, n(p.y), -sb, cb * sa, cb * ca, n(p.z)];
}
const isIdentity = (m: M): boolean => m.every((v, i) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) < 1e-12);
const point = (m: M, p: Vec3): Vec3 => [m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3], m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7], m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11]];
const dir = (m: M, d: Vec3): Vec3 => [m[0] * d[0] + m[1] * d[1] + m[2] * d[2], m[4] * d[0] + m[5] * d[1] + m[6] * d[2], m[8] * d[0] + m[9] * d[1] + m[10] * d[2]];
const frame = (m: M, f: Frame): Frame => ({ origin: point(m, f.origin), x: dir(m, f.x), y: dir(m, f.y), normal: dir(m, f.normal) });
const listed = (text: unknown): string[] => (typeof text === "string" ? text.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean) : Array.isArray(text) ? text.map((t) => String(t).trim().toLowerCase()).filter(Boolean) : []);

export default defineFeature<DerivedParams>({
  type: DERIVED_FEATURE,
  title: "Derived",
  hint: "Bring parts, sketches or planes in from another part studio of the project. They follow it as it changes.",
  keywords: "derive derived part link import reuse master model in-context",
  icon: '<rect x="3" y="4" width="8" height="7" rx="1"/><rect class="f" x="13" y="13" width="8" height="7" rx="1"/><rect x="13" y="13" width="8" height="7" rx="1"/><path d="M7 11v3.5a2 2 0 0 0 2 2h4M10.8 14.3l2.2 2.2-2.2 2.2"/>',
  toolbarOrder: 62, toolbarSection: "combine", toolbarKeep: 40,
  defaults: () => ({ source: null, parts: "", surfaces: false, sketches: "", references: "", x: 0, y: 0, z: 0, rx: 0, ry: 0, rz: 0, at: 0 }),
  schema: [
    { key: "source", label: "From", kind: "document", docTypes: ["part_studio"], hint: "Another part studio of this project. What is taken from it follows it as it is edited." },
    { key: "parts", label: "Parts", kind: "text", hint: "Names of the parts to bring in, separated by commas. Empty: every part. “none”: no parts." },
    { key: "surfaces", label: "Surfaces too", kind: "boolean" },
    { key: "sketches", label: "Sketches", kind: "text", hint: "Names of sketches to bring in, separated by commas (“all” for every one)." },
    { key: "references", label: "Planes and connectors", kind: "text", hint: "Names of planes, mate connectors, axes, points or curves to bring in, separated by commas (“all” for every one)." },
    { key: "x", label: "Offset X", kind: "number", unit: "mm", step: 1 },
    { key: "y", label: "Offset Y", kind: "number", unit: "mm", step: 1 },
    { key: "z", label: "Offset Z", kind: "number", unit: "mm", step: 1 },
    { key: "rx", label: "Turn about X", kind: "number", unit: "deg", step: 15 },
    { key: "ry", label: "Turn about Y", kind: "number", unit: "deg", step: 15 },
    { key: "rz", label: "Turn about Z", kind: "number", unit: "deg", step: 15 },
    { key: "at", label: "Pinned at edit", kind: "number", min: 0, step: 1, hint: "0 follows the source live. A number pins this to the source as it was after that many edits (its history shows the count)." },
  ],

  async evaluate(ctx: EvalContext, p: DerivedParams) {
    if (!p.source) throw ctx.fail("Choose the part studio to derive from.");
    if (p.$sourceError) throw ctx.fail(p.$sourceError);
    const src = p.$source;
    if (!src || !Array.isArray(src.features)) throw ctx.fail("The source part studio has not been read yet. It appears as soon as it has loaded.");
    const built = await ctx.build(src.features, src.rollback);
    const oc = ctx.oc as any, k = ctx.k, id = ctx.feature.id, state = built.state;
    const m = placementOf(p), still = isIdentity(m);
    const trsf = ctx.tmp(new oc.gp_Trsf());
    if (!still) trsf.SetValues(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10], m[11]);
    /** A copy of a shape of the source, placed; `each` is called with every sub-shape pair it is asked about. */
    const copy = (shape: Shape) => { const mk = ctx.own(new oc.BRepBuilderAPI_Transform(shape, trsf, true, false)); return { shape: ctx.own(mk.Shape()) as Shape, of: (s: Shape): Shape => ctx.own(mk.ModifiedShape(s)) }; };
    const featureName = new Map(src.features.map((f) => [f.id, f.name.toLowerCase()]));
    const given = src.names || {};

    // ---- parts and surfaces
    const want = listed(p.parts), none = want.length === 1 && want[0] === "none";
    const bodyMatches = (b: Body): boolean => want.includes(b.id.toLowerCase()) || want.includes((given[b.id] || b.name).toLowerCase()) || want.includes(b.name.toLowerCase()) || want.includes(featureName.get(b.createdBy) || "\u0000") || want.includes(b.createdBy.toLowerCase());
    const bodies = none ? [] : state.bodies.filter((b) => !b.reference && (want.length ? bodyMatches(b) : !b.sheet || !!p.surfaces));
    if (want.length && !none) {
      const missing = want.filter((w) => !state.bodies.some((b) => !b.reference && [b.id.toLowerCase(), (given[b.id] || b.name).toLowerCase(), b.name.toLowerCase(), featureName.get(b.createdBy), b.createdBy.toLowerCase()].includes(w)));
      if (missing.length) throw ctx.fail(`The source has no part called ${missing.map((w) => `“${w}”`).join(", ")}. It has: ${state.bodies.filter((b) => !b.reference).map((b) => given[b.id] || b.name).join(", ") || "none"}.`);
    }
    for (const b of bodies) {
      const c = copy(b.shape);
      const index = new ShapeIndex<string>(k);
      for (const f of b.topo.faces) index.add(c.of(f.shape), `${id}:d(${f.name})`);
      ctx.addBody(c.shape, (f) => index.get(f) ?? null, { suffix: b.id, name: given[b.id] || b.name });
    }

    // ---- sketches
    const pick = (text: unknown, have: string[]): string[] => {
      const names = listed(text);
      if (!names.length) return [];
      if (names.length === 1 && names[0] === "all") return have;
      const out: string[] = [];
      for (const n of names) {
        const hit = have.find((fid) => fid.toLowerCase() === n || featureName.get(fid) === n);
        if (!hit) throw ctx.fail(`The source has nothing called “${n}” to bring in. It has: ${have.map((fid) => featureName.get(fid) || fid).join(", ") || "none"}.`);
        if (!out.includes(hit)) out.push(hit);
      }
      return out;
    };
    const order = (ids: string[]) => ids.sort((a, b) => src.features.findIndex((f) => f.id === a) - src.features.findIndex((f) => f.id === b));
    let first = true, brought = bodies.length;
    for (const sid of pick(p.sketches, order(Object.keys(state.sketches)))) {
      const s = state.sketches[sid];
      const regions: SketchRegion[] = s.regions.map((r) => { const c = copy(r.face); return { id: r.id, region: r.region, face: ctx.own(oc.TopoDS.Face(c.shape)), edges: r.edges.map((e) => ({ entity: e.entity, edge: ctx.own(oc.TopoDS.Edge(c.of(e.edge))) })) }; });
      ctx.setSketch({ featureId: first ? id : `${id}:${sid}`, frame: frame(m, s.frame), data: s.data, regions, open: s.open });
      first = false; brought++;
    }

    // ---- planes, mate connectors, axes, points, curves
    first = true;
    const datums = state.datums || {};
    for (const did of pick(p.references, order(Object.keys(datums)))) {
      const d = datums[did];
      const next: Datum = { ...d, featureId: first ? id : `${id}:${did}` };
      if (d.frame) next.frame = frame(m, d.frame);
      if (d.centre) next.centre = point(m, d.centre);
      if (d.origin) next.origin = point(m, d.origin);
      if (d.dir) next.dir = dir(m, d.dir);
      if (d.at) next.at = point(m, d.at);
      if (d.points) { const pts: number[] = []; for (let i = 0; i + 2 < d.points.length; i += 3) pts.push(...point(m, [d.points[i], d.points[i + 1], d.points[i + 2]])); next.points = pts; }
      if (d.shape) next.shape = copy(d.shape).shape;
      ctx.setDatum(next);
      first = false; brought++;
    }

    if (!brought) throw ctx.fail(none ? "Nothing is brought in: name the sketches or the planes to take." : "The source part studio has no parts yet.");
    const failed = built.reports.filter((r) => r.status === "error").length;
    if (failed) ctx.warn(`${failed} feature${failed === 1 ? "" : "s"} of the source part studio failed to build; what it could build is here.`);
  },
});
