// drawing/mech/generate.ts — everything a drawing reads from its model, gathered before its pages are drawn: each
// view's projected and named geometry, the bill of materials, the part's properties, cut lists and flat patterns.
//
// The model is behind an interface (DrawingModel), because it is built in different places: in the page's kernel
// worker (the drawing editor), in the assistant's host, in a node test.  Each gives the placed parts with their
// tessellation (for names) and a `view` that runs the kernel's hidden line removal.
//
// Views are cached by the model's revision, the view plane and what the view asks for, so a drawing open while
// the model is worked on regenerates only when the model really changed, and moving a view on its sheet costs
// nothing.
import type { Item, ItemDoc } from "../../../../shared/itemdoc/itemdoc";
import { isModelRef, isViewType, modelOf, orientationFrame, projectedFrame, projectionOf, viewOrder, type Attach, type Frame3, type ModelRef, type Vec3 } from "./format";
import type { ModelSize } from "./template";
import { boxOfEdges, dropCovered, lineOf, nameView, placeDir, placePoint, project, resolveAttach, unproject, type MPart, type P2, type RawView, type VEdge, type VHole, type ViewGeom } from "./geometry";

export interface ModelHole { part: string; face: string; center: Vec3; axis: Vec3; diameter: number; depth: number; through: boolean; callout?: string }
export interface BomLine { item: string; name: string; quantity: number; partNumber?: string; description?: string; material?: string; supplier?: string; kind?: string; instances: string[] }
export interface ModelProps { name: string; material?: string; /** kg */ mass?: number | null; partNumber?: string; revision?: string; description?: string; /** mm³ */ volume?: number }
export interface CutTable { name: string; rows: { item: number; qty: number; description: string; kind?: string; length: number; angle1: number; angle2: number }[] }
export type FlatCurve = { kind: "line"; a: P2; b: P2 } | { kind: "circle"; c: P2; r: number } | { kind: "arc"; c: P2; r: number; start: number; end: number } | { kind: "poly"; points: P2[]; closed?: boolean };
export interface FlatModel { id: string; name: string; thickness: number; pieces: { name?: string; body: string; curves: FlatCurve[]; bends: { id: string; a: P2; b: P2; angle: number; up: boolean; radius: number }[]; bbox: [number, number, number, number] }[] }

export interface ViewRequest { parts?: string[] | null; hidden: boolean; section?: { origin: Vec3; normal: Vec3; uncut?: string[] } | null; explode?: string }

export interface DrawingModel {
  kind: "part" | "assembly";
  name: string;
  /** changes whenever the model's shape or placement does */
  revision: string;
  /** the parts where they stand (with a saved exploded view's offsets when one is named) */
  parts(explode?: string): MPart[];
  view(frame: Frame3, req: ViewRequest): Promise<RawView>;
  holes?(): Promise<ModelHole[]>;
  bom?(): Promise<BomLine[]>;
  props?(): Promise<ModelProps>;
  cutLists?(): Promise<CutTable[]>;
  flats?(): Promise<FlatModel[]>;
}

export interface MechData {
  views: { [viewId: string]: ViewGeom };
  boms: { [docId: string]: BomLine[] };
  props: { [docId: string]: ModelProps };
  cutLists: { [docId: string]: CutTable[] };
  /** why a model could not be read, by document */
  missing: { [docId: string]: string };
  problems: string[];
}

/** Views already projected, by what they were asked for. */
export class MechCache {
  private map = new Map<string, ViewGeom>();
  constructor(private max = 64) {}
  get(key: string): ViewGeom | undefined { const v = this.map.get(key); if (v) { this.map.delete(key); this.map.set(key, v); } return v; }
  set(key: string, v: ViewGeom): void { this.map.set(key, v); while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string); }
  get size(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
}

const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const round = (f: Frame3): string => [f.x, f.y, f.z].map((v) => v.map((n) => n.toFixed(6)).join(",")).join(";");
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const neg = (a: Vec3): Vec3 => [-a[0], -a[1], -a[2]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** The plane of a section or auxiliary view: looking square at the line a → b of the parent view. */
export function lineFrame(p: Frame3, a: P2, b: P2, flip: boolean): { frame: Frame3; shares: "u" | "v" | null } {
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, d: P2 = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
  const D = add(scale(p.x, d[0]), scale(p.y, d[1]));
  // the arrows point the way one looks: to the left of a → b, or to the right when flipped
  const n: P2 = flip ? [d[1], -d[0]] : [-d[1], d[0]];
  const sight = add(scale(p.x, n[0]), scale(p.y, n[1])), z = neg(sight);
  if (Math.abs(d[1]) > Math.abs(d[0])) { const y = dot(D, p.y) >= 0 ? D : neg(D); return { frame: { x: cross(y, z), y, z }, shares: Math.abs(d[0]) < 1e-6 ? "v" : null }; }
  const x = dot(D, p.x) >= 0 ? D : neg(D);
  return { frame: { x, y: cross(z, x), z }, shares: Math.abs(d[1]) < 1e-6 ? "u" : null };
}

/** The plane a view item is seen in, given its parent's. */
export function frameOfView(doc: ItemDoc, it: Item, parent: ViewGeom | undefined): Frame3 | null {
  if (it.type === "model_view") return orientationFrame(typeof it.orientation === "string" ? it.orientation : "front", it.frame);
  if (!parent) return null;
  if (it.type === "projected_view") return projectedFrame(parent.frame, String(it.direction), projectionOf(doc));
  if (it.type === "model_detail") return parent.frame;
  if (it.type === "model_section") return lineFrame(parent.frame, it.a as unknown as P2, it.b as unknown as P2, it.flip === true).frame;
  if (it.type === "aux_view") {
    const at = resolveAttach(parent, it.edge as Attach), l = at && at.all ? lineOf(at.all) : null;
    return l ? lineFrame(parent.frame, l[0], l[1], it.flip === true).frame : null;
  }
  return null;
}

function flatGeom(f: FlatModel, body?: string): ViewGeom | null {
  const piece = f.pieces.find((p) => !body || p.body === body) || f.pieces[0];
  if (!piece) return null;
  const edges: VEdge[] = [];
  const base = { part: piece.body, visible: true, kind: "sharp" as const };
  for (const c of piece.curves) {
    if (c.kind === "line") edges.push({ ...base, geom: "line", pts: [c.a[0], c.a[1], c.b[0], c.b[1]] });
    else if (c.kind === "poly") { const pts: number[] = []; for (const p of c.points) pts.push(p[0], p[1]); if (c.closed && c.points.length) pts.push(c.points[0][0], c.points[0][1]); if (pts.length >= 4) edges.push({ ...base, geom: "curve", pts }); }
    else {
      const a0 = c.kind === "circle" ? 0 : c.start; let a1 = c.kind === "circle" ? 2 * Math.PI : c.end; if (a1 <= a0) a1 += 2 * Math.PI;
      const n = Math.max(8, Math.ceil((a1 - a0) / (Math.PI / 24))), pts: number[] = [];
      for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * i / n; pts.push(c.c[0] + c.r * Math.cos(a), c.c[1] + c.r * Math.sin(a)); }
      edges.push({ ...base, geom: c.kind === "circle" ? "circle" : "arc", pts, c: c.c, r: c.r });
    }
  }
  const holes: VHole[] = piece.curves.filter((c): c is Extract<FlatCurve, { kind: "circle" }> => c.kind === "circle").map((c, i) => ({ part: piece.body, face: `flat:${i}`, c: c.c, d: 2 * c.r, depth: f.thickness, through: true }));
  return { frame: orientationFrame("top"), edges, box: boxOfEdges(edges), cuts: [], vertices: [], holes, parts: {}, problems: [], bends: piece.bends };
}

/** Everything the drawing's mechanical items read from their models. */
export async function generateMech(doc: ItemDoc, modelFor: (ref: ModelRef) => Promise<DrawingModel | null | string>, cache: MechCache = new MechCache()): Promise<MechData> {
  const data: MechData = { views: {}, boms: {}, props: {}, cutLists: {}, missing: {}, problems: [] };
  const models = new Map<string, DrawingModel | null>();
  const model = async (ref: ModelRef | null): Promise<DrawingModel | null> => {
    if (!ref) return null;
    if (models.has(ref.docId)) return models.get(ref.docId)!;
    let m: DrawingModel | null | string;
    try { m = await modelFor(ref); } catch (e) { m = e instanceof Error ? e.message : String(e); }
    if (typeof m === "string" || !m) { data.missing[ref.docId] = typeof m === "string" ? m : `The ${ref.kind === "assembly" ? "assembly" : "part studio"} ${ref.path || ref.docId} could not be read.`; data.problems.push(data.missing[ref.docId]); m = null; }
    models.set(ref.docId, m);
    return m;
  };
  const holesOf = new Map<string, Promise<ModelHole[]>>();

  for (const it of viewOrder(doc)) {
    const ref = modelOf(doc, it), m = await model(ref);
    if (!m || !ref) continue;
    const parent = typeof it.of === "string" ? data.views[it.of] : undefined;
    try {
      if (it.type === "model_view" && typeof it.flat === "string" && m.flats) {
        const flats = await m.flats(), f = flats.find((x) => x.id === it.flat || x.name === it.flat) || flats[0];
        const g = f ? flatGeom(f, typeof it.flatBody === "string" ? it.flatBody : undefined) : null;
        if (g) { data.views[it.id] = g; continue; }
        data.problems.push(`${it.name || it.id}: the model has no sheet metal flat pattern.`); continue;
      }
      const frame = frameOfView(doc, it, parent);
      if (!frame) { data.problems.push(`${it.name || it.id}: the view it is made from could not be drawn.`); continue; }
      if (it.type === "model_detail") {
        const c = it.center as unknown as P2;
        data.views[it.id] = { ...parent!, clip: { c: [c[0], c[1]], r: num(it.radius, 10) } };
        continue;
      }
      // what the base view shows is what its children show
      let root: Item = it; for (let i = 0; i < 12 && root.type !== "model_view" && typeof root.of === "string" && doc.items.get(root.of); i++) root = doc.items.get(root.of)!;
      const explode = typeof root.explode === "string" && root.explode ? root.explode : undefined;
      const all = m.parts(explode);
      const wanted = Array.isArray(root.bodies) && root.bodies.length ? new Set(root.bodies.map(String)) : null;
      const parts = wanted ? all.filter((p) => wanted.has(p.id) || wanted.has(p.owner) || wanted.has(p.body) || wanted.has(p.name)) : all;
      let section: ViewRequest["section"] = null;
      if (it.type === "model_section" && parent) {
        const a = it.a as unknown as P2;
        section = { origin: unproject(parent.frame, a[0], a[1]), normal: frame.z, uncut: Array.isArray(it.uncut) ? it.uncut.map(String) : undefined };
      }
      const hidden = it.hidden === true;
      const key = JSON.stringify([ref.docId, m.revision, round(frame), hidden, section, explode || "", wanted ? [...wanted].sort() : null]);
      let g = cache.get(key);
      if (!g) {
        const raw = await m.view(frame, { parts: wanted ? parts.map((p) => p.id) : null, hidden, section, explode });
        const named = nameView(raw, parts, frame);
        const edges = dropCovered(named.edges);
        if (!holesOf.has(ref.docId)) holesOf.set(ref.docId, m.holes ? m.holes().catch(() => []) : Promise.resolve([]));
        const holes: VHole[] = [];
        const ids = new Map(parts.map((p) => [p.id, p]));
        for (const h of await holesOf.get(ref.docId)!) {
          const p = ids.get(h.part); if (!p) continue;
          // a hole is a circle in the view when its axis runs at the eye
          if (Math.abs(dot(placeDir(p.transform, h.axis), frame.z)) < 0.9999) continue;
          const c = project(frame, placePoint(p.transform, h.center[0], h.center[1], h.center[2]));
          holes.push({ part: h.part, face: h.face, c: [c[0], c[1]], d: h.diameter, depth: h.depth, through: h.through, callout: h.callout });
        }
        g = { frame, edges, box: boxOfEdges(edges) || raw.box, cuts: raw.cuts, vertices: named.vertices, holes, parts: named.parts, problems: raw.problems };
        cache.set(key, g);
      }
      const crop = Array.isArray(it.crop) && it.crop.length === 4 && it.crop.every((n) => typeof n === "number") ? (it.crop as number[]) : null;
      data.views[it.id] = crop ? { ...g, clip: { box: [Math.min(crop[0], crop[2]), Math.min(crop[1], crop[3]), Math.max(crop[0], crop[2]), Math.max(crop[1], crop[3])] } } : g;
      for (const p of g.problems) data.problems.push(`${it.name || it.id}: ${p}`);
    } catch (e) { data.problems.push(`${it.name || it.id} could not be drawn: ${e instanceof Error ? e.message : String(e)}`); }
  }

  // tables and the title block: every model something on a sheet reads
  const refs = new Map<string, ModelRef>();
  const set = doc.items.get("drawing"); if (set && isModelRef(set.model)) refs.set(set.model.docId, set.model);
  for (const it of doc.items.values()) if (!isViewType(it.type)) { const r = modelOf(doc, it); if (r && ["model_bom", "balloon", "cut_list"].includes(it.type)) refs.set(r.docId, r); }
  for (const ref of refs.values()) {
    const m = await model(ref); if (!m) continue;
    try { if (m.props) data.props[ref.docId] = await m.props(); } catch (e) { /* the title block keeps what was typed */ }
    const uses = (t: string[]) => [...doc.items.values()].some((i) => t.includes(i.type) && modelOf(doc, i)?.docId === ref.docId);
    try { if (m.bom && uses(["model_bom", "balloon"])) data.boms[ref.docId] = await m.bom(); } catch (e) { data.problems.push(`The bill of materials could not be read: ${e instanceof Error ? e.message : String(e)}`); }
    try { if (m.cutLists && uses(["cut_list"])) data.cutLists[ref.docId] = await m.cutLists(); } catch (e) { data.problems.push(`The cut list could not be read: ${e instanceof Error ? e.message : String(e)}`); }
  }
  data.problems = [...new Set(data.problems)];
  return data;
}

/** The revision of every model a drawing reads, as one string: when it changes the drawing is generated again. */
export function modelRefs(doc: ItemDoc): ModelRef[] {
  const out = new Map<string, ModelRef>();
  for (const it of doc.items.values()) { const r = it.type === "drawing" ? (isModelRef(it.model) ? it.model : null) : isModelRef(it.model) ? it.model : null; if (r) out.set(r.docId, r); }
  return [...out.values()];
}

/** The model's box and, for an assembly, its instances: what a new drawing is laid out for. */
export function modelSizeOf(m: Pick<DrawingModel, "kind" | "parts">): ModelSize {
  let box: ModelSize["box"] = null;
  const owners = new Map<string, string>();
  for (const p of m.parts()) {
    if (!owners.has(p.owner)) owners.set(p.owner, p.name);
    const b = p.mesh && p.mesh.bbox; if (!b || b.length < 6) continue;
    for (const x of [b[0], b[3]]) for (const y of [b[1], b[4]]) for (const z of [b[2], b[5]]) {
      const q = placePoint(p.transform, x, y, z);
      box = box ? [Math.min(box[0], q[0]), Math.min(box[1], q[1]), Math.min(box[2], q[2]), Math.max(box[3], q[0]), Math.max(box[4], q[1]), Math.max(box[5], q[2])] : [q[0], q[1], q[2], q[0], q[1], q[2]];
    }
  }
  return { box, instances: m.kind === "assembly" ? [...owners].map(([id, name]) => ({ id, name })) : undefined };
}
