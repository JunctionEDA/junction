// pcb-tools/bga-fanout.ts — BGA fanout (Altium's Fanout Component, Cadence's Fanout by Pick): every ball of a grid
// array gets a dogbone, a short track from the ball at 45 degrees to a via in the gap between four balls, pointing
// away from the package centre so each quadrant's vias leave room for its escape channels.  The outer rings, whose
// signals can leave on the top layer, are left for the router (supply and ground balls still get their via, to the
// planes); a via that cannot keep its clearance between the balls at this pitch goes in the pad when via-in-pad is
// allowed and is skipped with the reason otherwise.  Route > Fanout BGA... previews it; apply_changes op "fanout"
// (kind "bga") and the harness's board.fanout(ref, kind="bga") use the same plan.
import type { BoardDoc, DesignSettings, PcbChange } from "./types";
import { padsOf } from "./route-geom";
import { upsertChange } from "./changes";
import { segmentNode, viaNode } from "./nodes";
import { netclassOf } from "./drc";
import { K } from "./state";

export interface BgaGrid { pitchX: number; pitchY: number; cols: number; rows: number; balls: number }
export interface BgaOptions { skipRings?: number; viaInPad?: boolean; viaSize?: number; viaDrill?: number; width?: number; nets?: string[] | null; supplies?: RegExp }
export interface BgaPlan { ref: string; grid: BgaGrid | null; changes: PcbChange[]; vias: number; inPad: number; balls: { pad: string; net: string; ring: number; via: [number, number] | null; why?: string }[]; skipped: Record<string, string>; note?: string }

const SUPPLY = /^\/?(?:[ADP]?GND\w*|VSS\w*|VDD\w*|VCC\w*|VCORE\w*|VIO\w*|\+\d[\w.]*|\d+V\d*\w*|V\d+V\d*)$/i;
/** A new item as an ADDED change, without putting it in the board (the plan is a preview until committed). */
function fresh(node: SNode, net: PadNet): PcbChange { const id = K.newUuid(); node.push(["uuid", id]); return upsertChange({ id, kind: String(node[0]), node } as never, "ADDED", net); }
type PadNet = Parameters<typeof upsertChange>[2];
const rot = (deg: number) => { const r = (deg * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r); return (x: number, y: number): [number, number] => [x * c + y * s, -x * s + y * c]; };

/** The ball grid of a footprint in its own frame, or null when its pads do not stand on one (fewer than 9, or off grid). */
export function bgaGrid(fp: Pick<KItem, "node">): BgaGrid | null {
  const [fx, fy, frot] = K.atOf(fp.node); const back = rot(-(frot || 0));
  const pads = padsOf(fp).filter((p) => p.type === "smd" && p.number);
  if (pads.length < 9) return null;
  const local = pads.map((p) => back(p.x - fx, p.y - fy));
  const axis = (vs: number[]) => { const s = Array.from(new Set(vs.map((v) => Math.round(v * 1000) / 1000))).sort((a, b) => a - b); const d: number[] = []; for (let i = 1; i < s.length; i++) d.push(s[i]! - s[i - 1]!); return { s, pitch: d.length ? Math.min(...d) : 0 }; };
  const ax = axis(local.map((q) => q[0])), ay = axis(local.map((q) => q[1]));
  if (!(ax.pitch > 0.2) || !(ay.pitch > 0.2)) return null;
  const cols = Math.round((ax.s[ax.s.length - 1]! - ax.s[0]!) / ax.pitch) + 1, rows = Math.round((ay.s[ay.s.length - 1]! - ay.s[0]!) / ay.pitch) + 1;
  if (cols < 3 || rows < 3) return null;
  // on the grid: every ball a whole number of pitches from the first, and the grid at least half full (a QFN's ring of pads is not a BGA)
  for (const q of local) { const i = (q[0] - ax.s[0]!) / ax.pitch, j = (q[1] - ay.s[0]!) / ay.pitch; if (Math.abs(i - Math.round(i)) > 0.05 || Math.abs(j - Math.round(j)) > 0.05) return null; }
  const interior = local.filter((q) => { const i = Math.round((q[0] - ax.s[0]!) / ax.pitch), j = Math.round((q[1] - ay.s[0]!) / ay.pitch); return i > 0 && j > 0 && i < cols - 1 && j < rows - 1; }).length;
  if (interior < Math.max(1, (cols - 2) * (rows - 2) * 0.25)) return null;
  return { pitchX: ax.pitch, pitchY: ay.pitch, cols, rows, balls: pads.length };
}

/** The dogbone fanout of one grid-array footprint, as changes to commit (nothing is changed here). */
export function bgaFanout(doc: BoardDoc, fp: KItem, s: DesignSettings, o: BgaOptions = {}): BgaPlan {
  const ref = (fp as { ref?: string }).ref || "?"; const grid = bgaGrid(fp);
  const plan: BgaPlan = { ref, grid, changes: [], vias: 0, inPad: 0, balls: [], skipped: {} };
  if (!grid) { plan.note = `${ref} is not a grid array (its pads do not stand on a ball grid)`; return plan; }
  const [fx, fy, frot] = K.atOf(fp.node); const back = rot(-(frot || 0)), fwd = rot(frot || 0);
  const pads = padsOf(fp).filter((p) => p.type === "smd" && p.number);
  const loc = pads.map((p) => back(p.x - fx, p.y - fy));
  const minX = Math.min(...loc.map((q) => q[0])), minY = Math.min(...loc.map((q) => q[1]));
  const skipRings = Math.max(0, Math.floor(o.skipRings ?? 1)); const nets = o.nets ? new Set(o.nets) : null; const supply = o.supplies || SUPPLY;
  // vias and copper already there (a ball fanned before keeps its via)
  const viasAt: { x: number; y: number; r: number; net: string }[] = [];
  for (const it of doc.items.values()) if (it.kind === "via") { const a = K.atOf(it.node), sz = K.kid(it.node, "size"), n = K.kid(it.node, "net"); viasAt.push({ x: a[0], y: a[1], r: sz ? K.num(sz[1]) / 2 : 0.3, net: n ? K.str(n[n.length - 1]) : "" }); }
  const before = viasAt.length;
  pads.forEach((p, i) => {
    const nmap = (doc as BoardDoc & { nets?: Map<number, string> | null }).nets || null;
    const net = p.net ? String(p.net.name || (p.net.code > 0 && nmap ? nmap.get(p.net.code) || "" : "")) : "";
    const key = p.number; const [lx, ly] = loc[i]!;
    const col = Math.round((lx - minX) / grid.pitchX), row = Math.round((ly - minY) / grid.pitchY);
    const ring = Math.min(col, row, grid.cols - 1 - col, grid.rows - 1 - row);
    if (!net || /^unconnected-|^$/.test(net)) { plan.skipped[key] = "no net"; return; }
    if (nets && !nets.has(net)) { plan.skipped[key] = "not one of the nets asked for"; return; }
    const isSupply = supply.test(net);
    if (ring < skipRings && !isSupply) { plan.skipped[key] = `ring ${ring + 1}: escapes on ${p.layers[0] || "the top"} layer`; plan.balls.push({ pad: key, net, ring, via: null, why: "outer ring" }); return; }
    const nc = netclassOf(s, net) || { via_diameter: s.viaDiameter, via_drill: s.viaDrill, track_width: s.trackWidth, clearance: s.clearance };
    const vs = o.viaSize || nc.via_diameter || s.viaDiameter, vd = o.viaDrill || nc.via_drill || s.viaDrill, w = o.width || Math.min(nc.track_width || s.trackWidth, Math.max(0.1, vs * 0.5));
    const clr = nc.clearance ?? s.clearance; const padR = Math.max(p.w, p.h) / 2;
    if (viasAt.slice(0, before).some((v) => Math.hypot(v.x - p.x, v.y - p.y) < Math.min(grid.pitchX, grid.pitchY) * 0.75 && v.net === net)) { plan.skipped[key] = "already has a via"; return; }
    // away from the package centre, the middle column and row to the right and down
    const dx = col < (grid.cols - 1) / 2 ? -1 : 1, dy = row < (grid.rows - 1) / 2 ? -1 : 1;
    const gap = Math.hypot(grid.pitchX / 2, grid.pitchY / 2) - padR - vs / 2;
    const fits = gap + 1e-6 >= clr;
    const layer = p.layers.find((l) => /\.Cu$/.test(l) && !l.startsWith("*")) || "F.Cu";
    if (fits) {
      const [ox, oy] = fwd((dx * grid.pitchX) / 2, (dy * grid.pitchY) / 2); const vx = p.x + ox, vy = p.y + oy;
      const clash = viasAt.find((v) => v.net !== net && Math.hypot(v.x - vx, v.y - vy) < v.r + vs / 2 + clr);
      if (clash) { plan.skipped[key] = `another net's via (${clash.net || "no net"}) is in the way`; return; }
      plan.changes.push(fresh(segmentNode(doc, [p.x, p.y], [vx, vy], w, layer, p.net), p.net));
      plan.changes.push(fresh(viaNode(doc, vx, vy, vs, vd, p.net), p.net));
      viasAt.push({ x: vx, y: vy, r: vs / 2, net }); plan.vias++; plan.balls.push({ pad: key, net, ring, via: [+vx.toFixed(4), +vy.toFixed(4)] });
    } else if (o.viaInPad) {
      if (vs > Math.min(p.w, p.h) + 1e-6) { plan.skipped[key] = `a ${vs} mm via is larger than the ${Math.min(p.w, p.h)} mm ball pad`; return; }
      plan.changes.push(fresh(viaNode(doc, p.x, p.y, vs, vd, p.net), p.net));
      viasAt.push({ x: p.x, y: p.y, r: vs / 2, net }); plan.vias++; plan.inPad++; plan.balls.push({ pad: key, net, ring, via: [+p.x.toFixed(4), +p.y.toFixed(4)], why: "via in pad" });
    } else plan.skipped[key] = `no room between the balls: ${(gap).toFixed(3)} mm to the next ball for ${clr} mm clearance at ${grid.pitchX} mm pitch (allow via in pad, or a smaller via)`;
  });
  if (!plan.vias && !plan.note) plan.note = Object.keys(plan.skipped).length ? "nothing to fan out: see skipped" : "nothing to fan out";
  return plan;
}

/** The grid-array footprints of a board (those bgaGrid recognises), by reference. */
export function bgaFootprints(doc: BoardDoc): { id: string; ref: string; grid: BgaGrid }[] {
  const out: { id: string; ref: string; grid: BgaGrid }[] = [];
  for (const it of doc.items.values()) if (it.kind === "footprint") { const g = bgaGrid(it); if (g) out.push({ id: it.id, ref: (it as { ref?: string }).ref || "?", grid: g }); }
  return out;
}

export const bgaFanoutApi = { bgaGrid, bgaFanout, bgaFootprints };
