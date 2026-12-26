// _hole-standards.ts — the size tables of the Hole and External thread features, and what a threaded face
// carries.  Pure data and pure functions: bundled into the page (the dialogs' lists), the worker and the tests.
//
// Series: ISO metric coarse and fine (M1 … M64), unified coarse and fine (UNC, UNF), and the pipe taps NPT
// (tapered, ASME B1.20.1) and BSPP (parallel, "G", ISO 228-1).  For each size: the thread's major diameter and
// pitch, the tap drill, the clearance hole for a bolt (close, normal, free), a counterbore for a socket head
// cap screw and a countersink for a flat head screw.
//
// Sources, so a number can be checked: ISO 261 / 262 (pitches), ISO 2306 (tap drills), ISO 273 (metric
// clearance holes: fine, medium, coarse), ISO 4762 / DIN 974-1 (counterbores), ISO 10642 (countersinks, 90°),
// ASME B1.1 (unified pitches), ASME B18.2.8 (inch clearance holes), ASME B18.3 (inch socket heads, 82° flat
// heads), ASME B1.20.1 (NPT), ISO 228-1 (BSPP).  A size the head standards do not list gets a counterbore and
// countersink in proportion to its diameter; `sized` says which.
//
// A threaded face is described by a ThreadAttribute, kept in the model's extras under THREAD_EXTRA by the key
// of the hole or the thread (`<feature id>:<place>`), with the name of the face that carries it.  Drawings,
// exports and the assistant read it through the `thread-attributes` service.  A Hole feature also leaves its
// callout ("4x ∅3.4 THRU ⌴ ∅6.5 ↧3.3") under HOLE_EXTRA by feature id.

const IN = 25.4;

export type HoleFitName = "close" | "normal" | "loose" | "tapped";

export interface StdSize {
  id: string;
  /** what a drawing calls the thread: "M6", "M6×0.75", "1/4-20 UNC", "1/8-27 NPT", "G 1/4" */
  designation: string;
  /** major diameter and pitch, mm */
  d: number; pitch: number;
  /** tap drill, mm */
  tap: number;
  /** clearance hole: close, normal, free; null for a pipe thread, which is always tapped */
  clearance: [number, number, number] | null;
  /** counterbore diameter and depth; countersink diameter at the surface and its included angle */
  cbore: [number, number]; csink: number; csinkAngle: number;
  /** length of thread a pipe tap cuts, mm */
  pipeLength?: number;
  /** radius change per unit of length, for a tapered pipe thread */
  taper?: number;
}

export interface StdSeries { label: string; sizes: StdSize[]; internalClass: string; externalClass: string; pipe?: boolean; unified?: boolean }

const r2 = (v: number) => Math.round(v * 100) / 100;
const r1 = (v: number) => Math.round(v * 10) / 10;
const half = (v: number) => Math.round(v * 2) / 2;

// ---------------------------------------------------------------- ISO metric

/** [diameter, coarse pitch, tap drill, close, normal, free] */
const ISO_COARSE: [number, number, number, number, number, number][] = [
  [1, 0.25, 0.75, 1.1, 1.2, 1.3], [1.2, 0.25, 0.95, 1.3, 1.4, 1.5], [1.4, 0.3, 1.1, 1.5, 1.6, 1.8], [1.6, 0.35, 1.25, 1.7, 1.8, 2], [1.8, 0.35, 1.45, 2, 2.1, 2.2],
  [2, 0.4, 1.6, 2.2, 2.4, 2.6], [2.5, 0.45, 2.05, 2.7, 2.9, 3.1], [3, 0.5, 2.5, 3.2, 3.4, 3.6], [3.5, 0.6, 2.9, 3.7, 3.9, 4.2], [4, 0.7, 3.3, 4.3, 4.5, 4.8],
  [5, 0.8, 4.2, 5.3, 5.5, 5.8], [6, 1, 5, 6.4, 6.6, 7], [7, 1, 6, 7.4, 7.6, 8], [8, 1.25, 6.8, 8.4, 9, 10], [10, 1.5, 8.5, 10.5, 11, 12],
  [12, 1.75, 10.2, 13, 13.5, 14.5], [14, 2, 12, 15, 15.5, 16.5], [16, 2, 14, 17, 17.5, 18.5], [18, 2.5, 15.5, 19, 20, 21], [20, 2.5, 17.5, 21, 22, 24],
  [22, 2.5, 19.5, 23, 24, 26], [24, 3, 21, 25, 26, 28], [27, 3, 24, 28, 30, 32], [30, 3.5, 26.5, 31, 33, 35], [33, 3.5, 29.5, 34, 36, 38],
  [36, 4, 32, 37, 39, 42], [39, 4, 35, 40, 42, 45], [42, 4.5, 37.5, 43, 45, 48], [45, 4.5, 40.5, 46, 48, 52], [48, 5, 43, 50, 52, 56],
  [52, 5, 47, 54, 56, 62], [56, 5.5, 50.5, 58, 62, 66], [60, 5.5, 54.5, 62, 66, 70], [64, 6, 58, 66, 70, 74],
];
/** fine pitches by diameter (ISO 262's usual choices), the first being the one most used */
const ISO_FINE: [number, number[]][] = [
  [1, [0.2]], [1.2, [0.2]], [1.4, [0.2]], [1.6, [0.2]], [1.8, [0.2]], [2, [0.25]], [2.5, [0.35]], [3, [0.35]], [3.5, [0.35]], [4, [0.5]], [5, [0.5]], [6, [0.75]], [7, [0.75]],
  [8, [1, 0.75]], [10, [1.25, 1, 0.75]], [12, [1.5, 1.25, 1]], [14, [1.5]], [16, [1.5, 1]], [18, [2, 1.5]], [20, [2, 1.5]], [22, [2, 1.5]], [24, [2, 1.5]], [27, [2]], [30, [2, 1.5]],
  [33, [2]], [36, [3, 2]], [39, [3]], [42, [3]], [45, [3]], [48, [3]], [52, [4]], [56, [4]], [60, [4]], [64, [4]],
];
/** socket head cap screw counterbores: diameter, depth */
const ISO_CBORE: { [d: number]: [number, number] } = {
  1.6: [3.5, 1.8], 2: [4.3, 2.2], 2.5: [5, 2.7], 3: [6.5, 3.3], 4: [8, 4.4], 5: [10, 5.4], 6: [11, 6.5], 8: [15, 8.6], 10: [18, 10.8], 12: [20, 13], 14: [24, 15], 16: [26, 17.5],
  20: [33, 21.5], 24: [40, 25.5], 30: [50, 32], 36: [58, 38], 42: [69, 44], 48: [78, 50], 56: [93, 58], 64: [104, 66],
};
/** 90° countersinks for flat head screws */
const ISO_CSINK: { [d: number]: number } = { 1.6: 3.6, 2: 4, 2.5: 5, 3: 6.9, 4: 9.2, 5: 11.5, 6: 13.7, 8: 18.3, 10: 22.8, 12: 27.3, 14: 30.8, 16: 34, 20: 41 };
const num = (v: number) => String(v);

function metricSize(d: number, pitch: number, coarse: boolean, row: [number, number, number, number, number, number]): StdSize {
  const id = coarse ? `M${num(d)}` : `M${num(d)}×${num(pitch)}`;
  return {
    id, designation: id, d, pitch, tap: coarse ? row[2] : r2(d - pitch), clearance: [row[3], row[4], row[5]],
    cbore: ISO_CBORE[d] || [half(1.5 * d + 1), r1(1.08 * d)], csink: ISO_CSINK[d] || r1(2.28 * d), csinkAngle: 90,
  };
}

// ---------------------------------------------------------------- unified (inch)

/** [name, major diameter in, UNC tpi (0: none), UNC tap drill in, UNF tpi (0: none), UNF tap drill in, close, normal, free (in)] */
const UNIFIED: [string, number, number, number, number, number, number, number, number][] = [
  ["#0", 0.06, 0, 0, 80, 0.0469, 0.067, 0.076, 0.094], ["#1", 0.073, 64, 0.0595, 72, 0.0595, 0.081, 0.089, 0.104], ["#2", 0.086, 56, 0.07, 64, 0.07, 0.094, 0.102, 0.116],
  ["#3", 0.099, 48, 0.0785, 56, 0.082, 0.106, 0.116, 0.128], ["#4", 0.112, 40, 0.089, 48, 0.0935, 0.12, 0.128, 0.144], ["#5", 0.125, 40, 0.1015, 44, 0.104, 0.141, 0.156, 0.172],
  ["#6", 0.138, 32, 0.1065, 40, 0.113, 0.154, 0.17, 0.185], ["#8", 0.164, 32, 0.136, 36, 0.136, 0.18, 0.196, 0.213], ["#10", 0.19, 24, 0.1495, 32, 0.159, 0.206, 0.221, 0.238],
  ["#12", 0.216, 24, 0.177, 28, 0.182, 0.228, 0.246, 0.266], ["1/4", 0.25, 20, 0.201, 28, 0.213, 0.266, 0.281, 0.297], ["5/16", 0.3125, 18, 0.257, 24, 0.272, 0.328, 0.344, 0.359],
  ["3/8", 0.375, 16, 0.3125, 24, 0.332, 0.391, 0.406, 0.422], ["7/16", 0.4375, 14, 0.368, 20, 0.3906, 0.453, 0.469, 0.484], ["1/2", 0.5, 13, 0.4219, 20, 0.4531, 0.531, 0.562, 0.609],
  ["9/16", 0.5625, 12, 0.4844, 18, 0.5156, 0.594, 0.625, 0.672], ["5/8", 0.625, 11, 0.5312, 18, 0.5781, 0.656, 0.688, 0.734], ["3/4", 0.75, 10, 0.6562, 16, 0.6875, 0.781, 0.812, 0.906],
  ["7/8", 0.875, 9, 0.7656, 14, 0.8125, 0.906, 0.938, 1.031], ["1", 1, 8, 0.875, 12, 0.9219, 1.031, 1.094, 1.156], ["1-1/8", 1.125, 7, 0.9844, 12, 1.0469, 1.156, 1.219, 1.312],
  ["1-1/4", 1.25, 7, 1.1094, 12, 1.1719, 1.281, 1.344, 1.438], ["1-3/8", 1.375, 6, 1.2188, 12, 1.2969, 1.438, 1.5, 1.609], ["1-1/2", 1.5, 6, 1.3438, 12, 1.4219, 1.562, 1.625, 1.734],
  ["1-3/4", 1.75, 5, 1.5625, 0, 0, 1.8125, 1.875, 1.9375], ["2", 2, 4.5, 1.7812, 0, 0, 2.0625, 2.125, 2.1875],
];

function unifiedSize(row: (typeof UNIFIED)[number], fine: boolean): StdSize | null {
  const [name, d, cTpi, cTap, fTpi, fTap, close, normal, free] = row;
  const tpi = fine ? fTpi : cTpi, tap = fine ? fTap : cTap;
  if (!tpi) return null;
  const id = `${name}-${tpi} ${fine ? "UNF" : "UNC"}`;
  // socket head cap screw: head 1.5 d (about 1.63 d for the number sizes), a counterbore 1/16 in (1/32 in) wider, as deep as the head
  const head = d < 0.25 ? 1.63 * d : 1.5 * d;
  return {
    id, designation: id, d: d * IN, pitch: IN / tpi, tap: r2(tap * IN), clearance: [r2(close * IN), r2(normal * IN), r2(free * IN)],
    cbore: [r2((head + (d < 0.25 ? 1 / 32 : 1 / 16)) * IN), r2(d * IN)], csink: r2(2.1 * d * IN), csinkAngle: 82,
  };
}

// ---------------------------------------------------------------- pipe taps

/** NPT: [name, tpi, pipe outside diameter in, tap drill in, effective thread length L2 in] */
const NPT: [string, number, number, number, number][] = [
  ["1/16", 27, 0.3125, 0.242, 0.2611], ["1/8", 27, 0.405, 0.332, 0.2639], ["1/4", 18, 0.54, 0.4375, 0.4018], ["3/8", 18, 0.675, 0.5625, 0.4078], ["1/2", 14, 0.84, 0.7031, 0.5337],
  ["3/4", 14, 1.05, 0.9062, 0.5457], ["1", 11.5, 1.315, 1.1406, 0.6828], ["1-1/4", 11.5, 1.66, 1.4844, 0.7068], ["1-1/2", 11.5, 1.9, 1.7188, 0.7235], ["2", 11.5, 2.375, 2.1875, 0.7565],
];
/** BSPP (G): [name, tpi, major diameter mm, tap drill mm] */
const BSPP: [string, number, number, number][] = [
  ["1/16", 28, 7.723, 6.8], ["1/8", 28, 9.728, 8.8], ["1/4", 19, 13.157, 11.8], ["3/8", 19, 16.662, 15.25], ["1/2", 14, 20.955, 19], ["5/8", 14, 22.911, 21],
  ["3/4", 14, 26.441, 24.5], ["1", 11, 33.249, 30.75], ["1-1/4", 11, 41.91, 39.5], ["1-1/2", 11, 47.803, 45.25], ["2", 11, 59.614, 57],
];
const pipeSize = (id: string, d: number, pitch: number, tap: number, length: number, taper: number): StdSize => ({
  id, designation: id, d, pitch, tap, clearance: null, cbore: [half(d * 1.3 + 2), r1(pitch * 1.5)], csink: r1(d * 1.1), csinkAngle: 90, pipeLength: length, taper,
});

const isoRow = (d: number) => ISO_COARSE.find((r) => r[0] === d)!;

export const HOLE_SERIES: { [series: string]: StdSeries } = {
  iso: { label: "ISO metric coarse", internalClass: "6H", externalClass: "6g", sizes: ISO_COARSE.map((r) => metricSize(r[0], r[1], true, r)) },
  isoFine: { label: "ISO metric fine", internalClass: "6H", externalClass: "6g", sizes: ISO_FINE.flatMap(([d, pitches]) => pitches.map((p) => metricSize(d, p, false, isoRow(d)))) },
  unc: { label: "Unified coarse (UNC)", internalClass: "2B", externalClass: "2A", unified: true, sizes: UNIFIED.map((r) => unifiedSize(r, false)).filter((s): s is StdSize => !!s) },
  unf: { label: "Unified fine (UNF)", internalClass: "2B", externalClass: "2A", unified: true, sizes: UNIFIED.map((r) => unifiedSize(r, true)).filter((s): s is StdSize => !!s) },
  npt: { label: "Pipe tap NPT", internalClass: "", externalClass: "", pipe: true, sizes: NPT.map(([n, tpi, od, tap, l2]) => pipeSize(`${n}-${tpi} NPT`, od * IN, IN / tpi, r2(tap * IN), r2(l2 * IN), 1 / 32)) },
  bspp: { label: "Pipe tap BSPP (G)", internalClass: "", externalClass: "A", pipe: true, sizes: BSPP.map(([n, tpi, d, tap]) => pipeSize(`G ${n}`, d, IN / tpi, tap, r1((IN / tpi) * 8), 0)) },
};
export const HOLE_SERIES_IDS = Object.keys(HOLE_SERIES);

/** The parameter key that holds the chosen size of a series (`standard` is the ISO coarse one, as it always was). */
export const sizeKey = (series: string): string => (series === "iso" ? "standard" : `size_${series}`);

/** The defaults of the size keys: one per series. */
export const sizeDefaults = (): { [key: string]: string } => ({ size_isoFine: "M6×0.75", size_unc: "1/4-20 UNC", size_unf: "1/4-28 UNF", size_npt: "1/8-27 NPT", size_bspp: "G 1/4" });

/** The series a feature's parameters name: "custom", or a key of HOLE_SERIES.  Parameters stored before there were series are ISO coarse. */
export function seriesOf(p: { [k: string]: unknown }): string {
  const s = typeof p.series === "string" && p.series ? p.series : "iso";
  if (s === "custom") return "custom";
  if (s === "iso" && (!p.standard || p.standard === "custom")) return "custom";
  return s;
}

/** The size a feature's parameters name, or a sentence that says why there is none; null for a custom size. */
export function chosenSize(p: { [k: string]: unknown }): { series: StdSeries; seriesId: string; size: StdSize } | null | string {
  const sid = seriesOf(p);
  if (sid === "custom") return null;
  const series = HOLE_SERIES[sid];
  if (!series) return "Pick a size standard.";
  const want = String(p[sizeKey(sid)] ?? "");
  const size = series.sizes.find((s) => s.id === want);
  return size ? { series, seriesId: sid, size } : `The ${series.label} table has no ${want || "size"}. Pick another size, or Custom.`;
}

/** The diameter a standard hole is drilled to for a fit. */
export function fitDiameter(size: StdSize, fit: HoleFitName): number {
  if (fit === "tapped" || !size.clearance) return size.tap;
  return size.clearance[fit === "close" ? 0 : fit === "loose" ? 2 : 1];
}

// ---------------------------------------------------------------- what a threaded face carries

export const THREAD_EXTRA = "thread-attributes";
export const HOLE_EXTRA = "hole-callouts";

export interface ThreadAttribute {
  /** the feature that made the thread, and the key of this one among its holes or shafts */
  feature: string; key: string;
  /** the name of the face that carries the thread: a hole's wall, a shaft's round face, or a modelled thread's crest */
  face: string;
  internal: boolean;
  /** "M6", "M6×0.75", "1/4-20 UNC", "1/8-27 NPT", "G 1/4", or "∅10×1.5" for a custom thread */
  designation: string;
  /** the series ("iso", "isoFine", "unc", "unf", "npt", "bspp", "custom") */
  standard: string;
  /** major diameter and pitch, mm; threads per inch for an inch thread */
  major: number; pitch: number; tpi?: number;
  /** tolerance class ("6H", "6g", "2B", "2A"), empty when the standard has none */
  class: string;
  /** how deep the thread goes from the mouth (its length on a shaft), mm; null when it runs the whole hole or shaft */
  depth: number | null;
  /** tap drill (internal), mm */
  tapDrill?: number;
  /** true when the helical faces are modelled, false when the thread is only this attribute and a cosmetic curve */
  modelled: boolean;
  hand: "right" | "left";
  /** where the thread starts and the direction it runs, in the model */
  at: [number, number, number]; dir: [number, number, number];
  /** the drawing text: "M6 - 6H ↧12" */
  callout: string;
}
export type ThreadStore = { [key: string]: ThreadAttribute };

export interface HoleCallout {
  feature: string;
  /** "4x ∅3.4 THRU ⌴ ∅6.5 ↧3.3" */
  callout: string;
  count: number;
  /** each hole: its key (what its faces are named by), where it starts and which way it goes, its depth (null: through) */
  holes: { key: string; at: [number, number, number]; dir: [number, number, number]; depth: number | null }[];
  diameter: number;
  kind: "simple" | "cbore" | "csink";
  thread?: string;
}
export type HoleStore = { [feature: string]: HoleCallout };

/** A length as a drawing writes it: at most three decimals, no trailing zeros. */
export const fmt = (v: number): string => String(Math.round(v * 1000) / 1000);

/** The thread part of a callout: "M6 - 6H ↧12", "1/4-20 UNC - 2B THRU". */
export function threadCallout(designation: string, cls: string, depth: number | null): string {
  return `${designation}${cls ? ` - ${cls}` : ""} ${depth === null ? "THRU" : `↧${fmt(depth)}`}`;
}

/**
 * The callout of a set of equal holes, as a drawing writes it:
 *   "4x ∅3.4 THRU ⌴ ∅6.5 ↧3.3"      counterbored clearance holes
 *   "2x ∅3.4 ↧8 ⌵ ∅6.9 × 90°"       countersunk blind holes
 *   "∅5 ↧15 M6 - 6H ↧12"            one tapped hole: the tap drill, then the thread
 */
export function holeCallout(h: {
  count: number; kind: "simple" | "cbore" | "csink"; diameter: number; depth: number | null;
  cboreDiameter?: number; cboreDepth?: number; csinkDiameter?: number; csinkAngle?: number; thread?: string | null;
}): string {
  const parts = [`${h.count > 1 ? `${h.count}x ` : ""}∅${fmt(h.diameter)} ${h.depth === null ? "THRU" : `↧${fmt(h.depth)}`}`];
  if (h.thread) parts.push(h.thread);
  if (h.kind === "cbore") parts.push(`⌴ ∅${fmt(h.cboreDiameter || 0)} ↧${fmt(h.cboreDepth || 0)}`);
  if (h.kind === "csink") parts.push(`⌵ ∅${fmt(h.csinkDiameter || 0)} × ${fmt(h.csinkAngle || 90)}°`);
  return parts.join(" ");
}
