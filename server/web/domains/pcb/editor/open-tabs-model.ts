// open-tabs-model.ts — the open-sheet and board tabs over the canvas (open-tabs.ts), as data.  Pure.
//
// Every sheet and board of the PCB that a person opens gets a tab, so moving between the power sheet, the MCU
// sheet and the board is one click instead of a trip through the hierarchy.  A tab is a document; a new one goes
// right after the tab that is open, an existing one keeps its place; closing the open tab opens its neighbour
// (the one on the right, else the left).  The list is each person's own and kept per project.
export interface OpenTab { docId: string; title: string; kind: "sch" | "pcb"; pinned?: boolean }
export const MAX_TABS = 24;

/** Add (or refresh the title of) `tab`, right after `activeId` when it is new. */
export function addTab(list: readonly OpenTab[], tab: OpenTab, activeId: string | null): OpenTab[] {
  const i = list.findIndex((t) => t.docId === tab.docId);
  if (i >= 0) { if (list[i].title === tab.title && list[i].kind === tab.kind) return list.slice(); const out = list.slice(); out[i] = { ...list[i], title: tab.title, kind: tab.kind }; return out; }
  const a = activeId ? list.findIndex((t) => t.docId === activeId) : -1;
  const out = list.slice(); out.splice(a >= 0 ? a + 1 : out.length, 0, tab);
  // too many: the oldest unpinned tab that is not the new one goes
  while (out.length > MAX_TABS) { const j = out.findIndex((t) => !t.pinned && t.docId !== tab.docId && t.docId !== activeId); if (j < 0) break; out.splice(j, 1); }
  return out;
}
/** Close `docId`: the list without it and the tab to open next when it was the open one (null: keep what is open). */
export function closeTab(list: readonly OpenTab[], docId: string, activeId: string | null): { list: OpenTab[]; next: string | null } {
  const i = list.findIndex((t) => t.docId === docId); if (i < 0) return { list: list.slice(), next: null };
  const out = list.slice(); out.splice(i, 1);
  if (docId !== activeId) return { list: out, next: null };
  const n = out[i] || out[i - 1] || null;
  return { list: out, next: n ? n.docId : null };
}
/** Close every tab but `keep` (pinned ones stay too). */
export function closeOthers(list: readonly OpenTab[], keep: string): OpenTab[] { return list.filter((t) => t.docId === keep || t.pinned); }
/** Close the tabs right of `docId` (pinned ones stay). */
export function closeRight(list: readonly OpenTab[], docId: string): OpenTab[] { const i = list.findIndex((t) => t.docId === docId); return i < 0 ? list.slice() : list.filter((t, j) => j <= i || t.pinned); }
/** Move `docId` to index `to` (a drag along the bar). */
export function moveTab(list: readonly OpenTab[], docId: string, to: number): OpenTab[] {
  const i = list.findIndex((t) => t.docId === docId); if (i < 0) return list.slice();
  const out = list.slice(); const [t] = out.splice(i, 1); out.splice(Math.max(0, Math.min(out.length, to)), 0, t); return out;
}
/** Pin / unpin: pinned tabs go first, keep their order, and survive Close Others. */
export function togglePin(list: readonly OpenTab[], docId: string): OpenTab[] {
  const out = list.map((t) => (t.docId === docId ? { ...t, pinned: !t.pinned } : t));
  return [...out.filter((t) => t.pinned), ...out.filter((t) => !t.pinned)];
}
/** The tab `dir` steps from the open one, wrapping (Ctrl+PageDown / Ctrl+PageUp). */
export function stepTab(list: readonly OpenTab[], activeId: string | null, dir: number): string | null {
  if (!list.length) return null;
  const i = activeId ? list.findIndex((t) => t.docId === activeId) : -1;
  return list[((i < 0 ? 0 : i + dir) % list.length + list.length) % list.length].docId;
}
/** Drop the tabs whose documents are gone (deleted, or another PCB's). */
export function pruneTabs(list: readonly OpenTab[], exists: (docId: string) => boolean): OpenTab[] { return list.filter((t) => exists(t.docId)); }
/** The stored list, read defensively. */
export function parseTabs(text: string | null): OpenTab[] {
  try {
    const v = JSON.parse(text || "[]");
    return Array.isArray(v) ? v.filter((t) => t && typeof t.docId === "string" && typeof t.title === "string" && (t.kind === "sch" || t.kind === "pcb")).slice(0, MAX_TABS).map((t) => ({ docId: t.docId, title: t.title, kind: t.kind, ...(t.pinned ? { pinned: true } : {}) })) : [];
  } catch { return []; }
}
