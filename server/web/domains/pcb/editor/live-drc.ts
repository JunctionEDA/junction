// live-drc.ts — Inspect > Live DRC (ours; pcb-tools/live-drc.ts does the checking): after each of your own edits on
// the board, the design rules are checked around what changed and the violations are marked at once, next to the
// full DRC's markers.  A violation goes away when the edit that fixes it is made; Clear DRC Markers clears both.
// Off by default (Inspect > Live DRC turns it on); kept per viewer.
import { E } from "./state";
import { isSch, requestRender } from "./view";
import { toast } from "./util";

const KEY = "kc.liveDrc";
type Marker = { x: number; y: number; severity: string; text: string; ids: string[]; code: string; live: true };
interface Api { liveDrc(doc: KDoc, s: unknown, ids: Iterable<string>, o?: { rules?: string | null }): { markers: Marker[] }; liveDrcRegion(doc: KDoc, ids: Iterable<string>, m?: number): { area: number[] | null }; mergeLive(prev: Marker[], next: Marker[], area: number[] | null, changed: Set<string>): Marker[] }
const PT = (): { liveDrc?: Api; designSettings?(src: unknown): unknown } | null => (globalThis as unknown as { PcbTools?: { liveDrc?: Api; designSettings?(src: unknown): unknown } }).PcbTools || null;

let pending = new Set<string>(), timer = 0, schTimer = 0, live: Marker[] = [], liveFor: unknown = null;

export function liveDrcOn(): boolean { try { return localStorage.getItem(KEY) === "1"; } catch { return false; } }
export function toggleLiveDrc(): boolean {
  const on = !liveDrcOn(); try { localStorage.setItem(KEY, on ? "1" : "0"); } catch { /* private window */ }
  if (!on) { live = []; showMarkers(); }
  return on;
}
/** The canvas's markers: the full DRC's, then the live ones it does not already show. */
export function withLive(markers: unknown[]): unknown[] | undefined {
  if (liveFor !== E.kdoc) { live = []; liveFor = E.kdoc; }
  const have = new Set((markers as Marker[]).map((m) => `${m.code}|${m.x.toFixed(4)}|${m.y.toFixed(4)}`));
  const all = markers.concat(live.filter((m) => !have.has(`${m.code}|${m.x.toFixed(4)}|${m.y.toFixed(4)}`)));
  return all.length ? all : undefined;
}
export function clearLive(): void { live = []; }
function showMarkers(): void { E.renderOpts.markers = withLive(E.markers || []); requestRender(); }

/** A commit of yours on the board: the items it touched are checked a moment later (several quick edits, once). */
export function noteLiveDrc(phase: string, changes: { id: string; kind: string }[]): void {
  if (phase !== "after" || !liveDrcOn() || !E.kdoc || (E.kdoc as { fpEditor?: boolean }).fpEditor) return;
  if (isSch()) { if (!schTimer) schTimer = window.setTimeout(() => { void runSch(); }, 350); return; }
  for (const c of changes || []) if (c && c.id) pending.add(String(c.id));
  if (timer) return;
  timer = window.setTimeout(run, 350);
}
function run(): void {
  timer = 0; const api = PT(); const doc = E.kdoc as KDoc | null; if (!api || !api.liveDrc || !api.designSettings || !doc || doc.type !== "pcb") { pending.clear(); return; }
  const changed = pending; pending = new Set();
  if (liveFor !== doc) { live = []; liveFor = doc; }
  try {
    const present = [...changed].filter((id) => doc.items.has(id));
    const s = api.designSettings(E.proSettings || null);
    const r = api.liveDrc.liveDrc(doc, s, present, { rules: (E.druText as string | null) || null });
    const area = present.length ? api.liveDrc.liveDrcRegion(doc, present, 2).area : null;
    const before = live.length;
    live = api.liveDrc.mergeLive(live, r.markers, area, changed);
    const added = r.markers.filter((m) => m.severity === "error").length;
    if (added && live.length >= before) toast(`Live DRC: ${added} violation${added === 1 ? "" : "s"} here (${r.markers[0].text})`, 3500);
  } catch (e) { console.warn("live DRC", e); }
  showMarkers();
}

// ours: Live duplicate designators.  On a schematic sheet, after each of your edits the references of the whole
// hierarchy are compared and a symbol whose reference another symbol already has is marked at once (ERC's
// duplicate_reference); the mark goes when the clash is gone.
type SchApi = { duplicateRefMarkers?(insts: { doc: KDoc; path: string | null; page: number }[], here: number): Marker[] };
const SCH = (): SchApi | null => ((globalThis as unknown as { CollabTools?: { sch?: SchApi } }).CollabTools || {}).sch || null;
let lastDup = "";
async function runSch(): Promise<void> {
  schTimer = 0; const api = SCH(); const doc = E.kdoc as KDoc | null; if (!api || !api.duplicateRefMarkers || !doc || !isSch()) return;
  try {
    // loaded late: the dialogs import the editor, so a static import here would run before they are ready
    const { annotationInstances } = await import("../dialogs/erc-hier"); const { insts, here } = await annotationInstances(); if (E.kdoc !== doc || here < 0) return;
    const next = api.duplicateRefMarkers(insts, here).map((m) => Object.assign(m, { live: true as const }));
    if (liveFor !== doc) { live = []; liveFor = doc; }
    const sig = next.map((m) => m.text).sort().join("\n");
    live = live.filter((m) => m.code !== "duplicate_reference").concat(next);
    if (next.length && sig !== lastDup) toast(`Duplicate reference: ${next[0].text}`, 3500);
    lastDup = sig;
  } catch (e) { console.warn("live duplicate references", e); }
  showMarkers();
}
