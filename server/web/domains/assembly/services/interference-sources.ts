// interference-sources.ts — where the interference check and the bill of materials get the parts of an
// assembly from: the assembly editor itself.  The instances, where they stand (solved), their source documents
// and the modelling workers that hold their B-reps are the editor's (`assembly.placed()`,
// `assembly.sources.handle(...)`): nothing is opened or built a second time here.
//
// For a check, each source document's bodies are read once as BRep text from the worker that built it
// ("body-brep"); the worker is asked to build first when the editor drew the part from its cache and no worker
// holds it yet.  One of those workers also does the checking.
import type { BomPartProps } from "./bom";
import { partPropertiesOf } from "./partslist";
import type { ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { KernelClient, densities, materialOf, type Vec3 } from "../../mechanical/api";
import { buildKey, configurationOf, instancesOf, pinOf, isInstance, type InstanceItem, type InstanceSource, type Transform } from "../document/format";
import { isFlexible, placedPieces } from "../model/flexible";
import { soleName } from "../sources/part";
import type { SourceHandle } from "../sources/types";
import type { AssemblyEditor } from "../ui/assembly";
import { textHash, type Box, type InstanceShape } from "./interference";
import { placeMass, totalMass, type BodyMass, type MassRow, type MassTotal } from "./mass";

interface BodyInfo { id: string; name: string; brep: string; bbox: Box; key: string }
interface Read { version: number; bodies: Map<string, BodyInfo>; kernel: KernelClient }
/** Where a solid comes from: a body of a part studio (in the configuration `source` names) or a solid of a board. */
interface Origin { kind: string; docId: string; body: string; source: InstanceSource; handle?: SourceHandle }
/** One solid of a placed instance: the piece, where it stands in the assembly, and where it comes from (null: not found). */
interface Solid { piece: string; transform: Transform; origin: Origin | null }

/** A source document in one configuration: the default one's key is the document's alone. */
const sourceKey = (kind: string, docId: string, source?: InstanceSource): string => kind + ":" + docId + buildKey(source);

export class PartSources {
  private readonly read = new Map<string, Read>();
  private readonly weighed = new Map<string, { version: number; bodies: Map<string, BodyMass> }>();
  /** a worker of this class's own, only when no source has one (nothing to check, then) */
  private own: KernelClient | null = null;

  constructor(private readonly a: AssemblyEditor) {}

  /** The worker that checks: one that already holds shapes, so the 23 MB kernel is not started again. */
  private get checker(): KernelClient {
    for (const r of this.read.values()) return r.kernel;
    if (!this.own) this.own = new KernelClient();
    return this.own;
  }

  /** The worker that holds a source document's B-rep in the configuration an instance uses, built now if it is not. */
  private async kernelOf(o: Origin): Promise<{ kernel: KernelClient; version: number; handle: SourceHandle }> {
    const handle = o.handle || this.a.sources.handle(o.kind, o.docId);
    if (!handle) throw new Error("Its source is not open.");
    const snap = handle.snapshot();
    if (snap.status === "loading") throw new Error("It is still being built.");
    // an instance in another configuration of its part studio than the default is read from that configuration's worker
    const kernel = (configurationOf(o.source) || pinOf(o.source)) && handle.kernelFor ? await handle.kernelFor(o.source) : handle.ensureKernel ? await handle.ensureKernel() : null;
    if (!kernel) throw new Error(snap.message || "Its source could not be built.");
    return { kernel, version: handle.snapshot().version, handle };
  }

  /** The bodies of one source document (in one configuration) as BRep text, from the worker that holds it. */
  private async bodies(o: Origin): Promise<Read> {
    const k = sourceKey(o.kind, o.docId, o.source);
    const { kernel, version } = await this.kernelOf(o);
    const had = this.read.get(k);
    if (had && had.version === version && had.kernel === kernel) return had;
    const r = await kernel.call("body-brep", { bodies: null }) as unknown as { bodies: { id: string; name: string; brep: string; bbox: Box }[] };
    const now: Read = { version, kernel, bodies: new Map(r.bodies.map((b) => [b.id, { ...b, key: `${k}:${b.id}:${textHash(b.brep)}` }])) };
    this.read.set(k, now);
    return now;
  }

  /**
   * Where a piece of a sub-assembly comes from: its instance inside (the first part of the piece's id, see
   * sources/subassembly.ts), followed down through nested sub-assemblies to a part studio's body or a board's solid.
   */
  private inside(handle: SourceHandle, pieceId: string): Origin | null {
    const cut = pieceId.indexOf("/"), doc = handle.doc ? handle.doc() : null;
    const inst = cut > 0 && doc ? doc.items.get(pieceId.slice(0, cut)) : undefined;
    if (!isInstance(inst) || !handle.child) return null;
    const s = inst.source, child = handle.child(s.kind, s.docId), rest = pieceId.slice(cut + 1);
    if (!child) return null;
    if (s.kind === "assembly") return this.inside(child, rest);
    return s.kind === "part" || s.kind === "board" ? { kind: s.kind, docId: s.docId, handle: child, body: rest, source: s } : null;
  }

  /** Every source document in use, the ones inside sub-assemblies too, each once with its open handle. */
  private handles(): { kind: string; docId: string; handle: SourceHandle }[] {
    const out = new Map<string, { kind: string; docId: string; handle: SourceHandle }>();
    const add = (kind: string, docId: string, handle: SourceHandle | null, trail: readonly string[]): void => {
      const k = sourceKey(kind, docId);
      if (!handle || out.has(k)) return;
      out.set(k, { kind, docId, handle });
      const doc = kind === "assembly" && !trail.includes(docId) && handle.doc ? handle.doc() : null;
      if (!doc || !handle.child) return;
      for (const i of instancesOf(doc)) if (!i.suppressed) add(i.source.kind, i.source.docId, handle.child(i.source.kind, i.source.docId), [...trail, docId]);
    };
    for (const p of this.a.placed()) add(p.item.source.kind, p.item.source.docId, this.a.sources.handle(p.item.source.kind, p.item.source.docId), []);
    return Array.from(out.values());
  }

  /**
   * The solids of each placed instance, where they stand.  A part or a board: its pieces as the editor places
   * them.  A sub-assembly: every part inside it, traced to the part studio (or board) that holds its solid; the
   * parts of a FLEXIBLE one stand where this assembly keeps them (`inner`, model/flexible.ts), not where the
   * sub-assembly's own document has them.
   */
  private solids(only?: ReadonlySet<string>): { item: InstanceItem; solids: Solid[] }[] {
    const out: { item: InstanceItem; solids: Solid[] }[] = [];
    let docs: Map<string, ItemDoc | null> | null = null;
    const docOf = (docId: string): ItemDoc | null => {
      if (!docs) { docs = new Map(); for (const h of this.handles()) if (h.kind === "assembly") docs.set(h.docId, h.handle.doc ? h.handle.doc() : null); }
      return docs.get(docId) || null;
    };
    for (const p of this.a.placed()) {
      if (only && !only.has(p.item.id)) continue;
      const s = p.item.source;
      if (s.kind !== "assembly") { out.push({ item: p.item, solids: p.pieces.map((piece) => ({ piece: piece.id, transform: piece.transform, origin: s.kind === "part" || s.kind === "board" ? { kind: s.kind, docId: s.docId, body: piece.id, source: s } : null })) }); continue; }
      const top = this.a.sources.handle(s.kind, s.docId);
      // a flexible instance: its pieces from where they are in the sub-assembly to where this assembly has them
      const local = isFlexible(p.item) && top ? new Map(top.snapshot().pieces.map((x) => [x.id, x.transform])) : null;
      const moved = local ? placedPieces(p.item, p.transform, p.pieces.map((x) => ({ id: x.id, transform: local.get(x.id) || null })), docOf) : null;
      out.push({ item: p.item, solids: p.pieces.map((piece, n) => ({ piece: piece.id, transform: moved && local!.has(piece.id) ? moved[n] : piece.transform, origin: top ? this.inside(top, piece.id) : null })) });
    }
    return out;
  }

  /**
   * The solids of the instances as they stand: one per body of a part instance, the laminate and the parts'
   * envelopes of a board, every part inside a sub-assembly (all under the sub-assembly's instance, so they are
   * checked against everything else and not against each other).  What cannot be checked is listed apart with the reason.  `only`: just these instances.
   */
  async shapes(only?: ReadonlySet<string>): Promise<{ shapes: InstanceShape[]; skipped: { instance: string; why: string }[] }> {
    const placed = this.solids(only);
    const shapes: InstanceShape[] = [], skipped: { instance: string; why: string }[] = [];
    const docs = new Map<string, Read | Error>(), wanted = new Map<string, Origin>();
    for (const p of placed) for (const x of p.solids) if (x.origin) { const k = sourceKey(x.origin.kind, x.origin.docId, x.origin.source); if (!wanted.has(k)) wanted.set(k, x.origin); }
    await Promise.all(Array.from(wanted).map(async ([k, o]) => { try { docs.set(k, await this.bodies(o)); } catch (e) { docs.set(k, e instanceof Error ? e : new Error(String(e))); } }));
    const readOf = (o: Origin | null): Read | Error | undefined => (o ? docs.get(sourceKey(o.kind, o.docId, o.source)) : undefined);
    for (const p of placed) {
      const s = p.item.source;
      if (s.kind === "assembly") {
        let lost = 0, why = "";
        for (const x of p.solids) {
          const src = readOf(x.origin), b = x.origin && src && !(src instanceof Error) ? src.bodies.get(x.origin.body) : undefined;
          if (!b) { lost++; if (src instanceof Error) why = src.message; continue; }
          shapes.push({ instance: p.item.id, key: b.key, brep: b.brep, bbox: b.bbox, transform: x.transform });
        }
        if (!p.solids.length) skipped.push({ instance: p.item.id, why: "it has no parts" });
        else if (lost) skipped.push({ instance: p.item.id, why: `${lost === p.solids.length ? "its parts" : `${lost} of its ${p.solids.length} parts`} could not be read${why ? ": " + why : ""}` });
        continue;
      }
      if (s.kind !== "part" && s.kind !== "board") { skipped.push({ instance: p.item.id, why: "only parts, boards and sub-assemblies are checked" }); continue; }
      const src = docs.get(sourceKey(s.kind, s.docId, s));
      if (!src || src instanceof Error) { skipped.push({ instance: p.item.id, why: src ? src.message : "not loaded" }); continue; }
      let any = false;
      for (const x of p.solids) {
        const b = src.bodies.get(x.piece);
        if (!b) continue;
        any = true;
        shapes.push({ instance: p.item.id, key: b.key, brep: b.brep, bbox: b.bbox, transform: x.transform });
      }
      if (!any) skipped.push({ instance: p.item.id, why: "its body is no longer in its source" });
    }
    return { shapes, skipped };
  }

  /**
   * The mass of every part as it stands (services/mass.ts): each part studio's bodies measured by the worker that
   * holds them, in the configuration the instance uses, exact from the B-rep with the materials given there.  The
   * parts inside a sub-assembly are weighed too, each a row under the sub-assembly's instance, a flexible one's
   * where this assembly keeps them.  `skipped` counts the instances with nothing weighed (a board, a model file,
   * a source that is not built).
   */
  async masses(only?: ReadonlySet<string> | null): Promise<{ rows: MassRow[]; total: MassTotal; skipped: number }> {
    const rows: MassRow[] = [];
    let skipped = 0;
    for (const p of this.solids(only || undefined)) {
      let any = false;
      for (const x of p.solids) {
        const o = x.origin;
        if (!o || o.kind !== "part") continue;
        let got: { kernel: KernelClient; version: number; handle: SourceHandle };
        try { got = await this.kernelOf(o); } catch (e) { continue; }
        const k = sourceKey(o.kind, o.docId, o.source);
        let read = this.weighed.get(k);
        if (!read || read.version !== got.version) {
          const doc = got.handle.doc ? got.handle.doc() : null;
          const r = await got.kernel.call("mass-properties", { bodies: null, density: densities(doc) } as never) as unknown as { parts: { id: string; volume: number; mass: number | null; centre: Vec3 }[] };
          read = { version: got.version, bodies: new Map(r.parts.map((b) => [b.id, { volume: b.volume, mass: b.mass, centre: b.centre }])) };
          this.weighed.set(k, read);
        }
        const b = read.bodies.get(o.body);
        if (b) { rows.push(placeMass(p.item.id, p.item.name, b, x.transform)); any = true; }
      }
      if (!any) skipped++;
    }
    return { rows, total: totalMass(rows), skipped };
  }

  /** What each body of the part studios in use is called and made of (for the bill of materials): no kernel needed. */
  bodyNames(): { [docId: string]: { [bodyId: string]: { name: string; material?: string; props?: BomPartProps } } } {
    const out: { [docId: string]: { [bodyId: string]: { name: string; material?: string; props?: BomPartProps } } } = {};
    for (const { kind, docId, handle } of this.handles()) {
      if (kind !== "part" || out[docId]) continue;
      const doc: ItemDoc | null = handle.doc ? handle.doc() : null;
      out[docId] = {};
      const props = partPropertiesOf(doc);
      const pieces = handle.snapshot().pieces, entry = this.a.host.docs.find((d) => d.docId === docId);
      const docName = entry ? (entry.path.split("/").pop() || entry.path).replace(/\.[^.]+$/, "") : "";
      for (const piece of pieces) { const m = doc ? materialOf(doc, piece.id)?.name : undefined; out[docId][piece.id] = { name: docName ? soleName(pieces, piece, docName) : piece.name, ...(m ? { material: m } : {}), ...(props[piece.id] ? { props: props[piece.id] } : {}) }; }
    }
    return out;
  }

  /** The instances each sub-assembly in use places, the nested ones too (for the bill of materials). */
  assemblies(): { [docId: string]: InstanceItem[] } {
    const out: { [docId: string]: InstanceItem[] } = {};
    for (const { kind, docId, handle } of this.handles()) { const doc = kind === "assembly" && handle.doc ? handle.doc() : null; if (doc) out[docId] = instancesOf(doc); }
    return out;
  }

  /** The checking worker's `call`, as interference.ts takes it. */
  call = (service: string, args: unknown): Promise<unknown> => this.checker.call(service, args as never);

  dispose(): void { this.own?.dispose(); this.own = null; this.read.clear(); this.weighed.clear(); }
}
