// pinned-rulers.ts — Pinned rulers (ours, a common request from Altium and Figma users): a ruler of the Measure tool
// that stays on the canvas after the tool is left, until it is unpinned.  Press P (or View > Pin Ruler) while
// a ruler is shown; View > Clear Pinned Rulers removes them all, and with the Measure tool Delete with the cursor on
// a pinned ruler unpins that one.  They are the viewer's own, kept per document in this browser, drawn like the live
// ruler (overlays.ts drawRuler), and sent with the presence so the MCP's get_selection lists them.
import { E } from "./state";

export interface PinnedRuler { a: [number, number]; b: [number, number] }   // nm, like E.measure
const KEY = (doc: string) => `kc.pinnedRulers.${doc}`;
const MAX = 50;
let loadedFor: string | null = null;

function docKey(): string { const d = E.kdoc as { docId?: string; path?: string } | null; return String((E as unknown as { docId?: string }).docId || (d && (d.docId || d.path)) || ""); }
/** The pinned rulers of the open document (loaded from this browser the first time). */
export function pinnedRulers(): PinnedRuler[] {
  const k = docKey();
  if (loadedFor !== k) {
    loadedFor = k; let list: PinnedRuler[] = [];
    try { const j = JSON.parse(localStorage.getItem(KEY(k)) || "[]"); if (Array.isArray(j)) list = j.filter((r) => r && Array.isArray(r.a) && Array.isArray(r.b)).slice(0, MAX); } catch { /* private window */ }
    (E as unknown as { pinnedRulers: PinnedRuler[] }).pinnedRulers = list;
  }
  return ((E as unknown as { pinnedRulers?: PinnedRuler[] }).pinnedRulers) || [];
}
function save(list: PinnedRuler[]): void {
  (E as unknown as { pinnedRulers: PinnedRuler[] }).pinnedRulers = list;
  try { localStorage.setItem(KEY(docKey()), JSON.stringify(list)); } catch { /* private window */ }
}
/** Pin the Measure tool's ruler (frozen or following the cursor). False when there is none, or it has no length. */
export function pinRuler(): boolean {
  const m = E.measure as { a: [number, number]; b?: [number, number] } | null;
  if (!m || !m.b || (m.a[0] === m.b[0] && m.a[1] === m.b[1])) return false;
  const list = pinnedRulers().slice(); list.push({ a: [m.a[0], m.a[1]], b: [m.b[0], m.b[1]] });
  save(list.slice(-MAX)); E.measure = null; return true;
}
export function clearPinnedRulers(): number { const n = pinnedRulers().length; save([]); return n; }
/** Unpin the ruler nearest the point (nm) within tol (nm). */
export function unpinRulerAt(p: [number, number], tol: number): boolean {
  const list = pinnedRulers(); let best = -1, bd = tol;
  list.forEach((r, i) => { const d = segDist(p, r.a, r.b); if (d <= bd) { bd = d; best = i; } });
  if (best < 0) return false;
  save(list.filter((_, i) => i !== best)); return true;
}
export function segDist(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy; let t = L ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L : 0; t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}
/** For the presence message: the pinned rulers in nm, at most 20. */
export function presenceRulers(): number[][] | undefined { const l = pinnedRulers(); return l.length ? l.slice(-20).map((r) => [r.a[0], r.a[1], r.b[0], r.b[1]]) : undefined; }
