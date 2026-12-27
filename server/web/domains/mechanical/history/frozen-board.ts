// history/frozen-board.ts — a board as it was at a point of its own history, for whatever reads boards through
// a BoardSource (board/source.ts): the part studio's BoardLink, a BoardFeed, the assembly's board source.
//
// A BoardSource joins the board on the collaboration socket and follows it.  It takes the socket as a seam
// (`WebSocketImpl`, `fetchTicket`), so an earlier version needs no second reader: `frozenSocket(seqOf)` gives a
// stand-in socket that answers the join with the board's stored file and the edits up to the change number
// `seqOf(docId)` names (GET /api/docs/{id}/at/{seq}), and then says nothing more.  A board `seqOf` does not name
// is answered as it is now, once.
//
//   new BoardFeed({ signedIn, changed, socket: frozenSocket((docId) => state.seqOf.get(docId)) })
import { docAt, type DocAt } from "../../../platform/history/api";
import type { BoardSourceOptions } from "../board/source";

export type SeqOf = (docId: string) => number | undefined;
export type FrozenSocket = Pick<BoardSourceOptions, "socketUrl" | "fetchTicket" | "WebSocketImpl">;

/** The socket seams of a BoardSource that reads every board at the change `seqOf` names. */
export function frozenSocket(seqOf: SeqOf, read: (docId: string, seq: number | "head") => Promise<DocAt> = docAt): FrozenSocket {
  class Frozen {
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    readyState = 0;
    private closed = false;
    constructor(readonly url: string) { queueMicrotask(() => { if (this.closed) return; this.readyState = 1; if (this.onopen) this.onopen(); }); }
    private say(msg: unknown): void { if (!this.closed && this.onmessage) this.onmessage({ data: JSON.stringify(msg) }); }
    send(text: string): void {
      let msg: { type?: string; docId?: string };
      try { msg = JSON.parse(text); } catch (e) { return; }
      if (msg.type === "hello") { queueMicrotask(() => this.say({ type: "hello_ok" })); return; }
      if (msg.type !== "join_doc" || typeof msg.docId !== "string") return;
      const docId = msg.docId, seq = seqOf(docId);
      read(docId, seq === undefined ? "head" : seq).then((at) => {
        this.say({ type: "snapshot", docId, file: at.file, seq: at.snapSeq, thenOps: at.ops.filter((op) => op.seq <= at.seq) });
        this.say({ type: "doc_info", docId });
      }, () => {
        // the point is no longer kept, or the board is gone: the source reports it as a board it cannot read
        this.say({ type: "snapshot", docId, file: "", seq: 0, thenOps: [] });
      });
    }
    close(): void { this.closed = true; this.readyState = 3; }
  }
  return { socketUrl: "frozen:", fetchTicket: async () => "", WebSocketImpl: Frozen as unknown as typeof WebSocket };
}
