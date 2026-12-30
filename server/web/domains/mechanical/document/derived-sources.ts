// derived-sources.ts — the part studios a Derived feature (features/derived.ts) brings geometry from, read live.
//
// A Derived feature stores which part studio of the project it follows (`source`, a document id), never its
// geometry.  The worker is handed the source AS WORKER INPUT in the transient parameter `$source`
// ({ features, rollback }: exactly what `studioInputs` makes of the source document, with its variables, its
// configuration and its own sources applied), builds it with an engine of its own and copies what the feature
// asks for.  So the derived geometry is whatever the source builds now, and an edit of the source changes
// `$source`, which rebuilds the Derived feature and everything after it.
//
// `feed.filter` is an input filter (document/inputs.ts), like the boards' (board/feed.ts):
//
//   const feed = new DerivedFeed({ self: docId, signedIn, changed: () => rebuild() });
//   const input = studioInputs(doc, { filters: [feed.filter] });   // a source not read yet: the feature says so
//   await feed.settled();                                          // … and `changed` is called when it has arrived
//   feed.close();
//
// A source that derives from another is followed the same way, to any depth.  A part studio that would contain
// itself (A derives from B, B from A) is not built: the feature fails and says which documents make the circle.
// `at` pins a feature to the source as it was after that many edits (its sequence number, as the history shows
// it); it is then read once and does not follow.
import { applyChanges, parseItemDoc, type ItemChange, type ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { ItemDocSession } from "../../../shared/itemdoc/sync";
import { BoardFeed, type BoardFeedOptions } from "../board/feed";
import type { FeatureInput } from "../kernel/protocol";
import type { ConfigChoice } from "./configurations";
import { PART_STUDIO_KIND } from "./format";
import { studioInputs, type InputFilter } from "./inputs";
import { partNamesOf } from "./part-items";
import { ASSEMBLY_CONTEXT_FEATURE, sourceKey } from "../features/assembly-context";

export const DERIVED_FEATURE_TYPE = "derived";
/** What `$source` holds: a part studio as worker input. */
export interface DerivedSource { features: FeatureInput[]; rollback: number; /** the names people gave its parts */ names?: { [body: string]: string } }

/** One source document, open. */
export interface SourceDoc { doc(): ItemDoc | null; /** why it cannot be read, once that is known */ failed(): string | null; close(): void }
export interface DerivedFeedOptions {
  /** the document being built (its id): a source may not lead back to it */
  self?: string;
  signedIn: boolean;
  /** a source arrived or changed: build again */
  changed(): void;
  /** how to reach the server where there is no page (the assistant's host): the session's seams */
  socket?: BoardFeedOptions["socket"];
  /** open a source in another way (a test hands documents over directly) */
  open?(docId: string, changed: () => void): SourceDoc;
  /** read a source as it was at an edit (`at`); by default from this page's server */
  fetchAt?(docId: string, seq: number): Promise<ItemDoc>;
  /** more filters for a source's own input (the caller's way to its boards); by default a BoardFeed per source */
  filtersFor?(docId: string, changed: () => void): { filters: InputFilter[]; pending(): boolean; close(): void };
  /** the documents this feed is already inside, outermost first (set by the feed itself for a source's sources) */
  ancestry?: readonly string[];
  /** what a source document is called, for messages */
  nameOf?(docId: string): string;
}

async function fetchDocAt(docId: string, seq: number): Promise<ItemDoc> {
  const r = await fetch(`/api/docs/${encodeURIComponent(docId)}/at/${seq}`, { credentials: "same-origin" });
  if (!r.ok) throw new Error(`The server answered ${r.status}.`);
  const at = (await r.json()) as { file: string; seq: number; ops: { seq: number; changes: ItemChange[] }[] };
  const doc = parseItemDoc(at.file, PART_STUDIO_KIND);
  for (const op of at.ops || []) if (op.seq <= at.seq) applyChanges(doc, op.changes);
  return doc;
}

/** How many part studios deep parts edited around each other are followed. */
const MAX_CONTEXTS = 8;

interface Entry { source: SourceDoc; inner: DerivedFeed; more: { filters: InputFilter[]; pending(): boolean; close(): void } }

export class DerivedFeed {
  private readonly open = new Map<string, Entry>();
  private wanted = new Set<string>();
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private waiters: (() => void)[] = [];

  constructor(private readonly opts: DerivedFeedOptions) {}

  private get chain(): readonly string[] { return [...(this.opts.ancestry || []), ...(this.opts.self ? [this.opts.self] : [])]; }
  private name(docId: string): string { return this.opts.nameOf ? this.opts.nameOf(docId) : "the part studio"; }
  private key(docId: string, at: number): string { return at ? `${docId}@${at}` : docId; }

  private openSource(docId: string, at: number, changed: () => void): SourceDoc {
    if (at) {
      let doc: ItemDoc | null = null, failed: string | null = null;
      (this.opts.fetchAt || fetchDocAt)(docId, at).then((d) => { doc = d; changed(); }, (e) => { failed = e instanceof Error ? e.message : String(e); changed(); });
      return { doc: () => doc, failed: () => failed, close() {} };
    }
    if (this.opts.open) return this.opts.open(docId, changed);
    let failed: string | null = null;
    const session = new ItemDocSession({
      docId, signedIn: this.opts.signedIn, expectKind: PART_STUDIO_KIND,
      onChange: () => changed(),
      onStatus: (s) => { if (s.state === "error" && !session.doc) { failed = s.text || "it could not be opened"; changed(); } },
      ...(this.opts.socket || {}),
    });
    session.start();
    return { doc: () => session.doc, failed: () => failed, close: () => session.close() };
  }

  private entry(docId: string, at: number): Entry {
    const key = this.key(docId, at);
    let e = this.open.get(key);
    if (e) return e;
    const changed = () => this.sourceChanged();
    const boards = (): Entry["more"] => { const b = new BoardFeed({ signedIn: this.opts.signedIn, changed, socket: this.opts.socket }); return { filters: [b.filter], pending: () => b.pending, close: () => b.close() }; };
    e = {
      source: this.openSource(docId, at, changed),
      inner: new DerivedFeed({ ...this.opts, self: docId, ancestry: this.chain, changed }),
      more: this.opts.filtersFor ? this.opts.filtersFor(docId, changed) : boards(),
    };
    this.open.set(key, e);
    return e;
  }

  /** True while a source the last input named has neither been read nor failed (its own sources and boards included). */
  get pending(): boolean {
    for (const key of this.wanted) { const e = this.open.get(key); if (!e) continue; if ((!e.source.doc() && !e.source.failed()) || e.inner.pending || e.more.pending()) return true; }
    return false;
  }
  /** Resolves when nothing is pending (or after `ms`): for a caller that builds once. */
  settled(ms = 20000): Promise<void> {
    if (!this.pending) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const end = () => { if (done) return; done = true; this.waiters = this.waiters.filter((w) => w !== end); resolve(); };
      this.waiters.push(end);
      setTimeout(end, ms);
    });
  }

  /** The input filter: every Derived feature gets its source as it is now (`$source`), or why it has none (`$sourceError`). */
  filter = (inputs: FeatureInput[]): FeatureInput[] => {
    if (this.closed) return inputs;
    const wanted = new Set<string>();
    const out = inputs.map((f) => {
      if (f.type === ASSEMBLY_CONTEXT_FEATURE && !f.suppressed) return this.contextInput(f, wanted);
      const docId = f.type === DERIVED_FEATURE_TYPE ? f.params.source : null;
      if (typeof docId !== "string" || !docId || f.suppressed) return f;
      const chain = this.chain;
      if (chain.includes(docId)) {
        const loop = [...chain.slice(chain.indexOf(docId)), docId].map((d) => this.name(d)).join(" → ");
        return { ...f, params: { ...f.params, $sourceError: docId === this.opts.self ? "A part studio cannot derive from itself." : `This would go round in a circle: ${loop}. Take one of these Derived features out.` } };
      }
      const at = typeof f.params.at === "number" && f.params.at > 0 ? Math.floor(f.params.at) : 0;
      wanted.add(this.key(docId, at));
      const e = this.entry(docId, at), doc = e.source.doc();
      if (!doc) { const why = e.source.failed(); return why ? { ...f, params: { ...f.params, $sourceError: `${this.name(docId)} cannot be read: ${why}.` } } : f; }
      // the source as its own page would build it, in the configuration this feature asks for (none: its defaults)
      const cfg = f.params.configuration;
      const input = studioInputs(doc, { configuration: cfg && typeof cfg === "object" && !Array.isArray(cfg) ? (cfg as ConfigChoice) : {}, filters: [e.inner.filter, ...e.more.filters] });
      return { ...f, params: { ...f.params, $source: { features: input.features, rollback: input.rollback, names: partNamesOf(doc) } as never } };
    });
    this.wanted = wanted;
    for (const [key, e] of Array.from(this.open)) if (!wanted.has(key)) { e.source.close(); e.inner.close(); e.more.close(); this.open.delete(key); }
    return out;
  };

  /**
   * An Assembly context feature (features/assembly-context.ts) gets every part studio its parts come from, as a
   * Derived feature gets its source: `$sources` by `sourceKey` (document and configuration), `$sourceErrors` for
   * one that cannot be read.  A part that would lead back to a studio being built (the lid shaped round the box,
   * the box round the lid) is read as it was when its context was taken (`seq`), which is older than what it is
   * built for, so this ends; `MAX_CONTEXTS` bounds how many such steps are followed.
   */
  private contextInput(f: FeatureInput, wanted: Set<string>): FeatureInput {
    const items = Array.isArray(f.params.items) ? (f.params.items as { docId?: unknown; configuration?: unknown; self?: unknown; seq?: unknown }[]) : [];
    const sources: { [key: string]: { features: FeatureInput[]; rollback: number } } = {}, errors: { [key: string]: string } = {};
    const chain = this.chain;
    for (const it of items) {
      if (!it || typeof it.docId !== "string" || !it.docId || it.self) continue;
      const cfg = it.configuration && typeof it.configuration === "object" && !Array.isArray(it.configuration) ? (it.configuration as ConfigChoice) : {};
      const key = sourceKey(it.docId, cfg);
      if (key in sources || key in errors) continue;
      const round = chain.includes(it.docId), at = round && typeof it.seq === "number" && it.seq > 0 ? Math.floor(it.seq) : 0;
      if (round && (!at || chain.length >= MAX_CONTEXTS)) { errors[key] = `it would go round in a circle through ${this.name(it.docId)}. Choose Edit in context again in the assembly.`; continue; }
      wanted.add(this.key(it.docId, at));
      const e = this.entry(it.docId, at), doc = e.source.doc();
      if (!doc) { const why = e.source.failed(); if (why) errors[key] = `${this.name(it.docId)} cannot be read: ${why}.`; continue; }
      const input = studioInputs(doc, { configuration: cfg, filters: [e.inner.filter, ...e.more.filters] });
      sources[key] = { features: input.features, rollback: input.rollback };
    }
    return { ...f, params: { ...f.params, $sources: sources as never, $sourceErrors: errors as never } };
  }

  private sourceChanged(): void {
    if (this.closed) return;
    if (!this.pending) for (const w of this.waiters.slice()) w();
    clearTimeout(this.timer);
    // edits arrive in bursts (a drag in the source's sketch): tell the builder once they pause
    this.timer = setTimeout(() => { if (!this.closed) this.opts.changed(); }, 60);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    for (const e of this.open.values()) { e.source.close(); e.inner.close(); e.more.close(); }
    this.open.clear(); this.wanted.clear();
    for (const w of this.waiters.slice()) w();
  }
}

/**
 * For a caller that builds a document ONCE instead of following it (Compare, a picture, the enclosure studio's
 * first draw): `make` builds the worker input with the feeds' filters, and is asked again for as long as a feed
 * is still reading something, because a source that has just arrived may name sources (and boards) of its own.
 * What comes back is the input with every Derived feature's `$source` in it, or, for one that cannot be read,
 * the reason.  `rounds` bounds the depth of sources of sources that is waited for.
 */
export async function settledInput<T>(feeds: readonly { readonly pending: boolean; settled(ms?: number): Promise<void> }[], make: () => T, rounds = 8, ms?: number): Promise<T> {
  let out = make();
  for (let i = 0; i < rounds && feeds.some((f) => f.pending); i++) {
    await Promise.all(feeds.map((f) => f.settled(ms)));
    out = make();
  }
  return out;
}
