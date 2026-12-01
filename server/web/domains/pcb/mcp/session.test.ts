// session.test.ts — a commit is whole or it is not there (session.ts): `npm run test:session`.
// The host's document session is run against a stand-in collaboration server that can drop the connection in the
// middle of a drawing.  Whatever the server took of a failed commit must be taken back against the server's own
// copy, and the error must say what state the document is in: never "nothing was changed" over tracks left behind.
import { DocSession } from "./session";

declare const require: (m: string) => unknown;
declare const process: { exit(code: number): void; env: Record<string, string | undefined>; cwd(): string };
const path = require("path") as { join(...p: string[]): string };
require(path.join(process.env.KC_SERVER_DIR || process.cwd(), "static", "kicad-canvas.js"));
const W = globalThis as any; const K = W.KiCadCanvas;

const BOARD = `(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (44 "Edge.Cuts" user))
  (gr_rect (start 90 40) (end 130 70) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))
  (segment (start 95 45) (end 99 45) (width 0.2) (layer "F.Cu") (net "A") (uuid "old-1"))
)`;

/** The stand-in server: one document, ops applied in order, and a switch that cuts the line. */
class Server {
  ops: any[] = []; seq = 0; sockets: FakeSocket[] = [];
  /** Cut the connection when this many more ops have arrived; the last of them is applied but never confirmed. */
  dropAfter = Infinity;
  /** Refuse new connections (the server is gone). */
  down = false;
  doc(): any { const d = K.parseDoc(BOARD, "kicad_pcb"); for (const op of this.ops) for (const c of op.changes) K.applyChange(d, c, 1e6); return d; }
  segments(): string[] { return [...this.doc().items.values()].filter((it: any) => it.kind === "segment").map((it: any) => it.id).sort(); }
  take(sock: FakeSocket, msg: any): void {
    if (msg.type === "hello") sock.say({ type: "hello_ok" });
    else if (msg.type === "join_doc") { sock.say({ type: "doc_info", role: "editor" }); sock.say({ type: "snapshot", file: BOARD, seq: this.seq, thenOps: this.ops }); }
    else if (msg.type === "resync") sock.say({ type: "snapshot", file: BOARD, seq: this.seq, thenOps: this.ops });
    else if (msg.type === "op") {
      const op = { seq: ++this.seq, changes: msg.changes }; this.ops.push(op);
      if (--this.dropAfter <= 0) { this.dropAfter = Infinity; for (const s of this.sockets.splice(0)) s.cut(); return; }
      sock.say({ type: "ack", clientOpId: msg.clientOpId, seq: op.seq });
    }
  }
}
let server = new Server();
class FakeSocket {
  readyState = 0; onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
  constructor() {
    const srv = server;
    setTimeout(() => { if (srv.down) { this.readyState = 3; if (this.onerror) this.onerror({}); return; } this.readyState = 1; srv.sockets.push(this); if (this.onopen) this.onopen({}); }, 1);
    this.srv = srv;
  }
  private srv: Server;
  send(text: string): void { if (this.readyState !== 1) return; const msg = JSON.parse(text); setTimeout(() => { if (this.readyState === 1) this.srv.take(this, msg); }, 0); }
  say(msg: any): void { setTimeout(() => { if (this.readyState === 1 && this.onmessage) this.onmessage({ data: JSON.stringify(msg) }); }, 0); }
  cut(): void { if (this.readyState === 3) return; this.readyState = 3; setTimeout(() => { if (this.onclose) this.onclose({}); }, 0); }
  close(): void { this.readyState = 3; const i = this.srv.sockets.indexOf(this); if (i >= 0) this.srv.sockets.splice(i, 1); }
}
W.WebSocket = FakeSocket;

const track = (i: number): any => ({ id: `new-${i}`, kind: "ADDED", typeName: "PCB_TRACK", netName: "A",
  sexpr: `(kicad_pcb (version 20260728) (generator "pcbnew") (segment (start ${100 + i * 0.5} 50) (end ${100.4 + i * 0.5} 50) (width 0.2) (layer "F.Cu") (net "A") (uuid "new-${i}")))` });
const tracks = (n: number): any[] => Array.from({ length: n }, (_, i) => track(i));
const open = async (): Promise<DocSession> => { const s = new DocSession({ docId: "d1", path: "b.kicad_pcb", docType: "kicad_pcb" }, { base: "http://x", token: "t", agent: "test" }); await s.current(); return s; };

let failed = 0;
const check = (name: string, ok: boolean, detail = ""): void => { if (ok) console.log(`ok - ${name}`); else { failed++; console.log(`not ok - ${name}${detail ? ": " + detail : ""}`); } };
const fails = async (p: Promise<unknown>): Promise<any> => { try { await p; return null; } catch (e) { return e; } };

(async () => {
  // 1. the plain case: a drawing in steps arrives whole
  server = new Server(); let s = await open();
  const undo = await s.commit(tracks(40), true, { steps: 10, totalMs: 100 });
  check("a drawing sent in steps arrives whole", server.segments().length === 41 && undo.inverse.length === 40);
  check("the session is not busy once the commit is done", !s.busy);
  s.close();

  // 2. the line is cut in the middle of a drawing: the steps the server took, and the step it took but never
  //    confirmed, are all taken back, and the error says so
  server = new Server(); s = await open(); server.dropAfter = 4;
  let e = await fails(s.commit(tracks(40), true, { steps: 10, totalMs: 100 }));
  check("a drawing cut off part way fails", !!e);
  check("…and nothing of it is left in the server's copy", server.segments().join() === "old-1", server.segments().join());
  check("…and the error says it was taken back, not that nothing happened", !!e && /taken back/.test(e.message) && !/Nothing was changed/.test(e.message) && e.left === 0, e && e.message);
  check("…and the session's own copy is the server's again", [...s.kdoc.items.values()].filter((it: any) => it.kind === "segment").length === 1);
  s.close();

  // 3. one batch (not live) whose confirmation never came: the server did take it, so it is taken back too
  server = new Server(); s = await open(); server.dropAfter = 1;
  e = await fails(s.commit(tracks(25)));
  check("a single batch that was applied but never confirmed is taken back", !!e && server.segments().join() === "old-1" && /taken back/.test(e.message) && e.left === 0, e && e.message);
  s.close();

  // 4. a change that removes and modifies is put back as it was
  server = new Server(); s = await open(); server.dropAfter = 2;
  const moved = { id: "old-1", kind: "MODIFIED", typeName: "PCB_TRACK", sexpr: `(kicad_pcb (version 20260728) (generator "pcbnew") (segment (start 95 46) (end 99 46) (width 0.2) (layer "F.Cu") (net "A") (uuid "old-1")))` };
  const before = K.serializeItem(server.doc(), server.doc().items.get("old-1"));
  e = await fails(s.commit([moved, ...tracks(6)], true, { steps: 7, totalMs: 70 }));
  const after = server.doc().items.get("old-1");
  check("a modified item is put back exactly", !!e && !!after && K.serializeItem(server.doc(), after) === before && server.segments().join() === "old-1", e && e.message);
  s.close();

  // 5. the server is gone for good: the error must not claim the document is untouched, and counts what it cannot vouch for
  server = new Server(); s = await open(); server.dropAfter = 3; const srv = server;
  const p = s.commit(tracks(40), true, { steps: 10, totalMs: 100 }); setTimeout(() => { srv.down = true; }, 0);
  const t = setInterval(() => { if (srv.dropAfter === Infinity) srv.down = true; }, 1);
  e = await fails(p); clearInterval(t);
  check("with the server gone, the error says part of the change may still be there", !!e && e.left < 0 && /may still be in the document/.test(e.message) && !/Nothing was changed/.test(e.message), e && e.message);
  check("…which is true: the server's copy holds the steps it took", srv.segments().length > 1);
  s.close();

  console.log(failed ? `\n${failed} failed` : "\nall passed"); process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
