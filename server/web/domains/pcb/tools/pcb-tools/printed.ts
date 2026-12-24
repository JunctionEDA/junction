// pcb-tools/printed.ts — printed electronics (Altium's Printed Electronics stackup): conductive ink printed in layers
// on a film with no core between them, so wherever two nets' traces on different conductive layers cross, a patch of
// printed dielectric must lie between them.  The project turns the mode on in junction.printed_electronics:
//
//   { "enabled": true, "dielectric_layer": "User.1", "margin": 0.5 }
//
// The check finds every crossing of different-net copper on different layers (tracks, arcs as chords, and graphic
// copper lines) and reports the ones no filled shape or zone on the dielectric layer covers with the margin all round;
// dielectricPatchNodes draws the missing patches as filled rectangles on that layer.
import type { BoardDoc, Pt } from "./types";
import { K } from "./state";
import { pointInPoly } from "./hit";
import { netOf } from "./nets";
import { netTable } from "./netlist";

export interface PrintedSettings { enabled: boolean; layer: string; margin: number }
export const DEFAULT_PRINTED: PrintedSettings = { enabled: false, layer: "User.1", margin: 0.5 };

/** The project's printed electronics settings (junction.printed_electronics of the .kicad_pro, text or parsed). */
export function printedSettings(pro: unknown): PrintedSettings {
  let j: any = pro; if (typeof pro === "string") { try { j = JSON.parse(pro); } catch { j = null; } }
  const p = j && j.junction && typeof j.junction.printed_electronics === "object" ? j.junction.printed_electronics : null;
  if (!p) return { ...DEFAULT_PRINTED };
  return { enabled: p.enabled === true, layer: typeof p.dielectric_layer === "string" && p.dielectric_layer ? p.dielectric_layer : DEFAULT_PRINTED.layer, margin: typeof p.margin === "number" && p.margin >= 0 ? p.margin : DEFAULT_PRINTED.margin };
}

interface Trace { id: string; a: Pt; b: Pt; w: number; layer: string; net: string }
export interface Crossing { x: number; y: number; layers: [string, string]; nets: [string, string]; ids: [string, string]; /** half-size of the patch that covers it with the margin */ half: number; covered: boolean }

const pt = (n: SNode | null | undefined): Pt | null => (n ? [K.num(n[1]), K.num(n[2])] : null);
function traces(doc: BoardDoc): Trace[] {
  const out: Trace[] = []; const table = netTable(doc);
  for (const it of doc.items.values()) {
    const node = it.node; const layer = K.kid(node, "layer"); const ln = layer ? K.str(layer[1]) : "";
    if (!/\.Cu$/.test(ln)) continue;
    if (it.kind === "segment" || it.kind === "arc" || it.kind === "gr_line") {
      const a = pt(K.kid(node, "start")), b = pt(K.kid(node, "end")); if (!a || !b) continue;
      const wn = K.kid(node, "width") || (K.kid(node, "stroke") ? K.kid(K.kid(node, "stroke") as SNode, "width") : null);
      out.push({ id: it.id, a, b, w: wn ? K.num(wn[1], 0.2) : 0.2, layer: ln, net: table.key(netOf(node)) });
    }
  }
  return out;
}
function intersect(a: Pt, b: Pt, c: Pt, d: Pt): Pt | null {
  const r = [b[0] - a[0], b[1] - a[1]], s = [d[0] - c[0], d[1] - c[1]], den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < 1e-12) return null;
  const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / den, u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return [a[0] + t * r[0], a[1] + t * r[1]];
}
/** The filled outlines on a layer: graphic rectangles, polygons and circles that are filled, and zones. */
function dielectricPolys(doc: BoardDoc, layer: string): Pt[][] {
  const out: Pt[][] = [];
  for (const it of doc.items.values()) {
    const node = it.node;
    if (it.kind === "zone") {
      const ls = K.kid(node, "layers") || K.kid(node, "layer"); const names = ls ? ls.slice(1).map((x) => K.str(x)) : [];
      if (!names.includes(layer)) continue;
      const poly = K.kid(node, "polygon"); const pts = poly ? K.kid(poly, "pts") : null;
      if (pts) out.push(K.kids(pts, "xy").map((q) => [K.num(q[1]), K.num(q[2])]));
      continue;
    }
    const l = K.kid(node, "layer"); if (!l || K.str(l[1]) !== layer) continue;
    const fill = K.kid(node, "fill"); const filled = fill && (K.str(fill[1]) === "yes" || K.str(fill[1]) === "solid" || (K.kid(fill, "type") && K.str((K.kid(fill, "type") as SNode)[1]) !== "none"));
    if (!filled) continue;
    if (it.kind === "gr_rect") { const a = pt(K.kid(node, "start")), b = pt(K.kid(node, "end")); if (a && b) out.push([[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]]); }
    else if (it.kind === "gr_poly") { const pts = K.kid(node, "pts"); if (pts) out.push(K.kids(pts, "xy").map((q) => [K.num(q[1]), K.num(q[2])])); }
    else if (it.kind === "gr_circle") { const c = pt(K.kid(node, "center")), e = pt(K.kid(node, "end")); if (c && e) { const r = Math.hypot(e[0] - c[0], e[1] - c[1]); const p: Pt[] = []; for (let i = 0; i < 32; i++) p.push([c[0] + r * Math.cos(i * Math.PI / 16), c[1] + r * Math.sin(i * Math.PI / 16)]); out.push(p); } }
  }
  return out;
}
const segDist = (a: Pt, b: Pt, p: Pt): number => { const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy; const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0; return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]); };
/** Is the square of half-size `half` round p inside one outline? */
function covered(polys: Pt[][], p: Pt, half: number): boolean {
  for (const poly of polys) {
    if (poly.length < 3 || !pointInPoly(poly, p[0], p[1])) continue;
    let d = Infinity; for (let i = 0; i < poly.length; i++) d = Math.min(d, segDist(poly[i], poly[(i + 1) % poly.length], p));
    if (d >= half - 1e-6) return true;
  }
  return false;
}

/** Every crossing of two nets' copper on different layers, and whether the dielectric covers it. */
export function crossovers(doc: BoardDoc, s: Partial<PrintedSettings> = {}): Crossing[] {
  const o = { ...DEFAULT_PRINTED, ...s };
  const ts = traces(doc), polys = dielectricPolys(doc, o.layer), out: Crossing[] = [];
  for (let i = 0; i < ts.length; i++) for (let j = i + 1; j < ts.length; j++) {
    const A = ts[i], B = ts[j];
    if (A.layer === B.layer || (A.net && A.net === B.net)) continue;
    const p = intersect(A.a, A.b, B.a, B.b); if (!p) continue;
    const half = Math.max(A.w, B.w) / 2 + o.margin;
    out.push({ x: Math.round(p[0] * 1e4) / 1e4, y: Math.round(p[1] * 1e4) / 1e4, layers: [A.layer, B.layer], nets: [A.net, B.net], ids: [A.id, B.id], half, covered: covered(polys, p, half) });
  }
  return out;
}

/** Filled rectangles on the dielectric layer over the crossings no patch covers (crossings closer than a patch share one). */
export function dielectricPatchNodes(doc: BoardDoc, s: Partial<PrintedSettings> = {}): { nodes: SNode[]; crossings: Crossing[] } {
  const o = { ...DEFAULT_PRINTED, ...s };
  const open = crossovers(doc, o).filter((c) => !c.covered);
  const boxes: { x0: number; y0: number; x1: number; y1: number }[] = [];
  for (const c of open) {
    // the crossing's place is rounded to 0.1 um: the patch is that much larger so the exact crossing stays covered
    const h = c.half + 1e-4, b = { x0: c.x - h, y0: c.y - h, x1: c.x + h, y1: c.y + h };
    const hit = boxes.find((q) => q.x0 <= b.x1 && b.x0 <= q.x1 && q.y0 <= b.y1 && b.y0 <= q.y1);
    if (hit) { hit.x0 = Math.min(hit.x0, b.x0); hit.y0 = Math.min(hit.y0, b.y0); hit.x1 = Math.max(hit.x1, b.x1); hit.y1 = Math.max(hit.y1, b.y1); } else boxes.push(b);
  }
  // rounded outwards to 0.1 um, so a crossing on a patch's edge stays covered
  const lo = (v: number) => Math.floor(v * 1e4) / 1e4, hi = (v: number) => Math.ceil(v * 1e4) / 1e4;
  const nodes: SNode[] = boxes.map((b) => ["gr_rect", ["start", lo(b.x0), lo(b.y0)], ["end", hi(b.x1), hi(b.y1)], ["stroke", ["width", 0], ["type", "solid"]], ["fill", "yes"], ["layer", o.layer], ["uuid", K.newUuid()]]);
  return { nodes, crossings: open };
}
