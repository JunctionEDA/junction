// pcb-tools/active-tool.ts — the two gestures behind Route > ActiveRoute and Route > Route Multiple Tracks (ours).
//
//   pick    the open connections are shown; a click takes the one under the cursor (or lets it go), a drag draws a
//           line and takes every connection it crosses; a double-click or Enter ends it, Backspace lets the last
//           one go, Escape leaves.
//   follow  a group of tracks follows the cursor from the pads it starts at: a click sets a corner, a double-click
//           or Enter ends it, Backspace takes the last corner back, "," and "." narrow and widen the gap.
//
// Only gestures: the connections come from the board engine (pcbnew/analysis/active_route.cpp), and so do the tracks
// the group is drawn with (sketch_route.cpp's open ended lanes); the caller asks it and commits.
import type { PcbCtx, Pt } from "./types";
import { bind, lastCtx, S } from "./state";
import { drawViaPreview, previewColor } from "./route-preview";

export interface Connection { net: string; from: Pt; to: Pt }
export interface PickRequest { connections: Connection[]; done(picked: Connection[] | null): void }
/** A planned track or via, as the engine answers it. */
export interface Planned { kind: string; x1?: number; y1?: number; x2?: number; y2?: number; width?: number; layer?: string; netName?: string; x?: number; y?: number; size?: number; drill?: number }
export interface FollowRequest {
  /** the path so far changed (its corners and the cursor): the caller plans and answers with followShow */
  moved(path: Pt[]): void;
  /** "," (-1) or "." (+1) */
  gap(step: number): void;
  done(path: Pt[] | null): void;
}
interface Pick extends PickRequest { mode: "pick"; on: boolean[]; order: number[]; hover: number; drag: [Pt, Pt] | null; pressed: boolean; pressAt: [number, number] | null }
interface Follow extends FollowRequest { mode: "follow"; corners: Pt[]; cur: Pt | null; planned: Planned[]; note: string }
let st: Pick | Follow | null = null;
const TOOL = "activeroute";

export const activeGesture = (): boolean => !!st && S.modTool === TOOL;
const doneAt = () => { (S as { sketchDoneAt?: number }).sketchDoneAt = typeof performance !== "undefined" ? performance.now() : 0; };   // the ending double click opens no properties
function drop(): void { const s = st; if (!s) return; st = null; if (s.mode === "pick") s.done(null); else s.done(null); }

export function pickConnectionsInteractively(ctx: PcbCtx, req: PickRequest): void {
  bind(ctx); drop(); ctx.setTool(TOOL);
  st = { ...req, mode: "pick", on: req.connections.map(() => false), order: [], hover: -1, drag: null, pressed: false, pressAt: null };
  ctx.requestRender();
}
export function followInteractively(ctx: PcbCtx, req: FollowRequest): void {
  bind(ctx); drop(); ctx.setTool(TOOL);
  st = { ...req, mode: "follow", corners: [], cur: null, planned: [], note: "" };
  ctx.requestRender();
}
/** What the engine planned for the path the caller was last told of, and the line beside the cursor. */
export function followShow(planned: Planned[], note: string): void { if (st && st.mode === "follow") { st.planned = planned; st.note = note; if (lastCtx) lastCtx.requestRender(); } }
/** Another tool took over. */
export function activeLeave(): void { drop(); }
export function activeCancel(ctx: PcbCtx | null): boolean { if (!st) return false; const s = st; st = null; if (ctx) { ctx.setTool("select"); ctx.requestRender(); } s.done(null); return true; }

function finish(ctx: PcbCtx): void {
  const s = st; if (!s) return; st = null; doneAt(); ctx.setTool("select"); ctx.requestRender();
  if (s.mode === "pick") { const out = s.connections.filter((_, i) => s.on[i]); s.done(out.length ? out : null); }
  else { const path = pathOf(s); s.done(path.length ? path : null); }
}
function pathOf(s: Follow): Pt[] { const p = s.corners.map((q) => [q[0], q[1]] as Pt); const last = p[p.length - 1]; if (s.cur && (!last || Math.hypot(last[0] - s.cur[0], last[1] - s.cur[1]) > 1e-6)) p.push([s.cur[0], s.cur[1]]); return p; }
const distSeg = (p: Pt, a: Pt, b: Pt): number => { const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy; const t = l2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0; return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy)); };
function cross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const side = (p: Pt, q: Pt, r: Pt) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = side(c, d, a), d2 = side(c, d, b), d3 = side(a, b, c), d4 = side(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}
function nearest(s: Pick, mm: Pt): number {
  let best = -1, bd = 8 * (S.mmPerPx || 0.05);
  s.connections.forEach((c, i) => { const d = distSeg(mm, c.from, c.to); if (d < bd) { bd = d; best = i; } });
  return best;
}
const take = (s: Pick, i: number, on: boolean) => { if (s.on[i] === on) return; s.on[i] = on; if (on) s.order.push(i); };

export function activeDown(ctx: PcbCtx, mm: Pt, ev: { clientX?: number; clientY?: number }, dbl: boolean): void {
  const s = st; if (!s) return;
  if (s.mode === "follow") {
    s.cur = [mm[0], mm[1]];
    if (dbl) { finish(ctx); return; }
    const last = s.corners[s.corners.length - 1];
    if (!last || Math.hypot(last[0] - mm[0], last[1] - mm[1]) > 1e-6) s.corners.push([mm[0], mm[1]]);
    s.moved(pathOf(s)); ctx.requestRender(); return;
  }
  if (dbl) { const h = nearest(s, mm); if (h >= 0) take(s, h, true); if (s.on.some(Boolean)) finish(ctx); return; }
  s.pressed = true; s.pressAt = [ev.clientX || 0, ev.clientY || 0]; s.drag = null; ctx.requestRender();
}
export function activeMove(ctx: PcbCtx, mm: Pt, ev: { clientX?: number; clientY?: number; buttons?: number } | null): void {
  const s = st; if (!s) return;
  if (s.mode === "follow") { s.cur = [mm[0], mm[1]]; s.moved(pathOf(s)); ctx.requestRender(); return; }
  if (s.pressed && ev && ev.buttons === 0) { s.pressed = false; s.drag = null; }
  if (s.pressed && s.pressAt) {
    if (s.drag) s.drag[1] = [mm[0], mm[1]];
    else if (Math.hypot((ev && ev.clientX || 0) - s.pressAt[0], (ev && ev.clientY || 0) - s.pressAt[1]) > 5) s.drag = [[mm[0], mm[1]], [mm[0], mm[1]]];
  } else s.hover = nearest(s, mm);
  ctx.requestRender();
}
export function activeUp(ctx: PcbCtx, mm: Pt): void {
  const s = st; if (!s || s.mode !== "pick" || !s.pressed) return; s.pressed = false;
  if (s.drag) { const a = s.drag[0]; s.drag = null; s.connections.forEach((c, i) => { if (cross(a, mm, c.from, c.to)) take(s, i, true); }); }
  else { const h = nearest(s, mm); if (h >= 0) take(s, h, !s.on[h]); }
  ctx.requestRender();
}
/** False: not ours. */
export function activeKey(ctx: PcbCtx, k: string): boolean {
  const s = st; if (!s) return false;
  if (k === "Enter") { if (s.mode === "follow" ? pathOf(s).length : s.on.some(Boolean)) finish(ctx); return true; }
  if (k === "Backspace" || k === "Delete") {
    if (s.mode === "follow") { if (s.corners.length) s.corners.pop(); s.moved(pathOf(s)); }
    else { while (s.order.length) { const i = s.order.pop()!; if (s.on[i]) { s.on[i] = false; break; } } }
    ctx.requestRender(); return true;
  }
  if (s.mode === "follow" && (k === "," || k === ".")) { s.gap(k === "." ? 1 : -1); return true; }
  return false;
}

export function drawActive(c: CanvasRenderingContext2D, px: number): void {
  const s = st; if (!s || S.modTool !== TOOL) return;
  const css = (name: string, dflt: string) => { try { const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); return v || dflt; } catch { return dflt; } };
  c.save(); c.setLineDash([]); c.lineCap = "round"; c.lineJoin = "round";
  const line = (a: Pt, b: Pt) => { c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke(); };
  let text = "";
  if (s.mode === "pick") {
    let n = 0;
    s.connections.forEach((k, i) => {
      if (s.on[i]) { n++; c.globalAlpha = 0.95; c.strokeStyle = css("--blue", "#4c8dff"); c.lineWidth = 3 * px; line(k.from, k.to); }
      else if (i === s.hover) { c.globalAlpha = 0.6; c.strokeStyle = css("--ink", "#ffffff"); c.lineWidth = 3 * px; line(k.from, k.to); }
    });
    if (s.drag) { c.globalAlpha = 0.95; c.strokeStyle = "#ffcc33"; c.lineWidth = 1.5 * px; line(s.drag[0], s.drag[1]); }
    text = `Click the connections to route, or drag a line across them (${n} picked). Double-click or Enter routes them`;
  } else {
    for (const i of s.planned) {
      if (i.kind === "via") { drawViaPreview(c, [i.x || 0, i.y || 0], i.size || 0.5, i.drill || 0.2, px, 0.8); continue; }
      c.globalAlpha = 0.8; c.strokeStyle = previewColor(i.layer || "F.Cu", i.netName); c.lineWidth = i.width || 0.2; line([i.x1 || 0, i.y1 || 0], [i.x2 || 0, i.y2 || 0]);
    }
    const p = pathOf(s);
    if (p.length >= 2) { c.globalAlpha = 0.6; c.strokeStyle = css("--blue", "#4c8dff"); c.lineWidth = px; c.beginPath(); c.moveTo(p[0]![0], p[0]![1]); for (let i = 1; i < p.length; i++) c.lineTo(p[i]![0], p[i]![1]); c.stroke(); }
    c.globalAlpha = 1; c.fillStyle = css("--blue", "#4c8dff"); for (const q of s.corners) { c.beginPath(); c.arc(q[0], q[1], 3 * px, 0, Math.PI * 2); c.fill(); }
    text = s.note || "Move away from the pads; click to set a corner, double-click or Enter to finish";
  }
  const at = (s.mode === "follow" && s.cur) || (S.hover ? [S.hover.x, S.hover.y] as Pt : null);
  if (at && text) {
    const fs = 12 * px, m = 5 * px; c.globalAlpha = 1; c.font = `${fs}px sans-serif`;
    const w = c.measureText(text).width + 2 * m, h = fs + 2 * m, x = at[0] + 20 * px, y = at[1] - 50 * px;
    c.fillStyle = css("--panel", "#2b2b2b"); c.strokeStyle = css("--line", "#555"); c.lineWidth = px; c.fillRect(x, y, w, h); c.strokeRect(x, y, w, h);
    c.fillStyle = css("--ink", "#e0e0e0"); c.textBaseline = "top"; c.textAlign = "left"; c.fillText(text, x + m, y + m);
  }
  c.restore();
}
