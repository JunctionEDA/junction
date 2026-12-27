// history/past-sources.ts — the geometry of an assembly as it was: every source its instances name, read at the
// change it was at then and built once.
//
// The live editor follows its sources (sources/manager.ts); an earlier version does not move, so this reads each
// source document once, at the point the project state names (mechanical history/state.ts), and builds it:
//
//   part       the part studio at that change, built as its page builds it (its variables and configuration
//              applied, the boards of its Board features as they were then); from the cache when that content
//              was built before (sources/cache.ts, the same keys as the live source)
//   assembly   the sub-assembly at that change, its own instances read the same way
//   board      the board at that change, as the solid a Board feature makes of it
//
// A model file source and anything unknown is left out, with a line in `notes`.
import { applyChanges, parseItemDoc, stableJson, type ItemChange, type ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { BOARD_FEATURE_TYPE, BoardFeed, DerivedFeed, KernelClient, PART_STUDIO_KIND, choiceKey, frozenSocket, namedBodies, partNamesOf, studioInputs, type BodyMesh, type ConfigChoice, type FeatureInput, type SeqOf } from "../../mechanical/api";
import { multiply } from "../core/transform";
import { ASSEMBLY_KIND, configurationOf, instancesOf, transformOf, type InstanceItem, type InstanceSource, type Transform } from "../document/format";
import { fingerprint, readCached } from "../sources/cache";

export interface PastPiece { id: string; name: string; mesh: BodyMesh; /** in the instance's own space; null: where the mesh is */ transform: Transform | null }
export interface PastInstance { item: InstanceItem; transform: Transform; pieces: PastPiece[] }
export interface PastAssembly { instances: PastInstance[]; notes: string[] }

/** A document at a point: the stored file and the edits to lay over it (web/platform/history/api.ts DocAt). */
export interface PastDoc { file: string; seq: number; snapSeq: number; ops: { seq: number; changes: unknown[] }[] }
type Bodies = { id: string; name: string; mesh?: BodyMesh | null; reference?: boolean }[];
export interface PastEnv {
  signedIn: boolean;
  /** the change each document was at; a document it does not name is read as it is now */
  seqOf: SeqOf;
  read(docId: string, seq: number | "head"): Promise<PastDoc>;
  /** build a part studio's features; null when the kernel failed */
  regenerate(features: FeatureInput[], rollback: number): Promise<{ bodies: Bodies } | null>;
  /** false once the view was closed: nothing more is read or built */
  alive(): boolean;
  assetVersion?: string;
}

/** The environment of a page: the server's history, and one modelling worker for everything. */
export function pageEnv(signedIn: boolean, seqOf: SeqOf, read: PastEnv["read"]): PastEnv & { dispose(): void } {
  let kernel: KernelClient | null = null, alive = true;
  return {
    signedIn, seqOf, read,
    regenerate: async (features, rollback) => {
      if (!alive) return null;
      if (!kernel) kernel = new KernelClient();
      try { return (await kernel.regenerate(features, rollback)) as { bodies: Bodies } | null; } catch (e) { return null; }
    },
    alive: () => alive,
    assetVersion: String((globalThis as { __kcAssetV?: string }).__kcAssetV || ""),
    dispose() { alive = false; if (kernel) kernel.dispose(); kernel = null; },
  };
}

function itemDocOf(at: PastDoc, kind: string): ItemDoc {
  const doc = parseItemDoc(at.file, kind);
  for (const op of at.ops) if (op.seq <= at.seq) applyChanges(doc, op.changes as ItemChange[]);
  return doc;
}

async function settled<T>(feeds: readonly { readonly pending: boolean; settled(ms?: number): Promise<void> }[], make: () => T): Promise<T> {
  let out = make();
  for (let i = 0; i < 8 && feeds.some((f) => f.pending); i++) { await Promise.all(feeds.map((f) => f.settled(15000))); out = make(); }
  return out;
}

/** What was read and built so far: hand one to several `pastAssembly` calls (the two sides of a comparison) and nothing is built twice. */
export class Reader {
  readonly notes: string[] = [];
  private readonly docs = new Map<string, Promise<ItemDoc | null>>();
  private readonly built = new Map<string, Promise<PastPiece[]>>();
  constructor(private readonly env: PastEnv) {}

  private note(text: string): void { if (!this.notes.includes(text)) this.notes.push(text); }
  private socket() { return frozenSocket(this.env.seqOf, (id, seq) => this.env.read(id, seq) as never); }

  private doc(docId: string, kind: string, what: string): Promise<ItemDoc | null> {
    let p = this.docs.get(docId);
    if (!p) {
      const seq = this.env.seqOf(docId);
      p = this.env.read(docId, seq === undefined ? "head" : seq).then((at) => itemDocOf(at, kind)).catch(() => { this.note(`${what} could not be read as it was then.`); return null; });
      this.docs.set(docId, p);
    }
    return p;
  }

  private part(docId: string, choice: ConfigChoice | null): Promise<PastPiece[]> {
    const k = `part:${docId}:${choice ? stableJson(choice as never) : ""}`;
    let p = this.built.get(k);
    if (!p) {
      p = (async () => {
        const doc = await this.doc(docId, PART_STUDIO_KIND, "A part studio");
        if (!doc) return [];
        const boards = new BoardFeed({ signedIn: this.env.signedIn, changed: () => {}, socket: this.socket() });
        // a Derived feature's sources are read as they are now (or where the feature pins them)
        const derived = new DerivedFeed({ self: docId, signedIn: this.env.signedIn, changed: () => {} });
        try {
          const { features, rollback } = await settled([boards, derived], () => studioInputs(doc, { configuration: choice || {}, filters: [boards.filter, derived.filter] }));
          // the live source's key (sources/part.ts): what it built before is not built again
          const key = choice ? choiceKey(doc, choice) : "";
          const hash = fingerprint((this.env.assetVersion || "") + "|" + rollback + "|" + stableJson(features.map((f) => ({ id: f.id, type: f.type, suppressed: f.suppressed, params: f.suppressed ? null : f.params })) as never) + "|" + stableJson(partNamesOf(doc) as never));
          const cached = await readCached(key ? `${docId}#${key}` : docId, hash).catch(() => null);
          if (cached) return cached.map((b) => ({ id: b.id, name: b.name, mesh: b.mesh, transform: null }));
          const result = this.env.alive() ? await this.env.regenerate(features, rollback) : null;
          if (!result) { this.note("A part could not be built as it was then."); return []; }
          const pieces: PastPiece[] = [];
          for (const b of namedBodies(doc, result.bodies as never) as unknown as Bodies) if (b.mesh) pieces.push({ id: b.id, name: b.name, mesh: b.mesh, transform: null });
          return pieces;
        } finally { boards.close(); derived.close(); }
      })().catch(() => { this.note("A part could not be built as it was then."); return []; });
      this.built.set(k, p);
    }
    return p;
  }

  private board(docId: string): Promise<PastPiece[]> {
    const k = "board:" + docId;
    let p = this.built.get(k);
    if (!p) {
      p = (async () => {
        const feed = new BoardFeed({ signedIn: this.env.signedIn, changed: () => {}, socket: this.socket() });
        try {
          // as sources/board.ts builds a board: a part studio of one Board feature on the Top plane
          const bare: FeatureInput = { id: "board", type: BOARD_FEATURE_TYPE, name: "Board", suppressed: false, params: { board: docId, plane: { kind: "plane", plane: "top" }, x: 0, y: 0, z: 0, angle: 0, flip: false, origin: [0, 0], minHole: 1.5, minHeight: 1.5, marks: false } };
          const features = await settled([feed], () => feed.filter([bare]));
          if (!features[0].params.$board) { this.note("A board could not be read as it was then."); return []; }
          const result = this.env.alive() ? await this.env.regenerate(features, 1) : null;
          return result ? result.bodies.filter((b) => b.mesh).map((b) => ({ id: b.id, name: b.name, mesh: b.mesh as BodyMesh, transform: null })) : [];
        } finally { feed.close(); }
      })().catch(() => { this.note("A board could not be built as it was then."); return []; });
      this.built.set(k, p);
    }
    return p;
  }

  private async sub(docId: string, ancestry: readonly string[]): Promise<PastPiece[]> {
    if (ancestry.includes(docId)) { this.note("An assembly contains itself."); return []; }
    const doc = await this.doc(docId, ASSEMBLY_KIND, "A sub-assembly");
    if (!doc) return [];
    const out: PastPiece[] = [];
    for (const i of instancesOf(doc)) {
      if (i.suppressed || i.hidden) continue;
      const place = transformOf(i);
      for (const p of await this.pieces(i.source as InstanceSource, [...ancestry, docId])) out.push({ id: i.id + "/" + p.id, name: i.name, mesh: p.mesh, transform: p.transform ? multiply(place, p.transform) : place });
    }
    return out;
  }

  async pieces(source: InstanceSource, ancestry: readonly string[]): Promise<PastPiece[]> {
    if (!source || typeof source.docId !== "string") return [];
    if (source.kind === "part") return (await this.part(source.docId, configurationOf(source) as ConfigChoice | null)).filter((p) => p.id === source.body);
    if (source.kind === "assembly") return this.sub(source.docId, ancestry);
    if (source.kind === "board") return this.board(source.docId);
    this.note("A model file is not drawn in an earlier version.");
    return [];
  }
}

/** Everything an earlier version of an assembly shows: its instances where the document had them, with their geometry as it was. */
export async function pastAssembly(doc: ItemDoc, self: string, env: PastEnv, reader: Reader = new Reader(env)): Promise<PastAssembly> {
  const instances: PastInstance[] = [];
  for (const item of instancesOf(doc)) {
    if (item.suppressed) continue;
    if (!env.alive()) break;
    instances.push({ item, transform: transformOf(item), pieces: await reader.pieces(item.source as InstanceSource, [self]) });
  }
  return { instances, notes: reader.notes };
}
