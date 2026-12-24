// offline-journal.ts — the edits of this tab the server has not acknowledged, kept in the browser's IndexedDB so they
// outlive the tab.
//
// E.pendingOps (net.ts) already keeps an edit until its ack and sends it again after a reconnect, but it lives in
// memory: an edit made while the connection was down was gone once the tab was closed or reloaded before the
// connection came back.  Each pending edit is now also written here (journalPut) and removed on its ack
// (journalAck).  This is the local half of a two-part save, as cloud design tools do it: the server is where an edit
// is saved for everyone, the device is where it waits until then.
//
// A record belongs to the tab that made it.  Every tab holds a Web Lock named after its own id for as long as it is
// open, so a record whose tab no longer holds its lock was left behind by a tab that closed (or crashed) with edits
// unsent.  When that document is opened again, the person is asked whether to send those edits or discard them
// (recoverOrphans).  They are sent through a helper socket that introduces itself with the *original* client id, so
// the server's (document, client, clientOpId) dedup still holds: an edit that did reach the server before the tab
// closed (its ack was lost) is acknowledged again, never applied twice.  Edits are whole-item and per-property
// changes, so an edit sent late is the latest word on what it touches, the same rule as the desktop's offline merge
// ("changed on both sides: this copy wins").
import { askChoice } from "../../../shared/components/msgbox";
import { state } from "./appstore";
import { E } from "./state";
import { api, toast } from "./util";
import type { PendingOp } from "./types";

const DB = "junction-edits", STORE = "pending", LOCK_PREFIX = "junction-tab:";

export interface JournalRecord {
  key: string;          // `${clientId}|${clientOpId}`
  tab: string;          // the tab that made it (its Web Lock is `junction-tab:<tab>`)
  clientId: string;     // the session's client id when it was made (the server's dedup key)
  clientOpId: string;
  docId: string;
  userId: number | null;
  op: PendingOp;
  at: number;           // when it was made (ms)
  n: number;            // order within the tab
}

const TAB = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
let n = 0;
let dbp: Promise<IDBDatabase | null> | null = null;
let locked = false;

function hasIdb(): boolean { try { return typeof indexedDB !== "undefined" && !!indexedDB; } catch (e) { return false; } }
type Locks = { request(name: string, cb: () => Promise<void>): Promise<void>; query(): Promise<{ held?: { name?: string }[] }> };
function locks(): Locks | null { const l = (globalThis.navigator as unknown as { locks?: Locks } | undefined)?.locks; return l && typeof l.query === "function" ? l : null; }

/** Hold this tab's lock for as long as the page lives (released by the browser when the tab goes). */
function holdTabLock(): void {
  if (locked) return; locked = true;
  const l = locks(); if (!l) return;
  l.request(LOCK_PREFIX + TAB, () => new Promise<void>(() => { /* never resolves: held until the page is gone */ })).catch(() => {});
}

function db(): Promise<IDBDatabase | null> {
  if (dbp) return dbp;
  dbp = new Promise((resolve) => {
    if (!hasIdb()) { resolve(null); return; }
    let req: IDBOpenDBRequest;
    try { req = indexedDB.open(DB, 1); } catch (e) { resolve(null); return; }
    req.onupgradeneeded = () => { const d = req.result; if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: "key" }).createIndex("docId", "docId"); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbp;
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const d = await db(); if (!d) return undefined;
  return new Promise((resolve) => {
    let out: T | undefined;
    try {
      const t = d.transaction(STORE, mode), r = fn(t.objectStore(STORE));
      if (r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => resolve(out); t.onerror = () => resolve(undefined); t.onabort = () => resolve(undefined);
    } catch (e) { resolve(undefined); }
  });
}

/** The client id this tab's edits are sent under: made now if the socket has not connected yet (connect() keeps it). */
function clientId(): string {
  if (!E.myClientId) E.myClientId = "web-" + Math.random().toString(36).slice(2, 10);
  return String(E.myClientId);
}

/** Keep an unacknowledged edit beyond this tab's life. */
export function journalPut(clientOpId: string, op: PendingOp): void {
  if (!op.docId || !state.me) return;
  holdTabLock();
  const cid = clientId();
  const rec: JournalRecord = { key: `${cid}|${clientOpId}`, tab: TAB, clientId: cid, clientOpId, docId: op.docId, userId: (state.me as { id?: number }).id ?? null, op, at: Date.now(), n: ++n };
  void tx("readwrite", (s) => s.put(rec));
}

/** The server acknowledged (or refused) an edit: forget it here.  The id it was made under may since have gained
 *  the server's user prefix, so both spellings are removed. */
export function journalAck(clientOpId: string): void {
  if (!hasIdb()) return;
  const cid = String(E.myClientId || ""), bare = cid.replace(/^\d+:/, "");
  void tx("readwrite", (s) => { s.delete(`${cid}|${clientOpId}`); if (bare !== cid) s.delete(`${bare}|${clientOpId}`); else s.delete(`${(state.me as { id?: number } | null)?.id}:${cid}|${clientOpId}`); });
}

/** Every record kept for a document. */
export async function journalRecords(docId: string): Promise<JournalRecord[]> {
  const all = await tx<JournalRecord[]>("readonly", (s) => s.index("docId").getAll(docId));
  return (all || []).sort((a, b) => a.at - b.at || a.n - b.n);
}

async function heldTabs(): Promise<Set<string> | null> {
  const l = locks(); if (!l) return null;
  try {
    const q = await l.query(), out = new Set<string>();
    for (const h of q.held || []) if (h.name && h.name.startsWith(LOCK_PREFIX)) out.add(h.name.slice(LOCK_PREFIX.length));
    return out;
  } catch (e) { return null; }
}

/** Records of a document left by tabs that are gone, made by the person signed in now. */
export async function orphanRecords(docId: string): Promise<JournalRecord[]> {
  const held = await heldTabs(); if (!held) return [];   // without Web Locks a live tab cannot be told from a closed one
  const me = (state.me as { id?: number } | null)?.id ?? null;
  return (await journalRecords(docId)).filter((r) => r.tab !== TAB && !held.has(r.tab) && r.userId === me);
}

async function forget(recs: JournalRecord[]): Promise<void> { await tx("readwrite", (s) => { for (const r of recs) s.delete(r.key); }); }

/** Send records over a quiet helper socket under their own client ids; resolves with how many the server took. */
export function sendRecords(docId: string, recs: JournalRecord[], timeoutMs = 20000): Promise<{ sent: number; refused: number }> {
  const byClient = new Map<string, JournalRecord[]>();
  for (const r of recs) { const l = byClient.get(r.clientId) || []; l.push(r); byClient.set(r.clientId, l); }
  let sent = 0, refused = 0;
  const one = (cid: string, list: JournalRecord[]) => new Promise<void>((resolve, reject) => {
    let sock: WebSocket | null = null, settled = false;
    const waiting = new Set(list.map((r) => r.clientOpId));
    const done = (err?: Error) => { if (settled) return; settled = true; clearTimeout(timer); try { sock?.close(); } catch (e) { /* closed */ } if (err) reject(err); else resolve(); };
    const timer = setTimeout(() => done(new Error("the server did not answer")), timeoutMs);
    (api("/api/ws-ticket") as Promise<{ token?: string }>).then((ticket) => {
      if (settled) return;
      const s = sock = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
      s.onopen = () => s.send(JSON.stringify({ type: "hello", proto: 1, token: ticket.token || "", clientId: cid, linkToken: null, client: "web", quiet: true }));
      s.onerror = () => done(new Error("connection failed"));
      s.onclose = () => done(waiting.size ? new Error("connection closed") : undefined);
      s.onmessage = (ev) => {
        let m: { type?: string; clientOpId?: string; code?: string; role?: string };
        try { m = JSON.parse(String(ev.data)); } catch (e) { return; }
        if (m.type === "hello_ok") s.send(JSON.stringify({ type: "join_doc", docId }));
        else if (m.type === "doc_info") {
          if (m.role !== "editor") { done(new Error("permission_denied")); return; }
          // oldest first, all at once: the server sequences them in this order
          for (const r of list) {
            const op = r.op;
            if (op.also && op.also.length) s.send(JSON.stringify({ type: "op_multi", docId, clientOpId: r.clientOpId, changes: op.changes, also: op.also }));
            else s.send(JSON.stringify({ type: "op", docId, clientOpId: r.clientOpId, baseSeq: null, changes: op.changes }));
          }
        } else if (m.type === "ack" && m.clientOpId && waiting.delete(m.clientOpId)) { sent++; if (!waiting.size) done(); }
        else if (m.type === "error" && m.clientOpId && waiting.delete(m.clientOpId)) { refused++; if (!waiting.size) done(); }
        else if (m.type === "error" && !m.clientOpId) done(new Error(m.code || "refused"));
      };
    }).catch((e: unknown) => done(e instanceof Error ? e : new Error(String(e))));
  });
  return (async () => {
    for (const [cid, list] of byClient) { await one(cid, list); await forget(list); }
    return { sent, refused };
  })();
}

const asked = new Set<string>();

/** Opening a document: offer to send what a closed tab left unsent in it.  Once per document per page. */
export async function recoverOrphans(docId: string): Promise<void> {
  if (!docId || asked.has(docId) || !state.me || E.viewOnly) return;
  asked.add(docId);
  holdTabLock();
  const recs = await orphanRecords(docId);
  if (!recs.length || state.docId !== docId) return;
  const when = new Date(recs[recs.length - 1].at);
  const day = when.toDateString() === new Date().toDateString() ? when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : when.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const count = `${recs.length} edit${recs.length === 1 ? "" : "s"}`;
  const pick = await askChoice("Unsent edits on this device",
    `${count} to this document, made in a tab that was closed before they reached the server (last one ${day}), are still kept on this device.`,
    [
      { id: "send", label: `Send the ${count} now`, detail: "They are added on top of the document as it is now, as your edits. Where somebody changed the same thing since, your edit wins." },
      { id: "discard", label: "Discard them", detail: "They are removed from this device. The document stays as it is now." },
    ], { ok: "OK", cancel: "Ask me later" });
  if (pick === null) { asked.delete(docId); return; }
  if (pick === "discard") { await forget(recs); toast(`${count} discarded`); return; }
  try {
    const r = await sendRecords(docId, recs);
    toast(r.refused ? `${r.sent} of ${count} sent; the server refused ${r.refused}` : `${count} sent`, 4000);
  } catch (e) {
    asked.delete(docId);
    toast(`The edits could not be sent (${(e as Error).message}); they are kept and offered again next time`, 5000);
  }
}

/** For tests and the status bar: how many records this device keeps for a document (any tab). */
export async function journalCount(docId: string): Promise<number> { return (await journalRecords(docId)).length; }

holdTabLock();
