// canvas/newstroke-ext-hook.ts — how the Newstroke extension table (newstroke-ext.ts, static/dist/newstroke-ext.js)
// reaches the stroke font: one page-wide slot, shared by every bundle's copy of stroke-font.ts, and the copies'
// callbacks to run when the table arrives.

/** The extension table: runs of glyphs, the rest of [first, last] being the table's box glyph. */
export interface NewstrokeExt { first: number; last: number; box: string; runs: ReadonlyArray<readonly [number, readonly string[]]> }

interface ExtSlot { KiCadNewstrokeExt?: NewstrokeExt; __kcNewstrokeListeners?: (() => void)[]; __kcNewstrokeLoading?: boolean }
const slot = (): ExtSlot => globalThis as unknown as ExtSlot;

/** The table when it is on the page, else null. */
export function strokeFontExt(): NewstrokeExt | null { return slot().KiCadNewstrokeExt || null; }

/** Run `fn` whenever the table arrives (each copy of the stroke font drops what it laid out without it). */
export function onStrokeFontExt(fn: () => void): void { const s = slot(); (s.__kcNewstrokeListeners || (s.__kcNewstrokeListeners = [])).push(fn); }

/** Put the table on the page and tell every copy of the stroke font. */
export function installStrokeFontExt(ext: NewstrokeExt): void {
  const s = slot();
  if (s.KiCadNewstrokeExt) return;
  s.KiCadNewstrokeExt = ext; s.__kcNewstrokeLoading = false;
  for (const fn of s.__kcNewstrokeListeners || []) { try { fn(); } catch (e) { /* one copy's trouble */ } }
}

/**
 * Fetch static/dist/newstroke-ext.js once per page (with the page's asset version), when there is a page to add
 * a script to.  Without one (a node host that did not import newstroke-ext.ts) nothing is fetched and the code
 * points outside the base table draw as '?'.
 */
export function requestStrokeFontExt(): void {
  const s = slot();
  if (s.KiCadNewstrokeExt || s.__kcNewstrokeLoading) return;
  const doc = (globalThis as unknown as { document?: Document }).document;
  if (!doc || typeof doc.createElement !== "function" || !doc.head) return;
  s.__kcNewstrokeLoading = true;
  const v = (globalThis as unknown as { __kcAssetV?: string }).__kcAssetV;
  const sc = doc.createElement("script");
  sc.src = "/static/dist/newstroke-ext.js" + (v ? "?v=" + v : "");
  sc.async = true;
  sc.onerror = () => { s.__kcNewstrokeLoading = false; };
  doc.head.appendChild(sc);
}
