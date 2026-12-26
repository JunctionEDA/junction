// part.ts — the "part" source: a body of a part studio (`{ kind: "part", docId, body }`).
//
// The handle joins the part studio's document like an editor would (ItemDocSession), so it sees every edit as
// it is made, and turns the document into meshes without the person ever opening that tab: from the cache when
// this content was built before (cache.ts), else in a modelling worker (kernels.ts).  A regeneration is keyed
// by the document's content, so a rename or a reconnect costs nothing.
//
// Configurations: an instance may use another configuration of the part studio than the default
// (`source.configuration`, document/format.ts).  The handle builds each configuration that is asked for as a
// VARIANT of its own (its own worker slot and cache entry); `snapshot().pieces` are always the default
// configuration's, and `partSource().select` hands an instance the pieces of its own configuration (the default
// one's while its own is still being built).  `kernel()`, `ensureKernel()` and `features()` are the default
// configuration's; `kernelFor(source)` is the one for an instance's own.
//
// The studio is built as its own page builds it: the project's variables applied (and built again when one
// changes), a Derived feature's source part studios read live.
import { stableJson } from "../../../shared/itemdoc/itemdoc";
import { ItemDocSession } from "../../../shared/itemdoc/sync";
import { BoardFeed, DerivedFeed, PART_STUDIO_KIND, choiceKey, hasConfigurations, namedBodies, partNamesOf, projectVariablesFor, sketchesFollow, startedSketchSolver, studioInputs, watchProjectVariables, type ConfigChoice, type FeatureInput } from "../../mechanical/api";
import { loadSketchSolver } from "../../mechanical/api-solver";
import { configurationOf, type InstanceSource } from "../document/format";
import { fingerprint, readCached, writeCached } from "./cache";
import { studioConnectorsOf } from "../connectors/studio";
import type { KernelPool } from "./kernels";
import type { SourceEnv, SourceHandle, SourcePiece, SourceProvider, SourceSnapshot } from "./types";

const assetV = (): string => String((globalThis as { __kcAssetV?: string }).__kcAssetV || "");

/** One configuration of the studio as this handle has it: the default one ("" key) or one an instance asked for. */
interface Variant {
  key: string; choice: ConfigChoice;
  builtHash: string; wantHash: string; workerHash: string;
  input: { features: FeatureInput[]; rollback: number } | null;
  inFlight: Promise<unknown> | null;
  pieces: SourcePiece[];
  /** when an instance last asked for it: a configuration nothing uses any more is let go */
  asked: number;
}
const variant = (key: string, choice: ConfigChoice): Variant => ({ key, choice, builtHash: "", wantHash: "", workerHash: "", input: null, inFlight: null, pieces: [], asked: Date.now() });
/** which handle a snapshot is of, so that `select` can reach the handle's other configurations */
const owners = new WeakMap<SourceSnapshot, PartHandle>();
const UNUSED_MS = 600000;

class PartHandle implements SourceHandle {
  private snap: SourceSnapshot = { status: "loading", message: "Opening the part studio…", pieces: [], version: 0 };
  private readonly session: ItemDocSession;
  /** the default configuration, then the others in use, by their key (mechanical configurations.ts choiceKey) */
  private readonly main = variant("", {});
  private readonly variants = new Map<string, Variant>();
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** the boards of the studio's Board features, read live: the studio is built with them, and again when they change */
  private readonly boards: BoardFeed;
  /** the part studios its Derived features follow, read live the same way */
  private readonly derived: DerivedFeed;
  private readonly stopVariables: () => void;
  private solving = false;

  constructor(private readonly docId: string, private readonly env: SourceEnv, private readonly pool: KernelPool) {
    owners.set(this.snap, this);
    this.boards = new BoardFeed({ signedIn: env.signedIn, changed: () => this.schedule() });
    this.derived = new DerivedFeed({ self: docId, signedIn: env.signedIn, changed: () => this.schedule() });
    this.stopVariables = watchProjectVariables(() => this.schedule());
    this.session = new ItemDocSession({
      docId, signedIn: env.signedIn, expectKind: PART_STUDIO_KIND,
      onChange: () => this.schedule(),
      onStatus: (s) => { if (s.state === "error" && this.snap.status === "loading") this.set({ status: "error", message: s.text || "The part studio could not be opened." }); },
    });
    this.session.start();
  }

  snapshot(): SourceSnapshot { return this.snap; }
  kernel() { return this.pool.clientFor(this.docId); }
  features() { return this.main.input; }
  doc() { return this.session.doc; }
  private slot(v: Variant): string { return v.key ? `${this.docId}#${v.key}` : this.docId; }
  /** Build in the pool if no worker holds this studio (the engine keeps what it built, so asking again is cheap). */
  async ensureKernel() { return this.ensure(this.main); }
  /** As `ensureKernel`, for the configuration an instance's source names (the default one when it names none). */
  async kernelFor(source: InstanceSource) { return this.ensure(this.variantOf(source) || this.main); }
  private async ensure(v: Variant) {
    if (v.inFlight) await v.inFlight.catch(() => null);
    if (!v.input || this.closed) return null;
    const have = this.pool.clientFor(this.slot(v));
    if (have && v.workerHash === v.builtHash) return have;
    const hash = v.builtHash;
    const result = await (v.inFlight = this.pool.regenerate(this.slot(v), v.input.features, v.input.rollback));
    if (result) v.workerHash = hash;
    return this.pool.clientFor(this.slot(v));
  }
  close(): void {
    this.closed = true; clearTimeout(this.timer); this.session.close(); this.boards.close(); this.derived.close(); this.stopVariables();
    this.pool.forget(this.docId);
    for (const v of this.variants.values()) this.pool.forget(this.slot(v));
  }

  /** The variant of the configuration a source names: made (and its build asked for) the first time; null for the default one. */
  private variantOf(source: InstanceSource): Variant | null {
    const choice = configurationOf(source), doc = this.session.doc;
    if (!choice || !doc) return null;
    const key = choiceKey(doc, choice);
    if (!key) return null;
    let v = this.variants.get(key);
    if (!v) { v = variant(key, choice); this.variants.set(key, v); this.schedule(); }
    v.asked = Date.now();
    return v;
  }
  /** The pieces an instance with this source shows: its configuration's, or the default one's until that is built. */
  piecesFor(source: InstanceSource): SourcePiece[] {
    const v = this.variantOf(source);
    return v && v.builtHash ? v.pieces : this.snap.pieces;
  }

  private set(patch: Partial<SourceSnapshot>): void {
    if (this.closed) return;
    this.snap = { ...this.snap, ...patch, version: this.snap.version + 1 };
    owners.set(this.snap, this);
    this.env.changed();
  }

  /** Edits arrive in bursts (a drag in a sketch): build once they pause for a moment. */
  private schedule(): void { clearTimeout(this.timer); this.timer = setTimeout(() => void this.build(), this.main.builtHash ? 80 : 0); }

  private async build(): Promise<void> {
    const doc = this.session.doc;
    if (!doc || this.closed) return;
    // sketches whose dimensions follow a project variable or a configuration are solved as they are built: start the solver for them
    if (!this.solving && !startedSketchSolver() && sketchesFollow(doc) && (projectVariablesFor(doc).length || hasConfigurations(doc))) {
      this.solving = true;
      void loadSketchSolver().then(() => this.schedule(), () => { /* the sketches keep their stored shape */ });
    }
    for (const [key, v] of Array.from(this.variants)) {
      // a configuration nothing asked for lately, or one that is the default now that the document changed, is let go
      if (Date.now() - v.asked > UNUSED_MS || !choiceKey(doc, v.choice)) { this.pool.forget(this.slot(v)); this.variants.delete(key); }
    }
    await this.buildVariant(this.main);
    for (const v of Array.from(this.variants.values())) await this.buildVariant(v);
  }

  private async buildVariant(v: Variant): Promise<void> {
    const doc = this.session.doc;
    if (!doc || this.closed) return;
    const isMain = v === this.main;
    // as the studio's own page builds it: the configuration, variables, boards and derived sources (mechanical document/inputs.ts)
    const { features, rollback } = studioInputs(doc, { configuration: v.choice, filters: [this.boards.filter, this.derived.filter] });
    v.input = { features, rollback };
    // a board or a source part studio it shows is still being read: build once it is here, not twice
    if (this.boards.pending || this.derived.pending) return;
    // what the kernel would see: names are left out, so renaming a feature rebuilds nothing
    const hash = fingerprint(assetV() + "|" + rollback + "|" + stableJson(features.map((f) => ({ id: f.id, type: f.type, suppressed: f.suppressed, params: f.suppressed ? null : f.params })) as never) + "|" + stableJson(partNamesOf(doc) as never));
    if (hash === v.builtHash) { v.wantHash = hash; return; }   // back to what is shown: drop whatever is on its way
    if (hash === v.wantHash) return;
    v.wantHash = hash;
    const first = !v.builtHash;
    const made = (cached: { id: string; name: string; mesh: SourcePiece["mesh"]; reference?: boolean }[]): SourcePiece[] => cached.map((b) => ({ id: b.id, name: b.name, mesh: b.mesh, transform: null, ...(b.reference ? { reference: true } : {}) }));
    if (first) {
      const cached = await readCached(this.slot(v), hash);
      if (this.closed || v.wantHash !== hash) return;
      if (cached) { v.builtHash = hash; v.pieces = made(cached); this.set(isMain ? { status: "ready", message: undefined, pieces: v.pieces } : {}); return; }
    }
    if (first && isMain) this.set({ status: "loading", message: "Building the part…" });
    const run = this.pool.regenerate(this.slot(v), features, rollback);
    v.inFlight = run;
    const result = await run;
    if (v.inFlight === run) v.inFlight = null;
    if (this.closed) return;
    if (result) v.workerHash = hash;
    if (!result) {
      if (v.wantHash === hash) { v.wantHash = ""; const why = this.pool.failure; if (why && isMain) this.set({ status: "error", message: why }); }
      return;
    }
    if (v.wantHash !== hash) return;   // a newer edit is already being built
    v.builtHash = hash;
    const old = new Map(v.pieces.map((p) => [p.id, p]));
    const pieces: SourcePiece[] = [];
    // under the names people gave the parts in the studio's parts list (they are in the hash above)
    for (const b of namedBodies(doc, result.bodies)) {
      if (!b.mesh) continue;
      const was = old.get(b.id);
      // an unchanged body keeps its piece object: nothing downstream rebuilds
      pieces.push(was && was.mesh === b.mesh && was.name === b.name ? was : { id: b.id, name: b.name, mesh: b.mesh, transform: null, ...(b.reference ? { reference: true } : {}) });
    }
    v.pieces = pieces;
    const failed = result.features.filter((f) => f.status === "error").length;
    this.set(isMain ? { status: "ready", message: failed ? `${failed} feature${failed === 1 ? "" : "s"} of the part studio failed to build.` : undefined, pieces } : {});
    void writeCached(this.slot(v), hash, pieces.map((p) => ({ id: p.id, name: p.name, mesh: p.mesh, ...(p.reference ? { reference: true } : {}) })));
  }
}

/**
 * What a piece of a part studio is called outside it: a studio with one part is known by its own name
 * ("Enclosure"), not by the part's default one ("Part 1").  Reference bodies (a board shown there) do not count.
 */
export function soleName(pieces: readonly SourcePiece[], piece: SourcePiece, docName: string): string {
  return !piece.reference && pieces.filter((p) => !p.reference).length === 1 ? docName : piece.name;
}

export function partSource(pool: KernelPool): SourceProvider {
  return {
    kind: "part",
    docTypes: ["part_studio"],
    title: "Part studio",
    unavailable: () => null,
    open: (docId, env) => new PartHandle(docId, env, pool),
    select: (source, snapshot) => {
      if (source.kind !== "part") return [];
      // an instance in another configuration of the studio than the default shows that configuration's pieces
      const handle = configurationOf(source) ? owners.get(snapshot) : undefined;
      return (handle ? handle.piecesFor(source) : snapshot.pieces).filter((p) => p.id === source.body);
    },
    // a studio with one part is known by its own name ("Enclosure"), not by the part's default one ("Part 1")
    offers: (docId, docName, snapshot) => snapshot.pieces.map((p) => ({ source: { kind: "part", docId, body: p.id }, name: soleName(snapshot.pieces, p, docName) })),
    offersAll: true,
  };
}
