// pcb-tools/off-grid.ts — Edit > Align to Grid and Inspect > Off-Grid Items… (Altium's "Find Off-Grid" and the
// KiCad request to align footprints to the grid).
//
// Align to Grid moves each selected item onto the grid (from the board's grid origin): a footprint, via, text or
// circle by its anchor (the whole item moves), a straight track or a line, rectangle or polygon by each of its points
// (so two tracks that meet still meet afterwards, both ends going to the same grid point).  Arcs move by their start.
//
// The finder lists what sits off the grid by more than a tolerance: footprints, vias, track ends and (optionally)
// board graphics.  A track end is not counted when it lands on a pad or a via, since that is where it has to be.
// Fix moves the listed items with the same rules as Align to Grid; a track end that is fixed takes every other
// track end at the same point with it.
import type { BoardDoc, PcbChange, Pt } from "./types";
import { replacedChange } from "./changes";
import { padsOf } from "./route-geom";
import { anchorOf, mapNodePoints, translateNode } from "./transforms";
import { K } from "./state";
import { clone, pt } from "./util";
import { strNumCmp } from "./reannotate";

export interface GridSpec {
  /** grid X and Y in mm */
  grid: number | [number, number];
  /** the grid origin, mm (default the board's (setup (grid_origin …))) */
  origin?: Pt | null;
}
export interface OffGridOptions extends GridSpec {
  /** what counts as off the grid, mm (default 0.001) */
  tolerance?: number;
  footprints?: boolean; vias?: boolean; tracks?: boolean; graphics?: boolean;
}
export interface OffGridRow { id: string; kind: string; name: string; x: number; y: number; dx: number; dy: number; layer?: string }

const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
const PER_POINT = new Set(["segment", "gr_line", "gr_rect", "gr_poly"]);
const GRAPHIC = /^gr_|^dimension$/;

function gridOf(doc: BoardDoc, g: GridSpec): { gx: number; gy: number; ox: number; oy: number } {
  const [gx, gy] = Array.isArray(g.grid) ? g.grid : [g.grid, g.grid];
  if (!(gx > 0) || !(gy > 0)) throw new Error("the grid must be larger than zero");
  const o = g.origin || (doc as { gridOrigin?: Pt }).gridOrigin || [0, 0];
  return { gx, gy, ox: o[0] || 0, oy: o[1] || 0 };
}
/** The grid point nearest p. */
export function snapPoint(p: Pt, g: { gx: number; gy: number; ox: number; oy: number }): Pt {
  return [r6(g.ox + Math.round((p[0] - g.ox) / g.gx) * g.gx), r6(g.oy + Math.round((p[1] - g.oy) / g.gy) * g.gy)];
}
const off = (p: Pt, g: { gx: number; gy: number; ox: number; oy: number }): Pt => { const s = snapPoint(p, g); return [r6(s[0] - p[0]), r6(s[1] - p[1])]; };

function nameOf(it: KItem): string {
  if (it.kind === "footprint") return it.ref || "footprint";
  if (it.kind === "via") return "Via";
  if (it.kind === "segment" || it.kind === "arc") return "Track";
  return it.kind.replace(/^gr_/, "").replace(/^./, (c) => c.toUpperCase());
}
const layerOf = (n: SNode): string | undefined => { const l = K.kid(n, "layer"); return l ? String(l[1]) : undefined; };
const isFree = (it: KItem) => !(it as { parent?: string }).parent;

/** A point to 0.1 um, through the nanometre first so float noise in a computed pad centre does not tip a tie. */
const k4 = (v: number) => Math.round(Math.round(v * 1e6) / 100);

/** Points a track end may sit on although they are off the grid: pad centres and vias. */
function landings(doc: BoardDoc): Set<string> {
  const out = new Set<string>(); const key = (x: number, y: number) => `${k4(x)},${k4(y)}`;
  for (const it of doc.items.values()) {
    if (it.kind === "footprint") for (const p of padsOf(it)) out.add(key(p.x, p.y));
    else if (it.kind === "via") { const [x, y] = K.atOf(it.node); out.add(key(x, y)); }
  }
  return out;
}

/** Everything off the grid, footprints first, then vias, track ends and graphics. */
export function offGridReport(doc: BoardDoc, o: OffGridOptions): { rows: OffGridRow[]; checked: number; grid: [number, number]; origin: Pt } {
  const g = gridOf(doc, o); const tol = o.tolerance === undefined ? 0.001 : Math.max(0, o.tolerance);
  const want = { footprints: o.footprints !== false, vias: o.vias !== false, tracks: o.tracks !== false, graphics: o.graphics === true };
  const rows: OffGridRow[] = []; let checked = 0;
  const bad = (d: Pt) => Math.abs(d[0]) > tol || Math.abs(d[1]) > tol;
  const land = want.tracks ? landings(doc) : new Set<string>(); const key = (p: Pt) => `${k4(p[0])},${k4(p[1])}`;
  const seenEnd = new Set<string>();
  for (const it of doc.items.values()) {
    if (!isFree(it)) continue;
    const k = it.kind;
    if ((k === "footprint" && want.footprints) || (k === "via" && want.vias)) {
      checked++; const p = anchorOf(it); const d = off(p, g);
      if (bad(d)) rows.push({ id: it.id, kind: k, name: nameOf(it), x: r6(p[0]), y: r6(p[1]), dx: d[0], dy: d[1], layer: k === "footprint" ? layerOf(it.node) : undefined });
    } else if ((k === "segment" || k === "arc") && want.tracks) {
      for (const end of ["start", "end"]) {
        const p = pt(it.node, end); if (!p) continue; checked++;
        if (land.has(key(p))) continue; const d = off(p, g); if (!bad(d)) continue;
        const kk = key(p); if (seenEnd.has(kk)) continue; seenEnd.add(kk);   // one row for a point several tracks share
        rows.push({ id: it.id, kind: "track_end", name: `Track ${end}`, x: r6(p[0]), y: r6(p[1]), dx: d[0], dy: d[1], layer: layerOf(it.node) });
      }
    } else if (GRAPHIC.test(k) && want.graphics) {
      checked++; const p = anchorOf(it); const d = off(p, g);
      if (bad(d)) rows.push({ id: it.id, kind: k, name: nameOf(it), x: r6(p[0]), y: r6(p[1]), dx: d[0], dy: d[1], layer: layerOf(it.node) });
    }
  }
  const order: Record<string, number> = { footprint: 0, via: 1, track_end: 2 };
  rows.sort((a, b) => (order[a.kind] ?? 3) - (order[b.kind] ?? 3) || strNumCmp(a.name, b.name) || a.y - b.y || a.x - b.x);
  return { rows, checked, grid: [g.gx, g.gy], origin: [g.ox, g.oy] };
}

/** The item put on the grid (a copy), or null when it already is. */
function alignedNode(it: KItem, g: { gx: number; gy: number; ox: number; oy: number }): SNode | null {
  const node = clone(it.node) as SNode;
  if (PER_POINT.has(it.kind)) {
    let moved = false;
    mapNodePoints(node, (x: number, y: number) => { const s = snapPoint([x, y], g); if (Math.abs(s[0] - x) > 1e-9 || Math.abs(s[1] - y) > 1e-9) moved = true; return s; });
    return moved ? node : null;
  }
  const p = anchorOf(it); const d = off(p, g);
  if (Math.abs(d[0]) < 1e-9 && Math.abs(d[1]) < 1e-9) return null;
  translateNode(node, d[0], d[1]); return node;
}

/** Align to Grid: the given items (footprints, vias, tracks, graphics, text) moved onto the grid. */
export function alignToGridChanges(doc: BoardDoc, ids: Iterable<string>, spec: GridSpec): PcbChange[] {
  const g = gridOf(doc, spec); const out: PcbChange[] = [];
  for (const id of ids) {
    const it = doc.items.get(id); if (!it || !isFree(it)) continue;
    const n = alignedNode(it, g); if (n) out.push(replacedChange(it, n) as PcbChange);
  }
  return out;
}

/**
 * Fix what the finder listed: footprints, vias and graphics go to the grid; a track end goes there together with
 * every other track end at the same point (the track's other end stays, unless it is listed too).
 */
export function fixOffGridChanges(doc: BoardDoc, rows: OffGridRow[], spec: GridSpec): PcbChange[] {
  const g = gridOf(doc, spec); const out = new Map<string, SNode>(); const items: KItem[] = [];
  const ends = new Map<string, Pt>(); const key = (p: Pt) => `${k4(p[0])},${k4(p[1])}`;
  for (const r of rows) {
    if (r.kind === "track_end") { ends.set(key([r.x, r.y]), snapPoint([r.x, r.y], g)); continue; }
    const it = doc.items.get(r.id); if (!it) continue;
    const n = alignedNode(it, g); if (n) { out.set(it.id, n); items.push(it); }
  }
  if (ends.size) for (const it of doc.items.values()) {
    if (it.kind !== "segment" && it.kind !== "arc") continue;
    let node: SNode | null = null;
    for (const end of ["start", "end"]) {
      const p = pt(it.node, end); const to = p && ends.get(key(p)); if (!to) continue;
      node = node || (clone(it.node) as SNode); const c = K.kid(node, end)!; c[1] = to[0]; c[2] = to[1];
    }
    if (it.kind === "arc" && node) { const a = pt(node, "start")!, b = pt(node, "end")!, m = K.kid(node, "mid"); if (m) { const om = pt(it.node, "mid")!, oa = pt(it.node, "start")!, ob = pt(it.node, "end")!; m[1] = r6(om[0] + ((a[0] - oa[0]) + (b[0] - ob[0])) / 2); m[2] = r6(om[1] + ((a[1] - oa[1]) + (b[1] - ob[1])) / 2); } }
    if (node) { out.set(it.id, node); items.push(it); }
  }
  return items.map((it) => replacedChange(it, out.get(it.id)!) as PcbChange);
}

export function offGridCsv(rows: OffGridRow[]): string {
  return ["Kind,Name,Layer,X (mm),Y (mm),Off X (mm),Off Y (mm)"].concat(rows.map((r) => [r.kind, r.name, r.layer || "", r.x, r.y, -r.dx, -r.dy].map((v) => /[",]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v)).join(","))).join("\n");
}

export const offGridApi = { offGridReport, alignToGridChanges, fixOffGridChanges, offGridCsv, snapPoint };
