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
import { KernelClient, materialOf } from "../../mechanical/api";
import { instancesOf, isInstance, type InstanceItem } from "../document/format";
import { soleName } from "../sources/part";
import type { SourceHandle } from "../sources/types";
import type { AssemblyEditor } from "../ui/assembly";
import { textHash, type Box, type InstanceShape } from "./interference";

interface BodyInfo { id: string; name: string; brep: string; bbox: Box; key: string }
interface Read { version: number; bodies: Map<string, BodyInfo>; kernel: KernelClient }

const sourceKey = (kind: string, docId: string): string => kind + ":" + docId;

export class PartSources {
  private readonly read = new Map<string, Read>();
  /** a worker of this class's own, only when no source has one (nothing to check, then) */
  private own: KernelClient | null = null;

  constructor(private readonly a: AssemblyEditor) {}

  /** The worker that checks: one that already holds shapes, so the 23 MB kernel is not started again. */
  private get checker(): KernelClient {
    for (const r of this.read.values()) return r.kernel;
    if (!this.own) this.own = new KernelClient();
    return this.own;
  }

  /** The bodies of one source document as BRep text, from the worker that holds it. */
  private async bodies(kind: string, docId: string, inside?: SourceHandle): Promise<Read> {
    const handle = inside || this.a.sources.handle(kind, docId);
    if (!handle) throw new Error("Its source is not open.");
    const snap = handle.snapshot();
    if (snap.status === "loading") throw new Error("It is still being built.");
    const k = sourceKey(kind, docId);
    const had = this.read.get(k);
    if (had && had.version === snap.version) return had;
    const kernel = handle.ensureKernel ? await handle.ensureKernel() : null;
    if (!kernel) throw new Error(snap.message || "Its source could not be built.");
    const r = await kernel.call("body-brep", { bodies: null }) as unknown as { bodies: { id: string; name: string; brep: string; bbox: Box }[] };
    const now: Read = { version: snap.version, kernel, bodies: new Map(r.bodies.map((b) => [b.id, { ...b, key: `${k}:${b.id}:${textHash(b.brep)}` }])) };
    this.read.set(k, now);
    return now;
  }

  /**
   * Where a piece of a sub-assembly comes from: its instance inside (the first part of the piece's id, see
   * sources/subassembly.ts), followed down through nested sub-assemblies to a part studio's body or a board's solid.
   */
  private inside(handle: SourceHandle, pieceId: string): { kind: string; docId: string; handle: SourceHandle; body: string } | null {
    const cut = pieceId.indexOf("/"), doc = handle.doc ? handle.doc() : null;
    const inst = cut > 0 && doc ? doc.items.get(pieceId.slice(0, cut)) : undefined;
    if (!isInstance(inst) || !handle.child) return null;
    const s = inst.source, child = handle.child(s.kind, s.docId), rest = pieceId.slice(cut + 1);
    if (!child) return null;
    if (s.kind === "assembly") return this.inside(child, rest);
    return s.kind === "part" || s.kind === "board" ? { kind: s.kind, docId: s.docId, handle: child, body: rest } : null;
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
   * The solids of the instances as they stand: one per body of a part instance, the laminate and the parts'
   * envelopes of a board, every part inside a sub-assembly (all under the sub-assembly's instance, so they are
   * checked against everything else and not against each other).  What cannot be checked is listed apart with the reason.  `only`: just these instances.
   */
  async shapes(only?: ReadonlySet<string>): Promise<{ shapes: InstanceShape[]; skipped: { instance: string; why: string }[] }> {
    const placed = this.a.placed().filter((p) => !only || only.has(p.item.id));
    const shapes: InstanceShape[] = [], skipped: { instance: string; why: string }[] = [];
    const docs = new Map<string, Read | Error>();
    const wanted = new Map<string, [string, string, SourceHandle | undefined]>();
    // a sub-assembly's pieces, each traced to the part studio (or board) inside it that holds its solid
    const traced = new Map<string, Map<string, { kind: string; docId: string; body: string } | null>>();
    for (const p of placed) {
      const s = p.item.source;
      if (s.kind === "part" || s.kind === "board") wanted.set(sourceKey(s.kind, s.docId), [s.kind, s.docId, undefined]);
      if (s.kind !== "assembly") continue;
      const top = this.a.sources.handle(s.kind, s.docId), found = new Map<string, { kind: string; docId: string; body: string } | null>();
      for (const piece of p.pieces) {
        const w = top ? this.inside(top, piece.id) : null;
        found.set(piece.id, w);
        if (w && !wanted.has(sourceKey(w.kind, w.docId))) wanted.set(sourceKey(w.kind, w.docId), [w.kind, w.docId, w.handle]);
      }
      traced.set(p.item.id, found);
    }
    await Promise.all(Array.from(wanted).map(async ([k, [kind, docId, inside]]) => { try { docs.set(k, await this.bodies(kind, docId, inside)); } catch (e) { docs.set(k, e instanceof Error ? e : new Error(String(e))); } }));
    for (const p of placed) {
      const s = p.item.source;
      if (s.kind === "assembly") {
        let lost = 0, why = "";
        for (const piece of p.pieces) {
          const w = traced.get(p.item.id)?.get(piece.id), src = w ? docs.get(sourceKey(w.kind, w.docId)) : undefined;
          const b = w && src && !(src instanceof Error) ? src.bodies.get(w.body) : undefined;
          if (!b) { lost++; if (src instanceof Error) why = src.message; continue; }
          shapes.push({ instance: p.item.id, key: b.key, brep: b.brep, bbox: b.bbox, transform: piece.transform });
        }
        if (!p.pieces.length) skipped.push({ instance: p.item.id, why: "it has no parts" });
        else if (lost) skipped.push({ instance: p.item.id, why: `${lost === p.pieces.length ? "its parts" : `${lost} of its ${p.pieces.length} parts`} could not be read${why ? ": " + why : ""}` });
        continue;
      }
      if (s.kind !== "part" && s.kind !== "board") { skipped.push({ instance: p.item.id, why: "only parts, boards and sub-assemblies are checked" }); continue; }
      const src = docs.get(sourceKey(s.kind, s.docId));
      if (!src || src instanceof Error) { skipped.push({ instance: p.item.id, why: src ? src.message : "not loaded" }); continue; }
      let any = false;
      for (const piece of p.pieces) {
        const b = src.bodies.get(piece.id);
        if (!b) continue;
        any = true;
        shapes.push({ instance: p.item.id, key: b.key, brep: b.brep, bbox: b.bbox, transform: piece.transform });
      }
      if (!any) skipped.push({ instance: p.item.id, why: "its body is no longer in its source" });
    }
    return { shapes, skipped };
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

  dispose(): void { this.own?.dispose(); this.own = null; this.read.clear(); }
}
