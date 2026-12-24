// side-session.ts — a short-lived socket on a document this page has not joined (dialogs/project.ts used it first).
// It needs nothing of the editor, so pages that are not the electronics editor (the History drawer of a part
// studio or an assembly) can send an op to a project document through the same change path.
export interface SideResult { seq: number; file: string | null; snapSeq: number; thenOps: { seq: number; changes: unknown[] }[] }
/**
 * A short-lived socket on a document this page has not joined.  With `changes` it submits one op and resolves with
 * its sequence number; without, it resolves with the document's current base (snapshot text + the ops after it).
 */
export function sideSession(docId: string, changes?: unknown[]): Promise<SideResult> {
  return new Promise((resolve, reject) => {
    (async () => {
      let token = ""; try { const r = await fetch("/api/ws-ticket", { headers: { "content-type": "application/json" } }); if (!r.ok) throw new Error(String(r.status)); token = ((await r.json()) as { token?: string }).token || ""; } catch (e) { reject(new Error("sign-in expired")); return; }
      const proto = location.protocol === "https:" ? "wss" : "ws"; let sock: WebSocket;
      try { sock = new WebSocket(`${proto}://${location.host}/ws`); } catch (e) { reject(new Error("connection blocked")); return; }
      const opId = "web-side:" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const timer = setTimeout(() => { try { sock.close(); } catch (e) { /* closed */ } reject(new Error("no answer from the server")); }, 8000);
      const done = (fn: () => void) => { clearTimeout(timer); sock.onmessage = null; sock.onerror = null; try { sock.close(); } catch (e) { /* closed */ } fn(); };
      sock.onopen = () => sock.send(JSON.stringify({ type: "hello", proto: 1, token, clientId: "web-side-" + Math.random().toString(36).slice(2, 10), linkToken: null, client: "web", quiet: true }));
      sock.onerror = () => done(() => reject(new Error("connection failed")));
      sock.onmessage = (ev) => {
        let msg: { type?: string; code?: string; clientOpId?: string; seq?: number; file?: string; thenOps?: { seq: number; changes: unknown[] }[]; docId?: string };
        try { msg = JSON.parse(String(ev.data)); } catch (e) { return; }
        if (msg.type === "hello_ok") sock.send(JSON.stringify({ type: "join_doc", docId }));
        else if (msg.type === "doc_info" && changes) sock.send(JSON.stringify({ type: "op", docId, clientOpId: opId, baseSeq: null, changes }));
        else if (msg.type === "ack" && msg.clientOpId === opId) done(() => resolve({ seq: Number(msg.seq) || 0, file: null, snapSeq: 0, thenOps: [] }));
        else if (msg.type === "snapshot" && !changes && typeof msg.file === "string") done(() => resolve({ seq: 0, file: msg.file as string, snapSeq: Number(msg.seq) || 0, thenOps: msg.thenOps || [] }));
        else if (msg.type === "error" && msg.code !== "bad_message") done(() => reject(new Error(msg.code === "permission_denied" ? "view-only access" : String(msg.code || "refused"))));
      };
    })().catch(reject);
  });
}
