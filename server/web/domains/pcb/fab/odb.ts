// web/domains/pcb/fab/odb — the ODB++ job of a board (File > Fabrication Outputs > ODB++ in KiCad, PCB_IO_ODBPP in pcbnew/pcb_io/odbpp).
//
// The tree is KiCad's: matrix/matrix (+ stackup.xml), misc/info (+ userattr, metadata.xml), fonts/standard, and one step
// "pcb" with its header, profile, eda/data (nets, subnets and packages), netlists/cadnet/netlist and one folder per layer
// (attrlist, features, and components or tools where the layer has them).  Records, symbol names, attribute tables and
// number formatting follow odb_entity.cpp, odb_feature.cpp, odb_eda_data.cpp, odb_component.cpp, odb_netlist.cpp and
// odb_util.cpp.  The layer features are made from the same primitives the Gerber writer plots (plot.ts), so a pad is the
// same shape in both outputs: a seg is an L record, an arc an A, a flash a P with a standard symbol (r, rect, oval,
// rect…xr…) and a region or a free polygon an S surface.
//
// The drill layers come from FAB_DRILL_MODEL (backdrill spans named drill1, drill2 … with their BLIND tools, direction and
// must-not-cut layer; via-in-pad and post-machining attributes); the rout layer keeps Edge.Cuts arcs as arc records
// (the profile is polygonised, as GetBoardPolygonOutlines without arcs gives it); a package's outline is its courtyard
// or else FOOTPRINT::GetBoundingHull; net-tie copper shapes become eda/shortf shorts when the nets are written.
import { stackupRows, boardFinish } from "../canvas/board-setup";
import { atOf, has, kid, str } from "../canvas/sexpr";
import { type EdgeArc, boardShape, edgeArcOf } from "../viewer3d/outline";
import { type BoardModel, type Footprint, type Node, type Pad, type Track, type Via, type ZoneFill, isCopper, padShapeOn } from "./model";
import { ODB_STANDARD_FONT } from "./odb-font";
import { Connections, PlotLog, geomPrims, padPrims, plotLayer } from "./plot";
import { courtyardLoops } from "./pnp";
import { primPolys } from "./poly";
import { type Prim, type Pt, area, norm360, rot } from "./prims";
import { type Mode, SECTION_KEYS, recommendedSections, requiredSections } from "./ipc2581";

export interface OdbOptions {
  /** inches instead of millimetres (the "units" property of PCB_IO_ODBPP::SaveBoard) */
  inch?: boolean;
  /** decimal places ("sigfig"): 6 by default, at least 3 (4 in inches), at most 16 */
  precision?: number;
  /** where coordinates are measured from: the page corner, the drill/place file origin or the grid origin */
  origin?: "absolute" | "aux" | "grid";
  /** PRODUCT_MODEL_NAME of misc/info, when one is given */
  productModelName?: string;
  /** ODB_EXPORT_OPTIONS::m_sections: the FAB::SECTION keys (KBCASUMPLRDOIEFGYX) written; null or absent writes every section */
  sections?: Set<string> | null;
  /** m_boardMetadata: misc/metadata.xml (default true) */
  boardMetadata?: boolean;
  /** m_anonymizeNets: nets named NET_1, NET_2 … in net code order (FabAnonymousNetNames) */
  anonymizeNets?: boolean;
  /** m_mpnField: the footprint field whose value is a component's part name (else LIB_NAME) */
  mpnField?: string;
  /** m_layerOverrides: the Layers grid's edits of board layer rows */
  layerOverrides?: OdbLayerOverride[];
  /** BOARD::GetVariantNames, in the board's order (attribute lists of misc/attrlist and the components) */
  variantNames?: string[];
  /** the variant the package is made for (m_variantName; empty for the default) */
  variant?: string;
  /** stop once the matrix is made and give its rows (PreviewOdbMatrix) */
  matrixOnly?: boolean;
  /** the board's enabled layers, in KiCad's order */
  layers: string[];
  /** BOARD::GetLayerName */
  nameOf: (layer: string) => string;
  /** GetBuildVersion */
  version: string;
  date: Date;
}
export interface OdbResult { files: { path: string; text: string }[]; dirs: string[]; warnings: string[]; matrix?: OdbMatrixRow[] }
/** ODB_LAYER_OVERRIDE (common/jobs/job_export_pcb_odb.h): a board layer left out, renamed or retyped. */
export interface OdbLayerOverride { layer: string; include: boolean; odbName: string; odbType: string }
/** ODB_MATRIX_PREVIEW_ROW (odb_export_job.h): one matrix row as the Layers grid shows it. */
export interface OdbMatrixRow { row: number; name: string; type: string; context: string; polarity: string; id: string; startName: string; endName: string; ref: string; layer: string | null; editable: boolean }

// ---------------------------------------------------------------- sections (fab_sections.cpp, odb_export_job.cpp)
/** OdbDefaultSections: every section but DFX for USERDEF, else Table 4's required and recommended optional sections. */
export function odbDefaultSections(mode: Mode): Set<string> {
  if (mode === "USERDEF") return new Set([...SECTION_KEYS].filter((k) => k !== "X"));
  return new Set([...requiredSections(mode), ...recommendedSections(mode)]);
}
/** FAB::SectionKeyString: the keys of a set in SECTION order. */
export const sectionKeyString = (set: Set<string>): string => [...SECTION_KEYS].filter((k) => set.has(k)).join("");
/** FAB::SectionSetFromKeyString: null for a character that names no section. */
export function sectionSetFromKey(key: string): Set<string> | null {
  const out = new Set<string>();
  for (const ch of key) { if (!SECTION_KEYS.includes(ch) || ch.length !== 1) return null; out.add(ch); }
  return out;
}
/** OdbSectionKeyForSelection: no key when the selection is the data set's default. */
export function odbSectionKeyForSelection(mode: Mode, selection: Set<string>): string {
  const d = odbDefaultSections(mode);
  return d.size === selection.size && [...d].every((k) => selection.has(k)) ? "" : sectionKeyString(selection);
}
/** odbJobOptions' m_sections: USERDEF with no section key keeps the unfiltered matrix (null). */
export function odbJobSections(mode: Mode, key: string | null | undefined): Set<string> | null {
  let sections: Set<string> | null = mode !== "USERDEF" ? odbDefaultSections(mode) : null;
  if (key) { const parsed = sectionSetFromKey(key); if (parsed) sections = parsed; }
  return sections;
}
/** ODB::OverridableLayerTypes: the types the Layers grid offers for a board layer. */
export function overridableLayerTypes(layer: string): string[] {
  if (isCopper(layer)) return ["SIGNAL", "POWER_GROUND", "MIXED"];
  // Component, drill, rout and dielectric rows carry structure a drawing layer cannot supply
  return ["SILK_SCREEN", "SOLDER_MASK", "SOLDER_PASTE", "DOCUMENT", "MASK", "CONDUCTIVE_PASTE"];
}
/** OdbPreviewReferenceName: the name of the row a REF uid points at. */
export function odbPreviewReferenceName(ref: string, rows: OdbMatrixRow[]): string { const r = rows.find((x) => x.id === ref); return r ? r.name : ref; }
/** ODB::VARIANT_NAMES::Build: legal, unique names of the board's variants and whether their lists fit in 1000 characters. */
export function odbVariantNames(names: string[]): { names: [string, string][]; renamed: string[]; listsFit: boolean; legal(n: string): string; selected(n: string): string; join(ns: string[]): string } {
  const unnamed = names.map((n) => !legalEntityName(n));
  const bases = names.map((n, i) => (unnamed[i] ? "variant" : legalEntityName(n)));
  const legalNames = uniqueNames(bases, [], 64);
  const pairs: [string, string][] = []; const renamed: string[] = [];
  names.forEach((n, i) => { if (unnamed[i] || legalNames[i] !== bases[i]) renamed.push(n); pairs.push([n, legalNames[i]]); });
  const lc = (x: string): string => x.toLowerCase();
  const legal = (n: string): string => { for (const [src, l] of pairs) if (lc(src) === lc(n)) return l; return legalEntityName(n); };
  const join = (ns: string[]): string => ns.map(legal).join(":");
  const listsFit = join(names).length <= 1000;
  const selected = (n: string): string => { if (!listsFit) return ""; for (const [src, l] of pairs) if (lc(src) === lc(n)) return l; return ""; };
  return { names: pairs, renamed, listsFit, legal, selected, join };
}
/** FOOTPRINT::GetDNPForVariant: the variant's own (dnp …) when it has one, else the footprint's attribute. */
function dnpForVariant(fp: Footprint, variant: string): boolean {
  const v = (fp.node as unknown[]).find((x) => Array.isArray(x) && x[0] === "variant" && str((kid(x as Node, "name") || [])[1]) === variant) as Node | undefined;
  const d = v ? kid(v, "dnp") : null;
  if (d) return d.length < 2 || /^(yes|true)$/.test(str(d[1]));
  const attr = kid(fp.node, "attr");
  return !!attr && attr.slice(1).some((a) => str(a) === "dnp");
}
/** HasIntentionalShorts (pcb_io_odbpp.cpp): a net-tie footprint whose pad group joins two nets. */
/** FOOTPRINT::m_netTiePadGroups, each group's pad numbers (parseNetTiePadGroup) */
function netTieGroups(fp: Footprint): string[][] {
  return (kid(fp.node, "net_tie_pad_groups") || []).slice(1).map((g) => str(g).split(",").map((x) => x.trim()).filter(Boolean));
}
/** SHAPE::Collide( other, 0 ) of two closed polygons: they overlap or touch */
function polysTouch(a: Pt[], b: Pt[]): boolean {
  const inside = (P: Pt[], [x, y]: Pt): boolean => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const [xi, yi] = P[i], [xj, yj] = P[j]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
  const cross = (o: Pt, p: Pt, q: Pt): number => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const onSeg = (p: Pt, q: Pt, r: Pt): boolean => Math.min(p[0], q[0]) - 1e-9 <= r[0] && r[0] <= Math.max(p[0], q[0]) + 1e-9 && Math.min(p[1], q[1]) - 1e-9 <= r[1] && r[1] <= Math.max(p[1], q[1]) + 1e-9;
  const segs = (p1: Pt, p2: Pt, q1: Pt, q2: Pt): boolean => {
    const d1 = cross(q1, q2, p1), d2 = cross(q1, q2, p2), d3 = cross(p1, p2, q1), d4 = cross(p1, p2, q2);
    if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
    return (Math.abs(d1) < 1e-12 && onSeg(q1, q2, p1)) || (Math.abs(d2) < 1e-12 && onSeg(q1, q2, p2)) || (Math.abs(d3) < 1e-12 && onSeg(p1, p2, q1)) || (Math.abs(d4) < 1e-12 && onSeg(p1, p2, q2));
  };
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) if (segs(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length])) return true;
  return (a.length > 0 && inside(b, a[0])) || (b.length > 0 && inside(a, b[0]));
}
function hasIntentionalShorts(m: BoardModel): boolean {
  for (const fp of m.footprints) {
    const groups = netTieGroups(fp);
    if (!groups.length) continue;
    const groupOf = new Map<string, number>(); groups.forEach((g, i) => { for (const n of g) groupOf.set(n, i); });
    const nets = new Map<number, Set<string>>();
    for (const p of fp.pads) {
      const g = groupOf.get(p.number); if (g === undefined || !p.net) continue;
      let set = nets.get(g); if (!set) nets.set(g, set = new Set());
      if (!set.has(p.net)) { set.add(p.net); if (set.size > 1) return true; }
    }
  }
  return false;
}

// ---------------------------------------------------------------- names (odb_util.cpp)
/** ODB::GenLegalEntityName: lower case letters, digits and - _ + . only, at most 64, no leading . - + and no trailing dot. */
export function legalEntityName(s: string): string {
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c >= 65 && c <= 90) out += String.fromCharCode(c + 32);
    else if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || ch === "-" || ch === "_" || ch === "+" || ch === ".") out += ch;
    else out += "_";
  }
  if (out.length > 64) out = out.slice(0, 64);
  out = out.replace(/^[.\-+]+/, "").replace(/\.+$/, "");
  return out;
}
/** ODB::GenLegalNetName / GenLegalComponentName: printable ASCII without the semicolon. */
export function legalName(s: string): string {
  let out = "";
  for (const ch of s) { const c = ch.codePointAt(0)!; out += c >= 33 && c <= 126 && ch !== ";" ? ch : "_"; }
  return out;
}
/** ODB::UniqueNames: a name already taken gets _2, _3 … (never one of the original names). */
export function uniqueNames(bases: string[], reserved: string[], maxLen: number): string[] {
  const cut = bases.map((b) => b.slice(0, maxLen)); const original = new Set(cut); const used = new Set(reserved);
  const next = new Map<string, number>(); const out: string[] = [];
  for (const base of cut) {
    let legal = base;
    if (used.has(legal)) {
      let n = next.get(base) || 2;
      for (;; n++) { const suffix = "_" + n; legal = base.slice(0, maxLen - suffix.length) + suffix; if (!original.has(legal) && !used.has(legal)) break; }
      next.set(base, n);
    }
    out.push(legal); used.add(legal);
  }
  return out;
}
const noSpace = (s: string): string => s.trim().replace(/\s/g, "_");

// ---------------------------------------------------------------- attributes (odb_attribute.cpp)
type Rec = Map<number, string>;
class Attrs {
  private readonly names: string[] = []; private readonly nmap = new Map<string, number>();
  private readonly texts: string[] = []; private readonly tmap = new Map<string, number>();
  private idOf(n: string): number { const k = n.toLowerCase(); let i = this.nmap.get(k); if (i === undefined) { i = this.names.length; this.nmap.set(k, i); this.names.push(k); } return i; }
  private textOf(t: string): number { let i = this.tmap.get(t); if (i === undefined) { i = this.texts.length; this.tmap.set(t, i); this.texts.push(t); } return i; }
  /** a system attribute (.name): a flag, a number or an option's index */
  sys(r: Rec, name: string, value = ""): void { r.set(this.idOf("." + name), value); }
  /** a user-defined attribute (AddUserDefAttribute): its name without the dot */
  user(r: Rec, name: string, value: string): void { r.set(this.idOf(name), value); }
  /** a system TEXT attribute: its value goes to the text table, upper case; an empty text is the default and is not written */
  text(r: Rec, name: string, value: string): void { if (value) r.set(this.idOf("." + name), String(this.textOf(value.replace(/[\r\n]+/g, " ").toUpperCase()))); }
  /** a system list TEXT attribute (ListTextAttribute): the text as given, an empty one too */
  list(r: Rec, name: string, value: string): void { r.set(this.idOf("." + name), String(this.textOf(value))); }
  /** ATTR_MANAGER::WriteAttributes */
  tables(): string {
    return "\n#\n#Feature attribute names\n#\n" + this.names.map((n, i) => `@${i} ${n}\n`).join("") + "\n#\n#Feature attribute text strings\n#\n" + this.texts.map((t, i) => `&${i} ${t}\n`).join("");
  }
}
/** ATTR_RECORD_WRITER::WriteAttributes */
function recAttrs(r: Rec): string {
  if (!r.size) return " ;;";
  return " ;" + [...r.entries()].sort((a, b) => a[0] - b[0]).map(([id, v]) => (v.length ? `${id}=${v}` : String(id))).join(",");
}

/** BuildConvexHull (libs/kimath/src/geometry/convex_hull.cpp): Andrew's monotone chain over the points sorted by x
 *  then y, the repeated closing point dropped. */
export function buildConvexHull(pts: Pt[]): Pt[] {
  const poly = pts.slice().sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const n = poly.length; if (n < 2) return [];
  const cross = (o: Pt, a: Pt, b: Pt): number => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const H: Pt[] = []; let k = 0;
  for (let i = 0; i < n; i++) { while (k >= 2 && cross(H[k - 2], H[k - 1], poly[i]) <= 0) k--; H[k++] = poly[i]; }
  for (let i = n - 2, t = k + 1; i >= 0; i--) { while (k >= t && cross(H[k - 2], H[k - 1], poly[i]) <= 0) k--; H[k++] = poly[i]; }
  if (k > 1 && H[0][0] === H[k - 1][0] && H[0][1] === H[k - 1][1]) k--;
  H.length = k; return H;
}
/** SHAPE::Collide( circle, 0 ): the circle overlaps or touches the closed polygon */
function circleTouchesPoly(cx: number, cy: number, r: number, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > cy) !== (yj > cy) && cx < ((xj - xi) * (cy - yi)) / (yj - yi) + xi) inside = !inside;
    const dx = xi - xj, dy = yi - yj, l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((cx - xj) * dx + (cy - yj) * dy) / l2)) : 0;
    if (Math.hypot(xj + t * dx - cx, yj + t * dy - cy) <= r + 1e-9) return true;
  }
  return inside;
}

// ---------------------------------------------------------------- the drill model (pcbnew/exporters/fab_model/fab_drill_model.cpp)
/** layer_ids.h: F.Cu 0, B.Cu 2, InN.Cu 2(N+1) */
const cuId = (l: string): number => { if (l === "F.Cu") return 0; if (l === "B.Cu") return 2; const k = /^In(\d+)\.Cu$/.exec(l); return k ? 2 * (+k[1] + 1) : -1; };
/** IsCopperLayerLowerThan: a sits below b in the stack */
export const copperLower = (a: string, b: string): boolean => (a === b ? false : a === "B.Cu" ? true : b === "B.Cu" ? false : cuId(a) > cuId(b));
/** DRILL_SPAN: the drilling side first; TopLayer / BottomLayer whatever the direction */
export interface DrillSpanW { start: string; end: string; backdrill: boolean; npth: boolean }
export const spanTopW = (s: DrillSpanW): string => (copperLower(s.start, s.end) ? s.end : s.start);
export const spanBottomW = (s: DrillSpanW): string => (copperLower(s.start, s.end) ? s.start : s.end);
/** DRILL_SPAN::operator< */
export function drillSpanLess(a: DrillSpanW, b: DrillSpanW): number {
  const at = cuId(spanTopW(a)), bt = cuId(spanTopW(b)); if (at !== bt) return at - bt;
  const ab = cuId(spanBottomW(a)), bb = cuId(spanBottomW(b)); if (ab !== bb) return ab - bb;
  if (a.backdrill !== b.backdrill) return a.backdrill ? -1 : 1;
  if (a.npth !== b.npth) return a.npth ? -1 : 1;
  if (a.start !== b.start) return cuId(a.start) - cuId(b.start);
  return cuId(a.end) - cuId(b.end);
}
const spanKeyW = (s: DrillSpanW): string => `${s.start}|${s.end}|${s.backdrill ? 1 : 0}|${s.npth ? 1 : 0}`;
/** FAB_DRILL_MODEL::indexKey: the pair, whether a backdrill, and a backdrill's drilling side */
const indexKeyW = (s: DrillSpanW): string => `${spanTopW(s)}|${spanBottomW(s)}|${s.backdrill ? "b|" + s.start : "-"}`;
/** PADSTACK::POST_MACHINING_PROPS: mode 2 counterbore, 3 countersink; size and depth in nm, angle in tenths of a degree */
export interface PostMachiningW { mode: number; size: number; depth: number; angle: number }
const NO_PM: PostMachiningW = { mode: 0, size: 0, depth: 0, angle: 0 };
function readPostMachining(n: Node | null | undefined, key: string): PostMachiningW {
  const pm = n ? kid(n, key) : null; if (!pm) return NO_PM;
  const mode = str(pm[1]); const v = (k: string): number => { const c = kid(pm, k); return c ? Number(c[1]) || 0 : 0; };
  return { mode: mode === "counterbore" ? 2 : mode === "countersink" ? 3 : 0, size: Math.round(v("size") * 1e6), depth: Math.round(v("depth") * 1e6), angle: Math.round(v("angle") * 10) };
}
/** (backdrill (size s) (layers start end)) / (tertiary_drill …): isBackdrillSet */
function readBackdrill(n: Node | null | undefined, key: string): { start: string; end: string; size: number } | null {
  const d = n ? kid(n, key) : null; if (!d) return null;
  const ls = kid(d, "layers"), s = kid(d, "size"); const size = s ? Number(s[1]) || 0 : 0;
  const start = ls ? str(ls[1]) : "", end = ls ? str(ls[2]) : "";
  return start && end && size > 0 ? { start, end, size } : null;
}
/** DRILL_OPERATION as the ODB++ writer reads it (lengths in mm, the via's or pad's position) */
export interface DrillOpW {
  pad?: Pad; via?: Via; notPlated: boolean; backdrill: boolean; slot: boolean;
  x: number; y: number; d: number; sizeXY: [number, number]; rot: number; top: string; bottom: string;
  front: PostMachiningW; back: PostMachiningW;
}
export interface DrillLayerW { span: DrillSpanW; holes: DrillOpW[]; slots: DrillOpW[] }
/** FAB_DRILL_MODEL( aBoard ): EnumerateDrillSpans( aBoard, true ) and, per span, EnumerateDrillOperations with
 *  m_MergePTHNPTH and m_PadMachining, holes apart from slots; Find() by the index key and plating. */
export function fabDrillModel(m: BoardModel): { layers: DrillLayerW[]; find(span: DrillSpanW, item: Pad | Via, ignorePlating?: boolean): DrillOpW | null } {
  const viaNode = (v: Via): Node | null => (v.id ? ((m.doc.items.get(v.id) || { node: null }).node as Node | null) : null);
  const pair = (v: Via): [string, string] => [v.layers[0], v.layers[v.layers.length - 1]];
  const isFB = (s: DrillSpanW): boolean => spanTopW(s) === "F.Cu" && spanBottomW(s) === "B.Cu";
  // EnumerateDrillSpans
  const uniq: DrillSpanW[] = []; const addU = (s: DrillSpanW): void => { if (!uniq.some((u) => spanKeyW(u) === spanKeyW(s))) uniq.push(s); };
  const addBack = (n: Node | null | undefined): void => { for (const key of ["backdrill", "tertiary_drill"]) { const d = readBackdrill(n, key); if (d) addU({ start: d.start, end: d.end, backdrill: true, npth: false }); } };
  for (const v of m.vias) {
    const [top, bottom] = pair(v);
    if (!(top === "F.Cu" && bottom === "B.Cu")) addU({ start: top, end: bottom, backdrill: false, npth: false });
    addBack(viaNode(v));
  }
  for (const fp of m.footprints) for (const p of fp.pads) addBack(p.node);
  uniq.sort(drillSpanLess);
  const spans: DrillSpanW[] = [{ start: "F.Cu", end: "B.Cu", backdrill: false, npth: false }, ...uniq.filter((s) => s.backdrill || !isFB(s))];
  // EnumerateDrillOperations
  const layers: DrillLayerW[] = [];
  for (const span of spans) {
    const top = spanTopW(span), bottom = spanBottomW(span); const ops: DrillOpW[] = [];
    const backOp = (n: Node | null | undefined, base: { pad?: Pad; via?: Via; x: number; y: number; rot: number }): void => {
      for (const key of ["backdrill", "tertiary_drill"]) {
        const d = readBackdrill(n, key); if (!d || d.start !== span.start || d.end !== span.end) continue;
        ops.push({ ...base, notPlated: true, backdrill: true, slot: false, d: d.size, sizeXY: [d.size, d.size], top, bottom, front: NO_PM, back: NO_PM });
      }
    };
    for (const v of m.vias) {
      if (span.backdrill) { backOp(viaNode(v), { via: v, x: v.x, y: v.y, rot: 0 }); continue; }
      if (!(v.drill > 0)) continue;
      const [vt, vb] = pair(v); if (!((vt === top && vb === bottom) || (vt === bottom && vb === top))) continue;
      const n = viaNode(v);
      ops.push({ via: v, notPlated: false, backdrill: false, slot: false, x: v.x, y: v.y, d: v.drill, sizeXY: [v.drill, v.drill], rot: 0, top: vt, bottom: vb,
        front: readPostMachining(n, "front_post_machining"), back: readPostMachining(n, "back_post_machining") });
    }
    if (span.backdrill || isFB(span)) for (const fp of m.footprints) for (const p of fp.pads) {
      if (span.backdrill) { backOp(p.node, { pad: p, x: p.x, y: p.y, rot: p.rot }); continue; }
      if (!p.drill || !(p.drill.w > 0) || (p.type !== "thru_hole" && p.type !== "np_thru_hole")) continue;
      ops.push({ pad: p, notPlated: p.type === "np_thru_hole", backdrill: false, slot: p.drill.oval && p.drill.w !== p.drill.h, x: p.x, y: p.y, d: Math.min(p.drill.w, p.drill.h), sizeXY: [p.drill.w, p.drill.h],
        rot: p.rot, top: "F.Cu", bottom: "B.Cu", front: readPostMachining(p.node, "front_post_machining"), back: readPostMachining(p.node, "back_post_machining") });
    }
    layers.push({ span, holes: ops.filter((o) => !o.slot), slots: ops.filter((o) => o.slot) });
  }
  const index = new Map<string, Map<Pad | Via, DrillOpW>>();
  for (const l of layers) {
    const k = indexKeyW(l.span); let items = index.get(k); if (!items) index.set(k, (items = new Map()));
    for (const op of l.holes.concat(l.slots)) { const it = (op.pad || op.via)!; if (!items.has(it)) items.set(it, op); }
  }
  return { layers, find(span, item, ignorePlating = false) {
    const op = (index.get(indexKeyW(span)) || new Map()).get(item); if (!op) return null;
    return ignorePlating || op.notPlated === span.npth ? op : null;
  } };
}
/** FabBackdrillMustNotCut: the copper layer just past a backdrill's must-cut layer, from its drilling side. */
export function backdrillMustNotCut(cuStack: string[], start: string, mustCut: string): string {
  const i = cuStack.indexOf(mustCut); if (i < 0) return "";
  if (start === "F.Cu") return i + 1 < cuStack.length ? cuStack[i + 1] : "";
  if (start === "B.Cu") return i > 0 ? cuStack[i - 1] : "";
  return "";
}

// ---------------------------------------------------------------- the writer
interface Subnet { head: string; fids: string[]; index: number }
interface Net { index: number; name: string; subnets: Subnet[] }
interface Row {
  name: string; type: string; context: string; polarity: string; uid: number;
  /** the board layer of a row that has one */
  layer?: string;
  role: "board" | "dielectric" | "drill" | "rout" | "aux" | "comp";
  span?: [string, string]; spanLayers?: [string, string];
  diType?: string; diName?: string; cuTop?: number; cuBottom?: number; ref?: number;
  /** stackup values of the row */
  thickness?: number; copper?: boolean; mask?: boolean; epsilonR?: number | null; lossTangent?: number | null; material?: string;
  /** a drill row's span (ODB_LAYER_NAME::m_drillSpan), its addition type and the items drill_layers holds for it */
  drill?: DrillSpanW; addType?: string; drillItems?: (Pad | Via)[];
  aux?: { kind: string; layer: string; to?: string };
  side?: string;
  /** the stackup item of a dielectric row (its sublayers share it) */
  stackId?: number;
}
interface DrillHit { x: number; y: number; d: number; slot: { w: number; h: number; rot: number } | null; plated: boolean; from: string; to: string; pad?: Pad; via?: Via }

/** The whole ODB++ tree of a board, as text files by their path under the job's root. */
export function writeOdb(m: BoardModel, setup: Node | null, o: OdbOptions): OdbResult {
  const inch = !!o.inch, units = inch ? "INCH" : "MM";
  const floor = inch ? 4 : 3, asked = o.precision === undefined || !isFinite(o.precision) ? 6 : Math.round(o.precision), prec = Math.max(floor, Math.min(16, asked));
  const warnings: string[] = [];
  if (asked < floor) warnings.push(`ODB++ precision ${asked} is below the minimum of ${floor} for these units; using ${prec}.`);
  else if (asked > 16) warnings.push(`ODB++ precision ${asked} is above the maximum of 16; using ${prec}.`);
  const scale = inch ? 1 / 25.4 : 1;
  // PCB_IO_ODBPP::ConfigureExport: components reference packages, so a section set with A carries C
  const sections = o.sections ? new Set(o.sections) : null;
  if (sections && sections.has("A") && !sections.has("C")) { sections.add("C"); warnings.push("ODB++ package section added because components reference packages."); }
  /** ODB_FORMAT::Includes */
  const includes = (k: string): boolean => !sections || sections.has(k);
  const overrides = (o.layerOverrides || []).filter((ov) => !!ov.layer);
  const variantNames = o.variantNames || [];
  const vnames = odbVariantNames(variantNames);
  const componentNets = includes("A"), logicalNets = includes("G");
  const shortNets = !componentNets && !logicalNets && includes("Y") && hasIntentionalShorts(m);
  const writeEdaNets = componentNets || logicalNets || shortNets;
  if (shortNets) warnings.push("ODB++ fabrication data includes EDA nets for intentional shorts.");
  /** FormatTrimmedDecimal: fixed decimals, trailing zeros dropped down to one, no minus sign on a rounded zero */
  const fix = (v: number): string => {
    let s = v.toFixed(prec); const dot = s.indexOf(".");
    while (dot >= 0 && s.length - dot > 2 && s.endsWith("00")) s = s.slice(0, -1);
    if (s[0] === "-" && !/[1-9]/.test(s)) s = s.slice(1);
    return s;
  };
  // KiCad counts in nanometres: a length is rounded to one before it is scaled, so 0.95 never prints as 0.949999
  const nm = (mm: number): number => Math.round(mm * 1e6);
  const data = (mm: number): string => fix(nm(mm) * scale / 1e6);
  /** symbol and drill sizes: thousandths of the output unit (microns or mils) */
  const sym = (mm: number): string => fix(nm(mm) * scale / 1e3);
  const [ox, oy] = o.origin === "aux" ? m.settings.auxOrigin : o.origin === "grid" ? m.settings.gridOrigin : [0, 0];
  const X = (x: number): string => data(x - ox), Y = (y: number): string => data(oy - y);
  let maxUid = 0; const uid = (): number => ++maxUid;
  const files: { path: string; text: string }[] = [];
  const put = (path: string, text: string): void => { files.push({ path, text }); };
  const first = m.copper[0], last = m.copper[m.copper.length - 1];
  const enabled = new Set(o.layers.length ? o.layers : [...m.copper, "F.SilkS", "B.SilkS", "F.Mask", "B.Mask", "F.Paste", "B.Paste"]);
  for (const l of m.copper) enabled.add(l);

  // ---- surfaces: an island runs clockwise as seen (Y down here, so a positive shoelace area), a hole the other way
  const contour = (ptsIn: Pt[], hole: boolean, tag: string): string => {
    let pts = ptsIn.slice();
    if (pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
    if (pts.length < 3) return "";
    const a = area(pts); if (a === 0) return "";
    if (hole ? a > 0 : a < 0) pts = pts.reverse();
    const end = pts[pts.length - 1];
    return `OB ${X(end[0])} ${Y(end[1])} ${tag}\n` + pts.map((p) => `OS ${X(p[0])} ${Y(p[1])}\n`).join("") + "OE\n";
  };
  const surfaceData = (island: Pt[], holes: Pt[][]): string => { const head = contour(island, false, "I"); return head ? head + holes.map((h) => contour(h, true, "H")).join("") : ""; };

  // ---- features of one layer (FEATURES_MANAGER)
  class Features {
    readonly attrs = new Attrs();
    private readonly syms: string[] = []; private readonly smap = new Map<string, number>();
    readonly recs: { text: string; attrs: Rec; tail: string }[] = [];
    private symbol(name: string): number { let i = this.smap.get(name); if (i === undefined) { i = this.syms.length; this.smap.set(name, i); this.syms.push(name); } return i; }
    private add(text: string, tail = ""): number { this.recs.push({ text, attrs: new Map(), tail }); return this.recs.length - 1; }
    line(x1: number, y1: number, x2: number, y2: number, w: number, pol = "P"): number { return this.add(`L ${X(x1)} ${Y(y1)} ${X(x2)} ${Y(y2)} ${this.symbol("r" + sym(w))} ${pol} 0`); }
    arc(x1: number, y1: number, x2: number, y2: number, cx: number, cy: number, w: number, cw: boolean, pol = "P"): number {
      return this.add(`A ${X(x1)} ${Y(y1)} ${X(x2)} ${Y(y2)} ${X(cx)} ${Y(cy)} ${this.symbol("r" + sym(w))} ${pol} 0 ${cw ? "Y" : "N"}`);
    }
    /** a flash: `deg` is the pad's orientation as KiCad stores it; ODB++ turns clockwise */
    pad(x: number, y: number, symbol: string, deg: number, pol = "P"): number { return this.add(`P ${X(x)} ${Y(y)} ${this.symbol(symbol)} ${pol} 0 8 ${fix(norm360(360 - deg))}`); }
    surface(island: Pt[], holes: Pt[][], pol = "P"): number { const d = surfaceData(island, holes); return d ? this.add(`S ${pol} 0`, "\n" + d + "SE") : -1; }
    /** one plot primitive; the indices of the features it made */
    prim(p: Prim): number[] {
      const pol = p.clear ? "N" : "P";
      switch (p.k) {
        case "seg": return p.w > 0 ? [this.line(p.x1, p.y1, p.x2, p.y2, p.w, pol)] : [];
        case "arc": {
          if (!(p.w > 0)) return [];
          const x1 = p.cx + p.r * Math.cos(p.a0), y1 = p.cy + p.r * Math.sin(p.a0), x2 = p.cx + p.r * Math.cos(p.a1), y2 = p.cy + p.r * Math.sin(p.a1);
          // a clockwise turn on screen stays clockwise once Y points up: the picture is the same
          return [this.arc(x1, y1, x2, y2, p.cx, p.cy, p.w, !p.acw, pol)];
        }
        case "circle": return p.d > 0 ? [this.pad(p.x, p.y, "r" + sym(p.d), 0, pol)] : [];
        case "rect": return p.w > 0 && p.h > 0 ? [this.pad(p.x, p.y, `rect${sym(p.w)}x${sym(p.h)}`, p.rot, pol)] : [];
        case "oval": return p.w > 0 && p.h > 0 ? [this.pad(p.x, p.y, `oval${sym(p.w)}x${sym(p.h)}`, p.rot, pol)] : [];
        case "roundrect": return p.w > 0 && p.h > 0 ? [this.pad(p.x, p.y, `rect${sym(p.w)}x${sym(p.h)}xr${sym(p.r)}`, p.rot, pol)] : [];
        case "td": return [];
        default: { const out: number[] = []; for (const poly of primPolys(p)) { const i = this.surface(poly, [], pol); if (i >= 0) out.push(i); } return out; }
      }
    }
    private body(): string { return this.recs.map((r) => r.text + recAttrs(r.attrs) + r.tail + "\n").join(""); }
    /** FEATURES_MANAGER::GenerateFeatureFile */
    file(): string {
      let s = `UNITS=${units}\n#\n#Num Features\n#\nF ${this.recs.length}\n\n`;
      if (!this.recs.length) return s;
      s += "#\n#Feature symbol names\n#\n" + this.syms.map((n, i) => `$${i} ${n}\n`).join("");
      return s + this.attrs.tables() + "#\n#Layer features\n#\n" + this.body();
    }
    /** FEATURES_MANAGER::GenerateProfileFeatures */
    profile(): string {
      let s = `UNITS=${units}\n#\n#Num Features\n#\nF ${this.recs.length}\n`;
      if (this.recs.length) s += "#\n#Layer features\n#\n" + this.body();
      return s;
    }
  }

  // ---- stackup (FAB_STACKUP): the board's own, or KiCad's default for its layer count
  interface StackItem { name: string; kind: "copper" | "dielectric" | "other"; core: boolean; id: number; thickness: number; material: string; epsilonR: number | null; lossTangent: number | null; mask: boolean }
  const stack: StackItem[] = [];
  const rows0 = stackupRows(setup as unknown as SNode | null);
  if (rows0.length) {
    for (const r of rows0) {
      const diel = r.type === "Core" || r.type === "PrePreg" || /^Dielectric /.test(r.layer);
      const mask = /Solder Mask/i.test(r.type);
      stack.push({ name: diel ? "" : r.layer, kind: r.type === "Copper" ? "copper" : diel ? "dielectric" : "other", core: r.type === "Core", id: diel ? Number(r.id) || 0 : 0, thickness: r.thickness || 0,
        material: r.material, epsilonR: diel || mask ? r.epsilonR : null, lossTangent: diel || mask ? r.lossTangent : null, mask });
    }
  } else {
    const n = m.copper.length, total = m.doc.thickness && m.doc.thickness > 0 ? m.doc.thickness : 1.6, cu = 0.035, diel = Math.max(0.01, (total - n * cu) / Math.max(1, n - 1));
    const other = (name: string, mask: boolean): void => { if (enabled.has(name)) stack.push({ name, kind: "other", core: false, id: 0, thickness: mask ? 0.01 : 0, material: "", epsilonR: mask ? 3.3 : null, lossTangent: mask ? 0 : null, mask }); };
    other("F.SilkS", false); other("F.Paste", false); other("F.Mask", true);
    m.copper.forEach((l, i) => {
      stack.push({ name: l, kind: "copper", core: false, id: 0, thickness: cu, material: "", epsilonR: null, lossTangent: null, mask: false });
      if (i < n - 1) stack.push({ name: "", kind: "dielectric", core: (i & 1) === 0, id: i + 1, thickness: diel, material: "FR4", epsilonR: 4.5, lossTangent: 0.02, mask: false });
    });
    other("B.Mask", true); other("B.Paste", false); other("B.SilkS", false);
  }
  const boardThickness = stack.reduce((t, s) => t + (s.kind !== "other" || s.mask ? s.thickness : 0), 0) || m.doc.thickness || 1.6;

  // ---- holes (FAB_DRILL_MODEL, without backdrills)
  const hits: DrillHit[] = [];
  for (const fp of m.footprints) for (const p of fp.pads) {
    if (!p.drill || (p.type !== "thru_hole" && p.type !== "np_thru_hole")) continue;
    hits.push({ x: p.x, y: p.y, d: Math.min(p.drill.w, p.drill.h), slot: p.drill.oval ? { w: p.drill.w, h: p.drill.h, rot: p.rot } : null, plated: p.type === "thru_hole", from: first, to: last, pad: p });
  }
  for (const v of m.vias) {
    if (!(v.drill > 0)) continue;
    const through = v.type === "through";
    hits.push({ x: v.x, y: v.y, d: v.drill, slot: null, plated: true, from: through ? first : v.layers[0], to: through ? last : v.layers[v.layers.length - 1], via: v });
  }
  const viaFlag = (v: Via, own: boolean | null, dflt: boolean): boolean => (own !== null ? own : dflt);
  const S = m.settings;
  const viaTop = (v: Via): boolean => v.layers[0] === first, viaBottom = (v: Via): boolean => v.layers[v.layers.length - 1] === last;
  const protection = (v: Via): { filled: boolean; capped: boolean; tentF: boolean; tentB: boolean; covF: boolean; covB: boolean; plugF: boolean; plugB: boolean } => ({
    filled: viaFlag(v, v.filled, S.fillVias), capped: viaFlag(v, v.capped, S.capVias),
    tentF: viaTop(v) && viaFlag(v, v.tentFront, S.tentFront), tentB: viaBottom(v) && viaFlag(v, v.tentBack, S.tentBack),
    covF: viaTop(v) && viaFlag(v, v.coverFront, S.coverFront), covB: viaBottom(v) && viaFlag(v, v.coverBack, S.coverBack),
    plugF: viaTop(v) && viaFlag(v, v.plugFront, S.plugFront), plugB: viaBottom(v) && viaFlag(v, v.plugBack, S.plugBack) });
  /** ODB::IpcViaType */
  const ipcType = (filled: boolean, capped: boolean, plugged: boolean, covered: boolean, tented: boolean): number =>
    filled ? (capped ? 7 : tented || covered ? 6 : 5) : plugged ? (tented || covered ? 4 : 3) : covered ? 2 : tented ? 1 : 0;

  // ---- the matrix (ODB_MATRIX_ENTITY::InitMatrixLayerData)
  const rows: Row[] = [];
  const stepUid = uid();
  const hasTop = m.footprints.some((fp) => fp.side !== "B.Cu"), hasBot = m.footprints.some((fp) => fp.side === "B.Cu");
  const boardRow = (layer: string): Row | null => {
    const name = legalEntityName(o.nameOf(layer));
    if (/\.Paste$/.test(layer)) return { name, type: "SOLDER_PASTE", context: "BOARD", polarity: "POSITIVE", uid: 0, layer, role: "board" };
    if (/\.SilkS$/.test(layer)) return { name, type: "SILK_SCREEN", context: "BOARD", polarity: "POSITIVE", uid: 0, layer, role: "board" };
    if (/\.Mask$/.test(layer)) return { name, type: "SOLDER_MASK", context: "BOARD", polarity: "POSITIVE", uid: 0, layer, role: "board" };
    if (isCopper(layer)) { const t = (m.doc.layers.get(layer) || { type: "signal" }).type; return { name, type: t === "power" ? "POWER_GROUND" : t === "mixed" ? "MIXED" : "SIGNAL", context: "BOARD", polarity: "POSITIVE", uid: 0, layer, role: "board" }; }
    if (/\.(CrtYd|Fab|Adhes)$/.test(layer) || /^(Dwgs|Cmts|Eco1|Eco2)\.User$/.test(layer) || layer === "Margin" || /^User\.\d+$/.test(layer)) return { name, type: "DOCUMENT", context: "MISC", polarity: "POSITIVE", uid: 0, layer, role: "board" };
    return null;   // Edge.Cuts is the profile and the rout layer
  };
  if (hasTop) rows.push({ name: legalEntityName("COMP_+_TOP"), type: "COMPONENT", context: "BOARD", polarity: "POSITIVE", uid: 0, role: "comp", side: "F.Cu" });
  const added = new Set<string>();
  for (const s of stack) {
    if (s.kind === "dielectric") {
      rows.push({ name: legalEntityName(`DIELECTRIC_${s.id}`), type: "DIELECTRIC", context: "BOARD", polarity: "POSITIVE", uid: 0, role: "dielectric", stackId: s.id, diType: s.core ? "CORE" : "PREPREG", diName: s.material,
        thickness: s.thickness, epsilonR: s.epsilonR, lossTangent: s.lossTangent, material: s.material });
      continue;
    }
    if (!enabled.has(s.name) || added.has(s.name)) continue;
    const r = boardRow(s.name); if (!r) continue;
    added.add(s.name);
    rows.push(Object.assign(r, { thickness: s.thickness, copper: s.kind === "copper", mask: s.mask, epsilonR: s.epsilonR, lossTangent: s.lossTangent, material: s.material }));
  }
  // drill layers: ODB_MATRIX_ENTITY::AddDrillMatrixLayer over FAB_DRILL_MODEL. Each operation lands on its span (a blind
  // via reaching only B.Cu is drilled from there), slots apart by layer pair; the through PTH and NPTH spans are there
  // whenever the board has such holes; the spans in DRILL_SPAN order, backdrills named drill1, drill2 …
  const drillModel = fabDrillModel(m);
  const drillLayers = new Map<string, { span: DrillSpanW; items: (Pad | Via)[] }>();
  const slotHoles = new Map<string, (Pad | Via)[]>();
  {
    let hasPth = false, hasNpth = false;
    for (const fp of m.footprints) for (const p of fp.pads) { hasPth = hasPth || p.type === "thru_hole"; hasNpth = hasNpth || p.type === "np_thru_hole"; }
    const seen = new Map<string, Set<Pad | Via>>();
    const layerOf = (span: DrillSpanW): { span: DrillSpanW; items: (Pad | Via)[] } => { const k = spanKeyW(span); let l = drillLayers.get(k); if (!l) drillLayers.set(k, (l = { span, items: [] })); return l; };
    for (const layer of drillModel.layers) {
      const add = (op: DrillOpW, slot: boolean): void => {
        const item = (op.pad || op.via)!; const ls = layer.span;
        const fromBack = !ls.backdrill && !!op.via && op.bottom === "B.Cu" && op.top !== "F.Cu";
        const span: DrillSpanW = { start: fromBack ? spanBottomW(ls) : ls.start, end: fromBack ? spanTopW(ls) : ls.end, backdrill: ls.backdrill, npth: op.notPlated };
        if (slot && !span.backdrill) { const k = `${spanTopW(span)}|${spanBottomW(span)}`; const l = slotHoles.get(k); if (l) l.push(item); else slotHoles.set(k, [item]); return; }
        const k = spanKeyW(span); let s = seen.get(k); if (!s) seen.set(k, (s = new Set()));
        if (!s.has(item)) { s.add(item); layerOf(span).items.push(item); }
      };
      for (const op of layer.holes) { hasPth = hasPth || (!op.notPlated && !layer.span.backdrill); add(op, false); }
      for (const op of layer.slots) add(op, true);
    }
    if (hasNpth) layerOf({ start: "F.Cu", end: "B.Cu", backdrill: false, npth: true });
    if (hasPth) layerOf({ start: "F.Cu", end: "B.Cu", backdrill: false, npth: false });
  }
  let backdrillIndex = 1;
  for (const d of [...drillLayers.values()].sort((a, b) => drillSpanLess(a.span, b.span))) {
    const s = d.span, top = spanTopW(s), bottom = spanBottomW(s);
    const name = s.backdrill ? `drill${backdrillIndex++}` : `drill_${s.npth ? "non-plated" : "plated"}_${o.nameOf(top)}-${o.nameOf(bottom)}`;
    rows.push({ name: legalEntityName(name), type: "DRILL", addType: s.backdrill ? "BACKDRILL" : undefined, context: "BOARD", polarity: "POSITIVE", uid: 0, role: "drill", drill: s, drillItems: d.items, spanLayers: [top, bottom] });
  }
  rows.push({ name: "rout", type: "ROUT", context: "BOARD", polarity: "POSITIVE", uid: 0, role: "rout", spanLayers: [first, last] });
  for (const l of o.layers) { if (added.has(l)) continue; const r = boardRow(l); if (r) { added.add(l); rows.push(r); } }
  // IPC-4761 via protection layers (AddAuxilliaryMatrixLayer)
  const auxItems = new Map<string, { kind: string; layer: string; to?: string; vias: Via[] }>();
  const auxAdd = (kind: string, layer: string, to: string | undefined, v: Via): void => { const k = `${kind}|${layer}|${to || ""}`; let e = auxItems.get(k); if (!e) { e = { kind, layer, to, vias: [] }; auxItems.set(k, e); } e.vias.push(v); };
  for (const v of m.vias) {
    if (!(v.drill > 0)) continue;
    const pr = protection(v), top = v.layers[0], bot = v.layers[v.layers.length - 1];
    if (pr.filled) auxAdd("filling", top, bot, v);
    if (pr.capped) auxAdd("capping", top, bot, v);
    if (pr.plugF) auxAdd("plugging", top, undefined, v); if (pr.plugB) auxAdd("plugging", bot, undefined, v);
    if (pr.covF) auxAdd("covering", top, undefined, v); if (pr.covB) auxAdd("covering", bot, undefined, v);
    if (pr.tentF) auxAdd("tenting", top, undefined, v); if (pr.tentB) auxAdd("tenting", bot, undefined, v);
  }
  const auxVias = new Map<Row, Via[]>();
  for (const e of [...auxItems.values()].sort((a, b) => ["tenting", "covering", "plugging", "filling", "capping"].indexOf(a.kind) - ["tenting", "covering", "plugging", "filling", "capping"].indexOf(b.kind))) {
    const name = e.to ? `${e.kind}_${o.nameOf(e.layer)}-${o.nameOf(e.to)}` : `${e.kind}_${e.layer === first ? "front" : "back"}`;
    const r: Row = { name: legalEntityName(name), type: "DOCUMENT", context: "BOARD", polarity: "POSITIVE", uid: 0, role: "aux", aux: { kind: e.kind, layer: e.layer, to: e.to }, spanLayers: e.to ? [e.layer, e.to] : undefined };
    rows.push(r); auxVias.set(r, e.vias);
  }
  if (hasBot) rows.push({ name: legalEntityName("COMP_+_BOT"), type: "COMPONENT", context: "BOARD", polarity: "POSITIVE", uid: 0, role: "comp", side: "B.Cu" });
  // ODB_MATRIX_ENTITY::InitMatrixLayerData after the rows: the data set's sections and the Layers grid's overrides
  const isCu = (r: Row): boolean => r.type === "SIGNAL" || r.type === "POWER_GROUND" || r.type === "MIXED";
  const ensureUnique = (): void => { uniqueNames(rows.map((r) => r.name), [], 64).forEach((n, i) => { rows[i].name = n; }); };
  const filtered = !!sections || overrides.length > 0;
  const sameItem = (a: Row, b: Row): boolean => a === b || (a.role === "dielectric" && b.role === "dielectric" && a.stackId === b.stackId);
  /** a core's copper neighbours, taken before rows are left out: the row right above and below it, when copper */
  const adjacent = new Map<Row, [string | undefined, string | undefined]>();
  if (filtered) {
    rows.forEach((r, i) => {
      if (r.diType !== "CORE") return;
      let top: string | undefined, bottom: string | undefined;
      for (let t = i - 1; t >= 0; t--) { if (sameItem(rows[t], r)) continue; if (isCu(rows[t])) top = rows[t].layer; break; }
      for (let b = i + 1; b < rows.length; b++) { if (sameItem(rows[b], r)) continue; if (isCu(rows[b])) bottom = rows[b].layer; break; }
      adjacent.set(r, [top, bottom]);
    });
    const sectionFor = (r: Row): string => {
      if (r.role === "comp") return "A";
      if (r.role === "drill" || r.role === "rout") return "R";
      if (r.role === "aux") return "F";
      switch (r.type) {
        case "SIGNAL": case "POWER_GROUND": case "MIXED": return r.layer === "F.Cu" || r.layer === "B.Cu" ? "O" : "I";
        case "DIELECTRIC": return "E";
        case "SOLDER_MASK": return "M";
        case "SOLDER_PASTE": return "P";
        case "SILK_SCREEN": return "L";
        default: return "D";
      }
    };
    const excluded = new Set(overrides.filter((ov) => !ov.include).map((ov) => ov.layer));
    const kept = rows.filter((r) => includes(sectionFor(r)) && !(r.layer && excluded.has(r.layer)));
    rows.splice(0, rows.length, ...kept);
    // overrides are checked against the final automatic names
    ensureUnique();
    const usedNames = new Set(rows.map((r) => r.name));
    for (const r of rows) for (const ov of overrides) {
      if (r.role !== "board" || r.layer !== ov.layer) continue;
      if (ov.odbName) {
        const name = legalEntityName(ov.odbName);
        if (!name || (name !== r.name && usedNames.has(name))) warnings.push("ODB++ layer name override is empty or collides; using automatic name.");
        else { usedNames.delete(r.name); r.name = name; usedNames.add(name); }
      }
      if (ov.odbType) {
        if (overridableLayerTypes(r.layer).includes(ov.odbType)) r.type = ov.odbType;
        else if (r.type !== ov.odbType) warnings.push("Invalid ODB++ layer type override; using automatic type.");
      }
    }
  }
  ensureUnique();
  const nameByLayer = new Map<string, string>();
  for (const r of rows) if (r.role === "board" && r.layer) nameByLayer.set(r.layer, r.name);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]; if (!r.spanLayers) continue;
    const [start, end] = r.spanLayers;
    if (nameByLayer.has(start) && nameByLayer.has(end)) { r.span = [nameByLayer.get(start)!, nameByLayer.get(end)!]; continue; }
    if (!filtered) { r.span = [nameByLayer.get(start) || "", nameByLayer.get(end) || ""]; continue; }
    const through = r.role === "rout" || (r.role === "drill" && start === first && end === last);
    if (through) { r.span = ["", ""]; continue; }
    warnings.push("ODB++ partial drill layer omitted because a span layer is excluded.");
    rows.splice(i--, 1);
  }
  for (const r of rows) r.uid = uid();
  const cuUid = new Map<string, number>(); for (const r of rows) if (isCu(r) && r.layer) cuUid.set(r.layer, r.uid);
  rows.forEach((r, i) => {
    // a misc layer retyped as mask, paste or silk has no physical side to reference
    if (r.context === "BOARD" && r.layer && (r.type === "SOLDER_MASK" || r.type === "SOLDER_PASTE" || r.type === "SILK_SCREEN")) { const u = cuUid.get(/^B\./.test(r.layer) ? "B.Cu" : "F.Cu"); if (u !== undefined) r.ref = u; }
    if (r.diType !== "CORE") return;
    if (filtered) {
      const [top, bottom] = adjacent.get(r) || [undefined, undefined];
      if (top !== undefined && cuUid.has(top)) r.cuTop = cuUid.get(top);
      if (bottom !== undefined && cuUid.has(bottom)) r.cuBottom = cuUid.get(bottom);
      return;
    }
    for (let t = i - 1; t >= 0; t--) if (isCu(rows[t])) { r.cuTop = rows[t].uid; break; }
    for (let b = i + 1; b < rows.length; b++) if (isCu(rows[b])) { r.cuBottom = rows[b].uid; break; }
  });
  // PreviewOdbMatrix: the rows as the Layers grid lists them
  if (o.matrixOnly) {
    const matrix: OdbMatrixRow[] = rows.map((r, i) => ({ row: i + 1, name: r.name, type: r.type, context: r.context, polarity: r.polarity, id: String(r.uid), startName: r.span ? r.span[0] : "", endName: r.span ? r.span[1] : "",
      ref: r.ref !== undefined ? String(r.ref) : "", layer: r.role === "board" && r.layer ? r.layer : null, editable: r.role === "board" && !!r.layer }));
    return { files: [], dirs: [], warnings, matrix };
  }

  // ---- EDA data (ODB_STEP_ENTITY::InitEdaData)
  const nets: Net[] = [{ index: 0, name: "$NONE$", subnets: [] }]; const netByName = new Map<string, Net>();
  // PCB_IO_ODBPP::CreateEntity: every board net by net code, its base FabAnonymousNetNames' NET_<ordinal> when the
  // job anonymises nets (pcbnew/exporters/fab_model/fab_net_names.cpp), else GenLegalNetName; then
  // ODB::UniqueNames( bases, { "$NONE$" }, npos )
  {
    const declared = [...m.doc.nets.keys()].filter((c) => c > 0).sort((a, b) => a - b).map((c) => m.doc.nets.get(c) || "");
    const seen = new Set<string>(); const boardNets = declared.filter((n) => n && !seen.has(n) && (seen.add(n), true));
    // a pad or track naming a net the net list does not declare is still a board net (the parser creates it after the declared ones)
    const extra = (name: string | undefined): void => { if (name && !seen.has(name)) { seen.add(name); boardNets.push(name); } };
    for (const fp of m.footprints) for (const p of fp.pads) extra(p.net);
    for (const t of m.tracks) extra(t.net);
    for (const v of m.vias) extra(v.net);
    for (const f of m.fills) extra(f.net);
    const bases = boardNets.map((n, i) => (o.anonymizeNets ? `NET_${i + 1}` : legalName(n)));
    uniqueNames(bases, ["$NONE$"], Infinity).forEach((legal, i) => { const n: Net = { index: nets.length, name: legal, subnets: [] }; nets.push(n); netByName.set(boardNets[i], n); });
  }
  const netOf = (name: string | undefined): Net => (name && netByName.get(name)) || nets[0];
  const subnet = (n: Net, head: string): Subnet => { const s: Subnet = { head, fids: [], index: n.subnets.length }; n.subnets.push(s); return s; };
  const edaLayers: string[] = []; const edaLayerIdx = new Map<string, number>();
  const lyr = (name: string): number => { let i = edaLayerIdx.get(name); if (i === undefined) { i = edaLayers.length; edaLayerIdx.set(name, i); edaLayers.push(name); } return i; };
  const fid = (s: Subnet, type: "C" | "H", layerName: string, feature: number): void => { s.fids.push(`FID ${type} ${lyr(layerName)} ${feature}`); };

  // packages: the footprint at the origin, orientation 0, as its file holds it
  interface Pkg { index: number; text: string; pins: string[] }
  const pkgs: Pkg[] = []; const pkgByKey = new Map<string, Pkg>(); const pkgOf = new Map<Footprint, Pkg>();
  const local = (fp: Footprint, p: Pt): Pt => rot(p[0] - fp.x, p[1] - fp.y, -fp.rot);
  const pinName = (pad: Pad, i: number): string => noSpace(pad.number) || `PAD${i}`;
  const pkgData = (island: Pt[]): string => { const d = surfaceData(island, []); return d ? "CT\n" + d + "CE\n" : ""; };
  for (const fp of m.footprints) {
    // FOOTPRINT::GetBoundingBox( true ) of the footprint at the origin, unturned: the anchor grown by 0.25 mm, then
    // every drawing, pad, zone and shown text
    let x0 = -0.25, y0 = -0.25, x1 = 0.25, y1 = 0.25;
    const grow = (pts: Pt[], infl = 0): void => { for (const p of pts) { if (p[0] - infl < x0) x0 = p[0] - infl; if (p[1] - infl < y0) y0 = p[1] - infl; if (p[0] + infl > x1) x1 = p[0] + infl; if (p[1] + infl > y1) y1 = p[1] + infl; } };
    const hullPts: Pt[] = [];   // GetBoundingHull's raw polygons (fields aside), in nanometres
    const hullAdd = (poly: Pt[]): void => { for (const q of poly) hullPts.push([Math.round(q[0] * 1e6), Math.round(q[1] * 1e6)]); };
    const Lp = (q: Pt): Pt => local(fp, q);
    const K = (globalThis as unknown as { KiCadCanvas?: { geomBox?(g: unknown): number[] | null } }).KiCadCanvas;
    for (const g0 of fp.item.geom) {
      const g = g0 as unknown as { t: string; layer?: string; w?: number; x: number; y: number; x1: number; y1: number; x2: number; y2: number; r: number; a0: number; a1: number; anticlockwise: boolean; pts?: Pt[]; rot?: number; field?: string;
        pad?: unknown; hole?: unknown; padText?: unknown; padNum?: unknown; zoneOutline?: boolean; zoneFill?: boolean; zoneHatch?: boolean; point?: unknown; maskCopy?: unknown };
      if (g.pad || g.hole || g.padText || g.padNum || g.zoneHatch || g.point || g.maskCopy) continue;
      if (g.layer && fp.privateLayers.has(g.layer)) continue;
      if (g.zoneOutline || g.zoneFill) { const pts = (g.pts || []).map(Lp); if (g.zoneOutline) grow(pts); else hullAdd(pts); continue; }
      const ps: Prim[] = []; geomPrims(g0, ps, [], new PlotLog());
      const polys = ps.flatMap((p) => primPolys(p)).map((poly) => poly.map(Lp));
      if (g.t === "text") {
        // EDA_TEXT::GetTextBox turned with the text, in the package's frame
        if (!g.field) for (const poly of polys) hullAdd(poly);
        const [lx, ly] = Lp([g.x, g.y]);
        const b = K && K.geomBox ? K.geomBox({ ...g0, x: lx, y: ly, rot: (g.rot || 0) - fp.rot }) : null;
        if (b) grow([[b[0], b[1]], [b[2], b[3]]]);
        continue;
      }
      for (const poly of polys) hullAdd(poly);
      // PCB_SHAPE::GetBoundingBox: the shape's box grown by half its width
      const hw = (g.w || 0) / 2;
      if (g.t === "line") grow([Lp([g.x1, g.y1]), Lp([g.x2, g.y2])], hw);
      else if (g.t === "poly" && g.pts) grow(g.pts.map(Lp), hw);
      else if (g.t === "circle") { const c = Lp([g.x, g.y]); grow([[c[0] - g.r, c[1] - g.r], [c[0] + g.r, c[1] + g.r]], hw); }
      else if (g.t === "arc") {
        // EDA_SHAPE::computeArcBBox: the ends and every quadrant point the sweep passes
        const c = Lp([g.x, g.y]); const e0 = Lp([g.x + g.r * Math.cos(g.a0), g.y + g.r * Math.sin(g.a0)]), e1 = Lp([g.x + g.r * Math.cos(g.a1), g.y + g.r * Math.sin(g.a1)]);
        let s0 = Math.atan2(e0[1] - c[1], e0[0] - c[0]), s1 = Math.atan2(e1[1] - c[1], e1[0] - c[0]);
        if (g.anticlockwise) [s0, s1] = [s1, s0];
        while (s1 < s0) s1 += 2 * Math.PI;
        const pts: Pt[] = [e0, e1];
        for (let k = Math.ceil(s0 / (Math.PI / 2)); k * (Math.PI / 2) <= s1; k++) pts.push([c[0] + g.r * Math.cos(k * Math.PI / 2), c[1] + g.r * Math.sin(k * Math.PI / 2)]);
        grow(pts, hw);
      } else for (const poly of polys) grow(poly);
    }
    const pinLines: string[] = []; const pins: string[] = []; const centres: Pt[] = [];
    fp.pads.forEach((pad, i) => {
      const [px, py] = atOf(pad.node) as [number, number, number];
      centres.push([px, py]);
      const mount = pad.layers.has("F.Cu") ? "F.Cu" : pad.layers.has("B.Cu") ? "B.Cu" : [...pad.layers].find(isCopper) || "";
      let outline = "";
      if (mount) {
        const ps: Prim[] = []; padPrims(pad, mount, m, ps);
        const poly = ps.length ? primPolys(ps[0])[0] : undefined;
        if (poly) outline = pkgData(poly.map((q) => local(fp, q)));
      }
      // PAD::GetBoundingBox and the hull's pad shapes on each layer of the padstack, the hole too
      for (const layer of pad.layers) {
        if (!isCopper(layer)) continue;
        const ps: Prim[] = []; padPrims(pad, layer, m, ps);
        for (const p of ps) {
          for (const poly of primPolys(p)) { const lp = poly.map((q) => local(fp, q)); hullAdd(lp); if (p.k !== "circle" && p.k !== "oval" && p.k !== "rect" && p.k !== "roundrect") grow(lp); }
          // the shape's own box (SHAPE_CIRCLE, SHAPE_SEGMENT, SHAPE_RECT and the rounded one) in the package frame
          if (p.k === "circle") { const c = local(fp, [p.x, p.y]); grow([c], p.d / 2); }
          else if (p.k === "oval") { const r = Math.min(p.w, p.h) / 2, dx = p.w > p.h ? (p.w - p.h) / 2 : 0, dy = p.w > p.h ? 0 : (p.h - p.w) / 2;
            grow([[-dx, -dy], [dx, dy]].map(([u, v]) => { const d = rot(u, v, p.rot); return local(fp, [p.x + d[0], p.y + d[1]]); }), r); }
          else if (p.k === "rect" || p.k === "roundrect") { const r = p.k === "roundrect" ? p.r : 0, hw = p.w / 2 - r, hh = p.h / 2 - r;
            grow([[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([u, v]) => { const d = rot(u, v, p.rot); return local(fp, [p.x + d[0], p.y + d[1]]); }), r); }
        }
      }
      if (pad.drill && pad.drill.w > 0) {
        // TransformHoleToPolygon: the hole's oval (a circle when round)
        const r = Math.min(pad.drill.w, pad.drill.h) / 2, half = Math.abs(pad.drill.w - pad.drill.h) / 2, along = pad.drill.w >= pad.drill.h;
        const hole: Pt[] = [];
        for (let k = 0; k < 32; k++) {
          const a = (k / 32) * 2 * Math.PI, sx = Math.cos(a) >= 0 ? 1 : -1, sy = Math.sin(a) >= 0 ? 1 : -1;
          const q: Pt = [r * Math.cos(a) + (along ? sx * half : 0), r * Math.sin(a) + (along ? 0 : sy * half)];
          const d = rot(q[0], q[1], pad.rot); hole.push(local(fp, [pad.x + d[0], pad.y + d[1]]));
        }
        hullAdd(hole);
      }
      const name = pinName(pad, i); pins.push(name);
      const hole = !!pad.drill && (pad.type === "thru_hole" || pad.type === "np_thru_hole");
      const etype = pad.type === "np_thru_hole" ? "M" : pad.number ? "E" : "U";
      const mtype = pad.property === "pad_prop_pressfit" ? "P" : pad.type === "thru_hole" ? "T" : pad.type === "np_thru_hole" ? "H" : pad.type === "smd" ? "S" : "U";
      pinLines.push(`PIN ${name} ${hole ? "T" : "S"} ${data(px)} ${data(-py)} 0 ${etype} ${mtype}\n${outline}`);
    });
    // the package outline: the front courtyard, the back one over it, else GetBoundingHull
    let outlines: Pt[][] = [];
    for (const side of ["F.CrtYd", "B.CrtYd"]) { const loops = courtyardLoops(fp, side); if (loops && loops.length) outlines = loops.map((l) => l.map((q) => local(fp, q))); }
    if (!outlines.length) {
      // no drawn item: a 1 mm square around the anchor
      if (hullPts.length < 3) hullPts.splice(0, hullPts.length, [-1e6, -1e6], [1e6, -1e6], [1e6, 1e6], [-1e6, 1e6]);
      outlines = [buildConvexHull(hullPts).map((q) => [q[0] / 1e6, q[1] / 1e6] as Pt)];
    }
    let pitch = Infinity;
    for (let i = 0; i < centres.length; i++) for (let j = i + 1; j < centres.length; j++) pitch = Math.min(pitch, Math.hypot(centres[i][0] - centres[j][0], centres[i][1] - centres[j][1]));
    if (centres.length < 2 || !isFinite(pitch)) pitch = 1;
    const name = noSpace(fp.name) || "__";
    const body = `${name} ${data(pitch)} ${data(x0)} ${data(-y1)} ${data(x1)} ${data(-y0)} ;;\n` + outlines.map(pkgData).join("") + pinLines.join("");
    let pkg = pkgByKey.get(body);
    if (!pkg) { pkg = { index: pkgs.length, text: "PKG " + body, pins }; pkgs.push(pkg); pkgByKey.set(body, pkg); }
    pkgOf.set(fp, pkg);
  }

  // components and their toeprints
  const compAttrs: { [side: string]: Attrs } = { "F.Cu": new Attrs(), "B.Cu": new Attrs() };
  const compText: { [side: string]: string[] } = { "F.Cu": [], "B.Cu": [] };
  const usedRefs: { [side: string]: Set<string> } = { "F.Cu": new Set(), "B.Cu": new Set() };
  const padSub = new Map<Pad, Subnet>();
  for (const fp of m.footprints) {
    const side = fp.side === "B.Cu" ? "B.Cu" : "F.Cu", list = compText[side], pkg = pkgOf.get(fp)!;
    const hasCourtyard = (fp.node as unknown[]).some((g) => Array.isArray(g) && /^fp_/.test(String(g[0])) && /\.CrtYd$/.test(str((kid(g as Node, "layer") || [])[1])));
    const hasModel = (fp.node as unknown[]).some((g) => Array.isArray(g) && g[0] === "model" && !has(g as Node, "hide"));
    const isComp = !!fp.pads.length || hasCourtyard || hasModel;
    const index = list.length;
    const toeps: string[] = [];
    fp.pads.forEach((pad, i) => {
      const net = netOf(pad.net);
      const s = subnet(net, `TOP ${side === "B.Cu" ? "B" : "T"} ${isComp ? index : 0} ${i}`);
      padSub.set(pad, s);
      toeps.push(`TOP ${i} ${X(pad.x)} ${Y(pad.y)} ${fix(norm360(360 - pad.rot))} ${side === "B.Cu" ? "M" : "N"} ${net.index} ${s.index} ${pkg.pins[i]}\n`);
    });
    if (!isComp) continue;
    const A = compAttrs[side], rec: Rec = new Map();
    let ref = legalName(fp.ref);
    if (!ref) ref = `UNNAMED${index + 1}`;
    if (ref !== fp.ref) warnings.push(`Component '${fp.ref}' has non-ASCII characters in its designator; converted to '${ref}' for ODB++ export.`);
    if (usedRefs[side].has(ref)) { let k = 1; while (usedRefs[side].has(`${ref}_${k}`)) k++; warnings.push(`Component '${fp.ref}' has an ambiguous designator after conversion; renamed to '${ref}_${k}' for ODB++ export.`); ref = `${ref}_${k}`; }
    usedRefs[side].add(ref);
    const colon = fp.lib.indexOf(":");
    // m_part_name: the MPN field's value when one is chosen (BOM Fields...), else LIB_NAME
    const mpn = o.mpnField ? (fp.props.get(o.mpnField) || "") : "";
    const part = legalName(noSpace(mpn || `${colon >= 0 ? fp.lib.slice(0, colon) : ""}_${fp.name}`));
    const height = parseFloat(fp.props.get("Height") || "");
    if (isFinite(height) && height > 0) A.sys(rec, "comp_height", (inch ? height / 25.4 : height).toFixed(6));
    if (fp.dnp) A.sys(rec, "no_pop");
    // COMP_VARIANT_LIST: the variants that fit the component (GetDNPForVariant), when the board has variants
    if (variantNames.length && vnames.listsFit) A.list(rec, "comp_variant_list", vnames.join(variantNames.filter((v) => !dnpForVariant(fp, v))));
    A.sys(rec, "comp_mount_type", String(fp.pads.some((p) => p.property === "pad_prop_pressfit") ? 3 : fp.smd ? 1 : fp.throughHole ? 2 : 0));
    let text = `# CMP ${index}\nCMP ${pkg.index} ${X(fp.x)} ${Y(fp.y)} ${fp.rot ? fix(norm360(360 - fp.rot)) : "0"} ${side === "B.Cu" ? "M" : "N"} ${ref} ${part}${recAttrs(rec)}\n`;
    const props = [...fp.props.entries()].filter(([k]) => k !== "Reference").map(([k, v]) => [noSpace(k), v] as [string, string]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (const [k, v] of props) if (k) text += `PRP ${k} '${v.replace(/\r/g, "").replace(/\n/g, " ")}'\n`;
    list.push(text + toeps.join("") + "#\n");
  }
  const trackSub = new Map<Track | Via, Subnet>();
  for (const t of m.tracks) trackSub.set(t, subnet(netOf(t.net), "TRC"));
  for (const v of m.vias) trackSub.set(v, subnet(netOf(v.net), "VIA"));
  const planeSub = new Map<Node, Map<string, Subnet>>();
  const planeOf = (f: ZoneFill): Subnet | null => {
    if (!f.zone) return null;
    let byLayer = planeSub.get(f.zone); if (!byLayer) { byLayer = new Map(); planeSub.set(f.zone, byLayer); }
    let s = byLayer.get(f.layer); if (!s) { s = subnet(netOf(f.net), "PLN S E 0"); byLayer.set(f.layer, s); }
    return s;
  };
  const viaSet = new Set<unknown>(m.vias), trackSet = new Set<unknown>(m.tracks), fillSet = new Set<unknown>(m.fills);

  // ---- layers
  // the copper graphics (PCB_SHAPE) of net-tie footprints, by the geometry the plotter tags them with
  const netTieShapes = new Map<unknown, { fp: Footprint; key: string }>();
  for (const fp of m.footprints) {
    if (!netTieGroups(fp).some((g) => g.length)) continue;
    const shapeIds = new Set<string>();
    for (const c of fp.node.slice(1)) if (Array.isArray(c) && /^fp_(line|rect|circle|arc|poly|curve)$/.test(String(c[0]))) { const u = kid(c as Node, "uuid"); if (u) shapeIds.add(str(u[1])); }
    for (const g of fp.item.geom) { const id = (g as { fpChild?: string }).fpChild; if (id && shapeIds.has(id)) netTieShapes.set(g, { fp, key: fp.id + "|" + id }); }
  }
  const netTieFeatures: { fp: Footprint; layer: string; layerName: string; index: number; polys: Pt[][] }[] = [];
  const log = new PlotLog(); const conn = new Connections(m);
  const plotOpt = { plotReference: true, plotValue: true, subtractMaskFromSilk: false };
  const geometry = (v: Via, layer: string): string => "VIA_RoundD" + Math.round(((v.sizes && v.sizes.get(layer)) || v.size) * 1e6);
  /** ODB::ViaInPad (odb_util.cpp): the via's hole touches the copper of a plated pad on F.Cu or B.Cu that both are on
   *  (copper pours do not count) */
  const viaInPad = (v: Via): boolean => {
    const r = v.drill / 2; if (!(r > 0)) return false;
    for (const fp of m.footprints) for (const pad of fp.pads) {
      if (pad.type === "np_thru_hole") continue;
      for (const layer of ["F.Cu", "B.Cu"]) {
        if (!v.layers.includes(layer) || !pad.layers.has(layer)) continue;
        const ps: Prim[] = []; padPrims(pad, layer, m, ps);
        for (const p of ps) for (const poly of primPolys(p)) if (circleTouchesPoly(v.x, v.y, r, poly)) return true;
      }
    }
    return false;
  };
  const layerDir = (r: Row): string => `steps/pcb/layers/${r.name}/`;
  const attrlist = (r: Row): string => {
    let s = `UNITS=${units}\n`;
    // ODB_LAYER_ENTITY::GenerateAttrListFile: a span drilled from below, and a backdrill's must-not-cut layer
    if (r.drill && copperLower(r.drill.start, r.drill.end)) s += ".drill_layer_direction=bottom2top\n";
    if (r.drill && r.drill.backdrill) {
      const stop = backdrillMustNotCut(m.copper, r.drill.start, r.drill.end);
      const row = stop ? rows.find((x) => x.role === "board" && x.layer === stop) : undefined;
      if (row) s += `.backdrill_penetrate_stop_layer=${row.name}\n`;
    }
    if (r.thickness && r.thickness > 0) s += `.layer_dielectric=${data(r.thickness)}\n`;
    if (r.copper) s += `.copper_weight=${fix(inch ? (r.thickness || 0) / 0.035 : (r.thickness || 0) * 1000)}\n`;
    if (r.epsilonR && r.epsilonR > 0) s += `.dielectric_constant=${fix(r.epsilonR)}\n`;
    if (r.lossTangent && r.lossTangent > 0) s += `.loss_tangent=${fix(r.lossTangent)}\n`;
    if (r.material) s += `material=${legalEntityName(r.material)}\n`;
    return s;
  };
  const shape = boardShape(m.doc);
  const edgePlating = boardFinish(setup as unknown as SNode | null).edgePlating;
  for (const r of rows) {
    const F = new Features(); const A = F.attrs; const dir = layerDir(r);
    put(dir + "attrlist", attrlist(r));
    if (r.role === "board" && r.layer) {
      const layer = r.layer, cu = isCopper(layer);
      const tieFeats = new Map<string, { fp: Footprint; feats: number[]; polys: Pt[][] }>();
      for (const p of plotLayer(m, layer, plotOpt, log, conn)) {
        const made = F.prim(p); if (!made.length) continue;
        const src = p.meta ? p.meta.src : undefined;
        const tie = cu && src ? netTieShapes.get(src) : undefined;
        if (tie) {
          const e = tieFeats.get(tie.key) || { fp: tie.fp, feats: [], polys: [] }; tieFeats.set(tie.key, e);
          e.feats.push(...made); e.polys.push(...primPolys(p));
        }
        for (const i of made) {
          const rec = F.recs[i].attrs;
          if (src && padSub.has(src as Pad)) {
            const pad = src as Pad;
            if (cu) fid(padSub.get(pad)!, "C", r.name, i);
            A.sys(rec, "pad_usage", pad.property === "pad_prop_fiducial_glob" ? "2" : pad.property === "pad_prop_fiducial_loc" ? "3" : "0");
            if (pad.property === "pad_prop_testpoint") A.sys(rec, "test_point");
            if (!pad.drill) A.sys(rec, "smd");
          } else if (src && viaSet.has(src)) {
            const v = src as Via;
            if (cu) fid(trackSub.get(v)!, "C", r.name, i);
            A.sys(rec, "pad_usage", "1"); A.text(rec, "geometry", geometry(v, cu ? layer : /^B\./.test(layer) ? last : first));
          } else if (src && trackSet.has(src)) { if (cu) fid(trackSub.get(src as Track)!, "C", r.name, i); }
          else if (src && fillSet.has(src)) {
            const f = src as ZoneFill;
            if (cu) { const s = planeOf(f); if (s) fid(s, "C", r.name, i); }
            const at = f.zone ? (kid(f.zone, "attr") as Node | null) : null;
            if (at && kid(at, "teardrop")) A.sys(rec, "tear_drop");
          } else if (p.text && p.text.text) A.text(rec, "string", p.text.text);
        }
      }
      // RecordNetTieFeature: a net tie's copper shape that made exactly one feature
      for (const e of tieFeats.values()) if (e.feats.length === 1) netTieFeatures.push({ fp: e.fp, layer, layerName: r.name, index: e.feats[0], polys: e.polys });
      put(dir + "features", F.file());
    } else if (r.role === "drill" && r.drill) {
      // ODB_LAYER_ENTITY::InitDrillData: the tools in the order the span's slots and holes are met, the items by net
      const span = r.drill, isBack = span.backdrill, isNonPlated = span.npth, isNpth = span.npth && !span.backdrill;
      const tools: { type: string; type2: string; size: string }[] = [];
      const tool = (type: string, d: number, type2 = "STANDARD"): void => { const size = sym(d); if (!tools.some((t) => t.type === type && t.type2 === type2 && t.size === size)) tools.push({ type, type2, size }); };
      const byNet = new Map<number, (Pad | Via)[]>();
      const keep = (item: Pad | Via): void => { const k = netOf(item.net).index; const l = byNet.get(k); if (l) l.push(item); else byNet.set(k, [item]); };
      if (!isBack) for (const item of slotHoles.get(`${spanTopW(span)}|${spanBottomW(span)}`) || []) {
        if (!("fp" in item)) continue;
        const npth = item.type === "np_thru_hole"; if (isNpth !== npth) continue;
        tool(npth ? "NON_PLATED" : "PLATED", Math.min(item.drill!.w, item.drill!.h), !npth && item.property === "pad_prop_pressfit" ? "PRESS_FIT" : "STANDARD");
        keep(item);
      }
      for (const item of r.drillItems || []) {
        const op = drillModel.find(span, item); if (!op) continue;
        if (!("fp" in item)) {
          if (isBack) tool("NON_PLATED", op.d, "BLIND"); else if (isNonPlated) tool("NON_PLATED", op.d); else tool("VIA", op.d, item.type === "micro" ? "LASER" : "STANDARD");
          keep(item); continue;
        }
        const npth = item.type === "np_thru_hole";
        if (isNpth && !npth) continue; if (!isNonPlated && npth) continue;
        const typeLabel = npth || isNonPlated ? "NON_PLATED" : "PLATED";
        tool(typeLabel, op.d, typeLabel === "PLATED" && item.property === "pad_prop_pressfit" ? "PRESS_FIT" : isBack ? "BLIND" : "STANDARD");
        keep(item);
      }
      // FEATURES_MANAGER::addPostMachiningAttributes: user attributes with three decimals (the angle one)
      const postMachining = (rec: Rec, op: DrillOpW): void => {
        const side = (pm: PostMachiningW, s: "top" | "bottom"): void => {
          if (pm.size <= 0 || (pm.mode !== 2 && pm.mode !== 3)) return;
          const sink = pm.mode === 3;
          A.user(rec, `post_machining_${s}`, sink ? "0" : "1");
          A.user(rec, `post_machining_${s}_diameter`, (pm.size * scale / 1e3).toFixed(3));
          if (pm.depth > 0) A.user(rec, `post_machining_${s}_depth`, (pm.depth * scale / 1e3).toFixed(3));
          if (sink && pm.angle > 0) A.user(rec, `post_machining_${s}_angle`, (pm.angle / 10).toFixed(1));
        };
        side(op.front, "top"); side(op.back, "bottom");
      };
      // ODB_LAYER_ENTITY::InitFeatureData: net by net, each net's items in FabItemLess order (no footprint first, then
      // by footprint UUID)
      const fpUuid = (it: Pad | Via): string | null => ("fp" in it ? str((kid(it.fp.node, "uuid") || [])[1]) || it.fp.id : null);
      for (const k of [...byNet.keys()].sort((a, b) => a - b)) {
        const vec = byNet.get(k)!.map((it, i) => ({ it, i })).sort((a, b) => {
          const fa = fpUuid(a.it), fb = fpUuid(b.it);
          if (fa !== null && fb !== null) { if (fa !== fb) return fa < fb ? -1 : 1; } else if (fa !== fb) return fa === null ? -1 : 1;
          return a.i - b.i;
        });
        for (const { it: item } of vec) {
          const op = drillModel.find(span, item); if (!op) continue;
          if (!("fp" in item)) {
            // FEATURES_MANAGER::AddTrack's hole: AddViaDrillHole, then the drill attributes
            const v = item; const i = F.pad(op.x, op.y, "r" + sym(op.d), 0); const rec = F.recs[i].attrs;
            fid(trackSub.get(v)!, "H", r.name, i);
            A.sys(rec, "drill", isBack ? "1" : "2");
            if (!isBack) {   // addViaDrillAttributes
              const pr = protection(v);
              const t = ipcType(pr.filled, pr.capped, pr.plugF, pr.covF, pr.tentF), b = ipcType(pr.filled, pr.capped, pr.plugB, pr.covB, pr.tentB);
              if (t) A.text(rec, "ipc_via_type_top", String(t)); if (b) A.text(rec, "ipc_via_type_bottom", String(b));
              if (viaInPad(v)) A.sys(rec, "via_in_pad");
              postMachining(rec, op);
              if (v.type === "micro") A.sys(rec, "via_type", "1");
            }
            A.text(rec, "geometry", geometry(v, v.layers[0]));
            continue;
          }
          // FEATURES_MANAGER::AddPad on a drill layer: a slot is the line its tool cuts
          const pad = item; let i: number;
          if (op.slot) {
            const [w, h] = op.sizeXY; const delta = Math.abs(w - h) / 2, half = rot(w > h ? delta : 0, w > h ? 0 : delta, op.rot);
            i = F.line(op.x - half[0], op.y - half[1], op.x + half[0], op.y + half[1], op.d);
          } else i = F.pad(op.x, op.y, "r" + sym(op.d), 0);
          const rec = F.recs[i].attrs;
          if (pad.type === "thru_hole" && !op.backdrill) { fid(padSub.get(pad)!, "H", r.name, i); A.sys(rec, "drill", "0"); if (pad.property === "pad_prop_pressfit") A.sys(rec, "plated_type", "1"); }
          else { A.sys(rec, "drill", "1"); if (!pad.number) A.sys(rec, "pad_usage", "4"); }
          if (!op.backdrill) postMachining(rec, op);
        }
      }
      put(dir + "features", F.file());
      put(dir + "tools", `UNITS=${units}\nTHICKNESS=0\nUSER_PARAMS=\n` + tools.map((t, i) => `TOOLS {\n    NUM=${i + 1}\n    TYPE=${t.type}\n    TYPE2=${t.type2}\n    MIN_TOL=0\n    MAX_TOL=0\n    BIT=\n    FINISH_SIZE=${t.size}\n    DRILL_SIZE=${t.size}\n}\n\n`).join(""));
    } else if (r.role === "rout") {
      let chain = 1;
      // FEATURES_MANAGER::AddRoutContour over GetBoardPolygonOutlines( …, aAllowUseArcsInPolygons = true ): an
      // Edge.Cuts arc stays one arc record, a circle one 360 degree arc
      const loop = (pts0: Pt[]): void => {
        const at = F.recs.length; const n = pts0.length;
        const arcAt = (p: Pt, q: Pt): EdgeArc | null => {
          let a = edgeArcOf(p), b = edgeArcOf(q);
          // a chain keeps the first shape's end point where two shapes meet
          const end = (x: { arc: EdgeArc; i: number }, other: Pt): { arc: EdgeArc; i: number } | undefined => {
            const last = x.arc.pts.length - 1;
            for (const k of [0, last]) if (Math.abs(x.i - k) === 1 && Math.hypot(x.arc.pts[k][0] - other[0], x.arc.pts[k][1] - other[1]) <= 0.01) return { arc: x.arc, i: k };
            return undefined;
          };
          if (!a && b) a = end(b, p); else if (a && !b) b = end(a, q);
          else if (a && b && a.arc !== b.arc) { const a2 = end(b, p), b2 = end(a, q); if (a2) a = a2; else if (b2) b = b2; }
          if (!a || !b || a.arc !== b.arc) return null;
          const d = Math.abs(a.i - b.i), last = a.arc.pts.length - 1;
          return d === 1 || (a.arc.full && d === last) ? a.arc : null;
        };
        const label: (EdgeArc | null)[] = []; for (let i = 0; i < n; i++) label.push(arcAt(pts0[i], pts0[(i + 1) % n]));
        let s0 = 0; while (s0 < n && label[s0] && label[(s0 + n - 1) % n] === label[s0]) s0++;
        if (s0 === n) s0 = 0;
        const pts = pts0.slice(s0).concat(pts0.slice(0, s0)), lab = label.slice(s0).concat(label.slice(0, s0));
        for (let i = 0; i < n;) {
          const a = pts[i], arc = lab[i];
          if (!arc) { const b = pts[(i + 1) % n]; if (a[0] !== b[0] || a[1] !== b[1]) F.line(a[0], a[1], b[0], b[1], 0); i++; continue; }
          let j = i; while (j < n && lab[j] === arc) j++;
          const b = pts[j % n], m1 = pts[(i + 1) % n];
          // the sweep's sense in board coordinates (Y down), as a plotted arc maps it
          const cw = (a[0] - arc.cx) * (m1[1] - arc.cy) - (a[1] - arc.cy) * (m1[0] - arc.cx) > 0;
          F.arc(a[0], a[1], b[0], b[1], arc.cx, arc.cy, 0, cw);
          i = j;
        }
        for (let i = at; i < F.recs.length; i++) { A.sys(F.recs[i].attrs, "rout_chain", String(chain)); if (edgePlating) A.sys(F.recs[i].attrs, "rout_plated"); }
        chain++;
      };
      if (shape.fallback) warnings.push("Board outline is not closed; ODB++ rout layer has no board contour.");
      else for (const ol of shape.outlines) { loop(ol.contour); for (const c of ol.cutouts) loop(c); }
      for (const h of hits) {
        if (!h.slot || !h.pad) continue;
        const delta = Math.abs(h.slot.w - h.slot.h) / 2, half = rot(h.slot.w > h.slot.h ? delta : 0, h.slot.w > h.slot.h ? 0 : delta, h.slot.rot);
        const i = F.line(h.x - half[0], h.y - half[1], h.x + half[0], h.y + half[1], h.d);
        A.sys(F.recs[i].attrs, "rout_chain", String(chain++)); if (h.plated) A.sys(F.recs[i].attrs, "rout_plated");
      }
      put(dir + "features", F.file());
    } else if (r.role === "aux" && r.aux) {
      const hole = r.aux.kind === "plugging" || r.aux.kind === "filling" || r.aux.kind === "capping";
      for (const v of auxVias.get(r) || []) {
        const i = F.pad(v.x, v.y, "r" + sym(hole ? v.drill : (v.sizes && v.sizes.get(r.aux.layer)) || v.size), 0);
        const rec = F.recs[i].attrs;
        if (hole) { fid(trackSub.get(v)!, "H", r.name, i); A.sys(rec, "drill", "2"); } else A.sys(rec, "pad_usage", "1");
        A.text(rec, "geometry", geometry(v, r.aux.layer));
      }
      put(dir + "features", F.file());
    } else {
      put(dir + "features", F.file());
      if (r.role === "comp" && r.side) put(dir + "components", `UNITS=${units}\n` + compAttrs[r.side].tables() + compText[r.side].join(""));
    }
  }
  for (const w of log.messages) warnings.push(w);

  // ---- matrix/matrix
  let matrix = `STEP {\n    COL=1\n    ID=${stepUid}\n    NAME=pcb\n}\n\n`;
  rows.forEach((r, i) => {
    matrix += `LAYER {\n    ROW=${i + 1}\n    ID=${r.uid}\n    CONTEXT=${r.context}\n    TYPE=${r.type}\n${r.addType ? `    ADD_TYPE=${r.addType}\n` : ""}    NAME=${r.name}\n    OLD_NAME=\n    POLARITY=${r.polarity}\n`;
    if (r.diType) {
      matrix += `    DIELECTRIC_TYPE=${r.diType}\n`;
      if (r.diName) matrix += `    DIELECTRIC_NAME=${r.diName}\n`;
      if (r.cuTop) matrix += `    CU_TOP=${r.cuTop}\n`;
      if (r.cuBottom) matrix += `    CU_BOTTOM=${r.cuBottom}\n`;
    }
    if (r.ref) matrix += `    REF=${r.ref}\n`;
    if (r.span) matrix += `    START_NAME=${r.span[0]}\n    END_NAME=${r.span[1]}\n`;
    matrix += "    COLOR=0\n}\n\n";
  });
  put("matrix/matrix", matrix);

  // ---- matrix/stackup.xml (GenerateStackupFile)
  const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const el = (name: string, attrs: [string, string][], kids: string[] = [], depth = 0): string => {
    const pad = "  ".repeat(depth), a = attrs.map(([k, v]) => ` ${k}="${esc(v)}"`).join("");
    return kids.length ? `${pad}<${name}${a}>\n${kids.join("")}${pad}</${name}>\n` : `${pad}<${name}${a}/>\n`;
  };
  if (includes("S")) {   // ODB_MATRIX_ENTITY::GenerateFiles: the stackup file with its section
    const materials: string[] = [], layers: string[] = [];
    for (const r of rows) {
      if (r.context !== "BOARD") continue;
      const at: [string, string][] = [["LayerName", r.name], ["LayerType", r.type]];
      if (r.type === "DIELECTRIC") at.push(["Side", "INNER"]);
      else if (r.layer && /^F\./.test(r.layer)) at.push(["Side", "TOP"]);
      else if (r.layer && /^B\./.test(r.layer)) at.push(["Side", "BOTTOM"]);
      else if (r.layer && isCopper(r.layer)) at.push(["Side", "INNER"]);
      if (r.span && (r.type === "DRILL" || r.type === "ROUT")) { if (r.span[0]) at.push(["MechStartLayerName", r.span[0]]); if (r.span[1]) at.push(["MechEndLayerName", r.span[1]]); }
      const hasItem = (r.role === "dielectric" || r.copper || r.mask) && (r.thickness || 0) > 0;
      if (!hasItem) { layers.push(el("Layer", at, [], 4)); continue; }
      const inner: string[] = [];
      if (r.copper) inner.push(el("Conductor", [["ConductorType", "COPPER"], ["CopperWeight_oz_ft2", fix((r.thickness || 0) / 0.035)]], [], 5));
      else {
        const dat: [string, string][] = r.mask ? [["DielectricType", "OTHER"], ["OtherSubType", "SOLDER_MASK"]] : [["DielectricType", r.diType || "UNDEFINED"]];
        if (r.material && r.material !== "Not specified") dat.push(["MaterialReference", r.material]);
        const dk = !!r.epsilonR && r.epsilonR > 0, df = !!r.lossTangent && r.lossTangent > 0;
        const pat: [string, string][] = []; if (dk) pat.push(["DielectricConstant_Dk", fix(r.epsilonR!)]); if (df) pat.push(["LossTangent_Df", fix(r.lossTangent!)]);
        inner.push(el("Dielectric", dat, dk || df ? [el("Properties", [["PropertyName", "default"]], [el("Property", pat, [], 7)], 6)] : [], 5));
      }
      inner.push(el("Default_Thickness", [["Thickness", data(r.thickness || 0)], ["Units", units]], [], 5));
      materials.push(el("Material", [["MaterialName", r.name]], inner, 4));
      layers.push(el("Layer", at, [el("SpecRef", [["MaterialSpecName", "pcb"]], [el("Material", [["MaterialName", r.name]], [], 6)], 5)], 4));
    }
    const maskThick = rows.some((r) => r.mask && (r.thickness || 0) > 0);
    const company = (m.doc.titleBlock && m.doc.titleBlock.company) || "";
    put("matrix/stackup.xml", '<?xml version="1.0" encoding="UTF-8"?>\n' + el("StackupFile", [["Version", "8.1"], ["DefaultUnits", units]], [
      el("EdaData", [["CompanyName", company]], [
        el("Specs", [], [el("Spec", [["SpecName", "pcb"]], materials, 3)], 2),
        el("Stackup", [["StackupName", "pcb"], ["StackupThickness", data(boardThickness)], ["Units", units], ["WhereMeasured", maskThick ? "MASK" : "METAL"]], [el("Group", [["GroupName", "pcb"]], layers, 3)], 2),
      ], 1)]));
  }

  // ---- the step
  put("steps/pcb/stephdr", `UNITS=${units}\nX_DATUM=0\nY_DATUM=0\nX_ORIGIN=0\nY_ORIGIN=0\nTOP_ACTIVE=0\nBOTTOM_ACTIVE=0\nRIGHT_ACTIVE=0\nLEFT_ACTIVE=0\nAFFECTING_BOM=\nAFFECTING_BOM_CHANGED=0\n`);
  {   // ODB_STEP_ENTITY::GenerateAttrListFile
    const selected = vnames.selected(o.variant || "");
    put("steps/pcb/attrlist", `UNITS=${units}\n.board_thickness=${fix(scale * boardThickness * 1000)}\n` + (selected ? `.current_variant=${selected}\n` : ""));
  }
  {
    const P = new Features();
    // the largest outline, with its cut-outs
    let best = -1, bestArea = 0;
    shape.outlines.forEach((ol, i) => { const a = Math.abs(area(ol.contour)); if (best < 0 || a > bestArea) { best = i; bestArea = a; } });
    if (best >= 0) P.surface(shape.outlines[best].contour, shape.outlines[best].cutouts);
    put("steps/pcb/profile", P.profile());
  }
  // ODB_STEP_ENTITY::GenerateEdaFiles: CollectNetTieShorts when the nets are written; then every net gets a UID and
  // each short one, and eda/shortf lists them
  const shorts: { uids: number[]; layer: number; index: number; uid: number }[] = [];
  const netUid = new Map<Net, number>();
  if (writeEdaNets) {
    const found: { codes: number[]; layerName: string; index: number }[] = [];
    for (const t of netTieFeatures) {
      const groupOf = new Map<string, number>(); for (const p of t.fp.pads) groupOf.set(p.number, -1);
      netTieGroups(t.fp).forEach((g, i) => { for (const n of g) groupOf.set(n, i); });
      const codes = new Set<number>(); let group = -1, invalid = false;
      // the DRC net tie cache lists permitted nets, not physical pad contact
      for (const pad of t.fp.pads) {
        const code = netOf(pad.net).index; if (code <= 0 || !pad.layers.has(t.layer)) continue;
        const ps: Prim[] = []; padPrims(pad, t.layer, m, ps);
        const padPolys = ps.flatMap((p) => primPolys(p));
        if (!padPolys.some((pp) => t.polys.some((sp) => polysTouch(pp, sp)))) continue;
        const g = groupOf.has(pad.number) ? groupOf.get(pad.number)! : -1;
        if (g < 0 || (group >= 0 && group !== g)) invalid = true;
        group = g; codes.add(code);
      }
      if (invalid) continue;
      if (codes.size >= 2) found.push({ codes: [...codes].sort((a, b) => a - b), layerName: t.layerName, index: t.index });
    }
    found.sort((a, b) => (a.layerName < b.layerName ? -1 : a.layerName > b.layerName ? 1 : a.index - b.index));
    if (found.length) {
      for (const n of nets) netUid.set(n, uid());   // EDA_DATA::AssignNetUids
      for (const f of found) {
        const uids = [...new Set(f.codes.filter((c) => c > 0 && c < nets.length).map((c) => netUid.get(nets[c])!))].sort((a, b) => a - b);
        const u = uid();
        if (uids.length < 2) continue;
        shorts.push({ uids, layer: lyr(f.layerName), index: f.index, uid: u });
      }
    }
  }
  // eda/data
  const pad2 = (n: number): string => String(n).padStart(2, "0"); const d = o.date;
  let eda = `# ${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}\nHDR KiCad EDA ${o.version}\nUNITS=${units}\nLYR${edaLayers.map((l) => " " + l).join("")}\n` + new Attrs().tables();
  // EDA_DATA::Write: the nets only when components, the logical netlist or intentional shorts need them (m_writeEdaNets),
  // toeprint subnets only with the components; the packages only with their section
  if (writeEdaNets) for (const n of nets) { eda += `#NET ${n.index}\nNET ${n.name} ;;${netUid.has(n) ? `;;ID=${netUid.get(n)}` : ""}\n`; for (const s of n.subnets) { if (!componentNets && s.head.startsWith("TOP ")) continue; eda += `SNT ${s.head}\n` + s.fids.map((f) => f + "\n").join(""); } }
  if (includes("C")) pkgs.forEach((p, i) => { eda += `# PKG ${i}\n${p.text}#\n`; });
  put("steps/pcb/eda/data", eda);
  // EDA_DATA::WriteShortf
  if (shorts.length) put("steps/pcb/eda/shortf", `UNITS=${units}\nLYR${edaLayers.map((l) => " " + l).join("")}\n` + shorts.map((x) => `SRTF ${x.uids.join(" ")};ID=${x.uid}\nFID C ${x.layer} ${x.index}\n`).join(""));
  // netlists/cadnet/netlist (ODB_NET_LIST), with the physical netlist section
  if (includes("Y")) {
    const recs = new Map<number, string[]>();
    const add = (net: Net, line: string): void => { const l = recs.get(net.index); if (l) l.push(line); else recs.set(net.index, [line]); };
    const maskOf = (front: boolean, back: boolean): string => { let s = 3; if (front) s &= ~1; if (back) s &= ~2; return s === 3 ? "c" : s === 2 ? "s" : s === 1 ? "p" : "e"; };
    for (const v of m.vias) {
      const top = viaTop(v), bot = viaBottom(v); if (!top && !bot) continue;
      const net = netOf(v.net);
      let ends = 0; for (const t of m.tracks) if ((Math.abs(t.x1 - v.x) < 1e-6 && Math.abs(t.y1 - v.y) < 1e-6) || (Math.abs(t.x2 - v.x) < 1e-6 && Math.abs(t.y2 - v.y) < 1e-6)) ends++;
      const openF = top && !viaFlag(v, v.tentFront, S.tentFront), openB = bot && !viaFlag(v, v.tentBack, S.tentBack);
      add(net, `${net.index} ${data(v.drill / 2)} ${X(v.x)} ${Y(v.y)} ${top && bot ? "B" : top ? "T" : "D"} ${ends < 2 ? "e" : "m"} ${maskOf(openF, openB)} staggered 0 0 0 v`);
    }
    for (const fp of m.footprints) for (const pad of fp.pads) {
      const front = pad.layers.has("F.Cu"), back = pad.layers.has("B.Cu"); if (!front && !back) continue;
      const net = netOf(pad.net); const hole = !!pad.drill;
      const sh = padShapeOn(pad, front ? "F.Cu" : "B.Cu", m.copper);
      const size = hole ? "" : `${data(sh.w)} ${data(sh.shape === "circle" ? sh.w : sh.h)} `;
      add(net, `${net.index} ${hole ? data(Math.min(pad.drill!.w, pad.drill!.h) / 2) : "0.002"} ${X(pad.x)} ${Y(pad.y)} ${front && back ? "B" : front ? "T" : "D"} ${size}e ${maskOf(pad.layers.has("F.Mask"), pad.layers.has("B.Mask"))}${hole ? " staggered 0 0 0" : ""}${pad.property === "pad_prop_testpoint" ? " t" : ""}`);
    }
    const keys = [...recs.keys()].sort((a, b) => a - b);
    put("steps/pcb/netlists/cadnet/netlist", `H optimize n staggered n\nUNITS=${units}\n` + keys.map((k) => `$${k} ${nets[k].name}\n`).join("") + "#\n#Netlist points\n#\n" + keys.map((k) => recs.get(k)!.map((l) => l + "\n").join("")).join(""));
  }

  // ---- misc
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}.${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  put("misc/info", `JOB_NAME=job\nUNITS=${units}\nODB_VERSION_MAJOR=8\nODB_VERSION_MINOR=1\nODB_SOURCE=KiCad EDA\nCREATION_DATE=${stamp}\nSAVE_DATE=${stamp}\nSAVE_APP=KiCad EDA ${o.version}\n${o.productModelName ? `PRODUCT_MODEL_NAME=${o.productModelName}\n` : ""}MAX_UID=${maxUid}\n`);
  {
    let ua = `UNITS=${units}\nTEXT {\nNAME=material\nENTITY=LAYER\nMIN_LEN=0\nMAX_LEN=64\nOPTIONS=\nGROUP=Product\n}\n`;
    for (const side of ["top", "bottom"]) {
      ua += `OPTION {\nNAME=post_machining_${side}\nENTITY=FEATURE\nOPTIONS=countersink;counterbore\nGROUP=Fabrication\n}\n`;
      for (const dim of ["diameter", "depth"]) ua += `FLOAT {\nNAME=post_machining_${side}_${dim}\nENTITY=FEATURE\nMIN_VAL=0.0\nMAX_VAL=100000.0\nUNITS=MIL_MICRON\nGROUP=Fabrication\n}\n`;
      ua += `FLOAT {\nNAME=post_machining_${side}_angle\nENTITY=FEATURE\nMIN_VAL=0.0\nMAX_VAL=180.0\nGROUP=Fabrication\n}\n`;
    }
    put("misc/userattr", ua);
  }
  // ODB_MISC_ENTITY::GenerateFiles: info, userattr, metadata.xml when the job carries board metadata, then attrlist
  if (o.boardMetadata !== false) {
    // ODB_MISC_ENTITY::GenerateMetadataFile: METADATA_FIELDS in order, each written when it has a value; the sections
    // (Header, Requirements, then Steps > Step "pcb" > Manufacturing, Assembly) are made when their first field is
    const fin = boardFinish(setup as unknown as SNode | null);
    const yn = (b: boolean): string => (b ? "yes" : "no");
    const sides = (t: boolean, b: boolean, none: string): string => (t ? (b ? "Both" : "Top") : b ? "Bottom" : none);
    const hasItems = (layer: string): boolean => enabled.has(layer) && plotLayer(m, layer, plotOpt, new PlotLog(), conn).length > 0;
    // FAB_DRILL_FACTS: post-machining modes of the pads' and vias' holes
    let counterbore = false, countersink = false;
    const machining = (node: Node | null | undefined): void => {
      if (!node) return;
      for (const k of ["front_post_machining", "back_post_machining"]) { const pm = kid(node, k); const mode = pm ? str(pm[1]) : ""; if (mode === "counterbore") counterbore = true; else if (mode === "countersink") countersink = true; }
    };
    for (const h of hits) machining(h.pad ? h.pad.node : h.via && h.via.id ? (m.doc.items.get(h.via.id) || { node: null }).node as Node | null : null);
    // FAB_STACKUP::NamedColor: the stackup item's colour when it is a name (not "Not specified", not "#rrggbb"), lower case
    const namedColor = (layer: string): string => { const r = rows0.find((x) => x.layer === layer); const c = r ? r.color : ""; return !c || c === "Not specified" || c.startsWith("#") ? "" : c.toLowerCase(); };
    const finishNames: { [k: string]: string } = { "HAL SnPb": "HASL", "HAL lead-free": "Lead-Free HASL", "Immersion silver": "Immersion Silver", "Immersion tin": "White Tin", OSP: "OSP (Entek)", None: "Bare Cu" };
    const values = new Map<string, string>();
    values.set("counter_bore", yn(counterbore)); values.set("countersink", yn(countersink));
    values.set("edge_connectors", yn(fin.edgeConnector !== "no")); values.set("layer_count", String(m.copper.length));
    values.set("board_thickness", data(boardThickness)); values.set("plated_edge", yn(fin.edgePlating));
    values.set("plated_slots", yn(hits.some((h) => h.slot && h.plated))); values.set("pressfit_technology", yn(hits.some((h) => !!h.pad && h.pad.property === "pad_prop_pressfit")));
    values.set("soldermask_sides", sides(enabled.has("F.Mask"), enabled.has("B.Mask"), "None"));
    values.set("legend_sides", sides(hasItems("F.SilkS"), hasItems("B.SilkS"), "none"));
    for (const [k, l] of [["top_soldermask_color", "F.Mask"], ["bottom_soldermask_color", "B.Mask"], ["top_legend_color", "F.SilkS"], ["bottom_legend_color", "B.SilkS"]]) { const c = namedColor(l); if (c) values.set(k, c); }
    // BOARD_STACKUP::m_FinishType is "None" when the board names none, so a board without a stackup says Bare Cu
    const finish0 = fin.copperFinish || "None";
    if (finish0 !== "Not specified" && finish0 !== "User defined") { const f = finishNames[finish0] || finish0; if (/^[\x20-\x7e]*$/.test(f)) values.set("surface_finish_pads", f); }
    const FIELDS: [string, string, number, boolean][] = [
      ["counter_bore", "Counter Bore", 0, false], ["countersink", "Counter Sink", 0, false], ["edge_connectors", "Edge Connectors", 0, false], ["layer_count", "Layer Count", 0, false],
      ["board_thickness", "Board Thickness", 1, true], ["bottom_legend_color", "Bottom Legend Color", 1, false], ["bottom_soldermask_color", "Bottom Soldermask Color", 1, false],
      ["legend_sides", "Legend Sides", 1, false], ["plated_edge", "Plated Edge", 1, false], ["plated_slots", "Plated Slots", 1, false], ["soldermask_sides", "Soldermask Sides", 1, false],
      ["top_legend_color", "Top Legend Color", 1, false], ["top_soldermask_color", "Top Soldermask Color", 1, false],
      ["surface_finish_pads", "Surface Finish Pads", 2, false], ["pressfit_technology", "Pressfit Technology", 3, false]];
    const SECTIONS: [string, string][] = [["Header", "General Information"], ["Requirements", "Board Requirements"], ["Manufacturing", "Manufacturing Process"], ["Assembly", "Assembly"]];
    const kids: string[][] = [[], [], [], []]; const order: number[] = [];
    for (const [name, display, sec, distance] of FIELDS) {
      const v = values.get(name); if (v === undefined) continue;
      if (!order.includes(sec)) order.push(sec);
      kids[sec].push(el("node", ([["name", name], ["display", display], ["value", v]] as [string, string][]).concat(distance ? [["units", units]] : []), [], sec >= 2 ? 4 : 2));
    }
    const top: string[] = []; const stepKids: string[] = []; let stepAt = -1;
    for (const sec of order) {
      if (sec < 2) top.push(el(SECTIONS[sec][0], [["description", SECTIONS[sec][1]]], kids[sec], 1));
      else { if (stepAt < 0) { stepAt = top.length; top.push(""); } stepKids.push(el(SECTIONS[sec][0], [["description", SECTIONS[sec][1]]], kids[sec], 3)); }
    }
    if (stepAt >= 0) top[stepAt] = el("Steps", [["description", "Steps"]], [el("Step", [["name", "pcb"]], stepKids, 2)], 1);
    put("misc/metadata.xml", '<?xml version="1.0" encoding="UTF-8"?>\n' + el("metadata", [], top));
  }
  // ODB_MISC_ENTITY::GenerateAttrListFile: the board's variants
  if (variantNames.length) put("misc/attrlist", `UNITS=${units}\n` + (vnames.listsFit ? `.variant_list=${vnames.join(variantNames)}\n` : ""));
  // ODB_FONTS_ENTITY::GenerateFiles: odb_fonts1 << odb_fonts2 << std::endl (the text already ends with that newline)
  put("fonts/standard", ODB_STANDARD_FONT);
  // ODB_STEP_ENTITY::GenerateFiles: netlists/cadnet only when the job includes the physical net section
  return { files, dirs: ["fonts", "input", "matrix", "misc", "steps/pcb/layers", "steps/pcb/eda", ...(includes("Y") ? ["steps/pcb/netlists/cadnet"] : []), "symbols", "user", "wheels"], warnings };
}
