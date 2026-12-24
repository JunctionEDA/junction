// save-status-text.ts — the status bar's words for save-status.ts (no imports: the chrome bundle uses it too).
export type SaveState = "saving" | "saved" | "waiting" | "";
export interface SaveStatus { state: SaveState; unsent: number; savedAt: number }

/** The status bar's words for a status ("" = show nothing). */
export function saveLabel(s: SaveStatus | undefined): string {
  if (!s) return "";
  if (s.state === "saving") return "Saving…";
  if (s.state === "saved") return "Saved";
  if (s.state === "waiting") return `${s.unsent} edit${s.unsent === 1 ? "" : "s"} not sent`;
  return "";
}

/** The tooltip: when the last edit was saved, or why edits are waiting. */
export function saveTooltip(s: SaveStatus | undefined, now = Date.now()): string {
  if (!s) return "";
  if (s.state === "waiting") return "No connection. These edits are kept on this device and are sent as soon as the connection is back, even if you close the tab.";
  if (s.state === "saving") return "Sending your edits to the server";
  if (s.state === "saved" && s.savedAt) {
    const sec = Math.max(0, Math.round((now - s.savedAt) / 1000));
    const ago = sec < 5 ? "just now" : sec < 60 ? `${sec} s ago` : sec < 3600 ? `${Math.round(sec / 60)} min ago` : new Date(s.savedAt).toLocaleTimeString();
    return `All your edits are saved on the server (last one ${ago})`;
  }
  return "";
}
