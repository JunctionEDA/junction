// web/domains/pcb/sim/em-model — a board region as an openEMS model (server/em/junction_em.py runs it): the copper of
// every layer as polygons, the vias, the stackup's dielectrics, the port at the chip pad that drives the RF chain,
// the chain's matching parts as lumped elements, and where the mesh must be fine.  Read-only.
//
// What is simulated is found from the board: an antenna footprint (AE1, ANT1, or "antenna" in its name; not a coax
// connector, not an NFC loop) and the nets that lead to it through two-pin parts (a pi network, a 0 ohm link) back to
// the chip pin that drives it.  A printed antenna (its copper is in the footprint) is simulated as it is; a ceramic
// chip antenna's radiator is inside the part, so its pad gets a 50 ohm port instead and the board is checked as the
// feed it presents.  Without an antenna a net (and optionally the far pad) gives the same two-port feed check.
import { boardShape } from "../viewer3d/outline";
import type { FabContext } from "../fab";
import { boardHeader } from "../canvas/board-setup";
import { boardModel, type BoardModel, type Footprint, type Node, type Pad, isCopper } from "../fab/model";
import { PlotLog, footprintGeoms, geomPrims, padPrims, plotLayer, type PlotOptions } from "../fab/plot";
import { clockwise, fracture, intersect, primPolys, subtract, union } from "../fab/poly";
import { type Prim, type Pt } from "../fab/prims";
import { stackupOf } from "../router/impedance";
import type { FeedSection } from "../router/fieldsolve";

export interface EmOptions {
  /** the antenna footprint (AE1); found on the board when left out */
  antenna?: string;
  /** a net of the chain (the feed), for a feed check without an antenna or to pick one of several */
  net?: string;
  /** the pad that drives it, "U1.12" (found: the chip pin on the chain) */
  source?: string;
  /** a second port, "J1.1": a two-port feed check (S21) to that pad */
  load?: string;
  /** antenna: S11 and the far field; line: the feed between two ports; auto (default): antenna when there is a printed one */
  mode?: "auto" | "antenna" | "line";
  /** the band the design must work in, Hz (found from the parts: 2.4 GHz unless a LoRa, GNSS, 433 MHz ... part says otherwise) */
  band?: [number, number];
  fmin?: number; fmax?: number;
  quality?: "draft" | "normal" | "fine";
  /** mm of board kept round the antenna and the feed; the whole board when it is small (default) */
  margin?: number;
  whole_board?: boolean;
  farfield?: boolean;
  /** source impedance, ohms (50) */
  z0?: number;
}

export interface EmModel {
  version: 1; title: string; mode: "antenna" | "line"; quality: string;
  fmin: number; fmax: number; band: [number, number]; z0: number; farfield: boolean; points: number;
  region: [number, number, number, number];
  /** mm of air round the region (the runner's default is a quarter wave; a feed line needs far less) */
  air?: number;
  /** the energy decay (dB) that ends the run, when not the quality's own: S-parameters of a feed settle by -30 dB */
  end_db?: number;
  outline: Pt[][];
  layers: { name: string; z: number }[];
  dielectrics: { z0: number; z1: number; er: number; tand: number; name: string }[];
  copper: { layer: string; polys: Pt[][] }[];
  vias: { x: number; y: number; d: number; from: string; to: string }[];
  ports: { n: number; R: number; excite: boolean; dir: "x" | "y" | "z"; start: [number, number, number]; stop: [number, number, number]; label: string }[];
  lumped: { ref: string; dir: "x" | "y" | "z"; start: [number, number, number]; stop: [number, number, number]; R?: number; C?: number; L?: number; short?: boolean; value: string }[];
  /** spans meshed finely: x0, y0, x1, y1 and, for a feed beside a pour on a slant, the cell its narrowest gap needs */
  fine: ([number, number, number, number] | [number, number, number, number, number])[];
  lines: { x: number[]; y: number[] };
  /** write a Touchstone file: a two-port model is solved a second time with the other port driven (S12, S22) */
  touchstone?: boolean;
}

/** The feed as a cascade, port 1 to port 2, for the transmission-line solve (em-line.ts). */
export type FeedElement =
  | { kind: "line"; len: number; w: number; layer: string; section: FeedSection | null; er: number; tand: number; h: number; note?: string }
  | { kind: "series" | "shunt"; ref: string; R?: number; L?: number; C?: number; short?: boolean; open?: boolean }
  | { kind: "via"; L: number; at: string };
export interface FeedCircuit { elements: FeedElement[]; z0: number; ends: [string, string]; notes: string[] }

export interface EmPlan {
  model: EmModel;
  /** line mode: the feed as transmission lines and parts (null when it could not be followed end to end) */
  circuit?: FeedCircuit | null;
  /** what was found, in words the tool and the dialog show */
  what: { mode: string; antenna?: string; antenna_kind?: "printed" | "chip"; source: string; load?: string; chain_nets: string[]; parts: string[]; band_ghz: [number, number];
    region_mm: [number, number]; whole_board: boolean; layers: string[]; points: number; stackup: string };
  notes: string[];
}

export class EmError extends Error {}

const GND = /^\/?(GND|AGND|DGND|PGND|GNDA|GNDD|GNDPWR|VSS|EARTH|0)$/i;
const isGnd = (n: string): boolean => GND.test(n) || /^\/?GND[_\-A-Z0-9]*$/i.test(n);
const isConnector = (f: Footprint): boolean => /^(J|P|CN|X)\d/i.test(f.ref);
const isCoax = (f: Footprint): boolean => /u\.?fl|sma\b|sma[-_]|ipex|mmcx|mhf|coax|w\.?fl|hirose_u/i.test(f.lib + " " + f.value);
const isAntenna = (f: Footprint): boolean => (/^(AE|ANT)\d/i.test(f.ref) || /antenna/i.test(f.lib + " " + f.value)) && !isCoax(f) && !/NFC|RFID|13\.56|QI\b|WPC|LOOP/i.test(f.lib + " " + f.value);
const isPassive2 = (f: Footprint): boolean => /^(R|C|L|FB|JP|SJ|NT)\d/i.test(f.ref) && f.pads.filter((p) => p.type !== "np_thru_hole" && p.number !== "").length === 2;
const isChip = (f: Footprint): boolean => /^(U|IC|M|MOD|Q)\d/i.test(f.ref);
const padName = (p: Pad): string => `${p.fp.ref}.${p.number}`;
const r3 = (v: number): number => Math.round(v * 1000) / 1000;

/** "2.2pF", "2p2", "3n9", "0R", "1k", "DNP": the part's value in SI, null when it has none. */
export function parseValue(raw: string, kind: "R" | "C" | "L"): number | null {
  const s = String(raw || "").trim().replace(/\s+/g, "").replace(/µ|μ/g, "u");
  if (!s || /^(dnp|dnf|nc|n\/?a|nf)$/i.test(s)) return null;
  const mult: Record<string, number> = { f: 1e-15, p: 1e-12, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, R: 1, r: 1, "": 1 };
  // RKM style: 2p2, 3n9, 4R7, 1k5
  let m = /^(\d+)([fpnumkKMGRr])(\d+)/.exec(s);
  if (m) return parseFloat(`${m[1]}.${m[3]}`) * (mult[m[2]] ?? 1);
  m = /^(\d*\.?\d+(?:[eE][-+]?\d+)?)([fpnumkKMGRr]?)/.exec(s);
  if (!m) return null;
  let v = parseFloat(m[1]); let unit = m[2];
  if (unit === "m" && kind === "R") unit = "m";     // milliohm
  if (unit === "M" && kind !== "R") unit = "m";     // "1Mf" is never meant; treat M as milli for C and L only when it is lower case
  v *= mult[unit] ?? 1;
  return isFinite(v) ? v : null;
}

/** The band a board's radio works in, from the parts on the RF chain and the board's other parts. */
export function bandOf(m: BoardModel, chainParts: Footprint[]): { band: [number, number]; why: string } {
  const text = (fs: Footprint[]) => fs.map((f) => `${f.lib} ${f.value} ${f.props.get("MPN") || ""} ${f.props.get("Description") || ""}`).join(" ");
  const local = text(chainParts), all = text(m.footprints);
  const pick = (s: string): { band: [number, number]; why: string } | null => {
    if (/\b(sx12[67]\d|sx127|sx126|rfm9[5-8]|llcc68|lora|868|915\b|e22-900|e220-900)/i.test(s)) return { band: [863e6, 928e6], why: "a sub-GHz (LoRa, 868/915 MHz) part" };
    if (/\b433\b|cc1101|si4463/i.test(s)) return { band: [430e6, 440e6], why: "a 433 MHz part" };
    if (/gnss|gps|1575|ublox|neo-|max-m10|l76|l80|ag3335|patch/i.test(s)) return { band: [1559e6, 1610e6], why: "a GNSS part" };
    if (/\b5\.?8\s?ghz|5g8|5725|wifi6e|5\.?5\s?ghz/i.test(s)) return { band: [5150e6, 5850e6], why: "a 5 GHz part" };
    if (/uwb|dw1000|dw3000|qm33/i.test(s)) return { band: [6240e6, 8000e6], why: "a UWB part" };
    return null;
  };
  return pick(local) || pick(all) || { band: [2400e6, 2483.5e6], why: "2.4 GHz (Bluetooth, Wi-Fi, Zigbee), the usual band; pass band to change it" };
}

interface Stack { layers: { name: string; z: number }[]; diel: EmModel["dielectrics"]; text: string; assumed: boolean }

function stackOf(doc: any): Stack {
  const K = (globalThis as any).KiCadCanvas || (globalThis as any).K;
  const st = stackupOf(K && K.kids ? K : sexprK, doc);
  const tand = new Map<string, number>();
  if (doc.stackup) for (const l of sexprK.kids(doc.stackup, "layer")) { const lt = sexprK.kid(l, "loss_tangent"); if (lt) tand.set(sexprK.str(l[1]), sexprK.num(lt[1], 0.02)); }
  const total = st.layers.reduce((a, l) => a + (l.copper ? 0 : l.thickness), 0);
  let z = total; const layers: Stack["layers"] = []; const diel: Stack["diel"] = [];
  for (const l of st.layers) {
    if (l.copper) layers.push({ name: l.name, z: r3(z) });
    else { diel.push({ z0: r3(z - l.thickness), z1: r3(z), er: l.er || 4.4, tand: tand.get(l.name) ?? 0.02, name: l.name }); z -= l.thickness; }
  }
  const text = diel.map((d) => `${d.name} ${d.z1 - d.z0 >= 0.1 ? (d.z1 - d.z0).toFixed(2) : (d.z1 - d.z0).toFixed(3)} mm er ${d.er}`).join(", ");
  return { layers, diel, text, assumed: st.assumed };
}

// the s-expression helpers, as the fab model uses them (the canvas's own when it is loaded)
import { kid, kids, num, str } from "../canvas/sexpr";
const modelOf = (ctx: FabContext): BoardModel => boardModel(ctx.doc, typeof ctx.setup === "string" ? ((boardHeader(ctx.setup).setup as Node | null) || null) : (ctx.setup || null), ctx.variant);
const sexprK = { kid: (n: any, k: string) => kid(n, k), kids: (n: any, k: string) => kids(n, k), num: (v: any, d: number) => num(v, d), str: (v: any) => str(v) };

/** Douglas-Peucker on a closed ring (tolerance mm). */
function simplify(ring: Pt[], tol: number): Pt[] {
  if (ring.length <= 8) return ring;
  const keep = new Uint8Array(ring.length); keep[0] = 1; keep[ring.length - 1] = 1;
  const stack: [number, number][] = [[0, ring.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!; let best = -1, d = tol;
    const [ax, ay] = ring[a], [bx, by] = ring[b]; const L = Math.hypot(bx - ax, by - ay) || 1e-12;
    for (let i = a + 1; i < b; i++) { const e = Math.abs((bx - ax) * (ay - ring[i][1]) - (ax - ring[i][0]) * (by - ay)) / L; if (e > d) { d = e; best = i; } }
    if (best > 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  const out = ring.filter((_, i) => keep[i]);
  return out.length >= 3 ? out : ring;
}

function boxOf(pts: Pt[]): [number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
  return [x0, y0, x1, y1];
}
const grow = (b: number[], d: number): [number, number, number, number] => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
const joinBox = (a: number[] | null, b: number[]): [number, number, number, number] => (a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : [b[0], b[1], b[2], b[3]]);
const rect = (b: number[]): Pt[] => [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
function inside(pts: Pt[], x: number, y: number): boolean {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const [xi, yi] = pts[i], [xj, yj] = pts[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; }
  return c;
}
/** Inside a flat union result (outers and holes wind opposite ways): the winding sum. */
function insideSet(polys: Pt[][], x: number, y: number): boolean {
  let w = 0;
  for (const p of polys) if (inside(p, x, y)) { let a = 0; for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += (p[j][0] - p[i][0]) * (p[j][1] + p[i][1]); w += a > 0 ? 1 : -1; }
  return w !== 0;
}

/** A pad's copper as polygons on its layer. */
function padPolys(pad: Pad, layer: string, m: BoardModel): Pt[][] { const out: Prim[] = []; padPrims(pad, layer, m, out); return union(out.flatMap(primPolys).map(clockwise)); }
const padLayer = (pad: Pad, m: BoardModel): string => (pad.layers.has(pad.fp.side) ? pad.fp.side : m.copper.find((l) => pad.layers.has(l)) || pad.fp.side);

/** Find what to simulate and read it out as a model. */
export function emModel(ctx: FabContext, o: EmOptions = {}): EmPlan {
  const m = modelOf(ctx); const doc: any = ctx.doc; const notes: string[] = [];
  const fpByRef = new Map(m.footprints.map((f) => [f.ref, f]));
  const padByName = (s: string): Pad => {
    const mm = /^([A-Za-z_]+\d+)[.:](.+)$/.exec(String(s).trim()); if (!mm) throw new EmError(`"${s}" is not a pad: write it as REF.PAD, for example U1.12.`);
    const f = fpByRef.get(mm[1]); if (!f) throw new EmError(`There is no ${mm[1]} on the board.`);
    const p = f.pads.find((q) => q.number === mm[2]); if (!p) throw new EmError(`${mm[1]} has no pad ${mm[2]} (it has ${f.pads.map((q) => q.number).filter(Boolean).slice(0, 12).join(", ")}).`);
    return p;
  };
  const padsOn = new Map<string, Pad[]>(); for (const f of m.footprints) for (const p of f.pads) if (p.net) { const l = padsOn.get(p.net) || []; l.push(p); padsOn.set(p.net, l); }
  const bare = (n: string) => n.replace(/^\//, "");
  const netNamed = (n: string): string | null => { if (padsOn.has(n)) return n; for (const k of padsOn.keys()) if (bare(k) === bare(n)) return k; return null; };

  // ---- the antenna and the chain of nets that feeds it
  let antenna: Footprint | null = null;
  if (o.antenna) { antenna = fpByRef.get(o.antenna) || null; if (!antenna) throw new EmError(`There is no ${o.antenna} on the board.`); }
  else if (!o.net) {
    const all = m.footprints.filter(isAntenna);
    if (all.length > 1) notes.push(`The board has ${all.length} antennas (${all.map((a) => a.ref).join(", ")}); ${all[0].ref} is simulated. Pass antenna to choose another.`);
    antenna = all[0] || null;
  }
  const startNets: string[] = [];
  const live = (n: string) => !!n && !isGnd(n) && !/^\/?unconnected-/i.test(n);
  if (antenna) for (const p of antenna.pads) if (live(p.net)) startNets.push(p.net);
  if (o.net) { const n = netNamed(o.net); if (!n) throw new EmError(`There is no net ${o.net} on the board.`); startNets.push(n); }
  if (!startNets.length) throw new EmError(antenna ? `${antenna.ref}'s pads are on no signal net, so nothing drives it.` : "There is no antenna on the board (a footprint AE1/ANT1 or with \"antenna\" in its name). Pass net (and source, load) to check a feed instead.");
  const chain = new Set<string>(startNets); const parts: Footprint[] = []; const seenParts = new Set<Footprint>();
  for (let grew = true; grew;) {
    grew = false;
    for (const net of Array.from(chain)) for (const p of padsOn.get(net) || []) {
      const f = p.fp; if (seenParts.has(f) || !isPassive2(f)) continue;
      seenParts.add(f); parts.push(f);
      for (const q of f.pads) if (live(q.net) && !chain.has(q.net)) { chain.add(q.net); grew = true; }
    }
  }
  // the pad that drives it: a chip pin on the chain (the one furthest from the antenna through the parts)
  let source: Pad | null = o.source ? padByName(o.source) : null;
  if (!source) {
    const cands = Array.from(chain).flatMap((n) => padsOn.get(n) || []).filter((p) => p.fp !== antenna && !seenParts.has(p.fp) && !isCoax(p.fp));
    source = cands.find((p) => isChip(p.fp)) || cands.find((p) => !isConnector(p.fp)) || cands[0] || null;
  }
  // a coax connector on the chain is a port of its own
  let load: Pad | null = o.load ? padByName(o.load) : null;
  if (!load && !antenna) { const coax = Array.from(chain).flatMap((n) => padsOn.get(n) || []).find((p) => isCoax(p.fp) && p !== source); if (coax) load = coax; }
  if (!source) throw new EmError(`No chip pin drives ${Array.from(chain).map(bare).join(", ")}. Pass source (REF.PAD) for the pad the signal comes from.`);
  const chainParts = parts.concat(antenna ? [antenna] : []).concat([source.fp]);

  // ---- the antenna's kind: printed (its copper is the radiator) or a chip (the radiator is inside it)
  const { band: bandFound, why } = bandOf(m, chainParts);
  const band: [number, number] = o.band && o.band[1] > o.band[0] ? o.band : bandFound;
  const fc = (band[0] + band[1]) / 2, lam = 299.792458 / (fc / 1e9);      // mm
  let kind: "printed" | "chip" | undefined;
  let antennaBox: [number, number, number, number] | null = null;
  const antennaRings: { layer: string; rings: Pt[][] }[] = [];
  if (antenna) {
    const opt: PlotOptions = { plotReference: false, plotValue: false, subtractMaskFromSilk: false }; const log = new PlotLog();
    const polys: Pt[][] = [];
    for (const l of m.copper) {
      const before = polys.length;
      for (const p of antenna.pads) if (p.layers.has(l)) polys.push(...padPolys(p, l, m));
      const prims: Prim[] = [], knock: Prim[] = []; for (const g of footprintGeoms(antenna, l, opt)) if (isCopper(g.layer || "") && (g.layer === l || !g.layer)) geomPrims(g, prims, knock, log); polys.push(...prims.flatMap(primPolys).map(clockwise));
      if (polys.length > before) antennaRings.push({ layer: l, rings: polys.slice(before) });
    }
    const pts = polys.flat(); antennaBox = pts.length ? boxOf(pts) : antenna.item.bbox ? [...antenna.item.bbox] as [number, number, number, number] : [antenna.x - 2, antenna.y - 2, antenna.x + 2, antenna.y + 2];
    const span = Math.max(antennaBox[2] - antennaBox[0], antennaBox[3] - antennaBox[1]);
    const custom = antenna.pads.some((p) => p.base.shape === "custom") || polys.length > antenna.pads.length;
    kind = span >= lam * 0.08 && (custom || antenna.pads.length <= 3) && !/chip|ceramic|2450at|w3008|ant3216|aca-|a10194|aem|ant1608|2450an/i.test(antenna.lib + " " + antenna.value) ? "printed" : "chip";
    if (kind === "chip") notes.push(`${antenna.ref} is a chip antenna: its radiator is inside the part, which the board's files do not describe. Its feed pad gets a ${o.z0 || 50} ohm port instead, so this checks the feed and the matching network the chip sees; tune the network with the antenna maker's values or on a network analyser.`);
  }
  let mode: "antenna" | "line" = o.mode === "line" || (o.mode !== "antenna" && (!antenna || kind === "chip" || !!o.load)) ? "line" : "antenna";
  if (o.mode === "antenna" && !antenna) throw new EmError("There is no antenna on the board to simulate in antenna mode.");
  // the second port: the chip antenna's feed pad, the coax connector, or the far end of the chain
  if (mode === "line" && !load) {
    if (antenna) load = antenna.pads.find((p) => live(p.net)) || null;
    if (!load) { const far = Array.from(chain).flatMap((n) => padsOn.get(n) || []).filter((p) => p !== source && !seenParts.has(p.fp)); load = far[far.length - 1] || null; }
    if (!load) throw new EmError(`The feed ${bare(startNets[0])} has no far end to put the second port on. Pass load (REF.PAD).`);
  }

  // ---- the region: the whole board when it is small, else the antenna, the chain and the source with a margin
  const shape = boardShape(doc);
  const outlinePolys = union(shape.outlines.map((ol) => ol.contour));
  const cutouts = union(shape.outlines.flatMap((ol) => ol.cutouts));
  const boardBox = boxOf(outlinePolys.flat().length ? outlinePolys.flat() : rect(doc.bbox || [0, 0, 50, 50]));
  let focus: [number, number, number, number] | null = antennaBox;
  const chainTracks = m.tracks.filter((t) => t.net && chain.has(t.net));
  for (const t of chainTracks) focus = joinBox(focus, [Math.min(t.x1, t.x2), Math.min(t.y1, t.y2), Math.max(t.x1, t.x2), Math.max(t.y1, t.y2)]);
  for (const p of [source, load].filter(Boolean) as Pad[]) focus = joinBox(focus, [p.x - 1, p.y - 1, p.x + 1, p.y + 1]);
  for (const f of parts) for (const p of f.pads) focus = joinBox(focus, [p.x - 0.5, p.y - 0.5, p.x + 0.5, p.y + 0.5]);
  const diag = Math.hypot(boardBox[2] - boardBox[0], boardBox[3] - boardBox[1]);
  // a feed line only needs the copper round it (its fields stay within a few substrate heights); an antenna needs
  // the ground it works against, so the whole board when it is small
  const whole = o.whole_board === true || (o.whole_board !== false && o.margin == null && mode === "antenna" && diag <= Math.max(120, lam * 0.9));
  const margin = o.margin != null ? Math.max(2, o.margin) : mode === "line" ? 5 : Math.max(15, lam / 6);
  let region: [number, number, number, number] = whole ? boardBox : grow(focus!, margin);
  region = [Math.max(region[0], boardBox[0]), Math.max(region[1], boardBox[1]), Math.min(region[2], boardBox[2]), Math.min(region[3], boardBox[3])];
  if (!(region[2] > region[0] && region[3] > region[1])) throw new EmError("The region to simulate is empty (is the feed on the board?).");
  const clip = subtract(intersect(outlinePolys.length ? outlinePolys : [rect(boardBox)], [rect(region)]), cutouts);

  // ---- copper, layer by layer
  const opt: PlotOptions = { plotReference: false, plotValue: false, subtractMaskFromSilk: false }; const log = new PlotLog();
  const stack = stackOf(doc);
  if (stack.assumed) notes.push(`The board has no physical stackup, so the usual one was assumed (${stack.text}). Set it in Board Setup > Physical Stackup (or board.stackup()) for a true answer.`);
  const copper: EmModel["copper"] = []; let points = 0;
  const layerCopper = new Map<string, Pt[][]>();
  for (const layer of m.copper) {
    let have: Pt[][] = [], add: Pt[][] = [];
    const flush = () => { if (add.length) { have = union(have.concat(add)); add = []; } };
    for (const p of plotLayer(m, layer, opt, log)) { const polys = primPolys(p).map(clockwise); if (!polys.length) continue; if (p.clear) { flush(); have = subtract(have, union(polys)); } else add.push(...polys); }
    flush();
    const cut = intersect(have, clip); layerCopper.set(layer, cut);
    const rings = fracture(cut).map((r) => simplify(r, 0.01)).filter((r) => r.length >= 3);
    points += rings.reduce((a, r) => a + r.length, 0);
    if (rings.length) copper.push({ layer, polys: rings.map((r) => r.map((q) => [r3(q[0]), r3(q[1])] as Pt)) });
  }
  if (points > 350000) throw new EmError(`The region holds ${points} copper outline points, too many to mesh. Simulate a smaller region (margin, in mm round the antenna and feed).`);
  // what a port returns its current through: ground pours first, else a supply plane (at RF a plane is a plane)
  const groundOn = new Map<string, Pt[][]>(), planeOn = new Map<string, Pt[][]>();
  const isSupply = (n: string) => /^\/?(\+|V|3V|5V|1V|12V|VCC|VDD|VBAT|VSYS|VBUS)/i.test(n);
  for (const l of m.copper) {
    groundOn.set(l, intersect(union(m.fills.filter((f) => f.layer === l && f.net && isGnd(f.net)).map((f) => f.pts)), clip));
    planeOn.set(l, intersect(union(m.fills.filter((f) => f.layer === l && f.net && isSupply(f.net)).map((f) => f.pts)), clip));
  }
  const inRegion = (x: number, y: number) => x >= region[0] && x <= region[2] && y >= region[1] && y <= region[3];

  // ---- vias and plated holes
  const vias: EmModel["vias"] = [];
  for (const v of m.vias) if (inRegion(v.x, v.y) && v.layers.length >= 2) vias.push({ x: r3(v.x), y: r3(v.y), d: r3(Math.max(v.drill, 0.1)), from: v.layers[0], to: v.layers[v.layers.length - 1] });
  for (const f of m.footprints) for (const p of f.pads) if (p.type === "thru_hole" && p.drill && inRegion(p.x, p.y)) vias.push({ x: r3(p.x), y: r3(p.y), d: r3(Math.min(p.drill.w, p.drill.h)), from: m.copper[0], to: m.copper[m.copper.length - 1] });

  const zOf = new Map(stack.layers.map((l) => [l.name, l.z]));
  const fine: EmModel["fine"] = []; const lines = { x: [] as number[], y: [] as number[] };
  if (antennaBox) fine.push(grow(antennaBox, 1));
  for (const t of chainTracks) {
    fine.push(grow([Math.min(t.x1, t.x2), Math.min(t.y1, t.y2), Math.max(t.x1, t.x2), Math.max(t.y1, t.y2)], Math.max(1, t.w * 2)));
    if (!t.arc && Math.abs(t.y1 - t.y2) < 1e-6 && Math.abs(t.x2 - t.x1) > 1) lines.y.push(r3(t.y1 - t.w / 2), r3(t.y1 + t.w / 2));
    if (!t.arc && Math.abs(t.x1 - t.x2) < 1e-6 && Math.abs(t.y2 - t.y1) > 1) lines.x.push(r3(t.x1 - t.w / 2), r3(t.x1 + t.w / 2));
    // a coplanar feed: the gap to the pour beside it gets mesh lines at both its edges, or a mesh coarser than the
    // gap fills it with copper and shorts the feed to ground
    const horiz = Math.abs(t.y1 - t.y2) < 1e-6, vert = Math.abs(t.x1 - t.x2) < 1e-6;
    if (!t.arc && (horiz || vert)) {
      const cu = layerCopper.get(t.layer) || [];
      for (const f of [0.25, 0.5, 0.75]) {
        const mx = t.x1 + (t.x2 - t.x1) * f, my = t.y1 + (t.y2 - t.y1) * f;
        for (const sg of [-1, 1]) {
          const e = (horiz ? my : mx) + sg * t.w / 2;
          let d = 0.01; while (d < 2 && !insideSet(cu, horiz ? mx : e + sg * d, horiz ? e + sg * d : my)) d += 0.01;
          if (d > 0.015 && d < 2) (horiz ? lines.y : lines.x).push(r3(e + sg * d));
        }
      }
    } else {
      // on a slant (or an arc) no mesh line follows the gap: the cells round it must be smaller than the gap
      const cu = layerCopper.get(t.layer) || []; const len = Math.hypot(t.x2 - t.x1, t.y2 - t.y1) || 1;
      const nx = -(t.y2 - t.y1) / len, ny = (t.x2 - t.x1) / len; let gap = Infinity;
      for (const f of [0.2, 0.4, 0.6, 0.8]) {
        const mx = t.x1 + (t.x2 - t.x1) * f, my = t.y1 + (t.y2 - t.y1) * f;
        for (const sg of [-1, 1]) {
          const ex = mx + sg * nx * (t.w / 2 + (t.arc ? 0.03 : 0)), ey = my + sg * ny * (t.w / 2 + (t.arc ? 0.03 : 0));
          let d = 0.01; while (d < 1 && !insideSet(cu, ex + sg * nx * d, ey + sg * ny * d)) d += 0.01;
          if (d > 0.015 && d < 1) gap = Math.min(gap, d);
        }
      }
      if (gap < 1) {
        const b = grow([Math.min(t.x1, t.x2), Math.min(t.y1, t.y2), Math.max(t.x1, t.x2), Math.max(t.y1, t.y2)], t.w / 2 + gap + 0.1);
        fine.push([b[0], b[1], b[2], b[3], Math.max(0.03, gap / 1.6)]);
      }
    }
  }

  // ---- a port at a pad: down (or up) to the nearest ground under it, else across to the ground beside it
  const z0 = o.z0 && o.z0 > 0 ? o.z0 : 50;
  const portAt = (pad: Pad, n: number, excite: boolean): EmModel["ports"][number] => {
    const layer = padLayer(pad, m); const z = zOf.get(layer);
    if (z == null) throw new EmError(`${padName(pad)} is on ${layer}, which is not in the stackup.`);
    const order = layer === "B.Cu" ? m.copper.slice().reverse() : m.copper; const from = order.indexOf(layer);
    // the direction the feed leaves the pad: the port spans across it, as wide as the track (or the pad)
    const t = chainTracks.find((q) => Math.hypot(q.x1 - pad.x, q.y1 - pad.y) < 1.5 || Math.hypot(q.x2 - pad.x, q.y2 - pad.y) < 1.5);
    const away = t ? (Math.hypot(t.x1 - pad.x, t.y1 - pad.y) < Math.hypot(t.x2 - pad.x, t.y2 - pad.y) ? [t.x2 - t.x1, t.y2 - t.y1] : [t.x1 - t.x2, t.y1 - t.y2]) : [1, 0];
    const alongX = Math.abs(away[0]) >= Math.abs(away[1]);
    const pp = padPolys(pad, layer, m).flat(); const pb = pp.length ? boxOf(pp) : [pad.x - 0.2, pad.y - 0.2, pad.x + 0.2, pad.y + 0.2];
    const across = Math.min(t ? t.w : Infinity, alongX ? pb[3] - pb[1] : pb[2] - pb[0]);
    const half = Math.max(0.05, across / 2);
    // a through-hole pad's own copper on the far layers is its barrel, not a return: skip the layers the pad is on
    const under = (planes: Map<string, Pt[][]>) => { for (let i = from + 1; i < order.length; i++) if (!pad.layers.has(order[i]) && insideSet(planes.get(order[i]) || [], pad.x, pad.y)) return i; return -1; };
    // the nearest copper under the pad is what the feed works against: a port reaching past it to a ground further
    // down would be shorted by it (a plane between is a conductor across the port)
    const ref = under(layerCopper);
    const isGround = ref >= 0 && insideSet(groundOn.get(order[ref]) || [], pad.x, pad.y);
    const supply = ref >= 0 && !isGround ? ref : -1;
    if (supply >= 0) notes.push(`${padName(pad)}'s port returns through the copper on ${order[ref]} under it, ${insideSet(planeOn.get(order[ref]) || [], pad.x, pad.y) ? "a supply plane (at RF a well decoupled plane is a return like ground)" : "which is not ground: the feed sees that net as its reference, so put ground under an RF pad"}.`);
    if (ref >= 0) {
      const zr = zOf.get(order[ref])!;
      const a: [number, number, number] = alongX ? [r3(pad.x), r3(pad.y - half), zr] : [r3(pad.x - half), r3(pad.y), zr];
      const b: [number, number, number] = alongX ? [r3(pad.x), r3(pad.y + half), z] : [r3(pad.x + half), r3(pad.y), z];
      return { n, R: z0, excite, dir: "z", start: a, stop: b, label: `${padName(pad)} on ${layer} to ${supply >= 0 ? "the plane" : "ground"} on ${order[ref]}` };
    }
    // no plane under it (an antenna's keep-out): the port moves back along the feed to where ground starts under
    // it, so the line is checked as far as it is a line; the stub left past the port is the antenna's to radiate
    {
      const lower = (x: number, y: number): number => { for (let i = from + 1; i < order.length; i++) if (insideSet(groundOn.get(order[i]) || [], x, y)) return i; return -1; };
      let at: { x: number; y: number; t: (typeof chainTracks)[number]; i: number; d: number } | null = null;
      for (const q of chainTracks.filter((q) => !q.arc && q.layer === layer)) {
        const near = Math.hypot(q.x1 - pad.x, q.y1 - pad.y) <= Math.hypot(q.x2 - pad.x, q.y2 - pad.y);
        const [sx, sy, ex, ey] = near ? [q.x1, q.y1, q.x2, q.y2] : [q.x2, q.y2, q.x1, q.y1];
        const len = Math.hypot(ex - sx, ey - sy);
        for (let k = 0; k <= len; k += 0.05) {
          const x = sx + (ex - sx) * k / len, y = sy + (ey - sy) * k / len, i = lower(x, y), d = Math.hypot(x - pad.x, y - pad.y);
          if (i >= 0) { if (!at || d < at.d) at = { x, y, t: q, i, d }; break; }
        }
      }
      if (at && at.d < 15) {
        const ax = Math.abs(at.t.x2 - at.t.x1) >= Math.abs(at.t.y2 - at.t.y1); const h = Math.max(0.05, at.t.w / 2);
        const zr = zOf.get(order[at.i])!;
        const px = r3(at.x + (ax ? 0.05 : 0) * Math.sign(at.t.x2 - at.t.x1)), py = r3(at.y);
        const a: [number, number, number] = ax ? [px, r3(py - h), zr] : [px - h, py, zr].map(r3) as [number, number, number];
        const b: [number, number, number] = ax ? [px, r3(py + h), z] : [r3(px + h), py, z];
        notes.push(`No ground lies under ${padName(pad)}, so its port sits ${r3(at.d)} mm from it on the feed, where ground starts under the track; the feed past it is left to the antenna.`);
        return { n, R: z0, excite, dir: "z", start: a, stop: b, label: `the feed ${r3(at.d)} mm from ${padName(pad)}, to ground on ${order[at.i]}` };
      }
    }
    // else across the gap to the ground pour beside the pad on its own layer, on a path clear of other copper
    const g = groundOn.get(layer) || []; const own = layerCopper.get(layer) || [];
    let best: { d: number; ax: "x" | "y"; s: number } | null = null;
    for (const [dx, dy, ax] of [[1, 0, "x"], [-1, 0, "x"], [0, 1, "y"], [0, -1, "y"]] as [number, number, "x" | "y"][]) {
      const edge = dx > 0 ? pb[2] : dx < 0 ? pb[0] : dy > 0 ? pb[3] : pb[1];
      for (let d = 0.05; d < 3; d += 0.05) { const x = dx ? edge + dx * d : pad.x, y = dy ? edge + dy * d : pad.y; if (insideSet(g, x, y)) { if (!best || d < best.d) best = { d, ax, s: dx || dy }; break; } if (d > 0.1 && insideSet(own, x, y)) break; }
    }
    if (best) {
      const edge = best.ax === "x" ? (best.s > 0 ? pb[2] : pb[0]) : (best.s > 0 ? pb[3] : pb[1]);
      const a: [number, number, number] = best.ax === "x" ? [r3(edge), r3(pad.y), z] : [r3(pad.x), r3(edge), z];
      const b: [number, number, number] = best.ax === "x" ? [r3(edge + best.s * best.d), r3(pad.y), z] : [r3(pad.x), r3(edge + best.s * best.d), z];
      notes.push(`No ground plane lies under ${padName(pad)}, so its port runs across the ${r3(best.d)} mm gap to the ground pour beside it.`);
      return { n, R: z0, excite, dir: best.ax, start: a, stop: b, label: `${padName(pad)} to the ground beside it on ${layer}` };
    }
    throw new EmError(`There is no ground under or beside ${padName(pad)} (on any layer below it, or within 3 mm on ${layer}) to return the port's current. Pour ground there first (board.finish() does).`);
  };
  const ports = [portAt(source, 1, true)];
  if (mode === "line" && load) ports.push(portAt(load, 2, false));
  // the pads the feed meets (the source, the load, the parts on the chain): mesh lines at their edges and at the
  // edges of the gaps round them, or a mesh coarser than a gap joins a pad to the ground pad or pour beside it
  const loadOnPad = ports.length > 1 && !ports[1].label.startsWith("the feed");   // a port moved onto the feed leaves the pad to the antenna
  for (const pad of [source, loadOnPad ? load : null, ...parts.flatMap((f) => f.pads)].filter(Boolean) as Pad[]) {
    const layer = padLayer(pad, m); const pp = padPolys(pad, layer, m).flat(); if (!pp.length) continue;
    const pb = boxOf(pp); const cu = layerCopper.get(layer) || [];
    lines.x.push(r3(pb[0]), r3(pb[2])); lines.y.push(r3(pb[1]), r3(pb[3]));
    // a gap on a slant (a rotated part, a pour edge at an angle): only cells smaller than the gap keep it open
    let gap = Infinity;
    for (const ring of padPolys(pad, layer, m)) for (let i = 0; i < ring.length; i++) {
      const [x1, y1] = ring[i], [x2, y2] = ring[(i + 1) % ring.length]; const len = Math.hypot(x2 - x1, y2 - y1); if (len < 1e-6) continue;
      const cx = (pb[0] + pb[2]) / 2, cy = (pb[1] + pb[3]) / 2;
      for (let k = 0.5; k * 0.05 < len; k++) {
        const x = x1 + (x2 - x1) * k * 0.05 / len, y = y1 + (y2 - y1) * k * 0.05 / len;
        let nx = -(y2 - y1) / len, ny = (x2 - x1) / len; if (nx * (x - cx) + ny * (y - cy) < 0) { nx = -nx; ny = -ny; }
        if (insideSet(cu, x + nx * 0.015, y + ny * 0.015)) continue;      // the track leaves here, or a pour touches
        let d = 0.02; while (d < 0.6 && !insideSet(cu, x + nx * d, y + ny * d)) d += 0.01;
        if (d < 0.6) gap = Math.min(gap, d);
      }
    }
    if (gap < 0.6) fine.push([pb[0] - 0.6, pb[1] - 0.6, pb[2] + 0.6, pb[3] + 0.6, Math.max(0.03, gap / 1.6)]);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const edge = dx > 0 ? pb[2] : dx < 0 ? pb[0] : dy > 0 ? pb[3] : pb[1];
      for (let d = 0.01; d < 1.5; d += 0.01) {
        const x = dx ? edge + dx * d : pad.x, y = dy ? edge + dy * d : pad.y;
        if (insideSet(cu, x, y)) { if (d > 0.015) (dx ? lines.x : lines.y).push(r3(edge + (dx || dy) * d)); break; }
      }
    }
  }

  // the antenna's own gaps (its shorting leg to the ground pour, its arms to each other): a mesh coarser than a gap
  // joins what is apart (an inverted-F whose leg is 0.3 mm short of ground resonates as another antenna)
  for (const { layer, rings } of antennaRings) {
    const cu = layerCopper.get(layer) || []; let gap = Infinity;
    for (const ring of rings) for (let i = 0; i < ring.length; i++) {
      const [x1, y1] = ring[i], [x2, y2] = ring[(i + 1) % ring.length]; const len = Math.hypot(x2 - x1, y2 - y1); if (len < 1e-6) continue;
      for (let k = 0.5; k * 0.1 < len; k++) {
        const x = x1 + (x2 - x1) * k * 0.1 / len, y = y1 + (y2 - y1) * k * 0.1 / len;
        for (const sg of [-1, 1]) {
          const nx = -sg * (y2 - y1) / len, ny = sg * (x2 - x1) / len;
          if (insideSet(cu, x + nx * 0.015, y + ny * 0.015)) continue;
          let d = 0.02; while (d < 0.6 && !insideSet(cu, x + nx * d, y + ny * d)) d += 0.01;
          if (d < 0.6) gap = Math.min(gap, d);
        }
      }
    }
    if (gap < 0.6 && antennaBox) fine.push([antennaBox[0] - 1, antennaBox[1] - 1, antennaBox[2] + 1, antennaBox[3] + 1, Math.max(0.03, gap / 1.6)]);
  }

  // ---- the chain's two-pin parts as lumped elements between their pads
  const lumped: EmModel["lumped"] = []; const partNames: string[] = [];
  for (const f of parts) {
    const pads = f.pads.filter((p) => p.number !== ""); if (pads.length !== 2) continue;
    const kindOf = (/^C/i.test(f.ref) ? "C" : /^L/i.test(f.ref) ? "L" : "R") as "R" | "C" | "L";
    const layer = padLayer(pads[0], m); const z = zOf.get(layer)!;
    const [p, q] = pads; const dx = q.x - p.x, dy = q.y - p.y; const alongX = Math.abs(dx) >= Math.abs(dy);
    const bp = boxOf(padPolys(p, layer, m).flat()), bq = boxOf(padPolys(q, layer, m).flat());
    const inner = alongX ? (dx > 0 ? [bp[2], bq[0]] : [bq[2], bp[0]]) : (dy > 0 ? [bp[3], bq[1]] : [bq[3], bp[1]]);
    const w = Math.min(alongX ? bp[3] - bp[1] : bp[2] - bp[0], alongX ? bq[3] - bq[1] : bq[2] - bq[0]) / 2;
    const cx = (p.x + q.x) / 2, cy = (p.y + q.y) / 2;
    const lo = Math.min(inner[0], inner[1]), hi = Math.max(inner[0], inner[1]);
    const a: [number, number, number] = alongX ? [r3(lo), r3(cy - w), z] : [r3(cx - w), r3(lo), z];
    const b: [number, number, number] = alongX ? [r3(hi), r3(cy + w), z] : [r3(cx + w), r3(hi), z];
    if (/^(FB)/i.test(f.ref)) { notes.push(`${f.ref} (a ferrite bead) is left open: its impedance at RF is not in its value.`); continue; }
    if (f.dnp) { partNames.push(`${f.ref} not fitted (open)`); continue; }
    const v = /^(JP|SJ|NT)/i.test(f.ref) ? 0 : parseValue(f.value, kindOf);
    if (v === null) { notes.push(`${f.ref}'s value "${f.value}" could not be read, so it is left open.`); partNames.push(`${f.ref} open`); continue; }
    if (kindOf === "R" && v < 0.5) { lumped.push({ ref: f.ref, dir: alongX ? "x" : "y", start: a, stop: b, short: true, value: f.value }); partNames.push(`${f.ref} ${f.value} (link)`); continue; }
    lumped.push({ ref: f.ref, dir: alongX ? "x" : "y", start: a, stop: b, [kindOf]: v, value: f.value });
    partNames.push(`${f.ref} ${f.value}`);
  }

  const circuit = mode === "line" ? feedCircuit() : null;
  function feedCircuit(): FeedCircuit | null {
    // walk the feed from the source pad: tracks end to end, vias, series parts; shunt parts where they touch it;
    // stop at the second port (or the load pad)
    const cn: string[] = []; const els: FeedElement[] = [];
    const port2 = ports[1]; const stopAt = port2 ? [(port2.start[0] + port2.stop[0]) / 2, (port2.start[1] + port2.stop[1]) / 2] : null;
    const near = (ax: number, ay: number, bx: number, by: number, tol: number) => Math.hypot(ax - bx, ay - by) <= tol;
    const padTol = (pd: Pad) => { const b = boxOf(padPolys(pd, padLayer(pd, m), m).flat()); return Math.max(0.1, Math.hypot(b[2] - b[0], b[3] - b[1]) / 2 + 0.02); };
    const used = new Set<object>(); const usedParts = new Set<Footprint>();
    const dielBelow = (layer: string) => { const z = zOf.get(layer)!; return stack.diel.filter((d) => d.z1 <= z + 1e-6).sort((a, b) => b.z1 - a.z1); };
    const section = (t: (typeof chainTracks)[number]): { sec: FeedSection | null; er: number; tand: number; h: number; note?: string } => {
      const mx = (t.x1 + t.x2) / 2, my = (t.y1 + t.y2) / 2; const ds = dielBelow(t.layer);
      const order = m.copper.slice(m.copper.indexOf(t.layer) + 1);
      if (m.copper.indexOf(t.layer) !== 0) return { sec: null, er: ds[0] ? ds[0].er : 4.5, tand: ds[0] ? ds[0].tand : 0.02, h: ds[0] ? ds[0].z1 - ds[0].z0 : 0.2, note: `a track on ${t.layer} is taken as a microstrip over the next layer (closed form)` };
      let ref = -1; for (let i = 0; i < order.length; i++) if (insideSet(layerCopper.get(order[i]) || [], mx, my)) { ref = i; break; }
      if (ref < 0) return { sec: null, er: 4.5, tand: 0.02, h: 0, note: "no copper under the track" };
      const len = Math.hypot(t.x2 - t.x1, t.y2 - t.y1) || 1; const nx = -(t.y2 - t.y1) / len, ny = (t.x2 - t.x1) / len;
      const probe = (cu: Pt[][], from: number, max: number) => { let best = Infinity; for (const f of [0.3, 0.5, 0.7]) { const px = t.x1 + (t.x2 - t.x1) * f, py = t.y1 + (t.y2 - t.y1) * f; for (const sg of [-1, 1]) { let d = 0.01; while (d < max && !insideSet(cu, px + sg * nx * (from + d), py + sg * ny * (from + d))) d += 0.01; best = Math.min(best, d); } } return best; };
      const gap = probe(layerCopper.get(t.layer) || [], t.w / 2, 1.5);
      let voidHalf = 0; for (let i = 0; i < ref; i++) voidHalf = Math.max(voidHalf, probe(layerCopper.get(order[i]) || [], 0, 3));
      const d = ds.slice(0, ref + 1).map((q) => ({ th: q.z1 - q.z0, er: q.er }));
      const h = d.reduce((a, q) => a + q.th, 0); const er = d.reduce((a, q) => a + q.th * q.er, 0) / (h || 1);
      const tand = ds.slice(0, ref + 1).reduce((a, q) => a + (q.z1 - q.z0) * q.tand, 0) / (h || 1);
      return { sec: { w: t.w, t: 0.035, gap: gap < 1.5 ? gap : 0, dielectrics: d, voidHalf: ref > 0 ? voidHalf : 0, reference: ref }, er, tand, h };
    };
    const viaL = (h: number, d: number) => 0.2 * h * (Math.log((4 * h) / Math.max(d, 0.05)) + 1) * 1e-9;   // nH -> H, h and d in mm
    let net = source!.net; let x = source!.x, y = source!.y, tol = padTol(source!), layer = padLayer(source!, m); cn.push(net);
    const shuntsAt = (px: number, py: number) => {
      for (const f of parts) {
        if (usedParts.has(f)) continue; const pads = f.pads.filter((q) => q.number !== ""); if (pads.length !== 2) continue;
        const on = pads.find((q) => q.net === net && near(q.x, q.y, px, py, padTol(q) + 0.3)); const other = pads.find((q) => q !== on);
        if (on && other && isGnd(other.net)) { usedParts.add(f); els.push(partEl(f, "shunt")); }
      }
    };
    const partEl = (f: Footprint, kind: "series" | "shunt"): FeedElement => {
      const k = (/^C/i.test(f.ref) ? "C" : /^L/i.test(f.ref) ? "L" : "R") as "R" | "C" | "L";
      if (f.dnp || /^FB/i.test(f.ref)) return { kind, ref: f.ref, open: true };
      const v = /^(JP|SJ|NT)/i.test(f.ref) ? 0 : parseValue(f.value, k);
      if (v === null) return { kind, ref: f.ref, open: true };
      if (k === "R" && v < 0.5) return { kind, ref: f.ref, short: true };
      return { kind, ref: f.ref, [k]: v };
    };
    for (let guard = 0; guard < 400; guard++) {
      shuntsAt(x, y);
      if (stopAt && near(x, y, stopAt[0], stopAt[1], 0.06)) return done();
      // a track leaving here
      const t = chainTracks.find((q) => !used.has(q) && q.net === net && q.layer === layer && (near(q.x1, q.y1, x, y, tol) || near(q.x2, q.y2, x, y, tol)));
      if (t) {
        used.add(t); const fwd = near(t.x1, t.y1, x, y, tol); const [ex, ey] = fwd ? [t.x2, t.y2] : [t.x1, t.y1]; const [sx, sy] = fwd ? [t.x1, t.y1] : [t.x2, t.y2];
        // an arc's sweep runs from a0 to a1 the way it is drawn (acw: towards smaller angles)
        let len = t.arc ? t.arc.r * ((((t.arc.acw ? t.arc.a0 - t.arc.a1 : t.arc.a1 - t.arc.a0) + 4 * Math.PI) % (2 * Math.PI)) || 2 * Math.PI) : Math.hypot(ex - sx, ey - sy);
        // the second port on this track: the line ends there
        let end: [number, number] = [ex, ey]; let stop = false;
        if (stopAt && !t.arc) { const L = Math.hypot(ex - sx, ey - sy) || 1; const u = ((stopAt[0] - sx) * (ex - sx) + (stopAt[1] - sy) * (ey - sy)) / (L * L); const qx = sx + (ex - sx) * u, qy = sy + (ey - sy) * u;
          if (u >= -0.01 && u <= 1.01 && Math.hypot(qx - stopAt[0], qy - stopAt[1]) < 0.05) { len = Math.max(0, u) * L; end = [qx, qy]; stop = true; } }
        const sc = section(t); if (len > 1e-4) els.push({ kind: "line", len, w: t.w, layer: t.layer, section: sc.sec, er: sc.er, tand: sc.tand, h: sc.h, note: sc.note });
        x = end[0]; y = end[1]; tol = Math.max(0.02, t.w / 2);
        if (stop) return done();
        continue;
      }
      // a via here: change layer
      const v = m.vias.find((q) => q.net === net && near(q.x, q.y, x, y, Math.max(tol, q.size / 2)) && !used.has(q));
      if (v) {
        used.add(v); const next = chainTracks.find((q) => !used.has(q) && q.net === net && q.layer !== layer && (near(q.x1, q.y1, v.x, v.y, v.size / 2 + 0.02) || near(q.x2, q.y2, v.x, v.y, v.size / 2 + 0.02)));
        if (next) { const h = Math.abs((zOf.get(layer) ?? 0) - (zOf.get(next.layer) ?? 0)); els.push({ kind: "via", L: viaL(h, v.drill), at: `${layer} to ${next.layer}` }); layer = next.layer; x = v.x; y = v.y; tol = v.size / 2 + 0.02; continue; }
      }
      // a pad here: the load, or a series part to jump across
      if (load && load.net === net && near(load.x, load.y, x, y, padTol(load))) return done();
      const sp = parts.find((f) => !usedParts.has(f) && f.pads.some((q) => q.net === net && near(q.x, q.y, x, y, padTol(q) + 0.05)) && f.pads.filter((q) => q.number !== "").length === 2 && f.pads.every((q) => q.number === "" || live(q.net)));
      if (sp) {
        usedParts.add(sp); const a = sp.pads.find((q) => q.net === net)!, b = sp.pads.find((q) => q !== a && q.number !== "")!;
        els.push(partEl(sp, "series")); net = b.net; x = b.x; y = b.y; tol = padTol(b); layer = padLayer(b, m); cn.push(net); continue;
      }
      return null;   // the feed does not continue where it was followed
    }
    return null;
    function done(): FeedCircuit {
      // the feed past a port moved off the antenna pad belongs to the antenna, not to a branch
      const past = stopAt && load ? Math.hypot(stopAt[0] - load.x, stopAt[1] - load.y) + 0.3 : -1;
      const left = chainTracks.filter((q) => !used.has(q) && cn.includes(q.net || "") && !(load && Math.min(Math.hypot(q.x1 - load.x, q.y1 - load.y), Math.hypot(q.x2 - load.x, q.y2 - load.y)) < past));
      const cnotes: string[] = [];
      if (left.some((q) => !stopAt || Math.min(Math.hypot(q.x1 - stopAt[0], q.y1 - stopAt[1]), Math.hypot(q.x2 - stopAt[0], q.y2 - stopAt[1])) > 0.1)) cnotes.push("Copper on the feed's nets off the path from port to port (a branch or a stub) is not in the line model; the 3D solve includes it.");
      return { elements: els, z0, ends: [ports[0].label, ports[1] ? ports[1].label : "the load"], notes: cnotes };
    }
  }

  const fmin = o.fmin && o.fmin > 0 ? o.fmin : band[0] * 0.6, fmax = o.fmax && o.fmax > fmin ? o.fmax : band[1] * 1.4;
  const outline = fracture(clip).map((r) => simplify(r, 0.01).map((q) => [r3(q[0]), r3(q[1])] as Pt));
  const model: EmModel = {
    version: 1, title: antenna ? `${antenna.ref} fed from ${padName(source)}` : `${bare(startNets[0])} from ${padName(source)}${load ? ` to ${padName(load)}` : ""}`,
    mode, quality: o.quality || "normal", fmin, fmax, band, z0, farfield: o.farfield !== false && mode === "antenna", points: 401,
    region: region.map(r3) as [number, number, number, number], air: mode === "line" && !whole ? 5 : undefined, end_db: mode === "line" && o.quality !== "fine" ? 30 : undefined, outline, layers: stack.layers, dielectrics: stack.diel, copper, vias, ports, lumped,
    fine: fine.map((b) => b.map(r3) as EmModel["fine"][number]), lines,
  };
  if (!o.band) notes.push(`The band is ${(band[0] / 1e9).toFixed(3)} to ${(band[1] / 1e9).toFixed(3)} GHz, from ${why}.`);
  return { model, circuit, notes, what: {
    mode, antenna: antenna?.ref, antenna_kind: kind, source: padName(source), load: load ? padName(load) : undefined, chain_nets: Array.from(chain).map(bare), parts: partNames,
    band_ghz: [band[0] / 1e9, band[1] / 1e9], region_mm: [r3(region[2] - region[0]), r3(region[3] - region[1])], whole_board: whole, layers: copper.map((c) => c.layer), points, stackup: stack.text } };
}
