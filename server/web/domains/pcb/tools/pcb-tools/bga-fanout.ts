// pcb-tools/bga-fanout.ts — BGA fanout (Altium's Fanout Component, Cadence's Fanout by Pick): every ball of a grid
// array gets a dogbone, a short track from the ball at 45 degrees to a via in the gap between four balls, pointing
// away from the package centre so each quadrant's vias leave room for its escape channels.  The outer rings, whose
// signals can leave on the top layer, are left for the router (supply and ground balls still get their via, to the
// planes); a via that cannot keep its clearance between the balls at this pitch goes in the pad when via-in-pad is
// allowed and is skipped with the reason otherwise.  Route > Fanout BGA... previews it; apply_changes op "fanout"
// (kind "bga") and the harness's board.fanout(ref, kind="bga") use the same plan.
import type { BoardDoc, DesignSettings, PcbChange } from "./types";
import { padsOf } from "./route-geom";
import { rotator } from "./util";
import { upsertChange } from "./changes";
import { segmentNode, viaNode } from "./nodes";
import { netclassOf } from "./drc";
import { K } from "./state";

export interface BgaGrid { pitchX: number; pitchY: number; cols: number; rows: number; balls: number }
export interface BgaOptions { skipRings?: number | "auto"; viaInPad?: boolean; viaSize?: number; viaDrill?: number; width?: number; nets?: string[] | null; supplies?: RegExp }
export interface BgaPlan { ref: string; grid: BgaGrid | null; changes: PcbChange[]; vias: number; inPad: number; balls: { pad: string; net: string; ring: number; via: [number, number] | null; why?: string }[]; skipped: Record<string, string>; note?: string;
  /** Which layer each ring of signal balls leaves on: the outer rings on the surface, the rest through their vias on the signal layers that are free under the package. */
  rings: { ring: number; layer: string | null; how: "surface" | "via"; balls: number; nets: string[] }[];
  /** The copper layers under the package, and why one cannot carry escapes. */
  layers: { layer: string; rings: number; usable: boolean; why?: string }[];
  /** Balls whose via went to another corner than the usual one, because that one was taken. */
  moved: number }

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
  const plan: BgaPlan = { ref, grid, changes: [], vias: 0, inPad: 0, balls: [], skipped: {}, rings: [], layers: [], moved: 0 };
  if (!grid) { plan.note = `${ref} is not a grid array (its pads do not stand on a ball grid)`; return plan; }
  const [fx, fy, frot] = K.atOf(fp.node); const back = rot(-(frot || 0)), fwd = rot(frot || 0);
  const pads = padsOf(fp).filter((p) => p.type === "smd" && p.number);
  const loc = pads.map((p) => back(p.x - fx, p.y - fy));
  const minX = Math.min(...loc.map((q) => q[0])), minY = Math.min(...loc.map((q) => q[1]));
  // how many rings can leave on the surface: the outer one, and one more for every track that fits between two balls
  const d0 = { via_diameter: s.viaDiameter, via_drill: s.viaDrill, track_width: s.trackWidth, clearance: s.clearance };
  const first = pads.map((p) => (p.net && p.net.name ? netclassOf(s, String(p.net.name)) : null)).find((c) => c) || d0;
  const tw = o.width || first.track_width || s.trackWidth, tc = first.clearance ?? s.clearance, tv = o.viaSize || first.via_diameter || s.viaDiameter;
  const pitch = Math.min(grid.pitchX, grid.pitchY), ballD = Math.max(...pads.map((p) => Math.max(p.w, p.h)));
  const between = (wide: number) => Math.max(0, Math.floor((pitch - wide - tc) / (tw + tc) + 1e-6));
  const surface = 1 + between(ballD), perLayer = 1 + between(tv);
  const skipRings = o.skipRings === "auto" ? surface : Math.max(0, Math.floor(o.skipRings ?? 1)); const nets = o.nets ? new Set(o.nets) : null; const supply = o.supplies || SUPPLY;
  // vias and copper already there (a ball fanned before keeps its via)
  const viasAt: { x: number; y: number; r: number; net: string }[] = [];
  for (const it of doc.items.values()) if (it.kind === "via") { const a = K.atOf(it.node), sz = K.kid(it.node, "size"), n = K.kid(it.node, "net"); viasAt.push({ x: a[0], y: a[1], r: sz ? K.num(sz[1]) / 2 : 0.3, net: n ? K.str(n[n.length - 1]) : "" }); }
  const before = viasAt.length;
  // other copper a new via or dogbone must keep clear of: tracks on any layer (the via goes through them all) and the pads of other parts (bypass capacitors under the package)
  const tracks: { a: [number, number]; b: [number, number]; r: number; layer: string; net: string }[] = [];
  for (const it of doc.items.values()) if (it.kind === "segment") { const a = K.kid(it.node, "start"), b = K.kid(it.node, "end"), wd = K.kid(it.node, "width"), l = K.kid(it.node, "layer"), n = K.kid(it.node, "net"); if (!a || !b) continue;
    tracks.push({ a: [K.num(a[1]), K.num(a[2])], b: [K.num(b[1]), K.num(b[2])], r: wd ? K.num(wd[1]) / 2 : 0.1, layer: l ? K.str(l[1]) : "", net: n ? K.str(n[n.length - 1]) : "" }); }
  const reach = Math.hypot(grid.cols * grid.pitchX, grid.rows * grid.pitchY) / 2 + 2;
  const others: { p: ReturnType<typeof padsOf>[number]; net: string }[] = [];
  for (const it of doc.items.values()) if (it.kind === "footprint" && it.id !== fp.id) { const at = K.atOf(it.node); if (Math.hypot(at[0] - fx, at[1] - fy) > reach + 10) continue;
    for (const q of padsOf(it)) if (Math.hypot(q.x - fx, q.y - fy) <= reach) others.push({ p: q, net: q.net ? String(q.net.name || "") : "" }); }
  const segDist = (x: number, y: number, a: [number, number], b: [number, number]) => { const vx = b[0] - a[0], vy = b[1] - a[1], l2 = vx * vx + vy * vy; const t = l2 ? Math.max(0, Math.min(1, ((x - a[0]) * vx + (y - a[1]) * vy) / l2)) : 0; return Math.hypot(x - a[0] - vx * t, y - a[1] - vy * t); };
  const padDist = (q: ReturnType<typeof padsOf>[number], x: number, y: number) => { const [lx, ly] = rotator(-q.rot)(x - q.x, y - q.y); return Math.hypot(Math.max(0, Math.abs(lx) - q.w / 2), Math.max(0, Math.abs(ly) - q.h / 2)); };
  /** What stands in the way of a via of radius r for `net` at (x, y), with the dogbone to it from (px, py) on `layer`; "" when it is free. */
  const blocked = (x: number, y: number, r: number, clr: number, net: string, px: number, py: number, w: number, layer: string): string => {
    const v = viasAt.find((q) => q.net !== net && Math.hypot(q.x - x, q.y - y) < q.r + r + clr); if (v) return `another net's via (${v.net || "no net"}) is in the way`;
    const t = tracks.find((q) => q.net !== net && (segDist(x, y, q.a, q.b) < q.r + r + clr || (q.layer === layer && [0.25, 0.5, 0.75].some((f) => segDist(px + (x - px) * f, py + (y - py) * f, q.a, q.b) < q.r + w / 2 + clr)))); if (t) return `a track of ${t.net || "no net"} on ${t.layer} is in the way`;
    const q = others.find((q) => q.net !== net && padDist(q.p, x, y) < r + clr); if (q) return `a pad of ${q.net || "no net"} under the package is in the way`;
    return "";
  };
  const later: (() => void)[] = [];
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
      // the usual corner first; a ball whose corner is taken waits until every other ball has its own, then takes
      // another corner that is still free (sideways before inwards), so no ball is left without a way down
      const place = (sx: number, sy: number, moved: boolean): string => {
        const [ox, oy] = fwd((sx * grid.pitchX) / 2, (sy * grid.pitchY) / 2); const vx = p.x + ox, vy = p.y + oy;
        const mine = viasAt.find((v) => v.net === net && Math.hypot(v.x - vx, v.y - vy) < vs / 2);   // the net's own via is already there: only the dogbone to it
        const why = mine ? "" : blocked(vx, vy, vs / 2, clr, net, p.x, p.y, w, layer); if (why) return why;
        const tx = mine ? mine.x : vx, ty = mine ? mine.y : vy;
        plan.changes.push(fresh(segmentNode(doc, [p.x, p.y], [tx, ty], w, layer, p.net), p.net));
        if (!mine) { plan.changes.push(fresh(viaNode(doc, vx, vy, vs, vd, p.net), p.net)); viasAt.push({ x: vx, y: vy, r: vs / 2, net }); plan.vias++; }
        tracks.push({ a: [p.x, p.y], b: [tx, ty], r: w / 2, layer, net });
        if (moved) plan.moved++;
        plan.balls.push({ pad: key, net, ring, via: [+tx.toFixed(4), +ty.toFixed(4)], ...(moved ? { why: "its usual corner was taken" } : mine ? { why: "joins its net's via" } : {}) });
        return "";
      };
      const why0 = place(dx, dy, false);
      if (why0) later.push(() => { for (const [sx, sy] of [[dx, -dy], [-dx, dy], [-dx, -dy]] as [number, number][]) if (!place(sx, sy, true)) return; plan.skipped[key] = why0 + ", and no other corner of the ball is free"; });
    } else if (o.viaInPad) {
      if (vs > Math.min(p.w, p.h) + 1e-6) { plan.skipped[key] = `a ${vs} mm via is larger than the ${Math.min(p.w, p.h)} mm ball pad`; return; }
      plan.changes.push(fresh(viaNode(doc, p.x, p.y, vs, vd, p.net), p.net));
      viasAt.push({ x: p.x, y: p.y, r: vs / 2, net }); plan.vias++; plan.inPad++; plan.balls.push({ pad: key, net, ring, via: [+p.x.toFixed(4), +p.y.toFixed(4)], why: "via in pad" });
    } else plan.skipped[key] = `no room between the balls: ${(gap).toFixed(3)} mm to the next ball for ${clr} mm clearance at ${grid.pitchX} mm pitch (allow via in pad, or a smaller via)`;
  });
  for (const f of later) f();
  // which layer each ring leaves on
  const copper: string[] = (doc as BoardDoc & { copper?: string[] }).copper?.length ? (doc as BoardDoc & { copper: string[] }).copper : ["F.Cu", "B.Cu"];
  const padLayer = pads[0]!.layers.find((l) => /\.Cu$/.test(l) && !l.startsWith("*")) || "F.Cu"; const far = padLayer === copper[0] ? copper[copper.length - 1]! : copper[0]!;
  const bx0 = Math.min(...pads.map((p) => p.x)), bx1 = Math.max(...pads.map((p) => p.x)), by0 = Math.min(...pads.map((p) => p.y)), by1 = Math.max(...pads.map((p) => p.y));
  const planeOn = new Map<string, string>();
  for (const it of doc.items.values()) if (it.kind === "zone") { const n = K.kid(it.node, "net_name") || K.kid(it.node, "net"); const zn = n ? K.str(n[n.length - 1]) : ""; if (!zn || !supply.test(zn)) continue;
    const poly = K.kid(it.node, "polygon"), pts = poly && K.kid(poly, "pts"); if (!pts) continue; const xy = K.kids(pts, "xy").map((q: SNode) => [K.num(q[1]), K.num(q[2])]); if (xy.length < 3) continue;
    const zx0 = Math.min(...xy.map((q: number[]) => q[0]!)), zx1 = Math.max(...xy.map((q: number[]) => q[0]!)), zy0 = Math.min(...xy.map((q: number[]) => q[1]!)), zy1 = Math.max(...xy.map((q: number[]) => q[1]!));
    if (zx0 > bx0 || zx1 < bx1 || zy0 > by0 || zy1 < by1) continue;
    const ls = K.kid(it.node, "layers") || K.kid(it.node, "layer"); for (const l of ls ? ls.slice(1).map(K.str) : []) if (!planeOn.has(l)) planeOn.set(l, zn); }
  const under = others.filter((q) => q.p.layers.includes(far) && q.p.x >= bx0 && q.p.x <= bx1 && q.p.y >= by0 && q.p.y <= by1).length;
  for (const l of copper) {
    if (l === padLayer) { plan.layers.push({ layer: l, rings: skipRings, usable: skipRings > 0, why: skipRings > 0 ? undefined : "every ball is fanned to a via" }); continue; }
    const inner = l !== copper[0] && l !== copper[copper.length - 1];
    const why = inner && planeOn.has(l) ? `a ${planeOn.get(l)} plane` : l === far && under >= 4 ? `${under} pads of other parts under the package (bypass capacitors) fill the channels` : "";
    plan.layers.push({ layer: l, rings: why ? 0 : perLayer, usable: !why, ...(why ? { why } : {}) });
  }
  const byRing = new Map<number, { balls: number; nets: Set<string> }>();
  for (const b of plan.balls) { if (supply.test(b.net)) continue; const e = byRing.get(b.ring) || { balls: 0, nets: new Set<string>() }; e.balls++; e.nets.add(b.net); byRing.set(b.ring, e); }
  const free = plan.layers.filter((l) => l.usable && l.layer !== padLayer).map((l) => ({ layer: l.layer, left: l.rings })); let short = 0;
  for (const ring of [...byRing.keys()].sort((a, b) => a - b)) {
    const e = byRing.get(ring)!; let layer: string | null = null, how: "surface" | "via" = "via";
    if (ring < skipRings) { layer = padLayer; how = "surface"; } else { const f = free.find((x) => x.left > 0); if (f) { layer = f.layer; f.left--; } else short++; }
    plan.rings.push({ ring: ring + 1, layer, how, balls: e.balls, nets: [...e.nets] });
  }
  if (short) plan.note = `${short} inner ring${short === 1 ? " has" : "s have"} no layer to leave on: at ${pitch} mm pitch a signal layer takes ${perLayer} ring${perLayer === 1 ? "" : "s"} (${perLayer - 1} track${perLayer === 2 ? "" : "s"} between two vias), so ${Math.ceil(short / perLayer)} more signal layer${Math.ceil(short / perLayer) === 1 ? " is" : "s are"} needed (or a smaller via, a thinner track, or parts moved off the layers that are blocked)`;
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
