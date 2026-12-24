// web/domains/pcb/fab/vrml — pcbnew's VRML exporter (pcbnew/exporters/exporter_vrml.cpp) over the board as the editor holds it.
//
// EXPORTER_PCB_VRML::ExportVRML_File, step for step: the layer heights (ComputeLayer3D_Zpos), the board outline and its
// cut-outs (ExportVrmlBoard), the solder masks as the board less their openings (ExportVrmlSolderMask), the via holes
// (ExportVrmlViaHoles), copper, silkscreen and paste cut to the outline (ExportStandardLayers), then per footprint its
// pad holes and its models (ExportVrmlFootprint), and the layers tessellated and written (writeLayers).
//
// Every layer is a VRML_LAYER (common/io/idf/vrml_layer.cpp, ported below as VrmlLayer) tessellated by the GLU
// tessellator it drives (glu-tess.ts, SGI's libtess as KiCad links it): a boundary pass that gives the outline loops
// and the vertex order, then the triangle pass whose fans, strips and lone triangles VRML_LAYER turns into its
// triplets.  The vertices, the triangles and their order are therefore pcbnew's for the same contours.
//
// The two ways pcbnew writes the file:
//  - "Copy 3D model files" (aExport3DFiles, m_UseInlineModelsInBrdfile): the file is written as text, in 0.1 inch:
//    a WorldInfo, one Transform with the world scale, in it a Transform per placed model naming the model's own .wrl
//    file by an Inline (by its folder's name alone with "use relative paths", else by its full path), then the ten
//    layer shapes of write_triangle_bag.  The model files are written by S3D::WriteVRML from the model's scene graph.
//  - otherwise everything goes into one scene graph (create_vrml_plane, create_vrml_shell, the models added as
//    children or references) and S3D::WriteVRML (3d-viewer/3d_cache/sg) writes it with DEF/USE names.
//
// A part's model is the mesh the 3D viewer tessellated from its STEP file, made into the scene graph KiCad's STEP
// plugin builds (plugins/3d/oce/loadmodel.cpp: a shape per colour with its appearance, normals by CalcNormals).
//
// Pure: no DOM.  The caller hands in the meshes (the browser's model store has them; a test passes its own).
import { boardShape, type Pt as OPt } from "../viewer3d/outline";
import { footprintModels, type ModelMesh, type ModelRef } from "../viewer3d/models";
import { GLU, gluNewTess, type GluTess } from "./glu-tess";
import { type BoardModel, type Footprint, type Pad, type Track, padShapeOn } from "./model";
import { PlotLog, padMaskMargin, padPasteMargin, plotLayer, strokeTextOf, type PlotOptions } from "./plot";
import { fractureKiCad as fracture, intersect, primPolys as primPolysOf, subtract, union } from "./poly";
import { type Prim, type Pt, area } from "./prims";

/** exporter_vrml.h: the gap between stacked artwork layers, mm, and the plating's thickness in VRML units. */
const ART_OFFSET = 0.025, PLATE_OFFSET = 0.005;
/** BOARD_DESIGN_SETTINGS::m_MaxError, mm: ARC_HIGH_DEF (the board file does not carry it) */
const BOARD_MAX_ERROR_MM = 0.005;
/** exporter_vrml.cpp ERR_APPROX_MAX_MM */
const ERR_APPROX_MAX_MM = 0.005;
/** pcbIUScale: IU_PER_MM, MM_PER_IU, IU_PER_MILS */
const IU_PER_MM = 1e6, MM_PER_IU = 1 / IU_PER_MM, IU_PER_MILS = IU_PER_MM * 0.0254;
/** KiROUND( mm * IU_PER_MM ): pcbIUScale.mmToIU */
const mmToIU = (mm: number): number => Math.round(mm * IU_PER_MM);
const toIU = (mm: number): number => Math.round(mm * IU_PER_MM);

export interface VrmlOptions {
  /** aMMtoWRMLunit: 1 for millimetres, 0.001 for metres, 1 / 25.4 for inches */
  unit: number;
  /** aExport3DFiles: each model in a file of its own, named from the board file by an Inline; otherwise in the board file */
  separateModels: boolean;
  /** aUseRelativePaths and a3D_Subdir: how the board file names the model files */
  relativePaths: boolean; subdir: string;
  /** the board point that becomes the origin, mm */
  xref: number; yref: number;
  includeUnspecified: boolean; includeDnp: boolean;
  /** the board file's own name (its full path), for the title and the model folder */
  fileName: string;
  /** the board's stackup items (BOARD_STACKUP, the default one when the file has none) and its finish, for the colours */
  stackup?: VrmlStackItem[]; finish?: string;
}

export interface VrmlResult {
  /** the board file */
  text: string;
  /** the model files of `separateModels`, named without a folder */
  models: { name: string; text: string }[];
  /** what was written, for the caller's log */
  stats: { triangles: number[]; placed: number; missing: string[]; fallbackOutline: boolean };
}

// ------------------------------------------------------------------ numbers as the C++ streams print them

/** The exact decimal expansion of a finite double: digits and the place of the point. */
function exactDecimal(v: number): { neg: boolean; digits: string; point: number } {
  const neg = v < 0 || Object.is(v, -0); v = Math.abs(v);
  if (v === 0) return { neg, digits: "0", point: 1 };
  const buf = new DataView(new ArrayBuffer(8)); buf.setFloat64(0, v);
  const hi = buf.getUint32(0), lo = buf.getUint32(4);
  const bexp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e: number;
  if (bexp === 0) e = -1074; else { mant |= 1n << 52n; e = bexp - 1075; }
  if (e >= 0) { const s = (mant << BigInt(e)).toString(); return { neg, digits: s, point: s.length }; }
  let s = (mant * 5n ** BigInt(-e)).toString();
  if (s.length <= -e) s = "0".repeat(-e - s.length + 1) + s;
  return { neg, digits: s, point: s.length + e };
}
/** Round an exact decimal to `keep` leading digits, half to even (glibc's printf on an exact tie). */
function roundDigits(d: { digits: string; point: number }, keep: number): { digits: string; point: number } {
  const digits = d.digits, point = d.point;
  if (keep >= digits.length) return { digits: digits + "0".repeat(keep - digits.length), point };
  if (keep < 0) return { digits: "", point };
  const head = digits.slice(0, keep), rest = digits.slice(keep);
  const first = rest.charCodeAt(0) - 48, tail = /[1-9]/.test(rest.slice(1));
  const last = keep ? head.charCodeAt(keep - 1) - 48 : 0;
  if (!(first > 5 || (first === 5 && (tail || (last & 1) === 1)))) return { digits: head, point };
  const n = (BigInt(head || "0") + 1n).toString().padStart(keep, "0");
  if (n.length > keep) return { digits: n.slice(0, Math.max(1, keep)), point: point + 1 };
  return { digits: n, point };
}
/** printf("%.*f"): std::fixed at precision p. */
export function cFixed(v: number, p: number): string {
  const d = exactDecimal(v);
  const r = roundDigits(d, d.point + p);
  let digits = r.digits, point = r.point;
  if (point <= 0) { digits = "0".repeat(1 - point) + digits; point = 1; }
  const ip = digits.slice(0, point) || "0", fp = digits.slice(point).padEnd(p, "0").slice(0, p);
  return (d.neg ? "-" : "") + ip + (p > 0 ? "." + fp : "");
}
/** std::ostream with setprecision( p ) in the default float format: printf's %.{p}g. */
export function gfmt(v: number, p: number): string {
  if (!isFinite(v)) return isNaN(v) ? "nan" : v < 0 ? "-inf" : "inf";
  if (p === 0) p = 1;
  if (v === 0) return Object.is(v, -0) ? "-0" : "0";
  const d = exactDecimal(v);
  // the first significant digit
  const lead = d.digits.search(/[1-9]/);
  const sig = { digits: d.digits.slice(lead), point: d.point - lead };
  const r = roundDigits(sig, p);
  const X = r.point - 1;
  const strip = (s: string): string => (s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s);
  if (X < -4 || X >= p) {
    const m = r.digits.slice(0, 1) + (p > 1 ? "." + r.digits.slice(1, p) : "");
    return (d.neg ? "-" : "") + strip(m) + "e" + (X < 0 ? "-" : "+") + String(Math.abs(X)).padStart(2, "0");
  }
  return strip(cFixed(v, p - 1 - X));
}
/** the Transform numbers: the stream at m_precision (6) in the default float format */
const PRECISION = 6;
const f = (v: number): string => gfmt(v, PRECISION);
/** write_triangle_bag's material numbers: std::setprecision( 3 ) of VRML_COLOR's floats */
const f3 = (v: number): string => gfmt(Math.fround(v), 3);
/** vrml_layer.cpp FormatSinglet: std::fixed at the precision, then the trailing zeros dropped (the point stays) */
const fv = (v: number, p: number): string => { let t = cFixed(v, p); while (t.endsWith("0")) t = t.slice(0, -1); return t; };
/** sg_helpers.cpp S3D::FormatFloat: setprecision( 8 ), zero under 1e-8, trailing zeros trimmed */
function formatFloat(v: number): string {
  if (v < 1e-8 && v > -1e-8) return "0";
  let r = gfmt(v, 8);
  if (!r.includes(".")) return r;
  const p = r.search(/[eE]/);
  if (p < 0) { while (r.endsWith("0")) r = r.slice(0, -1); return r; }
  if (r[p - 1] !== "0") return r;
  let m = r.slice(0, p); const tail = r.slice(p); while (m.endsWith("0")) m = m.slice(0, -1);
  return m + tail;
}

// ------------------------------------------------------------------ colours (the constructor of EXPORTER_PCB_VRML)

interface Color { diffuse: [number, number, number]; spec: [number, number, number]; ambient: number; transp: number; shiny: number }
type RGBA4 = [number, number, number, number];
/** toVRMLColor: the diffuse colour, a specular one brightened by `spec` (COLOR4D::Brightened), emissive black; VRML_COLOR keeps floats. */
function color(c: RGBA4, spec: number, ambient: number, shiny: number): Color {
  const up = (v: number): number => Math.fround(v * (1.0 - spec) + spec);
  return { diffuse: [Math.fround(c[0]), Math.fround(c[1]), Math.fround(c[2])], spec: [up(c[0]), up(c[1]), up(c[2])], ambient: Math.fround(ambient), transp: Math.fround(1.0 - c[3]), shiny: Math.fround(shiny) };
}
// EXPORTER_PCB_VRML::initStaticColorList
const C = (r: number, g: number, b: number, a: number): RGBA4 => [r / 255.0, g / 255.0, b / 255.0, a];
const SILK_COLORS: [string, RGBA4][] = [["Not specified", C(245, 245, 245, 1)], ["Green", C(20, 51, 36, 1)], ["Red", C(181, 19, 21, 1)], ["Blue", C(2, 59, 162, 1)], ["Black", C(11, 11, 11, 1)],
  ["White", C(245, 245, 245, 1)], ["Purple", C(32, 2, 53, 1)], ["Yellow", C(194, 195, 0, 1)]];
const MASK_COLORS: [string, RGBA4][] = [["Not specified", C(20, 51, 36, 0.83)], ["Green", C(20, 51, 36, 0.83)], ["Light Green", C(91, 168, 12, 0.83)], ["Saturated Green", C(13, 104, 11, 0.83)],
  ["Red", C(181, 19, 21, 0.83)], ["Light Red", C(210, 40, 14, 0.83)], ["Red/Orange", C(239, 53, 41, 0.83)], ["Blue", C(2, 59, 162, 0.83)], ["Light Blue 1", C(54, 79, 116, 0.83)],
  ["Light Blue 2", C(61, 85, 130, 0.83)], ["Green/Blue", C(21, 70, 80, 0.83)], ["Black", C(11, 11, 11, 0.83)], ["White", C(245, 245, 245, 0.83)], ["Purple", C(32, 2, 53, 0.83)],
  ["Light Purple", C(119, 31, 91, 0.83)], ["Yellow", C(194, 195, 0, 0.83)]];
const FINISH_COLORS: [string, RGBA4][] = [["Copper", C(184, 115, 50, 1)], ["Gold", C(178, 156, 0, 1)], ["Silver", C(213, 213, 213, 1)], ["Tin", C(160, 160, 160, 1)]];
const BOARD_COLORS: [string, RGBA4][] = [["FR4 natural, dark", C(51, 43, 22, 0.83)], ["FR4 natural", C(109, 116, 75, 0.83)], ["PTFE natural", C(252, 252, 250, 0.90)], ["Polyimide", C(205, 130, 0, 0.68)],
  ["Phenolic natural", C(92, 17, 6, 0.90)], ["Brown 1", C(146, 99, 47, 0.83)], ["Brown 2", C(160, 123, 54, 0.83)], ["Brown 3", C(146, 99, 47, 0.83)], ["Aluminum", C(213, 213, 213, 1.0)]];
const DEF_SILK: RGBA4 = [0.94, 0.94, 0.94, 1.0], DEF_MASK: RGBA4 = [0.08, 0.20, 0.14, 0.83], DEF_PASTE: RGBA4 = [0.50, 0.50, 0.50, 1.0], DEF_FINISH: RGBA4 = [0.75, 0.61, 0.23, 1.0],
  DEF_BODY: RGBA4 = [0.43, 0.45, 0.30, 0.90];
/** EXPORTER_PCB_VRML's findColor: "#…" through COLOR4D( wxString ) (SetFromHexString), else the named entry, else COLOR4D() (opaque black). */
function findColor(name: string, list: [string, RGBA4][]): RGBA4 {
  if (name.startsWith("#")) {
    const t = name.trim(); const v = t.length >= 7 ? parseInt(t.slice(1).match(/^[0-9a-fA-F]+/)?.[0] || "", 16) : NaN;
    if (isFinite(v)) return t.length >= 9 ? [((v >>> 24) & 255) / 255, ((v >>> 16) & 255) / 255, ((v >>> 8) & 255) / 255, (v & 255) / 255] : [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255, 1];
    return [0, 0, 0, 1];
  }
  const e = list.find(([n]) => n === name); return e ? e[1] : [0, 0, 0, 1];
}
/** One stackup item as the exporter reads it: its kind, its board layer, and GetColor() (the first sub-layer's). */
export interface VrmlStackItem { kind: "silk" | "mask" | "dielectric" | "other"; layer: string; color: string }
export interface VrmlColors { topSilk: Color; botSilk: Color; topMask: Color; botMask: Color; paste: Color; copper: Color; body: Color }
/** The colours of EXPORTER_PCB_VRML's constructor from the board's stackup and finish. */
export function vrmlColors(stack: VrmlStackItem[], finishName: string): VrmlColors {
  let topSilk = DEF_SILK, botSilk = DEF_SILK, topMask = DEF_MASK, botMask = DEF_MASK, body: RGBA4 = [0, 0, 0, 0];
  const paste = DEF_PASTE; let finish = DEF_FINISH;
  const zero = (c: RGBA4): boolean => c[0] === 0 && c[1] === 0 && c[2] === 0 && c[3] === 0;
  for (const it of stack) {
    if (it.kind === "silk") { if (it.layer === "F.SilkS") topSilk = findColor(it.color, SILK_COLORS); else botSilk = findColor(it.color, SILK_COLORS); }
    else if (it.kind === "mask") { if (it.layer === "F.Mask") topMask = findColor(it.color, MASK_COLORS); else botMask = findColor(it.color, MASK_COLORS); }
    else if (it.kind === "dielectric") {
      const lc = findColor(it.color, BOARD_COLORS);
      // COLOR4D::Mix( aColor, f ): aColor * ( 1 - f ) + this * f, keeping this alpha
      if (zero(body)) body = [lc[0], lc[1], lc[2], lc[3]];
      else { const k = 1.0 - lc[3]; body = [(1.0 - k) * lc[0] + k * body[0], (1.0 - k) * lc[1] + k * body[1], (1.0 - k) * lc[2] + k * body[2], body[3]]; }
      body[3] += (1.0 - body[3]) * lc[3] / 2;
    }
  }
  if (zero(body)) body = DEF_BODY;
  const ends = (x: string): boolean => finishName.endsWith(x), starts = (x: string): boolean => finishName.startsWith(x);
  if (ends("OSP")) finish = findColor("Copper", FINISH_COLORS);
  else if (ends("IG") || ends("gold")) finish = findColor("Gold", FINISH_COLORS);
  else if (starts("HAL") || starts("HASL") || ends("tin") || ends("nickel")) finish = findColor("Tin", FINISH_COLORS);
  else if (ends("silver")) finish = findColor("Silver", FINISH_COLORS);
  return { topSilk: color(topSilk, 0.1, 0.7, 0.02), botSilk: color(botSilk, 0.1, 0.7, 0.02), topMask: color(topMask, 0.3, 0.8, 0.30), botMask: color(botMask, 0.3, 0.8, 0.30),
    paste: color(paste, 0.6, 0.7, 0.70), copper: color(finish, 0.6, 0.7, 0.90), body: color(body, 0.1, 0.7, 0.01) };
}

// ------------------------------------------------------------------ VRML_LAYER (common/io/idf/vrml_layer.cpp)

interface Vertex3D { x: number; y: number; /** index */ i: number; /** order in the output, -1 when not yet written */ o: number; pth: boolean }
type Triplet = [number, number, number];
/** vrml_layer.cpp MIN_NSIDES: minimum sides to a circle */
const MIN_NSIDES = 6;
const M_PI2 = Math.PI / 2;
const trunc = (v: number): number => (v < 0 ? Math.ceil(v) : Math.floor(v));

/** A string sink that keeps count of what it was handed, as the std::ostream of the C++. */
class Out { s = ""; put(...a: (string | number)[]): this { for (const x of a) this.s += String(x); return this; } }

export class VrmlLayer {
  private maxArcSeg = 48; private minSegLength = 0.1; private maxSegLength = 0.5;
  private offsetX = 0; private offsetY = 0;
  private fix = false; fault = false;
  private idx = 0; private hidx = 0; private eidx = 0; private ord = 0; private glcmd = 0;
  private pholes: VrmlLayer | null = null;
  private contours: number[][] = []; private areas: number[] = []; private pth: boolean[] = [];
  private vertices: Vertex3D[] = [];
  triplets: Triplet[] = []; private solid: boolean[] = []; outline: number[][] = []; ordmap: number[] = [];
  private extraVerts: Vertex3D[] = []; private vlist: Vertex3D[] = [];
  error = "";
  private tess: GluTess;

  constructor() {
    this.tess = gluNewTess();
    // set up the tesselator callbacks
    this.tess.gluTessCallback(GLU.GLU_TESS_BEGIN_DATA, (cmd: number, lp: VrmlLayer) => lp.glStart(cmd));
    this.tess.gluTessCallback(GLU.GLU_TESS_VERTEX_DATA, (v: Vertex3D, lp: VrmlLayer) => lp.glPushVertex(v));
    this.tess.gluTessCallback(GLU.GLU_TESS_END_DATA, (lp: VrmlLayer) => lp.glEnd());
    this.tess.gluTessCallback(GLU.GLU_TESS_ERROR_DATA, (errorID: number, lp: VrmlLayer) => { lp.fault = true; lp.error = "GLU error " + errorID; });
    this.tess.gluTessCallback(GLU.GLU_TESS_COMBINE_DATA, (coords: number[], d: (Vertex3D | null)[], _w: number[], lp: VrmlLayer) => {
      // the plating is set to true only if all are plated
      let plated = d[0]!.pth;
      if (!d[1]!.pth) plated = false;
      if (d[2] && !d[2].pth) plated = false;
      if (d[3] && !d[3].pth) plated = false;
      return lp.addExtraVertex(coords[0], coords[1], plated);
    });
    this.tess.gluTessProperty(GLU.GLU_TESS_WINDING_RULE, GLU.GLU_TESS_WINDING_POSITIVE);
    this.tess.gluTessNormal(0, 0, 1);
  }

  /** VRML_LAYER::calcNSides */
  private calcNSides(aRadius: number, aAngle: number): number {
    // check #segments on ends of arc
    let maxSeg = trunc(this.maxArcSeg * aAngle / Math.PI);
    if (maxSeg < 3) maxSeg = 3;
    let csides = trunc(aRadius * Math.PI / this.minSegLength);
    if (csides < 0) csides = -csides;
    if (csides > maxSeg) {
      if (csides < 2 * maxSeg) csides = trunc(csides / 2);
      else csides = trunc(csides * this.minSegLength / this.maxSegLength);
    }
    if (csides < 3) csides = 3;
    if ((csides & 1) === 0) csides += 1;
    return csides;
  }

  ResetArcParams(): void { this.maxArcSeg = 48; this.minSegLength = 0.1; this.maxSegLength = 0.5; }
  SetArcParams(aMaxSeg: number, aMinLength: number, aMaxLength: number): boolean {
    if (aMaxSeg < 8) aMaxSeg = 8;
    if (aMinLength <= 0 || aMaxLength <= aMinLength) return false;
    this.maxArcSeg = aMaxSeg; this.minSegLength = aMinLength; this.maxSegLength = aMaxLength;
    return true;
  }
  SetVertexOffsets(x: number, y: number): void { this.offsetX = x; this.offsetY = y; }
  GetSize(): number { return this.vertices.length; }

  private clearTmp(): void {
    this.fault = false; this.hidx = 0; this.eidx = 0; this.ord = 0; this.glcmd = 0;
    this.triplets = []; this.solid = []; this.outline = []; this.ordmap = []; this.extraVerts = []; this.vlist = [];
    for (const v of this.vertices) v.o = -1;
  }

  NewContour(aPlatedHole = false): number {
    if (this.fix) return -1;
    this.contours.push([]); this.areas.push(0.0); this.pth.push(aPlatedHole);
    return this.contours.length - 1;
  }

  AddVertex(aContourID: number, aXpos: number, aYpos: number): boolean {
    if (this.fix) { this.error = "AddVertex(): no more vertices may be added (Tesselate was previously executed)"; return false; }
    if (aContourID < 0 || aContourID >= this.contours.length) { this.error = "AddVertex(): aContour is not within a valid range"; return false; }
    const vertex: Vertex3D = { x: aXpos, y: aYpos, i: this.idx++, o: -1, pth: this.pth[aContourID] };
    const c = this.contours[aContourID];
    const v2 = c.length > 0 ? this.vertices[c[c.length - 1]] : null;
    this.vertices.push(vertex); c.push(vertex.i);
    if (v2) this.areas[aContourID] += (aXpos - v2.x) * (aYpos + v2.y);
    return true;
  }

  EnsureWinding(aContourID: number, aHoleFlag: boolean): boolean {
    if (aContourID < 0 || aContourID >= this.contours.length) { this.error = "EnsureWinding(): aContour is outside the valid range"; return false; }
    const cp = this.contours[aContourID];
    if (cp.length < 3) { this.error = "EnsureWinding(): there are fewer than 3 vertices"; return false; }
    let dir = this.areas[aContourID];
    const vp0 = this.vertices[cp[cp.length - 1]], vp1 = this.vertices[cp[0]];
    dir += (vp1.x - vp0.x) * (vp1.y + vp0.y);
    // if dir is positive, winding is CW
    if ((aHoleFlag && dir < 0) || (!aHoleFlag && dir > 0)) { cp.reverse(); this.areas[aContourID] = -this.areas[aContourID]; }
    return true;
  }

  private AppendCircle(aXpos: number, aYpos: number, aRadius: number, aContourID: number, aHoleFlag: boolean): boolean {
    if (aContourID < 0 || aContourID >= this.contours.length) { this.error = "AppendCircle(): invalid contour (out of range)"; return false; }
    let nsides = trunc(Math.PI * 2.0 * aRadius / this.minSegLength);
    if (nsides > this.maxArcSeg) {
      // use segments approx. maxAr
      if (nsides > 2 * this.maxArcSeg) nsides = trunc(Math.PI * 2.0 * aRadius / this.maxSegLength);
      else nsides = trunc(nsides / 2);
    }
    if (nsides < MIN_NSIDES) nsides = MIN_NSIDES;
    // even numbers give prettier results for circles
    if (nsides & 1) nsides += 1;
    const da = Math.PI * 2.0 / nsides;
    let fail = false;
    fail = !this.AddVertex(aContourID, aXpos + aRadius, aYpos) || fail;
    for (let angle = da; angle < Math.PI * 2; angle += da)
      fail = !this.AddVertex(aContourID, aXpos + aRadius * Math.cos(angle), aHoleFlag ? aYpos - aRadius * Math.sin(angle) : aYpos + aRadius * Math.sin(angle)) || fail;
    return !fail;
  }

  AddCircle(aXpos: number, aYpos: number, aRadius: number, aHoleFlag: boolean, aPlatedHole: boolean): boolean {
    const pad = aHoleFlag && aPlatedHole ? this.NewContour(true) : this.NewContour(false);
    if (pad < 0) { this.error = "AddCircle(): failed to add a contour"; return false; }
    return this.AppendCircle(aXpos, aYpos, aRadius, pad, aHoleFlag);
  }

  AddSlot(aCenterX: number, aCenterY: number, aSlotLength: number, aSlotWidth: number, aAngle: number, aHoleFlag: boolean, aPlatedHole: boolean): boolean {
    aAngle *= Math.PI / 180.0;
    if (aSlotWidth > aSlotLength) { aAngle += M_PI2; const t = aSlotLength; aSlotLength = aSlotWidth; aSlotWidth = t; }
    aSlotWidth /= 2.0;
    aSlotLength = aSlotLength / 2.0 - aSlotWidth;
    const csides = this.calcNSides(aSlotWidth, Math.PI);
    let capx = aCenterX + Math.cos(aAngle) * aSlotLength;
    let capy = aCenterY + Math.sin(aAngle) * aSlotLength;
    const pad = aHoleFlag && aPlatedHole ? this.NewContour(true) : this.NewContour(false);
    if (pad < 0) { this.error = "AddCircle(): failed to add a contour"; return false; }
    const da = Math.PI / csides;
    let fail = false; let ang: number; let i: number;
    const add = (a: number): void => { fail = !this.AddVertex(pad, capx + aSlotWidth * Math.cos(a), capy + aSlotWidth * Math.sin(a)) || fail; };
    if (aHoleFlag) {
      for (ang = aAngle + M_PI2, i = 0; i < csides; ang -= da, ++i) add(ang);
      add(aAngle - M_PI2);
      capx = aCenterX - Math.cos(aAngle) * aSlotLength;
      capy = aCenterY - Math.sin(aAngle) * aSlotLength;
      for (ang = aAngle - M_PI2, i = 0; i < csides; ang -= da, ++i) add(ang);
      add(aAngle + M_PI2);
    } else {
      for (ang = aAngle - M_PI2, i = 0; i < csides; ang += da, ++i) add(ang);
      add(aAngle + M_PI2);
      capx = aCenterX - Math.cos(aAngle) * aSlotLength;
      capy = aCenterY - Math.sin(aAngle) * aSlotLength;
      for (ang = aAngle + M_PI2, i = 0; i < csides; ang += da, ++i) add(ang);
      add(aAngle - M_PI2);
    }
    return !fail;
  }

  /** VRML_LAYER::Tesselate */
  Tesselate(holes: VrmlLayer | null = null, aHolesOnly = false): boolean {
    this.pholes = holes; this.fault = false;
    this.tess.gluTessProperty(GLU.GLU_TESS_WINDING_RULE, aHolesOnly ? GLU.GLU_TESS_WINDING_NEGATIVE : GLU.GLU_TESS_WINDING_POSITIVE);
    if (this.contours.length < 1 || this.vertices.length < 3) { this.error = "Tesselate(): not enough vertices"; return false; }
    // finish the winding calculation on all vertices prior to setting 'fix'
    if (!this.fix) {
      for (let i = 0; i < this.contours.length; ++i) {
        const c = this.contours[i]; if (c.length < 3) continue;
        const vp0 = this.vertices[c[c.length - 1]], vp1 = this.vertices[c[0]];
        this.areas[i] += (vp1.x - vp0.x) * (vp1.y + vp0.y);
      }
    }
    // prevent the addition of any further contours and contour vertices
    this.fix = true;
    // clear temporary internals which may have been used in a previous run
    this.clearTmp();
    // request an outline
    this.tess.gluTessProperty(GLU.GLU_TESS_BOUNDARY_ONLY, true);
    // adjust internal indices for extra points and holes
    this.hidx = holes ? holes.GetSize() : 0;
    this.eidx = this.idx + this.hidx;
    if (aHolesOnly && this.checkNContours(true) === 0) { this.error = "tesselate(): no hole contours"; return false; }
    else if (!aHolesOnly && this.checkNContours(false) === 0) { this.error = "tesselate(): no solid contours"; return false; }
    // open the polygon
    this.tess.gluTessBeginPolygon(this);
    if (aHolesOnly) {
      this.pholes = null;  // do not accept foreign holes
      this.hidx = 0; this.eidx = this.idx;
      // add holes
      this.pushVertices(true);
      this.tess.gluTessEndPolygon();
      return !this.fault;
    }
    // add solid outlines
    this.pushVertices(false);
    // close the polygon
    this.tess.gluTessEndPolygon();
    if (this.fault) return false;
    // if there are no outlines we cannot proceed
    if (!this.outline.length) { this.error = "tesselate(): no points in result"; return false; }
    // at this point we have a solid outline; add it to the tesselator
    this.tess.gluTessBeginPolygon(this);
    if (!this.pushOutline(null)) return false;
    // add the holes contained by this object
    this.pushVertices(true);
    // import external holes (if any)
    if (this.hidx && holes!.Import(this.idx, this.tess) < 0) { this.error = "Tesselate():FAILED: " + holes!.error; return false; }
    if (this.fault) return false;
    // erase the previous outline data and vertex order but preserve the extra vertices
    this.outline = []; this.ordmap = []; this.ord = 0;
    // go through the vertex lists and reset ephemeral parameters
    for (const v of this.vertices) v.o = -1;
    for (const v of this.extraVerts) v.o = -1;
    // close the polygon; this creates the outline points and the point ordering list 'ordmap'
    this.solid = [];
    this.tess.gluTessEndPolygon();
    // repeat the last operation but request a tesselated surface rather than an outline; this creates the triangles list.
    this.tess.gluTessProperty(GLU.GLU_TESS_BOUNDARY_ONLY, false);
    this.tess.gluTessBeginPolygon(this);
    if (!this.pushOutline(holes)) return false;
    this.tess.gluTessEndPolygon();
    return !this.fault;
  }

  private pushOutline(holes: VrmlLayer | null): boolean {
    // traverse the outline list to push all used vertices
    if (this.outline.length < 1) { this.error = "pushOutline() failed: no vertices to push"; return false; }
    let nc = 0;
    for (const loop of this.outline) {
      if (loop.length < 3) continue;
      this.tess.gluTessBeginContour();
      for (let pi of loop) {
        if (pi < 0 || pi > this.ordmap.length) { this.tess.gluTessEndContour(); this.error = "pushOutline():BUG: *outline.begin() is not a valid index to ordmap"; return false; }
        // retrieve the actual index
        pi = this.ordmap[pi];
        const vp = this.getVertexByIndex(pi, holes);
        if (!vp) { this.tess.gluTessEndContour(); this.error = "pushOutline():: BUG: ordmap[n] is not a valid index to vertices[]"; return false; }
        this.tess.gluTessVertex([vp.x, vp.y, 0.0], vp);
      }
      this.tess.gluTessEndContour();
      ++nc;
    }
    if (!nc) { this.error = "pushOutline():: no valid contours available"; return false; }
    return true;
  }

  private checkNContours(holes: boolean): number {
    let nc = 0;
    if (!this.contours.length) return 0;
    for (let i = 0; i < this.contours.length; ++i) {
      if (this.contours[i].length < 3) continue;
      if ((holes && this.areas[i] <= 0.0) || (!holes && this.areas[i] > 0.0)) continue;
      ++nc;
    }
    return nc;
  }

  private pushVertices(holes: boolean): void {
    // push the internally held vertices
    for (let i = 0; i < this.contours.length; ++i) {
      if (this.contours[i].length < 3) continue;
      if ((holes && this.areas[i] <= 0.0) || (!holes && this.areas[i] > 0.0)) continue;
      this.tess.gluTessBeginContour();
      for (const k of this.contours[i]) { const vp = this.vertices[k]; this.tess.gluTessVertex([vp.x, vp.y, 0.0], vp); }
      this.tess.gluTessEndContour();
    }
  }

  private getVertexByIndex(aPointIndex: number, holes: VrmlLayer | null): Vertex3D | null {
    if (aPointIndex < 0 || aPointIndex >= this.idx + this.hidx + this.extraVerts.length) { this.error = "getVertexByIndex():BUG: invalid index"; return null; }
    // vertex is in the vertices[] list
    if (aPointIndex < this.idx) return this.vertices[aPointIndex];
    // vertex is in the extra_verts[] list
    if (aPointIndex >= this.idx + this.hidx) return this.extraVerts[aPointIndex - this.idx - this.hidx];
    // vertex is in the holes object
    if (!holes) { this.error = "getVertexByIndex():BUG: invalid index"; return null; }
    const vp = holes.GetVertexByIndex(aPointIndex);
    if (!vp) { this.error = "getVertexByIndex():FAILED: " + holes.error; return null; }
    return vp;
  }

  GetVertexByIndex(aPointIndex: number): Vertex3D | null {
    const i0 = this.vertices[0].i;
    if (aPointIndex < i0 || aPointIndex >= i0 + this.vertices.length) { this.error = "GetVertexByIndex(): invalid index"; return null; }
    return this.vertices[aPointIndex - i0];
  }

  /** VRML_LAYER::Import: this object's contours pushed into another layer's tessellation as its holes. */
  Import(start: number, aTesselator: GluTess): number {
    if (start < 0) { this.error = "Import(): invalid index ( start < 0 )"; return -1; }
    // renumber from 'start'
    for (const v of this.vertices) { v.i = start++; v.o = -1; }
    // push each contour to the tesselator
    for (const c of this.contours) {
      if (c.length < 3) continue;
      aTesselator.gluTessBeginContour();
      for (const k of c) { const vp = this.vertices[k]; aTesselator.gluTessVertex([vp.x, vp.y, 0.0], vp); }
      aTesselator.gluTessEndContour();
    }
    return start;
  }

  private addTriplet(p0: Vertex3D, p1: Vertex3D, p2: Vertex3D): boolean {
    let dx0 = p1.x - p0.x, dx1 = p2.x - p0.x, dx2 = p2.x - p1.x;
    let dy0 = p1.y - p0.y, dy1 = p2.y - p0.y, dy2 = p2.y - p1.y;
    dx0 *= dx0; dx1 *= dx1; dx2 *= dx2; dy0 *= dy0; dy1 *= dy1; dy2 *= dy2;
    // this number is chosen because we shall only write 9 decimal places at most on the VRML output
    const err = 0.000000001;
    // test if the triangles are degenerate (equal points)
    if (dx0 + dy0 < err) return false;
    if (dx1 + dy1 < err) return false;
    if (dx2 + dy2 < err) return false;
    this.triplets.push([p0.o, p1.o, p2.o]);
    return true;
  }

  addExtraVertex(aXpos: number, aYpos: number, aPlatedHole: boolean): Vertex3D {
    if (this.eidx === 0) this.eidx = this.idx + this.hidx;
    const vertex: Vertex3D = { x: aXpos, y: aYpos, i: this.eidx++, o: -1, pth: aPlatedHole };
    this.extraVerts.push(vertex);
    return vertex;
  }

  private glStart(cmd: number): void { this.glcmd = cmd; this.vlist = []; }
  private glPushVertex(vertex: Vertex3D): void {
    if (vertex.o < 0) { vertex.o = this.ord++; this.ordmap.push(vertex.i); }
    this.vlist.push(vertex);
  }
  private glEnd(): void {
    const vl = this.vlist;
    switch (this.glcmd) {
      case GLU.GL_LINE_LOOP: {
        // add the loop to the list of outlines
        const loop: number[] = [];
        let firstX = 0.0, firstY = 0.0, lastX = 0.0, lastY = 0.0, a = 0.0;
        if (vl.length > 0) { loop.push(vl[0].o); firstX = vl[0].x; firstY = vl[0].y; lastX = firstX; lastY = firstY; }
        for (let i = 1; i < vl.length; ++i) {
          loop.push(vl[i].o);
          const curX = vl[i].x, curY = vl[i].y;
          a += (curX - lastX) * (curY + lastY);
          lastX = curX; lastY = curY;
        }
        a += (firstX - lastX) * (firstY + lastY);
        this.outline.push(loop);
        this.solid.push(a <= 0.0);
        break;
      }
      case GLU.GL_TRIANGLE_FAN:
        // processFan
        if (vl.length >= 3) for (let i = 2; i < vl.length; ++i) this.addTriplet(vl[0], vl[i - 1], vl[i]);
        break;
      case GLU.GL_TRIANGLE_STRIP: {
        // processStrip: each successive triangle has its face order reversed
        if (vl.length < 3) break;
        let flip = false;
        for (let i = 2; i < vl.length; ++i) {
          if (flip) { this.addTriplet(vl[i - 1], vl[i - 2], vl[i]); flip = false; }
          else { this.addTriplet(vl[i - 2], vl[i - 1], vl[i]); flip = true; }
        }
        break;
      }
      case GLU.GL_TRIANGLES:
        // processTri: as per OpenGL specification, any incomplete triangles are to be ignored
        if (vl.length >= 3) for (let i = 2; i < vl.length; i += 3) this.addTriplet(vl[i - 2], vl[i - 1], vl[i]);
        break;
      default:
        break;
    }
    this.vlist = [];
    this.glcmd = 0;
  }

  private vtx(i: number): Vertex3D | null { return this.getVertexByIndex(this.ordmap[i], this.pholes); }

  /** VRML_LAYER::WriteVertices */
  WriteVertices(aZcoord: number, out: Out, aPrecision: number): boolean {
    if (this.ordmap.length < 3) { this.error = "WriteVertices(): not enough vertices"; return false; }
    if (aPrecision < 4) aPrecision = 4;
    let vp = this.vtx(0); if (!vp) return false;
    const strz = fv(aZcoord, aPrecision);
    out.put(fv(vp.x + this.offsetX, aPrecision), " ", fv(vp.y + this.offsetY, aPrecision), " ", strz);
    for (let i = 1; i < this.ordmap.length; ++i) {
      vp = this.vtx(i); if (!vp) return false;
      out.put(i & 1 ? ", " : ",\n", fv(vp.x + this.offsetX, aPrecision), " ", fv(vp.y + this.offsetY, aPrecision), " ", strz);
    }
    return true;
  }

  /** VRML_LAYER::Write3DVertices */
  Write3DVertices(aTopZ: number, aBottomZ: number, out: Out, aPrecision: number): boolean {
    if (this.ordmap.length < 3) { this.error = "Write3DVertices(): insufficient vertices"; return false; }
    if (aPrecision < 4) aPrecision = 4;
    if (aTopZ <= aBottomZ) { this.error = "Write3DVertices(): top <= bottom"; return false; }
    let vp = this.vtx(0); if (!vp) return false;
    let strz = fv(aTopZ, aPrecision);
    out.put(fv(vp.x + this.offsetX, aPrecision), " ", fv(vp.y + this.offsetY, aPrecision), " ", strz);
    let i: number;
    for (i = 1; i < this.ordmap.length; ++i) {
      vp = this.vtx(i); if (!vp) return false;
      out.put(i & 1 ? ", " : ",\n", fv(vp.x + this.offsetX, aPrecision), " ", fv(vp.y + this.offsetY, aPrecision), " ", strz);
    }
    // repeat for the bottom layer
    vp = this.vtx(0)!;
    strz = fv(aBottomZ, aPrecision);
    let endl: boolean;
    if (i & 1) { out.put(", ", fv(vp.x + this.offsetX, aPrecision), " ", fv(vp.y + this.offsetY, aPrecision), " ", strz); endl = false; }
    else { out.put(",\n", fv(vp.x + this.offsetX, aPrecision), " ", fv(vp.y + this.offsetY, aPrecision), " ", strz); endl = true; }
    for (i = 1; i < this.ordmap.length; ++i) {
      vp = this.vtx(i)!;
      out.put(endl ? ", " : ",\n", fv(vp.x + this.offsetX, aPrecision), " ", fv(vp.y + this.offsetY, aPrecision), " ", strz);
      endl = !endl;
    }
    return true;
  }

  /** VRML_LAYER::WriteIndices */
  WriteIndices(aTopFlag: boolean, out: Out): boolean {
    if (!this.triplets.length) { this.error = "WriteIndices(): no triplets (triangular facets) to write"; return false; }
    const t3 = (t: Triplet): string => (aTopFlag ? `${t[0]}, ${t[1]}, ${t[2]}, -1` : `${t[1]}, ${t[0]}, ${t[2]}, -1`);
    let i = 1;
    out.put(t3(this.triplets[0]));
    for (let k = 1; k < this.triplets.length; k++) {
      if ((i++ & 7) === 4) { i = 1; out.put(",\n", t3(this.triplets[k])); }
      else out.put(", ", t3(this.triplets[k]));
    }
    return true;
  }

  /** VRML_LAYER::Write3DIndices */
  Write3DIndices(out: Out, aIncludePlatedHoles = false): boolean {
    if (!this.outline.length) { this.error = "WriteIndices(): no outline available"; return false; }
    let mark: string;
    const holesOnly = !this.triplets.length;
    let i = 1;
    const idx2 = this.ordmap.length;    // index to the bottom vertices
    if (!holesOnly) {
      mark = ",";
      const T = this.triplets;
      // print out the top vertices
      out.put(`${T[0][0]}, ${T[0][1]}, ${T[0][2]}, -1`);
      for (let k = 1; k < T.length; k++) {
        if ((i++ & 7) === 4) { i = 1; out.put(`,\n${T[k][0]}, ${T[k][1]}, ${T[k][2]}, -1`); }
        else out.put(`, ${T[k][0]}, ${T[k][1]}, ${T[k][2]}, -1`);
      }
      // print out the bottom vertices
      for (let k = 0; k < T.length; k++) {
        if ((i++ & 7) === 4) { i = 1; out.put(`,\n${T[k][1] + idx2}, ${T[k][0] + idx2}, ${T[k][2] + idx2}, -1`); }
        else out.put(`, ${T[k][1] + idx2}, ${T[k][0] + idx2}, ${T[k][2] + idx2}, -1`);
      }
    } else mark = " ";
    // print out indices for the walls joining top to bottom
    const wall = (cur: number, last: number): string => (!holesOnly
      ? `${cur}, ${last}, ${cur + idx2}, -1, ${cur + idx2}, ${last}, ${last + idx2}, -1`
      : `${cur}, ${cur + idx2}, ${last}, -1, ${cur + idx2}, ${last + idx2}, ${last}, -1`);
    i = 2;
    for (let curContour = 0; curContour < this.outline.length; curContour++) {
      const cp = this.outline[curContour];
      if (cp.length < 3) continue;
      let lastPoint = cp[0];
      // skip all PTH vertices which are not in a solid outline
      if (!aIncludePlatedHoles && !this.solid[curContour] && this.getVertexByIndex(this.ordmap[lastPoint], this.pholes)!.pth) continue;
      for (let k = 1; k < cp.length; k++) {
        const curPoint = cp[k];
        if ((i++ & 3) === 2) { i = 1; out.put(mark, "\n", wall(curPoint, lastPoint)); }
        else out.put(mark, " ", wall(curPoint, lastPoint));
        mark = ",";
        lastPoint = curPoint;
      }
      // check if the loop needs to be closed
      const curPoint = cp[0]; lastPoint = cp[cp.length - 1];
      if ((i++ & 3) === 2) out.put(",\n", wall(curPoint, lastPoint));
      else out.put(", ", wall(curPoint, lastPoint));
    }
    return true;
  }

  /** VRML_LAYER::Get3DTriangles */
  Get3DTriangles(verts: number[], plane: number[], side: number[], aTopZ: number, aBotZ: number): boolean {
    verts.length = 0; plane.length = 0; side.length = 0;
    if (this.ordmap.length < 3 || !this.outline.length) return false;
    if (aTopZ <= aBotZ) { const t = aBotZ; aBotZ = aTopZ; aTopZ = t; }
    if (!this.vtx(0)) return false;
    const vsize = this.ordmap.length;
    // top vertices
    for (let i = 0; i < vsize; ++i) { const vp = this.vtx(i); if (!vp) { verts.length = 0; return false; } verts.push(vp.x + this.offsetX, vp.y + this.offsetY, aTopZ); }
    // bottom vertices
    for (let i = 0; i < vsize; ++i) { const vp = this.vtx(i)!; verts.push(vp.x + this.offsetX, vp.y + this.offsetY, aBotZ); }
    const holesOnly = !this.triplets.length;
    if (!holesOnly) {
      const bot: number[] = [];
      for (const t of this.triplets) { plane.push(t[0], t[1], t[2]); bot.push(t[1] + vsize, t[0] + vsize, t[2] + vsize); }
      plane.push(...bot);
    }
    // compile indices for the walls joining top to bottom
    const wall = (cur: number, last: number): void => {
      if (!holesOnly) side.push(cur, last, cur + vsize, cur + vsize, last, last + vsize);
      else side.push(cur, cur + vsize, last, cur + vsize, last + vsize, last);
    };
    for (const cp of this.outline) {
      if (cp.length < 3) continue;
      let lastPoint = cp[0];
      for (let k = 1; k < cp.length; k++) { wall(cp[k], lastPoint); lastPoint = cp[k]; }
      // check if the loop needs to be closed
      wall(cp[0], cp[cp.length - 1]);
    }
    return true;
  }

  /** VRML_LAYER::Get2DTriangles */
  Get2DTriangles(verts: number[], plane: number[], aHeight: number, aTopPlane: boolean): boolean {
    verts.length = 0; plane.length = 0;
    if (this.ordmap.length < 3 || !this.outline.length) return false;
    if (!this.vtx(0)) return false;
    for (let i = 0; i < this.ordmap.length; ++i) { const vp = this.vtx(i); if (!vp) { verts.length = 0; return false; } verts.push(vp.x + this.offsetX, vp.y + this.offsetY, aHeight); }
    if (!this.triplets.length) return false;
    for (const t of this.triplets) { if (aTopPlane) plane.push(t[0], t[1], t[2]); else plane.push(t[1], t[0], t[2]); }
    return true;
  }
}

// ------------------------------------------------------------------ the scene graph and S3D::WriteVRML (3d-viewer/3d_cache/sg)

type V3 = [number, number, number];
/** sg_node.cpp node_names, in S3D::SGTYPES order */
type SGType = "TXFM" | "APP" | "COL" | "COLIDX" | "FACE" | "COORD" | "COORDIDX" | "NORM" | "SHAPE";
abstract class SGNode {
  abstract readonly type: SGType;
  parent: SGNode | null = null; name = ""; written = false;
  getName(w: SGWriter): string { if (!this.name) this.name = w.nextName(this.type); return this.name; }
}
/** SGVECTOR: normalized on construction, (0,0,1) when too small to believe */
function sgVector(x: number, y: number, z: number): V3 {
  const dx = x * x, dy = y * y, dz = z * z; const dv2 = Math.sqrt(dx + dy + dz);
  if (dx + dy + dz < 1e-8) return [0.0, 0.0, 1.0];
  return [x / dv2, y / dv2, z / dv2];
}
class SGTransform extends SGNode {
  readonly type = "TXFM";
  center: V3 = [0, 0, 0]; rotationAxis: V3 = [0, 0, 1]; rotationAngle = 0.0; scale: V3 = [1.0, 1.0, 1.0]; scaleAxis: V3 = [0, 0, 1]; scaleAngle = 0.0; translation: V3 = [0, 0, 0];
  transforms: SGTransform[] = []; rtransforms: SGTransform[] = []; shapes: SGShape[] = []; rshapes: SGShape[] = [];
  constructor(parent: SGTransform | null) { super(); if (parent) parent.addChild(this); }
  addChild(n: SGTransform | SGShape): void { n.parent = this; if (n instanceof SGTransform) this.transforms.push(n); else this.shapes.push(n); }
  addRef(n: SGTransform | SGShape): void { if (n instanceof SGTransform) this.rtransforms.push(n); else this.rshapes.push(n); }
  /** IFSG_TRANSFORM::AddChildNode / AddRefNode as the exporter picks them: a child when the node has no parent yet */
  attach(n: SGTransform | SGShape): void { if (!n.parent) this.addChild(n); else this.addRef(n); }
}
class SGAppearance extends SGNode {
  readonly type = "APP";
  // defaults in accord with VRML2.0 spec (float members)
  ambient: V3 = [Math.fround(0.05317), Math.fround(0.17879), Math.fround(0.01804)]; shininess = Math.fround(0.2); transparency = 0; diffuse: V3 = [Math.fround(0.8), Math.fround(0.8), Math.fround(0.8)];
  emissive: V3 = [0, 0, 0]; specular: V3 = [0, 0, 0];
  setColor(which: "ambient" | "diffuse" | "emissive" | "specular", r: number, g: number, b: number): void {
    r = Math.fround(r); g = Math.fround(g); b = Math.fround(b);
    // SGCOLOR::checkRange: each channel within 0..1
    if (r < 0 || r > 1 || g < 0 || g > 1 || b < 0 || b > 1) return;
    this[which] = [r, g, b];
  }
}
class SGCoords extends SGNode { readonly type = "COORD"; coords: V3[] = []; }
class SGNormals extends SGNode { readonly type = "NORM"; norms: V3[] = []; }
class SGCoordIndex extends SGNode { readonly type = "COORDIDX"; index: number[] = []; }
class SGFaceSet extends SGNode {
  readonly type = "FACE";
  coords: SGCoords | null = null; coordIndices: SGCoordIndex | null = null; normals: SGNormals | null = null;
}
class SGShape extends SGNode {
  readonly type = "SHAPE";
  appearance: SGAppearance | null = null; rappearance: SGAppearance | null = null; faceSet: SGFaceSet | null = null;
  constructor(parent: SGTransform | null) { super(); if (parent) parent.addChild(this); }
  /** a colour node: a child when it has no parent yet, else a reference */
  attachColor(a: SGAppearance): void { if (!a.parent) { a.parent = this; this.appearance = a; } else this.rappearance = a; }
  newFaceSet(): SGFaceSet { const f = new SGFaceSet(); f.parent = this; this.faceSet = f; return f; }
}

/** S3D::WriteVRML( aFileName, overwrite, aTopNode, reuse, renameNodes ) */
class SGWriter {
  private counts = new Map<SGType, number>();
  out = "";
  nextName(t: SGType): string { const n = this.counts.get(t) ?? 1; this.counts.set(t, n + 1); return `${t}_${n}`; }
  // SGNODE::ReNameNodes per node type
  private renameT(t: SGTransform): void {
    t.written = false; t.name = ""; t.getName(this);
    for (const s of t.shapes) this.renameS(s);
    for (const c of t.transforms) this.renameT(c);
  }
  private renameS(s: SGShape): void {
    s.written = false; s.name = ""; s.getName(this);
    if (s.appearance) { s.appearance.written = false; s.appearance.name = ""; s.appearance.getName(this); }
    const f = s.faceSet;
    if (f) {
      f.written = false; f.name = ""; f.getName(this);
      for (const n of [f.coords, f.coordIndices, f.normals]) if (n) { n.written = false; n.name = ""; n.getName(this); }
    }
  }
  private pt(p: V3): string { return formatFloat(p[0]) + " " + formatFloat(p[1]) + " " + formatFloat(p[2]); }
  private orient(a: V3, r: number): string { return this.pt(a) + " " + formatFloat(r); }
  /** SCENEGRAPH::WriteVRML */
  private writeT(t: SGTransform, reuse: boolean): boolean {
    if (!t.transforms.length && !t.rtransforms.length && !t.shapes.length && !t.rshapes.length) return false;
    if (reuse) {
      if (!t.written) { this.out += "DEF " + t.getName(this) + " Transform {\n"; t.written = true; }
      else { this.out += "USE " + t.getName(this) + "\n"; return true; }
    } else this.out += " Transform {\n";
    // convert center and translation to 1VRML unit = 0.1 inch
    const k = (p: V3): V3 => [p[0] / 2.54, p[1] / 2.54, p[2] / 2.54];
    this.out += "  center " + this.pt(k(t.center)) + "\n";
    this.out += "  rotation " + this.orient(t.rotationAxis, t.rotationAngle) + "\n";
    this.out += "  scale " + this.pt(t.scale) + "\n";
    this.out += "  scaleOrientation " + this.orient(t.scaleAxis, t.scaleAngle) + "\n";
    this.out += "  translation " + this.pt(k(t.translation)) + "\n";
    this.out += " children [\n";
    for (const c of t.transforms) this.writeT(c, reuse);
    for (const c of t.rtransforms) this.writeT(c, reuse);
    for (const s of t.shapes) this.writeS(s, reuse);
    for (const s of t.rshapes) this.writeS(s, reuse);
    this.out += "] }\n";
    return true;
  }
  /** SGSHAPE::WriteVRML */
  private writeS(s: SGShape, reuse: boolean): boolean {
    if (!s.appearance && !s.rappearance && !s.faceSet) return false;
    if (reuse) {
      if (!s.written) { this.out += "DEF " + s.getName(this) + " Shape {\n"; s.written = true; }
      else { this.out += " USE " + s.getName(this) + "\n"; return true; }
    } else this.out += " Shape {\n";
    if (s.appearance) this.writeA(s.appearance, reuse);
    if (s.rappearance) this.writeA(s.rappearance, reuse);
    if (s.faceSet) this.writeF(s.faceSet, reuse);
    this.out += "}\n";
    return true;
  }
  /** SGAPPEARANCE::WriteVRML */
  private writeA(a: SGAppearance, reuse: boolean): void {
    if (reuse) {
      if (!a.written) { this.out += " appearance DEF " + a.getName(this) + " Appearance {\n"; a.written = true; }
      else { this.out += " appearance USE " + a.getName(this) + "\n"; return; }
    } else this.out += " appearance Appearance {\n";
    this.out += "  material Material {\n";
    let amb = Math.fround(0.212671 * a.ambient[0] + 0.71516 * a.ambient[1] + 0.072169 * a.ambient[2]);
    let den = Math.fround(0.212671 * a.diffuse[0] + 0.71516 * a.diffuse[1] + 0.072169 * a.diffuse[2]);
    if (den < Math.fround(0.004)) den = Math.fround(0.004);
    amb = Math.fround(amb / den);
    if (amb > 1.0) amb = 1.0;
    this.out += "   ambientIntensity " + formatFloat(amb) + "\n";
    this.out += "   diffuseColor " + this.pt(a.diffuse) + "\n";
    this.out += "   emissiveColor " + this.pt(a.emissive) + "\n";
    this.out += "   shininess " + formatFloat(a.shininess) + "\n";
    this.out += "   specularColor " + this.pt(a.specular) + "\n";
    this.out += "   transparency " + formatFloat(a.transparency) + "\n";
    this.out += "} }\n";
  }
  /** SGFACESET::WriteVRML */
  private writeF(fs: SGFaceSet, reuse: boolean): boolean {
    if (!fs.coords || !fs.coordIndices) return false;
    if (reuse) {
      if (!fs.written) { this.out += " geometry DEF " + fs.getName(this) + " IndexedFaceSet {\n"; fs.written = true; }
      else { this.out += "USE " + fs.getName(this) + "\n"; return true; }
    } else this.out += " geometry IndexedFaceSet {\n";
    this.writeCoords(fs.coords, reuse);
    this.writeIndex(fs.coordIndices);
    if (fs.normals) this.out += "  normalPerVertex TRUE\n";
    if (fs.normals) this.writeNormals(fs.normals, reuse);
    this.out += "}\n";
    return true;
  }
  /** a list of points two to a line, as SGCOORDS / SGNORMALS write them */
  private list(items: string[]): void {
    let nline = false;
    for (let i = 0; i < items.length;) {
      this.out += items[i]; ++i;
      if (i < items.length) { this.out += ","; if (nline) { this.out += "\n  "; nline = false; } else nline = true; }
    }
    this.out += "] }\n";
  }
  /** SGCOORDS::WriteVRML: 1 VRML unit = 0.1 inch as per legacy kicad expectations */
  private writeCoords(c: SGCoords, reuse: boolean): void {
    if (!c.coords.length) return;
    if (reuse) {
      if (!c.written) { this.out += "  coord DEF " + c.getName(this) + " Coordinate { point [\n  "; c.written = true; }
      else { this.out += "  coord USE " + c.getName(this) + "\n"; return; }
    } else this.out += "  coord Coordinate { point [\n  ";
    this.list(c.coords.map((p) => this.pt([p[0] / 2.54, p[1] / 2.54, p[2] / 2.54])));
  }
  /** SGNORMALS::WriteVRML */
  private writeNormals(n: SGNormals, reuse: boolean): void {
    if (!n.norms.length) return;
    if (reuse) {
      if (!n.written) { this.out += "  normal DEF " + n.getName(this) + " Normal { vector [\n  "; n.written = true; }
      else { this.out += "  normal USE " + n.getName(this) + "\n"; return; }
    } else this.out += "  normal Normal { vector [\n  ";
    this.list(n.norms.map((v) => this.pt(v)));
  }
  /** SGINDEX::writeCoordIndex: eight triangles to a line */
  private writeIndex(ix: SGCoordIndex): void {
    const index = ix.index; const n = index.length;
    if (!n || n % 3 !== 0) return;
    this.out += " coordIndex [\n  ";
    let nv0 = 0, nv1 = 0;
    for (let i = 0; i < n;) {
      this.out += String(index[i]); ++i;
      if (++nv0 === 3) { this.out += ",-1"; ++nv1; nv0 = 0; }
      if (i < n) { this.out += ","; if (nv1 === 8) { nv1 = 0; this.out += "\n  "; } }
    }
    this.out += "]\n";
  }
  /** S3D::WriteVRML with renameNodes: the node counters back to 1 (ResetNodeIndex), the tree renamed, then written */
  write(top: SGTransform, reuse: boolean): string {
    this.out = "#VRML V2.0 utf8\n";
    this.counts.clear();
    this.renameT(top);
    this.writeT(top, reuse);
    return this.out;
  }
}

/** S3D::CalcTriNorm */
function calcTriNorm(p1: V3, p2: V3, p3: V3): V3 {
  if (degenerate(p1, p2, p3)) return sgVector(0.0, 0.0, 1.0);
  const ax = p2[0] - p1[0], ay = p2[1] - p1[1], az = p2[2] - p1[2], bx = p3[0] - p1[0], by = p3[1] - p1[1], bz = p3[2] - p1[2];
  return sgVector(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
}
/** S3D::degenerate */
function degenerate(a: V3, b: V3, c: V3): boolean {
  const d = (p: V3, q: V3): number => { const dx = q[0] - p[0], dy = q[1] - p[1], dz = q[2] - p[2]; return dx * dx + dy * dy + dz * dz; };
  return d(a, b) < 1e-15 || d(a, c) < 1e-15 || d(b, c) < 1e-15;
}
/** S3D::CalcTriangleNormals (SGFACESET::CalcNormals): per vertex, the sum of its triangles' area-weighted normals */
function calcTriangleNormals(coords: V3[], index: number[]): V3[] | null {
  if (coords.length < 3 || !index.length || index.length % 3) return null;
  const vmap = new Map<number, V3[]>();
  for (let i = 0; i < index.length;) {
    const p1 = index[i++], p2 = index[i++], p3 = index[i++];
    if (p1 < 0 || p1 >= coords.length || p2 < 0 || p2 >= coords.length || p3 < 0 || p3 >= coords.length) return null;
    const a = coords[p1], b = coords[p2], c = coords[p3];
    let tri: V3 = [0, 0, 0];
    if (!degenerate(a, b, c)) { const ax = b[0] - a[0], ay = b[1] - a[1], az = b[2] - a[2], bx = c[0] - a[0], by = c[1] - a[1], bz = c[2] - a[2]; tri = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx]; }
    for (const p of [p1, p2, p3]) { const l = vmap.get(p); if (l) l.push(tri); else vmap.set(p, [tri]); }
  }
  const norms: V3[] = []; let idx = 0;
  // std::map: ascending vertex index
  for (const item of Array.from(vmap.keys()).sort((x, y) => x - y)) {
    // assign any skipped coordinates a normal of (0,0,1)
    while (item > idx) { norms.push(sgVector(0, 0, 1)); ++idx; }
    let n: V3 = [0.0, 0.0, 0.0];
    for (const t of vmap.get(item)!) n = [n[0] + t[0], n[1] + t[1], n[2] + t[2]];
    norms.push(sgVector(n[0], n[1], n[2]));
    ++idx;
  }
  return norms.length === coords.length ? norms : null;
}

/**
 * A tessellated model as the scene graph KiCad's STEP plugin hands the 3D cache (plugins/3d/oce/loadmodel.cpp
 * processFace and GetColor): under one transform, a shape per colour with its appearance (shininess 0.1, specular
 * 0.12, ambient 0.1, the colour as diffuse) and a face set of millimetre coordinates, triangle indices and the
 * normals SGFACESET::CalcNormals computes.
 */
function meshScene(mesh: ModelMesh): SGTransform {
  const top = new SGTransform(null);
  const groups = new Map<string, number[]>();
  for (let t = 0; t + 2 < mesh.idx.length; t += 3) {
    const v = mesh.idx[t]; const key = `${mesh.col[v * 3]} ${mesh.col[v * 3 + 1]} ${mesh.col[v * 3 + 2]}`;
    let g = groups.get(key); if (!g) { g = []; groups.set(key, g); } g.push(t);
  }
  for (const [key, tris] of groups) {
    const [r, g, b] = key.split(" ").map(Number);
    const shape = new SGShape(top);
    const fs = shape.newFaceSet();
    const coords = new SGCoords(); coords.parent = fs; fs.coords = coords;
    const ci = new SGCoordIndex(); ci.parent = fs; fs.coordIndices = ci;
    const app = new SGAppearance();
    app.shininess = Math.fround(0.1); app.setColor("specular", 0.12, 0.12, 0.12); app.setColor("ambient", 0.1, 0.1, 0.1); app.setColor("diffuse", r, g, b); app.transparency = Math.fround(1.0 - 1.0);
    shape.attachColor(app);
    const remap = new Map<number, number>();
    for (const t of tris) for (let j = 0; j < 3; j++) {
      const v = mesh.idx[t + j]; let i = remap.get(v);
      if (i === undefined) { i = coords.coords.length; remap.set(v, i); coords.coords.push([mesh.pos[v * 3], mesh.pos[v * 3 + 1], mesh.pos[v * 3 + 2]]); }
      ci.index.push(i);
    }
    const norms = calcTriangleNormals(coords.coords, ci.index);
    if (norms) { const n = new SGNormals(); n.parent = fs; n.norms = norms; fs.normals = n; }
  }
  return top;
}

/** One model file as S3D::WriteVRML( dstFile, true, mod3d, m_ReuseDef, true ) writes it (0.1 inch units). */
export function meshVrml(mesh: ModelMesh, _name?: string): string {
  return new SGWriter().write(meshScene(mesh), true);
}

// ------------------------------------------------------------------ the exporter

/** The board's own (embedded_files …): where a board KiCad saved keeps its footprints' embedded models. */
const boardFiles = (m: BoardModel): SNode | null => (m.doc as KDoc & { embeddedFiles?: SNode | null }).embeddedFiles || null;

/** The models a board's footprints name, for the caller to have their meshes ready: one entry per file. */
export function vrmlModels(m: BoardModel): ModelRef[] {
  const seen = new Set<string>(); const out: ModelRef[] = [];
  for (const fp of m.footprints) for (const r of footprintModels(fp.node, true, boardFiles(m))) if (!seen.has(r.url)) { seen.add(r.url); out.push(r); }
  return out;
}

/** wxFileName::GetName of the model: the file's name without folder or extension. */
const stemOf = (r: ModelRef): string => r.name.replace(/^.*[\/\\]/, "").replace(/\.(step|stp|wrl|wrz)$/i, "").replace(/[^A-Za-z0-9_.+\- ]/g, "_");

/** geometry_utils.cpp GetArcToSegmentCount (aRadius and aErrorMax are int: the C++ truncates what it is handed) */
function getArcToSegmentCount(aRadius: number, aErrorMax: number, arcDeg: number): number {
  aRadius = Math.max(1, trunc(aRadius)); aErrorMax = Math.max(1, trunc(aErrorMax));
  // error relative to the radius value
  const relError = aErrorMax / aRadius;
  // minimal arc increment in degrees
  let arcIncrement = 180 / Math.PI * Math.acos(1.0 - relError) * 2;
  // std::min( 360.0 / MIN_SEGCOUNT_FOR_CIRCLE, arc_increment ): (b < a) ? b : a, so a NaN keeps the 45 degrees
  arcIncrement = arcIncrement < 360.0 / 8 ? arcIncrement : 360.0 / 8;
  const segCount = Math.round(Math.abs(arcDeg) / arcIncrement);
  return Math.max(segCount, 2);
}

/** trigo.cpp RotatePoint( double*, double*, EDA_ANGLE ): exact at the quarter turns */
function rotatePoint(x: number, y: number, deg: number): [number, number] {
  let a = deg; while (a < 0) a += 360; while (a >= 360) a -= 360;
  if (a === 0) return [x, y];
  if (a === 90) return [y, -x];
  if (a === 180) return [-x, -y];
  if (a === 270) return [-y, x];
  const rad = a * (Math.PI / 180.0);
  const sinus = a === 45 || a === 135 ? Math.SQRT1_2 : a === 225 || a === 315 ? -Math.SQRT1_2 : Math.sin(rad);
  const cosinus = a === 45 || a === 315 ? Math.SQRT1_2 : a === 135 || a === 225 ? -Math.SQRT1_2 : Math.cos(rad);
  return [y * sinus + x * cosinus, y * cosinus - x * sinus];
}

/** EDA_ANGLE( VECTOR2D ): exact at the axes and diagonals, else atan2 in degrees */
function vectorAngle(x: number, y: number): number {
  if (x === 0 && y === 0) return 0;
  if (y === 0) return x >= 0 ? 0 : -180;
  if (x === 0) return y >= 0 ? 90 : -90;
  if (x === y) return x >= 0 ? 45 : -180 + 45;
  if (x === -y) return x >= 0 ? -45 : 180 - 45;
  return Math.atan2(y, x) * 180.0 / Math.PI;
}
/** util.h KiROUND: to the nearest, halves away from zero */
const kiRound = (v: number): number => (v < 0 ? -Math.round(-v) : Math.round(v));
/** trigo.cpp RotatePoint( VECTOR2I&, EDA_ANGLE ): rotatePoint rounded to the nanometre (KiROUND) */
const rotateIU = (x: number, y: number, deg: number): [number, number] => { const r = rotatePoint(x, y, deg); return [kiRound(r[0]), kiRound(r[1])]; };
/**
 * convert_basic_shapes_to_polygon.cpp TransformOvalToPolygon( …, aError, ERROR_INSIDE ), what
 * BOARD::ConvertBrdLayerToPolygonalContours makes of a straight track (PCB_TRACK::TransformShapeToPolygon): the round
 * ends on the true radius (so inside the outline), built along +X, turned and moved into place.  Board nanometres in
 * and out.  The clamp to the segment's box (BooleanIntersection) cuts nothing when the radius is not pushed out.
 */
function ovalInsideIU(sx: number, sy: number, ex: number, ey: number, width: number, error: number, minSegCount = 0): [number, number][] {
  const radius = trunc(width / 2);
  let numSegs = Math.max(minSegCount, getArcToSegmentCount(radius, error, 360));
  // Round up to 8 to make segment approximations align properly at 45-degrees
  numSegs = trunc((numSegs + 7) / 8) * 8;
  const delta = 360 / numSegs;
  // normalize the position in order to have endp.x >= 0
  let px = ex - sx, py = ey - sy, ox = sx, oy = sy;
  if (px < 0) { px = sx - ex; py = sy - ey; ox = ex; oy = ey; }
  const deltaAngle = vectorAngle(px, py);
  const segLen = Math.round(Math.hypot(px, py));
  const poly: [number, number][] = [[segLen, radius]];
  for (let a = delta / 2; a < 180; a += delta) { const c = rotateIU(0, radius, a); poly.push([c[0] + segLen, c[1]]); }
  poly.push([segLen, -radius], [0, -radius]);
  for (let a = delta / 2; a < 180; a += delta) poly.push(rotateIU(0, -radius, a));
  poly.push([0, radius]);
  // Rotate and move the polygon to its right location
  return poly.map((q) => { const r = rotateIU(q[0], q[1], -deltaAngle); return [r[0] + ox, r[1] + oy] as [number, number]; });
}

// ---------------------------------------------------------------- the shapes BOARD::ConvertBrdLayerToPolygonalContours makes
// Board nanometres, Y down, as libs/kimath/src/convert_basic_shapes_to_polygon.cpp builds them.  The exporter only ever
// asks for ERROR_INSIDE; the outside branches that need nothing else are ported too (ConvertArcToPolyline's inner edge).
type IPt = [number, number];
/** EDA_ANGLE::Sin / Cos: exact at the axes and diagonals of the normalised angle, else of the angle as held */
const eNorm = (deg: number): number => { let a = deg; if (Math.abs(a) >= 720) a = (a % 360) + Math.sign(a) * 360; while (a < -0.0) a += 360; while (a >= 360) a -= 360; return a; };
const DEG_TO_RAD = Math.PI / 180.0;
function eSin(deg: number): number {
  const t = eNorm(deg);
  if (t === 0 || t === 180) return 0;
  if (t === 45 || t === 135) return Math.SQRT1_2;
  if (t === 225 || t === 315) return -Math.SQRT1_2;
  if (t === 90) return 1; if (t === 270) return -1;
  return Math.sin(deg * DEG_TO_RAD);
}
function eCos(deg: number): number {
  const t = eNorm(deg);
  if (t === 0) return 1; if (t === 180) return -1;
  if (t === 90 || t === 270) return 0;
  if (t === 45 || t === 315) return Math.SQRT1_2;
  if (t === 135 || t === 225) return -Math.SQRT1_2;
  return Math.cos(deg * DEG_TO_RAD);
}
/** EDA_ANGLE( value, RADIANS_T ) in degrees */
const radToDeg = (r: number): number => r / DEG_TO_RAD;
/** util.cpp rescale( int64_t … ): a * b / c to the nearest, on 128 bits */
function rescale64(a: number, b: number, c: number): number {
  const n = BigInt(a) * BigInt(b), d = BigInt(c), h = d / 2n;
  return Number((n < 0n) !== (d < 0n) ? (n - h) / d : (n + h) / d);
}
/** VECTOR2I::Resize( int ) */
function resizeIU(x: number, y: number, len: number): IPt {
  len = trunc(len);
  if (x === 0 && y === 0) return [0, 0];
  let nx: number, ny: number;
  if (Math.abs(x) === Math.abs(y)) nx = ny = Math.abs(len) * Math.SQRT1_2;
  else {
    const xs = x * x, ys = y * y, ls = xs + ys, ns = len * len;
    nx = Math.sqrt(rescale64(ns, xs, ls)); ny = Math.sqrt(rescale64(ns, ys, ls));
  }
  const s = Math.sign(len);
  return [(x < 0 ? -kiRound(nx) : kiRound(nx)) * s, (y < 0 ? -kiRound(ny) : kiRound(ny)) * s];
}
/** SEG( a, b ).ReflectPoint( p ) */
function reflectIU(a: IPt, b: IPt, p: IPt): IPt {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy, t = dx * (p[0] - a[0]) + dy * (p[1] - a[1]);
  if (!l2) return [p[0], p[1]];
  const cx = a[0] + rescale64(t, dx, l2), cy = a[1] + rescale64(t, dy, l2);
  return [2 * cx - p[0], 2 * cy - p[1]];
}
/** geometry_utils.cpp CircleToEndSegmentDeltaRadius */
function circleToEndSegmentDeltaRadius(aRadius: number, aSegCount: number): number {
  if (aSegCount <= 2) aSegCount = 3;
  const alpha = Math.PI / aSegCount;
  return kiRound(Math.abs(aRadius * (1 - 1 / Math.cos(alpha))));
}

/** TransformCircleToPolygon( SHAPE_POLY_SET&, …, ERROR_INSIDE ): the corners from half a step on, the first repeated */
function circleInsideIU(cx: number, cy: number, radius: number, error: number, minSegCount = 0): IPt[] {
  let numSegs = Math.max(minSegCount, getArcToSegmentCount(radius, error, 360));
  numSegs = trunc((numSegs + 7) / 8) * 8;
  const delta = 360 / numSegs; const out: IPt[] = [];
  for (let a = delta / 2; a < 360; a += delta) { const c = rotateIU(radius, 0, a); out.push([c[0] + cx, c[1] + cy]); }
  const c = rotateIU(radius, 0, delta / 2); out.push([c[0] + cx, c[1] + cy]);
  return out;
}

interface RoundedCorner { x: number; y: number; r: number }
/** CornerListToPolygon( …, ERROR_INSIDE ): corners clockwise on screen, no concave one, no duplicates */
function cornerListInsideIU(corners: RoundedCorner[], aInflate: number, aError: number): IPt[] {
  const out: IPt[] = [];
  let incoming: IPt = [corners[0].x - corners[corners.length - 1].x, corners[0].y - corners[corners.length - 1].y];
  for (let n = 0, count = corners.length; n < count; n++) {
    const cur = corners[n], next = corners[(n + 1) % count];
    const outgoing: IPt = [next.x - cur.x, next.y - cur.y];
    if (!(aInflate || cur.r)) out.push([cur.x, cur.y]);
    else {
      let corner: IPt = [cur.x, cur.y]; let radius = cur.r;
      let endAngle: number, tanAngle2: number;
      if ((incoming[0] === 0 && outgoing[1] === 0) || (incoming[1] === 0 && outgoing[0] === 0)) { endAngle = 90; tanAngle2 = 1.0; }
      else {
        const cosNum = incoming[0] * outgoing[0] + incoming[1] * outgoing[1];
        const cosDen = Math.round(Math.hypot(incoming[0], incoming[1])) * Math.round(Math.hypot(outgoing[0], outgoing[1]));
        const angle = Math.acos(cosNum / cosDen);
        tanAngle2 = Math.tan((Math.PI - angle) / 2);
        endAngle = radToDeg(angle);
      }
      if (aInflate && tanAngle2) {
        radius += aInflate;
        const a = resizeIU(incoming[0], incoming[1], aInflate / tanAngle2), b = resizeIU(-incoming[1], incoming[0], -aInflate);
        corner = [corner[0] + a[0] + b[0], corner[1] + a[1] + b[1]];
      }
      // Ensure 16+ segments per 360deg and ensure first & last segment are the same size
      const numSegs = Math.max(16, getArcToSegmentCount(radius, aError, 360));
      const angDelta = 360 / numSegs;
      let lastSeg = endAngle;
      if (lastSeg > 0) { while (lastSeg > angDelta) lastSeg -= angDelta; } else { while (lastSeg < -angDelta) lastSeg += angDelta; }
      let angPos = lastSeg === 0 ? angDelta : (angDelta + lastSeg) / 2;
      const arcTransitionDistance = tanAngle2 > 0 ? radius / tanAngle2 : 0;
      const t = resizeIU(incoming[0], incoming[1], arcTransitionDistance);
      const arcStart: IPt = [corner[0] - t[0], corner[1] - t[1]];
      const pr = resizeIU(-incoming[1], incoming[0], radius);
      const arcCenter: IPt = [arcStart[0] + pr[0], arcStart[1] + pr[1]];
      const arcEnd = reflectIU(corner, arcCenter, arcStart);
      const ox = arcStart[0] - arcCenter[0], oy = arcStart[1] - arcCenter[1];
      out.push(arcStart);
      for (; angPos < endAngle; angPos += angDelta) { const p = rotateIU(ox, oy, -angPos); out.push([p[0] + arcCenter[0], p[1] + arcCenter[1]]); }
      out.push(arcEnd);
    }
    incoming = outgoing;
  }
  return out;
}
const placeIU = (pts: IPt[], deg: number, x: number, y: number): IPt[] => pts.map((p) => { const q = deg ? rotateIU(p[0], p[1], deg) : p; return [q[0] + x, q[1] + y] as IPt; });

/** TransformTrapezoidToPolygon( …, ERROR_INSIDE ) for aInflate >= 0 (FOOTPRINT::TransformPadsToPolySet never hands it less) */
function trapezoidInsideIU(x: number, y: number, sw: number, sh: number, deg: number, aDeltaX: number, aDeltaY: number, aInflate: number, aError: number): IPt[] {
  const sx = trunc(sw / 2), sy = trunc(sh / 2);
  let corners: RoundedCorner[] = [
    { x: -sx + aDeltaY, y: -sy - aDeltaX, r: 0 }, { x: sx - aDeltaY, y: -sy + aDeltaX, r: 0 },
    { x: sx + aDeltaY, y: sy - aDeltaX, r: 0 }, { x: -sx - aDeltaY, y: sy + aDeltaX, r: 0 }];
  if (Math.abs(aDeltaY) === Math.abs(sx) || Math.abs(aDeltaX) === Math.abs(sy)) corners = removeDuplicateCorners(corners);
  return placeIU(cornerListInsideIU(corners, aInflate, aError), deg, x, y);
}
/** CornerListRemoveDuplicates */
function removeDuplicateCorners(c: RoundedCorner[]): RoundedCorner[] {
  const out = c.slice(); let prev = [out[0].x, out[0].y];
  for (let pos = out.length - 1; pos >= 0; pos--) {
    if (out[pos].x === prev[0] && out[pos].y === prev[1]) out.splice(pos, 1); else prev = [out[pos].x, out[pos].y];
  }
  return out;
}
/** pad_shapes.h RECT_CHAMFER_POSITIONS, by the names the file writes */
const CHAMFER_BIT: Record<string, number> = { top_left: 1, top_right: 2, bottom_left: 4, bottom_right: 8 };
/** TransformRoundChamferedRectToPolygon( …, ERROR_INSIDE ) for aInflate >= 0 */
function roundChamferedRectInsideIU(x: number, y: number, sw: number, sh: number, deg: number, radius: number, chamferRatio: number, chamferCorners: number, aInflate: number, aError: number): IPt[] {
  const sx = trunc(sw / 2), sy = trunc(sh / 2);
  let corners: RoundedCorner[] = [{ x: -sx, y: -sy, r: radius }, { x: sx, y: -sy, r: radius }, { x: sx, y: sy, r: radius }, { x: -sx, y: sy, r: radius }];
  if (chamferCorners) {
    let chamferCnt = 0; for (let b = chamferCorners; b; b >>= 1) chamferCnt += b & 1;
    const shorterSide = Math.min(sw, sh);
    const chamfer = Math.max(0, kiRound(chamferRatio * shorterSide));
    const chamId = [1, 2, 8, 4];
    const sign = [0, 1, -1, 0, 0, -1, 1, 0];
    for (let cc = 0, pos = 0; cc < 4; cc++, pos++) {
      if (!(chamferCorners & chamId[cc])) continue;
      corners[pos].r = 0;
      if (chamfer === 0) continue;
      corners.splice(pos + 1, 0, { ...corners[pos] });
      corners[pos].x += sign[(2 * cc) & 7] * chamfer;
      corners[pos].y += sign[(2 * cc - 2) & 7] * chamfer;
      corners[pos + 1].x += sign[(2 * cc + 1) & 7] * chamfer;
      corners[pos + 1].y += sign[(2 * cc - 1) & 7] * chamfer;
      pos++;
    }
    if (chamferCnt > 1 && 2 * chamfer >= shorterSide) corners = removeDuplicateCorners(corners);
  }
  return placeIU(cornerListInsideIU(corners, aInflate, aError), deg, x, y);
}

/** arc_chord_params.cpp ARC_CHORD_PARAMS::Compute */
interface ChordParams { halfChord: number; ux: number; uy: number; nx: number; ny: number; sagitta: number; radius: number; centerOffset: number; midx: number; midy: number }
function chordParams(s: IPt, m: IPt, e: IPt): ChordParams | null {
  const dx = e[0] - s[0], dy = e[1] - s[1];
  const chordLen = Math.sqrt(dx * dx + dy * dy);
  if (chordLen <= 0.0) return null;
  const mx = m[0] - s[0], my = m[1] - s[1];
  const cross = mx * dy - my * dx;
  if (cross === 0.0) return null;
  const sagitta = Math.abs(cross) / chordLen;
  if (sagitta <= 0.0) return null;
  const halfChord = chordLen / 2.0;
  const radius = (halfChord * halfChord + sagitta * sagitta) / (2.0 * sagitta);
  if (radius <= 0.0) return null;
  const ux = dx / chordLen, uy = dy / chordLen;
  let nx = -uy, ny = ux;
  if (cross < 0.0) { nx = -nx; ny = -ny; }
  return { halfChord, ux, uy, nx, ny, sagitta, radius, centerOffset: radius - sagitta, midx: (s[0] + e[0]) * 0.5, midy: (s[1] + e[1]) * 0.5 };
}
const chordStartAngle = (p: ChordParams): number => { const sh = p.halfChord / p.radius, ch = p.centerOffset / p.radius; return vectorAngle(-sh * p.ux - ch * p.nx, -sh * p.uy - ch * p.ny); };
const chordEndAngle = (p: ChordParams): number => { const sh = p.halfChord / p.radius, ch = p.centerOffset / p.radius; return vectorAngle(sh * p.ux - ch * p.nx, sh * p.uy - ch * p.ny); };
function chordArcAngle(p: ChordParams): number {
  const ratio = Math.min(1, Math.max(0, p.halfChord / p.radius));
  const base = 2.0 * Math.asin(ratio);
  return p.sagitta > p.radius ? 2.0 * Math.PI - base : base;
}

/** ConvertArcToPolyline( SHAPE_LINE_CHAIN&, start, mid, end, aAccuracy, aErrorLoc, aRadialOffset ) */
function arcThroughToPolyline(out: IPt[], s: IPt, m: IPt, e: IPt, aAccuracy: number, inside: boolean, aRadialOffset: number): void {
  const params = chordParams(s, m, e);
  if (!params) { out.push(s); if (e[0] !== s[0] || e[1] !== s[1]) out.push(e); return; }
  const arcAngle = chordArcAngle(params);
  if (arcAngle <= 0.0) { out.push(s, e); return; }
  const at = (alpha: number, r: number): void => {
    const u = r * Math.sin(alpha), n = params.centerOffset - r * Math.cos(alpha);
    out.push([kiRound(params.midx + params.ux * u + params.nx * n), kiRound(params.midy + params.uy * u + params.ny * n)]);
  };
  const effectiveRadius = params.radius + aRadialOffset;
  let n = 2;
  const radiusForSeg = kiRound(Math.abs(effectiveRadius));
  if (radiusForSeg >= aAccuracy) n = getArcToSegmentCount(radiusForSeg, aAccuracy, radToDeg(arcAngle)) + 1;
  const half = arcAngle / 2.0, delta = arcAngle / n;
  if (inside) { for (let i = 0; i <= n; ++i) at(-half + delta * i, effectiveRadius); return; }
  const seg360 = Math.abs(kiRound(n * 360.0 / radToDeg(arcAngle)));
  if (seg360 <= 0) { for (let i = 0; i <= n; ++i) at(-half + delta * i, effectiveRadius); return; }
  const errorRadius = effectiveRadius + circleToEndSegmentDeltaRadius(radiusForSeg, seg360);
  at(-half, effectiveRadius);
  for (let i = 0; i < n; ++i) at(-half + delta * (i + 0.5), errorRadius);
  at(half, effectiveRadius);
}
/** ConvertArcToPolyline( SHAPE_LINE_CHAIN&, centre, radius, start angle, arc angle, aAccuracy, ERROR_INSIDE ) */
function arcAboutToPolylineInside(out: IPt[], c: IPt, aRadius: number, aStartDeg: number, aArcDeg: number, aAccuracy: number): void {
  let n = 2;
  if (aRadius >= aAccuracy) n = getArcToSegmentCount(aRadius, aAccuracy, aArcDeg) + 1;
  const delta = aArcDeg / n;
  let rot = aStartDeg;
  for (let i = 0; i <= n; i++, rot += delta) out.push([kiRound(c[0] + aRadius * eCos(rot)), kiRound(c[1] + aRadius * eSin(rot))]);
}
/** TransformArcToPolygon( …, ERROR_INSIDE ): what PCB_ARC::TransformShapeToPolygon gives a track arc */
function arcInsideIU(s: IPt, m: IPt, e: IPt, aWidth: number, aError: number): IPt[] {
  // SEG( start, end ).Distance( mid )
  const abx = e[0] - s[0], aby = e[1] - s[1], apx = m[0] - s[0], apy = m[1] - s[1];
  const f = abx * abx + aby * aby, dot = apx * abx + apy * aby;
  const d2 = dot <= 0 || !f ? apx * apx + apy * apy : dot >= f ? (m[0] - e[0]) ** 2 + (m[1] - e[1]) ** 2 : (abx * apy - aby * apx) ** 2 / f;
  const distanceToMid = trunc(Math.sqrt(kiRound(d2)));
  if (distanceToMid <= 1) return ovalInsideIU(s[0], s[1], e[0], e[1], aWidth + distanceToMid, aError);
  // always a CCW arc, for a consistent winding
  const cross = apx * aby - apy * abx;
  let p0 = s, p1 = e;
  if (cross < 0) { p0 = e; p1 = s; }
  const params = chordParams(p0, m, p1);
  if (!params) return ovalInsideIU(s[0], s[1], e[0], e[1], aWidth, aError);
  const startAngle = chordStartAngle(params), endAngle = chordEndAngle(params);
  const radialOffset = trunc(aWidth / 2);
  const innerRadius = params.radius - radialOffset;
  const out: IPt[] = [];
  arcAboutToPolylineInside(out, p0, radialOffset, startAngle - 180, 180, aError);   // starting end cap
  arcThroughToPolyline(out, p0, m, p1, aError, true, radialOffset);                 // outside edge
  arcAboutToPolylineInside(out, p1, radialOffset, endAngle, 180, aError);           // ending end cap
  if (innerRadius > 0) arcThroughToPolyline(out, p1, m, p0, aError, false, -radialOffset);   // inside edge, reversed
  return out;
}

/**
 * FOOTPRINT::TransformPadsToPolySet's processPad and PAD::TransformShapeToPolygon( …, ERROR_INSIDE ) for one pad on one
 * layer: the mask or paste margin as a clearance, or a pad made bigger by it when it is negative or differs per axis.
 * A custom pad gives null (the plotter's merged primitives stand in).
 */
function padInsideIU(pad: Pad, layer: string, m: BoardModel, aError: number): IPt[] | null {
  const shape = padShapeOn(pad, layer, m.copper);
  if (shape.shape === "custom") return null;
  let cx = 0, cy = 0;
  if (/\.Mask$/.test(layer)) cx = cy = toIU(padMaskMargin(pad, m, shape));
  else if (/\.Paste$/.test(layer)) { const pm = padPasteMargin(pad, m, shape); cx = toIU(pm[0]); cy = toIU(pm[1]); }
  let sw = toIU(shape.w), sh = toIU(shape.h), clearance = cx;
  if (cx < 0 || cx !== cy) {
    sw += 2 * cx; sh += 2 * cy; clearance = 0;
    if (sw <= 0 || sh <= 0) return [];
  }
  const dx = trunc(sw / 2), dy = trunc(sh / 2);
  // ShapePos: the shape's offset turned with the pad
  const off = rotateIU(toIU(shape.offset[0]), toIU(shape.offset[1]), pad.rot);
  const px = toIU(pad.x) + off[0], py = toIU(pad.y) + off[1];
  // minimal segment count to approximate a circle to create the polygonal pad shape
  const minSeg = 16;
  switch (shape.shape) {
    case "circle": case "oval":
      if (dx === dy || shape.shape === "circle") return circleInsideIU(px, py, dx + clearance, aError, minSeg);
      {
        const half = Math.min(dx, dy);
        const d = rotateIU(dx - half, dy - half, pad.rot);
        return ovalInsideIU(px - d[0], py - d[1], px + d[0], py + d[1], (half + clearance) * 2, aError, minSeg);
      }
    case "trapezoid": case "rect": {
      const ddx = shape.shape === "trapezoid" ? trunc(toIU(shape.delta[0]) / 2) : 0, ddy = shape.shape === "trapezoid" ? trunc(toIU(shape.delta[1]) / 2) : 0;
      return trapezoidInsideIU(px, py, sw, sh, pad.rot, ddx, ddy, clearance, aError);
    }
    case "roundrect": case "chamfer": {
      const chamfer = shape.shape === "chamfer";
      const radius = kiRound(Math.min(sw, sh) * shape.rratio);
      let bits = 0; if (chamfer) for (const c of shape.chamfers) bits |= CHAMFER_BIT[c] || 0;
      return roundChamferedRectInsideIU(px, py, sw, sh, pad.rot, radius, chamfer ? shape.chamferRatio : 0, bits, clearance, aError);
    }
  }
  return null;
}

/**
 * A one-line text in the KiCad stroke font as FONT::Draw hands its strokes to PCB_TEXT::TransformTextToPolySet's
 * callback: getLinePositions in integers (the 6.0 fudges, the line's extent as the sum of the KiROUNDed advances),
 * each glyph point as STROKE_GLYPH::Transform makes it in doubles (scaled, tilted, moved to the cursor, mirrored and
 * turned about the text position), then cut to a VECTOR2I.  Board nanometres.  Null for what it does not lay out
 * (markup, tabs, several lines): the caller keeps the plotter's strokes.
 */
function strokeTextIU(g: Record<string, unknown>): [number, number, number, number][] | null {
  const S = (v: unknown): string => (typeof v === "string" ? v : ""), N = (v: unknown, d = 0): number => (typeof v === "number" ? v : d);
  const text = S(g.raw) || S(g.text);
  if (!text || /[\n\t]|[~_^]\{/.test(text)) return null;
  const C = (globalThis as unknown as { KiCadCanvas?: { strokeGlyph?: (cp: number) => { adv: number; strokes: number[][] } | null } }).KiCadCanvas;
  if (!C || !C.strokeGlyph) return null;
  const glyphOf = (cp: number): { adv: number; strokes: number[][] } | null => C.strokeGlyph!(cp) || C.strokeGlyph!(63);
  const sizeY = toIU(N(g.size, 1)), sizeX = N(g.sizeX) > 0 ? toIU(N(g.sizeX)) : sizeY;
  const strokeWidth = toIU(N(g.w));
  const italic = !!g.italic, mirror = !!g.mirror, angle = N(g.rot);
  const tilt = italic ? 1 / 8 : 0.0;
  const posX = toIU(N(g.x)), posY = toIU(N(g.y));
  const space = glyphOf(32); if (!space) return null;
  // boundingBoxSingleLine: the cursor after the line
  const cps = Array.from(text, (ch) => ch.codePointAt(0) as number);
  let width = 0;
  for (const cp of cps) {
    if (cp === 32) { width += kiRound(sizeX * space.adv); continue; }
    const gl = glyphOf(cp); if (!gl) return null;
    width += kiRound(gl.adv * sizeX);
  }
  // getLinePositions
  const height = trunc(sizeY * 1.17);
  let offX = 0, offY = 0;
  offY += sizeY;
  offX = trunc(offX + strokeWidth / 1.52);
  offY = trunc(offY - strokeWidth * 0.052);
  const v = S(g.v) || "middle", h = S(g.h) || "center";
  if (v === "middle" || v === "center") offY -= trunc(height / 2); else if (v === "bottom") offY -= height;
  let lineX = offX;
  if (h === "center") lineX = trunc(-width / 2); else if (h === "right") lineX = -(width + offX);
  let curX = posX + lineX; const curY = posY + offY;
  // GetTextAsGlyphs and STROKE_GLYPH::Transform; CALLBACK_GAL::DrawGlyph strokes each pair of points
  const out: [number, number, number, number][] = [];
  for (const cp of cps) {
    if (cp === 32) { curX += kiRound(sizeX * space.adv); continue; }
    const gl = glyphOf(cp)!;
    for (const st of gl.strokes) {
      const pts: [number, number][] = [];
      for (let i = 0; i + 1 < st.length; i += 2) {
        let x = st[i] * sizeX, y = st[i + 1] * sizeY;
        if (tilt !== 0.0) x -= y * tilt;
        x += curX; y += curY;
        if (mirror) x = posX - (x - posX);
        if (angle !== 0) { const r = rotatePoint(x - posX, y - posY, angle); x = r[0] + posX; y = r[1] + posY; }
        pts.push([trunc(x), trunc(y)]);
      }
      for (let i = 1; i < pts.length; i++) out.push([pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]]);
    }
    curX += kiRound(gl.adv * sizeX);
  }
  return out;
}

// quaternions, as exporter_vrml.cpp composes a model's rotation (build_quat, compose_quat, from_quat)
type Quat = [number, number, number, number];
const buildQuat = (x: number, y: number, z: number, a: number): Quat => { const s = Math.sin(a / 2); return [x * s, y * s, z * s, Math.cos(a / 2)]; };
const composeQuat = (q1: Quat, q2: Quat): Quat => [
  q2[3] * q1[0] + q2[0] * q1[3] + q2[1] * q1[2] - q2[2] * q1[1],
  q2[3] * q1[1] + q2[1] * q1[3] + q2[2] * q1[0] - q2[0] * q1[2],
  q2[3] * q1[2] + q2[2] * q1[3] + q2[0] * q1[1] - q2[1] * q1[0],
  q2[3] * q1[3] - q2[0] * q1[0] - q2[1] * q1[1] - q2[2] * q1[2]];
const DEG2RAD = (deg: number): number => deg * Math.PI / 180.0;

/** wxFileName( a3D_Subdir, "" ).GetAbsolutePath( the output file's folder ), with "/" separators */
function absoluteDir(subdir: string, outFile: string): string {
  const s = subdir.replace(/\\/g, "/");
  const base = outFile.replace(/\\/g, "/").replace(/\/[^/]*$/, "");
  const abs = /^(?:[A-Za-z]:)?\//.test(s) ? s : (base ? base + "/" : "") + s;
  const parts: string[] = [];
  for (const p of abs.split("/")) { if (p === "." || (p === "" && parts.length)) continue; if (p === ".." && parts.length > 1) { parts.pop(); continue; } parts.push(p); }
  return parts.join("/").replace(/\/+$/, "");
}

/**
 * The board as pcbnew's File → Export → VRML writes it.  `meshOf` gives a model's mesh by ModelRef.url, or nothing when
 * the model could not be had: pcbnew leaves out a model it cannot resolve, and so does this (it is named in `missing`).
 */
export function writeVrml(m: BoardModel, o: VrmlOptions, meshOf: (url: string) => ModelMesh | null | undefined): VrmlResult {
  // SetScale
  if (o.unit < 0.001 || o.unit > 10.0 || !isFinite(o.unit)) throw new Error("WorldScale out of range (valid range is 0.001 to 10.0)");
  const worldScale = o.unit * 2.54;
  const inline = o.separateModels;      // m_UseInlineModelsInBrdfile = aExport3DFiles
  const subdir3D = absoluteDir(o.subdir, o.fileName);
  // When 3D models are separate files, for historical reasons the VRML unit is 0.1 inch (2.54mm) instead of 1mm
  const bscale = inline ? MM_PER_IU / 2.54 : MM_PER_IU;
  const offX = inline ? -o.xref / 2.54 : -o.xref, offY = inline ? o.yref / 2.54 : o.yref;
  const mTx = offX, mTy = -offY;

  const holes = new VrmlLayer(), board = new VrmlLayer(), topCu = new VrmlLayer(), botCu = new VrmlLayer(), topSilk = new VrmlLayer(), botSilk = new VrmlLayer(),
    topPaste = new VrmlLayer(), botPaste = new VrmlLayer(), topMask = new VrmlLayer(), botMask = new VrmlLayer(), plated = new VrmlLayer();
  for (const l of [holes, board, topCu, botCu, topSilk, botSilk, topPaste, botPaste, topMask, botMask, plated]) l.SetVertexOffsets(offX, offY);

  // ComputeLayer3D_Zpos
  const doc = m.doc;
  const thicknessIU = toIU(Math.max(0, Number((doc as unknown as { thickness?: number }).thickness) || 1.6));
  const brdThickness = thicknessIU * bscale;
  const half = brdThickness / 2;
  const nCu = Math.max(2, m.copper.length);
  const zFCu = half - brdThickness * 0 / (nCu - 1), zBCu = half - brdThickness * (nCu - 1) / (nCu - 1);
  const epsZ = mmToIU(ART_OFFSET) * bscale;
  const zFSilk = half + epsZ * 3, zBSilk = -half - epsZ * 3;
  const layerZ = (layer: string): number => (layer === "B.Cu" ? zBCu : zFCu);
  const artHalf = mmToIU(ART_OFFSET / 2.0) * bscale;

  // the board's polygon outline set (GetBoardPolygonOutlines): its outlines and their holes
  const shapeOf = boardShape(doc);
  const X = (x: number): number => toIU(x) * bscale, Y = (y: number): number => -(toIU(y) * bscale);
  const clockwiseOn = (pts: Pt[], solid: boolean): Pt[] => ((area(pts) < 0) === solid ? pts.slice().reverse() : pts);
  const outlineSet = union(shapeOf.outlines.map((ol) => clockwiseOn(ol.contour as Pt[], true)).concat(shapeOf.outlines.flatMap((ol) => ol.cutouts.map((c) => clockwiseOn(c as Pt[], false)))));

  // ExportVrmlBoard
  for (const ol of shapeOf.outlines) {
    let seg = board.NewContour();
    for (const p of ol.contour as OPt[]) board.AddVertex(seg, X(p[0]), Y(p[1]));
    board.EnsureWinding(seg, false);
    // generate board holes from outlines
    for (const h of ol.cutouts as OPt[][]) {
      seg = holes.NewContour();
      for (const p of h) holes.AddVertex(seg, X(p[0]), Y(p[1]));
      holes.EnsureWinding(seg, true);
    }
  }

  // ExportVrmlPolygonSet: each (fractured) outline a contour of its own, wound as a solid
  const polygonSet = (vl: VrmlLayer, polys: Pt[][]): void => {
    for (const ol of polys) {
      const seg = vl.NewContour();
      for (const p of ol) if (!vl.AddVertex(seg, X(p[0]), Y(p[1]))) throw new Error(vl.error);
      vl.EnsureWinding(seg, false);
    }
  };
  const opt: PlotOptions = { plotReference: true, plotValue: true, subtractMaskFromSilk: false };
  const log = new PlotLog();
  // ConvertBrdLayerToPolygonalContours: a knock-out clears what was drawn before it, so the primitives merge in plot order
  const trackSet = new Set<unknown>(m.tracks), padSet = new Set<unknown>(m.footprints.flatMap((fp) => fp.pads));
  const maxErrIU = mmToIU(BOARD_MAX_ERROR_MM);
  const mm = (pts: IPt[]): Pt[] => pts.map((q) => [q[0] * MM_PER_IU, q[1] * MM_PER_IU] as Pt);
  /** a stroke-font point: STROKE_GLYPH's VECTOR2D handed to the stroke callback as a VECTOR2I (truncated) */
  const strokeIU = (v: number): number => { const n = v * IU_PER_MM, r = Math.round(n); return Math.abs(n - r) < 1e-4 ? r : trunc(n); };
  /** SHAPE_POLY_SET::Fracture(): Simplify() (a union of the set with nothing) first, then each polygon fractured */
  const fractureSimplified = (polys: Pt[][]): Pt[][] => fracture(union(polys));
  /** SHAPE_LINE_CHAIN::convertToClipper2( true ): an outline goes to Clipper with a positive area, reversed if need be */
  const asOutline = (pts: Pt[]): Pt[] => (area(pts) < 0 ? pts.slice().reverse() : pts);
  const layerPolys = (layer: string): Pt[][] => {
    let have: Pt[][] = []; let add: Pt[][] = [];
    const flush = (): void => { if (add.length) { have = union(have.concat(add)); add = []; } };
    const prims = plotLayer(m, layer, opt, log);
    // the stroke-font segments of each text, which PCB_TEXT::TransformTextToPolySet turns into one Simplify()d set
    const textSegs = new Map<object, Extract<Prim, { k: "seg" }>[]>();
    for (const p of prims) { const g = p.k === "seg" && !p.clear ? strokeTextOf.get(p) : undefined; if (g && p.k === "seg") { const l = textSegs.get(g); if (l) l.push(p); else textSegs.set(g, [p]); } }
    const padsDone = new Set<unknown>(), textsDone = new Set<object>();
    for (const p of prims) {
      // each item as TransformShapeToPolygon( …, maxError, ERROR_INSIDE ) makes it, not the plotter's flashed strokes
      const src = p.meta ? p.meta.src : undefined;
      const g = p.k === "seg" && !p.clear ? strokeTextOf.get(p) : undefined;
      let polys: Pt[][];
      if (g) {
        // a text: TransformOvalToPolygon per stroke of FONT::Draw, the whole text Simplify()d, then appended as it is
        if (textsDone.has(g)) continue;
        textsDone.add(g);
        const pen = toIU(textSegs.get(g)![0].w);
        const segs = strokeTextIU(g) || textSegs.get(g)!.map((q) => [strokeIU(q.x1), strokeIU(q.y1), strokeIU(q.x2), strokeIU(q.y2)] as [number, number, number, number]);
        add.push(...union(segs.map((q) => asOutline(mm(ovalInsideIU(q[0], q[1], q[2], q[3], pen, maxErrIU))))));
        continue;
      }
      if (src && padSet.has(src)) {
        // a pad: its whole shape once, from the first of its primitives
        if (padsDone.has(src)) continue;
        const own = padInsideIU(src as Pad, layer, m, maxErrIU);
        if (own) padsDone.add(src);
        polys = own ? (own.length ? [mm(own)] : []) : primPolysOf(p);
      } else if (p.k === "seg" && p.w > 0 && src && trackSet.has(src)) {
        polys = [mm(ovalInsideIU(toIU(p.x1), toIU(p.y1), toIU(p.x2), toIU(p.y2), toIU(p.w), maxErrIU))];
      } else if (p.k === "arc" && p.w > 0 && src && trackSet.has(src) && (src as Track).arc) {
        // PCB_ARC::TransformShapeToPolygon: TransformArcToPolygon through the file's own three points
        const t = src as Track, a = t.arc!;
        polys = [mm(arcInsideIU([toIU(t.x1), toIU(t.y1)], [toIU(a.mx), toIU(a.my)], [toIU(t.x2), toIU(t.y2)], toIU(p.w), maxErrIU))];
      } else if (p.k === "seg" && p.w > 0) {
        // a graphic segment (PCB_SHAPE::TransformShapeToPolygon): TransformOvalToPolygon
        polys = [mm(ovalInsideIU(strokeIU(p.x1), strokeIU(p.y1), strokeIU(p.x2), strokeIU(p.y2), toIU(p.w), maxErrIU))];
      } else polys = primPolysOf(p);
      if (!polys.length) continue;
      if (p.clear) { flush(); have = subtract(have, union(polys)); } else add.push(...polys.map(asOutline));
    }
    // nothing knocked out: the shapes as they were appended, for the boolean that follows (SHAPE_POLY_SET::Append)
    if (!have.length) return add;
    flush(); return have;
  };

  // ExportVrmlSolderMask: the mask is the negative of its openings
  polygonSet(topMask, fractureSimplified(subtract(outlineSet, layerPolys("F.Mask"))));
  polygonSet(botMask, fractureSimplified(subtract(outlineSet, layerPolys("B.Mask"))));

  // ExportVrmlViaHoles: every via but a buried one
  for (const v of m.vias) {
    if (v.layers[0] !== "F.Cu" && v.layers[v.layers.length - 1] !== "B.Cu") continue;
    const drillIU = toIU(v.drill);
    const holeRadius = drillIU * bscale / 2.0;
    if (holeRadius <= 0) continue;
    const x = toIU(v.x) * bscale, y = toIU(v.y) * bscale;
    let maxError = ERR_APPROX_MAX_MM;
    if (inline) maxError /= 2.54;      // the board is exported with a size reduced by 2.54
    const nsides = getArcToSegmentCount(drillIU, mmToIU(maxError), 360);
    const minSegLength = Math.PI * 2.0 * holeRadius / nsides, maxSegLength = minSegLength * 2.0;
    holes.SetArcParams(nsides * 2, minSegLength, maxSegLength);
    plated.SetArcParams(nsides * 2, minSegLength, maxSegLength);
    holes.AddCircle(x, -y, holeRadius, true, true);
    plated.AddCircle(x, -y, holeRadius, true, false);
    holes.ResetArcParams(); plated.ResetArcParams();
  }

  // ExportStandardLayers
  const std: [string, VrmlLayer][] = [["F.Cu", topCu], ["B.Cu", botCu], ["F.SilkS", topSilk], ["B.SilkS", botSilk], ["F.Paste", topPaste], ["B.Paste", botPaste]];
  for (const [layer, vl] of std) polygonSet(vl, fractureSimplified(intersect(layerPolys(layer), outlineSet)));

  // ExportVrmlPadHole
  const padHole = (pad: Pad): void => {
    if (!pad.drill) return;
    const holeDrillW = toIU(pad.drill.w) * bscale / 2.0, holeDrillH = toIU(pad.drill.h) * bscale / 2.0;
    const holeDrill = Math.min(holeDrillW, holeDrillH);
    const holeX = toIU(pad.x) * bscale, holeY = toIU(pad.y) * bscale;
    if (!(holeDrill > 0)) return;
    let maxError = ERR_APPROX_MAX_MM;
    if (inline) maxError /= 2.54;
    const nsides = getArcToSegmentCount(holeDrill, mmToIU(maxError), 360);
    const minSegLength = Math.PI * holeDrill / nsides, maxSegLength = minSegLength * 2.0;
    holes.SetArcParams(nsides * 2, minSegLength, maxSegLength);
    plated.SetArcParams(nsides * 2, minSegLength, maxSegLength);
    const pth = pad.type !== "np_thru_hole";
    if (pad.drill.oval) {
      // oblong hole (slot)
      if (pth) {
        holes.AddSlot(holeX, -holeY, holeDrillW * 2.0 + PLATE_OFFSET, holeDrillH * 2.0 + PLATE_OFFSET, pad.rot, true, true);
        plated.AddSlot(holeX, -holeY, holeDrillW * 2.0, holeDrillH * 2.0, pad.rot, true, false);
      } else holes.AddSlot(holeX, -holeY, holeDrillW * 2.0, holeDrillH * 2.0, pad.rot, true, false);
    } else if (pth) {
      // drill a round hole
      holes.AddCircle(holeX, -holeY, holeDrill + PLATE_OFFSET, true, true);
      plated.AddCircle(holeX, -holeY, holeDrill, true, false);
    } else holes.AddCircle(holeX, -holeY, holeDrill, true, false);
    holes.ResetArcParams(); plated.ResetArcParams();
  };

  // ExportVrmlFootprint for every footprint: its pad holes, then (unless left out) its models
  const outputPCB = new SGTransform(null);
  outputPCB.scale = [worldScale, worldScale, worldScale];
  const scenes = new Map<string, SGTransform>();
  const files = new Map<string, string>(); const missing: string[] = []; let placed = 0;
  let parts = "";
  const offsetFactor = 1000.0 * IU_PER_MILS / Math.fround(25.4);
  for (const fp of m.footprints) {
    for (const pad of fp.pads) padHole(pad);
    if (!o.includeUnspecified && !fp.smd && !fp.throughHole) continue;
    if (!o.includeDnp && fp.dnp) continue;
    parts += footprintModelsOut(fp);
  }
  function footprintModelsOut(fp: Footprint): string {
    let text = "";
    const isFlipped = fp.side === "B.Cu";
    for (const ref of footprintModels(fp.node, true, boardFiles(m))) {
      const mesh = meshOf(ref.url);
      if (!mesh) { if (!missing.includes(ref.name)) missing.push(ref.name); continue; }
      // the rotation, with an additional 180 deg about X for a flipped footprint
      let rotx = -ref.rotate[0], roty = -ref.rotate[1], rotz = -ref.rotate[2];
      if (isFlipped) { rotx += 180.0; roty = -roty; rotz = -rotz; }
      let q1 = buildQuat(1, 0, 0, DEG2RAD(rotx));
      let q2 = buildQuat(0, 1, 0, DEG2RAD(roty));
      q1 = composeQuat(q1, q2);
      q2 = buildQuat(0, 0, 1, DEG2RAD(rotz));
      q1 = composeQuat(q1, q2);
      q2 = buildQuat(0, 0, 1, fp.rot * (Math.PI / 180.0));
      q1 = composeQuat(q1, q2);
      // from_quat
      const rot3 = Math.acos(q1[3]) * 2; const rot = [q1[0] / Math.sin(rot3 / 2), q1[1] / Math.sin(rot3 / 2), q1[2] / Math.sin(rot3 / 2), rot3];
      // adjust 3D shape local offset position: given in mm, converted in board IU
      let offsetx = ref.offset[0] * offsetFactor, offsety = ref.offset[1] * offsetFactor, offsetz = ref.offset[2] * offsetFactor;
      if (isFlipped) offsetz = -offsetz; else offsety = -offsety;    // in normal mode, Y axis is reversed in Pcbnew
      [offsetx, offsety] = rotatePoint(offsetx, offsety, fp.rot);
      const trans: V3 = [(offsetx + toIU(fp.x)) * bscale + mTx, -(offsety + toIU(fp.y)) * bscale - mTy, offsetz * bscale + layerZ(fp.side)];
      if (inline) {
        const name = stemOf(ref) + ".wrl";
        if (!files.has(name)) files.set(name, meshVrml(mesh));
        let t = "Transform {\n";
        // only write a rotation if it is >= 0.1 deg
        if (Math.abs(rot[3]) > 0.0001745) t += `  rotation ${f(rot[0])} ${f(rot[1])} ${f(rot[2])} ${f(rot[3])}\n`;
        t += `  translation ${f(trans[0])} ${f(trans[1])} ${f(trans[2])}\n  scale ${f(ref.scale[0])} ${f(ref.scale[1])} ${f(ref.scale[2])}\n`;
        // m_UseRelPathIn3DModelFilename: relative to the folder above the model folder, i.e. "<model folder>/<name>"
        const fn = o.relativePaths ? subdir3D.replace(/^.*\//, "") + "/" + name : subdir3D + "/" + name;
        t += `  children [\n    Inline {\n      url "${fn}"\n    } ]\n  }\n`;
        text += t;
      } else {
        // the model's scene graph, loaded once (the 3D cache) and referenced from its second placement on
        let mod3d = scenes.get(ref.url);
        if (!mod3d) { mod3d = meshScene(mesh); scenes.set(ref.url, mod3d); }
        const modelShape = new SGTransform(outputPCB);
        if (Math.abs(rot[3]) > 0.0001745) { modelShape.rotationAxis = sgVector(rot[0], rot[1], rot[2]); modelShape.rotationAngle = rot[3]; }
        modelShape.translation = trans;
        modelShape.scale = [ref.scale[0], ref.scale[1], ref.scale[2]];
        modelShape.attach(mod3d);
      }
      placed++;
    }
    return text;
  }

  // writeLayers
  const V = vrmlColors(o.stackup || [], o.finish || "None");
  const count: number[] = [];
  let layersText = "";
  const colorNodes = new Map<Color, SGAppearance>();
  /** EXPORTER_PCB_VRML::getSGColor */
  const sgColor = (c: Color): SGAppearance => {
    let a = colorNodes.get(c);
    if (a) return a;
    a = new SGAppearance();
    a.setColor("specular", c.spec[0], c.spec[1], c.spec[2]);
    a.setColor("diffuse", c.diffuse[0], c.diffuse[1], c.diffuse[2]);
    a.shininess = c.shiny;
    a.setColor("ambient", c.ambient, c.ambient, c.ambient);
    a.transparency = c.transp;
    colorNodes.set(c, a); return a;
  };
  /** write_triangle_bag */
  const triangleBag = (c: Color, layer: VrmlLayer, aPlane: boolean, aTop: boolean, topZ: number, botZ: number): void => {
    const pts = new Out(), ix = new Out();
    if (aPlane) layer.WriteVertices(topZ, pts, PRECISION); else layer.Write3DVertices(topZ, botZ, pts, PRECISION);
    if (aPlane) layer.WriteIndices(aTop, ix); else layer.Write3DIndices(ix);
    count.push(layer.triplets.length);
    layersText += "Transform {\n  children [\n    Group {\n      children [\n        Shape {\n          appearance Appearance {\n            material Material {\n" +
      `              diffuseColor ${f3(c.diffuse[0])} ${f3(c.diffuse[1])} ${f3(c.diffuse[2])}\n` +
      `              specularColor ${f3(c.spec[0])} ${f3(c.spec[1])} ${f3(c.spec[2])}\n` +
      "              emissiveColor 0 0 0\n" +
      `              ambientIntensity ${f3(c.ambient)}\n              transparency ${f3(c.transp)}\n              shininess ${f3(c.shiny)}\n` +
      "            }\n          }\n          geometry IndexedFaceSet {\n            solid TRUE\n            coord Coordinate {\n              point [\n" + pts.s + "\n" +
      "              ]\n            }\n            coordIndex [\n" + ix.s + "\n" + "            ]\n          }\n        }\n      ]\n    }\n  ]\n}\n";
  };
  /** create_vrml_plane */
  const vrmlPlane = (c: Color, layer: VrmlLayer, topZ: number, aTopPlane: boolean): void => {
    const verts: number[] = [], idxPlane: number[] = [];
    count.push(layer.triplets.length);
    if (!layer.Get2DTriangles(verts, idxPlane, topZ, aTopPlane)) return;
    const tx0 = new SGTransform(outputPCB); const shape = new SGShape(tx0); const face = shape.newFaceSet();
    const cp = new SGCoords(); cp.parent = face; face.coords = cp;
    for (let i = 0; i < verts.length; i += 3) cp.coords.push([verts[i], verts[i + 1], verts[i + 2]]);
    const ci = new SGCoordIndex(); ci.parent = face; face.coordIndices = ci; ci.index = idxPlane.slice();
    const norms = new SGNormals(); norms.parent = face; face.normals = norms;
    for (let i = 0; i < cp.coords.length; i++) norms.norms.push(sgVector(0.0, 0.0, aTopPlane ? 1.0 : -1.0));
    shape.attachColor(sgColor(c));
  };
  /** create_vrml_shell */
  const vrmlShell = (c: Color, layer: VrmlLayer, topZ: number, botZ: number): void => {
    if (topZ < botZ) { const t = topZ; topZ = botZ; botZ = t; }
    const verts: number[] = [], idxPlane: number[] = [], idxSide: number[] = [];
    count.push(layer.triplets.length);
    if (!layer.Get3DTriangles(verts, idxPlane, idxSide, topZ, botZ) || !idxPlane.length || !idxSide.length) return;
    const vlist: V3[] = []; for (let i = 0; i < verts.length; i += 3) vlist.push([verts[i], verts[i + 1], verts[i + 2]]);
    const tx0 = new SGTransform(outputPCB); const shape = new SGShape(tx0); const face = shape.newFaceSet();
    const cp = new SGCoords(); cp.parent = face; face.coords = cp; cp.coords = vlist.slice();
    const ci = new SGCoordIndex(); ci.parent = face; face.coordIndices = ci; ci.index = idxPlane.slice();
    const norms = new SGNormals(); norms.parent = face; face.normals = norms;
    const j = Math.floor(vlist.length / 2);
    for (let i = 0; i < j; i++) norms.norms.push(sgVector(0.0, 0.0, 1.0));
    for (let i = 0; i < j; i++) norms.norms.push(sgVector(0.0, 0.0, -1.0));
    const modelColor = sgColor(c);
    shape.attachColor(modelColor);
    // a second shape describing the vertical walls of the extrusion using per-vertex-per-face-normals
    const walls = new SGShape(tx0); walls.attachColor(modelColor);
    const f2 = walls.newFaceSet();
    const cp2 = new SGCoords(); cp2.parent = f2; f2.coords = cp2;
    const n2 = new SGNormals(); n2.parent = f2; f2.normals = n2;
    const ci2 = new SGCoordIndex(); ci2.parent = f2; f2.coordIndices = ci2;
    let sidx = 0;
    for (let k = 0; k < idxSide.length; k += 3) {
      const p1 = vlist[idxSide[k]], p2 = vlist[idxSide[k + 1]], p3 = vlist[idxSide[k + 2]];
      cp2.coords.push(p1, p2, p3);
      const vn = calcTriNorm(p1, p2, p3);
      n2.norms.push(vn, vn, vn);
      ci2.index.push(sidx++, sidx++, sidx++);
    }
  };

  const brdz = brdThickness / 2.0 - mmToIU(ART_OFFSET / 2.0) * bscale;
  const put = (c: Color, layer: VrmlLayer, plane: boolean, top: boolean, z: number, z2: number): void => {
    if (inline) triangleBag(c, layer, plane, top, z, z2);
    else if (plane) vrmlPlane(c, layer, z, top);
    else vrmlShell(c, layer, z, z2);
  };
  board.Tesselate(holes); put(V.body, board, false, false, brdz, -brdz);
  topCu.Tesselate(holes); put(V.copper, topCu, true, true, zFCu, 0);
  topPaste.Tesselate(holes); put(V.paste, topPaste, true, true, zFCu + artHalf, 0);
  topMask.Tesselate(holes); put(V.topMask, topMask, true, true, zFCu + artHalf, 0);
  botCu.Tesselate(holes); put(V.copper, botCu, true, false, zBCu, 0);
  botPaste.Tesselate(holes); put(V.paste, botPaste, true, false, zBCu - artHalf, 0);
  botMask.Tesselate(holes); put(V.botMask, botMask, true, false, zBCu - artHalf, 0);
  plated.Tesselate(null, true); put(V.paste, plated, false, false, zFCu + artHalf, zBCu - artHalf);
  topSilk.Tesselate(holes); put(V.topSilk, topSilk, true, true, zFSilk, 0);
  botSilk.Tesselate(holes); put(V.botSilk, botSilk, true, false, zBSilk, 0);

  let text: string;
  if (inline) {
    // ExportFp3DModelsAsLinkedFile
    const fn = o.fileName.replace(/\\/g, "/");
    text = `#VRML V2.0 utf8\nWorldInfo {\n  title "${fn} - Generated by Pcbnew"\n}\nTransform {\n  scale ${f(worldScale)} ${f(worldScale)} ${f(worldScale)}\n  children [\n` + parts + layersText + "]\n}\n";
  } else {
    // S3D::WriteVRML( aFileName, true, m_OutputPCB, true, true )
    text = new SGWriter().write(outputPCB, true);
  }
  return { text, models: Array.from(files, ([name, t]) => ({ name, text: t })), stats: { triangles: count, placed, missing, fallbackOutline: shapeOf.fallback } };
}

