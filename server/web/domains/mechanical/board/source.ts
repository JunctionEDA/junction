// source.ts — a board document of the project, read live: `BoardSource` joins the board on the collaboration
// socket the editors use (server/src/ws.rs), takes the stored file and the edits since, and then every op as it
// is made, and keeps a `BoardReader` (model.ts) in step.
//
//   const src = new BoardSource({ docId, signedIn, onChange: (delta, timing) => …, onStatus: (s) => … });
//   src.start();  …  src.reader  …  src.close();
//
// It writes one kind of thing, when a person moves a part of the board in the model (boardmove/) or a part that
// follows the model has to follow it (boardlink/): `write(changes)` applies board changes here at once, sends
// them as any editor of the board does, and resolves when the server has stored them (or says why it did not).
//
// The rules are those of shared/itemdoc/sync.ts: a gap in the sequence asks for a fresh copy, a dropped socket
// reconnects and asks only for what it missed, and a change of ours that is not acknowledged yet stays on top of
// whatever arrives before its ack and is sent again after a reconnect.  What it does not do is keep changes for
// later: a board that is not connected cannot be written (`readOnly()` says so), because a part that moves on
// somebody's board an hour afterwards is worse than one that did not move.
import { stableJson, type Json } from "../../../shared/itemdoc/itemdoc";
import { applyBoardChanges, boardText, parseBoard, type BoardChange } from "../../pcb/exports/board-geometry";
import { BoardReader, type BoardDelta } from "./model";

export type BoardSourceState = "connecting" | "live" | "offline" | "error";
export interface BoardSourceStatus { state: BoardSourceState; text: string }
/** How long the steps of one update took, ms: applying the ops to the document, and reading the changed items. */
export interface BoardTiming { apply: number; read: number; at: number }

export interface BoardSourceOptions {
  docId: string;
  signedIn: boolean;
  /** The board changed.  `delta` says what, so each consumer does only its share. */
  onChange(delta: BoardDelta, timing: BoardTiming): void;
  onStatus?(status: BoardSourceStatus): void;
  /** test seams */
  socketUrl?: string; fetchTicket?: () => Promise<string>; WebSocketImpl?: typeof WebSocket;
}

/** What became of a change: stored by the server, or not and why. */
export interface BoardWrite { ok: boolean; why: string }

interface Op { seq: number; changes: BoardChange[]; author?: string }
interface Pending { clientOpId: string; changes: BoardChange[]; done(r: BoardWrite): void }
const now = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

export class BoardSource {
  reader: BoardReader | null = null;
  status: BoardSourceStatus = { state: "connecting", text: "connecting…" };
  /** ops applied since the board was loaded */
  opsSeen = 0;
  /** the stored file the document was last read from: its header is what `text()` writes the board out with */
  private file = "";
  private ws: WebSocket | null = null;
  private gen = 0;
  private retries = 0;
  private lastSeq = 0;
  private resyncAt = 0;
  private closed = false;
  private clientId = "";
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** what this person may do with the board, as the server says ("editor", "commenter", "viewer"); null: not said */
  role: string | null = null;
  /** changes made here that the server has not stored yet, oldest first */
  private pending: Pending[] = [];
  private opN = 0;
  private joined = false;
  /** a fresh copy was asked for because one of our changes turned out to be older than what is held here (see "ack") */
  private refetching = false;

  constructor(private readonly opts: BoardSourceOptions) {}

  start(): void { this.closed = false; void this.connect(); }
  close(): void {
    this.closed = true; this.gen++;
    clearTimeout(this.retryTimer);
    // what was already handed to the socket still leaves before it closes; nobody is left to hear its answer
    if (this.ws) { this.ws.onclose = null; this.ws.onmessage = null; try { this.ws.close(); } catch (e) { /* already gone */ } this.ws = null; }
    this.joined = false;
    for (const op of this.pending.splice(0)) op.done({ ok: false, why: "The board was closed before the change was stored." });
  }

  /** "" when this person may change the board now; otherwise why not, in a sentence. */
  readOnly(): string {
    if (this.role !== null && this.role !== "editor") return this.role === "commenter" ? "You can comment on this board, but not edit it." : "You have view-only access to this board.";
    if (!this.opts.signedIn) return "Sign in to change the board.";
    if (this.status.state === "error") return `The board cannot be changed: ${this.status.text}.`;
    if (!this.reader || !this.joined || this.role === null) return this.reader && !this.joined ? "The board is not connected right now." : "The board is still being read.";
    return "";
  }

  /** How many changes made here the server has not stored yet. */
  get unsaved(): number { return this.pending.length; }

  /**
   * Change the board: applied here at once (onChange is called before this returns), sent, and stored by the server
   * like an edit made in the board editor.  Resolves when it is stored.  A change that is refused is taken back
   * (the server's copy of the board is read again).
   */
  write(changes: BoardChange[]): Promise<BoardWrite> {
    const why = this.readOnly();
    if (why) return Promise.resolve({ ok: false, why });
    if (!changes.length) return Promise.resolve({ ok: true, why: "" });
    return new Promise<BoardWrite>((done) => {
      const op: Pending = { clientOpId: `cad:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 7)}:${++this.opN}`, changes, done };
      this.pending.push(op);       // before it is sent: a dropped socket sends it again
      this.applied(changes);
      this.send(op);
    });
  }

  private send(op: Pending): void {
    if (this.ws && this.ws.readyState === 1 && this.joined) this.ws.send(JSON.stringify({ type: "op", docId: this.opts.docId, clientOpId: op.clientOpId, baseSeq: null, changes: op.changes }));
  }
  /** The board cannot be had any more: say so, to whoever waits for a change to be stored as well. */
  private fail(text: string): void {
    this.setStatus("error", text);
    for (const op of this.pending.splice(0)) op.done({ ok: false, why: `The board was lost before the change was stored: ${text}.` });
  }
  /** Take changes into the document and tell. */
  private applied(changes: readonly BoardChange[]): void {
    const reader = this.reader; if (!reader) return;
    const t0 = now(), touched = applyBoardChanges(reader.doc, changes);
    if (!touched.size) return;
    const t1 = now(), delta = reader.update(touched);
    this.opts.onChange(delta, { apply: t1 - t0, read: now() - t1, at: t0 });
  }

  /** The number of the board's last change on the server: which change of the board something was made for. */
  get seq(): number { return this.lastSeq; }
  /** The board as a .kicad_pcb file as it is now (for KiCad's engine: enclosure-follow.ts); "" before it is read. */
  text(): string { return this.reader && this.file ? boardText(this.reader.doc, this.file) : ""; }

  private setStatus(state: BoardSourceState, text: string): void { this.status = { state, text }; this.opts.onStatus?.(this.status); }

  private retry(): void {
    if (this.closed) return;
    const gen = this.gen, delay = Math.min(15000, 1000 * Math.pow(2, this.retries++));
    this.setStatus("offline", `reconnecting in ${Math.round(delay / 1000)}s`);
    this.retryTimer = setTimeout(() => { if (gen === this.gen && !this.closed) void this.connect(); }, delay);
  }

  private async connect(): Promise<void> {
    const gen = ++this.gen;
    this.setStatus("connecting", this.retries ? "reconnecting…" : "connecting…");
    let token = "";
    if (this.opts.signedIn) {
      try {
        token = this.opts.fetchTicket ? await this.opts.fetchTicket()
          : await fetch("/api/ws-ticket", { headers: { "content-type": "application/json" } }).then(async (r) => { if (!r.ok) throw new Error(`${r.status}`); return (await r.json()).token || ""; });
      } catch (e) {
        if (gen !== this.gen) return;
        if (/^40[13]/.test(String((e as Error).message))) { this.fail("sign-in expired"); return; }
        this.retry(); return;
      }
    }
    if (gen !== this.gen || this.closed) return;
    const url = this.opts.socketUrl || `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
    let sock: WebSocket;
    try { sock = new (this.opts.WebSocketImpl || WebSocket)(url); } catch (e) { this.setStatus("error", "connection blocked"); return; }
    this.ws = sock; this.joined = false; this.refetching = false;
    let greeted = false;
    const watchdog = setTimeout(() => { if (this.ws === sock && !greeted) { try { sock.close(); } catch (e) { /* closing */ } } }, 8000);
    sock.onopen = () => {
      if (this.ws !== sock) return;
      if (!this.clientId) this.clientId = "web-" + Math.random().toString(36).slice(2, 10);
      sock.send(JSON.stringify({ type: "hello", proto: 1, token, clientId: this.clientId, linkToken: null, client: "web", quiet: true }));
    };
    sock.onclose = () => {
      clearTimeout(watchdog);
      if (this.ws !== sock || gen !== this.gen) return;
      this.ws = null; this.joined = false;
      this.retry();
    };
    sock.onmessage = (ev) => {
      if (this.ws !== sock) return;
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(String(ev.data)); } catch (e) { return; }
      if (msg.type === "hello_ok") {
        greeted = true; clearTimeout(watchdog); this.retries = 0;
        if (typeof msg.clientId === "string") this.clientId = msg.clientId;
        // a reconnect asks only for what it missed; the first join takes the file
        sock.send(JSON.stringify(this.reader && this.lastSeq ? { type: "join_doc", docId: this.opts.docId, sinceSeq: this.lastSeq } : { type: "join_doc", docId: this.opts.docId }));
        return;
      }
      this.onMessage(sock, msg);
    };
  }

  private onMessage(sock: WebSocket, msg: Record<string, unknown>): void {
    if (msg.docId && msg.docId !== this.opts.docId) return;
    switch (msg.type) {
      case "doc_info":
        this.joined = true;
        this.role = typeof msg.role === "string" ? msg.role : null;
        this.setStatus("live", "live");
        // a tail-only join sends no snapshot: what is still not stored goes out again now
        if (this.reader) for (const op of this.pending) this.send(op);
        return;
      case "role": if (typeof msg.role === "string" && msg.role !== this.role) { this.role = msg.role; this.setStatus(this.status.state, this.status.text); } return;
      case "snapshot": {
        if (typeof msg.file !== "string") return;
        const t0 = now();
        let delta: BoardDelta;
        try {
          const doc = parseBoard(msg.file);
          this.file = msg.file;
          const then = (msg.thenOps as Op[]) || [];
          for (const op of then) applyBoardChanges(doc, op.changes || []);
          for (const op of this.pending) applyBoardChanges(doc, op.changes);   // ours are not in the server's copy yet
          this.lastSeq = then.length ? Number(then[then.length - 1].seq) || Number(msg.seq) || 0 : Number(msg.seq) || 0;
          const t1 = now();
          if (!this.reader) this.reader = new BoardReader();
          delta = this.reader.reload(doc);
          this.refetching = false;
          for (const op of this.pending) this.send(op);
          this.opts.onChange(delta, { apply: t1 - t0, read: now() - t1, at: t0 });
        } catch (e) { console.warn(e); this.setStatus("error", "the board could not be read"); }
        return;
      }
      case "op": this.remote(sock, [{ seq: Number(msg.seq), changes: (msg.changes as BoardChange[]) || [], author: (msg.author as { clientId?: string } | undefined)?.clientId }]); return;
      case "ops": this.remote(sock, ((msg.ops as (Op & { author?: unknown })[]) || []).map((op) => ({ seq: Number(op.seq), changes: op.changes || [], author: (op.author as { clientId?: string } | undefined)?.clientId }))); return;
      case "ack": {
        const i = this.pending.findIndex((p) => p.clientOpId === msg.clientOpId), seq = Number(msg.seq) || 0;
        if (i >= 0) {
          const [op] = this.pending.splice(i, 1);
          // Stored before something already held here (the connection dropped before its ack arrived, and since then
          // it sat on top of what others did after it): only a fresh copy puts it back in its place.
          if (seq && seq <= this.lastSeq && !this.refetching) { this.refetching = true; this.resync(sock, true); }
          this.lastSeq = Math.max(this.lastSeq, seq);
          op.done({ ok: true, why: "" });
        } else this.lastSeq = Math.max(this.lastSeq, seq);
        return;
      }
      case "reset": this.resync(sock, true); return;
      case "error": {
        const code = String(msg.code || "");
        if (typeof msg.clientOpId === "string") {
          // that one change was refused: forget it and take the server's board back
          const i = this.pending.findIndex((p) => p.clientOpId === msg.clientOpId);
          const op = i >= 0 ? this.pending.splice(i, 1)[0] : null;
          if (code === "permission_denied") { this.role = typeof msg.role === "string" ? msg.role : "viewer"; this.setStatus(this.status.state, this.status.text); }
          this.resync(sock, true);
          if (op) op.done({ ok: false, why: code === "permission_denied" ? "You have view-only access to this board." : `The server refused the change${msg.message ? ` (${String(msg.message)})` : ""}.` });
          return;
        }
        if (code === "auth_failed") { sock.onclose = null; sock.close(); this.ws = null; this.joined = false; this.fail("sign-in expired"); }
        else if (code === "desynced") this.resync(sock, true);
        else if (code === "not_joined") { this.joined = false; sock.send(JSON.stringify({ type: "join_doc", docId: this.opts.docId })); }
        else if (code === "permission_denied") this.fail("no access to this board");
        else if (code === "not_found") this.fail("this board has no stored file yet");
        return;
      }
    }
  }

  /** Sequenced ops from the server, in order.  They are applied together and reported as one change. */
  private remote(sock: WebSocket, ops: Op[]): void {
    const reader = this.reader; if (!reader) return;
    const t0 = now();
    const touched = new Set<string>();
    for (const op of ops) {
      if (op.seq && this.lastSeq && op.seq <= this.lastSeq) continue;                    // already applied
      if (op.seq && this.lastSeq && op.seq > this.lastSeq + 1) { this.resync(sock, false); break; }
      if (op.seq) this.lastSeq = op.seq;
      this.opsSeen++;
      // one of ours in the catch-up after a reconnect: it has its place in the sequence now and is no longer on top
      if (op.author && op.author === this.clientId && this.pending.length && stableJson(this.pending[0].changes as unknown as Json) === stableJson(op.changes as unknown as Json)) this.pending.shift()!.done({ ok: true, why: "" });
      const here = applyBoardChanges(reader.doc, op.changes);
      // ours that are not stored yet come after this one in the server's order: they stay on top
      for (const mine of this.pending) { const again = mine.changes.filter((c) => here.has(String(c.id))); if (again.length) applyBoardChanges(reader.doc, again); }
      for (const id of here) touched.add(id);
    }
    if (!touched.size) return;
    const t1 = now();
    const delta = reader.update(touched);
    this.opts.onChange(delta, { apply: t1 - t0, read: now() - t1, at: t0 });
  }

  private resync(sock: WebSocket, force: boolean): void {
    if (sock.readyState !== 1) return;
    if (!force && Date.now() - this.resyncAt < 3000) return;
    this.resyncAt = Date.now();
    sock.send(JSON.stringify({ type: "resync", docId: this.opts.docId }));
  }
}
