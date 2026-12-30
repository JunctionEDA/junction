// library/shown-sources.ts — which part sources this person keeps in part search: "kicad" (the
// official libraries in the symbol/footprint choosers; project libraries always show) and the
// vendors. Kept on the server (GET/PUT /api/parts/sources, src/parts/sources.rs), so the web and
// desktop choosers, the Vendor Parts dialog and the MCP all follow one choice.

import { partsFetch } from "../parts/transport";

export const PART_SOURCES: { id: string; label: string }[] = [
  { id: "kicad", label: "KiCad Libraries" },
  { id: "lcsc", label: "LCSC" },
  { id: "mouser", label: "Mouser" },
  { id: "digikey", label: "DigiKey" },
  { id: "farnell", label: "Farnell" },
];
export const VENDOR_IDS = PART_SOURCES.filter((s) => s.id !== "kicad").map((s) => s.id);

let hidden: Set<string> | null = null;
let loading: Promise<Set<string>> | null = null;
const listeners = new Set<() => void>();

/** The sources turned off (empty until the server answers, and when signed out). */
export function hiddenSources(): Promise<Set<string>> {
  if (hidden) return Promise.resolve(hidden);
  if (!loading) loading = partsFetch("/api/parts/sources", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : { hidden: [] }))
    .then((j: { hidden?: string[] }) => (hidden = new Set(Array.isArray(j.hidden) ? j.hidden : [])), () => new Set<string>())
    .finally(() => { loading = null; });
  return loading;
}
/** What is known now, without waiting (null before the first answer). */
export function hiddenSourcesNow(): Set<string> | null { return hidden; }

/** Turn one source on or off.  Throws with the server's message (e.g. the last vendor cannot go). */
export async function setSourceShown(id: string, shown: boolean): Promise<Set<string>> {
  const next = new Set(await hiddenSources());
  if (shown) next.delete(id); else next.add(id);
  const r = await partsFetch("/api/parts/sources", { method: "PUT", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hidden: Array.from(next) }) });
  const j = await r.json().catch(() => ({})) as { hidden?: string[]; message?: string };
  if (!r.ok) throw new Error(j.message || `The server answered ${r.status}.`);
  hidden = new Set(j.hidden || []);
  for (const fn of Array.from(listeners)) { try { fn(); } catch { /* one listener's trouble stays its own */ } }
  return hidden;
}
export function onShownSourcesChanged(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; }

/** The "Show in Search" submenu items (PopItem shape) for the chooser and the Vendor Parts dialog. */
export function showInSearchItems(hide: Set<string>, onError: (msg: string) => void, only?: string[], onDone?: () => void): { label: string; check: boolean; checked: boolean; run: () => void }[] {
  return PART_SOURCES.filter((s) => !only || only.includes(s.id)).map((s) => ({
    label: s.label, check: true, checked: !hide.has(s.id),
    run: () => { void setSourceShown(s.id, hide.has(s.id)).then(() => { if (onDone) onDone(); }, (e: Error) => onError(e.message || String(e))); },
  }));
}
