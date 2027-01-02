// mcp/session — one live document held by the headless host, the way the browser editor holds
// the one it shows: joined over the collaboration socket, built from the server's snapshot and
// kept current by the ops everybody sends.  Edits made here leave as ordinary ops, so they reach
// the people in the document as they happen and are journalled like anyone else's.

/* eslint-disable @typescript-eslint/no-explicit-any */
import { ToolError } from "../ai/design";

const W = globalThis as any;
const K = (): any => W.KiCadCanvas;

export interface DocEntry { docId: string; path: string; docType: string }
export interface Conn { base: string; token: string; agent: string }

/** What a commit needs to be taken back later: the inverse changes, and every touched item as the commit left it. */
export interface UndoRecord { inverse: any[]; after: Record<string, string | null> }

const JOIN_TIMEOUT_MS = 20000, ACK_TIMEOUT_MS = 30000;
// Live drawing: at most this many steps per change, this long between them, and about this long for a whole change.
const LIVE_STEPS = 24, LIVE_PAUSE_MS = 110, LIVE_TOTAL_MS = 2200;
/** How long the mark on what an edit just drew stays up. */
const EDIT_MARK_MS = 60000;
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let opN = 0;

/** A sheet's page settings travel as a whole, though they are two things: the paper and the title block. */
type Page = { paper?: string; titleBlock?: string };
const PAGE_HALVES = ["paper", "titleBlock"] as const;
/** The page in a drawing that is being planned: as it is in the document, and the halves the plan has set itself. */
interface StagedPage { live: Page; mine: Page; id: string; typeName: string }
const plannedPage = (p: StagedPage): Page => ({ ...p.live, ...p.mine });

export class DocSession {
  kdoc: any = null;
  /** The snapshot the document was built from: its header is what a serialised copy starts with. */
  file = "";
  role = "viewer";
  lastUsed = Date.now();
  private ws: any = null;
  private lastSeq = 0;
  get revision(): number { return this.lastSeq; }
  private joined = false;
  private opening: Promise<void> | null = null;
  private onSnapshot: (() => void)[] = [];
  private acks = new Map<string, { ok(seq: number): void; fail(e: Error): void }>();
  private presence: any = null;
  private beat: any = 0;
  private fade: any = 0;
  private clientId = "";
  /** When this copy joined: the people already in the document are announced just after. */
  joinedAt = 0;
  /** The other people in the document as the server announces them: who they are, and their cursor, view and selection. */
  peers = new Map<string, { user: any; state: any }>();
  /** Bumped whenever the document changes under us; readers that cache derived data key on it. */
  version = 0;

  constructor(readonly entry: DocEntry, private conn: Conn) {}

  get IU(): number { return this.entry.docType === "kicad_sch" ? 1e4 : 1e6; }
  get open(): boolean { return !!this.ws && this.ws.readyState === 1 && this.joined && !!this.kdoc; }

  /** Use the newest token: the one a socket was opened with only matters at the next reconnect. */
  touch(conn: Conn): void { this.conn = conn; this.lastUsed = Date.now(); }

  /** Joined, with the document in memory.  Reconnects when the socket went away since the last call. */
  ensure(): Promise<void> {
    if (this.opening) return this.opening;
    if (this.ws && this.ws.readyState === 1 && this.joined) return Promise.resolve();   // a resync in flight is waited out by current()
    if (!this.opening) this.opening = this.connect().finally(() => { this.opening = null; });
    return this.opening;
  }

  private connect(): Promise<void> {
    this.close();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => { if (settled) return; settled = true; clearTimeout(timer); if (err) { this.close(); reject(err); } else resolve(); };
      const timer = setTimeout(() => done(new ToolError(`The server did not open ${this.entry.path} in time. Try again.`)), JOIN_TIMEOUT_MS);
      let sock: any;
      try { sock = new W.WebSocket(this.conn.base.replace(/^http/, "ws") + "/ws"); } catch (e) { done(new ToolError("The collaboration server could not be reached.")); return; }
      this.ws = sock; this.joined = false; this.kdoc = null; this.lastSeq = 0; this.peers.clear();
      this.clientId = "mcp-" + Math.random().toString(36).slice(2, 10);
      sock.onopen = () => sock.send(JSON.stringify({ type: "hello", proto: 1, token: this.conn.token, clientId: this.clientId, linkToken: null, client: "mcp", agent: this.conn.agent }));
      sock.onerror = () => { if (this.ws === sock) done(new ToolError("The collaboration server could not be reached.")); };
      sock.onclose = () => {
        if (this.ws !== sock) return;
        this.ws = null; this.joined = false; clearInterval(this.beat); clearTimeout(this.fade); this.peers.clear();
        for (const a of this.acks.values()) a.fail(new ToolError("The connection to the server dropped before the change was confirmed. Read the document again to see whether it was applied."));
        this.acks.clear();
        done(new ToolError(`The connection closed while opening ${this.entry.path}.`));
      };
      sock.onmessage = (ev: any) => {
        if (this.ws !== sock) return;
        let msg: any; try { msg = JSON.parse(String(ev.data)); } catch { return; }
        switch (msg.type) {
          case "hello_ok": this.me = `${msg.userId}:${msg.name}`; sock.send(JSON.stringify({ type: "join_doc", docId: this.entry.docId })); break;
          case "doc_info": this.joined = true; this.joinedAt = Date.now(); if (typeof msg.role === "string") this.role = msg.role; break;
          case "snapshot":
            if (typeof msg.file !== "string") break;
            try { this.load(msg.file, Number(msg.seq) || 0, msg.thenOps || []); } catch (e) { done(new ToolError(`${this.entry.path} could not be parsed.`)); break; }
            done(); for (const f of this.onSnapshot.splice(0)) f();
            break;
          case "op": this.remote(msg); break;
          case "ops": for (const op of msg.ops || []) if (!this.remote(op)) break; break;
          case "ack": { const a = msg.clientOpId && this.acks.get(msg.clientOpId); if (a) { this.acks.delete(msg.clientOpId); this.lastSeq = Math.max(this.lastSeq, Number(msg.seq) || 0); a.ok(Number(msg.seq) || 0); } break; }
          case "reset": this.resync(); break;
          case "presence":
            for (const [cid, e] of Object.entries(msg.peers || {})) {
              if (cid === this.clientId || cid.endsWith(":" + this.clientId)) continue;
              if (e === null) this.peers.delete(cid); else this.peers.set(cid, e as any);
            }
            break;
          case "peer_joined": if (msg.peer && msg.peer.clientId && msg.peer.clientId !== this.clientId && !this.peers.has(msg.peer.clientId)) this.peers.set(msg.peer.clientId, { user: msg.peer, state: null }); break;
          case "peer_left": if (msg.clientId) this.peers.delete(msg.clientId); break;
          case "error": {
            const a = msg.clientOpId && this.acks.get(msg.clientOpId);
            if (a) { this.acks.delete(msg.clientOpId); a.fail(new ToolError(refusal(msg.code))); this.resync(); }
            else if (msg.code === "desynced") this.resync();
            else if (msg.code === "auth_failed") done(new ToolError("The sign-in for this connection is no longer valid. Connect again."));
            else if (msg.code === "permission_denied" || msg.code === "not_found") { this.role = "none"; done(new ToolError(`You no longer have access to ${this.entry.path}.`)); this.close(); }
            break;
          }
          default: break;
        }
      };
    });
  }

  private load(file: string, seq: number, thenOps: any[]): void {
    const d = K().parseDoc(file, this.entry.docType);
    this.kdoc = d; this.file = file; this.lastSeq = seq; this.version++;
    for (const op of thenOps) { this.apply(op.changes || []); this.lastSeq = Math.max(this.lastSeq, Number(op.seq) || 0); }
    // a document reloaded while a drawing is being planned keeps the plan on top of the server's copy
    if (this.stage) for (const b of this.stage.batches) this.apply(b);
  }

  /** A change somebody else made.  Returns false when it showed a gap and a fresh base was asked for. */
  private remote(op: any): boolean {
    const n = Number(op.seq) || 0;
    if (n && this.lastSeq && n <= this.lastSeq) return true;                        // already have it
    if (n && this.lastSeq && n > this.lastSeq + 1) { this.resync(); return false; }   // missed one: start over from the server's copy
    if (n) this.lastSeq = n;
    if (this.kdoc && !this.apply(op.changes || [])) this.resync();
    // the page set by somebody else while a drawing is being planned: what the plan has set itself stays set here
    const p = this.stage && this.stage.page;
    if (p) for (const c of op.changes || []) if (c && c.docProps) {
      for (const h of PAGE_HALVES) if (typeof c.docProps[h] === "string") p.live[h] = c.docProps[h];
      if (this.kdoc) K().applyDocProps(this.kdoc, plannedPage(p));
    }
    return true;
  }

  /** Apply changes to the in-memory document.  False when one could not be taken (the copies have diverged). */
  /** The first change the last apply() could not make, for the error a caller shows. */
  lastDropped: string | null = null;

  apply(changes: any[]): boolean {
    const k = K(), doc = this.kdoc; let any = false, dropped = false; this.lastDropped = null;
    for (const c of changes) {
      if (c && c.docProps) { if (k.applyDocProps(doc, c.docProps)) any = true; continue; }
      if (c && c.typeName === "BOARD_SETUP") { if (k.boardSetup && k.boardSetup.applyBoardSetup(doc, c)) any = true; continue; }
      let ok = false;
      try { ok = k.applyChange(doc, c, this.IU); } catch (e) { console.warn("mcp host: change not applied", e); }
      if (ok) any = true;
      else if (c && (c.sexpr || c.itemSexpr || String(c.kind).toUpperCase() === "ADDED")) {
        dropped = true;
        if (!this.lastDropped) this.lastDropped = `${String(c.kind).toLowerCase()} ${c.typeName || "item"} ${c.id}${String(c.kind).toUpperCase() === "REMOVED" ? " (not in the document)" : ""}: ${String(c.sexpr || c.itemSexpr || "").replace(/\s+/g, " ").slice(0, 160)}`;
      }
    }
    if (any) { if (doc.type !== "sch") k.computeBBox(doc); this.version++; }
    return !dropped;
  }

  /** This assistant itself, at work in another process (src/mcp_host.rs): to the person they are one. */
  ownAssistant(u: any): boolean { return !!u && u.client === "mcp" && `${u.userId}:${u.name}` === this.me; }
  private me = "";

  private resync(): void {
    if (this.ws && this.ws.readyState === 1) { this.kdoc = null; this.ws.send(JSON.stringify({ type: "resync", docId: this.entry.docId })); }
  }

  /** The document as the server has it: waits out a resync that is under way. */
  async current(): Promise<any> {
    await this.ensure();
    if (!this.kdoc) await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new ToolError(`${this.entry.path} could not be reloaded from the server.`)), JOIN_TIMEOUT_MS);
      this.onSnapshot.push(() => { clearTimeout(t); resolve(); });
    });
    return this.kdoc;
  }

  private send(changes: any[]): Promise<number> {
    return new Promise<number>((ok, fail) => {
      if (!this.open) { fail(new ToolError("Not connected to the document.")); return; }
      const clientOpId = `mcp:${Date.now().toString(36)}:${++opN}`;
      const timer = setTimeout(() => { if (this.acks.delete(clientOpId)) fail(new ToolError("The server did not confirm the change in time. Read the document again to see whether it was applied.")); }, ACK_TIMEOUT_MS);
      this.acks.set(clientOpId, { ok: (seq) => { clearTimeout(timer); ok(seq); }, fail: (e) => { clearTimeout(timer); fail(e); } });
      this.ws.send(JSON.stringify({ type: "op", docId: this.entry.docId, clientOpId, baseSeq: null, changes }));
    });
  }

  /**
   * The editor's commit: apply here, send the op, wait for the server to accept it.  Returns what an undo needs.
   * When the server refuses the op the local copy is thrown away and reloaded, so nothing is left half applied.
   *
   * With `live`, the change is drawn the way a person would draw it: a few items at a time, each step its own op
   * with this peer's cursor on what it just drew, so the people in the document can follow the work.  The whole
   * of it takes a couple of seconds at most, however large the change is.
   */
  async commit(changes: any[], live = false, pace?: { steps: number; totalMs: number }): Promise<UndoRecord> {
    if (this.stage && changes.some((c) => c.typeName !== "BOARD_SETUP")) throw new ToolError("A drawing is being planned in this document; publish it first.");
    const k = K(), doc = this.kdoc; const inverse: any[] = [];
    for (const c of changes) {
      // a page size change (set_page) carries what the page was, so it can be put back
      if (c.docProps) { if (c.was) { inverse.push({ id: c.id, kind: "MODIFIED", typeName: c.typeName, docProps: { paper: c.was.paper, titleBlock: typeof c.was.titleBlock === "string" ? c.was.titleBlock : c.docProps.titleBlock }, was: { paper: c.docProps.paper, titleBlock: c.docProps.titleBlock } }); } continue; }
      if (c.typeName === "BOARD_SETUP") { const back = ["general", "layers", "setup"].filter((n) => c.was && typeof c.was[n] === "string" && c.was[n]).map((n) => ({ name: n, after: { type: "sexpr", v: c.was[n] } })); if (back.length) inverse.push({ id: c.id, kind: "MODIFIED", typeName: c.typeName, properties: back }); continue; }
      const it = doc.items.get(c.id);
      if (c.kind === "ADDED") inverse.push({ id: c.id, kind: "REMOVED", typeName: c.typeName, properties: [] });
      else if (it) inverse.push({ id: c.id, kind: c.kind === "REMOVED" ? "ADDED" : "MODIFIED", typeName: c.typeName, sexpr: k.serializeItem(doc, it) });
    }
    const steps = live && changes.length > 1 ? Math.min(changes.length, pace ? pace.steps : LIVE_STEPS) : 1;
    this.sending++;
    try {
      if (steps === 1) {
        this.apply(changes);
        await this.send(changes);
        this.show(changes.map((c) => c.id));
        if (live) await pause(LIVE_PAUSE_MS);
      } else {
        const per = Math.ceil(changes.length / steps); const wait = Math.max(25, Math.min(LIVE_PAUSE_MS, Math.round((pace ? pace.totalMs : LIVE_TOTAL_MS) / steps)));
        for (let i = 0; i < changes.length; i += per) {
          const part = changes.slice(i, i + per);
          this.apply(part); await this.send(part);
          this.show(part.map((c) => c.id));
          await pause(wait);
        }
      }
    } catch (e) {
      // A change is whole or it is not there.  Whatever of it reached the server (the steps already drawn, and a step
      // whose confirmation never came) is taken back against the server's own copy, and the error says what is left.
      const r = await this.takeBack(inverse);
      const said = (e instanceof Error ? e.message : String(e)).replace(/ Read the document again[^.]*\./, "").replace(/ Nothing was changed\./, "");
      const state = r.left > 0 ? `${r.left} item${r.left === 1 ? "" : "s"} of this change could not be taken back and ${r.left === 1 ? "is" : "are"} still in the document; read it before going on.`
        : r.left < 0 ? "The server could not be reached again, so part of this change may still be in the document; read it before going on."
        : r.undone ? "What had been drawn of this change was taken back: the document is as it was." : "Nothing was changed.";
      throw Object.assign(new ToolError(`${said} ${state}`), { left: r.left });
    } finally { this.sending--; }
    const after: Record<string, string | null> = {};
    for (const c of changes) { const it = doc.items.get(c.id); after[c.id] = it ? k.serialize(it.node) : null; }
    return { inverse: inverse.reverse(), after };
  }

  /** A commit is on its way to the server: the session must not be let go under it. */
  get busy(): boolean { return this.sending > 0 || this.acks.size > 0; }
  private sending = 0;

  /** The server's own copy, read anew (a local copy that took a change the server never confirmed is not to be trusted). */
  private async fresh(): Promise<any> {
    if (this.ws && this.ws.readyState === 1 && this.joined) this.resync();
    return this.current();
  }

  /**
   * After a commit failed part way: what of it is in the server's copy is taken out again.  `inverse` is the commit's
   * undo, in the order the changes were made.  Returns how many items it sent back (`undone`) and how many are still
   * not as they were (`left`; -1 when the server could not be read).
   */
  private async takeBack(inverse: any[]): Promise<{ undone: number; left: number }> {
    const k = K();
    const need = (doc: any): any[] => {
      const out: any[] = [];
      for (const inv of inverse.slice().reverse()) {
        if (inv.docProps || inv.typeName === "BOARD_SETUP") continue;
        const it = doc.items.get(inv.id);
        if (inv.kind === "REMOVED") { if (it) out.push(inv); }
        else if (!it) out.push(Object.assign({}, inv, { kind: "ADDED" }));
        else if (inv.kind === "MODIFIED" && k.serializeItem(doc, it) !== inv.sexpr) out.push(inv);
      }
      return out;
    };
    let undone = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const back = need(await this.fresh()); if (!back.length) return { undone, left: 0 };
        this.apply(back); await this.send(back); undone += back.length;
      } catch (e) { console.warn("mcp host: partial change not taken back yet", e instanceof Error ? e.message : e); await pause(400 * (attempt + 1)); }
    }
    try { return { undone, left: need(await this.fresh()).length }; } catch { return { undone, left: -1 }; }
  }

  // ---------------------------------------------------------------- planning a drawing before anyone sees it
  //
  // A script that draws a schematic works things out on the sheet itself: it draws a block, measures it, moves it,
  // tidies its fields, fits the page.  Sent as it goes, the people watching would see parts appear somewhere off the
  // page and jump into place.  While a stage is open the changes are applied to this copy only (every read of the
  // document sees them, so the script can measure and check), and nothing is sent.  When the stage closes, what the
  // planning ended with is drawn in one live change: each item once, at its final place, in the order it was first
  // drawn, so the watchers see the circuit being drawn where it stays.

  private stage: { batches: any[][]; before: Map<string, string | null>; types: Map<string, string>; order: string[]; page: StagedPage | null } | null = null;

  get staging(): boolean { return !!this.stage; }

  beginStage(): void { if (!this.stage) this.stage = { batches: [], before: new Map(), types: new Map(), order: [], page: null }; }

  /** Changes applied here only, remembered for the drawing.  Returns the ids of the items they added. */
  stageApply(changes: any[]): string[] {
    this.beginStage(); const st = this.stage!; const k = K(), doc = this.kdoc; const added: string[] = [];
    for (const c of changes) {
      if (c.docProps) {
        const p: StagedPage = st.page || (st.page = { live: { ...c.was }, mine: {}, id: c.id, typeName: c.typeName });
        for (const h of PAGE_HALVES) if (typeof c.docProps[h] === "string" && !(c.was && c.was[h] === c.docProps[h])) p.mine[h] = c.docProps[h];
        continue;
      }
      if (!st.before.has(c.id)) { const it = doc.items.get(c.id); st.before.set(c.id, it ? k.serializeItem(doc, it) : null); st.order.push(c.id); }
      if (c.typeName && !st.types.has(c.id)) st.types.set(c.id, c.typeName);
      if (c.kind === "ADDED") added.push(c.id);
    }
    st.batches.push(changes);
    if (!this.apply(changes)) throw new ToolError(`The change could not be applied to the document${this.lastDropped ? ` (${this.lastDropped})` : ""}.`);
    return added;
  }

  /** The stage as one list of changes from the document as it was to the document as planned; this copy goes back
   *  to how it was (the changes are not applied here), ready for commit().  Null when nothing differs. */
  private takeStage(symbols = true): any[] | null {
    const st = this.stage; this.stage = null; if (!st) return null;
    const k = K(), doc = this.kdoc; const gone: any[] = [], drawn: any[] = [], back: any[] = [];
    for (const id of st.order) {
      const it = doc.items.get(id); const now = it ? k.serializeItem(doc, it) : null; const was = st.before.get(id) ?? null; const typeName = st.types.get(id) || (it && it.typeName);
      if (now === was) continue;
      if (now === null) { gone.push({ id, kind: "REMOVED", typeName, properties: [] }); back.push({ id, kind: "ADDED", typeName, sexpr: was }); }
      else if (was === null) { drawn.push({ id, kind: "ADDED", typeName, sexpr: now }); back.push({ id, kind: "REMOVED", typeName, properties: [] }); }
      else { drawn.push({ id, kind: "MODIFIED", typeName, sexpr: now }); back.push({ id, kind: "MODIFIED", typeName, sexpr: was }); }
    }
    const page: any[] = [];
    if (st.page && typeof st.page.live.paper === "string") {
      const { id, typeName, live } = st.page; const next = plannedPage(st.page);
      if (live.paper !== next.paper || (typeof live.titleBlock === "string" && live.titleBlock !== next.titleBlock)) page.push({ id, kind: "MODIFIED", typeName, docProps: next, was: live });
      back.push({ id, kind: "MODIFIED", typeName, docProps: { paper: live.paper, titleBlock: typeof live.titleBlock === "string" ? live.titleBlock : next.titleBlock } });
    }
    this.apply(back.reverse());
    // A rebuild that puts back what it took off is not a change.  A script that clears a sheet or a board and draws
    // it again makes every item anew under a new id; an item that comes back exactly as it was (the same text but
    // for its ids) keeps its old self, so only what really differs is sent, drawn and recorded.  Schematic symbols
    // are matched only when this is the one document the script changed: a board synced in the same script already
    // points at the new symbols.
    if (gone.length && drawn.length) {
      const same = (sx: string) => sx.replace(/\((uuid|tstamp) "?[0-9a-fA-F-]{8,}"?\)/g, "");
      const old = new Map<string, any[]>();
      for (const g of gone) { const was = st.before.get(g.id); if (typeof was !== "string" || (!symbols && /^\(symbol\b/.test(was))) continue; const key = same(was); const l = old.get(key); if (l) l.push(g); else old.set(key, [g]); }
      const kept = new Set<any>(); const fresh: any[] = [];
      for (const d of drawn) { const l = d.kind === "ADDED" && typeof d.sexpr === "string" ? old.get(same(d.sexpr)) : undefined; if (l && l.length) kept.add(l.shift()); else fresh.push(d); }
      if (kept.size) { const rest = gone.filter((g) => !kept.has(g)); gone.length = 0; gone.push(...rest); drawn.length = 0; drawn.push(...fresh); }
    }
    const all = [...page, ...gone, ...drawn];
    return all.length ? all : null;
  }

  /** Draw what the stage planned, live, and close it.  Returns the undo record, or null when nothing changed. */
  async publishStage(live: boolean, symbols = true): Promise<UndoRecord | null> {
    const changes = this.takeStage(symbols); if (!changes) return null;
    // a whole drawing gets more steps and time than one batch: a block at a time, about a dozen seconds at most
    return this.commit(changes, live, live ? { steps: Math.min(changes.length, Math.max(LIVE_STEPS, Math.min(160, Math.ceil(changes.length / 4)))), totalMs: 12000 } : undefined);
  }

  /** Throw the plan away: this copy goes back to the document as it was, and nothing was sent. */
  dropStage(): number { const c = this.takeStage(); return c ? c.length : 0; }

  /** Tell the others where the work is: a cursor on what was just changed, with those items marked as this peer's selection. */
  private show(ids: string[]): void {
    const doc = this.kdoc; if (!doc) return; const IU = this.IU;
    const sel: string[] = [], boxes: number[][] = []; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const id of ids) {
      const b = doc.items.get(id)?.bbox; if (!b) continue;
      x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]);
      if (sel.length < 60) { sel.push(id); boxes.push([Math.round(b[0] * IU), Math.round(b[1] * IU), Math.round((b[2] - b[0]) * IU), Math.round((b[3] - b[1]) * IU)]); }
    }
    if (!isFinite(x0)) return;
    this.mark({ cursor: [Math.round(((x0 + x1) / 2) * IU), Math.round(((y0 + y1) / 2) * IU)], selection: sel, boxes }, EDIT_MARK_MS);
  }

  /**
   * Put this peer's mark on the document for everyone in it: a cursor, a selection, lines and a view, the same
   * presence a person's editor sends.  It is taken off again after `ms`, so nothing an assistant pointed at stays
   * marked once the conversation has moved on.
   */
  /** What the assistant is doing in this project now ("Running checks"), shown beside its name like a person's
   *  activity (editor/presence-activity.ts); null when it is idle.  It rides along with whatever else it shows. */
  setActivity(label: string | null): void {
    if ((this.activity || null) === (label || null)) return;
    this.activity = label || null;
    const base = this.presence || { sheetFile: this.entry.path };
    this.presence = Object.assign({}, base, { activity: this.activity || undefined });
    this.sendPresence();
  }
  private activity: string | null = null;

  mark(state: any, ms: number): void {
    this.presence = Object.assign({}, state, { sheetFile: this.entry.path, activity: this.activity || undefined });
    this.sendPresence();
    // the server forgets a silent peer after 30 s; keep the mark up until it is due to go
    clearInterval(this.beat); clearTimeout(this.fade);
    this.beat = setInterval(() => this.sendPresence(), 10000);
    this.fade = setTimeout(() => this.unmark(), ms);
    for (const t of [this.beat, this.fade]) if (t && typeof t.unref === "function") t.unref();
  }

  /** Take the mark off: the peer stays in the document, pointing at nothing. */
  unmark(): boolean {
    clearInterval(this.beat); clearTimeout(this.fade);
    const had = !!this.presence && (!!this.presence.cursor || !!(this.presence.selection && this.presence.selection.length));
    this.presence = { selection: [], ghost: [], sheetFile: this.entry.path, activity: this.activity || undefined };
    this.sendPresence();
    return had;
  }
  private sendPresence(): void {
    if (this.open && this.presence) this.ws.send(JSON.stringify({ type: "presence", docId: this.entry.docId, state: this.presence }));
  }

  close(): void {
    clearInterval(this.beat); clearTimeout(this.fade); this.peers.clear();
    const s = this.ws; this.ws = null; this.joined = false;
    if (s) { try { s.onclose = null; s.close(); } catch { /* already closed */ } }
    for (const a of this.acks.values()) a.fail(new ToolError("The connection to the document was closed."));
    this.acks.clear();
  }
}

function refusal(code: string): string {
  if (code === "permission_denied") return "The server refused the change: you have view-only access to this project.";
  if (code === "bad_op") return "The server refused the change as malformed. Nothing was changed.";
  return `The server refused the change (${code || "error"}). Nothing was changed.`;
}

// ---------------------------------------------------------------- whole-file documents (.kicad_pro)

interface Live { file: string; seq: number; ops: any[]; role: string }

/** One short conversation with a document over its own socket: join, hand over the catch-up, optionally send an op. */
function withDocument<T>(conn: Conn, docId: string, onJoined: (live: Live, sendOp: (changes: any[]) => Promise<number>) => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false, role = "viewer"; let sock: any = null;
    const acks = new Map<string, { ok(seq: number): void; fail(e: Error): void }>();
    const done = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); try { if (sock) sock.close(); } catch { /* closed */ } fn(); };
    const timer = setTimeout(() => done(() => reject(new Error("the server did not answer"))), JOIN_TIMEOUT_MS);
    const sendOp = (changes: any[]) => new Promise<number>((ok, fail) => {
      if (!sock || sock.readyState !== 1) { fail(new Error("not connected")); return; }
      const clientOpId = `mcp-file:${Date.now().toString(36)}:${++opN}`; acks.set(clientOpId, { ok, fail });
      sock.send(JSON.stringify({ type: "op", docId, clientOpId, baseSeq: null, changes }));
    });
    try { sock = new W.WebSocket(conn.base.replace(/^http/, "ws") + "/ws"); } catch (e) { done(() => reject(new Error("connection failed"))); return; }
    const s = sock;
    s.onopen = () => s.send(JSON.stringify({ type: "hello", proto: 1, token: conn.token, clientId: "mcp-file-" + Math.random().toString(36).slice(2, 10), linkToken: null, client: "mcp", agent: conn.agent, quiet: true }));
    s.onerror = () => done(() => reject(new Error("connection failed")));
    s.onclose = () => done(() => reject(new Error("connection closed")));
    s.onmessage = (ev: any) => {
      let msg: any; try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.type === "hello_ok") s.send(JSON.stringify({ type: "join_doc", docId }));
      else if (msg.type === "doc_info") role = msg.role || "viewer";
      else if (msg.type === "snapshot" && typeof msg.file === "string") onJoined({ file: msg.file, seq: Number(msg.seq) || 0, ops: msg.thenOps || [], role }, sendOp).then((v) => done(() => resolve(v)), (e) => done(() => reject(e instanceof Error ? e : new Error(String(e)))));
      else if (msg.type === "ack" && msg.clientOpId && acks.has(msg.clientOpId)) { const a = acks.get(msg.clientOpId)!; acks.delete(msg.clientOpId); a.ok(Number(msg.seq) || 0); }
      else if (msg.type === "error") { const a = msg.clientOpId ? acks.get(msg.clientOpId) : undefined; if (a) a.fail(new Error(msg.code || "refused")); else done(() => reject(new Error(msg.code || "refused"))); }
    };
  });
}

/** A whole-file document in its current state: the newest snapshot with the value edits journalled after it laid over. */
export async function readTextDocument(conn: Conn, docId: string): Promise<string> {
  const live = await withDocument(conn, docId, (l) => Promise.resolve(l));
  const edits: { path: string[]; value: any }[] = [];
  for (const op of live.ops) for (const c of op.changes || []) {
    if (c.typeName !== "PROJECT_FILE") continue;
    for (const p of c.properties || []) if (p.after && p.name) edits.push({ path: String(p.name).split("."), value: p.after.v });
  }
  if (!edits.length) return live.file;
  try { return K().projectFile.editProject(live.file, edits).text; } catch { return live.file; }
}

/** A rules file (.kicad_dru) in its current state: the newest snapshot, or the text of the last rules edit after it. */
export async function readRulesDocument(conn: Conn, docId: string): Promise<string> {
  const live = await withDocument(conn, docId, (l) => Promise.resolve(l));
  let text = live.file;
  for (const op of live.ops) for (const c of op.changes || []) {
    if (c.typeName !== "DESIGN_RULES_FILE") continue;
    for (const p of c.properties || []) if (p.name === "text" && p.after && typeof p.after.v === "string") text = p.after.v;
  }
  return text;
}

/**
 * Store a new rules file (.kicad_dru) the way the editor's Constraint Manager does: an op carrying the whole text,
 * then the text as the snapshot at that op.
 */
export async function writeRulesDocument(conn: Conn, docId: string, text: string, label: string): Promise<void> {
  const ok = await withDocument(conn, docId, async (live, sendOp) => {
    if (live.role !== "editor") throw new ToolError("You have view-only access to this project.");
    const seq = await sendOp([{ id: "rules", kind: "MODIFIED", typeName: "DESIGN_RULES_FILE", note: label, properties: [{ name: "text", after: { type: "string", v: text } }] }]);
    const r = await W.fetch(`/api/docs/${docId}/snapshots?seq=${seq}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: text });
    return r.ok;
  });
  if (!ok) throw new ToolError("The rules file could not be saved.");
}

/** Replace a project text file (a library table, a design block's files) the way the editor's writeProjectText does:
 *  an op that records the new text, then the text as the snapshot at that op. */
export async function writeTextDocument(conn: Conn, docId: string, text: string, label: string): Promise<boolean> {
  return withDocument(conn, docId, async (live, sendOp) => {
    if (live.role !== "editor") throw new ToolError("You have view-only access to this project.");
    const seq = await sendOp([{ id: "table", kind: "MODIFIED", typeName: "LIB_TABLE", note: label, properties: [{ name: "text", after: { type: "string", v: text } }] }]);
    const r = await W.fetch(`/api/docs/${docId}/snapshots?seq=${seq}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: text });
    return r.ok;
  });
}

/** The dotted paths at which two plain JSON values differ, with the new value at each (arrays are compared whole). */
export function jsonDiff(a: any, b: any, path: string[] = [], out: { path: string[]; value: any }[] = []): { path: string[]; value: any }[] {
  const obj = (v: any) => v && typeof v === "object" && !Array.isArray(v);
  if (obj(a) && obj(b)) { for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { if (k in b) jsonDiff(a[k], b[k], [...path, k], out); } return out; }
  if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ path, value: b });
  return out;
}

/**
 * Change the project file: `mutate` edits the parsed settings, and only the values it changed are written, so the
 * rest of the file keeps KiCad's own formatting.  Stored the way the editor stores it: an op that records the
 * edit, then the new file as the snapshot at that op.
 */
export async function editProjectFile(conn: Conn, docId: string, mutate: (pro: any) => void, label: string): Promise<{ text: string; changed: number }> {
  const before = await readTextDocument(conn, docId);
  const was = JSON.parse(before), now = JSON.parse(before); mutate(now);
  const edits = jsonDiff(was, now); if (!edits.length) return { text: before, changed: 0 };
  const res = K().projectFile.editProject(before, edits);
  const ok = await withDocument(conn, docId, async (live, sendOp) => {
    if (live.role !== "editor") throw new ToolError("You have view-only access to this project.");
    const seq = await sendOp([{ id: "project", kind: "MODIFIED", typeName: "PROJECT_FILE", note: label, properties: res.changed.map((e: any) => ({ name: e.path.join("."), after: { type: "json", v: e.value } })) }]);
    const r = await W.fetch(`/api/docs/${docId}/snapshots?seq=${seq}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: res.text });
    return r.ok;
  });
  if (!ok) throw new ToolError("The project file could not be saved.");
  return { text: res.text, changed: res.changed.length };
}
