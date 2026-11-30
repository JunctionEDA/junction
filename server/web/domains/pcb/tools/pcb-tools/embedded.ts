// pcb-tools/embedded.ts — embedded components and cavities: parts placed on inner copper layers inside the stackup,
// in cavities cut into the dielectric (Altium's embedded components, Cadence's cavities).
//
// The model (what a cavity and an embedded part are in the file, and the depths) is fab/cavities.ts, shared with the
// outputs and the 3D view.  This file makes the edits (a cavity rule area, a footprint moved onto an inner layer and
// back), keeps the check settings (the project file's "junction" > "embedded"), and runs the checks KiCad cannot:
// cavities on layers that make no sense, cavities that overlap in depth, vias through a cavity, copper too close to
// its wall, embedded parts outside a cavity, facing the wrong way, too tall for it or too close to its wall.
import type { BoardDoc, DesignSettings, DrcMarker, PcbChange, Pt } from "./types";
import { boardOutline, courtyards, marker } from "./drc";
import { padsOf } from "./route-geom";
import { addedChange, replacedChange } from "./changes";
import { K } from "./state";
import { clone, rotator } from "./util";
import {
  EMBED_PROP, RESTORE_PROP, KEEPOUT_ORDER, type CavityArea, type CavityDepth, type CavitySpec, type EmbeddedRestore, type StackGeo,
  cavityAreaRules, cavityAreas, cavityDepth, cavityName, cavityProblem, cavitySide, copperOrder, edgeDist, embeddedLayerOf, isInnerCopper,
  parseCavityName, pointInPoly, polyArea, polysOverlap, removedLayers, restoreOf, segEdgeDist, stackGeometry,
} from "../../fab/cavities";

export { EMBED_PROP, RESTORE_PROP, cavityAreas, cavityAreaRules, cavityDepth, cavityName, cavityProblem, cavitySide, embeddedLayerOf, parseCavityName, removedLayers, stackGeometry };
export type { CavitySpec, CavityArea, CavityDepth };

// ---------------------------------------------------------------- settings (the project file)

export interface EmbeddedSettings {
  /** an embedded part's pads keep this far from the cavity wall, mm */
  wallClearance: number;
  /** copper on the layers a cavity cuts through keeps this far from its wall, mm */
  copperClearance: number;
  /** a closed cavity is at least this much taller than the parts in it, mm */
  heightMargin: number;
  /** how far from the nominal depth the fab may route an open cavity (for the fab notes), mm */
  depthTolerance: number;
}
export const EMBED_DEFAULTS = (): EmbeddedSettings => ({ wallClearance: 0.2, copperClearance: 0.25, heightMargin: 0.05, depthTolerance: 0.05 });
function num(v: unknown, d: number): number { const n = typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN; return Number.isFinite(n) && n >= 0 ? n : d; }
/** The project file's embedded-component settings (the .kicad_pro text or its parsed JSON); defaults when it has none. */
export function embeddedSettings(pro: unknown): EmbeddedSettings {
  let j: unknown = pro;
  if (typeof pro === "string") { try { j = JSON.parse(pro); } catch { j = null; } }
  const s = EMBED_DEFAULTS();
  if (j && typeof j === "object" && "wallClearance" in (j as object)) return Object.assign(s, j as EmbeddedSettings);   // already ours
  const e = j && typeof j === "object" ? ((j as { junction?: { embedded?: Record<string, unknown> } }).junction || {}).embedded : null;
  if (!e || typeof e !== "object") return s;
  return { wallClearance: num(e.wall_clearance, s.wallClearance), copperClearance: num(e.copper_clearance, s.copperClearance), heightMargin: num(e.height_margin, s.heightMargin), depthTolerance: num(e.depth_tolerance, s.depthTolerance) };
}
/** The settings as the project file keeps them (junction.embedded). */
export function embeddedJson(s: EmbeddedSettings): Record<string, number> {
  return { wall_clearance: s.wallClearance, copper_clearance: s.copperClearance, height_margin: s.heightMargin, depth_tolerance: s.depthTolerance };
}

// ---------------------------------------------------------------- cavities (rule areas)

const boardCopper = (doc: BoardDoc): string[] => copperOrder(doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"]);
const r6 = (v: number): number => Math.round(v * 1e6) / 1e6;
const fmt = (v: number): string => String(Math.round(v * 1000) / 1000);

/** Put a rule area's name, layers and keep-outs right (on a copy). */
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
/** A new cavity rule area over `pts` (an empty outline for the rule area tool's template). */
export function cavityNode(doc: BoardDoc, pts: Pt[], spec: CavitySpec): SNode {
  const base: SNode = ["zone", ["layer", "F.Cu"], ["uuid", K.newUuid()], ["hatch", "edge", 0.5], ["connect_pads", ["clearance", 0]], ["min_thickness", 0.25],
    ["keepout"], ["placement", ["enabled", "no"], ["sheetname", ""]], ["fill", ["thermal_gap", 0.5], ["thermal_bridge_width", 0.5]],
    ["polygon", ["pts", ...pts.map((p) => ["xy", r6(p[0]), r6(p[1])] as SNode)]]];
  return withRules(base, cavityName(spec), cavityAreaRules(boardCopper(doc), spec));
}
/** Why a spec cannot be a cavity on this board (null when it can). */
export function cavitySpecProblem(doc: BoardDoc, spec: CavitySpec): string | null { return cavityProblem(boardCopper(doc), spec); }
/** Add a cavity (an added change); throws when its layers make no sense on this board. */
export function addCavityChange(doc: BoardDoc, pts: Pt[], spec: CavitySpec): PcbChange {
  const p = cavitySpecProblem(doc, spec); if (p) throw new Error(`Cannot add the cavity: ${p}`);
  if (pts.length < 3) throw new Error("A cavity outline needs at least three corners");
  return addedChange(doc, cavityNode(doc, pts, spec));
}
/** A cavity given new layers (or the same ones), with the rule area's layers and keep-outs that go with them. */
export function editCavityChange(doc: BoardDoc, id: string, spec: CavitySpec): PcbChange | null {
  const it = doc.items.get(id); if (!it) return null;
  return replacedChange(it, withRules(it.node, cavityName(spec), cavityAreaRules(boardCopper(doc), spec)));
}
/** The changes that bring every cavity's layers and keep-outs back in line with its name (after layers were added). */
export function syncCavityChanges(doc: BoardDoc): PcbChange[] {
  const out: PcbChange[] = [];
  for (const a of cavityAreas(doc)) {
    if (cavitySpecProblem(doc, a.spec)) continue;
    const it = doc.items.get(a.id)!; const want = withRules(it.node, cavityName(a.spec), cavityAreaRules(boardCopper(doc), a.spec));
    if (JSON.stringify(want) !== JSON.stringify(it.node)) out.push(replacedChange(it, want));
  }
  return out;
}

// ---------------------------------------------------------------- embedded parts

const isFootprint = (it: KItem | undefined): it is KItem => !!it && it.kind === "footprint";
const sideOf = (it: KItem): "F.Cu" | "B.Cu" => { const l = K.kid(it.node, "layer"); return l && K.str(l[1]) === "B.Cu" ? "B.Cu" : "F.Cu"; };
const keyOf = (n: SNode, fallback: string): string => { const u = K.kid(n, "uuid"); return u ? K.str(u[1]) : fallback; };
const TECH = (pre: string): string[] => [`${pre}SilkS`, `${pre}Mask`, `${pre}Paste`, `${pre}Adhes`];
const hiddenProp = (name: string, value: string, layer: string): SNode => ["property", name, value, ["at", 0, 0, 0], ["layer", layer], ["hide", "yes"], ["uuid", K.newUuid()], ["effects", ["font", ["size", 1, 1], ["thickness", 0.15]]]];
function setProp(n: SNode, name: string, value: string | null, layer: string): void {
  const at = n.findIndex((c) => Array.isArray(c) && c[0] === "property" && K.str(c[1]) === name);
  if (value === null) { if (at >= 0) n.splice(at, 1); return; }
  if (at >= 0) (n[at] as SNode)[2] = value; else { const last = n.reduce((k: number, c, i) => (Array.isArray(c) && c[0] === "property" ? i : k), -1); n.splice(last >= 0 ? last + 1 : n.length, 0, hiddenProp(name, value, layer)); }
}
const padIsHole = (pad: SNode): boolean => { const t = K.str(pad[2]); return t === "thru_hole" || t === "np_thru_hole"; };

/** The footprint moved onto inner copper `layer`: its pads' copper there (no paste or mask: the fab solders it during
 *  lamination), its silkscreen, mask and paste graphics moved to the fab layer, and what it was remembered.  Throws
 *  with the reason when it cannot be embedded. */
export function embedNode(doc: BoardDoc, it: KItem, layer: string): SNode {
  const copper = boardCopper(doc);
  if (!isInnerCopper(layer) || !copper.includes(layer)) throw new Error(`${layer} is not an inner copper layer of this board (it has ${copper.join(", ")})`);
  const pads = K.kids(it.node, "pad");
  if (pads.some(padIsHole)) throw new Error(`${it.ref || "The part"} has through-hole pads: only surface-mount parts can be embedded`);
  if (!pads.length) throw new Error(`${it.ref || "The part"} has no pads to solder inside the board`);
  const side = sideOf(it), pre = side === "B.Cu" ? "B." : "F.";
  const n = clone(it.node);
  const was = embeddedLayerOf(n);
  const restore: EmbeddedRestore = restoreOf(n) || { pads: {}, moved: {} };
  let pi = 0;
  for (let i = 1; i < n.length; i++) {
    const c = n[i]; if (!Array.isArray(c)) continue;
    if (c[0] === "pad") {
      const key = keyOf(c as SNode, `#${pi++}`); const ls = K.kid(c as SNode, "layers"); if (!ls) continue;
      const orig = ls.slice(1).map(K.str);
      if (!was) restore.pads[key] = orig;
      const cu = orig.some((l) => l === side || l === "*.Cu" || l === "F&B.Cu" || (was !== null && l === was));
      const li = (c as SNode).indexOf(ls); (c as SNode)[li] = ["layers", cu ? layer : `${pre}Fab`];
      continue;
    }
    if (was) continue;   // already embedded: only the pads change layer
    const l = K.kid(c as SNode, "layer"); if (!l || !TECH(pre).includes(K.str(l[1]))) continue;
    if (c[0] === "property" && (K.str(c[1]) === EMBED_PROP || K.str(c[1]) === RESTORE_PROP)) continue;
    let u = K.kid(c as SNode, "uuid"); if (!u) { u = ["uuid", K.newUuid()]; (c as SNode).push(u); }
    restore.moved[K.str(u[1])] = K.str(l[1]); l[1] = `${pre}Fab`;
  }
  setProp(n, EMBED_PROP, layer, `${pre}Fab`);
  setProp(n, RESTORE_PROP, JSON.stringify(restore), `${pre}Fab`);
  return n;
}
/** The footprint back on the surface, as it was before it was embedded. */
export function unembedNode(doc: BoardDoc, it: KItem): SNode {
  const layer = embeddedLayerOf(it.node); if (!layer) throw new Error(`${it.ref || "The part"} is not embedded`);
  const side = sideOf(it), pre = side === "B.Cu" ? "B." : "F.";
  const restore = restoreOf(it.node) || { pads: {}, moved: {} };
  const n = clone(it.node); let pi = 0;
  for (let i = 1; i < n.length; i++) {
    const c = n[i]; if (!Array.isArray(c)) continue;
    if (c[0] === "pad") {
      const key = keyOf(c as SNode, `#${pi++}`); const ls = K.kid(c as SNode, "layers"); if (!ls) continue;
      const back = restore.pads[key] || (ls.slice(1).map(K.str).includes(layer) ? [side, `${pre}Paste`, `${pre}Mask`] : ls.slice(1).map(K.str));
      (c as SNode)[(c as SNode).indexOf(ls)] = ["layers", ...back];
      continue;
    }
    const u = K.kid(c as SNode, "uuid"), l = K.kid(c as SNode, "layer");
    if (u && l && restore.moved[K.str(u[1])]) l[1] = restore.moved[K.str(u[1])];
  }
  setProp(n, EMBED_PROP, null, ""); setProp(n, RESTORE_PROP, null, "");
  return n;
}
export function embedChange(doc: BoardDoc, id: string, layer: string): PcbChange {
  const it = doc.items.get(id); if (!isFootprint(it)) throw new Error("Only footprints can be placed on an inner layer");
  return replacedChange(it, embedNode(doc, it, layer));
}
export function unembedChange(doc: BoardDoc, id: string): PcbChange {
  const it = doc.items.get(id); if (!isFootprint(it)) throw new Error("Only footprints can be returned to the surface");
  return replacedChange(it, unembedNode(doc, it));
}

/** The outline of a part on the board: its courtyard on its side, else its pads' box (board mm). */
function partOutline(it: KItem): Pt[] {
  const side = sideOf(it), cy = courtyards(it)[side === "B.Cu" ? "B.CrtYd" : "F.CrtYd"] || [];
  let best: Pt[] = []; for (const loop of cy) if (loop.length >= 3 && polyArea(loop) > polyArea(best)) best = loop.slice();
  if (best.length >= 3) { const a = best[0], b = best[best.length - 1]; if (Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9) best.pop(); return best; }
  const pts = padCorners(it).flat(); return pts;
}
/** Each pad as its four corners (rotated), board mm. */
function padCorners(it: KItem): Pt[][] {
  return padsOf(it).map((p) => { const R = rotator(p.rot); const hw = p.w / 2, hh = p.h / 2; return ([[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]] as Pt[]).map(([x, y]) => { const [dx, dy] = R(x + (p.off ? p.off[0] : 0), y + (p.off ? p.off[1] : 0)); return [p.x + dx, p.y + dy] as Pt; }); });
}
/** A rectangle around the part, square to it, `margin` mm out from its courtyard (or pads): the cavity Place on Inner
 *  Layer cuts for it. */
export function cavityAround(doc: BoardDoc, id: string, margin = 0.2): Pt[] {
  const it = doc.items.get(id); if (!isFootprint(it)) return [];
  const [fx, fy, frot] = K.atOf(it.node); const toLocal = rotator(-frot), toWorld = rotator(frot);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of partOutline(it)) { const [lx, ly] = toLocal(p[0] - fx, p[1] - fy); x0 = Math.min(x0, lx); y0 = Math.min(y0, ly); x1 = Math.max(x1, lx); y1 = Math.max(y1, ly); }
  if (!Number.isFinite(x0)) return [];
  x0 -= margin; y0 -= margin; x1 += margin; y1 += margin;
  return ([[x0, y0], [x1, y0], [x1, y1], [x0, y1]] as Pt[]).map(([x, y]) => { const [dx, dy] = toWorld(x, y); return [r6(fx + dx), r6(fy + dy)] as Pt; });
}

/** A part's height: its "Height" field, else an estimate from its size and kind (the 3D view's stand-in). */
export function partHeight(it: KItem): { height: number; source: "field" | "estimate" } {
  for (const p of K.kids(it.node, "property")) if (/^height$/i.test(K.str(p[1]))) { const m = /^\s*(\d+(?:[.,]\d+)?)\s*(mm)?\s*$/i.exec(K.str(p[2])); if (m) { const v = Number(m[1].replace(",", ".")); if (v > 0) return { height: v, source: "field" }; } }
  const pts = padCorners(it).flat(); let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const p of pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  const m = Number.isFinite(x0) ? Math.min(x1 - x0, y1 - y0) : 1, pre = (/^[A-Za-z]+/.exec(it.ref || "") || [""])[0].toUpperCase();
  const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
  // as viewer3d/bodies.ts bodyStyle draws surface-mount parts
  const h = pre === "R" || pre === "RN" || pre === "FB" ? clamp(0.3 * m, 0.35, 0.65) : pre === "C" ? clamp(0.55 * m, 0.5, 2.0) : pre === "L" ? clamp(0.6 * m, 0.8, 4)
    : pre === "D" || pre === "LED" ? clamp(0.5 * m, 0.6, 1.5) : pre === "Y" || pre === "X" ? clamp(0.3 * m, 0.7, 1.4) : pre === "U" || pre === "IC" || pre === "Q" ? clamp(0.12 * m + 0.6, 0.8, 1.8) : clamp(0.4 * m, 0.5, 3);
  return { height: Math.round(h * 1000) / 1000, source: "estimate" };
}

// ---------------------------------------------------------------- the model the outputs and the tools read

export interface CavityInfo extends CavityArea { side: "top" | "bottom" | null; depth: CavityDepth | null; area: number; parts: string[]; removed: string[] }
export interface EmbeddedPart { id: string; ref: string; layer: string; facing: "top" | "bottom"; cavity: string | null; height: number; heightSource: "field" | "estimate"; x: number; y: number }
export interface EmbeddedModel { cavities: CavityInfo[]; parts: EmbeddedPart[]; settings: EmbeddedSettings; stack: StackGeo }

/** The cavity that holds a part: one whose floor is the part's layer and whose outline covers all its pads. */
function hostOf(cavs: CavityArea[], layer: string, pads: Pt[][]): CavityArea | null {
  return cavs.find((c) => c.spec.floor === layer && c.poly.length >= 3 && pads.every((P) => P.every((q) => pointInPoly(q, c.poly) || edgeDist(q, c.poly) < 1e-4))) || null;
}
/** The board's cavities and embedded parts with their depths; null when it has neither. */
export function embeddedModel(doc: BoardDoc, pro?: unknown): EmbeddedModel | null {
  const cavs = cavityAreas(doc);
  const fps = Array.from(doc.items.values()).filter((it) => it.kind === "footprint" && embeddedLayerOf(it.node));
  if (!cavs.length && !fps.length) return null;
  const copper = boardCopper(doc), stack = stackGeometry(doc), settings = embeddedSettings(pro ?? null);
  const parts: EmbeddedPart[] = fps.map((it) => {
    const layer = embeddedLayerOf(it.node)!, host = hostOf(cavs, layer, padCorners(it)), h = partHeight(it);
    return { id: it.id, ref: it.ref || "", layer, facing: sideOf(it) === "B.Cu" ? "bottom" : "top", cavity: host ? host.id : null, height: h.height, heightSource: h.source, x: r6(K.atOf(it.node)[0]), y: r6(K.atOf(it.node)[1]) };
  });
  const cavities: CavityInfo[] = cavs.map((c) => ({ ...c, side: cavitySide(copper, c.spec), depth: cavityDepth(stack, c.spec), area: Math.round(polyArea(c.poly) * 1000) / 1000, parts: parts.filter((p) => p.cavity === c.id).map((p) => p.ref), removed: removedLayers(copper, c.spec) }));
  return { cavities, parts, settings, stack };
}

// ---------------------------------------------------------------- the checks

export const EMBEDDED_RULES: [string, "error" | "warning", string][] = [
  ["cavity_bad_layers", "error", "Cavity floor or ceiling layers that cannot be built"],
  ["cavity_area_rules", "warning", "Cavity rule area layers or keep-outs differ from its layers"],
  ["cavity_outside_board", "error", "Cavity outside the board outline"],
  ["cavity_overlap", "error", "Cavities overlap at the same depth"],
  ["cavity_empty", "warning", "Cavity with no embedded part in it"],
  ["cavity_via", "error", "Via through a cavity"],
  ["cavity_copper", "error", "Copper inside a cavity on a layer it removes"],
  ["cavity_copper_clearance", "warning", "Copper too close to a cavity wall"],
  ["embedded_bad_layer", "error", "Embedded part on a layer that is not inner copper"],
  ["embedded_through_hole", "error", "Through-hole part embedded"],
  ["embedded_pad_layers", "warning", "Embedded part with pads off its embedded layer"],
  ["embedded_no_cavity", "error", "Embedded part not inside a cavity on its layer"],
  ["embedded_facing", "error", "Embedded part faces away from its cavity's opening"],
  ["embedded_wall_clearance", "warning", "Embedded part too close to its cavity wall"],
  ["embedded_height", "error", "Embedded part taller than its closed cavity"],
  ["embedded_protrudes", "warning", "Embedded part stands out of its open cavity"],
];

const centre = (poly: Pt[]): Pt => { let x = 0, y = 0; for (const p of poly) { x += p[0]; y += p[1]; } return poly.length ? [x / poly.length, y / poly.length] : [0, 0]; };
const covers = (poly: Pt[], v: Pt, eps = 1e-3): boolean => pointInPoly(v, poly) || edgeDist(v, poly) <= eps;

export function embeddedMarkers(doc: BoardDoc, ds: DesignSettings | null, pro?: unknown): DrcMarker[] {
  const cavs = cavityAreas(doc);
  const fps = Array.from(doc.items.values()).filter((it) => it.kind === "footprint");
  const embedded = fps.filter((it) => embeddedLayerOf(it.node));
  if (!cavs.length && !embedded.length) return [];
  const src = pro !== undefined ? pro : (ds as unknown as { embedded?: unknown } | null)?.embedded;
  const s = embeddedSettings(src ?? null);
  const sev = (code: string): string => { const r = EMBEDDED_RULES.find((x) => x[0] === code); const v = ds && ds.severities ? ds.severities[code] : undefined; return v || (r ? r[1] : "warning"); };
  const out: DrcMarker[] = [];
  const push = (code: string, p: Pt, text: string, ids: string[], layer?: string): void => { const v = sev(code); if (v === "ignore") return; const m = marker(code, v, p[0], p[1], text, ids); if (layer) m.layer = layer; out.push(m); };
  const copper = boardCopper(doc), stack = stackGeometry(doc), outline = boardOutline(doc).outline;
  const good: { c: CavityArea; d: CavityDepth }[] = [];
  // the cavities themselves
  for (const c of cavs) {
    if (c.poly.length < 3) continue;
    const bad = cavityProblem(copper, c.spec);
    if (bad) { push("cavity_bad_layers", c.poly[0], `${c.name}: ${bad}`, [c.id]); continue; }
    const want = cavityAreaRules(copper, c.spec);
    const same = want.layers.slice().sort().join() === c.layers.slice().sort().join() && KEEPOUT_ORDER.every((k) => (c.keepout[k] || "allowed") === want.keepout[k]);
    if (!same) push("cavity_area_rules", c.poly[0], `${c.name}: its rule area's layers or keep-outs no longer match the layers it names (Place > Embedded Components > Embedded Components Setup puts them right)`, [c.id]);
    if (outline && c.poly.some((p) => !covers(outline, p, 0.01))) push("cavity_outside_board", c.poly.find((p) => !covers(outline, p, 0.01))!, `${c.name} reaches outside the board outline`, [c.id]);
    const d = cavityDepth(stack, c.spec); if (d) good.push({ c, d });
  }
  for (let i = 0; i < good.length; i++) for (let j = i + 1; j < good.length; j++) {
    const a = good[i], b = good[j];
    if (Math.min(a.d.to, b.d.to) - Math.max(a.d.from, b.d.from) <= 1e-6) continue;   // different depths: they can stack
    if (polysOverlap(a.c.poly, b.c.poly)) push("cavity_overlap", centre(a.c.poly), `${a.c.name} and ${b.c.name} overlap at the same depth: make them one cavity, or move one`, [a.c.id, b.c.id]);
  }
  // copper the cavities cut through: vias that cross the removed depth, tracks and pads on the removed layers
  const viaSpan = (n: SNode): [number, number] | null => {
    const ls = K.kid(n, "layers"); const a = ls ? K.str(ls[1]) : "F.Cu", b = ls ? K.str(ls[2]) : "B.Cu";
    if (!stack.top.has(a) || !stack.top.has(b)) return null;
    return [Math.min(stack.top.get(a)!, stack.top.get(b)!), Math.max(stack.bot.get(a)!, stack.bot.get(b)!)];
  };
  for (const { c, d } of good) {
    const gone = new Set(removedLayers(copper, c.spec)), cl = s.copperClearance;
    for (const it of doc.items.values()) {
      if (it.kind === "via") {
        const span = viaSpan(it.node); if (!span || Math.min(span[1], d.to) - Math.max(span[0], d.from) <= 1e-6) continue;
        const [x, y] = K.atOf(it.node), sz = K.kid(it.node, "size"), r = sz ? K.num(sz[1]) / 2 : 0.3;
        const inside = pointInPoly([x, y], c.poly), gap = edgeDist([x, y], c.poly) - r;
        if (inside || gap < 0) push("cavity_via", [x, y], `Via passes through ${c.name}: the dielectric there is gone`, [it.id, c.id]);
        else if (gap < cl - 1e-9) push("cavity_copper_clearance", [x, y], `Via ${fmt(gap)} mm from the wall of ${c.name} (keep ${fmt(cl)} mm)`, [it.id, c.id]);
      } else if ((it.kind === "segment" || it.kind === "arc") && gone.size) {
        const l = K.kid(it.node, "layer"), layer = l ? K.str(l[1]) : ""; if (!gone.has(layer)) continue;
        const st = K.kid(it.node, "start"), en = K.kid(it.node, "end"); if (!st || !en) continue;
        const a: Pt = [K.num(st[1]), K.num(st[2])], b: Pt = [K.num(en[1]), K.num(en[2])], w = K.kid(it.node, "width"), hw = w ? K.num(w[1]) / 2 : 0.1;
        const gap = segEdgeDist(a, b, c.poly) - hw, inside = pointInPoly(a, c.poly) || pointInPoly(b, c.poly);
        const at: Pt = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        if (inside || gap < 0) push("cavity_copper", at, `Track on ${layer} inside ${c.name}, which removes that layer`, [it.id, c.id], layer);
        else if (gap < cl - 1e-9) push("cavity_copper_clearance", at, `Track on ${layer} ${fmt(gap)} mm from the wall of ${c.name} (keep ${fmt(cl)} mm)`, [it.id, c.id], layer);
      } else if (it.kind === "footprint" && gone.size) {
        for (const p of padsOf(it)) {
          const on = p.layers.filter((l) => gone.has(l) || l === "*.Cu" || l === "F&B.Cu"); if (!on.length) continue;
          const r = Math.max(p.w, p.h) / 2, inside = pointInPoly([p.x, p.y], c.poly), gap = edgeDist([p.x, p.y], c.poly) - r;
          if (inside || gap < 0) push("cavity_copper", [p.x, p.y], `Pad ${p.number} of ${it.ref || "a part"} has copper inside ${c.name}, which removes ${on.filter((l) => gone.has(l)).join(", ") || "that layer"}`, [it.id, c.id]);
          else if (gap < cl - 1e-9) push("cavity_copper_clearance", [p.x, p.y], `Pad ${p.number} of ${it.ref || "a part"} ${fmt(gap)} mm from the wall of ${c.name} (keep ${fmt(cl)} mm)`, [it.id, c.id]);
        }
      }
    }
  }
  // the embedded parts
  const used = new Set<string>();
  for (const it of embedded) {
    const layer = embeddedLayerOf(it.node)!, ref = it.ref || "A part", [fx, fy] = K.atOf(it.node), at: Pt = [fx, fy];
    if (!isInnerCopper(layer) || !copper.includes(layer)) { push("embedded_bad_layer", at, `${ref} is marked embedded on ${layer}, which is not an inner copper layer of this board`, [it.id]); continue; }
    const pads = padsOf(it);
    if (pads.some((p) => p.type === "thru_hole" || p.type === "np_thru_hole")) push("embedded_through_hole", at, `${ref} has through-hole pads: an embedded part must be surface mount`, [it.id]);
    const off = pads.filter((p) => p.layers.some((l) => /\.Cu$/.test(l) && l !== layer));
    if (off.length) push("embedded_pad_layers", [off[0].x, off[0].y], `${ref} is embedded on ${layer} but pad ${off[0].number} has copper on ${off[0].layers.filter((l) => /\.Cu$/.test(l) && l !== layer).join(", ")} (Place > Embedded Components > Place on Inner Layer puts it right)`, [it.id]);
    const corners = padCorners(it), facing = sideOf(it) === "B.Cu" ? "bottom" : "top";
    const host = hostOf(good.map((g) => g.c), layer, corners);
    if (!host) {
      const any = good.find((g) => g.c.spec.floor === layer && corners.some((P) => P.some((q) => pointInPoly(q, g.c.poly))));
      push("embedded_no_cavity", at, any ? `${ref} reaches out of ${any.c.name}: all its pads must be inside it` : `${ref} is embedded on ${layer} but no cavity with its floor on ${layer} is around it (Place > Embedded Components > Draw Cavity)`, any ? [it.id, any.c.id] : [it.id]);
      continue;
    }
    used.add(host.id);
    const d = good.find((g) => g.c.id === host.id)!.d;
    if (d.side !== facing) { push("embedded_facing", at, `${ref} faces ${facing === "top" ? "up" : "down"} but ${host.name} opens ${d.side === "top" ? "up" : "down"}: flip the part to the ${d.side === "top" ? "front" : "back"}`, [it.id, host.id]); continue; }
    let worst = Infinity, wp: Pt = at;
    for (const P of corners) for (const q of P) { const g = edgeDist(q, host.poly); if (g < worst) { worst = g; wp = q; } }
    if (worst < s.wallClearance - 1e-9) push("embedded_wall_clearance", wp, `${ref}'s pads come ${fmt(worst)} mm from the wall of ${host.name} (keep ${fmt(s.wallClearance)} mm: the routed wall is not exact)`, [it.id, host.id]);
    const h = partHeight(it), est = h.source === "estimate" ? " (estimated from its size: give it a Height field)" : "";
    if (!host.spec.open && h.height + s.heightMargin > d.height + 1e-9) push("embedded_height", at, `${ref} is ${fmt(h.height)} mm tall${est}; ${host.name} has ${fmt(d.height)} mm of room (with ${fmt(s.heightMargin)} mm to spare it needs ${fmt(h.height + s.heightMargin)} mm)`, [it.id, host.id]);
    else if (host.spec.open && h.height > d.height + 1e-9) push("embedded_protrudes", at, `${ref} is ${fmt(h.height)} mm tall${est} and stands ${fmt(h.height - d.height)} mm out of ${host.name} (${fmt(d.height)} mm deep)`, [it.id, host.id]);
  }
  for (const { c } of good) if (!used.has(c.id) && !embedded.some((it) => hostOf([c], embeddedLayerOf(it.node) || "", padCorners(it)))) push("cavity_empty", centre(c.poly), `${c.name} holds no embedded part (Place > Embedded Components > Place on Inner Layer puts one in)`, [c.id]);
  return out;
}

/** Two footprints that cannot touch: one embedded and one not, or embedded on different layers (the courtyard check skips them). */
export function differentDepth(a: KItem, b: KItem): boolean { return (embeddedLayerOf(a.node) || "") !== (embeddedLayerOf(b.node) || ""); }

// ---------------------------------------------------------------- fab notes (fab/cavities.ts writes them)

export { embeddedNotes } from "../../fab/cavities";
