// canvas/hidden-labels.ts — ours (forum request "hidden net labels"): a net label that names its wire without being drawn.
//
// Stored the way KiCad already stores invisible text: (hide yes) at the end of the label's (effects …), which every
// KiCad 9+ parser reads (SCH_IO_KICAD_SEXPR_PARSER::parseEDA_TEXT T_hide → SetVisible( false )) and our desktop writes
// back (EDA_TEXT::Format with CTL_WRITE_HIDE).  No new token and no file-format version bump.  The label still names
// the net everywhere (connectivity, netlist, ERC); only its own text and flag are left off the canvas and the plots.
// SCH_PAINTER draws an invisible label in LAYER_HIDDEN under View > Show Hidden Fields, and so does the web canvas.
// Directive labels (net class flags) draw no text of their own, so they are not hidden this way.

type N = unknown[];
const isList = (x: unknown): x is N => Array.isArray(x);
const str = (x: unknown): string => (x === undefined || x === null ? "" : String(x));

/** The label kinds that can be hidden. */
export const HIDEABLE_LABELS: readonly string[] = ["label", "global_label", "hierarchical_label"];

export function canHide(kind: string): boolean { return HIDEABLE_LABELS.includes(kind); }

/** Is the label hidden?  (hide yes) or a bare hide in its effects, or (hide yes) on the item itself. */
export function isLabelHidden(n: N): boolean {
  for (const c of n) {
    if (!isList(c)) continue;
    if (c[0] === "hide" && str(c[1]) !== "no") return true;
    if (c[0] !== "effects") continue;
    for (const e of c) { if (e === "hide") return true; if (isList(e) && e[0] === "hide" && str(e[1]) !== "no") return true; }
  }
  return false;
}

/** Hide or show the label in place: (hide yes) last in its effects (as EDA_TEXT::Format writes it), or nothing. */
export function setLabelHidden(n: N, hidden: boolean): void {
  for (let i = n.length - 1; i > 0; i--) { const c = n[i]; if (isList(c) && c[0] === "hide") n.splice(i, 1); }
  let e = n.find((c) => isList(c) && c[0] === "effects") as N | undefined;
  if (e) for (let i = e.length - 1; i > 0; i--) { const c = e[i]; if (c === "hide" || (isList(c) && c[0] === "hide")) e.splice(i, 1); }
  if (!hidden) return;
  if (!e) {
    e = ["effects", ["font", ["size", 1.27, 1.27]]];
    const u = n.findIndex((c, i) => i > 0 && isList(c) && (c[0] === "uuid" || c[0] === "property"));
    if (u < 0) n.push(e); else n.splice(u, 0, e);
  }
  e.push(["hide", "yes"]);
}

/** The labels of a sheet's items that are hidden, as { id, kind, text }. */
export function hiddenLabels(items: Iterable<{ id: string; kind: string; node: N }>): { id: string; kind: string; text: string }[] {
  const out: { id: string; kind: string; text: string }[] = [];
  for (const it of items) if (canHide(it.kind) && isLabelHidden(it.node)) out.push({ id: it.id, kind: it.kind, text: str(it.node[1]) });
  return out;
}
