// pcb-tools/star-net-tie.ts — Place > Star Net Tie (ours; KiCad issue 2265, "first-class net ties"): two or more nets
// joined at one point on the board without a part in the schematic.  It is a KiCad net-tie footprint made on the spot:
// one pad per net on arms around a centre disc, all in one net_tie_pad_groups group so the DRC lets their copper
// touch, marked board_only (no symbol), and left out of the BOM and the position files.  The board stays plain KiCad:
// the desktop app reads, checks and plots it like any net tie.
import type { BoardDoc, PcbChange, Pt } from "./types";
import { addedChange } from "./changes";
import { K } from "./state";

export interface StarTieOpts {
  /** the nets to join, two or more, as the board names them */ nets: string[];
  /** the star point, mm */ at: Pt;
  /** F.Cu or B.Cu (default F.Cu) */ layer?: string;
  /** an arm's length from the centre to its pad's centre, mm (default 0.8) */ arm?: number;
  /** the arms' copper width and the centre disc's diameter, mm (default 0.3) */ width?: number;
  /** each pad's diameter, mm (default 0.5) */ pad?: number;
  /** the reference; the next free NT<n> when unset */ ref?: string;
  /** the first arm's angle, degrees (default 0, then evenly round) */ angle?: number;
}
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const q = (s: string) => JSON.stringify(s);

/** The next free reference with `prefix` on the board (NT1, NT2, …). */
export function nextRef(doc: BoardDoc, prefix = "NT"): string {
  let n = 0; const re = new RegExp(`^${prefix}(\\d+)$`);
  for (const it of doc.items.values()) if (it.kind === "footprint") { const m = re.exec(String(it.ref || "")); if (m) n = Math.max(n, parseInt(m[1], 10)); }
  return prefix + (n + 1);
}
/** The footprint text of a star net tie, or why not. */
export function starNetTieText(doc: BoardDoc, o: StarTieOpts): { text: string; ref: string } | { error: string } {
  const nets = Array.from(new Set((o.nets || []).map((n) => String(n)).filter(Boolean)));
  if (nets.length < 2) return { error: "A star net tie joins two nets or more" };
  if (nets.length > 16) return { error: "A star net tie joins at most 16 nets" };
  const have = new Set<string>(); for (const n of (doc.nets as Map<number, string> | undefined)?.values() || []) have.add(n);
  const missing = have.size ? nets.filter((n) => !have.has(n)) : []; if (missing.length) return { error: `The board has no net ${missing.join(", ")}` };
  const layer = o.layer === "B.Cu" ? "B.Cu" : "F.Cu", side = layer === "B.Cu" ? "B" : "F";
  const w = o.width && o.width > 0 ? o.width : 0.3, pad = o.pad && o.pad > 0 ? o.pad : 0.5, arm = o.arm && o.arm > 0 ? o.arm : Math.max(0.8, pad * 0.6 * nets.length / Math.PI + pad / 2);
  const ref = o.ref || nextRef(doc), a0 = (o.angle || 0) * Math.PI / 180;
  const tx = (s: string, y: number) => `(property ${q(s === "ref" ? "Reference" : "Value")} ${q(s === "ref" ? ref : "StarNetTie")} (at 0 ${r4(y)} 0) (layer ${q(s === "ref" ? `${side}.SilkS` : `${side}.Fab`)}) (hide ${s === "ref" ? "no" : "yes"}) (uuid ${q(K.newUuid())}) (effects (font (size 0.8 0.8) (thickness 0.12))${side === "B" ? " (justify mirror)" : ""}))`;
  const parts: string[] = [];
  nets.forEach((net, i) => {
    const a = a0 + (2 * Math.PI * i) / nets.length, x = r4(arm * Math.cos(a)), y = r4(arm * Math.sin(a));
    parts.push(`(fp_line (start 0 0) (end ${x} ${y}) (stroke (width ${r4(w)}) (type solid)) (layer ${q(layer)}) (uuid ${q(K.newUuid())}))`);
    parts.push(`(pad ${q(String(i + 1))} smd circle (at ${x} ${y}) (size ${r4(pad)} ${r4(pad)}) (layers ${q(layer)} ${q(`${side}.Mask`)}) (net ${q(net)}) (uuid ${q(K.newUuid())}))`);
  });
  const group = nets.map((_, i) => String(i + 1)).join(",");
  const text = `(footprint "Junction:StarNetTie_${nets.length}" (layer ${q(layer)}) (uuid ${q(K.newUuid())}) (at ${r4(o.at[0])} ${r4(o.at[1])})
    (descr "Star net tie: ${nets.length} nets joined at one point (Junction)") (tags "net tie star")
    ${tx("ref", -(arm + pad))} ${tx("val", arm + pad)}
    (attr smd board_only exclude_from_pos_files exclude_from_bom)
    (net_tie_pad_groups ${q(group)})
    (fp_circle (center 0 0) (end ${r4(w / 2)} 0) (stroke (width 0) (type solid)) (fill yes) (layer ${q(layer)}) (uuid ${q(K.newUuid())}))
    ${parts.join("\n    ")})`;
  return { text, ref };
}
/** The change that places a star net tie, or why not. */
export function starNetTieChange(doc: BoardDoc, o: StarTieOpts): { change: PcbChange; ref: string; id: string } | { error: string } {
  const t = starNetTieText(doc, o); if ("error" in t) return t;
  const node = K.parse(t.text) as SNode; const c = addedChange(doc, node);
  return { change: c as PcbChange, ref: t.ref, id: (c as { id: string }).id };
}
/** The nets of the selected copper (pads, tracks, vias, zones), in the order met, for Place Star Net Tie. */
export function selectionNets(doc: BoardDoc, ids: Iterable<string>): { nets: string[]; at: Pt | null } {
  const nets: string[] = []; let sx = 0, sy = 0, n = 0;
  const take = (net: string, p: Pt | null) => { if (net && !nets.includes(net)) nets.push(net); if (p) { sx += p[0]; sy += p[1]; n++; } };
  const netName = (node: SNode): string => { const k = K.kid(node, "net"); if (!k) return ""; const v = k[k.length - 1]; return typeof v === "number" ? ((doc.nets as Map<number, string>).get(v) || "") : K.str(v as never); };
  for (const id of ids) {
    const it = doc.items.get(id); if (!it) continue; const b = it.bbox as number[] | undefined; const mid: Pt | null = b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : null;
    if (it.kind === "footprint") continue;   // a part's pads are on many nets: pick tracks, vias or zones instead
    take(netName(it.node), mid);
  }
  return { nets, at: n ? [sx / n, sy / n] : null };
}
export const starNetTieApi = { starNetTieText, starNetTieChange, selectionNets, nextRef };
