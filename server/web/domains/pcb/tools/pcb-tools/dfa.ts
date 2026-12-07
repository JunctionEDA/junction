// pcb-tools/dfa.ts — design-for-assembly checks, the part of Altium's DFA pre-checks that KiCad's DRC has no test for.
// The Fab Capabilities dialog (editor/pcbdialogs/fab-capabilities.ts) runs them and lists what they find:
//
//   part_to_edge   a part's courtyard (its pads' box when it has none) closer to the board edge than the assembler
//                  can hold a panel by; parts whose courtyard crosses the edge (a USB-C overhang, an edge connector)
//                  are meant to and are left alone
//   via_in_pad     a via's hole inside an SMD pad: solder wicks down the hole unless it is filled and capped
//   tombstone      a two-pad SMD part with one pad tied solidly into a copper pour and the other not: the pour pulls
//                  the heat, one end melts late and the part stands up
//   no_fiducials   SMD parts on a side with no fiducial marks (assemblers that panelise add their own on the rails)
//   two_sided      SMD parts on both sides: a second reflow pass, which costs more at most assemblers
//
// Positions are millimetres in board coordinates; ids are the items to select or highlight.
import type { BoardDoc, Pt } from "./types";
import { K } from "./state";
import { boardOutline, courtyards } from "./drc";
import { padsOf } from "./route-geom";
import { padOutline, padZoneConnection } from "./drc-zones";
import { netTable } from "./netlist";
import { netOf } from "./nets";
import { zoneLayers } from "./nodes";
import { pointInPoly } from "./hit";
import { padShape } from "./distances";
import { crossovers } from "./printed";

export type DfaCode = "part_to_edge" | "via_in_pad" | "tombstone" | "no_fiducials" | "two_sided" | "crossover_dielectric";
export interface DfaFinding { code: DfaCode; severity: "error" | "warning" | "info"; message: string; x: number; y: number; ids: string[]; ref?: string }
export interface DfaOptions {
  /** smallest courtyard-to-edge distance, mm (0 turns the check off) */
  partToEdge: number;
  viaInPad: boolean; tombstone: boolean; fiducials: boolean; twoSided: boolean;
  /** printed electronics (printed.ts): crossings of different nets on different conductive layers need a dielectric patch */
  printed?: { layer: string; margin: number } | null;
}
export const DEFAULT_DFA: DfaOptions = { partToEdge: 0.5, viaInPad: true, tombstone: true, fiducials: true, twoSided: true };

const segDist = (a: Pt, b: Pt, p: Pt): number => {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
};
const cross = (a: Pt, b: Pt, c: Pt, d: Pt): boolean => {
  const o = (p: Pt, q: Pt, r: Pt) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b);
};
/** The shortest distance between two closed polylines' edges, and whether any edges cross. */
function polyGap(p: Pt[], q: Pt[]): { d: number; at: Pt; crosses: boolean } {
  let d = Infinity, at: Pt = p[0] || [0, 0], crosses = false;
  for (let i = 0; i < p.length; i++) {
    const a = p[i], b = p[(i + 1) % p.length];
    for (let j = 0; j < q.length; j++) {
      const c = q[j], e = q[(j + 1) % q.length];
      if (!crosses && cross(a, b, c, e)) crosses = true;
      for (const [s0, s1, pt] of [[a, b, c], [c, e, a]] as [Pt, Pt, Pt][]) { const v = segDist(s0, s1, pt); if (v < d) { d = v; at = pt; } }
    }
  }
  return { d, at, crosses };
}

const refOf = (fp: KItem): string => {
  for (const p of K.kids(fp.node, "property")) if (K.str(p[1]) === "Reference") return K.str(p[2]);
  const t = K.kids(fp.node, "fp_text").find((x) => K.str(x[1]) === "reference"); return t ? K.str(t[2]) : "";
};
const fpName = (fp: KItem): string => K.str(fp.node[1]);
const sideOf = (fp: KItem): "F" | "B" => { const l = K.kid(fp.node, "layer"); return l && K.str(l[1]) === "B.Cu" ? "B" : "F"; };
const attrs = (fp: KItem): string[] => { const a = K.kid(fp.node, "attr"); return a ? a.slice(1).map((x) => (Array.isArray(x) ? "" : K.str(x))) : []; };
const isFiducial = (fp: KItem): boolean => /fiducial/i.test(fpName(fp)) || /^FID\d*$/i.test(refOf(fp));
/** (filling yes) / (capping yes): KiCad writes "no" too, which is an open hole. */
const yes = (n: SNode | null | undefined): boolean => !!n && K.str(n[1]) === "yes";
/** To the nanometre, as KiCad holds it: a pad centre worked out in floats can land a hair off a zone corner it sits on. */
const nm = (v: number) => Math.round(v * 1e6) / 1e6;
const smdPads = (fp: KItem) => padsOf(fp).filter((p) => p.type === "smd");

/** Run the assembly checks over a board. */
export function dfaFindings(doc: BoardDoc, o: Partial<DfaOptions> = {}): DfaFinding[] {
  const opt = { ...DEFAULT_DFA, ...o };
  const out: DfaFinding[] = [];
  const fps = [...doc.items.values()].filter((it) => it.kind === "footprint");
  const placed = fps.filter((fp) => { const a = attrs(fp); return !a.includes("board_only") && !a.includes("dnp") && !isFiducial(fp); });

  // ---- parts too close to the board edge
  const { outline } = boardOutline(doc);
  if (opt.partToEdge > 0 && outline && outline.length > 2) {
    for (const fp of placed) {
      const pads = padsOf(fp); if (!pads.length) continue;
      const side = sideOf(fp) === "B" ? "B.CrtYd" : "F.CrtYd";
      let polys = courtyards(fp)[side] || [];
      if (!polys.length) { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const p of pads) { const r = Math.max(p.w, p.h) / 2; x0 = Math.min(x0, p.x - r); y0 = Math.min(y0, p.y - r); x1 = Math.max(x1, p.x + r); y1 = Math.max(y1, p.y + r); } polys = [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]; }
      let best: { d: number; at: Pt } | null = null, crosses = false;
      for (const poly of polys) {
        const g = polyGap(poly, outline);
        if (g.crosses || g.d < 1e-6 || poly.some((p) => !pointInPoly(outline, p[0], p[1]))) { crosses = true; break; }
        if (!best || g.d < best.d) best = g;
      }
      if (crosses || !best || best.d >= opt.partToEdge - 1e-6) continue;
      const ref = refOf(fp);
      out.push({ code: "part_to_edge", severity: "warning", ref, ids: [fp.id], x: best.at[0], y: best.at[1],
        message: `${ref || fpName(fp)} is ${best.d.toFixed(2)} mm from the board edge (the assembler wants ${opt.partToEdge.toFixed(2)} mm): move it in, or add rails to the panel` });
    }
  }

  // ---- vias in SMD pads
  if (opt.viaInPad) {
    const vias = [...doc.items.values()].filter((it) => it.kind === "via").map((v) => {
      const a = K.kid(v.node, "at"), d = K.kid(v.node, "drill"); const ls = K.kid(v.node, "layers");
      return { id: v.id, x: a ? K.num(a[1]) : 0, y: a ? K.num(a[2]) : 0, r: d ? K.num(d[1], 0.3) / 2 : 0.15, layers: ls ? ls.slice(1).map(K.str) : ["F.Cu", "B.Cu"], filled: yes(K.kid(v.node, "filling")) || yes(K.kid(v.node, "capping")) };
    });
    for (const fp of fps) {
     const thermal: string[] = []; let tx = 0, ty = 0;
     for (const p of smdPads(fp)) {
      const layer = p.layers.find((l) => /\.Cu$/.test(l)) || "F.Cu";
      const big = Math.min(p.w, p.h) >= 1.0;   // an exposed / thermal pad: vias there are meant to be
      // custom pads and chamfered rects come back as a polygon from padShape (padOutline only draws circles, ovals and rects)
      const ps = padShape(p); const poly = ps.t === "poly" ? ps.pts : padOutline(p, 0);
      for (const v of vias) {
        if (v.filled) continue;
        const onLayer = v.layers.includes(layer) || v.layers.includes("F.Cu") && v.layers.includes("B.Cu");
        if (!onLayer || Math.hypot(v.x - p.x, v.y - p.y) > Math.max(p.w, p.h) + v.r) continue;
        let inside = pointInPoly(poly, v.x, v.y);
        if (!inside) { let d = Infinity; for (let i = 0; i < poly.length; i++) d = Math.min(d, segDist(poly[i], poly[(i + 1) % poly.length], [v.x, v.y])); inside = d < v.r; }
        if (!inside) continue;
        if (big) { thermal.push(v.id); tx = v.x; ty = v.y; continue; }
        const ref = refOf(fp);
        out.push({ code: "via_in_pad", severity: "warning", ref, ids: [v.id, fp.id], x: v.x, y: v.y,
          message: `Via in ${ref || fpName(fp)} pad ${p.number || "(unnamed)"}: solder wicks into the open hole. Move the via off the pad, or order filled and capped vias` });
      }
     }
     if (thermal.length) {
       const ref = refOf(fp);
       out.push({ code: "via_in_pad", severity: "info", ref, ids: [...thermal, fp.id], x: tx, y: ty,
         message: `${thermal.length} via${thermal.length === 1 ? "" : "s"} in ${ref || fpName(fp)}'s thermal pad: right for heat, but ask for them tented or plugged so the solder under the part does not drain away` });
     }
    }
  }

  // ---- tombstoning: one end of a small two-pad part in a solid pour, the other not
  if (opt.tombstone) {
    const NT = netTable(doc);
    const zones = [...doc.items.values()].filter((it) => it.kind === "zone" && !K.kid(it.node, "keepout")).map((z) => {
      const poly = K.kid(z.node, "polygon"); return { node: z.node, net: NT.key(netOf(z.node)), layers: new Set(zoneLayers(z.node)), pts: poly ? K.ptsOf(poly) as Pt[] : [] };
    }).filter((z) => z.net && z.pts.length > 2);
    const tomb = new Map<string, { refs: string[]; ids: string[]; x: number; y: number }>();
    if (zones.length) for (const fp of placed) {
      const pads = padsOf(fp); if (pads.length !== 2 || pads.some((p) => p.type !== "smd") || pads.some((p) => p.w * p.h > 0.5)) continue;   // 0402 and smaller: larger parts carry enough paste
      const solid = pads.map((p) => {
        const net = NT.key(p.net); if (!net) return false;
        const layer = p.layers.find((l) => /\.Cu$/.test(l)) || "F.Cu";
        return zones.some((z) => z.net === net && z.layers.has(layer) && pointInPoly(z.pts, nm(p.x), nm(p.y)) && padZoneConnection(p, fp, z.node) === "solid");
      });
      if (solid[0] === solid[1]) continue;
      const hot = pads[solid[0] ? 0 : 1]; const net = NT.key(hot.net);
      const g = tomb.get(net) || { refs: [], ids: [], x: hot.x, y: hot.y }; g.refs.push(refOf(fp) || fpName(fp)); g.ids.push(fp.id); tomb.set(net, g);
    }
    for (const [net, g] of tomb) {
      const list = g.refs.length > 8 ? `${g.refs.slice(0, 8).join(", ")} and ${g.refs.length - 8} more` : g.refs.join(", ");
      out.push({ code: "tombstone", severity: "warning", ref: g.refs[0], ids: g.ids, x: g.x, y: g.y,
        message: `${g.refs.length === 1 ? list + " has" : `${g.refs.length} small parts (${list}) have`} one pad solidly joined to the ${net} pour and the other not: they may tombstone in reflow. Use thermal reliefs on those pads` });
    }
  }

  // ---- fiducials and two-sided assembly
  const sides = { F: placed.filter((fp) => sideOf(fp) === "F" && smdPads(fp).length), B: placed.filter((fp) => sideOf(fp) === "B" && smdPads(fp).length) };
  if (opt.fiducials) for (const s of ["F", "B"] as const) {
    if (!sides[s].length) continue;
    const fids = fps.filter((fp) => isFiducial(fp) && sideOf(fp) === s);
    if (fids.length >= 2) continue;
    const c = sides[s][0]; const a = K.atOf(c.node);
    out.push({ code: "no_fiducials", severity: "info", ids: fids.map((f) => f.id), x: a[0], y: a[1],
      message: `${s === "F" ? "Top" : "Bottom"} side has SMD parts and ${fids.length ? "only one fiducial" : "no fiducials"}. Add two or three (Fiducial footprints) if this board is assembled on its own; panels usually carry them on the rails` });
  }
  if (opt.twoSided && sides.F.length && sides.B.length) {
    const a = K.atOf(sides.B[0].node);
    out.push({ code: "two_sided", severity: "info", ids: sides.B.map((f) => f.id), x: a[0], y: a[1],
      message: `SMD parts on both sides (${sides.B.length} on the bottom): assembly needs a second pass, which most assemblers charge extra for. Move them to the top if you can` });
  }
  // ---- printed electronics: crossings without a dielectric patch between the inks
  if (opt.printed) {
    for (const c of crossovers(doc, opt.printed)) if (!c.covered)
      out.push({ code: "crossover_dielectric", severity: "error", ids: c.ids, x: c.x, y: c.y,
        message: `${c.nets[0] || "(no net)"} on ${c.layers[0]} crosses ${c.nets[1] || "(no net)"} on ${c.layers[1]} with no dielectric on ${opt.printed.layer} under it (${(2 * c.half).toFixed(2)} mm square needed): add a patch (Tools > Printed Electronics > Add Dielectric Patches)` });
  }
  return out;
}
