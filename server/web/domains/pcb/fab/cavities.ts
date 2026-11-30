// fab/cavities.ts — embedded components and cavities: the board model that the checks (pcb-tools/embedded.ts), the
// fabrication outputs (fab/index.ts), the drawings, the 3D view and the MCP all read.  Pure: s-expressions in, numbers out.
//
// KiCad places footprints on the outer copper only.  An embedded part sits on an inner copper layer, inside a cavity cut
// into the dielectric between that layer and another one.  How it is kept, so that KiCad opens the board unchanged and
// its own connectivity, DRC and routers see the right copper:
//
// - A cavity is a rule area named "Cavity: In2.Cu to F.Cu, open".  The first layer is the floor (the copper the part is
//   soldered to), the second the ceiling (the copper on the other side of the removed dielectric).  "open" means the
//   cavity reaches the board surface (the ceiling copper is milled away too: depth-controlled routing from that side);
//   "closed" means it is buried, laminated over, and the ceiling copper stays.  The area sits on the copper layers the
//   cavity removes and forbids tracks, vias, pads and pours there, so KiCad keeps copper out of the hole as well.
// - An embedded part is a footprint whose pads were moved from its outer copper to the inner floor layer.  Its property
//   "Embedded Layer" names that layer and "Embedded Restore" remembers the pad layers and the silkscreen it had, so
//   Return to Surface can put everything back.  The footprint itself stays on F.Cu or B.Cu: that side says which way it
//   faces (F.Cu: up, toward the top of the board).
import { kid, kids, num, str } from "../canvas/sexpr";
import { boardStackup } from "../canvas/drill-model";

export type Pt = [number, number];
type Node = SNode;

export const EMBED_PROP = "Embedded Layer";
export const RESTORE_PROP = "Embedded Restore";

export interface CavitySpec {
  /** the copper layer the part is soldered to */
  floor: string;
  /** the copper layer on the other side of the removed dielectric (the outer layer of an open cavity) */
  ceiling: string;
  /** reaches the surface: the ceiling copper is milled away too */
  open: boolean;
}

/** The copper layers in stack order: F.Cu, In1.Cu … InN.Cu, B.Cu. */
export function copperOrder(copper: readonly string[]): string[] {
  const inner = copper.filter((l) => /^In\d+\.Cu$/.test(l)).sort((a, b) => parseInt(a.slice(2), 10) - parseInt(b.slice(2), 10));
  return ["F.Cu", ...inner, "B.Cu"];
}
export const isOuter = (l: string): boolean => l === "F.Cu" || l === "B.Cu";
export const isInnerCopper = (l: string): boolean => /^In\d+\.Cu$/.test(l);

/** What a rule area's name says: "Cavity: In2.Cu to F.Cu, open" (also "In2.Cu → F.Cu", "closed", "buried"). */
export function parseCavityName(name: string): CavitySpec | null {
  const m = /^\s*cavity\s*:\s*([A-Za-z0-9.]+\.Cu)\s*(?:to|->|→|-|–)\s*([A-Za-z0-9.]+\.Cu)\s*,?\s*(open|closed|buried)?\s*$/i.exec(String(name || ""));
  if (!m) return null;
  return { floor: m[1], ceiling: m[2], open: m[3] ? m[3].toLowerCase() === "open" : isOuter(m[2]) };
}
export const cavityName = (s: CavitySpec): string => `Cavity: ${s.floor} to ${s.ceiling}, ${s.open ? "open" : "closed"}`;

/** "top" when the cavity opens upward (the ceiling is above the floor: its parts face up, from an F.Cu footprint). */
export function cavitySide(copper: readonly string[], s: CavitySpec): "top" | "bottom" | null {
  const st = copperOrder(copper), f = st.indexOf(s.floor), c = st.indexOf(s.ceiling);
  if (f < 0 || c < 0 || f === c) return null;
  return c < f ? "top" : "bottom";
}
/** Why a cavity cannot be built on this board, or null. */
export function cavityProblem(copper: readonly string[], s: CavitySpec): string | null {
  const st = copperOrder(copper);
  if (!st.includes(s.floor)) return `the board has no ${s.floor} (it has ${st.join(", ")})`;
  if (!st.includes(s.ceiling)) return `the board has no ${s.ceiling} (it has ${st.join(", ")})`;
  if (s.floor === s.ceiling) return "the floor and the ceiling are the same layer: a cavity removes the dielectric between two copper layers";
  if (isOuter(s.floor)) return `the floor is ${s.floor}, an outer layer: a part there is not embedded (put the floor on an inner layer)`;
  if (s.open && !isOuter(s.ceiling)) return `an open cavity reaches the surface, so its ceiling is ${cavitySide(copper, s) === "top" ? "F.Cu" : "B.Cu"}, not ${s.ceiling}`;
  return null;
}
/** The copper layers the cavity takes away: those between floor and ceiling, and the ceiling itself when it is open. */
export function removedLayers(copper: readonly string[], s: CavitySpec): string[] {
  const st = copperOrder(copper), f = st.indexOf(s.floor), c = st.indexOf(s.ceiling);
  if (f < 0 || c < 0 || f === c) return [];
  const lo = Math.min(f, c), hi = Math.max(f, c);
  return st.slice(lo + 1, hi).concat(s.open ? [s.ceiling] : []).sort((a, b) => st.indexOf(a) - st.indexOf(b));
}

const A = "allowed", N = "not_allowed";
export const KEEPOUT_ORDER = ["tracks", "vias", "pads", "copperpour", "footprints"];
/** The layers and keep-outs a cavity's rule area holds: every copper it removes is forbidden.  A closed cavity under
 *  one dielectric removes no copper; its area then sits on the ceiling and forbids vias only (one would cross the hole). */
export function cavityAreaRules(copper: readonly string[], s: CavitySpec): { layers: string[]; keepout: Record<string, string> } {
  const gone = removedLayers(copper, s);
  if (gone.length) return { layers: gone, keepout: { tracks: N, vias: N, pads: N, copperpour: N, footprints: A } };
  return { layers: [s.ceiling], keepout: { tracks: A, vias: N, pads: A, copperpour: A, footprints: A } };
}

/** A zone's outline as points (arcs by their three points). */
export function zonePts(node: Node): Pt[] {
  const poly = kid(node, "polygon"), pts = poly ? kid(poly, "pts") : null; if (!pts) return [];
  const out: Pt[] = [];
  for (const c of pts.slice(1)) {
    if (!Array.isArray(c)) continue;
    if (c[0] === "xy") out.push([num(c[1]), num(c[2])]);
    else if (c[0] === "arc") for (const k of ["start", "mid", "end"]) { const q = kid(c as Node, k); if (q) out.push([num(q[1]), num(q[2])]); }
  }
  return out;
}
export const zoneNameOf = (node: Node): string => { const n = kid(node, "name"); return n ? str(n[1]) : ""; };
const zoneLayersOf = (node: Node): string[] => { const ls = kid(node, "layers"); if (ls) return ls.slice(1).map(str); const l = kid(node, "layer"); return l ? [str(l[1])] : []; };
const keepoutOf = (node: Node): Record<string, string> => { const k = kid(node, "keepout"), out: Record<string, string> = {}; if (k) for (const c of k.slice(1)) if (Array.isArray(c)) out[String(c[0])] = str(c[1]); return out; };

export interface CavityArea { id: string; name: string; poly: Pt[]; spec: CavitySpec; layers: string[]; keepout: Record<string, string> }
interface DocLike { items: Map<string, { id: string; kind: string; node: Node; layer?: string; ref?: string }>; copper?: string[] }
/** The cavities of a board, in file order. */
export function cavityAreas(doc: DocLike): CavityArea[] {
  const out: CavityArea[] = [];
  for (const it of doc.items.values()) {
    if (it.kind !== "zone" || !kid(it.node, "keepout")) continue;
    const name = zoneNameOf(it.node), spec = parseCavityName(name); if (!spec) continue;
    out.push({ id: it.id, name, poly: zonePts(it.node), spec, layers: zoneLayersOf(it.node), keepout: keepoutOf(it.node) });
  }
  return out;
}

// ---------------------------------------------------------------- the stack, in depth from the top

/** Each copper layer's faces as depths below the top of F.Cu (mm, from the board's physical stackup). */
export interface StackGeo { copper: string[]; top: Map<string, number>; bot: Map<string, number>; thickness: number; dielectrics: { index: number; top: number; bot: number; material: string; type: string }[] }
export function stackGeometry(doc: unknown): StackGeo {
  const items = boardStackup(doc as Parameters<typeof boardStackup>[0]);
  const top = new Map<string, number>(), bot = new Map<string, number>(); const copper: string[] = []; const diel: StackGeo["dielectrics"] = [];
  let z = 0;
  for (const it of items) {
    if (it.kind === "copper" && it.layer) { const t = it.subs.length ? it.subs[0].thickness : 0.035; top.set(it.layer, z); z += t; bot.set(it.layer, z); copper.push(it.layer); }
    else if (it.kind === "dielectric" && copper.length) { const t = it.subs.reduce((s, x) => s + x.thickness, 0); diel.push({ index: it.dielIndex, top: z, bot: z + t, material: it.subs[0] ? it.subs[0].material : "", type: it.typeName }); z += t; }
  }
  return { copper, top, bot, thickness: z, dielectrics: diel };
}

export interface CavityDepth {
  side: "top" | "bottom";
  /** room for the part: from the floor copper's face to the ceiling copper (closed) or the board surface (open), mm */
  height: number;
  /** the depth range taken out, mm below the top of the board (top of F.Cu) */
  from: number; to: number;
  /** an open cavity: how deep the fab routes from its surface (down to the floor copper), mm; null when closed */
  mill: number | null;
  /** the dielectrics it cuts through (KiCad's "dielectric N" numbers) */
  dielectrics: number[];
}
export function cavityDepth(g: StackGeo, s: CavitySpec): CavityDepth | null {
  if (!g.top.has(s.floor) || !g.top.has(s.ceiling) || s.floor === s.ceiling) return null;
  const up = g.top.get(s.ceiling)! < g.top.get(s.floor)!;
  let from: number, to: number;
  if (up) { to = g.top.get(s.floor)!; from = s.open ? 0 : g.bot.get(s.ceiling)!; }
  else { from = g.bot.get(s.floor)!; to = s.open ? g.thickness : g.top.get(s.ceiling)!; }
  const r = (v: number): number => Math.round(v * 1e4) / 1e4;
  const dielectrics = g.dielectrics.filter((d) => d.bot > from + 1e-9 && d.top < to - 1e-9).map((d) => d.index);
  return { side: up ? "top" : "bottom", height: r(to - from), from: r(from), to: r(to), mill: s.open ? r(to - from) : null, dielectrics };
}

// ---------------------------------------------------------------- embedded parts

const propValue = (node: Node, name: string): string | null => { for (const p of kids(node, "property")) if (str(p[1]) === name) return str(p[2]); return null; };
/** The inner layer an embedded footprint sits on, or null for an ordinary one. */
export function embeddedLayerOf(node: Node): string | null { const v = propValue(node, EMBED_PROP); return v && /\.Cu$/.test(v.trim()) ? v.trim() : null; }
export interface EmbeddedRestore { pads: Record<string, string[]>; moved: Record<string, string> }
export function restoreOf(node: Node): EmbeddedRestore | null {
  const v = propValue(node, RESTORE_PROP); if (!v) return null;
  try { const j = JSON.parse(v) as Partial<EmbeddedRestore>; return { pads: j.pads && typeof j.pads === "object" ? j.pads : {}, moved: j.moved && typeof j.moved === "object" ? j.moved : {} }; } catch { return null; }
}

// ---------------------------------------------------------------- geometry

/** Any point: [x, y] (pcb-tools keeps them as number[]). */
type Q = readonly number[];

export function pointInPoly(p: Q, poly: readonly Q[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1] || 1e-12) + a[0]) inside = !inside;
  }
  return inside;
}
export function segDist(p: Q, a: Q, b: Q): number {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}
/** Distance from a point to the polygon's edge. */
export function edgeDist(p: Q, poly: readonly Q[]): number { let d = Infinity; for (let i = 0; i < poly.length; i++) d = Math.min(d, segDist(p, poly[i], poly[(i + 1) % poly.length])); return d; }
function segsCross(a: Q, b: Q, c: Q, d: Q): boolean {
  const o = (p: Q, q: Q, r: Q): number => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = o(a, b, c), d2 = o(a, b, d), d3 = o(c, d, a), d4 = o(c, d, b);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}
/** Smallest distance between segment a-b and the polygon's edge (0 when they cross). */
export function segEdgeDist(a: Q, b: Q, poly: readonly Q[]): number {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    if (segsCross(a, b, p, q)) return 0;
    d = Math.min(d, segDist(a, p, q), segDist(b, p, q), segDist(p, a, b), segDist(q, a, b));
  }
  return d;
}
export function polysOverlap(p: readonly Q[], q: readonly Q[]): boolean {
  if (p.length < 3 || q.length < 3) return false;
  for (let i = 0; i < p.length; i++) for (let j = 0; j < q.length; j++) if (segsCross(p[i], p[(i + 1) % p.length], q[j], q[(j + 1) % q.length])) return true;
  return q.some((v) => pointInPoly(v, p) && edgeDist(v, p) > 1e-4) || p.some((v) => pointInPoly(v, q) && edgeDist(v, q) > 1e-4);
}
export function polyArea(p: readonly Q[]): number { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[i], r = p[(i + 1) % p.length]; a += q[0] * r[1] - r[0] * q[1]; } return Math.abs(a / 2); }
export function polyBox(p: readonly Q[]): [number, number, number, number] { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const q of p) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); } return [x0, y0, x1, y1]; }

// ---------------------------------------------------------------- what the outputs read

export interface CavityOut { id: string; name: string; poly: Pt[]; spec: CavitySpec; side: "top" | "bottom" | null; depth: CavityDepth | null; area: number; parts: string[] }
export interface EmbeddedPartOut { id: string; ref: string; layer: string; facing: "top" | "bottom"; cavity: string | null; height?: number; heightSource?: string; x: number; y: number }
export interface EmbeddedOut { cavities: CavityOut[]; parts: EmbeddedPartOut[]; settings: { depthTolerance: number } }

/** The board's cavities and embedded parts as the outputs need them (pcb-tools' embeddedModel has the same shape, with
 *  heights); null when it has neither.  A part is in the cavity on its layer that holds its origin. */
export function embeddedOut(doc: DocLike): EmbeddedOut | null {
  const cavs = cavityAreas(doc);
  const fps = Array.from(doc.items.values()).filter((it) => it.kind === "footprint" && embeddedLayerOf(it.node));
  if (!cavs.length && !fps.length) return null;
  const g = stackGeometry(doc), copper = doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"];
  const parts: EmbeddedPartOut[] = fps.map((it) => {
    const layer = embeddedLayerOf(it.node)!, at = kid(it.node, "at"), x = at ? num(at[1]) : 0, y = at ? num(at[2]) : 0, side = kid(it.node, "layer");
    const host = cavs.find((c) => c.spec.floor === layer && c.poly.length >= 3 && pointInPoly([x, y], c.poly));
    return { id: it.id, ref: it.ref || "", layer, facing: side && str(side[1]) === "B.Cu" ? "bottom" : "top", cavity: host ? host.id : null, x, y };
  });
  return { cavities: cavs.map((c) => ({ id: c.id, name: c.name, poly: c.poly, spec: c.spec, side: cavitySide(copper, c.spec), depth: cavityDepth(g, c.spec), area: Math.round(polyArea(c.poly) * 1000) / 1000, parts: parts.filter((p) => p.cavity === c.id).map((p) => p.ref) })), parts, settings: { depthTolerance: 0.05 } };
}

const fmt3 = (v: number): string => String(Math.round(v * 1000) / 1000);
/** The fab notes for a board with cavities: one line per cavity with its layers, depth and parts, then each part. */
export function embeddedNotes(m: EmbeddedOut): string[] {
  const out: string[] = ["EMBEDDED COMPONENTS AND CAVITIES", "", `Depths are from the board's physical stackup, measured from the outer copper surface. Depth tolerance ±${fmt3(m.settings.depthTolerance)} mm.`];
  m.cavities.forEach((c, i) => {
    const d = c.depth;
    out.push(`CAV${i + 1} "${c.name}": floor ${c.spec.floor}, ceiling ${c.spec.ceiling}, ${c.spec.open ? `open to the ${c.side === "bottom" ? "bottom" : "top"} side, depth-controlled route ${d && d.mill !== null ? fmt3(d.mill) : "?"} mm` : "closed (laminated over)"}` +
      `${d ? `, ${fmt3(d.height)} mm of room, ${fmt3(d.from)} to ${fmt3(d.to)} mm below the top, dielectric ${d.dielectrics.join(", ") || "-"}` : ""}; area ${fmt3(c.area)} mm²; parts ${c.parts.join(", ") || "none"}.`);
  });
  for (const p of m.parts) {
    const c = m.cavities.findIndex((x) => x.id === p.cavity);
    out.push(`${p.ref}: embedded on ${p.layer}, facing ${p.facing === "top" ? "up" : "down"}${p.height !== undefined ? `, ${fmt3(p.height)} mm tall${p.heightSource === "estimate" ? " (estimated)" : ""}` : ""}, ${c >= 0 ? `in CAV${c + 1}` : "NOT IN A CAVITY"}. Placed by the fabricator before lamination.`);
  }
  return out;
}
