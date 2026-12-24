// pcb-tools/hdi.ts — HDI workflows: the board's HDI structure (build-up layers on a core, "2+N+2"), the sequential
// lamination it takes, and the checks a fabricator runs on blind, buried and micro vias before quoting it.
//
// KiCad draws through, blind/buried and micro vias and checks some of their geometry (drc-via-stack.ts: microvia
// spans, stack depth from custom rules, crossing a core).  It has no notion of how the board is pressed, so it cannot
// say whether a buried via can be drilled at all.  This file adds that, kept so KiCad opens the board unchanged:
//
// - The settings live in the project file under "junction" > "hdi" (KiCad keeps keys it does not know).
// - The lamination sequence follows from the stackup: with b build-up layers per side, the core (copper b … n-1-b) is
//   pressed first, then each press adds one layer on each side.  After each press the sub-stack can be drilled
//   mechanically, so a mechanical via's span must be one of those sub-stacks (or one double-sided core laminate,
//   drilled before any press).  Microvias are laser drilled one dielectric deep into a build-up layer.  Any-layer
//   (ELIC) boards are all build-up: every layer pair is a microvia layer and only through vias are mechanical.
// - The checks (hdiMarkers, part of the DRC; severities from the project's rule severities like any other):
//     hdi_span_not_laminable     a blind or buried via whose span no press ends at (it needs another lamination)
//     hdi_microvia_outside_buildup  a microvia between two core layers (it cannot be laser drilled there)
//     hdi_microvia_drill         a microvia drill outside the laser's range
//     hdi_microvia_aspect        dielectric depth : drill over the limit, or deeper than the laser reaches
//     hdi_stacked_microvia       microvias stacked where the settings ask for staggered, or deeper than allowed
//     hdi_via_in_pad             a via in a pad that is not filled (and capped) as the settings require
//     hdi_lamination_cycles      the board needs more presses than the fabricator allows
// - hdiReport says what a fabricator asks: the structure (IPC-2226 type, i+N+i), the presses with what is drilled
//   after each, and the via counts by span.  viaInPadFixes fills and caps the vias in pads (IPC-4761 type VII).
import type { BoardDoc, DesignSettings, DrcMarker, PcbChange } from "./types";
import { marker, withKiids } from "./drc";
import { copperStack } from "./net-lengths";
import { stackupEntries, microviaColumns } from "./drc-via-stack";
import { padCovers, padOnLayer, padsOf } from "./route-geom";
import { viaTypeOf } from "./dru-eval";
import { replacedChange } from "./changes";
import { K } from "./state";
import { clone, pt } from "./util";

export type ViaInPadPolicy = "filled_capped" | "filled" | "allowed" | "forbidden";
export type StackedPolicy = "allowed" | "staggered" | "limited";
export interface HdiSettings {
  /** build-up layers on each side of the core: the i of i+N+i (0: not an HDI board, the checks are off) */
  buildUp: number;
  /** every layer pair is a build-up layer (any-layer / ELIC) */
  anyLayer: boolean;
  stacked: StackedPolicy;
  /** with stacked "limited": the most microvias in one column */
  maxStacked: number;
  /** laser drill range, mm */
  microviaDrillMin: number; microviaDrillMax: number;
  /** dielectric depth : drill (IPC-2226 asks 1:1 at most, 0.75:1 is safer) */
  microviaAspectMax: number;
  /** the deepest dielectric a laser drills through, mm */
  laserDepthMax: number;
  viaInPad: ViaInPadPolicy;
  /** HDI fabricators plate microvias shut (copper filled): count them as filled for via-in-pad */
  microviasCopperFilled: boolean;
  /** the most presses the fabricator offers (sequential lamination cycles) */
  maxCycles: number;
}

export const HDI_DEFAULTS = (): HdiSettings => ({ buildUp: 0, anyLayer: false, stacked: "allowed", maxStacked: 2, microviaDrillMin: 0.075, microviaDrillMax: 0.15, microviaAspectMax: 1, laserDepthMax: 0.1, viaInPad: "filled_capped", microviasCopperFilled: true, maxCycles: 3 });

export const HDI_RULES: [string, "error" | "warning", string][] = [
  ["hdi_span_not_laminable", "error", "Blind/buried via span needs a lamination the stackup does not have"],
  ["hdi_microvia_outside_buildup", "error", "Microvia outside the build-up layers"],
  ["hdi_microvia_drill", "error", "Microvia drill outside the laser range"],
  ["hdi_microvia_aspect", "error", "Microvia too deep for its drill"],
  ["hdi_stacked_microvia", "error", "Stacked microvias not allowed"],
  ["hdi_via_in_pad", "error", "Via in pad not filled and capped"],
  ["hdi_lamination_cycles", "error", "More lamination cycles than the fabricator offers"],
];

const num = (v: unknown, d: number, lo = 0, hi = Infinity): number => (typeof v === "number" && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
const pick = <T extends string>(v: unknown, list: readonly T[], d: T): T => (list.includes(v as T) ? v as T : d);

/** The HDI settings of a project file (its text or parsed), defaults where unset. */
export function hdiSettings(pro: unknown): HdiSettings {
  let j: unknown = pro;
  if (typeof pro === "string") { try { j = JSON.parse(pro); } catch { j = null; } }
  const s = HDI_DEFAULTS();
  const h = j && typeof j === "object" ? ((j as { junction?: { hdi?: Record<string, unknown> } }).junction || {}).hdi : null;
  if (!h || typeof h !== "object") return s;
  s.buildUp = Math.round(num(h.build_up, 0, 0, 8));
  s.anyLayer = h.any_layer === true;
  s.stacked = pick(h.stacked, ["allowed", "staggered", "limited"] as const, s.stacked);
  s.maxStacked = Math.round(num(h.max_stacked, s.maxStacked, 1, 16));
  s.microviaDrillMin = num(h.microvia_drill_min, s.microviaDrillMin, 0, 1);
  s.microviaDrillMax = num(h.microvia_drill_max, s.microviaDrillMax, 0, 1);
  s.microviaAspectMax = num(h.microvia_aspect_max, s.microviaAspectMax, 0.1, 5);
  s.laserDepthMax = num(h.laser_depth_max, s.laserDepthMax, 0.01, 1);
  s.viaInPad = pick(h.via_in_pad, ["filled_capped", "filled", "allowed", "forbidden"] as const, s.viaInPad);
  s.microviasCopperFilled = h.microvias_copper_filled !== false;
  s.maxCycles = Math.round(num(h.max_cycles, s.maxCycles, 1, 12));
  return s;
}

/** The settings as the project file keeps them. */
export function hdiJson(s: HdiSettings): Record<string, unknown> {
  return { build_up: s.buildUp, any_layer: s.anyLayer, stacked: s.stacked, max_stacked: s.maxStacked, microvia_drill_min: s.microviaDrillMin, microvia_drill_max: s.microviaDrillMax,
    microvia_aspect_max: s.microviaAspectMax, laser_depth_max: s.laserDepthMax, via_in_pad: s.viaInPad, microvias_copper_filled: s.microviasCopperFilled, max_cycles: s.maxCycles };
}

/** Partial settings (MCP, a dialog) laid over the current ones, in the project file's own key names or ours. */
export function mergeHdi(s: HdiSettings, o: Record<string, unknown>): HdiSettings {
  const j = hdiJson(s); const alias: Record<string, string> = { buildUp: "build_up", anyLayer: "any_layer", maxStacked: "max_stacked", microviaDrillMin: "microvia_drill_min", microviaDrillMax: "microvia_drill_max", microviaAspectMax: "microvia_aspect_max", laserDepthMax: "laser_depth_max", viaInPad: "via_in_pad", microviasCopperFilled: "microvias_copper_filled", maxCycles: "max_cycles" };
  const enums: Record<string, readonly string[]> = { stacked: ["allowed", "staggered", "limited"], via_in_pad: ["filled_capped", "filled", "allowed", "forbidden"] };
  for (const [k, v] of Object.entries(o || {})) { const key = alias[k] || k; if (!(key in j) || v === undefined || v === null) continue; if (enums[key] && !enums[key].includes(v as string)) continue; j[key] = v; }
  return hdiSettings({ junction: { hdi: j } });
}

// ---------------------------------------------------------------- the lamination model

export interface Press { cycle: number; top: string; bottom: string; adds: string[] }
export interface HdiModel {
  copper: string[]; buildUp: number; anyLayer: boolean;
  /** "2+4+2", "any-layer", "" (not HDI) */
  structure: string;
  /** presses in order: the core first (when it has more than one laminate), then each build-up */
  presses: Press[];
  /** spans a mechanical drill can make: [top index, bottom index] */
  mechanical: [number, number][];
  /** layer pairs a laser can drill: [upper index, lower index] */
  laser: [number, number][];
}

const viaLayers = (n: SNode): string[] => (K.kid(n, "layers") || []).slice(1).map((x) => K.str(x));
const drillOf = (n: SNode): number => K.num((K.kid(n, "drill") || [0, 0])[1], 0);
const setupOf = (doc: BoardDoc): SNode | null => (doc as { setupNode?: SNode | null }).setupNode || ((doc as { boardSetup?: { setup?: SNode | null } }).boardSetup || {}).setup || null;
const generalOf = (doc: BoardDoc): SNode | null => (doc as { generalNode?: SNode | null }).generalNode || ((doc as { boardSetup?: { general?: SNode | null } }).boardSetup || {}).general || null;

/** The board's lamination model under the settings. */
export function hdiModel(doc: BoardDoc, s: HdiSettings): HdiModel {
  const copper = copperStack(doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"]); const n = copper.length;
  const b = s.anyLayer ? Math.max(0, Math.floor((n - 2) / 2)) : Math.min(s.buildUp, Math.max(0, Math.floor((n - 2) / 2)));
  const coreTop = b, coreBot = n - 1 - b;
  const presses: Press[] = []; const mechanical: [number, number][] = []; const laser: [number, number][] = [];
  // the core's own laminates: copper pairs whose dielectric is a core (drilled before any press)
  const stack = stackupEntries(setupOf(doc), generalOf(doc), copper);
  const cuIdx = new Map<string, number>(); copper.forEach((l, i) => cuIdx.set(l, i));
  let prev: number | null = null; let between: string[] = [];
  for (const e of stack) {
    if (e.kind === "copper") { const i = cuIdx.get(e.layer || ""); if (i === undefined) continue; if (prev !== null && i === prev + 1 && between.length === 1 && between[0] === "core" && prev >= coreTop && i <= coreBot && !s.anyLayer) mechanical.push([prev, i]); prev = i; between = []; }
    else between.push(e.typeName);
  }
  if (coreBot - coreTop > 1) presses.push({ cycle: 1, top: copper[coreTop], bottom: copper[coreBot], adds: copper.slice(coreTop, coreBot + 1) });
  if (!s.anyLayer || b === 0) mechanical.push([coreTop, coreBot]);
  for (let k = 1; k <= b; k++) {
    const t = coreTop - k, bt = coreBot + k;
    presses.push({ cycle: presses.length + 1, top: copper[t], bottom: copper[bt], adds: [copper[t], copper[bt]] });
    laser.push([t, t + 1], [bt - 1, bt]);
    if (!s.anyLayer) mechanical.push([t, bt]);
  }
  if (s.anyLayer) { mechanical.push([0, n - 1]); for (let i = coreTop; i < coreBot; i++) laser.push([i, i + 1]); }
  const uniq = (a: [number, number][]) => a.filter((x, i) => a.findIndex((y) => y[0] === x[0] && y[1] === x[1]) === i);
  return { copper, buildUp: b, anyLayer: s.anyLayer, structure: s.anyLayer ? "any-layer" : b > 0 ? `${b}+${coreBot - coreTop + 1}+${b}` : "", presses, mechanical: uniq(mechanical), laser: uniq(laser) };
}

/** The dielectric thickness between copper layers a and b (indexes), mm. */
function depthBetween(doc: BoardDoc, copper: string[], a: number, b: number): number {
  const stack = stackupEntries(setupOf(doc), generalOf(doc), copper);
  let on = false, t = 0;
  for (const e of stack) {
    if (e.kind === "copper") { const i = copper.indexOf(e.layer || ""); if (i === Math.min(a, b)) { on = true; continue; } if (i === Math.max(a, b)) break; if (on) t += e.th[0] || 0; }
    else if (on) t += e.th.reduce((x, y) => x + y, 0);
  }
  return t;
}

const isYes = (n: SNode, k: string): boolean => { const c = K.kid(n, k); return !!c && K.str(c[1]) === "yes"; };

/** Each via that sits in a pad, with the pad's reference. */
function viasInPads(doc: BoardDoc): { via: KItem; ref: string; pad: string; layer: string }[] {
  const vias = [...doc.items.values()].filter((it) => it.kind === "via"); if (!vias.length) return [];
  const out: { via: KItem; ref: string; pad: string; layer: string }[] = [];
  const fps = [...doc.items.values()].filter((it) => it.kind === "footprint");
  for (const v of vias) {
    const at = pt(v.node, "at"); if (!at) continue; const ls = viaLayers(v.node);
    const span = ls.length >= 2 ? [ls[0], ls[ls.length - 1]] : ls;
    for (const fp of fps) {
      const b = fp.bbox; if (b && (at[0] < b[0] || at[0] > b[2] || at[1] < b[1] || at[1] > b[3])) continue;
      const hit = padsOf(fp).find((p) => p.type === "smd" && span.some((l) => padOnLayer(p, l)) && padCovers(p, at[0], at[1]));
      if (hit) { out.push({ via: v, ref: fp.ref || "", pad: hit.number, layer: span.find((l) => padOnLayer(hit, l)) || "" }); break; }
    }
  }
  return out;
}

export interface ViaSpanCount { type: "through" | "blind_buried" | "micro"; from: string; to: string; count: number; laminable: boolean; press?: number }
export interface HdiReport {
  enabled: boolean; structure: string; ipc2226_type: string;
  copper_layers: number; build_up: number; any_layer: boolean;
  presses: Press[]; cycles_needed: number; max_cycles: number;
  spans: ViaSpanCount[];
  mechanical_spans: string[]; laser_pairs: string[];
  vias_in_pads: number; vias_in_pads_unfilled: number;
  stacked_columns: number; deepest_stack: number;
  settings: HdiSettings;
}

/** What a fabricator asks about the board's HDI construction. */
export function hdiReport(doc: BoardDoc, s: HdiSettings): HdiReport {
  const m = hdiModel(doc, s); const idx = new Map(m.copper.map((l, i) => [l, i]));
  const spans = new Map<string, ViaSpanCount>();
  let microSides = new Set<string>(), microDepthTop = 0, microDepthBot = 0, buried = false;
  for (const it of doc.items.values()) {
    if (it.kind !== "via") continue;
    const t = viaTypeOf(it.node) as string; const ls = viaLayers(it.node);
    const a = idx.get(ls[0]), b = idx.get(ls[ls.length - 1]); if (a === undefined || b === undefined) continue;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const type: ViaSpanCount["type"] = t === "micro" ? "micro" : lo === 0 && hi === m.copper.length - 1 ? "through" : "blind_buried";
    const key = `${type}:${lo}:${hi}`;
    let e = spans.get(key);
    if (!e) {
      const mech = m.mechanical.findIndex((x) => x[0] === lo && x[1] === hi);
      const laminable = type === "micro" ? m.laser.some((x) => x[0] === lo && x[1] === hi) : type === "through" || mech >= 0;
      const press = type === "micro" ? m.presses.findIndex((p) => p.adds.includes(m.copper[lo]) || p.adds.includes(m.copper[hi])) + 1 : m.presses.findIndex((p) => idx.get(p.top) === lo && idx.get(p.bottom) === hi) + 1;
      e = { type, from: m.copper[lo], to: m.copper[hi], count: 0, laminable, press: press > 0 ? press : undefined }; spans.set(key, e);
    }
    e.count++;
    if (type === "micro") { if (hi <= m.buildUp) { microSides.add("top"); microDepthTop = Math.max(microDepthTop, hi); } else { microSides.add("bottom"); microDepthBot = Math.max(microDepthBot, m.copper.length - 1 - lo); } }
    if (type === "blind_buried" && lo > 0 && hi < m.copper.length - 1) buried = true;
  }
  // IPC-2226: I microvias one layer deep with through vias; II also buried vias; III two or more microvia layers on a side
  const depth = Math.max(microDepthTop, microDepthBot);
  const ipc = m.anyLayer ? "any-layer (ELIC)" : !microSides.size ? (buried ? "buried vias, no microvias" : "") : depth >= 2 ? "Type III" : buried ? "Type II" : "Type I";
  // presses the vias in use need: the core press when a core-internal buried via is used, each build-up up to the deepest used
  let need = 1;
  for (const e of spans.values()) if (e.press) need = Math.max(need, e.press);
  if (m.buildUp > 0) need = Math.max(need, m.presses.length);
  const vip = viasInPads(doc);
  const filled = (v: KItem) => (viaTypeOf(v.node) === "micro" && s.microviasCopperFilled) || (isYes(v.node, "filling") && (s.viaInPad !== "filled_capped" || isYes(v.node, "capping")));
  const cols = microviaColumns(doc, m.copper);
  return { enabled: m.buildUp > 0 || m.anyLayer, structure: m.structure, ipc2226_type: ipc, copper_layers: m.copper.length, build_up: m.buildUp, any_layer: m.anyLayer,
    presses: m.presses, cycles_needed: need, max_cycles: s.maxCycles,
    spans: [...spans.values()].sort((x, y) => (idx.get(x.from)! - idx.get(y.from)!) || (idx.get(x.to)! - idx.get(y.to)!)),
    mechanical_spans: m.mechanical.map(([a, b]) => `${m.copper[a]}-${m.copper[b]}`), laser_pairs: m.laser.map(([a, b]) => `${m.copper[a]}-${m.copper[b]}`),
    vias_in_pads: vip.length, vias_in_pads_unfilled: vip.filter((x) => !filled(x.via)).length,
    stacked_columns: cols.length, deepest_stack: cols.reduce((d, c) => Math.max(d, c.length), 0), settings: s };
}

/** The HDI checks (part of the DRC).  `pro` overrides the settings the design settings carry. */
export function hdiMarkers(doc: BoardDoc, ds: DesignSettings | null, pro?: unknown): DrcMarker[] {
  const src = pro !== undefined ? pro : (ds as unknown as { hdi?: unknown } | null)?.hdi;
  const s = src && typeof src === "object" && "microviaDrillMin" in (src as object) ? src as HdiSettings : hdiSettings(src);
  const vias = [...doc.items.values()].filter((it) => it.kind === "via");
  const hasBlindOrMicro = vias.some((v) => viaTypeOf(v.node) !== "through");
  const active = s.buildUp > 0 || s.anyLayer;
  if (!active && s.viaInPad === "allowed") return [];
  const sev = (code: string): string => { const r = HDI_RULES.find((x) => x[0] === code); const v = ds && ds.severities ? ds.severities[code] : undefined; return v || (r ? r[1] : "warning"); };
  const out: DrcMarker[] = [];
  const push = (code: string, it: KItem | null, text: string): void => { const v = sev(code); if (v === "ignore") return; const p = it ? pt(it.node, "at") || [0, 0] : [0, 0]; const m = marker(code, v, p[0], p[1], text, it ? [it.id] : []); out.push(it ? withKiids(m, [it.id]) : m); };
  const m = hdiModel(doc, s); const idx = new Map(m.copper.map((l, i) => [l, i]));
  const fmt = (v: number) => String(Math.round(v * 1000) / 1000);
  if (active && hasBlindOrMicro) for (const v of vias) {
    const t = viaTypeOf(v.node) as string; const ls = viaLayers(v.node);
    const a = idx.get(ls[0]), b = idx.get(ls[ls.length - 1]); if (a === undefined || b === undefined) continue;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    if (t === "micro") {
      if (hi - lo === 1 && !m.laser.some((x) => x[0] === lo && x[1] === hi)) push("hdi_microvia_outside_buildup", v, `Microvia ${m.copper[lo]}-${m.copper[hi]} is between core layers (build-up layers are ${m.laser.map(([x, y]) => `${m.copper[x]}-${m.copper[y]}`).join(", ") || "none"})`);
      const d = drillOf(v.node);
      if (d > 0 && (d < s.microviaDrillMin - 1e-9 || d > s.microviaDrillMax + 1e-9)) push("hdi_microvia_drill", v, `Microvia drill ${fmt(d)} mm is outside the laser range ${fmt(s.microviaDrillMin)}-${fmt(s.microviaDrillMax)} mm`);
      const depth = depthBetween(doc, m.copper, lo, hi);
      if (d > 0 && depth > 0) {
        if (depth / d > s.microviaAspectMax + 1e-9) push("hdi_microvia_aspect", v, `Microvia aspect ratio ${(depth / d).toFixed(2)}:1 (dielectric ${fmt(depth)} mm, drill ${fmt(d)} mm) exceeds ${s.microviaAspectMax}:1`);
        else if (depth > s.laserDepthMax + 1e-9) push("hdi_microvia_aspect", v, `Microvia drills ${fmt(depth)} mm of dielectric, deeper than the laser's ${fmt(s.laserDepthMax)} mm`);
      }
    } else if (!(lo === 0 && hi === m.copper.length - 1) && !m.mechanical.some((x) => x[0] === lo && x[1] === hi)) {
      push("hdi_span_not_laminable", v, `Via ${m.copper[lo]}-${m.copper[hi]} cannot be drilled after any press of the ${m.structure || "board"} stackup (drillable spans: ${m.mechanical.map(([x, y]) => `${m.copper[x]}-${m.copper[y]}`).join(", ")})`);
    }
  }
  // stacked microvias
  if (active && s.stacked !== "allowed") for (const col of microviaColumns(doc, m.copper)) {
    if (s.stacked === "staggered" && col.length > 1) push("hdi_stacked_microvia", col[0], `${col.length} microvias stacked; the HDI settings ask for staggered microvias`);
    else if (s.stacked === "limited" && col.length > s.maxStacked) push("hdi_stacked_microvia", col[0], `${col.length} microvias stacked; at most ${s.maxStacked} allowed`);
  }
  // via in pad
  if (s.viaInPad !== "allowed") for (const x of viasInPads(doc)) {
    const micro = viaTypeOf(x.via.node) === "micro";
    if (s.viaInPad === "forbidden") { push("hdi_via_in_pad", x.via, `Via in pad ${x.ref}.${x.pad} (${x.layer}): the HDI settings forbid vias in pads`); continue; }
    if (micro && s.microviasCopperFilled) continue;
    const fill = isYes(x.via.node, "filling"), cap = isYes(x.via.node, "capping");
    if (!fill || (s.viaInPad === "filled_capped" && !cap)) push("hdi_via_in_pad", x.via, `Via in pad ${x.ref}.${x.pad} (${x.layer}) is not ${s.viaInPad === "filled_capped" ? "filled and capped" : "filled"} (IPC-4761 type ${s.viaInPad === "filled_capped" ? "VII" : "V/VI"}); solder would wick into it`);
  }
  // presses
  if (active) {
    const r = hdiReport(doc, s);
    if (r.cycles_needed > s.maxCycles) push("hdi_lamination_cycles", null, `The ${m.structure} stackup needs ${r.cycles_needed} lamination cycles; the fabricator settings allow ${s.maxCycles}`);
  }
  return out;
}

/** Fill (and cap) every via that sits in a pad, so via-in-pad passes: one board change per via. */
export function viaInPadFixes(doc: BoardDoc, s: HdiSettings): PcbChange[] {
  const out: PcbChange[] = [];
  for (const x of viasInPads(doc)) {
    const n = x.via.node; const wantCap = s.viaInPad !== "filled";
    if (isYes(n, "filling") && (!wantCap || isYes(n, "capping"))) continue;
    const node = clone(n) as SNode;
    for (const k of ["capping", "filling"]) { const c = K.kid(node, k); if (c) node.splice(node.indexOf(c), 1); }
    const before = (): number => { const at = node.findIndex((c, i) => i > 0 && Array.isArray(c) && (c[0] === "padstack" || c[0] === "teardrops" || c[0] === "net" || c[0] === "uuid")); return at < 0 ? node.length : at; };
    if (wantCap) node.splice(before(), 0, ["capping", "yes"]);
    node.splice(before(), 0, ["filling", "yes"]);
    out.push(replacedChange(x.via, node));
  }
  return out;
}
