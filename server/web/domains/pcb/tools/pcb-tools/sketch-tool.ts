// pcb-tools/sketch-tool.ts — the gesture behind Route > Sketch Route, Route > Route Bus and Place > Sketch Placement
// (ours): a rough line over the board.  Press and drag draws it freehand and the release ends it; clicks set corners
// one at a time and a double-click or Enter ends it.  Backspace takes the last corner back, Escape leaves.  The line
// is only a gesture: what follows it (tracks, parts) is planned by the board engine (pcbnew/analysis/sketch_route.cpp)
// and committed by the caller.
import type { PcbCtx, Pt } from "./types";
import { bind, lastCtx, S } from "./state";

export interface SketchRequest {
  /** follows the mouse until the line begins */
  prompt: string;
  /** the width of what will follow the line, mm: drawn as a band (a bus's lanes side by side) */
  band?: number;
  /** a line that ends near its start is handed back as a closed loop */
  canClose?: boolean;
  /** the line when it ends (null: Escape) */
  done(pts: Pt[] | null, closed: boolean): void;
}
interface Sketch extends SketchRequest { pts: Pt[]; cur: Pt | null; freehand: boolean; pressed: boolean; pressAt: [number, number] | null; lastDown: number }
let sk: Sketch | null = null;

export const sketching = (): boolean => !!sk && S.modTool === "sketch";
/** Arm the gesture (the tool goes back to Select when it ends). */
export function sketchInteractively(ctx: PcbCtx, req: SketchRequest): void {
  bind(ctx); if (sk) { const old = sk; sk = null; old.done(null, false); }
  ctx.setTool("sketch");
  sk = { ...req, pts: [], cur: null, freehand: false, pressed: false, pressAt: null, lastDown: 0 };
  ctx.requestRender();
}
function finish(ctx: PcbCtx | null, ok: boolean): void {
  const s = sk; if (!s) return; sk = null;
  // the double click that ends the line must not go on to open the properties of what lies under it
  (S as { sketchDoneAt?: number }).sketchDoneAt = typeof performance !== "undefined" ? performance.now() : 0;
  if (ctx) { ctx.setTool("select"); ctx.requestRender(); }
  if (!ok || s.pts.length < 2) { s.done(null, false); return; }
  const a = s.pts[0]!, b = s.pts[s.pts.length - 1]!; let len = 0; for (let i = 1; i < s.pts.length; i++) len += Math.hypot(s.pts[i]![0] - s.pts[i - 1]![0], s.pts[i]![1] - s.pts[i - 1]![1]);
  const closed = !!s.canClose && s.pts.length >= 4 && Math.hypot(a[0] - b[0], a[1] - b[1]) < Math.max(1, 0.08 * len);
  s.done(s.pts.map((p) => [p[0], p[1]] as Pt), closed);
}
/** The band's width once the caller knows it (the engine answers while the line is being drawn). */
export function sketchBand(mm: number): void { if (sk) { sk.band = mm; if (lastCtx) lastCtx.requestRender(); } }
/** Another tool took over (not through finish): the gesture is dropped. */
export function sketchLeave(): void { const s = sk; if (!s) return; sk = null; s.done(null, false); }
export function sketchCancel(ctx: PcbCtx | null): boolean { if (!sk) return false; finish(ctx, false); return true; }

export function sketchDown(ctx: PcbCtx, mm: Pt, ev: { clientX?: number; clientY?: number; timeStamp?: number; detail?: number }, dbl: boolean): void {
  const s = sk; if (!s) return;
  if (dbl && s.pts.length >= 2) { finish(ctx, true); return; }
  s.pressed = true; s.freehand = false; s.pressAt = [ev.clientX || 0, ev.clientY || 0];
  const last = s.pts[s.pts.length - 1];
  if (!last || Math.hypot(last[0] - mm[0], last[1] - mm[1]) > 1e-6) s.pts.push([mm[0], mm[1]]);
  s.cur = [mm[0], mm[1]]; ctx.requestRender();
}
export function sketchMove(ctx: PcbCtx, mm: Pt, ev: { clientX?: number; clientY?: number; buttons?: number } | null): void {
  const s = sk; if (!s) return; s.cur = [mm[0], mm[1]];
  if (s.pressed && ev && ev.buttons === 0) s.pressed = false;   // the release was lost outside the canvas
  if (s.pressed) {
    // past the drag threshold the press is a freehand stroke: every move adds to it
    if (!s.freehand && s.pressAt && Math.hypot((ev && ev.clientX || 0) - s.pressAt[0], (ev && ev.clientY || 0) - s.pressAt[1]) > 5) s.freehand = true;
    if (s.freehand) { const last = s.pts[s.pts.length - 1]!; if (Math.hypot(last[0] - mm[0], last[1] - mm[1]) > 2 * (S.mmPerPx || 0.05)) s.pts.push([mm[0], mm[1]]); }
  }
  ctx.requestRender();
}
export function sketchUp(ctx: PcbCtx, mm: Pt): void {
  const s = sk; if (!s || !s.pressed) return; s.pressed = false;
  if (!s.freehand) return;   // a click: a corner, the line goes on
  const last = s.pts[s.pts.length - 1]!; if (Math.hypot(last[0] - mm[0], last[1] - mm[1]) > 1e-6) s.pts.push([mm[0], mm[1]]);
  finish(ctx, true);
}
/** Enter ends the line, Backspace takes the last corner back.  False: not ours. */
export function sketchKey(ctx: PcbCtx, k: string): boolean {
  const s = sk; if (!s) return false;
  if (k === "Enter") { if (s.pts.length >= 2) finish(ctx, true); return true; }
  if (k === "Backspace" || k === "Delete") { if (s.pts.length) s.pts.pop(); ctx.requestRender(); return true; }
  return false;
}

/** The line so far, the band of what will follow it, and the prompt beside the cursor. */
export function drawSketch(c: CanvasRenderingContext2D, px: number): void {
  const s = sk; if (!s || S.modTool !== "sketch") return;
  const css = (name: string, dflt: string) => { try { const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); return v || dflt; } catch { return dflt; } };
  const pts = s.pts.slice(); if (s.cur && pts.length && !s.freehand) pts.push(s.cur);
  c.save(); c.setLineDash([]); c.lineCap = "round"; c.lineJoin = "round";
  if (pts.length >= 2) {
    const path = () => { c.beginPath(); c.moveTo(pts[0]![0], pts[0]![1]); for (let i = 1; i < pts.length; i++) c.lineTo(pts[i]![0], pts[i]![1]); };
    if (s.band && s.band > 0) { c.globalAlpha = 0.22; c.strokeStyle = css("--blue", "#4c8dff"); c.lineWidth = s.band; path(); c.stroke(); }
    c.globalAlpha = 0.95; c.strokeStyle = css("--blue", "#4c8dff"); c.lineWidth = 1.5 * px; path(); c.stroke();
  }
  if (!s.freehand) { c.globalAlpha = 1; c.fillStyle = css("--blue", "#4c8dff"); for (const p of s.pts) { c.beginPath(); c.arc(p[0], p[1], 3 * px, 0, Math.PI * 2); c.fill(); } }
  const at = s.cur || (S.hover ? [S.hover.x, S.hover.y] as Pt : null);
  if (at) {
    const text = s.pts.length && !s.freehand ? "Click the next corner, double-click or Enter to finish" : s.prompt;
    const fs = 12 * px, m = 5 * px; c.globalAlpha = 1; c.font = `${fs}px sans-serif`;
    const w = c.measureText(text).width + 2 * m, h = fs + 2 * m, x = at[0] + 20 * px, y = at[1] - 50 * px;
    c.fillStyle = css("--panel", "#2b2b2b"); c.strokeStyle = css("--line", "#555"); c.lineWidth = px; c.fillRect(x, y, w, h); c.strokeRect(x, y, w, h);
    c.fillStyle = css("--ink", "#e0e0e0"); c.textBaseline = "top"; c.textAlign = "left"; c.fillText(text, x + m, y + m);
  }
  c.restore();
}
