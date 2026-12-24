// fab/freetype.ts — FreeType 2.13.2 itself, built for the browser (server/scripts/freetype-wasm, freetype.wasm), so
// that an outline-font glyph is loaded as OUTLINE_FONT::LoadGlyphContours (common/font/outline_font.cpp) loads it:
// FT_Set_Char_Size( face, 0, scaler, GLYPH_RESOLUTION 1152, 0 ) in getTextAsGlyphsUnlocked, FT_Set_Transform with
// the 12 degree matrix for a fake italic, then FT_Load_Glyph( face, index, FT_LOAD_NO_BITMAP ) — hinted by the
// TrueType bytecode interpreter, the CFF hinter or the autofitter as the desktop's FreeType hints it.
//
// The module is fetched once (preloadHinter: a browser compiles a module this size only asynchronously) and compiled
// synchronously where that is allowed (loadHinter: node, the tests).  Until it is there, or for a font it refuses,
// fab/outline-font.ts reads the glyph unhinted with opentype.js.
//
// freetype.wasm has no setjmp: a cmap that FreeType's validator rejects (sfnt/ttcmap.c, ft_longjmp) traps instead of
// being dropped.  A trap leaves the module's heap mid-call, so the instance is thrown away and a new one made from
// the compiled module; the face that trapped is not opened again.
import type { FtOutline } from "./outline-font";

/** the 26.6 outline FT_Load_Glyph leaves in the glyph slot, with the slot's advances */
export interface HintedGlyph extends FtOutline { advanceX: number; advanceY: number; linearHoriAdvance: number }

interface Exports {
  memory: WebAssembly.Memory;
  ftw_alloc(n: number): number; ftw_release(p: number): void;
  ftw_new_face(data: number, size: number, index: number): number; ftw_done_face(face: number): void;
  ftw_units_per_em(face: number): number; ftw_num_glyphs(face: number): number; ftw_face_flags(face: number): number;
  ftw_set_char_size(face: number, w: number, h: number, hres: number, vres: number): number;
  ftw_set_transform(face: number, xx: number, xy: number, yx: number, yy: number): void;
  ftw_load_glyph(face: number, index: number, flags: number): number;
  ftw_char_index(face: number, code: number): number;
}
interface Face { ptr: number; size: number; slant: boolean }

const FT_LOAD_NO_BITMAP = 0x8;
const FT_GLYPH_FORMAT_OUTLINE = 0x6f75746c;   // FT_IMAGE_TAG( 'o', 'u', 't', 'l' )
const GLYPH_RESOLUTION = 1152;                // outline_font.h
// LoadGlyphContours: const float angle = (float)( -M_PI * 12.0f ) / 180.0f; matrix.xx = (FT_Fixed)( cos( angle ) * 0x10000L ) …
const ITAL_ANGLE = Math.fround(Math.fround(-Math.PI * 12) / 180);
const ITAL_XX = Math.trunc(Math.cos(ITAL_ANGLE) * 0x10000), ITAL_XY = Math.trunc(-Math.sin(ITAL_ANGLE) * 0x10000);

/** where the editor and the MCP host fetch the module from (src/pages.rs freetype_wasm serves vendor/freetype/freetype.wasm) */
export const FREETYPE_WASM_URL = "/static/dist/freetype.wasm";

let compiled: WebAssembly.Module | null = null;
let inst: Exports | null = null;
let generation = 0;
let faces = new WeakMap<ArrayBuffer, Face | null>();
const refused = new WeakSet<ArrayBuffer>();
let pending: Promise<boolean> | null = null;

function instantiate(): Exports | null {
  if (!compiled) return null;
  try { inst = new WebAssembly.Instance(compiled, {}).exports as unknown as Exports; } catch (e) { inst = null; }
  generation++; faces = new WeakMap();
  return inst;
}

/** Compile freetype.wasm from its bytes, synchronously (node; a browser allows this only for tiny modules). */
export function loadHinter(bytes: BufferSource | WebAssembly.Module): boolean {
  try { compiled = bytes instanceof WebAssembly.Module ? bytes : new WebAssembly.Module(bytes); } catch (e) { compiled = null; }
  return !!instantiate();
}

type Fetch = (url: string) => Promise<{ ok: boolean; arrayBuffer(): Promise<ArrayBuffer> }>;
/** Fetch and compile freetype.wasm once; resolves false when it cannot be had (the text is then unhinted). */
export function preloadHinter(fetcher?: Fetch, url = FREETYPE_WASM_URL): Promise<boolean> {
  if (inst) return Promise.resolve(true);
  if (pending) return pending;
  const f: Fetch | undefined = fetcher || (typeof fetch === "function" ? (fetch as unknown as Fetch) : undefined);
  if (!f || typeof WebAssembly === "undefined") return Promise.resolve(false);
  pending = f(url)
    .then((r) => { if (!r.ok) throw new Error("freetype.wasm: " + url); return r.arrayBuffer(); })
    .then((b) => WebAssembly.compile(b))
    .then((m) => { compiled = m; return !!instantiate(); })
    .catch(() => false);
  pending.then((ok) => { if (!ok) pending = null; });
  return pending;
}

export function hinterReady(): boolean { return !!inst; }

/** The face of a font file, sized and transformed for this load. */
function faceFor(ex: Exports, data: ArrayBuffer, scaler: number, slant: boolean): Face | null {
  if (refused.has(data)) return null;
  let f = faces.get(data);
  if (f === undefined) {
    const n = data.byteLength, p = ex.ftw_alloc(n);
    f = null;
    if (p) {
      new Uint8Array(ex.memory.buffer, p, n).set(new Uint8Array(data));
      const ptr = ex.ftw_new_face(p, n, 0);
      if (ptr) f = { ptr, size: -1, slant: false }; else ex.ftw_release(p);
    }
    faces.set(data, f);
    if (!f) refused.add(data);
  }
  if (!f) return null;
  if (f.size !== scaler) { if (ex.ftw_set_char_size(f.ptr, 0, scaler, GLYPH_RESOLUTION, 0)) return null; f.size = scaler; }
  if (f.slant !== slant) { ex.ftw_set_transform(f.ptr, slant ? ITAL_XX : 0, slant ? ITAL_XY : 0, 0, slant ? 0x10000 : 0); f.slant = slant; }
  return f;
}

/**
 * LoadGlyphContours up to the decomposer: glyph `index` of the font file at the 26.6 char size `scaler`, hinted,
 * slanted for a fake italic; null when the module is not loaded, the font is not one FreeType opens, or the load
 * fails or leaves no outline (KiCad then draws the tofu box; the caller falls back to the unhinted glyph only for
 * the first two).
 */
export function hintedGlyph(data: ArrayBuffer, index: number, scaler: number, slant: boolean): HintedGlyph | "error" | null {
  const ex = inst; if (!ex) return null;
  const gen = generation;
  try {
    const f = faceFor(ex, data, scaler, slant); if (!f) return null;
    const out = ex.ftw_load_glyph(f.ptr, index, FT_LOAD_NO_BITMAP); if (!out) return null;
    const buf = ex.memory.buffer, h = new Int32Array(buf, out, 8);
    const [err, format, np, nc] = [h[0], h[1], h[2], h[3]];
    if (err || format !== FT_GLYPH_FORMAT_OUTLINE) return "error";
    const pts = new Int32Array(buf, out + 32, np * 2), tags = new Uint8Array(buf, out + 32 + np * 8, np);
    const cs = new Int16Array(buf, out + 32 + np * 8 + ((np + 3) & ~3), nc);
    const g: HintedGlyph = { x: new Array(np), y: new Array(np), tags: new Array(np), contours: Array.from(cs), advanceX: h[4], advanceY: h[5], linearHoriAdvance: h[6] };
    for (let i = 0; i < np; i++) { g.x[i] = pts[i * 2]; g.y[i] = pts[i * 2 + 1]; g.tags[i] = tags[i] & 3; }
    return g;
  } catch (e) {
    // a trap: this font is not opened again, and the heap is started afresh
    refused.add(data);
    if (gen === generation) instantiate();
    return null;
  }
}

/** FT_Get_Char_Index on the face's (Unicode) charmap; 0 when the face is not open. */
export function hintedCharIndex(data: ArrayBuffer, code: number): number {
  const ex = inst; if (!ex) return 0;
  try { const f = faceFor(ex, data, 1433, false); return f ? ex.ftw_char_index(f.ptr, code) : 0; } catch (e) { refused.add(data); instantiate(); return 0; }
}
