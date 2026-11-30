// save-status.ts — what the status bar says about this person's edits: are they on the server yet?
//
// Every edit is applied here at once and sent; the server's ack is the moment it is saved for everyone (and kept in
// the document's history).  Between the two the edit waits in E.pendingOps, and in the browser's own storage
// (offline-journal.ts), so a dropped connection or a closed tab does not lose it.  The status bar shows that wait the
// way a cloud document does:
//
//   Saving…              edits sent, not acknowledged yet (normally a few tens of milliseconds, so it only shows
//                        when the connection is slow; it appears after a short delay to avoid flicker)
//   Saved                everything acknowledged; the tooltip says when the last edit was saved
//   3 edits not sent     no connection: they are kept on this device and go out when it is back
//
// The desktop editor says the same in its own status field ("Collaboration: offline · N edits to send").
import { state, store } from "./appstore";
import { E } from "./state";
import type { SaveState, SaveStatus } from "./save-status-text";
export { saveLabel, saveTooltip } from "./save-status-text";


/** Edits of the open document the server has not acknowledged. */
export function unsentCount(docId: string | null = state.docId): number {
  let n = 0;
  for (const op of (E.pendingOps as Map<string, { docId?: string }>).values()) if (op.docId === docId) n++;
  return n;
}

const SAVING_AFTER_MS = 400;
let savingTimer: ReturnType<typeof setTimeout> | 0 = 0;
let lastAckAt = 0;

/** An edit of ours was acknowledged: it is saved. */
export function noteSaved(): void { lastAckAt = Date.now(); refreshSaveStatus(); }

/** Work out the status again (after an edit is sent, acknowledged, or the connection changes). */
export function refreshSaveStatus(): void {
  const live = !!E.ws && E.ws.readyState === 1 && E.joinedDocId === state.docId && !!state.docId;
  const unsent = unsentCount();
  let next: SaveState;
  if (!state.docId || E.viewOnly && !unsent) next = "";
  else if (!unsent) next = lastAckAt ? "saved" : "";
  else if (!live) next = "waiting";
  else next = "saving";
  const cur = store.get().connection.save as SaveStatus | undefined;
  // "Saving…" only once an edit has waited a moment: an ack normally arrives before anyone could read it
  if (next === "saving" && cur?.state !== "saving") {
    if (!savingTimer) savingTimer = setTimeout(() => { savingTimer = 0; if (unsentCount() && E.ws && E.ws.readyState === 1) publish("saving", unsentCount()); }, SAVING_AFTER_MS);
    return;
  }
  if (next !== "saving" && savingTimer) { clearTimeout(savingTimer); savingTimer = 0; }
  publish(next, unsent);
}

function publish(s: SaveState, unsent: number): void {
  const cur = store.get().connection.save as SaveStatus | undefined;
  if (cur && cur.state === s && cur.unsent === unsent && cur.savedAt === lastAckAt) return;
  store.slice("connection", { save: { state: s, unsent, savedAt: lastAckAt } });
}

