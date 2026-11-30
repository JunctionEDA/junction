// sch-tools/ref-prefix.ts — per-sheet reference prefixes (ours; the forums' "annotation styles": PWR_R1, MCU_C3).  A
// sheet symbol's "Reference Prefix" field names the text the references of the symbols on that sheet start with:
// annotating numbers each prefix + designator letters on its own (PWR_R1, PWR_R2 … next to R1, R2 …), with the
// sheet-number styles (x100, x1000) as usual.  The innermost sheet with a prefix wins.  The references stay plain
// KiCad text, so the desktop app reads and keeps them.  Pure.
export const REF_PREFIX_FIELD = "Reference Prefix";

type Node = unknown[];
const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const fieldOf = (sheet: Node | null, name: string): string => {
  if (!sheet) return "";
  for (const c of sheet) if (Array.isArray(c) && c[0] === "property" && str(c[1]) === name) return str(c[2]).trim();
  return "";
};
/** The characters a prefix keeps (a reference cannot hold spaces, and digits or '?' would end its letters). */
export const cleanRefPrefix = (p: string): string => str(p).replace(/[\s?]+/g, "").replace(/[0-9]+$/, "");

/** The prefix of a sheet instance: its innermost sheet symbol (top-level sheet first in `sheets`) with a prefix. */
export function sheetRefPrefix(sheets: (Node | null)[] | undefined | null): string {
  if (!sheets) return "";
  for (let i = sheets.length - 1; i >= 0; i--) { const p = cleanRefPrefix(fieldOf(sheets[i], REF_PREFIX_FIELD)); if (p) return p; }
  return "";
}
/** Every prefix the hierarchy's sheet symbols give (so a reference can be moved off an old one). */
export function hierarchyRefPrefixes(chains: ((Node | null)[] | undefined | null)[]): string[] {
  const out = new Set<string>();
  for (const ch of chains) for (const s of ch || []) { const p = cleanRefPrefix(fieldOf(s, REF_PREFIX_FIELD)); if (p) out.add(p); }
  return [...out].sort((a, b) => b.length - a.length);
}
/**
 * The unannotated reference a symbol takes on a sheet with prefix `prefix`: its letters ("R" of "R7", "PWR_R" of
 * "PWR_R?") with any prefix of `known` taken off, then `prefix` put in front, then "?".  `lib` is the library
 * symbol's own letters when known: on a sheet with a prefix they are all that is kept of the old letters.
 */
export function prefixedUnannotated(ref: string, prefix: string, known: string[], lib?: string): string {
  let letters = str(ref).replace(/[0-9?]+$/, "");
  // on a sheet with a prefix the reference becomes the prefix and the library symbol's own letters (an old prefix goes)
  if (prefix && lib && letters.endsWith(lib)) letters = lib;
  else for (const k of known) if (letters.length > k.length && letters.startsWith(k) && (!lib || letters.slice(k.length) === lib || letters.slice(k.length).endsWith(lib))) { letters = letters.slice(k.length); break; }
  if (prefix && !(letters.startsWith(prefix) && letters.length > prefix.length)) letters = prefix + letters;
  return letters + "?";
}
