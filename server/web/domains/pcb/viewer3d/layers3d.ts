// viewer3d/layers3d.ts — the board as KiCad's OpenGL 3D viewer builds it: one solid per board layer.
//
//   3d-viewer/3d_canvas/board_adapter.cpp       BOARD_ADAPTER::InitSettings (layer Z positions and thicknesses
//                                                from the stackup), GetCircleSegmentCount, Is3dLayerEnabled
//   3d-viewer/3d_canvas/create_layer_items.cpp  BOARD_ADAPTER::createLayers (the per-layer shape containers and
//                                                polygon sets: tracks, vias, pads, zones, graphics, text; the
//                                                through-hole outer / inner diameters, via annuli, backdrill,
//                                                counterbore and countersink cut-outs, plated copper)
//   3d-viewer/3d_rendering/opengl/create_scene.cpp  RENDER_3D_OPENGL::bgWorker (board with holes, anti-board, the
//                                                layer lists with their subtractions, plated pads),
//                                                generateSimplePlatedHoleShells, generateComplexHoles,
//                                                appendPostMachiningGeometry, generateCylinder, generateInvCone,
//                                                generateRing, generateDisk, generateDimple, generateViaCovers,
//                                                backfillPostMachine
//   3d-viewer/3d_rendering/opengl/render_3d_opengl.cpp  Redraw (what is subtracted from what when drawn:
//                                                DrawCulled's stencil lists), renderSolderMaskLayer
//
// KiCad cuts a layer's holes at draw time with the stencil buffer (OPENGL_RENDER_LIST::DrawCulled): the layer's
// triangles are drawn where none of the subtract lists' are.  Here the same lists are subtracted from the layer's
// polygons before they are triangulated (fab/poly.ts, Clipper2 as SHAPE_POLY_SET uses), which leaves the same
// pixels covered; the walls a culled hole shows (the subtract list's middle contours) are the hole loops of the
// result.  Triangulation is THREE.ShapeUtils' (mapbox earcut, the algorithm KiCad's polygon_triangulation.h is
// derived from).
//
// Units are millimetres in the board's own frame (X right, Y down); Z is KiCad's: the middle of the board body
// at 0, F.Cu above.  Pure: no DOM, no WebGL (the scene turns the triangles into meshes).
import { ShapeUtils, Vector2 } from "three";
import { boardModel, copperStack, type BoardModel, type FabDoc, type Pad, type Via } from "../fab/model";
import { PlotLog, padPrims, plotLayer, type PlotOptions } from "../fab/plot";
import { MAX_ERROR, intersect, primPolys, subtract, union } from "../fab/poly";
import { arcSegmentCount, circlePoints, rot, type Prim, type Pt } from "../fab/prims";
import { boardStackup, extraDrill, postMachining } from "../canvas/drill-model";
import { stackupLayerDistance } from "../canvas/geom-pcb";
import { boardShape } from "./outline";
import { cavityAreas, cavityProblem, removedLayers } from "../fab/cavities";

// ---------------------------------------------------------------- settings

/** The EDA_3D_VIEWER_SETTINGS render options the board's geometry depends on, with KiCad's defaults. */
export interface RenderOptions3D {
  /** render.clip_silk_on_via_annuli: "Clip silkscreen at via annuli" */
  clipSilkOnViaAnnuli: boolean;
  /** render.subtract_mask_from_silk: "Clip silkscreen at solder mask edges" */
  subtractMaskFromSilk: boolean;
  /** render.opengl_copper_thickness: "Show copper and tech layers thickness" */
  copperThickness: boolean;
  /** render.opengl_show_off_board_silk */
  showOffBoardSilk: boolean;
  /** render.plated_and_bare_copper: "Use bare copper color for unplated copper" (off while the editor's copper colours are used) */
  differentiatePlatedCopper: boolean;
  /** render.show_zones: "Show filled areas in zones" */
  showZones: boolean;
  /** render.board_layer_thickness_scale (1 … 100): scales the substrate only */
  thicknessScale: number;
  /** render.show_plated_barrels (LAYER_3D_PLATED_BARRELS) */
  platedBarrels: boolean;
}
export const DEFAULT_RENDER_OPTIONS: RenderOptions3D = { clipSilkOnViaAnnuli: false, subtractMaskFromSilk: false, copperThickness: false,
  showOffBoardSilk: false, differentiatePlatedCopper: false, showZones: true, thicknessScale: 1, platedBarrels: true };

// board_adapter.cpp
const DEFAULT_BOARD_THICKNESS = 1.6, DEFAULT_COPPER_THICKNESS = 0.035, DEFAULT_TECH_LAYER_THICKNESS = 0.025, SOLDERPASTE_LAYER_THICKNESS = 0.04;
/** board_adapter.cpp: #define layerThicknessMargin 1.1 */
const LAYER_THICKNESS_MARGIN = 1.1;
/** board_adapter.h RANGE_SCALE_3D and InitSettings' "Hack to keep home zoom from being too small" (× 1.6) */
const RANGE_SCALE_3D = 8.0, HOME_ZOOM_HACK = 1.6;
/** ADVANCED_CFG m_HoleWallThickness (BOARD_DESIGN_SETTINGS::GetHolePlatingThickness), mm */
export const HOLE_PLATING_THICKNESS = 0.020;
const NM = (mm: number): number => Math.round(mm * 1e6);
const MM = (nm: number): number => nm / 1e6;

// ---------------------------------------------------------------- layer Z (BOARD_ADAPTER::InitSettings)

export interface LayerZ { top: number; bot: number }
export interface Stack3D {
  /** m_boardBodyThickness3DU (after board_layer_thickness_scale) */
  body: number;
  fCu: number; bCu: number; fMask: number; bMask: number;
  /** m_nonCopperLayerThickness3DU, m_solderPasteLayerThickness3DU */
  nonCopper: number; paste: number;
  copperCount: number;
  /** m_layerZcoordTop / m_layerZcoordBottom of every layer (a top below its bottom on the back side, as KiCad keeps them) */
  z: Map<string, LayerZ>;
}

/** The layers BOARD_ADAPTER gives a Z position to, besides copper (the PCB_LAYER_ID range less copper). */
export const TECH_LAYERS = ["F.Adhes", "B.Adhes", "F.Paste", "B.Paste", "F.SilkS", "B.SilkS", "F.Mask", "B.Mask", "Dwgs.User", "Cmts.User", "Eco1.User", "Eco2.User",
  "Edge.Cuts", "Margin", "F.CrtYd", "B.CrtYd", "F.Fab", "B.Fab", ...Array.from({ length: 45 }, (_, i) => `User.${i + 1}`)];
/** BOARD::IsBackLayer for the non-copper layers */
const isBackLayer = (l: string): boolean => /^B\./.test(l);

/** BOARD_ADAPTER::InitSettings: body, copper and mask thicknesses from the stackup, then every layer's Z range. */
export function stack3D(doc: FabDoc, thicknessScale = 1): Stack3D {
  const copper = copperStack(doc);
  // "Ensure the board has 2 sides for 3D views"
  const copperCount = Math.max(2, copper.length);
  let bodyNm = NM(DEFAULT_BOARD_THICKNESS), fCuNm = NM(DEFAULT_COPPER_THICKNESS), bCuNm = NM(DEFAULT_COPPER_THICKNESS);
  let fMaskNm = NM(DEFAULT_TECH_LAYER_THICKNESS), bMaskNm = NM(DEFAULT_TECH_LAYER_THICKNESS);
  const stack = boardStackup(doc as unknown as Parameters<typeof boardStackup>[0]);
  if (stack.length) {
    let body = 0;
    for (const item of stack) {
      if (item.kind === "dielectric") { for (const s of item.subs) body += NM(s.thickness); }
      else if (item.kind === "copper") {
        // "The copper thickness must be > 0 to avoid draw issues": a minimal 1 micrometre
        const t = Math.max(NM(item.subs.length ? item.subs[0].thickness : DEFAULT_COPPER_THICKNESS), NM(0.001));
        if (item.layer === "F.Cu") fCuNm = t; else if (item.layer === "B.Cu") bCuNm = t; else body += t;
      } else if (item.kind === "soldermask") {
        const t = Math.max(NM(item.subs.length ? item.subs[0].thickness : 0), NM(0.001));
        if (item.layer === "F.Mask") fMaskNm = t; else if (item.layer === "B.Mask") bMaskNm = t;
      }
    }
    bodyNm = body;
  }
  // "Scale the substrate thickness (only) according to the user-defined Z scale"
  const scale = Math.max(1, Math.min(100, thicknessScale || 1));
  const T = MM(bodyNm) * scale, fCu = MM(fCuNm), bCu = MM(bCuNm), fMask = MM(fMaskNm), bMask = MM(bMaskNm);
  const nonCopper = DEFAULT_TECH_LAYER_THICKNESS, paste = SOLDERPASTE_LAYER_THICKNESS;
  const z = new Map<string, LayerZ>();
  // copper: F.Cu at layer_pos 0, B.Cu last, InN.Cu at N ( ( layer_id - B_Cu ) / 2 )
  const cuNames = copper.length >= 2 ? copper : ["F.Cu", "B.Cu"];
  for (const l of cuNames) {
    const pos = l === "F.Cu" ? 0 : l === "B.Cu" ? copperCount - 1 : Number((/^In(\d+)\.Cu$/.exec(l) || [])[1] || 0);
    const bot = T / 2.0 - (T * pos / (copperCount - 1));
    z.set(l, { bot, top: pos < Math.floor(copperCount / 2) ? bot + fCu : bot - bCu });
  }
  const offset = nonCopper * LAYER_THICKNESS_MARGIN;
  const backTop = z.get("B.Cu")!.top, frontTop = z.get("F.Cu")!.top;
  for (const l of TECH_LAYERS) {
    let bot: number, top: number;
    switch (l) {
      case "B.Mask": bot = backTop; top = backTop - bMask; break;
      case "B.Paste": bot = backTop; top = backTop - paste; break;
      case "F.Mask": bot = frontTop; top = frontTop + fMask; break;
      case "F.Paste": bot = frontTop; top = frontTop + paste; break;
      case "B.SilkS": bot = backTop - 1.0 * offset; top = bot - nonCopper; break;
      case "F.SilkS": bot = frontTop + 1.0 * offset; top = bot + nonCopper; break;
      default:
        if (isBackLayer(l)) { bot = backTop - 2.0 * offset; top = bot - nonCopper; }
        else { bot = frontTop + 2.0 * offset; top = bot + nonCopper; }
    }
    z.set(l, { top, bot });
  }
  return { body: T, fCu, bCu, fMask, bMask, nonCopper, paste, copperCount, z };
}

/** RENDER_3D_OPENGL::getLayerZPos: the layer's range with top above bottom. */
export function layerZPos(s: Stack3D, layer: string): LayerZ {
  const r = s.z.get(layer) || { top: 0, bot: 0 };
  return r.top < r.bot ? { top: r.bot, bot: r.top } : { top: r.top, bot: r.bot };
}

// ---------------------------------------------------------------- polygons

type Polys = Pt[][];
const shoelace = (p: Pt[]): number => { let a = 0; for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += p[j][0] * p[i][1] - p[i][0] * p[j][1]; return -a / 2; };
function inside(pts: Pt[], x: number, y: number): boolean {
  let r = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const a = pts[i], b = pts[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) r = !r; }
  return r;
}
/** The flat outer / hole list a Clipper boolean returns, as polygons with their holes (SHAPE_POLY_SET's outlines). */
export function nestPolys(paths: Polys): { outer: Pt[]; holes: Pt[][] }[] {
  if (!paths.length) return [];
  const areas = paths.map(shoelace);
  let big = 0; for (let i = 1; i < areas.length; i++) if (Math.abs(areas[i]) > Math.abs(areas[big])) big = i;
  const sign = Math.sign(areas[big]) || 1;
  const outs: { outer: Pt[]; holes: Pt[][]; a: number; x0: number; y0: number; x1: number; y1: number }[] = [];
  const holes: Pt[][] = [];
  paths.forEach((p, i) => {
    if (Math.sign(areas[i]) !== sign) { holes.push(p); return; }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of p) { if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0]; if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1]; }
    outs.push({ outer: p, holes: [], a: Math.abs(areas[i]), x0, y0, x1, y1 });
  });
  // the smallest outer that holds the hole: tried smallest first, and only those whose box holds the point
  const byArea = outs.slice().sort((a, b) => a.a - b.a);
  const holder = (x: number, y: number): (typeof outs)[number] | null => {
    for (const o of byArea) if (x >= o.x0 && x <= o.x1 && y >= o.y0 && y <= o.y1 && inside(o.outer, x, y)) return o;
    return null;
  };
  for (const h of holes) {
    // a point well inside the hole's first edge: the middle of the edge, nudged across it into the hole
    const mx = (h[0][0] + h[1 % h.length][0]) / 2, my = (h[0][1] + h[1 % h.length][1]) / 2;
    const best = holder(mx, my) || holder(h[0][0], h[0][1]);
    if (best) best.holes.push(h);
  }
  return outs.map((o) => ({ outer: o.outer, holes: o.holes }));
}
/** Total area of a flat outer / hole list. */
export function polysArea(paths: Polys): number { return Math.abs(paths.reduce((s, p) => s + shoelace(p), 0)); }

const circle = (x: number, y: number, r: number): Pt[] => circlePoints(x, y, r, MAX_ERROR);
/** PAD::TransformHoleToPolygon( inflate, ERROR_INSIDE ): the drill (round, or a slot along its long side) grown by `inflate`. */
function padHole(pad: Pad, inflate: number): Pt[] {
  const d = pad.drill!;
  if (!d.oval || Math.abs(d.w - d.h) < 1e-9) return circle(pad.x, pad.y, Math.min(d.w, d.h) / 2 + inflate);
  const w = Math.min(d.w, d.h) + 2 * inflate, half = (Math.max(d.w, d.h) - Math.min(d.w, d.h)) / 2;
  const a = d.w > d.h ? rot(half, 0, pad.rot) : rot(0, half, pad.rot);
  // TransformOvalToPolygon: the segment's two round ends at the board's error
  const p0: Pt = [pad.x - a[0], pad.y - a[1]], p1: Pt = [pad.x + a[0], pad.y + a[1]];
  return union([...primPolys({ k: "seg", x1: p0[0], y1: p0[1], x2: p1[0], y2: p1[1], w } as Prim)])[0] || circle(pad.x, pad.y, w / 2);
}
const hasHole = (pad: Pad): boolean => !!pad.drill && pad.drill.w > 0 && pad.drill.h > 0;
const isNpth = (pad: Pad): boolean => pad.type === "np_thru_hole";

/** A pad's or via's (backdrill …) / (tertiary_drill …) and (front_post_machining …) / (back_post_machining …), mm. */
interface Machining { drills: { start: string; end: string; size: number }[]; front: { mode: number; size: number; depth: number; angle: number }; back: { mode: number; size: number; depth: number; angle: number } }
function machining(n: SNode): Machining {
  const drills = (["backdrill", "tertiary_drill"].map((k) => extraDrill(n, k)).filter(Boolean) as { start: string; end: string; size: number }[]).map((d) => ({ start: d.start, end: d.end, size: MM(d.size) }));
  const pm = (k: string) => { const p = postMachining(n, k); return { mode: p.mode, size: MM(p.size), depth: MM(p.depth), angle: p.angle }; };
  return { drills, front: pm("front_post_machining"), back: pm("back_post_machining") };
}
/** PAD_DRILL_POST_MACHINING_MODE::COUNTERBORE / COUNTERSINK as drill-model.ts numbers them */
const COUNTERBORE = 2, COUNTERSINK = 3;
const postMachined = (m: number): boolean => m === COUNTERBORE || m === COUNTERSINK;
/** isSimpleThroughHole (create_scene.cpp) */
function simpleVia(v: Via, mc: Machining): boolean { return v.type === "through" && !mc.drills.length && !postMachined(mc.front.mode) && !postMachined(mc.back.mode); }
function simplePad(p: Pad, mc: Machining): boolean { return hasHole(p) && !isNpth(p) && !mc.drills.length && !postMachined(mc.front.mode) && !postMachined(mc.back.mode); }
/** FabBackdrillMustNotCut (pcbnew/exporters/fab_model/fab_drill.cpp) */
function mustNotCut(stack: string[], start: string, mustCut: string): string | null {
  const i = stack.indexOf(mustCut); if (i < 0) return null;
  if (start === "F.Cu") return i + 1 < stack.length ? stack[i + 1] : null;
  if (start === "B.Cu") return i > 0 ? stack[i - 1] : null;
  return null;
}
/** LAYER_RANGE( a, b ).Contains( l ) on the copper stack */
function inRange(stack: string[], a: string, b: string, l: string): boolean {
  const ia = stack.indexOf(a), ib = stack.indexOf(b), il = stack.indexOf(l);
  return ia >= 0 && ib >= 0 && il >= Math.min(ia, ib) && il <= Math.max(ia, ib);
}

// ---------------------------------------------------------------- triangles

/** Indexed triangles with per-vertex normals, wound counter-clockwise seen from where the normal points. */
export class Tris {
  pos: number[] = []; nrm: number[] = []; idx: number[] = [];
  get count(): number { return this.idx.length / 3; }
  v(x: number, y: number, z: number, nx: number, ny: number, nz: number): number { this.pos.push(x, y, z); this.nrm.push(nx, ny, nz); return this.pos.length / 3 - 1; }
  /** a triangle facing (nx, ny, nz) */
  t(a: number, b: number, c: number, nx: number, ny: number, nz: number): void {
    const p = this.pos; const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
    const ux = p[b * 3] - ax, uy = p[b * 3 + 1] - ay, uz = p[b * 3 + 2] - az, wx = p[c * 3] - ax, wy = p[c * 3 + 1] - ay, wz = p[c * 3 + 2] - az;
    const d = (uy * wz - uz * wy) * nx + (uz * wx - ux * wz) * ny + (ux * wy - uy * wx) * nz;
    if (d >= 0) this.idx.push(a, b, c); else this.idx.push(a, c, b);
  }
  /** a planar triangle facing its own normal: no winding fix-up */
  tri3(a: [number, number, number], b: [number, number, number], c: [number, number, number]): void {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
    let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx; const l = Math.hypot(nx, ny, nz); if (l < 1e-18) return;
    nx /= l; ny /= l; nz /= l;
    const i = this.v(a[0], a[1], a[2], nx, ny, nz); this.v(b[0], b[1], b[2], nx, ny, nz); this.v(c[0], c[1], c[2], nx, ny, nz);
    this.idx.push(i, i + 1, i + 2);
  }
  /** TRIANGLE_LIST::AddQuad: two triangles a b c, a c d */
  quad(a: [number, number, number], b: [number, number, number], c: [number, number, number], d: [number, number, number]): void { this.tri3(a, b, c); this.tri3(a, c, d); }
  /** The area of the triangles seen along Z whose normal points up (+1) or down (−1). */
  faceArea(dir: 1 | -1): number {
    let s = 0; const p = this.pos;
    for (let i = 0; i < this.idx.length; i += 3) {
      const a = this.idx[i], b = this.idx[i + 1], c = this.idx[i + 2]; if (Math.sign(this.nrm[a * 3 + 2]) !== dir || Math.abs(this.nrm[a * 3 + 2]) < 0.5) continue;
      s += Math.abs((p[b * 3] - p[a * 3]) * (p[c * 3 + 1] - p[a * 3 + 1]) - (p[c * 3] - p[a * 3]) * (p[b * 3 + 1] - p[a * 3 + 1])) / 2;
    }
    return s;
  }
}

/** A polygon with more corners than this (its holes included) is cut into tiles before it is triangulated. */
const TILE_CORNERS = 1500;
type Nested = { outer: Pt[]; holes: Pt[][] };
/**
 * A polygon cut along the middle of its box, and its halves again, until each piece is small: what
 * SHAPE_POLY_SET::CacheTriangulation's partitioning (SHAPE_POLY_SET::partitionPolyIntoRegularCellGrid) is for.  Ear
 * clipping joins every hole to the outline by searching the whole outline, so a pour or a solder mask with thousands
 * of openings takes time with the square of its size in one piece and next to none in tiles.  The pieces cover
 * exactly the polygon; a face is flat, so the cuts do not show.
 */
function tiles(p: Nested, depth = 0): Nested[] {
  let n = p.outer.length; for (const h of p.holes) n += h.length;
  if (n <= TILE_CORNERS || depth >= 12) return [p];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const q of p.outer) { if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0]; if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1]; }
  const flat = [p.outer, ...p.holes], wide = x1 - x0 >= y1 - y0, mid = wide ? (x0 + x1) / 2 : (y0 + y1) / 2;
  if (!((wide ? x1 - x0 : y1 - y0) > 0.01)) return [p];
  const half = (lo: boolean): Pt[] => (wide
    ? [[lo ? x0 - 1 : mid, y0 - 1], [lo ? mid : x1 + 1, y0 - 1], [lo ? mid : x1 + 1, y1 + 1], [lo ? x0 - 1 : mid, y1 + 1]]
    : [[x0 - 1, lo ? y0 - 1 : mid], [x1 + 1, lo ? y0 - 1 : mid], [x1 + 1, lo ? mid : y1 + 1], [x0 - 1, lo ? mid : y1 + 1]]);
  const out: Nested[] = [];
  for (const lo of [true, false]) for (const piece of nestPolys(intersect(flat, [half(lo)]))) out.push(...tiles(piece, depth + 1));
  return out.length ? out : [p];
}

/** ConvertPolygonToTriangles + addTopAndBottomTriangles: the polygons' caps at zTop (facing +Z) and zBot (facing −Z). */
function caps(out: Tris, polys: Polys, zTop: number, zBot: number, top = true, bot = true): void {
  for (const p of nestPolys(polys).flatMap(tiles)) {
    const c2 = p.outer.map((q) => new Vector2(q[0], q[1])), h2 = p.holes.map((h) => h.map((q) => new Vector2(q[0], q[1])));
    const faces = ShapeUtils.triangulateShape(c2, h2);
    const all = p.outer.concat(...p.holes);
    for (const [z, nz, on] of [[zTop, 1, top], [zBot, -1, bot]] as [number, number, boolean][]) {
      if (!on) continue;
      const base = out.pos.length / 3;
      for (const q of all) out.v(q[0], q[1], z, 0, 0, nz);
      for (const f of faces) out.t(base + f[0], base + f[1], base + f[2], 0, 0, nz);
    }
  }
}
/**
 * TRIANGLE_DISPLAY_LIST::AddToMiddleContours: the vertical walls of every loop from zBot to zTop, facing out of the
 * material.  `which` keeps the outer loops, the hole loops or both.
 */
function walls(out: Tris, polys: Polys, zTop: number, zBot: number, which: "all" | "holes" | "outers" = "all"): void {
  if (!polys.length || zTop === zBot) return;
  const areas = polys.map(shoelace);
  let big = 0; for (let i = 1; i < areas.length; i++) if (Math.abs(areas[i]) > Math.abs(areas[big])) big = i;
  const sign = Math.sign(areas[big]) || 1;
  polys.forEach((loop, k) => {
    const hole = Math.sign(areas[k]) !== sign;
    if ((which === "holes" && !hole) || (which === "outers" && hole)) return;
    const n = loop.length;
    for (let i = 0; i < n; i++) {
      const a = loop[i], b = loop[(i + 1) % n]; const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy); if (l < 1e-12) continue;
      // a loop with positive area has the material on its left: the outward normal is to the right of travel
      const nx = sign * dy / l, ny = -sign * dx / l;
      const v0 = out.v(a[0], a[1], zTop, nx, ny, 0), v1 = out.v(b[0], b[1], zTop, nx, ny, 0), v2 = out.v(b[0], b[1], zBot, nx, ny, 0), v3 = out.v(a[0], a[1], zBot, nx, ny, 0);
      out.t(v0, v1, v2, nx, ny, 0); out.t(v0, v2, v3, nx, ny, 0);
    }
  });
}
/** A solid layer: the polygons' top and bottom faces and their walls. */
function slab(out: Tris, polys: Polys, zTop: number, zBot: number, wallsOf: "all" | "holes" | "outers" | "none"): void {
  caps(out, polys, zTop, zBot);
  if (wallsOf !== "none") walls(out, polys, zTop, zBot, wallsOf);
}

/** RENDER_3D_OPENGL::generateRing: the inner and outer loops (closed: the first point repeated), 3600 / n tenths apart. */
function ring(cx: number, cy: number, ri: number, ro: number, n: number): { inner: Pt[]; outer: Pt[] } {
  const inner: Pt[] = [], outer: Pt[] = []; const delta = Math.floor(3600 / n);
  // the 3D frame's Y is the board's negated: an angle turns the other way on the board
  for (let ii = 0; ii < 3600; ii += delta) { const a = ii * 2 * Math.PI / 3600, c = Math.cos(a), s = -Math.sin(a); inner.push([cx + c * ri, cy + s * ri]); outer.push([cx + c * ro, cy + s * ro]); }
  inner.push(inner[0]); outer.push(outer[0]);
  return { inner, outer };
}
/** TRIANGLE_DISPLAY_LIST::AddToMiddleContours( contour, zBot, zTop, aInvertFaceDirection ) on a closed ring loop around (cx, cy). */
function ringWall(out: Tris, loop: Pt[], cx: number, cy: number, zBot: number, zTop: number, outward: boolean): void {
  if (zTop === zBot) return;
  const k = outward ? 1 : -1;
  for (let i = 0; i + 1 < loop.length; i++) {
    const a = loop[i], b = loop[i + 1];
    const ra = Math.hypot(a[0] - cx, a[1] - cy) || 1, rb = Math.hypot(b[0] - cx, b[1] - cy) || 1;
    const nax = k * (a[0] - cx) / ra, nay = k * (a[1] - cy) / ra, nbx = k * (b[0] - cx) / rb, nby = k * (b[1] - cy) / rb;
    const v0 = out.v(a[0], a[1], zTop, nax, nay, 0), v1 = out.v(b[0], b[1], zTop, nbx, nby, 0), v2 = out.v(b[0], b[1], zBot, nbx, nby, 0), v3 = out.v(a[0], a[1], zBot, nax, nay, 0);
    const fx = (nax + nbx) / 2, fy = (nay + nby) / 2;
    out.t(v0, v1, v2, fx, fy, 0); out.t(v0, v2, v3, fx, fy, 0);
  }
}
type V3 = [number, number, number];
/** RENDER_3D_OPENGL::generateCylinder: a tube between two radii, its two ring faces and both walls. */
function cylinder(out: Tris, cx: number, cy: number, ri: number, ro: number, zTop: number, zBot: number, n: number): void {
  const { inner, outer } = ring(cx, cy, ri, ro, n);
  for (let i = 0; i + 1 < inner.length; i++) {
    const vi0 = inner[i], vi1 = inner[i + 1], vo0 = outer[i], vo1 = outer[i + 1];
    ringFace(out, vi0, vi1, vo0, vo1, zTop, zTop, 1);
    ringFace(out, vi0, vi1, vo0, vo1, zBot, zBot, -1);
  }
  ringWall(out, outer, cx, cy, zBot, zTop, true);
  ringWall(out, inner, cx, cy, zBot, zTop, false);
}
/** One quad of a ring face, inner edge at zi and outer at zo, facing up (+1) or down (−1). */
function ringFace(out: Tris, vi0: Pt, vi1: Pt, vo0: Pt, vo1: Pt, zi: number, zo: number, dir: 1 | -1): void {
  const a: V3 = [vi1[0], vi1[1], zi], b: V3 = [vi0[0], vi0[1], zi], c: V3 = [vo0[0], vo0[1], zo], d: V3 = [vo1[0], vo1[1], zo];
  // tri3 takes the normal from the winding: order the quad so it faces `dir`
  const nz = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  if ((nz >= 0) === (dir > 0)) out.quad(a, b, c, d); else out.quad(d, c, b, a);
}
/** RENDER_3D_OPENGL::generateInvCone: a countersink's conical face over its plating ring. `angle` in radians. */
function invCone(out: Tris, cx: number, cy: number, ri: number, ro: number, zTop: number, zBot: number, n: number, angle: number, front: boolean): void {
  const radialDiff = ro - ri; let a = angle; if (a < 0.01) a = 0.01;
  let innerHeight = radialDiff / Math.tan(a); const total = zTop - zBot; if (innerHeight > total) innerHeight = total;
  const zInnerTop = front ? zBot + innerHeight : zTop, zInnerBot = front ? zBot : zTop - innerHeight;
  const { inner, outer } = ring(cx, cy, ri, ro, n);
  for (let i = 0; i + 1 < inner.length; i++) {
    const vi0 = inner[i], vi1 = inner[i + 1], vo0 = outer[i], vo1 = outer[i + 1];
    if (front) { ringFace(out, vi0, vi1, vo0, vo1, zInnerTop, zTop, 1); ringFace(out, vi0, vi1, vo0, vo1, zBot, zBot, -1); }
    else { ringFace(out, vi0, vi1, vo0, vo1, zTop, zTop, -1); ringFace(out, vi0, vi1, vo0, vo1, zInnerBot, zBot, 1); }
  }
  ringWall(out, outer, cx, cy, zBot, zTop, true);
  ringWall(out, inner, cx, cy, zInnerBot, zInnerTop, false);
}
/** RENDER_3D_OPENGL::generateDisk / generateDimple: a via cover, flat or dipping by `depth` towards the board. */
function disk(out: Tris, cx: number, cy: number, r: number, z: number, n: number, top: boolean, depth = 0): void {
  const delta = 2 * Math.PI / n; const cz = depth ? (top ? z - depth : z + depth) : z;
  for (let i = 0; i < n; i++) {
    const a0 = delta * i, a1 = delta * (i + 1);
    const p0: V3 = [cx + Math.cos(a0) * r, cy - Math.sin(a0) * r, z], p1: V3 = [cx + Math.cos(a1) * r, cy - Math.sin(a1) * r, z], c: V3 = [cx, cy, cz];
    // facing the viewer of its side
    const nz = (p1[0] - p0[0]) * (c[1] - p0[1]) - (p1[1] - p0[1]) * (c[0] - p0[0]);
    if ((nz >= 0) === top) out.tri3(p0, p1, c); else out.tri3(p1, p0, c);
  }
}

// ---------------------------------------------------------------- the board

/** What one mesh of the board is, for its material (RENDER_3D_OPENGL::setLayerMaterial) and its visibility row. */
export type LayerKind = "copper" | "plated" | "offboard" | "mask" | "silk" | "paste" | "adhesive" | "user" | "body" | "barrels" | "plugs" | "cover";
export interface LayerMesh {
  /** the board layer ("F.Cu", "F.Mask", …) or "board" / "barrels" / "plugs" */
  layer: string; kind: LayerKind;
  tris: Tris;
  /** the layer's Z range (KiCad frame) */
  zTop: number; zBot: number;
  /** the 2D polygons the faces were made of (flat outer / hole list), for tests and picking */
  polys: Polys;
}
export interface Board3D {
  stack: Stack3D;
  /** m_board_poly: the outline with its cut-outs */
  board: Polys;
  meshes: LayerMesh[];
  /** the copper layers top down */
  copper: string[];
  /** the board's bounding box (board frame) and KiCad's 3D unit per mm (BiuTo3dUnits × 1e6) */
  bbox: [number, number, number, number]; unitsPerMm: number;
}

const PLOT: PlotOptions = { plotReference: true, plotValue: true, subtractMaskFromSilk: false };
/** BOARD_ADAPTER's per-layer polygon set (m_layers_poly) from the items on a layer, merged as the plotter knocks out. */
function layerPolys(m: BoardModel, layer: string, log: PlotLog): Polys {
  let have: Polys = [], add: Polys = [];
  const flush = (): void => { if (add.length) { have = union(have.concat(add)); add = []; } };
  for (const p of plotLayer(m, layer, PLOT, log)) {
    const polys = primPolys(p); if (!polys.length) continue;
    if (p.clear) { flush(); have = subtract(have, union(polys)); } else add.push(...polys);
  }
  flush(); return have;
}
const PHYSICAL = /^(F|B|In\d+)\.Cu$|^[FB]\.(SilkS|Mask|Paste|Adhes)$/;
/** LSET::PhysicalLayersMask (copper and the board technical layers) */
export const isPhysical = (l: string): boolean => PHYSICAL.test(l);
const isFrontLayer = (l: string): boolean => /^F\./.test(l);

/**
 * Everything the OpenGL renderer draws of the board except the parts' models: BOARD_ADAPTER::CreateLayers and
 * RENDER_3D_OPENGL::bgWorker.  `enabled` tells which layers to build (Is3dLayerEnabled over the visibility); the
 * board body, barrels and plugs are always built (the scene shows or hides them).
 */
export function board3D(doc: FabDoc, opts: RenderOptions3D = DEFAULT_RENDER_OPTIONS, enabled: (layer: string) => boolean = () => true): Board3D {
  const b = boardBuilder(doc, opts);
  for (const layer of b.layerOrder) if (enabled(layer) || b.always(layer)) b.build(layer);
  return b.board3D;
}

/**
 * board3D in steps, for a caller that builds a layer only when it is first shown (BOARD_ADAPTER builds the layers
 * Is3dLayerEnabled names; a board's inner copper and user layers are most of its polygons and are not drawn until
 * their Appearance row is on) or that draws between the steps.  `layerOrder` is every step in the order board3D
 * takes them: "board" (the body), the copper layers top down, the technical layers, then "barrels" and "plugs".
 * `build` adds a step's meshes to `board3D.meshes` (once) and returns them.
 */
export interface BoardBuilder {
  board3D: Board3D;
  layerOrder: string[];
  /** a step that is built whether its layer is enabled or not (the body, the barrels, the plugs) */
  always(layer: string): boolean;
  built(layer: string): boolean;
  build(layer: string): LayerMesh[];
}

export function boardBuilder(doc: FabDoc, opts: RenderOptions3D = DEFAULT_RENDER_OPTIONS): BoardBuilder {
  const stack = stack3D(doc, opts.thicknessScale);
  const full = boardModel(doc, (doc as unknown as { setupNode?: SNode | null }).setupNode || null);
  // render.show_zones: zone fills on copper and technical layers only when on (the masks keep theirs)
  const m: BoardModel = opts.showZones ? full : { ...full, fills: full.fills.filter((f) => /\.Mask$/.test(f.layer)) };
  const copper = full.copper.length >= 2 ? full.copper : ["F.Cu", "B.Cu"];
  const log = new PlotLog();
  const plating = HOLE_PLATING_THICKNESS;
  const half = MM(Math.round(NM(plating) / 2.0));   // KiROUND( GetHolePlatingThickness() / 2.0 )

  // the board outline set (createBoardPolygon / GetBoardPolygonOutlines)
  const shape = boardShape(doc);
  const solid = (pts: Pt[], s: boolean): Pt[] => ((shoelace(pts) > 0) === s ? pts : pts.slice().reverse());
  const board = union(shape.outlines.map((o) => solid(o.contour as Pt[], true)).concat(shape.outlines.flatMap((o) => o.cutouts.map((c) => solid(c as Pt[], false)))));
  const bb = shape.bbox; const boardSize = Math.max(bb[2] - bb[0], bb[3] - bb[1]) || 1;
  const unitsPerMm = RANGE_SCALE_3D / boardSize * HOME_ZOOM_HACK;

  // ---- holes (createLayers: the vias, then the pads)
  const thODs: Polys = [], viaAnnuli: Polys = [];          // FILLED_CIRCLE_2D objects: what DrawCulled subtracts
  const frontODs: Polys = [], backODs: Polys = [];          // counterbore / countersink cut-outs added to m_TH_ODs per side
  const thODPolys: Polys = [], npthODPolys: Polys = [], viaAnnuliPolys: Polys = [];
  const cbFront: Polys = [], cbBack: Polys = [], csFront: Polys = [], csBack: Polys = [], bdFront: Polys = [], bdBack: Polys = [];
  const layerHoles = new Map<string, Polys>(copper.map((l) => [l, []]));   // m_layerHoleMap objects
  const first = copper[0], last = copper[copper.length - 1];
  const vias = m.vias.map((v) => ({ v, mc: machining(viaNode(doc, v)) }));
  for (const { v, mc } of vias) {
    const holeR = v.drill / 2, ringR = (v.sizes ? v.sizes.get(first) ?? v.size : v.size) / 2;
    const capped = (v.capped ?? m.settings.capVias) === true;
    if (v.type !== "through") { for (const l of v.layers) if (layerHoles.has(l)) layerHoles.get(l)!.push(circle(v.x, v.y, holeR + half)); }
    else {
      if (!capped) thODs.push(circle(v.x, v.y, holeR + half));
      if (opts.clipSilkOnViaAnnuli && ringR > 0) viaAnnuli.push(circle(v.x, v.y, ringR));
      thODPolys.push(circle(v.x, v.y, holeR + plating));
      if (opts.clipSilkOnViaAnnuli) viaAnnuliPolys.push(circle(v.x, v.y, ringR));
    }
    for (const bd of mc.drills) {
      const r = bd.size / 2;
      const both = copper.includes(bd.start) && copper.includes(bd.end);
      // the cut-out objects: "Only add if backdrill is larger than original hole"
      if (r > holeR + half && both)
        for (const l of copper) if (inRange(copper, bd.start, bd.end, l)) { layerHoles.get(l)!.push(circle(v.x, v.y, r)); (isFrontLayer(l) ? frontODs : backODs).push(circle(v.x, v.y, r)); }
      // the polygons: backdrillOuterRadiusBIU > holeOuterRadiusBIU, into m_FrontBackdrillPolys for every layer in range (as the C++ does, either side)
      if (both && r + plating > holeR + plating)
        for (const l of copper) if (inRange(copper, bd.start, bd.end, l)) bdFront.push(circle(v.x, v.y, r + plating));
    }
    for (const [pm, front] of [[mc.front, true], [mc.back, false]] as [Machining["front"], boolean][]) {
      if (!postMachined(pm.mode) || !(pm.size / 2 > holeR)) continue;
      const r = pm.size / 2;
      (pm.mode === COUNTERBORE ? (front ? cbFront : cbBack) : (front ? csFront : csBack)).push(circle(v.x, v.y, r));
      (front ? frontODs : backODs).push(circle(v.x, v.y, r));
      for (const l of copper) layerHoles.get(l)!.push(circle(v.x, v.y, r + half));
    }
  }
  const pads = m.footprints.flatMap((fp) => fp.pads).filter(hasHole).map((p) => ({ p, mc: machining(p.node) }));
  for (const { p, mc } of pads) {
    if (isNpth(p)) {
      // "Ensure the silk drawings are clipped to the NPTH hole, like other pad/via holes"
      thODs.push(padHole(p, 0));
      if (opts.clipSilkOnViaAnnuli) viaAnnuliPolys.push(padHole(p, 0));
      npthODPolys.push(padHole(p, 0));
    } else {
      thODs.push(padHole(p, half));
      if (opts.clipSilkOnViaAnnuli) { viaAnnuli.push(padHole(p, half)); viaAnnuliPolys.push(padHole(p, plating)); }
      thODPolys.push(padHole(p, plating));
    }
    const holeR = (p.drill!.w + p.drill!.h) / 4;
    for (const bd of mc.drills) {
      const r = bd.size / 2;
      if (r > holeR + plating && copper.includes(bd.start) && copper.includes(bd.end)) {
        for (const l of copper) if (inRange(copper, bd.start, bd.end, l)) layerHoles.get(l)!.push(circle(p.x, p.y, r));
        (bd.start === "F.Cu" ? bdFront : bdBack).push(circle(p.x, p.y, r));
      }
    }
    for (const [pm, front] of [[mc.front, true], [mc.back, false]] as [Machining["front"], boolean][]) {
      if (!postMachined(pm.mode) || !(pm.size / 2 > holeR)) continue;
      (pm.mode === COUNTERBORE ? (front ? cbFront : cbBack) : (front ? csFront : csBack)).push(circle(p.x, p.y, pm.size / 2));
      (front ? frontODs : backODs).push(circle(p.x, p.y, pm.size / 2));
    }
  }
  const TH_OD = union(thODs), TH_ODP = union(thODPolys), NPTH_ODP = union(npthODPolys);
  const FRONT_OD = union(thODs.concat(frontODs)), BACK_OD = union(thODs.concat(backODs));
  const ANNULI = union(viaAnnuli), CB_F = union(cbFront), CB_B = union(cbBack), CS_F = union(csFront), CS_B = union(csBack), BD_F = union(bdFront), BD_B = union(bdBack);

  const meshes: LayerMesh[] = [];
  const push = (layer: string, kind: LayerKind, polys: Polys, z: LayerZ, wallsOf: "all" | "holes" | "outers" | "none"): void => {
    if (!polys.length) return;
    const tris = new Tris(); slab(tris, polys, z.top, z.bot, wallsOf);
    meshes.push({ layer, kind, tris, zTop: z.top, zBot: z.bot, polys });
  };

  // ---- the board body: m_boardWithHoles, −T/2 … T/2 (renderBoardBody's ApplyScalePosition)
  const cavs = cavities3D(doc, stack, copper);
  const buildBody = (): void => {
  let withHoles = subtract(subtract(board, TH_ODP), NPTH_ODP);
  for (const p of [CB_F, CB_B, CS_F, CS_B, BD_F, BD_B]) if (p.length) withHoles = subtract(withHoles, p);
  // cavities (fab/cavities.ts): the body is cut into slabs at each cavity's floor and ceiling, each slab less the
  // cavities that span it, so a pocket shows where embedded parts sit (Junction's; KiCad has no cavities)
  if (!cavs.length) push("board", "body", withHoles, { top: stack.body / 2, bot: -stack.body / 2 }, "all");
  else {
    const T2 = stack.body / 2, zs = Array.from(new Set([T2, -T2, ...cavs.flatMap((c) => [c.lo, c.hi])])).filter((z) => z >= -T2 - 1e-9 && z <= T2 + 1e-9).sort((a, b) => a - b);
    for (let i = 0; i + 1 < zs.length; i++) {
      const lo = zs[i], hi = zs[i + 1], mid = (lo + hi) / 2; if (hi - lo < 1e-7) continue;
      const cut = cavs.filter((c) => c.lo < mid && c.hi > mid).map((c) => solid(c.poly, true));
      push("board", "body", cut.length ? subtract(withHoles, union(cut)) : withHoles, { top: hi, bot: lo }, "all");
    }
  }
  };
  const cavityCut = (layer: string): Polys => {
    const cu = /\.Cu$/.test(layer), front = isFrontLayer(layer);
    const hit = cavs.filter((c) => (cu ? c.removed.includes(layer) : c.open && (c.side === "top") === front && /^[FB]\.(Mask|SilkS|Paste|Adhes)$/.test(layer)));
    return hit.length ? union(hit.map((c) => solid(c.poly, true))) : [];
  };

  // ---- the layers (bgWorker's loop over the layer map, then the masks of renderSolderMaskLayer)
  const polysOf = new Map<string, Polys>();
  const get = (l: string): Polys => { let p = polysOf.get(l); if (!p) { p = layerPolys(m, l, log); polysOf.set(l, p); } return p; };
  const buildCopper = (layer: string): void => {
    const raw = get(layer), z = layerZPos(stack, layer);
    // DrawCulled( showThickness, outerTH, viaHoles, anti_board )
    let faces = intersect(raw, board);
    faces = subtract(faces, isFrontLayer(layer) ? FRONT_OD : BACK_OD);
    const lh = union(layerHoles.get(layer) || []); if (lh.length) faces = subtract(faces, lh);
    const cc = cavityCut(layer); if (cc.length) faces = subtract(faces, cc);
    let plated: Polys = [];
    if (opts.differentiatePlatedCopper && (layer === first || layer === last)) {
      // TRIM PLATED COPPER TO SOLDERMASK, then subtract it from the unplated copper
      const front = layer === first, maskLayer = front ? "F.Mask" : "B.Mask";
      plated = intersect(intersect(raw, get(maskLayer)), board);
      plated = subtract(subtract(plated, TH_ODP), NPTH_ODP);
      for (const p of front ? [CB_F, CS_F, BD_F] : [CB_B, CS_B, BD_B]) if (p.length) plated = subtract(plated, p);
      faces = subtract(faces, plated);
    }
    push(layer, "copper", faces, z, opts.copperThickness ? "all" : "holes");
    if (plated.length) push(layer, "plated", plated, z, opts.copperThickness ? "all" : "holes");
    if (opts.showOffBoardSilk && (layer === first || layer === last)) {
      // pads of footprints wholly outside the board, unclipped (addPads into m_offboardPads*)
      const side = layer === first ? "F.Cu" : "B.Cu", out: Polys = [];
      for (const fp of m.footprints) {
        const b = fp.item.bbox; if (!b || (b[0] <= bb[2] && b[2] >= bb[0] && b[1] <= bb[3] && b[3] >= bb[1])) continue;
        if ((fp.side === "B.Cu") !== (side === "B.Cu")) continue;
        for (const pad of fp.pads) { if (!pad.layers.has(side)) continue; const prims: Prim[] = []; padPrims(pad, side, m, prims); for (const q of prims) out.push(...primPolys(q)); }
      }
      if (out.length) push(layer, "offboard", subtract(union(out), isFrontLayer(layer) ? FRONT_OD : BACK_OD), z, "none");
    }
  };
  // techLayerList: LSET::AllNonCuMask() less Edge.Cuts and Margin
  const buildTech = (layer: string): void => {
    const mask = /\.Mask$/.test(layer);
    const raw = get(layer);
    if (mask) {
      // renderSolderMaskLayer: the board, less the openings and the through holes, nonCopper thick from the face
      const front = layer === "F.Mask";
      const zPos = front ? stack.z.get("F.Mask")!.bot : stack.z.get("B.Mask")!.top;
      let faces = subtract(subtract(board, raw), front ? FRONT_OD : BACK_OD);
      const cm = cavityCut(layer); if (cm.length) faces = subtract(faces, cm);
      push(layer, "mask", faces, { top: zPos + stack.nonCopper, bot: zPos }, opts.copperThickness ? "all" : "outers");
      // the via covers of generateViaCovers, drawn with the mask (DrawTop / DrawBot at 4 × the non-copper thickness)
      const cover = viaCovers(m, vias, stack, front, unitsPerMm, zPos, plating);
      if (cover.count) meshes.push({ layer, kind: "cover", tris: cover, zTop: zPos, zBot: zPos, polys: [] });
      return;
    }
    const silk = /\.SilkS$/.test(layer);
    let faces = raw;
    if (isPhysical(layer) && !(silk && opts.showOffBoardSilk)) faces = intersect(faces, board);
    faces = subtract(faces, silk && opts.clipSilkOnViaAnnuli ? ANNULI : isFrontLayer(layer) ? FRONT_OD : BACK_OD);
    if (silk && opts.subtractMaskFromSilk && !opts.showOffBoardSilk) faces = subtract(faces, get(layer === "B.SilkS" ? "B.Mask" : "F.Mask"));
    const ct = cavityCut(layer); if (ct.length) faces = subtract(faces, ct);
    const kind: LayerKind = silk ? "silk" : /\.Paste$/.test(layer) ? "paste" : /\.Adhes$/.test(layer) ? "adhesive" : "user";
    push(layer, kind, faces, layerZPos(stack, layer), opts.copperThickness ? "all" : "holes");
  };

  // ---- the hole barrels (generateViasAndPads) and the post-machining plugs (backfillPostMachine)
  const buildBarrels = (): void => {
    if (!opts.platedBarrels) return;
    const barrels = new Tris();
    complexHoles(barrels, m, vias, pads, stack, copper, doc, plating);
    const simple = simpleShells(vias, pads, m, plating, board);
    const zt = layerZPos(stack, "F.Cu").top, zb = layerZPos(stack, "B.Cu").bot;
    if (simple.length) slab(barrels, simple, zt, zb, "all");
    if (barrels.count) meshes.push({ layer: "barrels", kind: "barrels", tris: barrels, zTop: zt, zBot: zb, polys: simple });
  };
  const buildPlugs = (): void => {
    const plugs = backfill(vias, pads, stack, copper, doc, plating);
    if (plugs.count) meshes.push({ layer: "plugs", kind: "plugs", tris: plugs, zTop: stack.body / 2, zBot: -stack.body / 2, polys: [] });
  };
  const tech = TECH_LAYERS.filter((l) => l !== "Edge.Cuts" && l !== "Margin");
  const fixed = new Set(["board", "barrels", "plugs"]), done = new Set<string>();
  const isCopper = new Set(copper);
  return {
    board3D: { stack, board, meshes, copper, bbox: bb, unitsPerMm },
    layerOrder: ["board", ...copper, ...tech, "barrels", "plugs"],
    always: (layer) => fixed.has(layer),
    built: (layer) => done.has(layer),
    build(layer) {
      if (done.has(layer)) return [];
      done.add(layer);
      const from = meshes.length;
      if (layer === "board") buildBody(); else if (layer === "barrels") buildBarrels(); else if (layer === "plugs") buildPlugs();
      else if (isCopper.has(layer)) buildCopper(layer); else if (tech.includes(layer)) buildTech(layer);
      return meshes.slice(from);
    },
  };
}

/** The board's cavities in the 3D frame: each outline with the Z range it takes out (from the copper layers' Z, as the
 *  viewer spaces them), the copper layers it removes, and the side it opens to. */
export function cavities3D(doc: FabDoc, s: Stack3D, copper: string[]): { poly: Pt[]; lo: number; hi: number; open: boolean; side: "top" | "bottom"; removed: string[] }[] {
  const out: { poly: Pt[]; lo: number; hi: number; open: boolean; side: "top" | "bottom"; removed: string[] }[] = [];
  const T2 = s.body / 2;
  for (const c of cavityAreas(doc as never)) {
    if (c.poly.length < 3 || cavityProblem(copper, c.spec) || !s.z.has(c.spec.floor) || !s.z.has(c.spec.ceiling)) continue;
    const f = layerZPos(s, c.spec.floor), g = layerZPos(s, c.spec.ceiling), up = g.bot > f.top;
    const lo = up ? f.top : (c.spec.open ? -T2 : g.top), hi = up ? (c.spec.open ? T2 : g.bot) : f.bot;
    if (hi - lo > 1e-6) out.push({ poly: c.poly.map((p) => [p[0], p[1]] as Pt), lo: Math.max(-T2, lo), hi: Math.min(T2, hi), open: c.spec.open, side: up ? "top" : "bottom", removed: removedLayers(copper, c.spec) });
  }
  return out;
}

/** The (via …) node a fab Via was read from. */
function viaNode(doc: FabDoc, v: Via): SNode {
  const it = v.id ? doc.items.get(v.id) : undefined;
  if (it) return it.node;
  for (const x of doc.items.values()) if (x.kind === "via") { const a = (x.node.find((c) => Array.isArray(c) && c[0] === "at") as SNode | undefined); if (a && Math.abs(Number(a[1]) - v.x) < 1e-9 && Math.abs(Number(a[2]) - v.y) < 1e-9) return x.node; }
  return ["via"];
}

/** GetCircleSegmentCount( diameter ): GetArcToSegmentCount( d / 2, m_MaxError, FULL_CIRCLE ). */
const segCount = (d: number): number => arcSegmentCount(d / 2, MAX_ERROR, 360);

/** generateSimplePlatedHoleShells: the rings between drill and drill + plating of plain through holes. */
function simpleShells(vias: { v: Via; mc: Machining }[], pads: { p: Pad; mc: Machining }[], m: BoardModel, plating: number, board: Polys): Polys {
  const outer: Polys = [], inner: Polys = [], cOuter: Polys = [], cInner: Polys = [];
  for (const { v, mc } of vias) {
    if (!simpleVia(v, mc)) continue;
    const capped = (v.capped ?? m.settings.capVias) === true;
    (capped ? cOuter : outer).push(circle(v.x, v.y, v.drill / 2 + plating));
    (capped ? cInner : inner).push(circle(v.x, v.y, v.drill / 2));
  }
  for (const { p, mc } of pads) { if (!simplePad(p, mc)) continue; outer.push(padHole(p, plating)); inner.push(padHole(p, 0)); }
  // tht_outer − tht_inner − anti-board, plus the capped vias' outer
  let shell = intersect(subtract(union(outer), union(inner)), board);
  if (cOuter.length) shell = union(shell.concat(union(cOuter)));
  return shell;
}

/** BOARD_STACKUP::GetLayerDistance in mm */
const dist = (doc: FabDoc, a: string, b: string): number => stackupLayerDistance(doc as never, a, b);
/** a backdrill's depth from its start face (generateComplexHoles / backfillPostMachine) */
function backdrillDepth(doc: FabDoc, copper: string[], bd: { start: string; end: string }, front: boolean): number {
  let d = front ? dist(doc, bd.start, bd.end) : dist(doc, bd.end, bd.start);
  const mnc = mustNotCut(copper, bd.start, bd.end);
  if (mnc) d += (front ? dist(doc, bd.end, mnc) : dist(doc, mnc, bd.end)) / 2;
  return MM(Math.trunc(NM(d)));
}

/** appendPostMachiningGeometry: the plating of a counterbore (a tube) or a countersink (a cone); the Z it ends at, or null. */
function postMachiningGeometry(out: Tris, cx: number, cy: number, mode: number, size: number, depth: number, angleRad: number, holeInnerR: number, zSurface: number, front: boolean, plating: number): number | null {
  if (plating <= 0 || holeInnerR <= 0 || !postMachined(mode) || size <= 0 || depth <= 0) return null;
  const radius = size * 0.5;
  if (radius <= holeInnerR) return null;
  const zEnd = front ? zSurface - depth : zSurface + depth;
  const zTop = Math.max(zSurface, zEnd), zBot = Math.min(zSurface, zEnd);
  const n = Math.max(12, segCount(Math.max(size, holeInnerR * 2)));
  if (mode === COUNTERSINK) invCone(out, cx, cy, radius, radius + plating, zTop, zBot, n, angleRad, front);
  else cylinder(out, cx, cy, radius, radius + plating, zTop, zBot, n);
  return zEnd;
}

/** generateComplexHoles: barrels of blind, micro, backdrilled and post-machined holes. */
function complexHoles(out: Tris, m: BoardModel, vias: { v: Via; mc: Machining }[], pads: { p: Pad; mc: Machining }[], s: Stack3D, copper: string[], doc: FabDoc, plating: number): void {
  const zTop0 = s.z.get("F.Cu")!.bot + s.fCu * 0.99, zBot0 = s.z.get("B.Cu")!.bot - s.bCu * 0.99;
  const deg = (tenths: number): number => tenths / 10 * Math.PI / 180;
  for (const { v, mc } of vias) {
    if (simpleVia(v, mc)) continue;
    const n = segCount(v.drill), ri = v.drill * 0.5;
    let zt = zTop0, zb = zBot0;
    for (const bd of mc.drills) {
      if (bd.start === "F.Cu" && bd.size > 0) { const e = postMachiningGeometry(out, v.x, v.y, COUNTERSINK, bd.size, backdrillDepth(doc, copper, bd, true), deg(1180), ri, zTop0, true, plating); if (e !== null) zt = Math.min(zt, e); }
      else if (bd.end === "B.Cu" && bd.size > 0) { const e = postMachiningGeometry(out, v.x, v.y, COUNTERSINK, bd.size, backdrillDepth(doc, copper, bd, false), deg(1180), ri, zBot0, false, plating); if (e !== null) zb = Math.max(zb, e); }
    }
    if (postMachined(mc.front.mode)) { const e = postMachiningGeometry(out, v.x, v.y, mc.front.mode, mc.front.size, mc.front.depth, deg(mc.front.angle), ri, zTop0, true, plating); if (e !== null) zt = Math.min(zt, e); }
    if (postMachined(mc.back.mode)) { const e = postMachiningGeometry(out, v.x, v.y, mc.back.mode, mc.back.size, mc.back.depth, deg(mc.back.angle), ri, zBot0, false, plating); if (e !== null) zb = Math.max(zb, e); }
    cylinder(out, v.x, v.y, ri, ri + plating, zt, zb, n);
  }
  // the pads' plated range is shared from one pad to the next, as the C++ declares it outside the loop
  let zt = zTop0, zb = zBot0;
  for (const { p, mc } of pads) {
    if (isNpth(p) || simplePad(p, mc)) continue;
    // "Slot-holed pads have their slot plating generated by ???"
    if (p.drill!.oval && Math.abs(p.drill!.w - p.drill!.h) > 1e-9) continue;
    const n = segCount(p.drill!.w), ri = p.drill!.w * 0.5;
    if (postMachined(mc.front.mode)) { const e = postMachiningGeometry(out, p.x, p.y, mc.front.mode, mc.front.size, mc.front.depth, deg(mc.front.angle), ri, zTop0, true, plating); if (e !== null) zt = Math.min(zt, e); }
    if (postMachined(mc.back.mode)) { const e = postMachiningGeometry(out, p.x, p.y, mc.back.mode, mc.back.size, mc.back.depth, deg(mc.back.angle), ri, zBot0, false, plating); if (e !== null) zb = Math.max(zb, e); }
    cylinder(out, p.x, p.y, ri, ri + plating, zt, zb, n);
  }
  void m;
}

/** generateViaCovers for one side, placed as renderSolderMaskLayer draws them (ApplyScalePosition( zPos, 4 × non-copper )). */
function viaCovers(m: BoardModel, vias: { v: Via; mc: Machining }[], s: Stack3D, front: boolean, u: number, zPos: number, plating: number): Tris {
  const out = new Tris(); const st = m.settings;
  // the list's Z is scaled in KiCad's 3D units: z' = zPos + z · 4 · nonCopper (all in 3D units), back in mm
  const place = (z: number): number => zPos + z * 4 * s.nonCopper * u;
  for (const { v, mc } of vias) {
    const r = v.drill / 2 + 2 * plating, n = segCount(v.drill);
    const top = v.layers[0], bottom = v.layers[v.layers.length - 1];
    const ztop = layerZPos(s, top).top, zbot = layerZPos(s, bottom).bot;
    const covered = front ? ((v.coverFront ?? st.coverFront) || (v.tentFront ?? st.tentFront)) : ((v.coverBack ?? st.coverBack) || (v.tentBack ?? st.tentBack));
    const plugged = front ? (v.plugFront ?? st.plugFront) : (v.plugBack ?? st.plugBack);
    const filled = (v.filled ?? st.fillVias) || (v.capped ?? st.capVias);
    const pm = front ? postMachined(mc.front.mode) : postMachined(mc.back.mode);
    const bd = mc.drills.some((d) => d.start === (front ? "F.Cu" : "B.Cu"));
    if (!covered || pm || bd) continue;
    const z = front ? ztop : zbot, depth = r * 0.3;
    const t = new Tris();
    if (filled || !plugged) disk(t, v.x, v.y, r, z, n, front); else disk(t, v.x, v.y, r, z, n, front, depth);
    for (let i = 0; i < t.pos.length; i += 3) t.pos[i + 2] = place(t.pos[i + 2]);
    const base = out.pos.length / 3; out.pos.push(...t.pos); out.nrm.push(...t.nrm); for (const k of t.idx) out.idx.push(base + k);
  }
  return out;
}

/** backfillPostMachine: board material refilling what a backdrill or post-machining did not cut, in the body's Z. */
function backfill(vias: { v: Via; mc: Machining }[], pads: { p: Pad; mc: Machining }[], s: Stack3D, copper: string[], doc: FabDoc, plating: number): Tris {
  const out = new Tris();
  const boardTop = s.z.get("F.Cu")!.top, boardBot = s.z.get("B.Cu")!.bot, thick = boardTop - boardBot;
  // the plugs are built in the body's unit Z (0 = B.Cu, 1 = F.Cu) and drawn scaled to −T/2 … T/2
  const nz = (z: number): number => (thick <= 0 ? 0.5 : (z - boardBot) / thick);
  const toBody = (z: number): number => -s.body / 2 + z * s.body;
  const deg = (tenths: number): number => tenths / 10 * Math.PI / 180;
  const plug = (cx: number, cy: number, ro: number, plugR: number, n: number, zTop: number, zBot: number, topA: number, botA: number): void => {
    // a plug no wider than the hole's plating is no material at all
    if (!(plugR > ro)) return;
    const t = new Tris();
    if (topA !== 0 && botA !== 0) { const mid = (zTop + zBot) / 2; invCone(t, cx, cy, ro, plugR, nz(zTop), nz(mid), n, topA, true); invCone(t, cx, cy, ro, plugR, nz(mid), nz(zBot), n, botA, false); }
    else if (topA !== 0) invCone(t, cx, cy, ro, plugR, nz(zTop), nz(zBot), n, topA, true);
    else if (botA !== 0) invCone(t, cx, cy, ro, plugR, nz(zTop), nz(zBot), n, botA, false);
    else cylinder(t, cx, cy, ro, plugR, nz(zTop), nz(zBot), n);
    for (let i = 0; i < t.pos.length; i += 3) t.pos[i + 2] = toBody(t.pos[i + 2]);
    const base = out.pos.length / 3; out.pos.push(...t.pos); out.nrm.push(...t.nrm); for (const k of t.idx) out.idx.push(base + k);
  };
  const one = (x: number, y: number, drill: number, mc: Machining, topLayer: string, bottomLayer: string): void => {
    const ri = drill * 0.5, ro = ri + plating, n = segCount(drill);
    const zt = layerZPos(s, topLayer), zb = layerZPos(s, bottomLayer);
    const holeTop = zt.top; let plugTop = zt.bot; let plugBot = zb.top; const holeBot = zb.bot;
    let topA = 0, botA = 0, plugR = ro;
    for (const bd of mc.drills) {
      if (bd.start === "F.Cu" && bd.size > 0) { plugTop = Math.min(plugTop, holeTop - backdrillDepth(doc, copper, bd, true)); plugR = Math.max(plugR, bd.size * 0.5); }
      else if (bd.end === "B.Cu" && bd.size > 0) { plugBot = Math.max(plugBot, holeBot + backdrillDepth(doc, copper, bd, false)); plugR = Math.max(plugR, bd.size * 0.5); }
    }
    if (postMachined(mc.front.mode) && mc.front.size * 0.5 > ro && mc.front.depth > 0) { plugTop = Math.min(plugTop, holeTop - mc.front.depth); plugR = Math.max(plugR, mc.front.size * 0.5); if (mc.front.mode === COUNTERSINK) topA = deg(mc.front.angle); }
    if (postMachined(mc.back.mode) && mc.back.size * 0.5 > ro && mc.back.depth > 0) { plugBot = Math.max(plugBot, holeBot + mc.back.depth); plugR = Math.max(plugR, mc.back.size * 0.5); if (mc.back.mode === COUNTERSINK) botA = deg(mc.back.angle); }
    plug(x, y, ro, plugR, n, plugTop, plugBot, topA, botA);
  };
  for (const { v, mc } of vias) one(v.x, v.y, v.drill, mc, v.layers[0], v.layers[v.layers.length - 1]);
  for (const { p, mc } of pads) { if (p.drill!.oval && Math.abs(p.drill!.w - p.drill!.h) > 1e-9) continue; one(p.x, p.y, p.drill!.w, mc, "F.Cu", "B.Cu"); }
  return out;
}
