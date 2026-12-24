// pcb-tools/rigid-flex.ts — rigid-flex boards: regions with their own stackup, bend areas and stiffeners.
//
// KiCad has one stackup per board.  A rigid-flex board has several: the rigid part (the board's own stackup, Board
// Setup > Physical Stackup) and flex parts with fewer copper layers on a polyimide core under coverlay, which bend
// along bend areas and are held flat under connectors by stiffeners.
//
// How it is kept, so KiCad opens the board unchanged and its own DRC still guards most of it:
//
// - The flex stackups are named in the project file, under "junction" > "rigid_flex" > "stackups" (KiCad keeps keys
//   it does not know when it saves a .kicad_pro).  Each one lists the board copper layers it keeps.
// - A region is a rule area on the board, named "Flex: <stackup name>".  It sits on the copper layers the stackup
//   does NOT have and forbids tracks, pads and pours there, so KiCad's keep-out check (and every router that honours
//   keep-outs) keeps copper off layers that do not exist in the flex.
// - A bend area is a rule area named "Bend: R 1 mm, 90°, inner top" on every copper layer that forbids vias, pads and
//   footprints (KiCad checks those too).  Its bend line is the long middle line of the area.
// - A stiffener is a rule area named "Stiffener: FR4 0.2 mm bottom".
//
// What KiCad cannot check is checked here (rigidFlexMarkers, part of the DRC): a region naming a stackup that does not
// exist or whose layers drifted from it, bends outside the flex or tighter than the flex can take, tracks that cross a
// bend at an angle, solid copper in a bend, vias and holes too close to the rigid-flex boundary, parts on the flex
// without a stiffener, regions that overlap or leave the board.  The outputs (IPC-2581 stackup zones and bend areas,
// a Gerber of the regions, the fab notes) read the same model through rigidFlexModel.
import type { BoardDoc, DesignSettings, DrcMarker, PcbChange, Pt } from "./types";
import { boardOutline, marker } from "./drc";
import { copperStack } from "./net-lengths";
import { padsOf } from "./route-geom";
import { replacedChange, addedChange } from "./changes";
import { zoneFillMode } from "./nodes";
import { K } from "./state";
import { clone } from "./util";

// ---------------------------------------------------------------- the stackups

export interface FlexStackup {
  name: string;
  /** the board copper layers this stackup keeps, outermost first */
  layers: string[];
  /** copper thickness of each layer, mm */
  copper: number;
  /** the polyimide core between two copper layers, mm (one value per gap) */
  core: number;
  coreMaterial: string;
  epsilonR: number;
  /** coverlay over each side (polyimide film with its adhesive), mm; 0 for none */
  coverlayTop: number;
  coverlayBottom: number;
  coverlayMaterial: string;
  /** a flex that keeps moving in use (a hinge): it needs a far larger bend radius */
  dynamic: boolean;
}
export interface RigidFlexSettings {
  stackups: FlexStackup[];
  /** vias, holes and pads keep this far from the edge between rigid and flex, mm */
  transitionClearance: number;
  /** minimum bend radius as a multiple of the flex thickness: one copper layer, two, more, and a dynamic flex */
  bendFactors: { single: number; double: number; multi: number; dynamic: number };
  /** how far a track crossing a bend may be from square to the bend line, degrees */
  bendAngleTolerance: number;
}
export const RF_DEFAULTS = (): RigidFlexSettings => ({ stackups: [], transitionClearance: 0.75, bendFactors: { single: 6, double: 12, multi: 24, dynamic: 100 }, bendAngleTolerance: 10 });

/** A flex stackup with every value filled in. */
export function flexStackup(o: Partial<FlexStackup> & { name: string }): FlexStackup {
  return { name: o.name, layers: Array.isArray(o.layers) && o.layers.length ? o.layers.map(String) : ["F.Cu", "B.Cu"], copper: num(o.copper, 0.018), core: num(o.core, 0.025),
    coreMaterial: o.coreMaterial ? String(o.coreMaterial) : "Polyimide", epsilonR: num(o.epsilonR, 3.3), coverlayTop: num(o.coverlayTop, 0.0275), coverlayBottom: num(o.coverlayBottom, 0.0275),
    coverlayMaterial: o.coverlayMaterial ? String(o.coverlayMaterial) : "Polyimide coverlay", dynamic: !!o.dynamic };
}
function num(v: unknown, d: number): number { const n = typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN; return Number.isFinite(n) && n >= 0 ? n : d; }

/** The project file's rigid-flex settings (the .kicad_pro text or its parsed JSON); defaults when it has none. */
export function rigidFlexSettings(pro: unknown): RigidFlexSettings {
  let j: unknown = pro;
  if (typeof pro === "string") { try { j = JSON.parse(pro); } catch { j = null; } }
  const s = RF_DEFAULTS();
  const rf = j && typeof j === "object" ? ((j as { junction?: { rigid_flex?: Record<string, unknown> } }).junction || {}).rigid_flex : null;
  if (!rf || typeof rf !== "object") return s;
  const raw = Array.isArray(rf.stackups) ? rf.stackups : [];
  s.stackups = raw.filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as { name?: unknown }).name === "string" && !!(x as { name: string }).name)
    .map((x) => flexStackup({ name: String(x.name), layers: x.layers as string[], copper: x.copper_thickness as number, core: x.core_thickness as number, coreMaterial: x.core_material as string,
      epsilonR: x.epsilon_r as number, coverlayTop: x.coverlay_top as number, coverlayBottom: x.coverlay_bottom as number, coverlayMaterial: x.coverlay_material as string, dynamic: x.dynamic as boolean }));
  s.transitionClearance = num(rf.transition_clearance, s.transitionClearance);
  const bf = rf.bend_factors as Record<string, unknown> | undefined;
  if (bf && typeof bf === "object") s.bendFactors = { single: num(bf.single, 6), double: num(bf.double, 12), multi: num(bf.multi, 24), dynamic: num(bf.dynamic, 100) };
  s.bendAngleTolerance = num(rf.bend_angle_tolerance, s.bendAngleTolerance);
  return s;
}
/** The settings as the project file keeps them (junction.rigid_flex). */
export function rigidFlexJson(s: RigidFlexSettings): Record<string, unknown> {
  return {
    stackups: s.stackups.map((t) => ({ name: t.name, layers: t.layers.slice(), copper_thickness: t.copper, core_thickness: t.core, core_material: t.coreMaterial, epsilon_r: t.epsilonR,
      coverlay_top: t.coverlayTop, coverlay_bottom: t.coverlayBottom, coverlay_material: t.coverlayMaterial, dynamic: t.dynamic })),
    transition_clearance: s.transitionClearance, bend_factors: { ...s.bendFactors }, bend_angle_tolerance: s.bendAngleTolerance,
  };
}
/** Ready-made flex stackups (2-layer and 1-layer polyimide as JLCPCB and PCBWay build them: 18 µm copper, 25 µm core,
 *  27.5 µm coverlay of 12.5 µm polyimide and 15 µm adhesive). */
export function presetStackups(copper: string[]): FlexStackup[] {
  const outer = copperStack(copper);
  return [
    flexStackup({ name: "Flex 2L polyimide", layers: [outer[0], outer[outer.length - 1]] }),
    flexStackup({ name: "Flex 1L polyimide", layers: [outer[0]], coverlayBottom: 0 }),
  ];
}
/** The flex's thickness: copper, cores, coverlays. */
export function flexThickness(t: FlexStackup): number {
  const n = t.layers.length; return n * t.copper + Math.max(0, n - 1) * t.core + t.coverlayTop + t.coverlayBottom + (n === 1 ? t.core : 0);
}
/** The bend radius a stackup can take: its thickness times the factor for its layer count (or a dynamic flex's). */
export function minBendRadius(t: FlexStackup, s: RigidFlexSettings): number {
  const f = t.dynamic ? s.bendFactors.dynamic : t.layers.length <= 1 ? s.bendFactors.single : t.layers.length === 2 ? s.bendFactors.double : s.bendFactors.multi;
  return flexThickness(t) * f;
}

// ---------------------------------------------------------------- the areas on the board

export type FlexKind = "flex" | "bend" | "stiffener";
export interface BendSpec { radius: number; angle: number; inner: "top" | "bottom" }
export interface StiffenerSpec { material: string; thickness: number; side: "top" | "bottom" }
export interface FlexArea {
  id: string; kind: FlexKind; name: string; poly: Pt[]; layers: string[];
  stackup?: string; bend?: BendSpec; stiffener?: StiffenerSpec;
  keepout: Record<string, string>;
}

/** What a rule area's name says: "Flex: <stackup>", "Bend: R 1 mm, 90°, inner top", "Stiffener: FR4 0.2 mm bottom". */
export function parseAreaName(name: string): { kind: FlexKind; stackup?: string; bend?: BendSpec; stiffener?: StiffenerSpec } | null {
  const s = String(name || "").trim();
  let m = /^flex\s*(?:region)?\s*:\s*(.+)$/i.exec(s);
  if (m) return { kind: "flex", stackup: m[1].trim() };
  m = /^bend\b\s*:?\s*(.*)$/i.exec(s);
  if (m) {
    const t = m[1], r = /R\s*=?\s*([\d.]+)\s*(mm|mil)?/i.exec(t), a = /([\d.]+)\s*(?:°|deg)/i.exec(t), side = /inner\s*=?\s*(top|bottom)/i.exec(t) || /\b(top|bottom)\b/i.exec(t);
    const radius = r ? parseFloat(r[1]) * (r[2] && r[2].toLowerCase() === "mil" ? 0.0254 : 1) : 1;
    return { kind: "bend", bend: { radius: Number.isFinite(radius) ? radius : 1, angle: a ? Math.min(360, parseFloat(a[1])) : 90, inner: side && side[1].toLowerCase() === "bottom" ? "bottom" : "top" } };
  }
  m = /^stiffener\b\s*:?\s*(.*)$/i.exec(s);
  if (m) {
    const t = m[1], th = /([\d.]+)\s*mm/i.exec(t), side = /\b(top|bottom)\b/i.exec(t);
    const material = t.replace(/([\d.]+)\s*mm/i, "").replace(/\b(top|bottom)\b/i, "").replace(/[,]/g, " ").trim() || "FR4";
    return { kind: "stiffener", stiffener: { material, thickness: th ? parseFloat(th[1]) : 0.2, side: side && side[1].toLowerCase() === "top" ? "top" : "bottom" } };
  }
  return null;
}
const fmtMm = (v: number): string => String(Math.round(v * 1000) / 1000);
export const flexName = (stackup: string): string => `Flex: ${stackup}`;
export const bendName = (b: BendSpec): string => `Bend: R ${fmtMm(b.radius)} mm, ${fmtMm(b.angle)}°, inner ${b.inner}`;
export const stiffenerName = (t: StiffenerSpec): string => `Stiffener: ${t.material} ${fmtMm(t.thickness)} mm ${t.side}`;

/** A zone's outline as points (arcs by their three points). */
export function zonePoly(node: SNode): Pt[] {
  const poly = K.kid(node, "polygon"), pts = poly ? K.kid(poly, "pts") : null; if (!pts) return [];
  const out: Pt[] = [];
  for (const c of pts.slice(1)) {
    if (!Array.isArray(c)) continue;
    if (c[0] === "xy") out.push([K.num(c[1]), K.num(c[2])]);
    else if (c[0] === "arc") for (const k of ["start", "mid", "end"]) { const q = K.kid(c as SNode, k); if (q) out.push([K.num(q[1]), K.num(q[2])]); }
  }
  return out;
}
const zoneLayers = (node: SNode): string[] => { const ls = K.kid(node, "layers"); if (ls) return ls.slice(1).map(K.str); const l = K.kid(node, "layer"); return l ? [K.str(l[1])] : []; };
const keepoutOf = (node: SNode): Record<string, string> => { const k = K.kid(node, "keepout"), out: Record<string, string> = {}; if (k) for (const c of k.slice(1)) if (Array.isArray(c)) out[String(c[0])] = K.str(c[1]); return out; };
export const zoneName = (node: SNode): string => { const n = K.kid(node, "name"); return n ? K.str(n[1]) : ""; };

/** The rigid-flex areas of a board, in file order. */
export function flexAreas(doc: BoardDoc): FlexArea[] {
  const out: FlexArea[] = [];
  for (const it of doc.items.values()) {
    if (it.kind !== "zone" || !K.kid(it.node, "keepout")) continue;
    const name = zoneName(it.node), p = parseAreaName(name); if (!p) continue;
    out.push({ id: it.id, kind: p.kind, name, poly: zonePoly(it.node), layers: zoneLayers(it.node), stackup: p.stackup, bend: p.bend, stiffener: p.stiffener, keepout: keepoutOf(it.node) });
  }
  return out;
}

/** The layers and keep-outs an area of this kind holds on this board (what Board Setup and the checks expect). */
export function areaRules(doc: BoardDoc, kind: FlexKind, st: FlexStackup | null, side?: "top" | "bottom"): { layers: string[]; keepout: Record<string, string> } {
  const copper = copperStack(doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"]);
  const A = "allowed", N = "not_allowed";
  if (kind === "bend") return { layers: copper, keepout: { tracks: A, vias: N, pads: N, copperpour: A, footprints: N } };
  if (kind === "stiffener") return { layers: [side === "top" ? copper[0] : copper[copper.length - 1]], keepout: { tracks: A, vias: A, pads: A, copperpour: A, footprints: A } };
  const keep = new Set(st ? st.layers : copper), missing = copper.filter((l) => !keep.has(l));
  if (!missing.length) return { layers: [copper[0]], keepout: { tracks: A, vias: A, pads: A, copperpour: A, footprints: A } };
  return { layers: missing, keepout: { tracks: N, vias: A, pads: N, copperpour: N, footprints: A } };
}

const KEEPOUT_ORDER = ["tracks", "vias", "pads", "copperpour", "footprints"];
/** Put a rule area's name, layers and keep-outs right (in place on a copy); returns the copy. */
function withRules(node: SNode, name: string, rules: { layers: string[]; keepout: Record<string, string> }): SNode {
  const n = clone(node);
  const li = n.findIndex((c) => Array.isArray(c) && (c[0] === "layers" || c[0] === "layer"));
  const layerNode: SNode = rules.layers.length > 1 ? ["layers", ...rules.layers] : ["layer", rules.layers[0]];
  if (li >= 0) n[li] = layerNode; else n.splice(1, 0, layerNode);
  const ni = n.findIndex((c) => Array.isArray(c) && c[0] === "name");
  if (ni >= 0) n[ni] = ["name", name];
  else { const ui = n.findIndex((c) => Array.isArray(c) && c[0] === "uuid"); n.splice(ui >= 0 ? ui + 1 : 1, 0, ["name", name]); }
  const ki = n.findIndex((c) => Array.isArray(c) && c[0] === "keepout");
  const ko: SNode = ["keepout", ...KEEPOUT_ORDER.map((k) => [k, rules.keepout[k] || "allowed"] as SNode)];
  if (ki >= 0) n[ki] = ko; else n.push(ko);
  return n;
}
/** A new rule area of a rigid-flex kind over `pts`. */
export function flexAreaNode(doc: BoardDoc, pts: Pt[], kind: FlexKind, name: string, st: FlexStackup | null, side?: "top" | "bottom"): SNode {
  const r6 = (v: number): number => Math.round(v * 1e6) / 1e6;
  const base: SNode = ["zone", ["layer", "F.Cu"], ["uuid", K.newUuid()], ["hatch", "edge", 0.5], ["connect_pads", ["clearance", 0]], ["min_thickness", 0.25],
    ["keepout"], ["placement", ["enabled", "no"], ["sheetname", ""]], ["fill", ["thermal_gap", 0.5], ["thermal_bridge_width", 0.5]],
    ["polygon", ["pts", ...pts.map((p) => ["xy", r6(p[0]), r6(p[1])] as SNode)]]];
  return withRules(base, name, areaRules(doc, kind, st, side));
}
/** Add one rigid-flex area (an added change). */
export function addFlexAreaChange(doc: BoardDoc, pts: Pt[], kind: FlexKind, name: string, st: FlexStackup | null, side?: "top" | "bottom"): PcbChange {
  return addedChange(doc, flexAreaNode(doc, pts, kind, name, st, side));
}
/** One area given a new name (and so a new stackup, bend or stiffener) with the layers and keep-outs that go with it. */
export function editAreaChange(doc: BoardDoc, id: string, kind: FlexKind, name: string, st: FlexStackup | null, side?: "top" | "bottom"): PcbChange | null {
  const it = doc.items.get(id); if (!it) return null;
  return replacedChange(it, withRules(it.node, name, areaRules(doc, kind, st, side)));
}
/** The changes that bring every area's layers and keep-outs back in line with its kind and stackup (after a stackup
 *  was edited, or layers were added to the board). */
export function syncFlexAreaChanges(doc: BoardDoc, s: RigidFlexSettings, renames?: Map<string, string>): PcbChange[] {
  const out: PcbChange[] = [];
  for (const a of flexAreas(doc)) {
    const it = doc.items.get(a.id)!;
    let name = a.name, st: FlexStackup | null = null;
    if (a.kind === "flex") { const to = renames && a.stackup ? renames.get(a.stackup) : undefined; if (to) name = flexName(to); st = s.stackups.find((x) => x.name === (to || a.stackup)) || null; if (!st) continue; }
    const want = withRules(it.node, name, areaRules(doc, a.kind, st, a.stiffener ? a.stiffener.side : undefined));
    if (JSON.stringify(want) !== JSON.stringify(it.node)) out.push(replacedChange(it, want));
  }
  return out;
}

// ---------------------------------------------------------------- geometry

export function pointInPoly(p: Pt, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1] || 1e-12) + a[0]) inside = !inside;
  }
  return inside;
}
export function segDist(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}
function segsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o = (p: Pt, q: Pt, r: Pt): number => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = o(a, b, c), d2 = o(a, b, d), d3 = o(c, d, a), d4 = o(c, d, b);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}
/** Whether segment a-b has any part inside the polygon. */
export function segTouchesPoly(a: Pt, b: Pt, poly: Pt[]): boolean {
  if (pointInPoly(a, poly) || pointInPoly(b, poly)) return true;
  for (let i = 0; i < poly.length; i++) if (segsCross(a, b, poly[i], poly[(i + 1) % poly.length])) return true;
  return false;
}
export function polysOverlap(p: Pt[], q: Pt[]): boolean {
  if (p.length < 3 || q.length < 3) return false;
  for (let i = 0; i < p.length; i++) for (let j = 0; j < q.length; j++) if (segsCross(p[i], p[(i + 1) % p.length], q[j], q[(j + 1) % q.length])) return true;
  return q.some((v) => pointInPoly(v, p) && !onEdge(v, p)) || p.some((v) => pointInPoly(v, q) && !onEdge(v, q));
}
const onEdge = (v: Pt, poly: Pt[], eps = 1e-4): boolean => poly.some((a, i) => segDist(v, a, poly[(i + 1) % poly.length]) < eps);
/** Inside or on the boundary, within eps. */
const covers = (poly: Pt[], v: Pt, eps = 1e-3): boolean => pointInPoly(v, poly) || poly.some((a, i) => segDist(v, a, poly[(i + 1) % poly.length]) <= eps);
const polyArea = (p: Pt[]): number => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[i], r = p[(i + 1) % p.length]; a += q[0] * r[1] - r[0] * q[1]; } return a / 2; };
function hull(pts: Pt[]): Pt[] {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]); if (p.length < 3) return p;
  const cr = (o: Pt, a: Pt, b: Pt): number => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: Pt[] = [], up: Pt[] = [];
  for (const q of p) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
/**
 * The bend line of a bend area: the middle line along its length.  The area's smallest enclosing rectangle (one side
 * on a hull edge) gives the direction; the line runs through the middle of the rectangle along its long side.
 * The bend folds across this line, so tracks should cross it square.
 */
export function bendLine(poly: Pt[]): { a: Pt; b: Pt; dir: Pt; width: number } | null {
  const h = hull(poly); if (h.length < 3) return null;
  let best: { area: number; u: Pt; v: Pt; minU: number; maxU: number; minV: number; maxV: number } | null = null;
  for (let i = 0; i < h.length; i++) {
    const p = h[i], q = h[(i + 1) % h.length], l = Math.hypot(q[0] - p[0], q[1] - p[1]); if (l < 1e-9) continue;
    const u: Pt = [(q[0] - p[0]) / l, (q[1] - p[1]) / l], v: Pt = [-u[1], u[0]];
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const r of h) { const a = r[0] * u[0] + r[1] * u[1], b = r[0] * v[0] + r[1] * v[1]; minU = Math.min(minU, a); maxU = Math.max(maxU, a); minV = Math.min(minV, b); maxV = Math.max(maxV, b); }
    const area = (maxU - minU) * (maxV - minV);
    if (!best || area < best.area - 1e-9) best = { area, u, v, minU, maxU, minV, maxV };
  }
  if (!best) return null;
  let { u, v, minU, maxU, minV, maxV } = best;
  if (maxV - minV > maxU - minU) { [u, v] = [v, [-u[0], -u[1]] as Pt]; const a = [minU, maxU]; [minU, maxU] = [minV, maxV]; [minV, maxV] = [-a[1], -a[0]]; }
  const mv = (minV + maxV) / 2, at = (s: number): Pt => [u[0] * s + v[0] * mv, u[1] * s + v[1] * mv];
  const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;
  const a = at(minU), b = at(maxU);
  return { a: [r6(a[0]), r6(a[1])], b: [r6(b[0]), r6(b[1])], dir: u, width: maxV - minV };
}

// ---------------------------------------------------------------- the model the outputs read

export interface RigidFlexZone { id: string; name: string; poly: Pt[]; stackup: FlexStackup; thickness: number }
export interface RigidFlexBend { id: string; name: string; poly: Pt[]; spec: BendSpec; line: { a: Pt; b: Pt } | null; zone: string | null }
export interface RigidFlexModel { zones: RigidFlexZone[]; bends: RigidFlexBend[]; stiffeners: { id: string; name: string; poly: Pt[]; spec: StiffenerSpec }[]; settings: RigidFlexSettings }
/** The board's rigid-flex make-up for the outputs; null for a rigid board. */
export function rigidFlexModel(doc: BoardDoc, pro: unknown): RigidFlexModel | null {
  const s = rigidFlexSettings(pro), areas = flexAreas(doc); if (!areas.length) return null;
  const zones: RigidFlexZone[] = [];
  for (const a of areas) if (a.kind === "flex") { const st = s.stackups.find((x) => x.name === a.stackup); if (st && a.poly.length >= 3) zones.push({ id: a.id, name: a.stackup || "", poly: a.poly, stackup: st, thickness: flexThickness(st) }); }
  const bends = areas.filter((a) => a.kind === "bend" && a.poly.length >= 3).map((a) => {
    const z = zones.find((x) => a.poly.every((p) => covers(x.poly, p)));
    const l = bendLine(a.poly); return { id: a.id, name: a.name, poly: a.poly, spec: a.bend!, line: l ? { a: l.a, b: l.b } : null, zone: z ? z.id : null };
  });
  const stiffeners = areas.filter((a) => a.kind === "stiffener" && a.poly.length >= 3).map((a) => ({ id: a.id, name: a.name, poly: a.poly, spec: a.stiffener! }));
  if (!zones.length && !bends.length && !stiffeners.length) return null;
  return { zones, bends, stiffeners, settings: s };
}

// ---------------------------------------------------------------- the checks

/** The codes these checks report, with their default severity and the line the DRC dialog's rule list shows. */
export const RIGID_FLEX_RULES: [string, "error" | "warning", string][] = [
  ["flex_unknown_stackup", "error", "Flex region names a stackup that does not exist"],
  ["flex_area_rules", "warning", "Rigid-flex area layers or keep-outs differ from its stackup"],
  ["flex_region_overlap", "error", "Flex regions overlap"],
  ["flex_region_outside_board", "warning", "Rigid-flex area outside the board outline"],
  ["bend_outside_flex", "error", "Bend area not inside a flex region"],
  ["bend_radius_too_small", "error", "Bend radius below the flex stackup's minimum"],
  ["bend_track_angle", "warning", "Track crosses a bend line at an angle"],
  ["bend_solid_copper", "warning", "Solid copper pour in a bend area"],
  ["flex_transition_clearance", "warning", "Via, hole or pad too close to the rigid-flex transition"],
  ["flex_component_unstiffened", "warning", "Component on flex without a stiffener"],
];

export function rigidFlexMarkers(doc: BoardDoc, ds: DesignSettings | null, pro?: unknown): DrcMarker[] {
  const areas = flexAreas(doc); if (!areas.length) return [];
  const src = pro !== undefined ? pro : (ds as unknown as { rigidFlex?: unknown } | null)?.rigidFlex;
  const s = src && typeof src === "object" && "stackups" in (src as object) && Array.isArray((src as RigidFlexSettings).stackups) && (src as RigidFlexSettings).bendFactors ? src as RigidFlexSettings : rigidFlexSettings(src);
  const sev = (code: string): string => { const r = RIGID_FLEX_RULES.find((x) => x[0] === code); const v = ds && ds.severities ? ds.severities[code] : undefined; return v || (r ? r[1] : "warning"); };
  const out: DrcMarker[] = [];
  const push = (code: string, p: Pt, text: string, ids: string[]): void => { const v = sev(code); if (v !== "ignore") out.push(marker(code, v, p[0], p[1], text, ids)); };
  const mid = (poly: Pt[]): Pt => { let x = 0, y = 0; for (const p of poly) { x += p[0]; y += p[1]; } return poly.length ? [x / poly.length, y / poly.length] : [0, 0]; };
  const flex = areas.filter((a) => a.kind === "flex"), bends = areas.filter((a) => a.kind === "bend"), stiff = areas.filter((a) => a.kind === "stiffener");
  const stackOf = (a: FlexArea): FlexStackup | null => s.stackups.find((x) => x.name === a.stackup) || null;
  const outline = boardOutline(doc).outline;
  // the areas themselves
  for (const a of areas) {
    if (a.poly.length < 3) continue;
    const st = a.kind === "flex" ? stackOf(a) : null;
    if (a.kind === "flex" && !st) { push("flex_unknown_stackup", a.poly[0], `${a.name}: no flex stackup is called "${a.stackup}" (Place > Rigid-Flex > Rigid-Flex Setup)`, [a.id]); continue; }
    const want = areaRules(doc, a.kind, st, a.stiffener ? a.stiffener.side : undefined);
    const same = want.layers.slice().sort().join() === a.layers.slice().sort().join() && KEEPOUT_ORDER.every((k) => (a.keepout[k] || "allowed") === want.keepout[k]);
    if (!same) push("flex_area_rules", a.poly[0], `${a.name}: its layers or keep-outs no longer match ${a.kind === "flex" ? `stackup "${a.stackup}"` : `a ${a.kind} area`} (OK in Place > Rigid-Flex > Rigid-Flex Setup puts them right)`, [a.id]);
    if (outline && a.poly.some((p) => !covers(outline, p, 0.01))) push("flex_region_outside_board", a.poly.find((p) => !covers(outline, p, 0.01))!, `${a.name} reaches outside the board outline`, [a.id]);
  }
  for (let i = 0; i < flex.length; i++) for (let j = i + 1; j < flex.length; j++) if (polysOverlap(flex[i].poly, flex[j].poly)) push("flex_region_overlap", mid(flex[i].poly), `${flex[i].name} and ${flex[j].name} overlap: a spot of board can have one stackup only`, [flex[i].id, flex[j].id]);
  // bends
  const segs: { id: string; a: Pt; b: Pt; layer: string; net: string }[] = [];
  for (const it of doc.items.values()) if (it.kind === "segment") { const st = K.kid(it.node, "start"), en = K.kid(it.node, "end"), l = K.kid(it.node, "layer"); if (st && en) segs.push({ id: it.id, a: [K.num(st[1]), K.num(st[2])], b: [K.num(en[1]), K.num(en[2])], layer: l ? K.str(l[1]) : "", net: "" }); }
  for (const b of bends) {
    if (b.poly.length < 3) continue;
    const host = flex.find((f) => f.poly.length >= 3 && b.poly.every((p) => covers(f.poly, p)));
    if (!host) { push("bend_outside_flex", mid(b.poly), `${b.name} is not inside one flex region: only flex can bend`, [b.id]); }
    else {
      const st = stackOf(host);
      if (st && b.bend) { const need = minBendRadius(st, s); if (b.bend.radius + 1e-9 < need) push("bend_radius_too_small", mid(b.poly), `${b.name}: radius ${fmtMm(b.bend.radius)} mm is under the ${fmtMm(need)} mm "${st.name}" can take (${fmtMm(flexThickness(st))} mm thick × ${st.dynamic ? s.bendFactors.dynamic : st.layers.length <= 1 ? s.bendFactors.single : st.layers.length === 2 ? s.bendFactors.double : s.bendFactors.multi}${st.dynamic ? ", dynamic" : ""})`, [b.id, host.id]); }
    }
    const line = bendLine(b.poly);
    if (line) {
      const tol = s.bendAngleTolerance;
      for (const t of segs) {
        const l = Math.hypot(t.b[0] - t.a[0], t.b[1] - t.a[1]); if (l < 1e-6 || !segTouchesPoly(t.a, t.b, b.poly)) continue;
        const cos = Math.abs(((t.b[0] - t.a[0]) * line.dir[0] + (t.b[1] - t.a[1]) * line.dir[1]) / l), off = Math.asin(Math.min(1, cos)) * 180 / Math.PI;
        if (off > tol) push("bend_track_angle", [(t.a[0] + t.b[0]) / 2, (t.a[1] + t.b[1]) / 2], `Track on ${t.layer} crosses ${b.name} ${fmtMm(off)}° from square to the bend line (at most ${fmtMm(tol)}°)`, [t.id, b.id]);
      }
    }
    for (const it of doc.items.values()) {
      if (it.kind !== "zone" || K.kid(it.node, "keepout")) continue;
      const zp = zonePoly(it.node); if (zp.length < 3 || !polysOverlap(zp, b.poly) && !b.poly.every((p) => covers(zp, p)) && !zp.every((p) => covers(b.poly, p))) continue;
      if (zoneFillMode(it.node) === "solid") push("bend_solid_copper", mid(b.poly), `Solid copper pour across ${b.name}: a hatched pour bends without cracking`, [it.id, b.id]);
    }
  }
  // the rigid-flex boundary: the edges of a flex region that are not on the board's own edge
  const edges: { a: Pt; b: Pt; area: FlexArea }[] = [];
  for (const f of flex) for (let i = 0; i < f.poly.length; i++) {
    const a = f.poly[i], b = f.poly[(i + 1) % f.poly.length], m: Pt = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    if (outline && outline.some((p, k) => segDist(m, p, outline[(k + 1) % outline.length]) < 0.01) && outline.some((p, k) => segDist(a, p, outline[(k + 1) % outline.length]) < 0.01)) continue;
    edges.push({ a, b, area: f });
  }
  const tc = s.transitionClearance;
  const near = (p: Pt, r: number): { area: FlexArea; d: number } | null => { let best: { area: FlexArea; d: number } | null = null; for (const e of edges) { const d = segDist(p, e.a, e.b) - r; if (d < tc - 1e-9 && (!best || d < best.d)) best = { area: e.area, d }; } return best; };
  if (tc > 0 && edges.length) {
    for (const it of doc.items.values()) {
      if (it.kind === "via") { const at = K.atOf(it.node), sz = K.kid(it.node, "size"); const r = sz ? K.num(sz[1]) / 2 : 0.3; const h = near([at[0], at[1]], r); if (h) push("flex_transition_clearance", [at[0], at[1]], `Via ${fmtMm(Math.max(0, h.d))} mm from the edge of ${h.area.name} (keep ${fmtMm(tc)} mm: the transition flexes)`, [it.id, h.area.id]); }
      else if (it.kind === "footprint") for (const p of padsOf(it)) {
        if (p.type !== "thru_hole" && p.type !== "np_thru_hole") continue;
        const h = near([p.x, p.y], Math.max(p.w, p.h) / 2); if (h) push("flex_transition_clearance", [p.x, p.y], `Hole of ${it.ref || "?"} pad ${p.number} ${fmtMm(Math.max(0, h.d))} mm from the edge of ${h.area.name} (keep ${fmtMm(tc)} mm)`, [it.id, h.area.id]);
      }
    }
  }
  // parts standing on the flex need a stiffener under them
  for (const it of doc.items.values()) {
    if (it.kind !== "footprint") continue;
    const pads = padsOf(it).filter((p) => p.type === "smd" || p.type === "thru_hole"); if (!pads.length) continue;
    const onFlex = flex.find((f) => f.poly.length >= 3 && pads.some((p) => pointInPoly([p.x, p.y], f.poly)));
    if (!onFlex) continue;
    if (stiff.some((t) => t.poly.length >= 3 && pads.every((p) => pointInPoly([p.x, p.y], t.poly)))) continue;
    const p = pads[0]; push("flex_component_unstiffened", [p.x, p.y], `${it.ref || "A part"} stands on ${onFlex.name} with no stiffener under all its pads`, [it.id, onFlex.id]);
  }
  return out;
}

/** The fab notes for a rigid-flex board: one line per region and bend (the fab drawing and the job file's README). */
export function rigidFlexNotes(m: RigidFlexModel): string[] {
  const out: string[] = ["Rigid-flex board. Rigid areas use the board stackup; flex regions use the stackups below."];
  for (const z of m.zones) out.push(`Flex region "${z.name}": copper ${z.stackup.layers.join(", ")} (${fmtMm(z.stackup.copper * 1000)} µm), ${z.stackup.coreMaterial} core ${fmtMm(z.stackup.core * 1000)} µm, coverlay top ${fmtMm(z.stackup.coverlayTop * 1000)} µm / bottom ${fmtMm(z.stackup.coverlayBottom * 1000)} µm, total ${fmtMm(z.thickness)} mm${z.stackup.dynamic ? ", dynamic flex" : ""}.`);
  for (const b of m.bends) out.push(`${b.name}${b.line ? `, bend line (${fmtMm(b.line.a[0])}, ${fmtMm(b.line.a[1])}) to (${fmtMm(b.line.b[0])}, ${fmtMm(b.line.b[1])}) mm` : ""}.`);
  for (const t of m.stiffeners) out.push(`${t.name}.`);
  return out;
}
export { polyArea };
