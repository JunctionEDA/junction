// gl-board: the board drawn with WebGL2, after KiCad's OpenGL GAL (common/gal/opengl): the geometry goes to the GPU once
// and a pan or zoom only changes a uniform.
//
// The picture is the canvas-2D painter's (render.ts): its pass is recorded by the plot recorder (plot-rec.ts), which turns
// every stroke and fill into polylines and polygons in millimetres, and those become one instance buffer:
//   - a segment of a polyline is a quad around it, and its fragment shader draws the capsule (round cap / join), or the
//     butt or square end of the polyline, antialiased by distance as KiCad's kicad_frag.glsl draws its lines;
//   - a fill is triangulated (convex: a fan; otherwise Clipper2's union under the fill rule, then its triangulation).
// The whole board is one draw call, in the painter's order, onto a multisampled canvas (the fills' edges).
//
// What the painter draws depends on the zoom (which text and net names show, the one-pixel hairlines' width in mm), so
// a recording serves a band of scales around the one it was made at (BAND), and others are recorded as the view rests
// there.  Hairlines keep their pixel width at any scale (KiCad's u_minLinePixelWidth).  The background and the grid,
// which depend on the view, are drawn by the painter under the board each frame.
//
// A recording the GPU path cannot show (a bitmap, a clip, a cut-out, an outline font) leaves the document to the
// canvas-2D painter, as does a lost context, until it is restored.

import { ClipType, FillRule, PolyTreeD, booleanOpDWithPolyTree, type PathsD, type PolyPathD } from "clipper2-ts";
// @ts-expect-error three ships mapbox earcut 3.0.2 untyped
import earcutJs from "three/src/extras/lib/earcut.js";
const earcut = earcutJs as (data: number[], holes?: number[], dim?: number) => number[];

type Pt = [number, number];
type PlotItem =
  | { k: "line"; pts: Pt[]; w: number; color: string; alpha?: number; closed?: boolean; cap?: string }
  | { k: "fill"; polys: Pt[][]; color: string; alpha?: number; evenOdd?: boolean }
  | { k: "circle"; x: number; y: number; r: number; w: number; fill: boolean; color: string; alpha?: number };
interface Recorder { items: PlotItem[]; globalCompositeOperation: string }
type RecorderCtor = new (w: number, h: number, outer: number[]) => Recorder;

/** A recording serves the scales from s / BAND to s · BAND. */
export const BAND = Math.SQRT2;
/** Recordings kept (each one is the whole board at its scale). */
const MAX_BANDS = 6;
/** Half the side of the square the painter is told it draws into, in mm: nothing on a board is culled. */
const R = 4000;

/** Instance layout: a.xy, b.xy, c.xy, colour (RGBA8), flags (9 bits) + depth (23), atlas rectangle (u16 × 4): ten 32-bit words. */
const STRIDE = 10;
/** flags: a segment; its caps at a and at b (2 bits each); a hairline; a text run (a quad of the atlas) */
const F_SEG = 1, CAP_BUTT = 1, CAP_SQUARE = 2, F_HAIR = 32, F_TEXT = 64, F_SDF = 128;
/** not darkened by a highlight (u_dim): what the highlight names, a selected item, what no item draws */
const F_LIT = 256;
const FLAG_BITS = 512;
const capBits = (c: string | undefined): number => c === "butt" ? CAP_BUTT : c === "square" ? CAP_SQUARE : 0;

/** What one item (or "" for what no one item draws) draws in one slot of the drawing order: instances, depths counted from 1. */
interface Run { f: Float32Array; n: number; ops: number }
/**
 * One slot of the painter's order (a layer's pass, its net names, the ratsnest …): the runs of the items that draw there,
 * in item order, laid into one GPU buffer when it changed.
 */
interface Chunk {
  z: number; phase: number; runs: Map<string, Run>; data: Float32Array | null; count: number; ops: number; buf: WebGLBuffer | null; vao: WebGLVertexArrayObject | null;
  /** laid out again before it is drawn (a run came, went or changed its size) */
  dirty: boolean;
  /** where each run sits in `data` (words) and the depth it follows on from, while the layout holds */
  at: Map<string, [number, number]>;
  /** the words of `data` rewritten in place since the last upload (a run of the same size: a move, a colour) */
  lo: number; hi: number;
  /** its buffer holds `data` as laid out (so a patch may go up alone) */
  sent: boolean;
}
export interface Band {
  s: number; chunks: Chunk[]; atlas: Atlas | null; tex: WebGLTexture | null; texVer: number;
  /** the items' drawing order (their index), for a run inserted later */
  order: Map<string, number>;
  used: number; ms: number; renderMs: number; fillMs: number;
}
/** The instances of a band (all its chunks). */
export function bandCount(b: Band): number { let n = 0; for (const c of b.chunks) for (const r of c.runs.values()) n += r.n; return n; }

// ---------------------------------------------------------------- colours
const COLORS = new Map<string, number>();
let colorCtx: CanvasRenderingContext2D | null = null;
/**
 * A CSS colour as RGBA8 in a little-endian u32 (r in the low byte).  `alpha`, when given, is the alpha outright: the
 * plot recorder's items carry the colour's own alpha already multiplied by the context's.
 */
export function rgba8(c: string, alpha?: number): number {
  let v = COLORS.get(c);
  if (v === undefined) {
    let r = 0, g = 0, b = 0, a = 1, m: RegExpExecArray | null;
    if ((m = /^#([0-9a-f]{3,8})$/i.exec(c))) {
      let h = m[1]; if (h.length === 3 || h.length === 4) h = h.replace(/./g, "$&$&");
      r = parseInt(h.slice(0, 2), 16); g = parseInt(h.slice(2, 4), 16); b = parseInt(h.slice(4, 6), 16); a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    } else if ((m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(c))) {
      r = +m[1]; g = +m[2]; b = +m[3]; a = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : +m[4];
    } else {
      // a named colour: the browser's own parse
      if (!colorCtx && typeof document !== "undefined") colorCtx = document.createElement("canvas").getContext("2d");
      if (colorCtx) { colorCtx.fillStyle = "#000"; colorCtx.fillStyle = c; const n = colorCtx.fillStyle; if (n !== c) return rgba8(n, alpha); }
    }
    v = ((Math.round(a * 255) & 255) * 16777216) + ((b & 255) << 16) + ((g & 255) << 8) + (r & 255);
    if (COLORS.size < 4096) COLORS.set(c, v);
  }
  if (alpha === undefined) return v;
  return (v % 16777216) + Math.round(Math.max(0, Math.min(1, alpha)) * 255) * 16777216;
}

// ---------------------------------------------------------------- recording → instances
/**
 * The instances in drawing order.  Each carries a depth (`z`, in the flags word above the six flag bits) and the frame
 * draws with depth test GREATER: an opaque instance takes a depth of its own, while all the instances of one
 * translucent stroke or fill share one, so where its segments or triangles overlap the colour is laid once, as the
 * canvas strokes a path once.
 */
class Builder implements Run {
  f = new Float32Array(1 << 8); u = new Uint32Array(this.f.buffer); n = 0;
  ops = 0; private shared = false; lastOp = -1;
  /** what is added now is F_LIT */
  lit = 0;
  /** The next stroke or fill: a translucent one shares one depth. */
  op(translucent: boolean): void { this.shared = translucent; if (translucent) this.ops++; }
  private depth(): number { if (!this.shared) this.ops++; return this.ops * FLAG_BITS + this.lit; }
  private grow(): void { const f = new Float32Array(this.f.length * 2); f.set(this.f); this.f = f; this.u = new Uint32Array(f.buffer); }
  tri(a: Pt, b: Pt, c: Pt, col: number): void {
    if (this.n * STRIDE + STRIDE > this.f.length) this.grow();
    const o = this.n++ * STRIDE, f = this.f;
    f[o] = a[0]; f[o + 1] = a[1]; f[o + 2] = b[0]; f[o + 3] = b[1]; f[o + 4] = c[0]; f[o + 5] = c[1]; this.u[o + 6] = col; this.u[o + 7] = this.depth();
  }
  /** A text run: the quad o + u·U + v·V (u, v in 0…1) showing the atlas rectangle `r` (atlas px). */
  text(o: Pt, U: Pt, V: Pt, col: number, r: number[], sdf: boolean): void {
    if (this.n * STRIDE + STRIDE > this.f.length) this.grow();
    const k = this.n++ * STRIDE, f = this.f, u = this.u;
    f[k] = o[0]; f[k + 1] = o[1]; f[k + 2] = U[0]; f[k + 3] = U[1]; f[k + 4] = V[0]; f[k + 5] = V[1]; u[k + 6] = col; u[k + 7] = this.depth() + F_TEXT + (sdf ? F_SDF : 0);
    u[k + 8] = (r[0] & 65535) + (r[1] & 65535) * 65536; u[k + 9] = (r[2] & 65535) + (r[3] & 65535) * 65536;
  }
  seg(a: Pt, b: Pt, hw: number, col: number, flags: number): void {
    if (this.n * STRIDE + STRIDE > this.f.length) this.grow();
    const o = this.n++ * STRIDE, f = this.f;
    f[o] = a[0]; f[o + 1] = a[1]; f[o + 2] = b[0]; f[o + 3] = b[1]; f[o + 4] = hw; f[o + 5] = 0; this.u[o + 6] = col; this.u[o + 7] = this.depth() + flags;
  }
}

function convex(p: Pt[]): boolean {
  let sign = 0;
  for (let i = 0, n = p.length; i < n; i++) {
    const a = p[i], b = p[(i + 1) % n], c = p[(i + 2) % n];
    const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
    const z = ux * vy - uy * vx;
    if (Math.abs(z) <= 1e-9 * Math.hypot(ux, uy) * Math.hypot(vx, vy)) continue;   // collinear, to rounding
    if (!sign) sign = Math.sign(z); else if (Math.sign(z) !== sign) return false;
  }
  return true;
}
/** A ring without its closing duplicate and repeated points. */
function ring(p: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const q of p) { const l = out[out.length - 1]; if (!l || l[0] !== q[0] || l[1] !== q[1]) out.push(q); }
  if (out.length > 1) { const a = out[0], l = out[out.length - 1]; if (a[0] === l[0] && a[1] === l[1]) out.pop(); }
  return out;
}

let fillMs = 0;
function addFill(B: Builder, polys: Pt[][], col: number, evenOdd: boolean): void {
  const t = performance.now();
  try { addFill0(B, polys, col, evenOdd); } finally { fillMs += performance.now() - t; }
}
function addFill0(B: Builder, polys: Pt[][], col: number, evenOdd: boolean): void {
  const rings = polys.map(ring).filter((r) => r.length >= 3);
  if (!rings.length) return;
  if (rings.length === 1 && convex(rings[0])) { const r = rings[0]; for (let i = 1; i + 1 < r.length; i++) B.tri(r[0], r[i], r[i + 1], col); return; }
  const key = shapeKey(rings, evenOdd);
  let t = TRIS.get(key);
  if (!t) { t = triangulate(rings, evenOdd); if (TRIS.size >= 4096) TRIS.clear(); TRIS.set(key, t); }
  for (let k = 0; k + 5 < t.length; k += 6) B.tri([t[k], t[k + 1]], [t[k + 2], t[k + 3]], [t[k + 4], t[k + 5]], col);
}

/**
 * Triangulations of the shapes that are not a convex ring (zones above all), by their coordinates: a recording after a
 * selection or a colour change finds them here.
 */
const TRIS = new Map<string, Float64Array>();
function shapeKey(rings: Pt[][], evenOdd: boolean): string {
  let h1 = 0x811c9dc5, h2 = 7, n = 0;
  for (const r of rings) {
    for (const q of r) { const x = Math.round(q[0] * 1e6), y = Math.round(q[1] * 1e6); h1 = Math.imul(h1 ^ x, 16777619); h1 = Math.imul(h1 ^ y, 16777619); h2 = (h2 * 31 + x * 17 + y) % 2147483647; n++; }
    h1 = Math.imul(h1 ^ 0xff, 16777619);
  }
  return `${evenOdd ? "e" : "n"}${rings.length}:${n}:${h1 >>> 0}:${h2}`;
}
/** Triangles (x, y × 3, flat) of the fill of `rings` under the fill rule. */
function triangulate(rings: Pt[][], evenOdd: boolean): Float64Array {
  const out: number[] = [];
  const cut = (flat: number[], holes: number[]) => {
    const ix = earcut(flat, holes.length ? holes : undefined, 2);
    for (const i of ix) out.push(flat[2 * i], flat[2 * i + 1]);
  };
  if (rings.length === 1) {
    // one ring (a zone's filled polygon is one, its holes joined to it by slits): earcut takes it as it is
    const flat: number[] = []; for (const q of rings[0]) flat.push(q[0], q[1]);
    cut(flat, []);
    return new Float64Array(out);
  }
  // the fill rule resolved by a union (outers and their holes), each region cut into triangles by earcut (three.js's port)
  const paths: PathsD = rings.map((r) => r.map((q) => ({ x: q[0], y: q[1] })));
  const tree = new PolyTreeD();
  booleanOpDWithPolyTree(ClipType.Union, paths, null, tree, evenOdd ? FillRule.EvenOdd : FillRule.NonZero, 6);
  const walk = (node: PolyPathD): void => {
    for (let i = 0; i < node.count; i++) {
      const outer = node.child(i), flat: number[] = [], holes: number[] = [];
      for (const q of outer.poly || []) flat.push(q.x, q.y);
      for (let j = 0; j < outer.count; j++) { const h = outer.child(j); holes.push(flat.length / 2); for (const q of h.poly || []) flat.push(q.x, q.y); walk(h); }
      if (flat.length >= 6) cut(flat, holes);
    }
  };
  walk(tree);
  return new Float64Array(out);
}

function addLine(B: Builder, it: Extract<PlotItem, { k: "line" }>, hair: number): void {
  const col = rgba8(it.color, it.alpha === undefined ? 1 : it.alpha); if (col < 16777216) return;
  const pts = it.pts; if (pts.length < 2) return;
  const flags0 = F_SEG | (it.w <= hair ? F_HAIR : 0), cap = capBits(it.cap), hw = it.w / 2;
  const closed = pts.length > 2 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
  // the ends of an open polyline take its cap; joints are round (the painter strokes with lineJoin round)
  for (let i = 0; i + 1 < pts.length; i++) {
    const ca = !closed && i === 0 ? cap : 0, cb = !closed && i + 2 === pts.length ? cap : 0;
    B.seg(pts[i], pts[i + 1], hw, col, flags0 | (ca << 1) | (cb << 3));
  }
}

// ---------------------------------------------------------------- text atlas
/**
 * Where a recording's canvas-font runs are rasterised (alpha), shelf-packed; it starts small and doubles (its content kept)
 * up to ATLAS_MAX as runs arrive.  A run is at most RUN_MAX px on a side: text past that, zoomed far in, is the run scaled.
 */
const ATLAS_MAX = 4096, RUN_MAX = 512;
export class Atlas {
  size = 512; ctx: CanvasRenderingContext2D | null; x = 0; y = 0; row = 0; runs = new Map<string, number[]>();
  /** bumped as runs are placed: the band's texture is uploaded again */
  ver = 0;
  cv!: HTMLCanvasElement;
  constructor() {
    if (typeof document === "undefined") { this.ctx = null; return; }   // no canvas to raster into (node): the text is unported
    this.cv = document.createElement("canvas"); this.cv.width = this.cv.height = this.size; this.ctx = this.cv.getContext("2d");
  }
  place(w: number, h: number): number[] | null {
    for (;;) {
      if (this.x + w > this.size) { this.x = 0; this.y += this.row; this.row = 0; }
      if (w <= this.size && this.y + h <= this.size) break;
      if (this.size >= ATLAS_MAX || !this.ctx) return null;
      // twice the size, what is placed kept where it is
      const old = this.cv; this.size *= 2;
      this.cv = document.createElement("canvas"); this.cv.width = this.cv.height = this.size; this.ctx = this.cv.getContext("2d");
      if (!this.ctx) return null;
      this.ctx.drawImage(old, 0, 0);
      if (this.x === 0 && this.row === 0) { /* a new row was begun past the old edge: it is still free */ }
    }
    const r = [this.x, this.y, this.x + w, this.y + h]; this.x += w + 1; this.row = Math.max(this.row, h + 1); this.ver++;
    return r;
  }
}
interface TextRun { o: Pt; U: Pt; V: Pt; col: number; rect: number[]; sdf: boolean }
function atlasRun(A: Atlas, text: string, x: number, y: number, stroke: boolean, st: { font: string; textAlign: string; textBaseline: string; fillStyle: string; strokeStyle: string; lineWidth: number; lineJoin: string; globalAlpha: number; getTransform(): DOMMatrix2DInit }, s: number): TextRun | null {
  if (!A.ctx) return null;
  const m = st.getTransform();
  let g = A.ctx;
  const a = m.a ?? 1, b = m.b ?? 0, c = m.c ?? 0, d = m.d ?? 1, e = m.e ?? 0, f = m.f ?? 0;
  const dev = Math.sqrt(Math.abs(a * d - b * c));   // device px per text unit at the recording's scale
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.font = st.font; g.textAlign = st.textAlign as CanvasTextAlign; g.textBaseline = st.textBaseline as CanvasTextBaseline;
  const mt = g.measureText(text), lw = stroke ? st.lineWidth : 0, pad = lw / 2 + 1 / Math.max(dev, 1e-6);
  const x0 = x - (mt.actualBoundingBoxLeft || 0) - pad, x1 = x + (mt.actualBoundingBoxRight || mt.width) + pad;
  const y0 = y - (mt.actualBoundingBoxAscent || 0) - pad, y1 = y + (mt.actualBoundingBoxDescent || 0) + pad;
  if (!(x1 > x0 && y1 > y0)) return { o: [0, 0], U: [0, 0], V: [0, 0], col: 0, rect: [0, 0, 0, 0], sdf: false };
  // twice the recording's resolution (sharp through its band of scales) while the run stays small; a bigger one (text
  // zoomed far in) becomes a distance field at a fixed resolution, sharp at any size, as KiCad's GAL draws its font
  const w0 = x1 - x0, h0 = y1 - y0, sdf = w0 * 2 * dev > ALPHA_W || h0 * 2 * dev > ALPHA_H;
  const k = sdf ? Math.min(2 * dev, SDF_H / h0, SDF_W / w0) : 2 * dev, M = sdf ? SPREAD : 1;
  const key = `${stroke ? "s" + lw + st.lineJoin : "f"}|${st.font}|${st.textAlign}|${st.textBaseline}|${k.toPrecision(3)}|${text}`;
  let rect = A.runs.get(key);
  if (!rect) {
    const w = Math.ceil(w0 * k) + 2 * M, h = Math.ceil(h0 * k) + 2 * M;
    const r = A.place(w, h); if (!r || !A.ctx) return null;
    g = A.ctx;
    g.setTransform(k, 0, 0, k, r[0] + M - x0 * k, r[1] + M - y0 * k);
    if (stroke) { g.strokeStyle = "#fff"; g.lineWidth = lw; g.lineJoin = st.lineJoin as CanvasLineJoin; g.strokeText(text, x, y); }
    else { g.fillStyle = "#fff"; g.fillText(text, x, y); }
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (sdf) { const im = g.getImageData(r[0], r[1], w, h); toDistanceField(im.data, w, h); g.putImageData(im, r[0], r[1]); }
    rect = r; A.runs.set(key, r);
  }
  // the quad: the run's cell in text units, through the context's transform and the recorder's (device px → mm)
  const bx = x0 - M / k, by = y0 - M / k, W = (rect[2] - rect[0]) / k, H = (rect[3] - rect[1]) / k;
  const toMm = (px: number, py: number): Pt => [(a * px + c * py + e) / s - R, (b * px + d * py + f) / s - R];
  const o = toMm(bx, by), ou = toMm(bx + W, by), ov = toMm(bx, by + H);
  const base = rgba8(stroke ? st.strokeStyle : st.fillStyle), alpha = Math.floor(base / 16777216) / 255 * st.globalAlpha;
  return { o, U: [ou[0] - o[0], ou[1] - o[1]], V: [ov[0] - o[0], ov[1] - o[1]], col: rgba8(stroke ? st.strokeStyle : st.fillStyle, alpha), rect, sdf };
}

/** A run up to this size (atlas px, at twice the recording's resolution) is kept as coverage; past it, a distance field. */
const ALPHA_W = 1024, ALPHA_H = 160;
/** A distance field's run: at most this tall and wide (atlas px), and the distance it spans each side of the edge. */
const SDF_H = 64, SDF_W = 768, SPREAD = 6;

/** 1-D squared distance transform (Felzenszwalb & Huttenlocher) of f[0..n) into d. */
function edt1(f: Float64Array, n: number, d: Float64Array, v: Int32Array, z: Float64Array): void {
  let k = 0; v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let sx = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (sx <= z[k]) { k--; sx = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
    k++; v[k] = q; z[k] = sx; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; d[q] = (q - v[k]) * (q - v[k]) + f[v[k]]; }
}
function edt2(g: Float64Array, w: number, h: number): void {
  const n = Math.max(w, h), f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  for (let x = 0; x < w; x++) { for (let y = 0; y < h; y++) f[y] = g[y * w + x]; edt1(f, h, d, v, z); for (let y = 0; y < h; y++) g[y * w + x] = d[y]; }
  for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) f[x] = g[y * w + x]; edt1(f, w, d, v, z); for (let x = 0; x < w; x++) g[y * w + x] = d[x]; }
}
/** RGBA coverage → a signed distance field in alpha: 0.5 on the edge, SPREAD px to either side spanning 0…1. */
export function toDistanceField(px: Uint8ClampedArray, w: number, h: number): void {
  const BIG = 1e20, outer = new Float64Array(w * h), inner = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) { const inside = px[4 * i + 3] > 127; outer[i] = inside ? 0 : BIG; inner[i] = inside ? BIG : 0; }
  edt2(outer, w, h); edt2(inner, w, h);
  for (let i = 0; i < w * h; i++) {
    const sd = Math.sqrt(outer[i]) - Math.sqrt(inner[i]);   // > 0 outside
    px[4 * i] = px[4 * i + 1] = px[4 * i + 2] = 255;
    px[4 * i + 3] = Math.round(255 * Math.max(0, Math.min(1, 0.5 - sd / (2 * SPREAD))));
  }
}

/** What a pass drew, by slot ("z|phase") and item. */
export interface Recording { runs: Map<string, Map<string, Run>>; atlas: Atlas | null; unported: string | null; ms: number; renderMs: number; fillMs: number }
type RenderFn = (d: unknown, c: unknown, v: unknown, o: unknown) => void;

/**
 * The painter's pass at scale `s` (device px per mm), as instances by slot and item (opts.ids limits it to some items;
 * what no item draws comes along).  `unported` is set when the pass drew something the GPU path does not show.
 */
export function record(doc: unknown, view: { ppm: number; zoom: number; dpr?: number }, opts: Record<string, unknown>, render: RenderFn, Rec: RecorderCtor, atlas0: Atlas | null = null): Recording {
  const t0 = performance.now(), dpr = view.dpr || 1, s = view.ppm * view.zoom * dpr;
  const W = Math.ceil(2 * R * s), H = W;
  const rec = new Rec(W, H, [1 / s, 0, 0, 1 / s, -R, -R]);
  let unported: string | null = null;
  const r = rec as unknown as Record<string, unknown>;
  const no = (what: string) => () => { if (!unported) unported = what; };
  r.drawImage = no("bitmap"); r.clip = no("clip"); r.putImageData = no("bitmap");
  // the slot and item what is drawn next belongs to (render's opts.trace): items from `at` on, until the next
  const tags: { at: number; key: string; owner: string; lit: boolean }[] = [];
  let tag = { at: 0, key: "-1000000000|0", owner: "", lit: true };
  const trace = (z: number, phase: number, owner: string, lit: boolean) => {
    const key = z + "|" + phase;
    if (key === tag.key && owner === tag.owner && lit === tag.lit) return;
    tag = { at: rec.items.length, key, owner, lit }; tags.push(tag);
  };
  // a canvas font's text (an outline face): rasterised once into the atlas, drawn as a quad in the painter's order
  const texts: { at: number; run: TextRun; key: string; owner: string; lit: boolean }[] = []; let atlas: Atlas | null = atlas0;
  for (const m of ["fillText", "strokeText"] as const) {
    r[m] = (text: string, x: number, y: number) => {
      const st = rec as unknown as { font: string; textAlign: string; textBaseline: string; fillStyle: string; strokeStyle: string; lineWidth: number; lineJoin: string; globalAlpha: number; getTransform(): DOMMatrix2DInit };
      const run = atlasRun(atlas || (atlas = new Atlas()), String(text), x, y, m === "strokeText", st, s);
      if (!run) { if (!unported) unported = atlas && atlas.ctx ? "text atlas full" : "text"; return; }
      texts.push({ at: rec.items.length, run, key: tag.key, owner: tag.owner, lit: tag.lit });
    };
  }
  let gco = "source-over";
  Object.defineProperty(rec, "globalCompositeOperation", { get: () => gco, set: (v: string) => { gco = v; if (v !== "source-over" && !unported) unported = "composite " + v; } });
  // the stroke or fill call each item comes from (one call may give several items: a path's subpaths, a dash's runs)
  const opOf: number[] = []; let ops = 0;
  for (const m of ["stroke", "fill"]) {
    const f = r[m] as (...a: unknown[]) => void;
    r[m] = (...a: unknown[]) => { const n0 = rec.items.length; f.apply(rec, a); ops++; for (let i = n0; i < rec.items.length; i++) opOf[i] = ops; };
  }
  render(doc, rec, { ppm: view.ppm, zoom: view.zoom, dpr, x0: -R, y0: -R, panX: 0, panY: 0 }, Object.assign({}, opts, { trace }));
  const renderMs = performance.now() - t0; fillMs = 0;
  const runs = new Map<string, Map<string, Run>>();
  const builder = (key: string, owner: string): Builder => {
    let m = runs.get(key); if (!m) runs.set(key, m = new Map());
    let B = m.get(owner) as Builder | undefined; if (!B) m.set(owner, B = new Builder());
    return B;
  };
  const hair = Math.max(1, dpr) / s * 1.001;
  let ti = 0, gi = -1, cur = { at: 0, key: "-1000000000|0", owner: "", lit: true }, B = builder(cur.key, cur.owner); B.lit = F_LIT;
  const textsBefore = (i: number) => {
    while (ti < texts.length && texts[ti].at <= i) { const t = texts[ti++], TB = builder(t.key, t.owner), l0 = TB.lit; TB.lit = t.lit ? F_LIT : 0; TB.op(false); TB.text(t.run.o, t.run.U, t.run.V, t.run.col, t.run.rect, t.run.sdf); TB.lit = l0; }
  };
  for (let i = 0; i < rec.items.length; i++) {
    textsBefore(i);
    while (gi + 1 < tags.length && tags[gi + 1].at <= i) { cur = tags[++gi]; B = builder(cur.key, cur.owner); B.lit = cur.lit ? F_LIT : 0; }
    const it = rec.items[i];
    if (opOf[i] !== B.lastOp || it.alpha === undefined) B.op(it.alpha !== undefined);
    B.lastOp = opOf[i];
    if (it.k === "line") addLine(B, it, hair);
    else if (it.k === "fill") { const col = rgba8(it.color, it.alpha === undefined ? 1 : it.alpha); if (col >= 16777216) addFill(B, it.polys, col, !!it.evenOdd); }
    else if (it.k === "circle") {
      const col = rgba8(it.color, it.alpha === undefined ? 1 : it.alpha); if (col < 16777216) continue;
      if (it.fill) B.seg([it.x, it.y], [it.x, it.y], it.r + (it.w || 0) / 2, col, F_SEG);
      else { const n = 64, ring: Pt[] = []; for (let i = 0; i <= n; i++) ring.push([it.x + it.r * Math.cos(2 * Math.PI * i / n), it.y + it.r * Math.sin(2 * Math.PI * i / n)]); addLine(B, { k: "line", pts: ring, w: it.w, color: it.color, alpha: it.alpha }, hair); }
    }
  }
  textsBefore(Infinity);
  for (const m of runs.values()) for (const [o, b] of m) if (!b.n) m.delete(o);
  return { runs, atlas, unported, ms: performance.now() - t0, renderMs, fillMs };
}

const chunkKey = (z: number, phase: number) => z + "|" + phase;
function newChunk(key: string): Chunk {
  const [z, phase] = key.split("|").map(Number);
  return { z, phase, runs: new Map(), data: null, count: 0, ops: 0, buf: null, vao: null, dirty: true, at: new Map(), lo: Infinity, hi: -1, sent: false };
}
function sortChunks(b: Band): void { b.chunks.sort((x, y) => x.z - y.z || x.phase - y.phase); }

/** A band from a pass over the whole board. */
export function bandOf(rc: Recording, s: number, order: Map<string, number>): Band {
  const b: Band = { s, chunks: [], atlas: rc.atlas, tex: null, texVer: -1, order, used: 0, ms: rc.ms, renderMs: rc.renderMs, fillMs: rc.fillMs };
  for (const [key, m] of rc.runs) { const c = newChunk(key); c.runs = m; b.chunks.push(c); }
  sortChunks(b);
  return b;
}

/**
 * Swap in what a pass over some items drew: every run of `owners` (the items passed, and "" for what no item draws) is
 * taken out and the new ones put in their place, in item order (`order`).  Only the chunks that changed are laid out again.
 */
export function applyRecording(b: Band, rc: Recording, owners: Set<string>, order: Map<string, number>): void {
  if (!sameOrder(b.order, order)) for (const c of b.chunks) c.dirty = true;
  b.order = order;
  const byKey = new Map(b.chunks.map((c) => [chunkKey(c.z, c.phase), c]));
  // a run that keeps its size and depths is written over the old one where it lies; anything else lays the chunk out again
  for (const c of b.chunks) {
    const m = rc.runs.get(chunkKey(c.z, c.phase));
    for (const o of owners) {
      const old = c.runs.get(o), nw = m && m.get(o);
      if (!old && !nw) continue;
      if (old && nw && !c.dirty && c.data && old.n === nw.n && old.ops === nw.ops && c.at.has(o)) {
        const [at, base] = c.at.get(o)!, len = nw.n * STRIDE;
        c.data.set(nw.f.subarray(0, len), at);
        if (base) { const u = new Uint32Array(c.data.buffer); for (let k = at + 7; k < at + len; k += STRIDE) u[k] += base * FLAG_BITS; }
        c.lo = Math.min(c.lo, at); c.hi = Math.max(c.hi, at + len);
      } else c.dirty = true;
      if (nw) c.runs.set(o, nw); else c.runs.delete(o);
    }
  }
  let added = false;
  for (const [key, m] of rc.runs) {
    if (byKey.has(key)) continue;
    const c = newChunk(key); c.runs = m; b.chunks.push(c); byKey.set(key, c); added = true;
  }
  if (added) sortChunks(b);
}
/** The items in both keep their order from one to the other. */
function sameOrder(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a === b) return true;
  let last = -1;
  for (const id of a.keys()) { const v = b.get(id); if (v === undefined) continue; if (v < last) return false; last = v; }
  return true;
}

/** A band's instances as the GPU draws them, end to end (each chunk's depths after those before it): for the tests. */
export function flatten(b: Band): { data: Float32Array; count: number } {
  for (const c of b.chunks) if (c.dirty || !c.data) { layout(c, b.order); c.dirty = false; c.sent = false; }
  let n = 0; for (const c of b.chunks) n += c.count;
  const f = new Float32Array(n * STRIDE), u = new Uint32Array(f.buffer);
  let at = 0, zb = 0;
  for (const c of b.chunks) {
    f.set(c.data!.subarray(0, c.count * STRIDE), at);
    for (let k = at + 7; k < at + c.count * STRIDE; k += STRIDE) u[k] += zb * FLAG_BITS;
    at += c.count * STRIDE; zb += c.ops;
  }
  return { data: f, count: n };
}

/** A chunk's runs in item order, laid end to end, their depths following on. */
function layout(c: Chunk, order: Map<string, number>): void {
  const owners = [...c.runs.keys()];
  if (owners.length > 1) {
    const idx = (o: string) => o === "" ? -1 : order.has(o) ? order.get(o)! : 1e9;
    owners.sort((x, y) => idx(x) - idx(y));
  }
  let n = 0; for (const o of owners) n += c.runs.get(o)!.n;
  const f = new Float32Array(n * STRIDE), u = new Uint32Array(f.buffer);
  let at = 0, base = 0;
  c.at.clear(); c.lo = Infinity; c.hi = -1;
  for (const o of owners) {
    const r = c.runs.get(o)!, len = r.n * STRIDE;
    c.at.set(o, [at, base]);
    f.set(r.f.subarray(0, len), at);
    if (base) for (let k = at + 7; k < at + len; k += STRIDE) u[k] += base * FLAG_BITS;
    at += len; base += r.ops;
  }
  c.data = f; c.count = n; c.ops = base;
}

// ---------------------------------------------------------------- GL
const VS = `#version 300 es
layout(location=0) in vec2 a_a; layout(location=1) in vec2 a_b; layout(location=2) in vec2 a_c; layout(location=3) in vec4 a_col; layout(location=4) in uint a_flags; layout(location=5) in vec4 a_uv;
uniform float u_s;      // device px per mm
uniform vec2 u_off;     // device px of the recording's x = 0 / y = 0
uniform vec2 u_res;     // the canvas, device px
uniform float u_minw;   // a hairline's width, device px
uniform vec2 u_atlas;   // atlas size, px
uniform float u_zbase;  // the depths of the chunks drawn before this one
uniform float u_dim;    // a highlight's darkening of what it leaves out (1: none)
out vec4 v_col; out vec2 v_p; out vec2 v_uv; flat out float v_z; flat out vec2 v_a; flat out vec2 v_b; flat out float v_hw; flat out int v_f;
void main() {
  int f = int(a_flags & 511u); int i = gl_VertexID;
  v_z = float(a_flags >> 9u) + u_zbase;
  vec2 p;
  v_col = (f & 256) != 0 ? a_col : vec4(a_col.rgb * u_dim, a_col.a); v_f = f; v_a = a_a; v_b = a_b; v_hw = 0.0;
  v_uv = vec2(0.0);
  if ((f & 64) != 0) {
    vec2 q = i == 0 || i == 3 ? vec2(0.0, 0.0) : i == 1 ? vec2(1.0, 0.0) : i == 2 || i == 4 ? vec2(1.0, 1.0) : vec2(0.0, 1.0);
    p = a_a + a_b * q.x + a_c * q.y;
    v_uv = mix(a_uv.xy, a_uv.zw, q) * 65535.0 / u_atlas;
  } else if ((f & 1) == 0) {
    p = i == 1 ? a_b : i == 2 ? a_c : a_a;
  } else {
    float hw = a_c.x;
    if ((f & 32) != 0) hw = max(hw, 0.5 * u_minw / u_s);
    v_hw = hw;
    vec2 d = a_b - a_a; float L = length(d);
    vec2 t = L > 0.0 ? d / L : vec2(1.0, 0.0), n = vec2(-t.y, t.x);
    float m = hw + 1.5 / u_s;
    vec2 q = i == 0 || i == 3 ? vec2(-1.0, -1.0) : i == 1 ? vec2(1.0, -1.0) : i == 2 || i == 4 ? vec2(1.0, 1.0) : vec2(-1.0, 1.0);
    p = a_a + t * (q.x < 0.0 ? -m : L + m) + n * (q.y * m);
  }
  v_p = p;
  vec2 dev = p * u_s + u_off;
  gl_Position = vec4(dev.x / u_res.x * 2.0 - 1.0, 1.0 - dev.y / u_res.y * 2.0, 0.0, 1.0);
}`;
const FS = `#version 300 es
precision highp float;
uniform float u_s;
uniform sampler2D u_tex;
uniform vec2 u_atlas;
in vec4 v_col; in vec2 v_p; in vec2 v_uv; flat in float v_z; flat in vec2 v_a; flat in vec2 v_b; flat in float v_hw; flat in int v_f;
out vec4 o;
float cov(float dmm) { return clamp(0.5 - dmm * u_s, 0.0, 1.0); }
float endCov(vec2 e, float h, float dp, int cap) {
  if (cap == 0) return cov(length(v_p - e) - v_hw);
  float ext = cap == 2 ? v_hw : 0.0;
  return min(cov(dp - v_hw), cov(h - ext));
}
void main() {
  float c = 1.0;
  if ((v_f & 64) != 0) {
    c = texture(u_tex, v_uv).a;
    if ((v_f & 128) != 0) {
      // a distance field: atlas px from the edge over atlas px per device px
      float sd = (0.5 - c) * ${2 * SPREAD}.0;
      vec2 g = fwidth(v_uv * u_atlas);
      c = clamp(0.5 - sd / max(length(g) * 0.7071, 1e-4), 0.0, 1.0);
    }
    if (c <= 0.0) discard;
  } else if ((v_f & 1) != 0) {
    vec2 d = v_b - v_a; float L = length(d);
    vec2 t = L > 0.0 ? d / L : vec2(1.0, 0.0), n = vec2(-t.y, t.x);
    float h = dot(v_p - v_a, t), dp = abs(dot(v_p - v_a, n));
    if (h < 0.0) c = endCov(v_a, -h, dp, (v_f >> 1) & 3);
    else if (h > L) c = endCov(v_b, h - L, dp, (v_f >> 3) & 3);
    else c = cov(dp - v_hw);
    if (c <= 0.0) discard;
  }
  // depth 2z where the fragment is fully covered, 2z − 1 on an antialiased edge: a later part of the same translucent
  // stroke still covers its own edge (canvas paints a path once), while nothing of it paints twice where fully covered
  gl_FragDepth = (2.0 * v_z - (c < 0.999 ? 1.0 : 0.0)) / 16777215.0;
  float a = v_col.a * c;
  o = vec4(v_col.rgb * a, a);
}`;

export class GlBoard {
  readonly canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext | null = null;
  lost = false;
  private prog: WebGLProgram | null = null;
  private u: Record<string, WebGLUniformLocation | null> = {};
  bands: Band[] = [];
  private tick = 0;
  private blank: WebGLTexture | null = null;
  /** bytes sent to the GPU by the last draw */
  sentBytes = 0;
  constructor() {
    this.canvas = document.createElement("canvas");
    this.canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); this.lost = true; this.prog = null; for (const b of this.bands) { b.tex = null; b.texVer = -1; for (const c of b.chunks) { c.buf = null; c.vao = null; c.sent = false; } } }, false);
    this.canvas.addEventListener("webglcontextrestored", () => { this.lost = false; this.init(); }, false);   // init makes a new texture: the atlas is uploaded again
    this.gl = this.canvas.getContext("webgl2", { antialias: true, alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: false, depth: true, stencil: false, powerPreference: "high-performance" }) as WebGL2RenderingContext | null;
    if (this.gl) this.init();
  }
  get ok(): boolean { return !!this.gl && !this.lost && !!this.prog && !this.gl.isContextLost(); }
  private init(): void {
    const gl = this.gl!; if (gl.isContextLost()) return;
    const sh = (type: number, src: string): WebGLShader | null => {
      const s = gl.createShader(type); if (!s) return null; gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { console.error("gl-board shader", gl.getShaderInfoLog(s)); return null; }
      return s;
    };
    const vs = sh(gl.VERTEX_SHADER, VS), fs = sh(gl.FRAGMENT_SHADER, FS); if (!vs || !fs) return;
    const p = gl.createProgram(); if (!p) return;
    gl.attachShader(p, vs); gl.attachShader(p, fs); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { console.error("gl-board link", gl.getProgramInfoLog(p)); return; }
    this.prog = p;
    for (const k of ["u_s", "u_off", "u_res", "u_minw", "u_tex", "u_atlas", "u_zbase", "u_dim"]) this.u[k] = gl.getUniformLocation(p, k);
    this.blank = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.blank); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  }
  /** Forget every recording (the document or what it is drawn with changed). */
  clear(): void {
    const gl = this.gl;
    for (const b of this.bands) this.free(b);
    this.bands = [];
  }
  /** The recording that serves scale `s`, if there is one. */
  bandFor(s: number): Band | null {
    let best: Band | null = null, bk = Infinity;
    for (const b of this.bands) { const k = Math.abs(Math.log(s / b.s)); if (k < bk) { bk = k; best = b; } }
    return best && bk <= Math.log(BAND) + 1e-9 ? best : null;
  }
  /** The nearest recording to scale `s` (a zoom frame shows it while the band for its scale is not yet made). */
  nearest(s: number): Band | null {
    let best: Band | null = null, bk = Infinity;
    for (const b of this.bands) { const k = Math.abs(Math.log(s / b.s)); if (k < bk) { bk = k; best = b; } }
    return best;
  }
  /** Drop every recording but `b` (it was brought up to a change the others were not). */
  keepOnly(b: Band): void { for (const d of this.bands) if (d !== b) this.free(d); this.bands = this.bands.filter((d) => d === b); }
  add(b: Band): void {
    this.bands.push(b);
    if (this.bands.length > MAX_BANDS) {
      this.bands.sort((x, y) => y.used - x.used);
      for (const d of this.bands.splice(MAX_BANDS)) this.free(d);
    }
  }
  private free(b: Band): void {
    const gl = this.gl; if (!gl) return;
    for (const c of b.chunks) { if (c.buf) gl.deleteBuffer(c.buf); if (c.vao) gl.deleteVertexArray(c.vao); c.buf = null; c.vao = null; c.sent = false; }
    if (b.tex) gl.deleteTexture(b.tex);
    b.tex = null; b.texVer = -1;
  }
  /** The chunk's instances into its buffer (laid out again first when its runs changed). */
  private upload(c: Chunk, order: Map<string, number>): boolean {
    const gl = this.gl!;
    if (!c.data || c.dirty) { layout(c, order); c.sent = false; }
    if (!c.buf || !c.vao) {
      const buf = gl.createBuffer(), vao = gl.createVertexArray(); if (!buf || !vao) return false;
      gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      const S = STRIDE * 4;
      for (let i = 0; i < 3; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 2, gl.FLOAT, false, S, i * 8); gl.vertexAttribDivisor(i, 1); }
      gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, S, 24); gl.vertexAttribDivisor(3, 1);
      gl.enableVertexAttribArray(4); gl.vertexAttribIPointer(4, 1, gl.UNSIGNED_INT, S, 28); gl.vertexAttribDivisor(4, 1);
      gl.enableVertexAttribArray(5); gl.vertexAttribPointer(5, 4, gl.UNSIGNED_SHORT, true, S, 32); gl.vertexAttribDivisor(5, 1);
      gl.bindVertexArray(null);
      c.buf = buf; c.vao = vao;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, c.buf);
    if (c.sent && !c.dirty && c.hi > c.lo) { gl.bufferSubData(gl.ARRAY_BUFFER, c.lo * 4, c.data!, c.lo, c.hi - c.lo); this.sentBytes += (c.hi - c.lo) * 4; }
    else { gl.bufferData(gl.ARRAY_BUFFER, c.data!, gl.STATIC_DRAW); this.sentBytes += c.data!.byteLength; }
    c.dirty = false; c.sent = true; c.lo = Infinity; c.hi = -1;
    return true;
  }
  private texture(b: Band): void {
    const gl = this.gl!;
    if (!b.atlas || !b.atlas.cv || b.texVer === b.atlas.ver) return;
    if (!b.tex) b.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, b.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, b.atlas.cv);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    b.texVer = b.atlas.ver;
  }
  /**
   * Draw band `b` for a view at scale `s` whose document x = 0 lands at device px `tx` (and y at `ty`) into a W × H
   * canvas, on a transparent background.
   */
  draw(b: Band, W: number, H: number, s: number, tx: number, ty: number, dpr: number, dim = 1): boolean {
    if (!this.ok) return false;
    const gl = this.gl!;
    if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }
    b.used = ++this.tick;
    gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 0); gl.clearDepth(0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.GREATER); gl.depthMask(true);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.prog);
    gl.uniform1f(this.u.u_s, s);
    // the recording's coordinates are the painter's (its x = 0 at the document's), so the view's own offset applies
    gl.uniform2f(this.u.u_off, tx, ty);
    gl.uniform2f(this.u.u_res, W, H);
    gl.uniform1f(this.u.u_minw, Math.max(1, dpr));
    gl.uniform1f(this.u.u_dim, dim);
    this.sentBytes = 0;
    this.texture(b);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, b.tex || this.blank);
    gl.uniform1i(this.u.u_tex, 0); gl.uniform2f(this.u.u_atlas, b.atlas ? b.atlas.size : 1, b.atlas ? b.atlas.size : 1);
    let zb = 0;
    for (const c of b.chunks) {
      if ((c.dirty || !c.vao || c.hi > c.lo) && !this.upload(c, b.order)) return false;
      if (!c.count) continue;
      gl.uniform1f(this.u.u_zbase, zb);
      gl.bindVertexArray(c.vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, c.count);
      zb += c.ops;
    }
    gl.bindVertexArray(null);
    return true;
  }
}
