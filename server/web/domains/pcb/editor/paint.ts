// paint.ts — the document pass of the editor's canvas, kept in an offscreen layer.
//
// KiCad's GAL keeps its layers in cached targets and only redraws what changed; the web editor's
// equivalent is one bitmap of the whole document pass (KiCadCanvas.render) that the frame loop
// reuses whenever the document, the display options and the view are unchanged — a hover halo, a
// tool preview, the field selection or the crosshair only blit it and draw themselves on top.
//
//  · pan: the layer is shifted by the (whole device-pixel) offset and only the strips that came into
//    view are rendered (render's `region` option: same transform, same pixels, culled to the strip);
//    a full render follows once the view has rested, so the picture at rest is always a full pass;
//  · zoom animation: on a document whose pass is slow, the frames of a wheel zoom are drawn from zoom
//    levels — the document rendered at a scale at or above the frame's, over the area the zoom will show —
//    always scaled down, never up, so they stay sharp, and shown as a composited plate under the canvas (no copy); the
//    full pass follows the zoom's last frame by REST_DELAY_MS, rendered at once (a level is supersampled and scaled
//    down: its strokes are a little thinner and lighter than a true pass's, fine for a moving picture, not for one at rest);
//    where a pass costs more than a frame (in Firefox, 70-150 ms with its raster for a big 8-layer board), no level is
//    rendered in a frame — the frame shows the nearest level or the cached pass scaled, sharp again at rest (standIn);
//  · anything else (an explicit requestRender, a document edit, other options, another size) renders
//    the layer in full.
//
// "Unchanged" is checked, not trusted: every item's geometry array (geometry is rebuilt into a new array,
// web/domains/pcb/canvas/geom.ts) and every render option are compared with the ones of the cached pass.
import { GlBoard, record, bandOf, applyRecording, bandCount, type Band } from "./gl-board";

export interface PaintStats {
  full: number; strips: number; blits: number; scaled: number; lastFullMs: number;
  /** zoom frames drawn from a level (scaled down), level renders made for a frame, prefetch chunks rendered in idle time */
  down: number; levels: number; prefetch: number;
  /** zoom frames of those shown as a composited plate (no copy) */
  plates: number;
  /** the largest frame-to-level scale ratio a zoom frame was drawn with (≤ 1: never scaled up) */
  maxDownK: number;
  /** what a full pass was last taken to cost, in ms (costOf), and the raster part of it measured at rest */
  costMs: number; rasterMs: number;
  /** what the last painted frame was: "full" | "strip" | "blit" | "scaled" | "down", and its view */
  last: string; view: KView | null;
}

interface Layer {
  cv: HTMLCanvasElement; ctx: CanvasRenderingContext2D;
  view: KView | null; opts: Record<string, unknown> | null; doc: KDoc | null;
  geoms: unknown[]; ms: number;
}

let layer: Layer | null = null;
let restTimer = 0;
// KiCad's GAL redraws every zoom frame at full resolution, so a wheel zoom stays sharp.  A scaled-up copy of the cached
// pass is only a stand-in for the first frame of a zoom on a slow document when no zoom level covers it (so the wheel
// answers at once); the level for the frames that follow is rendered on the next frame, so the picture never blurs.
const SCALED_MIN_MS = 33;
// A pass slower than this (render plus its raster, or the measured interval of consecutive full-pass frames) makes the
// zoom frames come from zoom levels; a faster one is simply redone every frame.  Half a frame of a 120 Hz display: a pass
// that takes more leaves the frame no room for the overlays, the presence and the browser's own work, and the view lags.
const SLOW_MS = 6;
let wasScaling = false;
// The full pass after a zoom drawn from levels waits this long after the zoom's last frame (itself 110 ms after the last
// wheel notch, gestures.ts), so a notch that comes a little late in a burst goes on from the levels instead of waiting for
// a pass; any longer only keeps the level on screen.
const REST_DELAY_MS = 60;
/**
 * The same for a pass slower than a frame (SCALED_MIN_MS): that pass blocks the page while it runs, so it waits until the
 * zoom has surely stopped — a wheel turned notch by notch, or a touchpad's pause, would otherwise get one between notches.
 */
const SLOW_REST_DELAY_MS = 180;
/** The last zoom frame came from a level and its full pass is due: repaints until then show the level too. */
let restPending = false;
export const stats: PaintStats = { full: 0, strips: 0, blits: 0, scaled: 0, lastFullMs: 0, down: 0, levels: 0, prefetch: 0, plates: 0, maxDownK: 0, costMs: 0, rasterMs: 0, last: "", view: null };
/**
 * Paint tuning the perf probes flip: plate — zoom frames composited from a plate (false: copied into the target);
 * bitmap — complete levels kept as bitmap canvases (false: as the 2D canvases they were rendered in); costFloor — the least
 * a full pass is taken to cost, in ms (a slow machine's pass on a fast one).
 */
export const paintConfig = { plate: true, bitmap: true, costFloor: 0, webgl: webglDefault() };
/**
 * The board drawn with WebGL2 (gl-board.ts) where the browser has it; ?renderer=canvas (or the stored setting
 * "junction.renderer" = "canvas") keeps the canvas-2D passes, ?renderer=webgl asks for WebGL.
 */
function webglDefault(): boolean {
  let q: string | null = null;
  try { q = typeof location !== "undefined" ? new URLSearchParams(location.search).get("renderer") : null; } catch { /* none */ }
  if (!q) try { q = typeof localStorage !== "undefined" ? localStorage.getItem("junction.renderer") : null; } catch { /* none */ }
  return q !== "canvas";
}

function ensureLayer(w: number, h: number): Layer | null {
  if (!layer) {
    const cv = document.createElement("canvas"); const ctx = cv.getContext("2d");
    if (!ctx) return null;
    layer = { cv, ctx, view: null, opts: null, doc: null, geoms: [], ms: 0 };
  }
  if (layer.cv.width !== w || layer.cv.height !== h) { layer.cv.width = w; layer.cv.height = h; layer.view = null; }
  return layer;
}

/** Forget the cached pass (a new document, a theme change …): the next frame renders in full. */
export function invalidateLayer(): void { if (layer) layer.view = null; dropLevels(); glDoc = null; }

function sameSet(a: Set<unknown>, b: Set<unknown>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Set && b instanceof Set) return sameSet(a, b);
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a) if (b.get(k) !== v) return false;
    return true;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b) && Object.getPrototypeOf(a) === Object.prototype && Object.getPrototypeOf(b) === Object.prototype) return sameOpts(a as Record<string, unknown>, b as Record<string, unknown>);
  return false;
}
function sameOpts(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a).filter((k) => a[k] !== undefined), kb = Object.keys(b).filter((k) => b[k] !== undefined);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!sameValue(a[k], b[k])) return false;
  return true;
}
/** A shallow snapshot of the options: Sets / Maps copied, so later in-place changes are seen. */
function snapshot(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o)) {
    const v = o[k];
    out[k] = v instanceof Set ? new Set(v) : v instanceof Map ? new Map(v) : v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype ? snapshot(v as Record<string, unknown>) : v;
  }
  return out;
}
// the items the pass leaves out (opts.skip: what is moving, a peer's drag) are not in it, so their geometry does not count
const skipOf = (opts: Record<string, unknown>): Set<string> | null => { const s = opts.skip as Set<string> | undefined; return s && s.size ? s : null; };
function geomsOf(doc: KDoc, into: unknown[], skip: Set<string> | null): unknown[] {
  into.length = 0;
  for (const it of doc.items.values()) { const x = it as unknown as { id: string; geom: unknown; hiddenGeom?: unknown }; if (skip && skip.has(x.id)) into.push(null, null); else into.push(x.geom, x.hiddenGeom); }
  return into;
}
function sameGeoms(doc: KDoc, prev: unknown[], skip: Set<string> | null): boolean {
  if (prev.length !== doc.items.size * 2) return false;
  let i = 0;
  for (const it of doc.items.values()) {
    const x = it as unknown as { id: string; geom: unknown; hiddenGeom?: unknown };
    if (skip && skip.has(x.id)) { if (prev[i++] !== null || prev[i++] !== null) return false; continue; }
    if (prev[i++] !== x.geom || prev[i++] !== x.hiddenGeom) return false;
  }
  return true;
}
const sameScale = (a: KView, b: KView): boolean => a.ppm === b.ppm && a.zoom === b.zoom && a.x0 === b.x0 && a.y0 === b.y0 && (a.dpr || 1) === (b.dpr || 1);
const whole = (v: number): boolean => Math.abs(v - Math.round(v)) < 1e-6;
/** Device px per mm, and the device px of the document's x = 0 / y = 0 (render's own transform, before a board flip). */
const scaleOf = (v: KView): number => v.ppm * v.zoom * (v.dpr || 1);
const txOf = (v: KView): number => v.panX * (v.dpr || 1) - v.x0 * scaleOf(v);
const tyOf = (v: KView): number => v.panY * (v.dpr || 1) - v.y0 * scaleOf(v);

function backgroundOf(doc: KDoc, opts: Record<string, unknown>): string | false {
  if (opts.background !== undefined) return opts.background as string | false;
  const K = KiCadCanvas as unknown as { SCH: Record<string, string>; PCB_BG?: string };
  return doc.type === "sch" ? K.SCH.bg : (K.PCB_BG || "#001023");
}

function full(l: Layer, doc: KDoc, view: KView, opts: Record<string, unknown>): void {
  KiCadCanvas.render(doc, l.ctx, view, opts as KRenderOpts);
  l.view = Object.assign({}, view); l.opts = snapshot(opts); l.doc = doc; geomsOf(doc, l.geoms, skipOf(opts));
  stats.full++;
}

// ---------------------------------------------------------------- zoom levels
// A level is the document pass rendered at scale `s` (device px per mm, ≥ the frame's) into its own canvas, whose pixel
// p shows the document's x = (p - tx) / s.  A zoom frame at scale s' takes the level with the smallest s ≥ s' that covers
// the whole frame and draws it scaled by s' / s ≤ 1.  Levels are made for a frame that none covers (sized for where the
// zoom is heading), ahead of the zoom in idle time (the next level in its direction), and around the view once it rests
// (one level in, one level out), so a notch of the wheel usually finds its frames ready.
//
// Supersampled and scaled down, a level looks like a true pass (strokes keep their weight within the ratio), while a
// pass scaled up — the old stand-in — blurs.  The frame at rest is always a true full pass.

/** The scale range one level serves: from s / LEVEL_SPAN up to s. */
const LEVEL_SPAN = 1.4;
/** The prefetched levels around a view at rest: one in by REST_SPAN (a wheel notch is 1.24), one out by it from any anchor. */
const REST_SPAN = 1.25;
/** The levels kept, in screens' worth of pixels. */
const LEVEL_BUDGET = 8;
const LEVEL_MARGIN = 8;   // device px around a level's area

export interface ZoomHint { to: number; cx: number; cy: number }
type LevelCanvas = HTMLCanvasElement | OffscreenCanvas;
interface Level {
  /** where the level is rendered; once complete, its pixels move into `el` where an OffscreenCanvas can hand them over */
  cv: LevelCanvas; ctx: CanvasRenderingContext2D;
  /** the complete level as a bitmap canvas: what a frame shows (a plate) or copies */
  el: HTMLCanvasElement | null;
  s: number; tx: number; ty: number; w: number; h: number; dpr: number;
  view: KView;      // the view that renders it
  rows: number;     // device rows rendered from the top (h: complete)
  slice: SliceLog | null;   // its last idle slices
  used: number;
  /** the lowest scale a zoom out about its anchor finds it covering (where the next level out takes over) */
  low: number;
}
let levels: Level[] = [];
let levelKey: { doc: KDoc; opts: Record<string, unknown>; geoms: unknown[] } | null = null;
let queue: Level[] = [];
let idleHandle = 0, prefetchTimer = 0;
let flushCtx: CanvasRenderingContext2D | null = null;
// The cost of a full pass: what render and the blit that rasters it took on this thread (jsMs), and — where the raster
// runs elsewhere (a GPU) — the interval between consecutive zoom frames that were both full passes (frameMs, kept
// until measured again).
let jsMs = 0, frameMs = 0;
// What a full pass really costs where the canvas rasters on a GPU: render's recording (jsMs) plus the raster it waits for,
// measured at rest by reading back one pixel (rasterProbe).  A pass of 3 ms of script can take 15-20 ms on the GPU on a
// 2× display with every layer showing; judged by its script alone, every pan and zoom frame redid it and the view lagged.
let rasterMs = 0, rasterAt = 0;
const costOf = (): number => Math.max(jsMs, frameMs, rasterMs, paintConfig.costFloor);
let probeCtx: CanvasRenderingContext2D | null = null;
/** Time the raster of the layer's last pass: one pixel of it read back waits for everything recorded before it. */
function rasterProbe(l: Layer, recordMs: number): void {
  if (!probeCtx) { const c = document.createElement("canvas"); c.width = 1; c.height = 1; probeCtx = c.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null; }
  if (!probeCtx) return;
  const t = performance.now();
  try { probeCtx.drawImage(l.cv, 0, 0, 1, 1, 0, 0, 1, 1); probeCtx.getImageData(0, 0, 1, 1); } catch { return; }
  const ms = recordMs + performance.now() - t;
  rasterMs = rasterMs ? Math.max(ms, rasterMs * 0.5 + ms * 0.5) : ms; rasterAt = performance.now();
}
let lastPaint = 0, lastWasFull = false;

function dropLevels(): void {
  hidePlate(); restPending = false;
  for (const L of levels) freeLevel(L);
  levels = []; queue = []; levelKey = null;
}
/** Let go of the cached pass and the zoom levels (the document closed): their memory is freed at once. */
export function releaseLayers(): void {
  dropLevels();
  if (layer) { layer.cv.width = 0; layer.cv.height = 0; layer = null; }
}
function levelsValid(doc: KDoc, opts: Record<string, unknown>): boolean {
  return !!levelKey && levelKey.doc === doc && sameOpts(opts, levelKey.opts) && sameGeoms(doc, levelKey.geoms, skipOf(opts));
}
function keyLevels(doc: KDoc, opts: Record<string, unknown>): void {
  if (levelKey) return;
  levelKey = { doc, opts: snapshot(opts), geoms: geomsOf(doc, [], skipOf(opts)) };
}

/** Where level L lands on a frame of `view`: the scale factor and the offset of its pixel 0, 0. */
function placement(L: Level, view: KView): { k: number; ox: number; oy: number } {
  const k = scaleOf(view) / L.s;
  return { k, ox: txOf(view) - k * L.tx, oy: tyOf(view) - k * L.ty };
}
function covers(L: Level, view: KView, W: number, H: number): boolean {
  const s = scaleOf(view);
  if (L.dpr !== (view.dpr || 1) || L.s < s * (1 - 1e-9) || L.s > s * LEVEL_SPAN * 1.02) return false;
  const { k, ox, oy } = placement(L, view), e = 0.01;
  return ox <= e && oy <= e && ox + k * L.w >= W - e && oy + k * L.h >= H - e;
}
function findLevel(view: KView, W: number, H: number, complete: boolean): Level | null {
  let best: Level | null = null;
  for (const L of levels) if ((!complete || L.rows >= L.h) && covers(L, view, W, H) && (!best || L.s < best.s || (L.s === best.s && L.rows > best.rows))) best = L;
  return best;
}

/**
 * A level at scale S (≥ the frame's s) over the frame-pixel rect [x0, x1] × [y0, y1] of `view` (its area at scale s).
 * Not rendered yet (rows 0).
 */
function newLevel(view: KView, S: number, x0: number, y0: number, x1: number, y1: number, low: number): Level | null {
  const dpr = view.dpr || 1, s = scaleOf(view), r = S / s, M = LEVEL_MARGIN;
  const w = Math.ceil((x1 - x0) * r) + 2 * M, h = Math.ceil((y1 - y0) * r) + 2 * M;
  if (w <= 0 || h <= 0 || w > 16000 || h > 16000) return null;
  // the level's own pixel M, M shows frame pixel x0, y0: frame = k·p + (tx_f − k·tx_L) with k = s / S
  const tx = M + (txOf(view) - x0) * r, ty = M + (tyOf(view) - y0) * r;
  const lv: KView = Object.assign({}, view, { zoom: S / (view.ppm * dpr), panX: (tx + view.x0 * S) / dpr, panY: (ty + view.y0 * S) / dpr });
  // an OffscreenCanvas where there is one, so the finished level can become a bitmap (sealLevel)
  let cv: LevelCanvas;
  if (paintConfig.bitmap && typeof OffscreenCanvas !== "undefined") cv = new OffscreenCanvas(w, h);
  else { cv = document.createElement("canvas"); cv.width = w; cv.height = h; }
  const ctx = cv.getContext("2d") as CanvasRenderingContext2D | null; if (!ctx) return null;
  const L: Level = { cv, ctx, el: null, s: S, tx, ty, w, h, dpr, view: lv, rows: 0, slice: null, used: performance.now(), low };
  levels.push(L);
  // keep the budget: the least recently used complete levels go first
  const budget = LEVEL_BUDGET * Math.max(1, (layer ? layer.cv.width * layer.cv.height : w * h));
  let total = 0; for (const x of levels) total += x.w * x.h;
  const byAge = levels.filter((x) => x !== L).sort((a, b) => a.used - b.used);
  for (const x of byAge) {
    if (total <= budget) break;
    total -= x.w * x.h; freeLevel(x);
    levels = levels.filter((y) => y !== x); queue = queue.filter((y) => y !== x);
  }
  return L;
}

/** Render what is left of level L (all of it, or the band of rows up to `upTo`), and push it through the raster. */
function renderLevel(L: Level, doc: KDoc, opts: Record<string, unknown>, upTo = L.h): void {
  if (L.rows >= upTo) return;
  const y0 = L.rows, y1 = Math.min(L.h, upTo);
  if (y0 === 0 && y1 === L.h) KiCadCanvas.render(doc, L.ctx, L.view, opts as KRenderOpts);
  else KiCadCanvas.render(doc, L.ctx, L.view, Object.assign({}, opts, { region: [0, y0, L.w, y1] }) as KRenderOpts);
  L.rows = y1;
  if (L.rows >= L.h && sealLevel(L)) return;
  // a canvas records its drawing and rasters it when it is first read: read one pixel's worth now, so the raster
  // happens in this slice of time and not in the frame that first shows the level
  if (!flushCtx) { const c = document.createElement("canvas"); c.width = 1; c.height = 1; flushCtx = c.getContext("2d"); }
  if (flushCtx) flushCtx.drawImage(L.cv, 0, 0, 1, 1, 0, 0, 1, 1);
}

/**
 * A complete level's pixels handed over (no copy) from its OffscreenCanvas to a bitmap canvas.  The compositor moves a
 * bitmap canvas under a CSS transform as it is, where a 2D canvas is re-sent to it on every frame that moves it (on a
 * CPU raster that is a copy of the whole level per frame).
 */
function sealLevel(L: Level): boolean {
  const oc = L.cv as OffscreenCanvas;
  if (typeof oc.transferToImageBitmap !== "function") return false;
  const el = document.createElement("canvas"); el.width = L.w; el.height = L.h;
  const bc = el.getContext("bitmaprenderer");
  if (!bc) return false;
  bc.transferFromImageBitmap(oc.transferToImageBitmap());
  oc.width = 1; oc.height = 1;   // the transfer left it a blank buffer of the level's size
  L.el = el;
  return true;
}
const levelImage = (L: Level): CanvasImageSource => (L.el || L.cv) as CanvasImageSource;
function freeLevel(L: Level): void {
  if (plate && plate === L.el) hidePlate();
  if (plate && plate === L.cv) hidePlate();
  try { L.cv.width = 0; L.cv.height = 0; } catch { /* an OffscreenCanvas that will not shrink is freed with the level */ }
  if (L.el) { const bc = L.el.getContext("bitmaprenderer"); if (bc) bc.transferFromImageBitmap(null); L.el.width = 0; L.el.height = 0; L.el = null; }
}

/**
 * The level a zoom frame with nothing ready renders now, in the frame: up to where the zoom is heading, and at least a
 * wheel notch (REST_SPAN) on, at most a span.  Its pixels grow with the square of that reach, and they are what this frame
 * waits for; the level after it is prefetched in idle time (prefetchAhead).
 */
function levelFor(view: KView, hint: ZoomHint, W: number, H: number): Level | null {
  const dpr = view.dpr || 1, s = scaleOf(view), sT = view.ppm * hint.to * dpr;
  if (sT > s) return newLevel(view, s * Math.min(LEVEL_SPAN, Math.max(REST_SPAN, sT / s)), 0, 0, W, H, s);   // zooming in: the view now holds every later one
  // zooming out (or holding): this scale, over the view the zoom shows at s / r about its anchor
  const r = Math.min(LEVEL_SPAN, Math.max(REST_SPAN, s / sT)), ax = hint.cx * dpr, ay = hint.cy * dpr;
  return newLevel(view, s, ax - ax * r, ay - ay * r, ax + (W - ax) * r, ay + (H - ay) * r, s / r);
}

/** Queue the level after L in the zoom's direction, to be rendered in idle time while the frames come from L. */
function prefetchAhead(L: Level, view: KView, hint: ZoomHint, W: number, H: number): void {
  const dpr = view.dpr || 1, s = scaleOf(view), sT = view.ppm * hint.to * dpr;
  if (Math.abs(sT / s - 1) < 1e-3) return;
  const ax = hint.cx * dpr, ay = hint.cy * dpr;
  // in: the next level starts where L ends (the view at scale L.s is the frame's shrunk about the anchor) and goes up a
  // span; out: it serves from L's lowest scale down a span (the view there is the frame's grown about the anchor)
  const S = sT > s ? L.s * LEVEL_SPAN : L.low, r = sT > s ? s / L.s : s / (S / LEVEL_SPAN);
  if (levels.some((x) => x.dpr === dpr && Math.abs(x.s / S - 1) < 0.05)) return;
  const x0 = ax - ax * r, x1 = ax + (W - ax) * r, y0 = ay - ay * r, y1 = ay + (H - ay) * r;
  const N = newLevel(view, S, x0, y0, x1, y1, sT > s ? L.s : S / LEVEL_SPAN);
  if (N) { queue.push(N); scheduleIdle(); }
}

/** After a pass at rest: one level in and one out around the view, rendered in idle time. */
function prefetchRest(view: KView, W: number, H: number): void {
  const s = scaleOf(view), dpr = view.dpr || 1;
  const want: [number, number, number, number, number, number][] = [
    [s * REST_SPAN, 0, 0, W, H, s],                                                                    // in, from any anchor
    [s, W * (1 - REST_SPAN), H * (1 - REST_SPAN), W * REST_SPAN, H * REST_SPAN, s / REST_SPAN],         // out, from any anchor
  ];
  for (const [S, x0, y0, x1, y1, low] of want) {
    // already there (a level of the zoom that just ended)?
    const have = levels.some((L) => L.dpr === dpr && L.s >= S * 0.999 && L.s <= S * 1.1 && (S > s ? coversShrunk(L, view, W, H) : coversGrown(L, view, REST_SPAN, W, H)));
    if (have) continue;
    const N = newLevel(view, S, x0, y0, x1, y1, low);
    if (N) queue.push(N);
  }
  if (queue.length) scheduleIdle();
}
/** L covers the frame view as it is (the rect every zoom-in from here stays within). */
function coversShrunk(L: Level, view: KView, W: number, H: number): boolean {
  const k = scaleOf(view) / L.s, ox = txOf(view) - k * L.tx, oy = tyOf(view) - k * L.ty;
  return ox <= 0.01 && oy <= 0.01 && ox + k * L.w >= W - 0.01 && oy + k * L.h >= H - 0.01;
}
/** L covers the frame view grown by r on every side's anchor range ([W(1−r), W·r]). */
function coversGrown(L: Level, view: KView, r: number, W: number, H: number): boolean {
  const k = scaleOf(view) / L.s, ox = txOf(view) - k * L.tx, oy = tyOf(view) - k * L.ty;
  return ox <= W * (1 - r) + 0.01 && oy <= H * (1 - r) + 0.01 && ox + k * L.w >= W * r - 0.01 && oy + k * L.h >= H * r - 0.01;
}

type IdleDeadline = { timeRemaining(): number; didTimeout?: boolean };
type IdleFn = (cb: (d: IdleDeadline) => void, o?: { timeout: number }) => number;
function scheduleIdle(): void {
  if (idleHandle) return;
  const ric = (window as unknown as { requestIdleCallback?: IdleFn }).requestIdleCallback;
  const run = (d?: IdleDeadline): void => { idleHandle = 0; idleStep(d || null); };
  idleHandle = ric ? ric(run, { timeout: 200 }) : window.setTimeout(run, 20);
}

// Idle work comes in slices sized to fit the idle period (at most SLICE_MAX_MS), from the measured cost of a device pixel
// of the pass (render plus raster), so a wheel notch or a pointer move that arrives meanwhile waits for one short slice.
const SLICE_MIN_MS = 6, SLICE_MAX_MS = 16;
let pxMs = 0;   // ms per device pixel of a pass slice, smoothed
const sliceBudget = (d: IdleDeadline | null): number => Math.max(SLICE_MIN_MS, Math.min(SLICE_MAX_MS, d && !d.didTimeout ? d.timeRemaining() - 1 : SLICE_MIN_MS));
/** A target's last idle slices: rows and ms of the last one and the one before. */
interface SliceLog { rows: number; ms: number; prev: { rows: number; ms: number } | null }
function logSlice(log: SliceLog | null, rows: number, ms: number): SliceLog { return { rows, ms, prev: log ? { rows: log.rows, ms: log.ms } : null }; }
/**
 * Rows of a w-px-wide target that one slice of `ms` renders.  A slice costs render's fixed cost per call plus a cost per
 * row: both are read off the target's last two slices; with one slice its rows are scaled by how far its time was from
 * the budget; with none, the smoothed cost of a pixel decides.  Where the fixed cost is most of the budget, a slice is made
 * about twice the fixed cost, so the band is never mostly overhead.
 */
function sliceRows(w: number, ms: number, log: SliceLog | null): number {
  const MIN = 16;
  if (log && log.rows > 0 && log.ms > 0) {
    // a slice that ran over (denser content than the rows above it): cut back in proportion at once, without a fit — a
    // fit across that change of density only overshoots again (Firefox, whose slices wait for their raster, ran 50-140 ms)
    if (log.ms > ms * 1.25) return Math.max(MIN, Math.round(log.rows * (ms / log.ms) * 0.8));
    const cap = Math.ceil(log.rows * 1.25);   // content is not even down a level: grow a band step by step
    if (log.prev && log.prev.rows !== log.rows) {
      const per = Math.max((log.ms - log.prev.ms) / (log.rows - log.prev.rows), 0.1 * log.ms / log.rows), fixed = Math.max(0, log.ms - per * log.rows);
      return Math.round(Math.min(cap, Math.max(MIN, (ms - fixed) / per, fixed / per)));
    }
    // one slice to go by: scaled to the budget, and never the same rows again, so the next fit has two points
    let n = Math.round(Math.min(cap, Math.max(MIN, log.rows * Math.min(2, Math.max(0.5, ms / log.ms)))));
    if (n === log.rows) n = n > MIN ? Math.max(MIN, Math.round(n * 0.75)) : Math.round(n * 1.5);
    return n;
  }
  // a level's first slice: from the smoothed cost of a pixel, at most 64 rows (its rows may be far denser than the average)
  const per = (pxMs > 0 ? pxMs : (layer && layer.cv.width ? costOf() / (layer.cv.width * layer.cv.height) : 0)) * w;
  return per > 0 ? Math.min(64, Math.max(MIN, Math.floor(ms / per))) : 64;
}
function notePxMs(ms: number, px: number): void { if (px > 0) { const v = ms / px; pxMs = pxMs ? pxMs * 0.6 + v * 0.4 : v; } }

/** Idle work: one slice of the oldest queued level. */
function idleStep(d: IdleDeadline | null): void {
  const budget = sliceBudget(d);
  queue = queue.filter((L) => levels.indexOf(L) >= 0 && L.rows < L.h);
  const L = queue[0];
  if (!L || !levelKey) return;
  const t = performance.now(), r0 = L.rows;
  renderLevel(L, levelKey.doc, levelKey.opts, L.rows + sliceRows(L.w, budget, L.slice));
  const dt = performance.now() - t; L.slice = logSlice(L.slice, L.rows - r0, dt);
  notePxMs(dt, (L.rows - r0) * L.w);
  stats.prefetch++;
  if (L.rows >= L.h) queue.shift();
  if (queue.length) scheduleIdle();
}

// A zoom frame shows its level as a plate: the level's own canvas, placed under the (cleared) target canvas with a CSS
// transform, so the compositor scales it — on the GPU where there is one, and off the main thread where there is not —
// instead of a scaled copy into the target on every frame.  The overlays the frame draws next land on the cleared target,
// over the plate, as they would over the copy.  The plate goes as soon as a frame draws the document into the target.
let plate: HTMLCanvasElement | null = null;
function hidePlate(): void {
  hideGlLayers();
  if (!plate) return;
  if (plate.parentNode) plate.parentNode.removeChild(plate);
  plate = null;
}
/** Frames painted while this is set copy their level into the target instead of showing a plate (settledFrame). */
let plateHeld = false;
/**
 * Run `paint` (a frame of the editor) with the document drawn into the target canvas itself, never shown as a plate under
 * a cleared canvas: for a reader of the canvas's pixels (an export of the view).
 */
export function settledFrame(paint: () => void): void {
  plateHeld = true;
  try { paint(); } finally { plateHeld = false; }
}
/** `bg`: the plate does not cover the whole frame; the rest of it is filled with the background over it. */
function showPlate(target: CanvasRenderingContext2D, L: Level, k: number, ox: number, oy: number, bg?: string | false): boolean {
  const cv = target.canvas as HTMLCanvasElement, parent = cv.parentNode;
  if (!paintConfig.plate || !parent || typeof cv.getBoundingClientRect !== "function") return false;
  const pl = (L.el || L.cv) as HTMLCanvasElement;
  if (!pl.style) return false;   // an OffscreenCanvas not sealed
  const st = pl.style, dpr = L.dpr;
  if (plate !== pl) {
    hidePlate();
    st.position = "absolute"; st.left = "0"; st.top = "0"; st.margin = "0"; st.transformOrigin = "0 0"; st.pointerEvents = "none"; st.willChange = "transform";
    parent.insertBefore(pl, cv);
    plate = pl;
  }
  const wc = L.w / dpr + "px", hc = L.h / dpr + "px";
  if (st.width !== wc) st.width = wc;
  if (st.height !== hc) st.height = hc;
  st.transform = `translate(${ox / dpr}px, ${oy / dpr}px) scale(${k})`;
  target.save(); target.setTransform(1, 0, 0, 1, 0, 0);
  if (bg) {
    target.globalAlpha = 1; target.globalCompositeOperation = "copy"; target.fillStyle = bg; target.fillRect(0, 0, cv.width, cv.height);
    const x0 = Math.ceil(Math.max(0, ox)), y0 = Math.ceil(Math.max(0, oy)), x1 = Math.floor(Math.min(cv.width, ox + k * L.w)), y1 = Math.floor(Math.min(cv.height, oy + k * L.h));
    if (x1 > x0 && y1 > y0) target.clearRect(x0, y0, x1 - x0, y1 - y0);
  } else target.clearRect(0, 0, cv.width, cv.height);
  target.restore();
  return true;
}

function blitLevel(target: CanvasRenderingContext2D, L: Level, view: KView): void {
  const { k, ox, oy } = placement(L, view);
  L.used = performance.now();
  stats.down++; stats.maxDownK = Math.max(stats.maxDownK, k); stats.last = "down";
  if (!plateHeld && showPlate(target, L, k, ox, oy)) { stats.plates++; return; }
  hidePlate();
  copyLevel(target, L, k, ox, oy);
}
/**
 * A zoom frame of a slow document with no level ready for it: the nearest picture there is — a complete level or the cached
 * pass — scaled to the frame, up as well as down (a moving picture; the frame at rest is a full pass).  One that covers the
 * whole frame is preferred, then the one closest in scale; a complete level is shown as a plate (the background over what
 * it leaves bare), the cached pass is copied.  Answers the scale it is drawn at (> 1: blown up), 0 when there is nothing.
 */
function standIn(l: Layer, doc: KDoc, opts: Record<string, unknown>, target: CanvasRenderingContext2D, view: KView, W: number, H: number): number {
  const dpr = view.dpr || 1;
  type Pick = { img: CanvasImageSource; L: Level | null; k: number; ox: number; oy: number; w: number; h: number; cover: number };
  let best: Pick | null = null;
  const consider = (img: CanvasImageSource, L: Level | null, k: number, ox: number, oy: number, w: number, h: number): void => {
    const cw = Math.max(0, Math.min(W, ox + k * w) - Math.max(0, ox)), ch = Math.max(0, Math.min(H, oy + k * h) - Math.max(0, oy));
    const cover = cw * ch / (W * H) > 0.999 ? 1 : cw * ch / (W * H);
    if (cover <= 0) return;
    if (!best || cover > best.cover || (cover === best.cover && Math.abs(Math.log(k)) < Math.abs(Math.log(best.k)))) best = { img, L, k, ox, oy, w, h, cover };
  };
  for (const L of levels) if (L.rows >= L.h && L.dpr === dpr) { const p = placement(L, view); consider(levelImage(L), L, p.k, p.ox, p.oy, L.w, L.h); }
  const lv = l.view;
  // the cached pass, where it shows this document as it is, about the same document origin
  if (lv && (lv.dpr || 1) === dpr && view.ppm === lv.ppm && view.x0 === lv.x0 && view.y0 === lv.y0 && l.doc === doc && l.opts && sameOpts(opts, l.opts) && sameGeoms(doc, l.geoms, skipOf(opts))) {
    const k = view.zoom / lv.zoom;
    consider(l.cv, null, k, view.panX * dpr - lv.panX * dpr * k, view.panY * dpr - lv.panY * dpr * k, l.cv.width, l.cv.height);
  }
  const b = best as Pick | null;
  if (!b) return 0;
  stats.scaled++; stats.last = "scaled";
  if (b.L) b.L.used = performance.now();
  // a level as a plate even where it leaves part of the frame bare: in Firefox a copy of one into the canvas takes 35-45 ms
  const bg = backgroundOf(doc, opts);
  if (b.L && (b.cover === 1 || bg) && !plateHeld && showPlate(target, b.L, b.k, b.ox, b.oy, b.cover === 1 ? false : bg)) { stats.plates++; return b.k; }
  hidePlate();
  target.save(); target.setTransform(1, 0, 0, 1, 0, 0); target.globalAlpha = 1; target.globalCompositeOperation = "source-over";
  if (bg) { target.fillStyle = bg; target.fillRect(0, 0, W, H); } else target.clearRect(0, 0, W, H);
  target.imageSmoothingEnabled = true; target.imageSmoothingQuality = "low";
  target.drawImage(b.img, b.ox, b.oy, b.w * b.k, b.h * b.k);
  target.restore();
  return b.k;
}

/** Level L drawn into the target, scaled down to the frame of `view`. */
function copyLevel(target: CanvasRenderingContext2D, L: Level, k: number, ox: number, oy: number): void {
  target.save(); target.setTransform(1, 0, 0, 1, 0, 0); target.globalAlpha = 1; target.globalCompositeOperation = "copy";
  // bilinear: a level is never more than LEVEL_SPAN above the frame, so every source pixel is sampled (mipmaps would
  // only soften it), and it is the cheapest filter where the canvas rasters on the CPU
  target.imageSmoothingEnabled = true; target.imageSmoothingQuality = "low";
  target.drawImage(levelImage(L), ox, oy, L.w * k, L.h * k);
  target.restore();
}

/**
 * Paint the document pass for `view` onto `target` (which is then ready for the overlays).  `forceIn` renders
 * in full (true: anything may have changed; "rest": only the view did, and the zoom levels are kept), or marks the last
 * frame of a wheel zoom ("zoomEnd"); `zoom` (a zoom animation in flight: its target zoom and anchor) lets a slow
 * document draw this frame from a zoom level.
 * A frame that is a stand-in (scaled, or shifted with strips) calls `onRest` once the motion has stopped,
 * for the full pass.
 */
export function paintDocument(doc: KDoc, target: CanvasRenderingContext2D, view: KView, opts: Record<string, unknown>, forceIn: boolean | "rest" | "zoomEnd", zoom: ZoomHint | null, onRest: () => void): void {
  const W = target.canvas.width, H = target.canvas.height;
  stats.view = view;
  if (paintGl(doc, target, view, opts, forceIn, zoom, onRest)) return;
  const now = performance.now(), sincePaint = now - lastPaint; lastPaint = now;
  const l = ensureLayer(W, H);
  if (!l) { hidePlate(); KiCadCanvas.render(doc, target, view, opts as KRenderOpts); wasScaling = !!zoom; return; }
  // the cost of a pass: what render and its raster took, or — where the raster runs elsewhere (a GPU) — the interval
  // between two frames that were both full passes
  if (lastWasFull && zoom && sincePaint < 250) frameMs = frameMs ? (frameMs + sincePaint - 2) / 2 : sincePaint - 2;
  const costMs = costOf(); stats.costMs = costMs; stats.rasterMs = rasterMs;
  lastWasFull = false;
  // "zoomEnd": the last frame of a wheel zoom, drawn from a level when one is ready, with the full pass REST_DELAY_MS later;
  // "rest": that full pass, or another one of an unchanged document (a pan's), which keeps the levels; any other forced
  // pass may show a changed document and drops them
  const zoomEnd = forceIn === "zoomEnd", force = zoomEnd ? false : forceIn;
  if (force && force !== "rest") dropLevels();
  if (zoom || force) restPending = false;
  const lv = l.view;
  // (walks every item: asked only where it matters)
  const isReusable = (): boolean => !force && !!lv && l.doc === doc && !!l.opts && sameOpts(opts, l.opts) && sameGeoms(doc, l.geoms, skipOf(opts));
  let stand = false;
  if ((zoom || zoomEnd || restPending) && !force && costMs > SLOW_MS && (!lv || !sameScale(view, lv))) {
    // a zoom frame on a slow document: drawn from a zoom level
    if (levelKey && !levelsValid(doc, opts)) dropLevels();
    keyLevels(doc, opts);
    // a pass too slow for a frame (Firefox, where a pass of a big 8-layer board takes 70-150 ms with its raster): rendering
    // a level in the frame would stall every notch for one or two passes, so the frame shows the nearest picture it has,
    // scaled; a level is made for the zoom as it goes only once that picture is blown up past twice its resolution (the
    // raster of levels the zoom soon outruns delays the frames that show it)
    const slow = costMs > SCALED_MIN_MS;
    let L = findLevel(view, W, H, true) || (slow ? null : findLevel(view, W, H, false));
    const kIn = !L && slow ? standIn(l, doc, opts, target, view, W, H) : 0;
    if (kIn) {
      // a picture blown up past twice its resolution: one level for this view, rendered in idle time
      if (zoom && kIn > 2 && !queue.length) { const N = levelFor(view, zoom, W, H); if (N) { queue.push(N); scheduleIdle(); stats.levels++; } }
      wasScaling = true;
      if (zoomEnd) { restPending = true; scheduleRest(() => { restPending = false; onRest(); }, SLOW_REST_DELAY_MS); }
      else if (zoom) { if (restTimer) { clearTimeout(restTimer); restTimer = 0; } }
      return;
    }
    if (!L && zoom) { L = levelFor(view, zoom, W, H); if (L) stats.levels++; }
    if (L) {
      if (L.rows < L.h) { renderLevel(L, doc, opts); queue = queue.filter((x) => x !== L); }
      blitLevel(target, L, view);
      if (zoom && !slow) prefetchAhead(L, view, zoom, W, H);
      wasScaling = true;   // a notch during the delay goes on from the levels, without a scaled frame
      if (zoomEnd) { restPending = true; scheduleRest(() => { restPending = false; onRest(); }, slow ? SLOW_REST_DELAY_MS : REST_DELAY_MS); }
      else if (zoom) { if (restTimer) { clearTimeout(restTimer); restTimer = 0; } }
      return;
    }
  }
  if (lv && sameScale(view, lv) && isReusable()) {
    const dpr = view.dpr || 1, dx = (view.panX - lv.panX) * dpr, dy = (view.panY - lv.panY) * dpr;
    if (dx === 0 && dy === 0) {
      // the first showing of a banded rest pass is that full pass's frame
      stats.blits++; stats.last = "blit";
    }
    else if (costOf() > 6 && (Math.round(dx) !== 0 || Math.round(dy) !== 0) && Math.abs(dx) < W * 0.75 && Math.abs(dy) < H * 0.75) {   // a cheap pass is simply redone
      // shift what is already drawn by whole device pixels and render only the strips that came into view; a fractional
      // pan (a touchpad's) shifts by the nearest pixel, and the layer keeps the view it really shows (within half a device
      // pixel of the frame's, so the error never adds up), until the full pass at rest
      const ix = Math.round(dx), iy = Math.round(dy), c = l.ctx;
      if (!whole(dx) || !whole(dy)) view = Object.assign({}, view, { panX: lv.panX + ix / dpr, panY: lv.panY + iy / dpr });
      c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = 1; c.globalCompositeOperation = "copy"; c.drawImage(l.cv, ix, iy); c.restore();
      const regions: number[][] = [];
      if (ix > 0) regions.push([0, 0, ix, H]); else if (ix < 0) regions.push([W + ix, 0, W, H]);
      if (iy > 0) regions.push([0, 0, W, iy]); else if (iy < 0) regions.push([0, H + iy, W, H]);
      for (const region of regions) KiCadCanvas.render(doc, c, view, Object.assign({}, opts, { region }) as KRenderOpts);
      l.view = Object.assign({}, view);
      stats.strips++; stats.last = "strip"; stand = true;
    } else { fullAndBlit(l, doc, view, opts, target, now, !!force); return finishFull(doc, view, opts, zoom, W, H); }
  } else { fullAndBlit(l, doc, view, opts, target, now, !!force); return finishFull(doc, view, opts, zoom, W, H); }
  wasScaling = !!zoom;
  hidePlate(); target.save(); target.setTransform(1, 0, 0, 1, 0, 0); target.globalAlpha = 1; target.globalCompositeOperation = "copy";
  target.drawImage(l.cv, 0, 0); target.restore();
  if (stand) scheduleRest(() => { invalidateLayerOnly(); onRest(); }, 160);
}

// ---------------------------------------------------------------- WebGL
let glb: GlBoard | null | undefined;   // undefined: not tried yet
let glDoc: KDoc | null = null, glRest: Record<string, unknown> | null = null, glUnported: string | null = null;
/** each item's geometry as last recorded (a new array: the item changed) */
const glGeoms = new Map<string, [unknown, unknown]>();
/** the options that change only some items' look, and what no one item draws, as last recorded */
let glLive: Record<string, Set<string>> = {}, glGlobal: Record<string, unknown> = {};
export const glStats = { on: false, bands: 0, records: 0, updates: 0, updated: 0, updateMs: 0, updRender: 0, updRecord: 0, paintMs: 0, sentKB: 0, busy: 0, recordMs: 0, renderMs: 0, fillMs: 0, drawMs: 0, frames: 0, instances: 0, unported: null as string | null, why: "" };
/** Options that change only some items' look: a change records those items again. */
const GL_ITEM_KEYS = ["selected", "brightened", "skip", "highlight"];
/** What no one item draws (the ratsnest, the markers): a change records that again. */
const GL_GLOBAL_KEYS = ["ratsnest", "ratsnestNets", "liveRatsnest", "markers"];
/** More items changed than this: the board is recorded whole. */
const GL_ITEMS_MAX = 600;
const NO_IDS = new Set<string>();

/** The WebGL board, made the first time it is asked for; null where WebGL2 is not there or its context is lost. */
function glBoard(): GlBoard | null {
  if (!paintConfig.webgl || typeof document === "undefined") return null;
  if (glb === undefined) { try { glb = new GlBoard(); if (!glb.gl) { glb = null; glStats.why = "no WebGL2"; } } catch { glb = null; glStats.why = "no WebGL2"; } }
  if (glb && !glb.ok) { glStats.why = "context lost"; return null; }
  return glb;
}

/**
 * A frame of a board drawn with WebGL: the painter draws the background and grid (what depends on the view), the GPU
 * the board over them from the recording for this scale.  false: the frame is the canvas-2D passes' (no WebGL, a lost
 * context, or a board the recording cannot show).
 */
/** Two changes closer than this: the second and those after it are drawn by the canvas path until they stop. */
const GL_BUSY_MS = 400;
let glChangedAt = -Infinity, busyTimer = 0;
let glUnder: CanvasRenderingContext2D | null = null, glShown: HTMLCanvasElement[] = [];
function glUnderCtx(W: number, H: number): CanvasRenderingContext2D | null {
  if (!glUnder) glUnder = document.createElement("canvas").getContext("2d");
  if (!glUnder) return null;
  const c = glUnder.canvas;
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  return glUnder;
}
function hideGlLayers(): void { for (const el of glShown) if (el.parentNode) el.parentNode.removeChild(el); glShown = []; }
function showGlLayers(cv: HTMLCanvasElement, els: HTMLCanvasElement[], w: number, h: number): void {
  if (glShown.length === els.length && glShown.every((e, i) => e === els[i] && e.parentNode === cv.parentNode)) {
    for (const e of els) { if (e.style.width !== w + "px") e.style.width = w + "px"; if (e.style.height !== h + "px") e.style.height = h + "px"; }
    return;
  }
  hideGlLayers();
  for (const e of els) {
    const st = e.style;
    st.position = "absolute"; st.left = "0"; st.top = "0"; st.margin = "0"; st.pointerEvents = "none"; st.width = w + "px"; st.height = h + "px";
    cv.parentNode!.insertBefore(e, cv);
  }
  glShown = els.slice();
}
/** The options without those a change of which records only part of the board. */
function restOf(o: Record<string, unknown>): Record<string, unknown> {
  const r: Record<string, unknown> = {};
  for (const k of Object.keys(o)) if (GL_ITEM_KEYS.indexOf(k) < 0 && GL_GLOBAL_KEYS.indexOf(k) < 0) r[k] = o[k];
  return r;
}
/** The item ids in `a` and not in `b` or the other way ("footprint#pad" counts as the footprint) into `out`. */
function diffIds(a: unknown, b: Set<string> | undefined, out: Set<string>): void {
  const sa = a instanceof Set ? a as Set<string> : null;
  const id = (k: string) => { const i = typeof k === "string" ? k.indexOf("#") : -1; return i > 0 ? k.slice(0, i) : k; };
  if (sa) for (const k of sa) if (!b || !b.has(k)) out.add(id(k));
  if (b) for (const k of b) if (!sa || !sa.has(k)) out.add(id(k));
}
function liveOf(o: Record<string, unknown>): Record<string, Set<string>> {
  const r: Record<string, Set<string>> = {};
  for (const k of GL_ITEM_KEYS) { const v = o[k]; if (v instanceof Set && v.size) r[k] = new Set(v as Set<string>); }
  return r;
}
function globalOf(o: Record<string, unknown>): Record<string, unknown> {
  const r: Record<string, unknown> = {};
  for (const k of GL_GLOBAL_KEYS) r[k] = o[k];
  return r;
}
function snapGeoms(doc: KDoc): void {
  glGeoms.clear();
  for (const it of doc.items.values()) { const x = it as unknown as { id: string; geom: unknown; hiddenGeom?: unknown }; glGeoms.set(x.id, [x.geom, x.hiddenGeom]); }
}
/** The items whose geometry is new, added or gone since the last recording. */
function changedItems(doc: KDoc, out: Set<string>): void {
  for (const it of doc.items.values()) {
    const x = it as unknown as { id: string; geom: unknown; hiddenGeom?: unknown }, p = glGeoms.get(x.id);
    if (!p || p[0] !== x.geom || p[1] !== x.hiddenGeom) out.add(x.id);
  }
  if (glGeoms.size + out.size > doc.items.size) for (const id of glGeoms.keys()) if (!doc.items.has(id)) out.add(id);
}
function itemOrder(doc: KDoc): Map<string, number> { const m = new Map<string, number>(); let i = 0; for (const id of doc.items.keys()) m.set(id as string, i++); return m; }
// a highlight darkens what it leaves out on the GPU (u_dim), so one that comes or goes records only what it names
const recOpts = (opts: Record<string, unknown>) => Object.assign({}, opts, { grid: 0, gridAxes: false, subgrids: false, background: false, highlightNoDark: true });
/** PCB_RENDER_SETTINGS m_layerColorsDark: what a highlight leaves out, Darkened( 1 − m_highlightFactor ). */
const dimOf = (opts: Record<string, unknown>): number => { const h = opts.highlight as Set<string> | undefined; return h && h.size ? 0.5 : 1; };
const viewAt = (view: KView, s: number): KView => Object.assign({}, view, { zoom: s / (view.ppm * (view.dpr || 1)) });
type Rec = Parameters<typeof record>[4];
const recorder = (): Rec => (KiCadCanvas as unknown as { plot: { PlotRecorder: Rec } }).plot.PlotRecorder;
const renderFn = () => KiCadCanvas.render as unknown as Parameters<typeof record>[3];

/**
 * Bring the recordings up to the document and options.  A change to some items (an edit, an undo, a peer's op, a
 * selection or hover, the start or end of a drag) records those items again into the band in use (the others are
 * dropped); what changes the whole picture (the layers, the colours, a highlight) or many items drops every band.
 * false: what changed cannot be drawn by the GPU path (glUnported).
 */
/** What the painter reads besides the options and the items' geometry: the colour theme, and the net names it writes on tracks. */
let netsKey = "";
function netsOf(doc: KDoc): string {
  let k = "";
  const nets = (doc as unknown as { nets?: Map<unknown, unknown> }).nets;
  if (nets) for (const [id, v] of nets) k += id + ":" + (typeof v === "string" ? v : v && typeof v === "object" ? (v as { name?: string }).name : "") + "|";
  return k;
}
function syncGl(g: GlBoard, doc: KDoc, view: KView, opts: Record<string, unknown>, onRest: () => void, forced: boolean): boolean | "busy" {
  const rest = restOf(opts);
  rest.__theme = (KiCadCanvas as unknown as { boardThemeStamp(): number }).boardThemeStamp();
  // a forced repaint (an edit landed, a setting changed) looks at the net names too
  if (forced || glDoc !== doc) rest.__nets = netsKey = netsOf(doc); else rest.__nets = netsKey;
  let whole = glDoc !== doc || !glRest || !sameOpts(rest, glRest) || !!(opts.drawOrder && (opts.drawOrder as Map<string, unknown>).size);
  const changed = new Set<string>();
  let globals = false;
  if (!whole) {
    changedItems(doc, changed);
    for (const k of GL_ITEM_KEYS) diffIds(opts[k], glLive[k], changed);
    for (const k of GL_GLOBAL_KEYS) if (!sameValue(opts[k], glGlobal[k])) globals = true;
    if (changed.size > GL_ITEMS_MAX) whole = true;
  }
  if (!whole && !changed.size && !globals) return true;
  if (whole) glStats.why = glDoc !== doc ? "document" : !glRest ? "first" : changed.size > GL_ITEMS_MAX ? changed.size + " items" : "option " + (Object.keys(Object.assign({}, rest, glRest)).find((k) => !sameValue(rest[k], glRest![k])) || "?");
  if (!whole) {
    const b = g.bandFor(scaleOf(view)) || g.nearest(scaleOf(view));
    if (b) {
      const t0 = performance.now();
      const rc = record(doc, viewAt(view, b.s), Object.assign(recOpts(opts), { ids: changed }), renderFn(), recorder(), b.atlas);
      if (rc.unported) { glUnported = rc.unported; glStats.unported = rc.unported; g.clear(); return false; }
      if (!b.atlas) b.atlas = rc.atlas;
      g.keepOnly(b);
      changed.add("");
      applyRecording(b, rc, changed, itemOrder(doc));
      snapGeoms(doc); glLive = liveOf(opts); glGlobal = globalOf(opts);
      glStats.updates++; glStats.updated = changed.size - 1; glStats.updateMs = +(performance.now() - t0).toFixed(1); glStats.updRender = +rc.renderMs.toFixed(1); glStats.updRecord = +rc.ms.toFixed(1); glStats.bands = g.bands.length;
      return true;
    }
  }
  // the whole board again: changes one after another of that kind (typing into a highlight) are left to the canvas path
  const now = performance.now(), busy = glDoc === doc && now - glChangedAt < GL_BUSY_MS;
  glChangedAt = now;
  if (busy) {
    glDoc = null; glStats.busy++;
    if (busyTimer) clearTimeout(busyTimer);
    busyTimer = window.setTimeout(() => { busyTimer = 0; onRest(); }, GL_BUSY_MS);
    return "busy";
  }
  g.clear(); glDoc = doc; glRest = snapshot(rest); snapGeoms(doc); glLive = liveOf(opts); glGlobal = globalOf(opts); glUnported = null;
  return true;
}

function paintGl(doc: KDoc, target: CanvasRenderingContext2D, view: KView, opts: Record<string, unknown>, forceIn: boolean | "rest" | "zoomEnd", zoom: ZoomHint | null, onRest: () => void): boolean {
  glStats.on = false;
  if (doc.type !== "pcb") return false;
  const g = glBoard(); if (!g) return false;
  const tp = performance.now();
  if (glUnported && glDoc === doc && glRest && sameOpts(Object.assign(restOf(opts), { __theme: glRest.__theme, __nets: glRest.__nets }), glRest)) return false;
  if (glUnported) { glUnported = null; glDoc = null; }
  const sync = syncGl(g, doc, view, opts, onRest, forceIn === true);
  if (sync !== true) return false;
  const s = scaleOf(view), dpr = view.dpr || 1, W = target.canvas.width, H = target.canvas.height;
  let b: Band | null = g.bandFor(s);
  if (!b && (zoom || forceIn === "zoomEnd")) {
    // a zoom frame: the nearest recording (vector, so sharp), the one for this scale once the view rests
    b = g.nearest(s);
    if (b) { if (restTimer) clearTimeout(restTimer); restTimer = window.setTimeout(() => { restTimer = 0; onRest(); }, SLOW_REST_DELAY_MS); }
  }
  if (!b) {
    const rc = record(doc, view, recOpts(opts), renderFn(), recorder());
    if (rc.unported) { glUnported = rc.unported; glStats.unported = rc.unported; g.clear(); return false; }
    b = bandOf(rc, s, itemOrder(doc));
    g.add(b); glStats.records++; glStats.recordMs = Math.round(rc.ms); glStats.renderMs = Math.round(rc.renderMs); glStats.fillMs = Math.round(rc.fillMs); glStats.bands = g.bands.length; glStats.instances = bandCount(b);
  }
  const t0 = performance.now();
  // the view's own part: background, grid, its axes and the grid items (none of the board's items)
  const under = Object.assign({}, opts, { ids: NO_IDS, frame: false, ratsnest: null, liveRatsnest: null, markers: null, objects: null, selected: null, highlight: null, boardArea: null, zoneFill: false }) as KRenderOpts;
  const cv = target.canvas as HTMLCanvasElement;
  if (!plateHeld && paintConfig.plate && cv.parentNode && cv.style) {
    // shown as layers under the cleared target (the view's part, then the board), composited: a copy of a WebGL canvas
    // into a 2D one reads it back in Firefox (~35 ms a frame for 1700 × 1200)
    const u = glUnderCtx(W, H); if (!u) return false;
    KiCadCanvas.render(doc, u, view, under);
    if (!g.draw(b, W, H, s, txOf(view), tyOf(view), dpr, dimOf(opts))) return false;
    hidePlate(); showGlLayers(cv, [u.canvas, g.canvas], W / dpr, H / dpr);
    target.save(); target.setTransform(1, 0, 0, 1, 0, 0); target.clearRect(0, 0, W, H); target.restore();
  } else {
    KiCadCanvas.render(doc, target, view, under);
    if (!g.draw(b, W, H, s, txOf(view), tyOf(view), dpr, dimOf(opts))) return false;
    hidePlate();
    target.save(); target.setTransform(1, 0, 0, 1, 0, 0); target.globalAlpha = 1; target.globalCompositeOperation = "source-over";
    target.drawImage(g.canvas, 0, 0); target.restore();
  }
  glStats.drawMs = +(performance.now() - t0).toFixed(1); glStats.paintMs = +(performance.now() - tp).toFixed(1); glStats.sentKB = Math.round(g.sentBytes / 1024); glStats.frames++; glStats.on = true;
  stats.last = "gl"; wasScaling = !!zoom;
  return true;
}

function invalidateLayerOnly(): void { if (layer) layer.view = null; }

/** A full pass into the layer and onto the target, timed with its raster (the blit reads the layer). */
function fullAndBlit(l: Layer, doc: KDoc, view: KView, opts: Record<string, unknown>, target: CanvasRenderingContext2D, t0: number, probe = false): void {
  full(l, doc, view, opts);
  hidePlate(); target.save(); target.setTransform(1, 0, 0, 1, 0, 0); target.globalAlpha = 1; target.globalCompositeOperation = "copy";
  target.drawImage(l.cv, 0, 0); target.restore();
  l.ms = performance.now() - t0; stats.lastFullMs = l.ms; stats.last = "full";
  jsMs = Math.max(jsMs * 0.7, l.ms);
  lastWasFull = true;
  // the probe waits for the raster, blocking the page: at most 2 % of the time (Firefox waits 100-150 ms for this board)
  if (probe && performance.now() - rasterAt > Math.max(1000, rasterMs * 50)) rasterProbe(l, l.ms);
}
function finishFull(doc: KDoc, view: KView, opts: Record<string, unknown>, zoom: ZoomHint | null, W: number, H: number): void {
  wasScaling = !!zoom;
  if (zoom || costOf() <= SLOW_MS) return;
  // at rest on a slow document: the levels a next wheel notch needs, in idle time once the view has stayed a moment
  if (levelKey && !levelsValid(doc, opts)) dropLevels();
  if (prefetchTimer) clearTimeout(prefetchTimer);
  const v = Object.assign({}, view);
  prefetchTimer = window.setTimeout(() => {
    prefetchTimer = 0;
    if (!layer || !layer.view || layer.doc !== doc || !sameScale(layer.view, v) || layer.view.panX !== v.panX || layer.view.panY !== v.panY) return;   // moved on
    if (levelKey && !levelsValid(doc, opts)) dropLevels();
    keyLevels(doc, opts);
    prefetchRest(v, W, H);
  }, 400);
}

function scheduleRest(fn: () => void, ms: number): void {
  if (restTimer) clearTimeout(restTimer);
  restTimer = window.setTimeout(() => { restTimer = 0; fn(); }, ms);
}
