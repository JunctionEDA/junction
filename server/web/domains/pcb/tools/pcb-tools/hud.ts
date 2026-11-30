// pcb-tools/hud — the Board Insight heads-up display (Altium's Board Insight HUD, Shift+H): what is under the cursor,
// shown beside it while the pointer moves.  The copper item under the cursor (on the active layer first), its net,
// net class, layer and size, the net's routed length and vias, and the nearest copper of another net on the same
// layer with the clearance the rules ask for.  View > Board Insight HUD turns it on; the editor draws the box
// (editor/hud.ts), this module only answers what goes in it.
import type { BoardDoc, Conductor, DesignSettings } from "./types";
import { conductors } from "./netlist";
import { shapeGap, shareLayer } from "./distances";
import { netClearance, netclassName } from "./drc";
import { S } from "./state";
import { netLabel } from "./timing-vision";

export interface HudRow { k: string; v: string; warn?: boolean }
export interface HudInfo { title: string; rows: HudRow[]; ids: string[]; near?: { id: string; net: string; gap: number; required: number; x: number; y: number } }

let cache: { doc: BoardDoc; ver: number; conds: Conductor[] } | null = null;
function conds(doc: BoardDoc): Conductor[] {
  if (!cache || cache.doc !== doc || cache.ver !== S.docVer) cache = { doc, ver: S.docVer, conds: conductors(doc) };
  return cache.conds;
}
const r3 = (v: number): number => Math.round(v * 1000) / 1000;
const fmt = (v: number, units: string): string => units === "mils" || units === "mil" ? `${r3(v / 0.0254)} mils` : units === "in" ? `${(v / 25.4).toFixed(4)} in` : `${r3(v)} mm`;
const KIND: Record<string, string> = { pad: "Pad", segment: "Track", arc: "Track (arc)", via: "Via", zone: "Zone" };

/**
 * The HUD's lines for the cursor at (x, y): null when no copper is under it.  `slop` is how far (mm) the cursor may
 * be from an item and still be on it; `layer` the active layer, whose items win over the others.
 */
export function hudInfo(doc: BoardDoc, s: DesignSettings, x: number, y: number, o: { layer?: string | null; slop?: number; units?: string } = {}): HudInfo | null {
  const slop = o.slop ?? 0.05, units = o.units || "mm"; const at = { t: "circle" as const, x, y, r: 0 };
  let best: Conductor | null = null, bd = Infinity;
  for (const c of conds(doc)) {
    const b = c.bbox; if (!b || x < b[0] - slop || x > b[2] + slop || y < b[1] - slop || y > b[3] + slop) continue;
    const d = shapeGap(c.shape, at); if (d > slop) continue;
    // the active layer's copper first, then a track or pad over a zone, then the nearest
    const score = d + (o.layer && !c.layers.has(o.layer) ? 10 : 0) + (c.kind === "zone" ? 5 : 0);
    if (score < bd) { bd = score; best = c; }
  }
  if (!best) return null;
  const c: Conductor = best; const it = c.item as KItem | undefined; const net = c.net || ""; const netName = netLabel(doc, net);
  const layer = o.layer && c.layers.has(o.layer) ? o.layer : [...c.layers][0] || "";
  const rows: HudRow[] = [];
  const kind = KIND[c.kind] || c.kind;
  const title = c.kind === "pad" ? `${kind} ${(it && it.ref) || "?"}.${c.pad.number}` : kind;
  rows.push({ k: "Net", v: netName || "<no net>" });
  if (net) rows.push({ k: "Net class", v: netclassName(s, netName) || "Default" });
  const ls = [...c.layers];
  rows.push({ k: "Layer", v: c.kind === "via" || ls.length > 2 ? `${ls[0]} – ${ls[ls.length - 1]}` : layer });
  if (c.kind === "segment" || c.kind === "arc") rows.push({ k: "Width", v: fmt(c.width, units) });
  else if (c.kind === "via") rows.push({ k: "Via", v: `${fmt(c.size, units)} / ${fmt(c.drill, units)} drill` });
  else if (c.kind === "pad") rows.push({ k: "Size", v: `${fmt(c.pad.w, units)} × ${fmt(c.pad.h, units)}` });
  // the net's routed copper
  if (net) {
    let len = 0, vias = 0;
    for (const q of conds(doc)) { if (q.net !== net) continue; if (q.kind === "via") vias++; else if (q.kind === "segment" || q.kind === "arc") len += q.length; }
    rows.push({ k: "Routed", v: `${fmt(len, units)}${vias ? `, ${vias} via${vias === 1 ? "" : "s"}` : ""}` });
  }
  // nearest other-net copper sharing a layer
  const need0 = netClearance(s, netName); let near: HudInfo["near"]; let nd = Infinity; const reach = Math.max(2, need0 * 6);
  const cb = c.bbox!;
  for (const q of conds(doc)) {
    if (q === c || (q.id === c.id && q.kind !== "pad") || (net && q.net === net) || !shareLayer(q.layers, c.layers)) continue;
    const b = q.bbox; if (!b || b[0] > cb[2] + reach || b[2] < cb[0] - reach || b[1] > cb[3] + reach || b[3] < cb[1] - reach) continue;
    const g = shapeGap(c.shape, q.shape); if (g < nd) { nd = g; const required = Math.max(need0, netClearance(s, netLabel(doc, q.net)), s.minClearance || 0); near = { id: q.id, net: q.net ? netLabel(doc, q.net) : "<no net>", gap: r3(Math.max(0, g)), required: r3(required), x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2 }; }
  }
  if (near) rows.push({ k: "Nearest", v: `${near.net}: ${fmt(near.gap, units)} (needs ${fmt(near.required, units)})`, warn: near.gap + 1e-6 < near.required });
  else rows.push({ k: "Nearest", v: `nothing within ${fmt(reach, units)}` });
  return { title, rows, ids: [c.id], near };
}

export const hudApi = { hudInfo };
