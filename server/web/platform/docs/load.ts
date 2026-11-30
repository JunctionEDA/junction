// load.ts — the documentation as data in the app (/docs/pages.json, built by scripts/build-docs.mjs): fetched once,
// on first use, by the command search (shared/components/CommandPalette.tsx) and the What's new note (WhatsNew.tsx).
import type { DocsData } from "./search";

let load: Promise<DocsData | null> | null = null;
export function loadDocsData(): Promise<DocsData | null> {
  if (!load) load = fetch("/docs/pages.json").then((r) => (r.ok ? r.json() as Promise<DocsData> : null)).catch(() => { load = null; return null; });
  return load;
}
