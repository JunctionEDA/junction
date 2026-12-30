// regen.ts — regeneration: run the feature list, in order, into bodies.
//
// The engine keeps what every feature produced last time.  A feature is evaluated again only if it, or a
// feature before it, changed (id, type, suppression or parameters; a rename changes nothing): editing the
// tenth feature of twenty re-runs the last eleven, and moving the rollback bar back and forth re-runs nothing.
// A feature that fails leaves the model as it found it and the features after it still run.
//
// It talks to nothing but the kernel, so it runs the same in the worker (worker.ts) and in a node test.
import { stableJson } from "../../../shared/itemdoc/itemdoc";
import type { FeatureDefinition } from "../core/feature";
import { DEFAULT_PLANES, toWorld, turnFrame, type Frame, type GeomRef, type PlaneRef } from "../core/geometry";
import { curvePolylines, pointOf } from "../sketch/format";
import { ShapeIndex, type Kernel } from "./occ";
import type { BodyResult, DatumView, FeatureInput, FeatureReport, RegenResult, SketchView } from "./protocol";
import { qualityFor, tessellate, type MeshQuality } from "./tessellate";
import { FeatureError, type Body, type BodyTopo, type Datum, type EvalContext, type FaceNamer, type ModelState, type NamedShape, type Resolved, type Shape, type SketchGeometry } from "./types";

interface Deletable { delete(): void }
interface Entry { json: string; state: ModelState; owned: Deletable[]; report: FeatureReport; input?: FeatureInput }
/** How a feature's picks are found: by name (`resolveRef`), or, for a feature run again elsewhere (`ctx.rerun`), as its caller says. */
type Resolver = (state: ModelState, ref: GeomRef) => Resolved;

/** Features that bring geometry in as it is: a file from elsewhere is shown as it came, sound or not. */
const UNCHECKED = new Set(["import", "import-mesh"]);
const BROKEN = "This would not make a sound part: its faces would cross each other or leave it open. Try a smaller size, or fewer edges or faces at once.";
const EMPTY: ModelState = { bodies: [], sketches: {}, datums: {} };
let nextRev = 1;

/**
 * Default body names ("Part 2", "Surface 1") are numbered by a count that only goes up (ModelState.named): one
 * per body the features made so far, whether or not it is still there.  So a part keeps its name when a body
 * before it is merged into another, split or deleted (the count used to be of the bodies left, which renamed
 * every later part and could give two parts one name).  A feature that is suppressed or fails makes nothing,
 * but one set to make a new part (`operation: "new"`) keeps its number, so suppressing it and bringing it back
 * leaves the parts after it called what they were.  A name a person gave (document/part-items.ts) is the
 * document's and is laid over this by `namedBodies`.
 */
const countOf = (s: ModelState): { part: number; surface: number } => s.named || { part: s.bodies.filter((b) => !b.sheet).length, surface: s.bodies.filter((b) => b.sheet).length };
function reserved(before: ModelState, f: FeatureInput): ModelState {
  const p = f.params as { operation?: unknown } | null | undefined;
  if (!p || p.operation !== "new") return before;
  const n = countOf(before);
  return { ...before, named: { part: n.part + 1, surface: n.surface } };
}

/** Names for every face, edge and vertex of a shape.  An edge is named by the faces it lies between, a vertex by the faces that meet there. */
export function buildTopo(k: Kernel, shape: Shape, names: FaceNamer, featureId: string): BodyTopo {
  const faces = k.namedFaces(shape, names, featureId);
  const collect = (kind: "edge" | "vertex"): NamedShape[] => {
    const index = new ShapeIndex<number>(k);
    const shapes: Shape[] = [], around: Set<string>[] = [];
    for (const f of faces) {
      for (const s of k.sub(f.shape, kind)) {
        let i = index.get(s);
        if (i === undefined) { i = shapes.length; index.add(s, i); shapes.push(s); around.push(new Set()); }
        around[i].add(f.name);
      }
    }
    const out: (string | null)[] = around.map((set) => `${kind}(${Array.from(set).sort().join("|")})`);
    k.settleNames(shapes, out, `${featureId}:${kind}`, kind);
    return shapes.map((s, i) => ({ name: out[i]!, shape: s }));
  };
  return { faces, edges: collect("edge"), vertices: collect("vertex") };
}

/** What a feature is built from: while this is the same, and all before it, what was built of it holds. */
const keyOf = (f: FeatureInput): string => stableJson({ id: f.id, type: f.type, suppressed: !!f.suppressed, params: f.suppressed ? null : f.params });

export class RegenEngine {
  private entries: Entry[] = [];
  private readonly defs = new Map<string, FeatureDefinition>();
  /** the model after the last regeneration, for services (measure, export) */
  state: ModelState = EMPTY;
  /** engines of other feature lists a feature of this one builds (`ctx.build`: a Derived feature's source), by that feature's id */
  private readonly nested = new Map<string, { engine: RegenEngine; busy: boolean }>();

  /** `quality`: one tolerance for every body (a test, an export preview); by default each body gets what suits its size (tessellate.ts qualityFor). */
  constructor(readonly k: Kernel, defs: readonly FeatureDefinition[], private quality?: MeshQuality) {
    for (const d of defs) this.defs.set(d.type, d);
  }

  private drop(from: number): void {
    for (const e of this.entries.splice(from)) for (const o of e.owned.reverse()) { try { o.delete(); } catch (x) { /* already gone */ } }
  }
  dispose(): void { this.drop(0); this.state = EMPTY; for (const n of this.nested.values()) n.engine.dispose(); this.nested.clear(); }
  /**
   * Build another feature list for the feature `key` and return its model: `ctx.build`.  The engine is kept, so
   * the next time only what changed in that list is built again; no meshes are made.  The model belongs to the
   * nested engine: a feature copies what it takes from it.
   */
  private async buildNested(key: string, features: readonly FeatureInput[], rollback: number): Promise<{ state: ModelState; reports: FeatureReport[] }> {
    let n = this.nested.get(key);
    // a list that is being built already (two engines' worth of the same feature at once) gets an engine of its own
    const spare = !!n && n.busy;
    if (!n || spare) { n = { engine: new RegenEngine(this.k, Array.from(this.defs.values()), this.quality), busy: false }; if (!spare) this.nested.set(key, n); }
    const scope = this.k.scope;
    n.busy = true;
    try { const r = await n.engine.regenerate(features, rollback, "none"); return { state: n.engine.state, reports: r.features }; }
    finally { n.busy = false; this.k.scope = scope; if (spare) n.engine.dispose(); }
  }

  /** How many features of a list, from its start on, are built already as they stand there. */
  built(features: readonly (FeatureInput | string)[]): number {
    let n = 0;
    for (const f of features) { if (n >= this.entries.length || this.entries[n].json !== (typeof f === "string" ? f : keyOf(f))) break; n++; }
    return n;
  }

  /** The model just before a feature was built, as the last regeneration has it (null: no such feature built). */
  before(featureId: string): ModelState | null {
    const i = this.entries.findIndex((e) => e.report.id === featureId);
    return i < 0 ? null : i ? this.entries[i - 1].state : EMPTY;
  }

  /**
   * Build `features[0 .. rollback)`.  `have` lists the body revisions the caller already holds meshes for.
   * `progress` is called before each feature that is evaluated.
   */
  async regenerate(features: readonly FeatureInput[], rollback: number, have: readonly number[] | "none" = [], progress?: (index: number, featureId: string) => void): Promise<RegenResult> {
    const t0 = Date.now();
    const built = Math.max(0, Math.min(rollback, features.length));
    const jsons = features.map(keyOf), valid = this.built(jsons);
    // Everything from the first change on is stale.  What lies beyond the rollback bar stays cached for as long
    // as nothing before it changed, so moving the bar costs nothing.
    if (valid < this.entries.length) this.drop(valid);
    const rebuiltFrom = valid >= built ? features.length : valid;

    for (let i = this.entries.length; i < built; i++) {
      const f = features[i];
      const before = i ? this.entries[i - 1].state : EMPTY;
      if (f.suppressed) { this.entries.push({ json: jsons[i], state: reserved(before, f), owned: [], report: { id: f.id, status: "suppressed" } }); continue; }
      progress?.(i, f.id);
      this.entries.push(await this.run(f, jsons[i], before));
    }

    const state = built ? this.entries[built - 1].state : EMPTY;
    this.state = state;
    // a nested engine whose feature is gone from the list is let go
    if (this.nested.size) { const ids = new Set(features.map((f) => f.id)); for (const [key, n] of Array.from(this.nested)) if (!ids.has(key.split("#")[0]) && !n.busy) { n.engine.dispose(); this.nested.delete(key); } }
    const reports: FeatureReport[] = features.map((f, i) => {
      if (i >= built) return { id: f.id, status: "rolled-back" };
      const r = this.entries[i].report;
      return i < valid ? { ...r, cached: true, ms: undefined } : r;
    });

    const haveSet = new Set(have === "none" ? [] : have);
    const bodies: BodyResult[] = state.bodies.map((b) => {
      const out: BodyResult = { id: b.id, name: b.name, createdBy: b.createdBy, rev: b.rev, ...(b.reference ? { reference: true as const } : {}), ...(b.sheet ? { sheet: true as const } : {}) };
      if (have !== "none" && !haveSet.has(b.rev)) out.mesh = this.k.withScope(() => tessellate(this.k, b, this.quality || qualityFor(this.k, b)));
      return out;
    });
    const sketches = Object.values(state.sketches).map(sketchView);
    const datums = Object.values(state.datums || {}).map((d): DatumView => { const v: Datum = { ...d }; delete v.shape; return v; });
    return { features: reports, bodies, sketches, datums, rebuiltFrom, ms: Date.now() - t0 };
  }

  private async run(f: FeatureInput, json: string, before: ModelState, resolver: Resolver = resolveRef): Promise<Entry> {
    const k = this.k;
    // a family of types built by one definition: "script:<id>.<hash>" is the "script" feature (features/script.ts)
    const def = this.defs.get(f.type) || (f.type.includes(":") ? this.defs.get(f.type.slice(0, f.type.indexOf(":"))) : undefined);
    const datums: NonNullable<ModelState["datums"]> = { ...(before.datums || {}) };
    const state: ModelState = { bodies: before.bodies.slice(), sketches: { ...before.sketches }, datums, extras: before.extras, named: countOf(before) };
    const owned: Deletable[] = [], temp: Deletable[] = [], notes: string[] = [], infos: string[] = [];
    const handles: NonNullable<FeatureReport["handles"]> = [];
    const t0 = Date.now();
    // a body with no solid in it is a surface (types.ts Body.sheet): the shape says so, not the feature
    const made = (body: Body) => {
      owned.push(body.shape);
      const sheet = !body.reference && !k.withScope(() => k.sub(body.shape, "solid").length);
      if (sheet) body.sheet = true; else delete body.sheet;
      return body;
    };
    const sheetLike = (shape: Shape) => !k.withScope(() => k.sub(shape, "solid").length);
    // every wrapper the helpers hand out while this feature runs lives exactly as long as its cached result
    k.scope = owned;
    const ctx: EvalContext = {
      oc: k.oc, k, feature: { id: f.id, type: f.type, name: f.name },
      bodies: () => (state.bodies.some((b) => b.reference || b.sheet) ? state.bodies.filter((b) => !b.reference && !b.sheet) : state.bodies),
      allBodies: () => state.bodies,
      body: (id) => state.bodies.find((b) => b.id === id),
      addBody: (shape, names, o = {}) => {
        let id = o.suffix ? `${f.id}:${o.suffix}` : f.id;
        for (let n = 2; state.bodies.some((b) => b.id === id); n++) id = `${f.id}:${o.suffix ? o.suffix + "." : ""}${n}`;
        // the count goes up for every body made, named or not, so a default name is never given twice (see `countOf`)
        const surface = !o.reference && sheetLike(shape), n = state.named!;
        state.named = surface ? { part: n.part, surface: n.surface + 1 } : { part: n.part + 1, surface: n.surface };
        const body = made({ id, name: o.name || (surface ? `Surface ${state.named.surface}` : `Part ${state.named.part}`), rev: nextRev++, shape, topo: buildTopo(k, shape, names, f.id), createdBy: f.id, ...(o.reference ? { reference: true } : {}) });
        state.bodies.push(body);
        return body;
      },
      replaceBody: (body, shape, names) => {
        const i = state.bodies.indexOf(body);
        if (i < 0) throw new Error("replaceBody: the body is not in the model");
        const next = made({ ...body, rev: nextRev++, shape, topo: buildTopo(k, shape, names, f.id) });
        state.bodies[i] = next;
        return next;
      },
      removeBody: (body) => { const i = state.bodies.indexOf(body); if (i >= 0) state.bodies.splice(i, 1); },
      sketch: (id) => {
        const s = state.sketches[id];
        if (!s) throw new FeatureError("The sketch this feature uses is missing, suppressed or failed.");
        return s;
      },
      setSketch: (s) => { state.sketches[s.featureId] = s; },
      datum: (id) => {
        const d = datums[id];
        if (!d) throw new FeatureError("The reference geometry this feature uses is missing, suppressed or failed.");
        return d;
      },
      setDatum: (d) => { datums[d.featureId] = d; },
      extra: <T>(key: string) => (state.extras ? state.extras[key] as T | undefined : undefined),
      setExtra: (key, value) => { state.extras = { ...(state.extras || {}), [key]: value }; },
      history: (id) => {
        const i = this.entries.findIndex((e) => e.report.id === id);
        return i < 0 ? null : { before: i ? this.entries[i - 1].state : EMPTY, after: this.entries[i].state, status: this.entries[i].report.status };
      },
      resolve: (ref) => resolver(state, ref),
      frameOf: (plane) => frameOf(k, state, plane, resolver),
      rerun: async (seedId, o) => {
        const e = this.entries.find((x) => x.report.id === seedId);
        if (!e || !e.input) throw new FeatureError("A feature to copy is not above this one in the list. Move it up, or pick another.");
        const scope = k.scope;
        try {
          const r = await this.run({ ...e.input, id: o.id }, "", { ...state, bodies: o.bodies.slice() }, o.resolve);
          owned.push(...r.owned);
          if (r.report.status === "error") throw new FeatureError(r.report.message || "The feature could not be built there.");
          return { state: r.state, warning: r.report.status === "warning" ? r.report.message : undefined };
        } finally { k.scope = scope; }
      },
      own: (o) => { owned.push(o); return o; },
      tmp: (o) => { temp.push(o); return o; },
      fail: (m) => new FeatureError(m),
      warn: (m) => { notes.push(m); },
      info: (m) => { infos.push(m); },
      handle: (h) => { handles.push(h); },
      build: (features, rollback, key) => this.buildNested(key ? `${f.id}#${key}` : f.id, features, rollback),
    };
    let report: FeatureReport;
    let result = state;
    try {
      if (!def) throw new FeatureError(`This Junction does not know the feature type "${f.type}". Reload the page to update.`);
      await def.evaluate(ctx, f.params);
      // a result the kernel handed back broken is no result: the feature fails and the model stays as it was
      if (!UNCHECKED.has(f.type)) for (const b of state.bodies) {
        if (b.reference || before.bodies.includes(b)) continue;
        if (!k.sound(b.shape)) throw new FeatureError(BROKEN);
      }
      report = notes.length ? { id: f.id, status: "warning", message: notes.join(" ") } : { id: f.id, status: "ok" };
    } catch (e) {
      // the model stays as the feature found it (a feature that would have made a new part keeps its number); what it had made so far is released
      result = reserved(before, f);
      for (const o of owned.splice(0).reverse()) { try { o.delete(); } catch (x) { /* already gone */ } }
      report = { id: f.id, status: "error", message: e instanceof FeatureError ? e.message : `Internal error: ${k.describe(e)}` };
    }
    k.scope = null;
    for (const o of temp.reverse()) { try { o.delete(); } catch (x) { /* already gone */ } }
    if (handles.length) report.handles = handles;
    if (infos.length && report.status !== "error") report.info = infos.join(" · ");
    report.ms = Date.now() - t0;
    return { json, state: result, owned, report, input: f };
  }
}

export function resolveRef(state: ModelState, ref: GeomRef): Resolved {
  const group = (b: Body) => (ref.kind === "face" ? b.topo.faces : ref.kind === "edge" ? b.topo.edges : b.topo.vertices);
  const home = state.bodies.find((b) => b.id === ref.body);
  for (const b of home ? [home, ...state.bodies.filter((x) => x !== home)] : state.bodies) {
    const hit = group(b).find((n) => n.name === ref.name);
    if (hit) return { kind: ref.kind, body: b, shape: hit.shape, name: hit.name };
  }
  throw new FeatureError(`${ref.kind === "edge" ? "An" : "A"} ${ref.kind} this feature refers to no longer exists. Edit the feature and pick it again.`);
}

export function frameOf(k: Kernel, state: ModelState, plane: PlaneRef, resolver: Resolver = resolveRef): Frame {
  const frame = ((): Frame => {
    if (!plane || plane.kind === "plane") {
      const p = DEFAULT_PLANES[(plane && plane.plane) || "top"];
      if (!p) throw new FeatureError("The sketch plane is not one of Top, Front or Right.");
      return p.frame;
    }
    if (plane.kind === "datum") {
      const d = state.datums && state.datums[plane.feature];
      if (!d || d.kind !== "plane" || !d.frame) throw new FeatureError("The reference plane this sketch is on is missing, suppressed or failed.");
      return d.frame;
    }
    const r = resolver(state, plane.ref);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const f = r.kind === "face" ? k.faceFrame(r.shape as any) : null;
    if (!f) throw new FeatureError("A sketch needs a flat face. Pick a planar face or one of the default planes.");
    return f;
  })();
  // the OPT-IN turn of the frame (x_axis, flip_y on the plane reference, core/geometry.ts turnFrame); a plane
  // reference without one gets the very frame resolved above, so nothing stored before these keys existed moves
  if (!plane || (plane.x_axis === undefined && plane.flip_y !== true)) return frame;
  const turned = turnFrame(frame, plane);
  if (typeof turned === "string") throw new FeatureError(`The sketch plane's ${turned}.`);
  return turned;
}

/** A sketch as the page draws it. */
export function sketchView(s: SketchGeometry): SketchView {
  const curves: SketchView["curves"] = [], points: SketchView["points"] = [];
  for (const id of Object.keys(s.data.entities).sort()) {
    const e = s.data.entities[id];
    if (e.type === "point") { const p = pointOf(s.data, id); if (p) points.push({ entity: id, position: toWorld(s.frame, p) }); continue; }
    for (const pts of curvePolylines(s.data, e)) {   // text: a polyline per stroke
      if (pts.length < 2) continue;
      const out = new Float32Array(pts.length * 3);
      pts.forEach((p, i) => { const w = toWorld(s.frame, p); out[i * 3] = w[0]; out[i * 3 + 1] = w[1]; out[i * 3 + 2] = w[2]; });
      curves.push({ entity: id, construction: !!e.construction, points: out });
    }
  }
  const flat = (poly: readonly [number, number][]) => { const a = new Float32Array(poly.length * 2); poly.forEach((p, i) => { a[i * 2] = p[0]; a[i * 2 + 1] = p[1]; }); return a; };
  const regions = s.regions.map((r) => ({ id: r.id, outer: flat(r.region.outer.polygon), holes: r.region.holes.map((h) => flat(h.polygon)) }));
  return { featureId: s.featureId, frame: s.frame, curves, points, regions, open: s.open };
}

/** Every buffer of a result, for postMessage's transfer list. */
export function resultBuffers(r: RegenResult): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  for (const b of r.bodies) if (b.mesh) for (const a of [b.mesh.positions, b.mesh.normals, b.mesh.indices, b.mesh.faces.start, b.mesh.faces.count, b.mesh.edges.positions, b.mesh.edges.start, b.mesh.edges.count, b.mesh.vertices.positions]) out.push(a.buffer as ArrayBuffer);
  for (const s of r.sketches) { for (const c of s.curves) out.push(c.points.buffer as ArrayBuffer); for (const g of s.regions) { out.push(g.outer.buffer as ArrayBuffer); for (const h of g.holes) out.push(h.buffer as ArrayBuffer); } }
  return out;
}
