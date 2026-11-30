// pcb-tools/free-pad.ts — Place > Free Pad (ours; asked by Altium switchers, whose boards take a pad with no
// component): a single pad dropped anywhere on the board.  KiCad keeps every pad in a footprint, so the pad is a
// one-pad footprint made on the spot: board_only (no symbol, so Update PCB leaves it alone), out of the BOM and the
// position files, reference PAD<n>.  The board stays plain KiCad: the desktop app reads, checks and plots it.
// An SMD pad sits on the active outer copper layer; a drill makes it a plated through-hole pad on every copper layer.
import type { BoardDoc, PcbChange, Pt } from "./types";
import { addedChange } from "./changes";
import { nextRef } from "./star-net-tie";
import { K } from "./state";

export type FreePadShape = "circle" | "rect" | "roundrect" | "oval";
export interface FreePadOpts {
  /** the pad's centre, mm */ at: Pt;
  /** the copper side of an SMD pad: F.Cu or B.Cu (default F.Cu) */ layer?: string;
  /** pad size, mm: one number (round / square) or [w, h] (default 1) */ size?: number | [number, number];
  /** default circle */ shape?: FreePadShape;
  /** drill diameter, mm: a plated through-hole pad (0 / unset: SMD) */ drill?: number;
  /** the net, as the board names it (none when unset) */ net?: string;
  /** the reference; the next free PAD<n> when unset */ ref?: string;
}
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const q = (s: string) => JSON.stringify(s);
const SHAPES = new Set(["circle", "rect", "roundrect", "oval"]);

/** The footprint text of a free pad, or why not. */
export function freePadText(doc: BoardDoc, o: FreePadOpts): { text: string; ref: string } | { error: string } {
  if (!o.at || !isFinite(o.at[0]) || !isFinite(o.at[1])) return { error: "A free pad needs a position" };
  const sz = Array.isArray(o.size) ? o.size : [o.size ?? 1, o.size ?? 1];
  if (!(sz[0] > 0 && sz[1] > 0) || sz[0] > 100 || sz[1] > 100) return { error: "The pad size must be between 0 and 100 mm" };
  const shape = (o.shape || "circle") as string; if (!SHAPES.has(shape)) return { error: `The pad shape is circle, rect, roundrect or oval, not ${shape}` };
  const drill = o.drill && o.drill > 0 ? o.drill : 0;
  if (drill && drill >= Math.min(sz[0], sz[1])) return { error: "The drill must be smaller than the pad" };
  const net = o.net ? String(o.net) : "";
  if (net) { const have = new Set<string>(); for (const n of (doc.nets as Map<number, string> | undefined)?.values() || []) have.add(n); if (have.size && !have.has(net)) return { error: `The board has no net ${net}` }; }
  const layer = o.layer === "B.Cu" && !drill ? "B.Cu" : "F.Cu", side = layer === "B.Cu" ? "B" : "F";
  const w = shape === "circle" ? Math.max(sz[0], sz[1]) : sz[0], hgt = shape === "circle" ? w : sz[1];
  const ref = o.ref || nextRef(doc, "PAD");
  const tx = (s: "ref" | "val", y: number) => `(property ${q(s === "ref" ? "Reference" : "Value")} ${q(s === "ref" ? ref : "FreePad")} (at 0 ${r4(y)} 0) (layer ${q(`${side}.${s === "ref" ? "SilkS" : "Fab"}`)}) (hide yes) (uuid ${q(K.newUuid())}) (effects (font (size 0.8 0.8) (thickness 0.12))${side === "B" ? " (justify mirror)" : ""}))`;
  const kind = drill ? "thru_hole" : "smd", layers = drill ? `"*.Cu" "*.Mask"` : `${q(layer)} ${q(`${side}.Mask`)} ${q(`${side}.Paste`)}`;
  const pad = `(pad "1" ${kind} ${shape} (at 0 0) (size ${r4(w)} ${r4(hgt)})${drill ? ` (drill ${r4(drill)})` : ""} (layers ${layers})${shape === "roundrect" ? " (roundrect_rratio 0.25)" : ""}${net ? ` (net ${q(net)})` : ""} (uuid ${q(K.newUuid())}))`;
  const text = `(footprint "Junction:FreePad" (layer ${q(layer)}) (uuid ${q(K.newUuid())}) (at ${r4(o.at[0])} ${r4(o.at[1])})
    (descr "Free pad: a single pad with no component (Junction)") (tags "pad free")
    ${tx("ref", -(hgt / 2 + 0.8))} ${tx("val", hgt / 2 + 0.8)}
    (attr ${drill ? "through_hole" : "smd"} board_only exclude_from_pos_files exclude_from_bom)
    ${pad})`;
  return { text, ref };
}
/** The change that places a free pad, or why not. */
export function freePadChange(doc: BoardDoc, o: FreePadOpts): { change: PcbChange; ref: string; id: string } | { error: string } {
  const t = freePadText(doc, o); if ("error" in t) return t;
  const c = addedChange(doc, K.parse(t.text) as SNode);
  return { change: c as PcbChange, ref: t.ref, id: (c as { id: string }).id };
}
/** A free pad as Junction makes it (its footprint's lib id). */
export const isFreePad = (node: SNode): boolean => node[0] === "footprint" && node[1] === "Junction:FreePad";
export const freePadApi = { freePadText, freePadChange, isFreePad };
