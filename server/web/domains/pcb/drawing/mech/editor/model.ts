// editor/model.ts — the page's model backend of a drawing: a part studio or an assembly as a drawing reads it
// (../generate.ts DrawingModel), built on this page and kept live.
//
// The assistant's host builds the model in its own process (mechanical/mcp/drawing-model.ts).  A page has the
// modelling kernel in workers, so the model is read the way an assembly reads its parts (assembly/sources): the
// source documents are joined on the collaboration socket, each part studio is built in a pooled worker (or
// drawn from the cache of a build made before), and every edit to them arrives here as it is made.
//
//   part studio   its bodies; a view is the worker's own "drawing-view" of the model it holds, its holes
//                 "drawing-holes", its mass "mass-properties"
//   assembly      every part where the assembly's document places it (solved placements are stored), read as
//                 the "assembly" source reads a sub-assembly; a view is one worker's "drawing-view" of the parts'
//                 B-reps (read once per build of their source: "body-brep") at those places
//
// A model's `revision` changes exactly when its geometry or placement does, so views already projected are kept
// (../generate.ts MechCache) for as long as nothing they show has changed.
import type { ItemDoc, Json } from "../../../../../shared/itemdoc/itemdoc";
import { KernelClient, densities, featuresOf, materialOf, partNamesOf, type BodyMesh } from "../../../../mechanical/api";
import { buildKey, configurationOf, instancesOf, isInstance, pinOf, type InstanceItem, type InstanceSource } from "../../../../assembly/document/format";
import { combinedBom } from "../../../../assembly/services/bom";
import { SourceManager } from "../../../../assembly/sources/manager";
import type { SourceHandle, SourcePiece } from "../../../../assembly/sources/types";
import type { Frame3, ModelRef, Vec3 } from "../format";
import type { BomLine, CutTable, DrawingModel, FlatModel, ModelHole, ModelProps, ViewRequest } from "../generate";
import type { MPart, RawView } from "../geometry";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface DocEntry { docId: string; path: string; docType: string }
/** What `modelFor` answers while a model's source is still being opened or built. */
export const BUILDING = "The model is being built.";

const stem = (p: string): string => (p.split("/").pop() || p).replace(/\.[^.]+$/, "");
const textHash = (s: string): string => {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 + c, 2246822519) ^ (h2 >>> 13); }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36) + s.length.toString(36);
};
const moved = (t: readonly number[] | null, d: unknown): number[] | null => {
  if (!Array.isArray(d) || d.length !== 3 || !(d[0] || d[1] || d[2])) return t ? Array.from(t) : null;
  const m = t && t.length === 12 ? Array.from(t) : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  m[3] += Number(d[0]) || 0; m[7] += Number(d[1]) || 0; m[11] += Number(d[2]) || 0;
  return m;
};

/** One solid of an assembly where it stands, and the source document that holds its B-rep (null: not found). */
interface Placed { id: string; owner: string; name: string; body: string; mesh: BodyMesh; transform: number[] | null; origin: { handle: SourceHandle; kind: string; docId: string; source: InstanceSource; body: string } | null }
interface Breps { rev: string; bodies: Map<string, { brep: string; key: string }> }
interface Held { kind: "part" | "assembly"; handle: SourceHandle; rev: string; model: DrawingModel | null }

export class PageModels {
  readonly manager: SourceManager;
  private readonly held = new Map<string, Held>();
  private readonly meshIds = new WeakMap<object, number>();
  private meshSeq = 0;
  private readonly breps = new Map<string, Breps>();
  /** the worker that projects an assembly's views: one of its own, so that it is never retired under a view */
  private hlr: KernelClient | null = null;
  private sent = new Set<string>();
  private closed = false;

  /** `self` is the drawing's own document id; `changed` is called when any model the drawing reads changed or finished building. */
  constructor(self: string, signedIn: boolean, private docs: readonly DocEntry[], changed: () => void) {
    this.manager = new SourceManager(self, signedIn, () => { if (!this.closed) changed(); });
  }
  setDocs(docs: readonly DocEntry[]): void { this.docs = docs; }
  dispose(): void { this.closed = true; this.manager.dispose(); if (this.hlr) this.hlr.dispose(); this.hlr = null; this.held.clear(); this.breps.clear(); }

  /** How many part studios are being built right now, and why the kernel failed if it did. */
  get activity(): { building: number; failure: string | null } { return this.manager.activity; }

  private meshId(mesh: object): number { let n = this.meshIds.get(mesh); if (!n) { n = ++this.meshSeq; this.meshIds.set(mesh, n); } return n; }
  private revOf(pieces: readonly SourcePiece[]): string {
    return pieces.map((p) => `${p.id}:${this.meshId(p.mesh)}:${p.transform ? p.transform.map((v) => +v.toFixed(6)).join(",") : ""}`).join(";");
  }

  /** Keep only the models these references name open. */
  sync(refs: readonly ModelRef[]): void {
    const want = new Set(refs.map((r) => r.docId));
    for (const [id, h] of Array.from(this.held)) if (!want.has(id)) { this.manager.release(h.kind, id, "drawing"); this.held.delete(id); }
  }

  /** Whether a model is still on its way (its source is being opened or built). */
  loading(ref: ModelRef): boolean { const h = this.held.get(ref.docId); return !h || h.handle.snapshot().status === "loading"; }

  /** The model a drawing names: the model, BUILDING while it is on its way, or why it cannot be read. */
  async modelFor(ref: ModelRef): Promise<DrawingModel | string> {
    const entry = this.docs.find((d) => d.docId === ref.docId);
    const want = ref.kind === "assembly" ? "assembly" : "part_studio";
    if (!entry || entry.docType !== want) return `The ${ref.kind === "assembly" ? "assembly" : "part studio"} this drawing is of (${ref.path || ref.docId}) is no longer in the project.`;
    let h = this.held.get(ref.docId);
    if (!h) { h = { kind: ref.kind, handle: this.manager.hold(ref.kind, ref.docId, "drawing"), rev: "", model: null }; this.held.set(ref.docId, h); }
    const snap = h.handle.snapshot();
    if (snap.status === "loading") return BUILDING;
    if (snap.status === "error" && !snap.pieces.length) return snap.message || `The ${ref.kind === "assembly" ? "assembly" : "part studio"} could not be built.`;
    const rev = this.revOf(snap.pieces) + (ref.kind === "assembly" ? "|" + this.explodeRev(h.handle) : "");
    if (!h.model || h.rev !== rev) { h.rev = rev; h.model = ref.kind === "assembly" ? this.assemblyModel(entry, h.handle, rev) : this.partModel(entry, h.handle, rev); }
    return h.model;
  }

  // ---------------------------------------------------------------- a part studio

  private partModel(entry: DocEntry, handle: SourceHandle, revision: string): DrawingModel {
    const pieces = handle.snapshot().pieces.slice();
    const ids = pieces.map((p) => p.id);
    const kernel = async (): Promise<KernelClient> => {
      const k = handle.ensureKernel ? await handle.ensureKernel() : null;
      if (!k) throw new Error(handle.snapshot().message || this.manager.activity.failure || "The part studio could not be built.");
      return k;
    };
    const once = <T>(run: () => Promise<T>): (() => Promise<T>) => { let p: Promise<T> | null = null; return () => (p || (p = run().catch((e) => { p = null; throw e; }))); };
    const doc = (): ItemDoc | null => (handle.doc ? handle.doc() : null);
    const parts: MPart[] = pieces.map((p) => ({ id: p.id, name: p.name, owner: p.id, body: p.id, mesh: p.mesh as unknown as MPart["mesh"], transform: null }));
    return {
      kind: "part", name: stem(entry.path), revision,
      parts: () => parts,
      view: async (frame: Frame3, req: ViewRequest): Promise<RawView> => {
        const k = await kernel();
        return await k.call("drawing-view", { frame, bodies: req.parts && req.parts.length ? req.parts : ids, hidden: req.hidden, section: req.section || null } as unknown as Json) as unknown as RawView;
      },
      holes: once(async (): Promise<ModelHole[]> => {
        const k = await kernel(), d = doc();
        const r = await k.call("drawing-holes", { bodies: ids } as unknown as Json) as unknown as { holes: { body: string; face: string; center: Vec3; axis: Vec3; diameter: number; depth: number; through: boolean }[] };
        // a tapped hole is called out by its thread: the Hole feature says so
        const tapped = d ? featuresOf(d).filter((f) => f.featureType === "hole" && f.params && (f.params as any).fit === "tapped" && typeof (f.params as any).standard === "string" && (f.params as any).standard !== "custom") : [];
        return r.holes.map((h) => { const f = tapped.find((t) => h.face.startsWith(t.id + ":")); return { part: h.body, face: h.face, center: h.center, axis: h.axis, diameter: h.diameter, depth: h.depth, through: h.through, callout: f ? String((f.params as any).standard) : undefined }; });
      }),
      props: once(async (): Promise<ModelProps> => {
        const d = doc(), names = d ? partNamesOf(d) : {};
        const real = pieces.filter((p) => !p.reference);
        const mats = d ? Array.from(new Set(real.map((p) => materialOf(d, p.id)?.name).filter(Boolean) as string[])) : [];
        let mass: number | null = null, volume: number | undefined;
        try { const k = await kernel(); const m: any = await k.call("mass-properties", { bodies: null, density: d ? densities(d) : {} } as unknown as Json); mass = m.total.mass; volume = m.total.volume; } catch (e) { mass = null; }
        return { name: real.length === 1 ? names[real[0].id] || stem(entry.path) : stem(entry.path), material: mats.join(", ") || undefined, mass, volume };
      }),
      cutLists: once(async (): Promise<CutTable[]> => { const k = await kernel(); const r: any = await k.call("frame-cut-list", {} as Json); return (r.tables || []).map((t: any) => ({ name: t.name, rows: t.rows })); }),
      flats: once(async (): Promise<FlatModel[]> => { const k = await kernel(); const r: any = await k.call("sm-flat-pattern", {} as Json); return (r.models || []).map((m: any) => ({ id: m.id, name: m.name, thickness: m.thickness, pieces: m.pieces.map((p: any) => ({ name: p.name, body: p.body, curves: p.curves, bends: p.bends, bbox: p.bbox })) })); }),
    };
  }

  // ---------------------------------------------------------------- an assembly

  private explodesOf(handle: SourceHandle): { id: string; name: string; offsets: { [instance: string]: unknown } }[] {
    const doc = handle.doc ? handle.doc() : null;
    if (!doc) return [];
    return [...doc.items.values()].filter((i) => i.type === "explode" && i.offsets && typeof i.offsets === "object").map((i) => ({ id: i.id, name: String(i.name || ""), offsets: i.offsets as { [k: string]: unknown } }));
  }
  private explodeRev(handle: SourceHandle): string { const e = this.explodesOf(handle); return e.length ? textHash(JSON.stringify(e)) : ""; }

  /** Where a piece of an assembly comes from: its instance, followed down through sub-assemblies to a part studio's body or a board's solid. */
  private origin(handle: SourceHandle, pieceId: string): Placed["origin"] {
    const cut = pieceId.indexOf("/"), doc = handle.doc ? handle.doc() : null;
    const inst = cut > 0 && doc ? doc.items.get(pieceId.slice(0, cut)) : undefined;
    if (!isInstance(inst) || !handle.child) return null;
    const s = inst.source, child = handle.child(s.kind, s.docId), rest = pieceId.slice(cut + 1);
    if (!child) return null;
    if (s.kind === "assembly") return this.origin(child, rest);
    return s.kind === "part" || s.kind === "board" ? { handle: child, kind: s.kind, docId: s.docId, source: s, body: rest } : null;
  }

  /** The solids of an assembly where they stand (with a saved exploded view's offsets when one is named). */
  private placed(handle: SourceHandle, explode?: string): Placed[] {
    const e = explode ? this.explodesOf(handle).find((x) => x.id === explode || x.name === explode) : undefined;
    const seen = new Map<string, number>();
    return handle.snapshot().pieces.map((p) => {
      const owner = p.id.includes("/") ? p.id.slice(0, p.id.indexOf("/")) : p.id;
      const n = seen.get(owner) || 0; seen.set(owner, n + 1);
      const origin = this.origin(handle, p.id);
      // a part's id is its instance's; further pieces of one instance are numbered (as the assistant's host numbers them)
      return { id: n ? `${owner}:${n}` : owner, owner, name: p.name, body: origin ? origin.body : p.id.slice(p.id.lastIndexOf("/") + 1), mesh: p.mesh, transform: moved(p.transform, e ? e.offsets[owner] : undefined), origin };
    });
  }

  /** The bodies of one source document as BRep text, from the worker that holds it (read again only when it was built again). */
  private async bodies(o: NonNullable<Placed["origin"]>): Promise<Breps> {
    const key = o.kind + ":" + o.docId + buildKey(o.source);
    const rev = this.revOf(o.handle.snapshot().pieces);
    const had = this.breps.get(key);
    if (had && had.rev === rev) return had;
    const k = (configurationOf(o.source) || pinOf(o.source)) && o.handle.kernelFor ? await o.handle.kernelFor(o.source) : o.handle.ensureKernel ? await o.handle.ensureKernel() : null;
    if (!k) throw new Error(o.handle.snapshot().message || "A part of the assembly could not be built.");
    const r = await k.call("body-brep", { bodies: null } as unknown as Json) as unknown as { bodies: { id: string; brep: string }[] };
    const now: Breps = { rev, bodies: new Map(r.bodies.map((b) => [b.id, { brep: b.brep, key: `${key}:${b.id}:${textHash(b.brep)}` }])) };
    this.breps.set(key, now);
    return now;
  }

  private assemblyModel(entry: DocEntry, handle: SourceHandle, revision: string): DrawingModel {
    const once = <T>(run: () => Promise<T>): (() => Promise<T>) => { let p: Promise<T> | null = null; return () => (p || (p = run().catch((e) => { p = null; throw e; }))); };
    return {
      kind: "assembly", name: stem(entry.path), revision,
      parts: (explode?: string) => this.placed(handle, explode).map((p) => ({ id: p.id, name: p.name, owner: p.owner, body: p.body, mesh: p.mesh as unknown as MPart["mesh"], transform: p.transform })),
      view: async (frame: Frame3, req: ViewRequest): Promise<RawView> => {
        const want = req.parts && req.parts.length ? new Set(req.parts) : null;
        const placed = this.placed(handle, req.explode).filter((p) => p.origin && (!want || want.has(p.id)));
        const shapes: { id: string; key: string; brep: string; transform: number[] | null }[] = [];
        const lost: string[] = [];
        for (const p of placed) {
          let b: { brep: string; key: string } | undefined;
          try { b = (await this.bodies(p.origin!)).bodies.get(p.origin!.body); } catch (e) { lost.push(`${p.name}: ${e instanceof Error ? e.message : String(e)}`); continue; }
          if (b) shapes.push({ id: p.id, key: b.key, brep: b.brep, transform: p.transform }); else lost.push(`${p.name} is no longer in its source`);
        }
        if (this.closed) throw new Error("The drawing was closed.");
        if (!this.hlr) { this.hlr = new KernelClient(); this.sent = new Set(); }
        const k = this.hlr;
        const ask = (all: boolean): Promise<Json> => k.call("drawing-view", { frame, hidden: req.hidden, section: req.section || null, shapes: shapes.map((s) => ({ id: s.id, key: s.key, transform: s.transform, ...(all || !this.sent.has(s.key) ? { brep: s.brep } : {}) })) } as unknown as Json);
        let raw: RawView;
        // the worker keeps the shapes it was sent, the most recent few hundred: one it let go is sent again
        try { raw = await ask(false) as unknown as RawView; }
        catch (e) { if (!/was not sent/.test(e instanceof Error ? e.message : String(e))) throw e; this.sent = new Set(); raw = await ask(true) as unknown as RawView; }
        for (const s of shapes) this.sent.add(s.key);
        if (lost.length) raw.problems = [...(raw.problems || []), ...lost.slice(0, 3)];
        return raw;
      },
      bom: once(async (): Promise<BomLine[]> => {
        const doc = handle.doc ? handle.doc() : null;
        if (!doc) return [];
        const parts: { [docId: string]: { [body: string]: { name: string; material?: string } } } = {}, assemblies: { [docId: string]: readonly InstanceItem[] } = {};
        const walk = (h: SourceHandle, d: ItemDoc, depth: number): void => {
          for (const i of instancesOf(d)) {
            const child = h.child ? h.child(i.source.kind, i.source.docId) : null, cd = child && child.doc ? child.doc() : null;
            if (!cd) continue;
            if (i.source.kind === "part" && !parts[i.source.docId]) { const names = partNamesOf(cd), row: { [body: string]: { name: string; material?: string } } = {}; for (const [id, name] of Object.entries(names)) row[id] = { name: String(name), material: materialOf(cd, id)?.name }; parts[i.source.docId] = row; }
            if (i.source.kind === "assembly" && !assemblies[i.source.docId] && depth < 8) { assemblies[i.source.docId] = instancesOf(cd); walk(child!, cd, depth + 1); }
          }
        };
        walk(handle, doc, 0);
        const names = new Map<string, string>();
        for (const i of instancesOf(doc)) names.set(i.id, String(i.name || i.id));
        return combinedBom({ instances: instancesOf(doc).filter((i) => !i.suppressed), docs: this.docs, parts, assemblies }).map((r) => ({
          item: r.item, name: r.name, quantity: r.quantity, kind: r.kind, partNumber: r.partNumber, description: r.description, material: r.material, supplier: r.supplier,
          // a balloon names an instance by its id; a table made by the assistant may name it by its name
          instances: r.instances.flatMap((id) => (names.has(id) ? [id, names.get(id)!] : [id])),
        }));
      }),
      props: async (): Promise<ModelProps> => ({ name: stem(entry.path), mass: null }),
    };
  }
}
