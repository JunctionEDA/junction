// web/domains/pcb/sim/si-check — signal integrity checks on a laid-out board, for its fast nets:
//
//   reference plane   every track is walked in short steps; at each step the copper above and below it is looked up
//                     layer by layer through the stackup (si-check reads the zone fills, so pour the board first).  The
//                     nearest pour is the track's return path.  The step is solid when that pour is on the next copper
//                     layer and covers a band of `margin` dielectric heights either side of the track's edges (about
//                     95 % of a microstrip's return current flows within 3 h of its centre line: Johnson and Graham,
//                     High-Speed Digital Design, 5.6); near an edge when the band runs off the pour; far when the next
//                     layer has nothing there and the return is a layer further away (the impedance steps up); over a
//                     gap when no pour is under it at all.  A track whose reference changes from one net to another (a
//                     split between GND and 3V3, or between two pours of different supplies) crosses a split: its return
//                     current has to jump the gap, through a stitching capacitor between the two nets if one stands
//                     within `return_via_mm`, else through whatever it finds.
//   return vias       where a fast net changes layer and its reference changes with it, the return current changes too:
//                     to another plane of the same net through a via of that net (a ground via beside the signal via),
//                     or to another net's plane through a capacitor between the two.  Within `return_via_mm` (TI
//                     SPRAAR7: 200 mil; closer is better).
//   via stubs         the length of barrel past the last layer a signal via is joined on, from the stackup, less what a
//                     backdrill already takes away.  A stub is a quarter-wave resonator at c / (4 L sqrt(er)); it is
//                     kept under 300 mil per Gb/s of line rate (Bogatin, Signal and Power Integrity Simplified: about
//                     a tenth of the stub's resonance at the Nyquist frequency), the rate taken from the interface
//                     the net belongs to (ai/interfaces.ts), or from `rate_gbps`.  A stub that is too long gets a
//                     backdrill planned for it: from the stub's side, cutting up to the layer before the one in use,
//                     the drill `backdrill_oversize` larger than the hole, its depth as KiCad writes it
//                     (BOARD_STACKUP::GetDrillDepth), and what stub is left: `backdrill_residual_mm` (0.2 mm,
//                     the fab's depth tolerance) short of the layer it must not cut.  board.backdrill() / the set_backdrill
//                     edit sets it on the via, and the drill files carry it (fab/drill.ts).
//   antennas          an antenna radiates into the space round it, so the copper of its own pads and every keep-out
//                     that clears pours under it are not walked: no plane belongs there.  A plane voided on purpose
//                     under a track (a keep-out on the layers between it and a deeper plane, as under a 50 ohm feed
//                     made wide enough to hit its impedance) makes that deeper plane the reference, checked as any
//                     other; an RF feed is also checked for a ground via fence down both sides (rf.fence).
import type { FabContext } from "../fab";
import { boardHeader } from "../canvas/board-setup";
import { boardModel, type BoardModel, type Node, type Via } from "../fab/model";
import { LINE_RATE_GBPS, pairInterface } from "../ai/interfaces";
import { isSupply, netKind, pairName } from "../router/netkind";
import { usualImpedance } from "../router/impedance";
import {
  type NetCopper, backdrillsOf, bare, barrel, between, boardStack, drillDepth, fillIndexes, isGround, joinedLayers, netCopper,
  r2, r3, trackAt, trackLength, viaNodeOf, keepouts, inKeepout, antennaAreas,
} from "./integrity-base";

export interface SiOptions {
  /** the nets to check (default: the board's fast nets: RF feeds, differential pairs, clocks, controlled impedance,
   *  and the lines of a known fast interface) */
  nets?: string[];
  /** "all": every signal net with tracks */
  scope?: "fast" | "all";
  /** the band each side of a track that must lie over the pour, in dielectric heights (3) */
  margin?: number;
  /** sample step along the tracks, mm (0.1) */
  step?: number;
  /** a return via or stitching capacitor must be within this, mm (5.08: TI SPRAAR7's 200 mil) */
  return_via_mm?: number;
  /** line rate in Gb/s for every checked net (default: by interface), or per net */
  rate_gbps?: number;
  rates?: Record<string, number>;
  /** the longest via stub allowed, mm, whatever the rate */
  max_stub_mm?: number;
  /** backdrill diameter over the finished hole, mm (0.2: the usual 8 mil) */
  backdrill_oversize?: number;
  /** the stub a backdrill leaves past the layer it must not cut, mm: the fab's depth tolerance (0.2) */
  backdrill_residual_mm?: number;
  /** a void under a track up to this long is a via's antipad in the plane (perforation), not a gap, mm (0.6) */
  perforation_mm?: number;
}

export type SiRule = "plane.gap" | "plane.split" | "plane.edge" | "plane.far" | "plane.none" | "plane.perforated" | "return.via" | "return.cap" | "via.stub" | "rf.fence" | "zones.unfilled";
export interface SiFinding {
  rule: SiRule; level: "error" | "warning" | "note"; net: string; text: string;
  at?: [number, number]; layer?: string; length_mm?: number;
  /** the reference before and after a split crossing, or the plane a return via has to reach */
  refs?: string[];
}
export interface SiNet {
  net: string; kind: string; interface?: string; rate_gbps?: number; length_mm: number; layers: string[];
  /** mm of the net's tracks over each reference, "In1.Cu GND" */
  reference: Record<string, number>;
  solid_pct: number; gap_mm: number; edge_mm: number; far_mm: number; splits: number; vias: number;
  /** mm inside an antenna's clear area (part of the antenna, not checked) */
  antenna_mm?: number;
  worst_stub_mm?: number; max_stub_mm?: number;
}
export interface SiVia {
  net: string; at: [number, number]; id?: string; joined: string[]; span: [string, string];
  /** stub past the outermost joined layer at each end, mm (after any backdrill) */
  stub_top_mm: number; stub_bottom_mm: number;
  /** the stub's quarter-wave resonance, GHz (the longer stub) */
  resonance_ghz: number | null;
  limit_mm: number | null; backdrilled: boolean; ok: boolean;
}
export interface BackdrillPlan {
  net: string; at: [number, number]; id?: string; key: "backdrill" | "tertiary_drill";
  /** the drilling side and the last layer it cuts (KiCad's (backdrill (layers start end))) */
  start: string; end: string; must_not_cut: string; size: number;
  stub_before_mm: number; stub_after_mm: number; depth_mm: number;
  warning?: string;
}
export interface SiResult {
  ok: boolean; stackup: string; nets: SiNet[]; findings: SiFinding[]; vias: SiVia[]; backdrill: BackdrillPlan[];
  rules: { margin_h: number; return_via_mm: number; step_mm: number; stub_rule: string };
  notes: string[];
}

export class SiError extends Error {}

const modelOf = (ctx: FabContext): BoardModel => boardModel(ctx.doc, typeof ctx.setup === "string" ? ((boardHeader(ctx.setup).setup as Node | null) || null) : (ctx.setup || null), ctx.variant);
const at2 = (x: number, y: number): [number, number] => [r2(x), r2(y)];
const where = (p: [number, number] | undefined): string => (p ? `(${p[0]}, ${p[1]})` : "");
const C_MM_NS = 299.792458;
const USB_SLOW = /CC\d|SBU|VBUS|_ID$|PWR|_EN|FLT|OC|DET|VCONN|_SEL/;
/** a ground via this close on each side of an RF track fences it (a twentieth of a wavelength at 2.4 GHz in FR-4 is about 3 mm) */
const FENCE_REACH = 2.5;

/** The interface a net belongs to and its line rate; a single-ended net of a bus by its prefix. */
export function rateOf(net: string, o: SiOptions): { iface: string; rate: number | null } {
  const b = bare(net);
  if (o.rates && typeof o.rates[b] === "number") return { iface: pairInterface(b), rate: o.rates[b] };
  if (o.rates && typeof o.rates[net] === "number") return { iface: pairInterface(b), rate: o.rates[net] };
  let iface = pairInterface(b);
  { const u = b.toUpperCase();
    // a hub's port pairs (U1D+, 3D-, D+) are USB; its CC, SBU, VBUS and enable lines are not
    if (!iface && /(^|[^A-Z])D[+-]$|\dD[+-]$|_D[PNM]$/.test(u)) iface = "usb2";
    if (iface === "usb2" && USB_SLOW.test(u)) iface = ""; }
  if (!iface) { const u = b.toUpperCase(); if (/^(E?MMC)/.test(u)) iface = "emmc"; else if (/^(U?SD(IO)?\d*|TF)[_.]/.test(u)) iface = "sd"; else if (/QSPI|OSPI|QIO|FLASH_?(IO|D)\d/.test(u)) iface = "qspi"; else if (/^(DDR\d?|DQ\d|DQS|DM\d|MA\d|BA\d|RAS|CAS|ODT|CKE)/.test(u)) iface = "ddr3"; }
  if (typeof o.rate_gbps === "number" && o.rate_gbps > 0) return { iface, rate: o.rate_gbps };
  return { iface, rate: iface && LINE_RATE_GBPS[iface] !== undefined ? LINE_RATE_GBPS[iface] : null };
}

/** The nets the checks look at by default. */
export function fastNets(m: BoardModel, nc: NetCopper, o: SiOptions): string[] {
  const out: string[] = [];
  for (const net of nc.tracks.keys()) {
    if (!net || /^\/?unconnected-/i.test(net) || isSupply(net) || isGround(net)) continue;
    if (o.scope === "all") { out.push(net); continue; }
    const kind = netKind(net); const paired = !!pairName(net);
    if (kind === "rf" || kind === "fast" || usualImpedance(net, paired) > 0 || rateOf(net, o).iface) out.push(net);
  }
  return out.sort();
}

interface Ref { layer: string; net: string; h: number; adjacent: boolean }
type State = "solid" | "edge" | "far" | "gap" | "skip";

export function siCheck(ctx: FabContext, o: SiOptions = {}): SiResult {
  return siCheckModel(modelOf(ctx), o);
}

export function siCheckModel(m: BoardModel, o: SiOptions = {}): SiResult {
  const stack = boardStack(m); const nc = netCopper(m); const fills = fillIndexes(m);
  const margin = o.margin && o.margin > 0 ? o.margin : 3, step = o.step && o.step > 0.01 ? o.step : 0.1;
  const reach = o.return_via_mm && o.return_via_mm > 0 ? o.return_via_mm : 5.08, perf = o.perforation_mm && o.perforation_mm > 0 ? o.perforation_mm : 0.6;
  const residual = typeof o.backdrill_residual_mm === "number" && o.backdrill_residual_mm >= 0 ? o.backdrill_residual_mm : 0.2;
  const oversize = typeof o.backdrill_oversize === "number" && o.backdrill_oversize >= 0 ? o.backdrill_oversize : 0.2;
  const notes: string[] = []; const findings: SiFinding[] = [];
  if (stack.assumed) notes.push(`The board has no physical stackup, so the usual one for ${m.copper.length} layers was assumed (${stack.text}). Set it in Board Setup > Physical Stackup (board.stackup()) for true heights and stub lengths.`);
  if (m.unfilledZones) findings.push({ rule: "zones.unfilled", level: "warning", net: "", text: `${m.unfilledZones} zone${m.unfilledZones > 1 ? "s are" : " is"} not filled, so their copper is not counted as a reference plane. Fill the zones (Edit > Fill All Zones, or the fill_zones edit) and run the check again.` });
  const nets = (o.nets && o.nets.length ? o.nets.map((n) => { const hit = Array.from(nc.tracks.keys()).concat(Array.from(nc.vias.keys())).find((k) => k === n || bare(k) === bare(n)); if (!hit) throw new SiError(`There is no routed net ${n} on the board.`); return hit; }) : fastNets(m, nc, o));
  const names = m.copper; const idxOf = new Map(names.map((n, i) => [n, i]));
  const kos = keepouts(m); const inAntenna = antennaAreas(m, kos);
  /** every copper layer between two is voided on purpose (a keep-out of pours) at the point */
  const voidedBetween = (a: string, b: string, x: number, y: number): boolean => {
    const i = idxOf.get(a)!, j = idxOf.get(b)!; const lo = Math.min(i, j), hi = Math.max(i, j); if (hi - lo < 2) return false;
    for (let q = lo + 1; q < hi; q++) if (!kos.some((k) => k.noPour && k.layers.has(names[q]) && inKeepout(k, x, y))) return false;
    return true;
  };
  const gndVias = m.vias.filter((v) => isGround(v.net)).map((v) => [v.x, v.y] as [number, number])
    .concat(m.footprints.flatMap((f) => f.pads.filter((p) => p.type === "thru_hole" && isGround(p.net)).map((p) => [p.x, p.y] as [number, number])));

  // ---- the reference under a point of layer `layer`
  const refAt = (layer: string, x: number, y: number, own: string): { up: Ref | null; down: Ref | null } => {
    const i = idxOf.get(layer); if (i === undefined) return { up: null, down: null };
    const look = (dir: number): Ref | null => {
      for (let j = i + dir; j >= 0 && j < names.length; j += dir) {
        const fi = fills.get(names[j]); const net = fi ? fi.netAt(x, y) : "";
        if (net && net !== own) return { layer: names[j], net, h: between(stack, layer, names[j]).h, adjacent: j === i + dir };
      }
      return null;
    };
    return { up: look(-1), down: look(1) };
  };
  const nearest = (r: { up: Ref | null; down: Ref | null }): Ref | null => (r.up && r.down ? (r.up.h <= r.down.h ? r.up : r.down) : r.up || r.down);
  const capsBetween = (a: string, b: string, x: number, y: number): { ref: string; d: number } | null => {
    let best: { ref: string; d: number } | null = null;
    for (const f of m.footprints) {
      if (!/^C\d/i.test(f.ref)) continue; const ns = new Set(f.pads.map((p) => p.net));
      if (!ns.has(a) || !ns.has(b)) continue; const d = Math.hypot(f.x - x, f.y - y);
      if (!best || d < best.d) best = { ref: f.ref, d };
    }
    return best;
  };
  const viaReach = (net: string, la: string, lb: string, x: number, y: number, self: Via | null): number => {
    let best = Infinity; const ia = idxOf.get(la)!, ib = idxOf.get(lb)!; const lo = Math.min(ia, ib), hi = Math.max(ia, ib);
    for (const v of nc.vias.get(net) || []) { if (v === self) continue; const vi = v.layers.map((l) => idxOf.get(l) ?? -1); if (Math.min(...vi) <= lo && Math.max(...vi) >= hi) best = Math.min(best, Math.hypot(v.x - x, v.y - y)); }
    for (const p of nc.pads.get(net) || []) if (p.type === "thru_hole") best = Math.min(best, Math.hypot(p.x - x, p.y - y));
    return best;
  };

  const report: SiNet[] = []; const viaRows: SiVia[] = []; const plans: BackdrillPlan[] = [];
  for (const net of nets) {
    const tracks = nc.tracks.get(net) || []; const vias = nc.vias.get(net) || [];
    const holes: { x: number; y: number; r: number }[] = vias.map((v) => ({ x: v.x, y: v.y, r: v.size / 2 }));
    for (const p of nc.pads.get(net) || []) if (p.drill && p.type === "thru_hole") holes.push({ x: p.x, y: p.y, r: Math.max(p.base.w, p.base.h) / 2 });
    const { iface, rate } = rateOf(net, o);
    // a gap or edge shorter than a fraction of the edge's length on the board is a lumped bump the edge does not see:
    // the rise time a fifth to a third of the bit (30 ps to 1 ns), about 0.16 mm per ps; an RF feed stays strict
    const rfNet = netKind(net) === "rf";
    const riseMm = (rate ? Math.max(30, Math.min(1000, 0.3 * 1000 / rate)) : 1000) * 0.16;
    const warnMm = rfNet ? perf : Math.max(perf, riseMm / 80), errMm = rfNet ? 1 : Math.max(warnMm * 2, riseMm / 25);
    // inside the footprints the net's pads belong to (their pads and a courtyard's 0.5 mm round them) the track is
    // the pad entry: the pour is cut back round the pads there by their clearance, by design
    const boxes: [number, number, number, number][] = [], rings: [number, number, number][] = [];
    for (const f of m.footprints) {
      if (!f.pads.some((pd) => pd.net === net)) continue;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const pd of f.pads) { const r = Math.max(pd.base.w, pd.base.h) / 2; x0 = Math.min(x0, pd.x - r); y0 = Math.min(y0, pd.y - r); x1 = Math.max(x1, pd.x + r); y1 = Math.max(y1, pd.y + r); }
      // a small part's whole pad field; on a big one (a module, a connector row) only round its pads
      if (Number.isFinite(x0) && Math.hypot(x1 - x0, y1 - y0) <= 12) boxes.push([x0 - 0.5, y0 - 0.5, x1 + 0.5, y1 + 0.5]);
      else for (const pd of f.pads) { const r = Math.max(pd.base.w, pd.base.h) / 2 + 0.5; rings.push([pd.x, pd.y, r]); }
    }
    const inPadEntry = (x: number, y: number): boolean => boxes.some((b) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]) || rings.some((c) => Math.hypot(x - c[0], y - c[1]) <= c[2]);
    let entry = 0, shortGaps = 0, shortLen = 0;
    const refLen: Record<string, number> = {}; let total = 0, solid = 0, gap = 0, edge = 0, far = 0, splits = 0, antenna = 0;
    const rf = netKind(net) === "rf"; let fenceN = 0, unfenced = 0; let unfencedAt: [number, number] | null = null;
    const gaps: { at: [number, number]; len: number; layer: string }[] = []; const edges: { at: [number, number]; len: number; layer: string }[] = [];
    const fars: { at: [number, number]; len: number; layer: string; ref: string }[] = []; let perforations = 0;
    for (const t of tracks) {
      if (!idxOf.has(t.layer)) continue;
      const L = trackLength(t); if (L < 1e-6) continue; total += L;
      const n = Math.max(1, Math.ceil(L / step)); const ds = L / n;
      let run: { state: State; ref: string; len: number; at: [number, number] } | null = null; let lastRef: Ref | null = null; let gapSince: [number, number] | null = null;
      const close = (): void => {
        if (!run) return;
        if (run.state === "gap") { if (run.len <= perf) perforations++; else if (run.len <= warnMm) { shortGaps++; shortLen += run.len; } else gaps.push({ at: run.at, len: run.len, layer: t.layer }); }
        else if (run.state === "edge" && run.len >= Math.max(0.5, warnMm)) edges.push({ at: run.at, len: run.len, layer: t.layer });
        else if (run.state === "far" && run.len >= 0.5) fars.push({ at: run.at, len: run.len, layer: t.layer, ref: run.ref });
        run = null;
      };
      for (let k = 0; k < n; k++) {
        const u = (k + 0.5) / n; const p = trackAt(t, u); const len = ds;
        let state: State; let ref: Ref | null = null;
        if (inAntenna(p.x, p.y)) { antenna += len; continue; }   // part of the antenna: no plane belongs under it
        if (rf) {
          // a ground via within reach on each side of the feed
          fenceN++; const nx = -p.dy, ny = p.dx; let l = false, rt = false;
          for (const [vx, vy] of gndVias) { const dx = vx - p.x, dy = vy - p.y; if (Math.hypot(dx, dy) > FENCE_REACH) continue; const s = dx * nx + dy * ny; if (s > t.w / 2) l = true; else if (s < -t.w / 2) rt = true; if (l && rt) break; }
          if (!l || !rt) { unfenced++; if (!unfencedAt) unfencedAt = at2(p.x, p.y); }
        }
        if (holes.some((hl) => Math.hypot(hl.x - p.x, hl.y - p.y) < hl.r + 0.35 + t.w / 2)) { state = "skip"; entry += len; }   // the plane's antipad round the net's own via
        else if (!rfNet && inPadEntry(p.x, p.y)) { state = "skip"; entry += len; }
        else {
          const r = refAt(t.layer, p.x, p.y, net); ref = nearest(r);
          let adj = [r.up, r.down].filter((q): q is Ref => !!q && q.adjacent);
          // the layers between voided on purpose: the deeper plane is the reference by design
          let coplanar = false;
          if (ref && !adj.length && voidedBetween(t.layer, ref.layer, p.x, p.y)) {
            adj = [ref];
            // a grounded coplanar line: its return runs mostly in the ground beside it on its own layer, so ground
            // there on both sides within a millimetre makes it solid (the deep plane is under it, as found)
            const own = fills.get(t.layer); const nx = -p.dy, ny = p.dx; const R = ref;
            const beside = (sg: number): boolean => { for (let d = 0.05; d <= 1; d += 0.05) { const q = own ? own.netAt(p.x + sg * nx * (t.w / 2 + d), p.y + sg * ny * (t.w / 2 + d)) : ""; if (q) return q === R.net || isGround(q); } return false; };
            coplanar = beside(1) && beside(-1);
          }
          if (!ref) state = "gap";
          else if (!adj.length) state = "far";
          else if (coplanar) state = "solid";
          else {
            ref = adj.reduce((a, b) => (b.h < a.h ? b : a));
            // three dielectric heights, but no wider than the track's own field reaches on a thick two-layer board
            // (most of the return current is within a millimetre or so of the track there)
            const off = t.w / 2 + Math.min(margin * ref.h, Math.max(1, 4 * t.w)); const fi = fills.get(ref.layer)!;
            const nx = -p.dy, ny = p.dx;
            const side = [off, off / 2].every((d) => fi.netAt(p.x + nx * d, p.y + ny * d) === ref!.net && fi.netAt(p.x - nx * d, p.y - ny * d) === ref!.net);
            state = side ? "solid" : "edge";
          }
        }
        if (state === "skip") continue;
        if (ref) {
          const key = `${ref.layer} ${bare(ref.net)}`; refLen[key] = (refLen[key] || 0) + len;
          if (lastRef && lastRef.net !== ref.net && (state === "solid" || state === "edge")) {
            // the return path jumps from one net's pour to another's
            splits++; const cap = capsBetween(lastRef.net, ref.net, p.x, p.y); const ok = !!cap && cap.d <= reach;
            findings.push({ rule: "plane.split", level: ok ? "note" : "error", net, layer: t.layer, at: gapSince || at2(p.x, p.y), refs: [`${lastRef.layer} ${bare(lastRef.net)}`, key],
              text: ok ? `${bare(net)} crosses from ${bare(lastRef.net)} to ${bare(ref.net)} under it near ${where(at2(p.x, p.y))}; ${cap!.ref} between the two, ${r2(cap!.d)} mm away, carries the return current across.`
                : `${bare(net)} crosses a split in its reference plane near ${where(at2(p.x, p.y))}: ${lastRef.layer} ${bare(lastRef.net)} on one side, ${ref.layer} ${bare(ref.net)} on the other. Its return current has to find its way round the split${cap ? ` (the nearest capacitor between them, ${cap.ref}, is ${r2(cap.d)} mm away)` : ""}. Route it over one plane, or put a 100 nF stitching capacitor between ${bare(lastRef.net)} and ${bare(ref.net)} right where it crosses.` });
          }
          if (state === "solid" || state === "edge") { lastRef = ref; gapSince = null; }
        } else if (!gapSince) gapSince = at2(p.x, p.y);
        if (state === "solid") solid += len; else if (state === "edge") edge += len; else if (state === "gap") gap += len; else if (state === "far") far += len;
        const refKey = ref ? `${ref.layer} ${bare(ref.net)}` : "";
        if (!run || run.state !== state || (state === "far" && run.ref !== refKey)) { close(); run = { state, ref: refKey, len: 0, at: at2(p.x, p.y) }; }
        run.len += len;
      }
      close();
    }
    const lvl = (len: number, hard: number): "error" | "warning" => (len >= hard ? "error" : "warning");
    // the same stretch found twice (two track pieces drawn over each other) is one finding
    const once = <T extends { at: [number, number]; len: number; layer: string }>(list: T[]): T[] => { const seen = new Set<string>(); return list.filter((g) => { const k = `${g.layer}|${Math.round(g.at[0] * 10)}|${Math.round(g.at[1] * 10)}|${Math.round(g.len * 10)}`; if (seen.has(k)) return false; seen.add(k); return true; }); };
    const gapsU = once(gaps), edgesU = once(edges);
    gaps.length = 0; gaps.push(...gapsU); edges.length = 0; edges.push(...edgesU);
    if (shortGaps) notes.push(`${bare(net)}: ${shortGaps} gap${shortGaps > 1 ? "s" : ""} under ${r2(warnMm)} mm left out (short against its ${Math.round(riseMm)} mm edge${rate ? ` at ${rate} Gb/s` : ""}).`);
    for (const g of gaps) findings.push({ rule: "plane.gap", level: lvl(g.len, errMm), net, layer: g.layer, at: g.at, length_mm: r2(g.len),
      text: `${bare(net)} runs ${r2(g.len)} mm on ${g.layer} with no pour under it on any layer, from ${where(g.at)}. Its return current has no plane to follow, so the loop it makes radiates and couples: move the track over the plane, or close the gap (a slot cut by other tracks, the edge of the pour).` });
    // one finding per layer for a net that runs along its pour's edge in many short pieces (the longest piece marks it)
    const edgeBy = new Map<string, typeof edges>(); for (const e of edges) { const l = edgeBy.get(e.layer) || []; l.push(e); edgeBy.set(e.layer, l); }
    for (const [layer, list] of edgeBy) {
      if (list.length <= 2) { for (const e of list) findings.push({ rule: "plane.edge", level: "warning", net, layer: e.layer, at: e.at, length_mm: r2(e.len),
        text: `${bare(net)} runs ${r2(e.len)} mm on ${e.layer} within ${margin} dielectric heights of the edge of its reference pour, from ${where(e.at)}: the return current crowds at the edge and the impedance rises. Keep the plane at least ${margin} h past both edges of the track.` }); continue; }
      const sum = list.reduce((a, e) => a + e.len, 0), w = list.reduce((a, e) => (e.len > a.len ? e : a));
      findings.push({ rule: "plane.edge", level: "warning", net, layer, at: w.at, length_mm: r2(sum),
        text: `${bare(net)} runs ${r2(sum)} mm on ${layer} in ${list.length} pieces within ${margin} dielectric heights of the edge of its reference pour (the longest, ${r2(w.len)} mm, from ${where(w.at)}): the return current crowds at the edge and the impedance rises. Keep the plane at least ${margin} h past both edges of the track.` });
    }
    for (const f of fars) findings.push({ rule: "plane.far", level: "warning", net, layer: f.layer, at: f.at, length_mm: r2(f.len), refs: [f.ref],
      text: `${bare(net)} runs ${r2(f.len)} mm on ${f.layer} with nothing on the next copper layer under it; its nearest reference is ${f.ref}, a layer further away, from ${where(f.at)}. The impedance steps up there and the return loop grows. Pour the next layer under it.` });
    if (perforations > 2) findings.push({ rule: "plane.perforated", level: "note", net, text: `${bare(net)} passes over ${perforations} short holes in its plane (other nets' via antipads). A row of them under a fast track is a slot; keep vias out from under it.` });
    if (rf && fenceN && total - antenna > 3 && unfenced > fenceN * 0.3) findings.push({ rule: "rf.fence", level: "warning", net, at: unfencedAt || undefined, length_mm: r2((total - antenna) * unfenced / fenceN),
      text: `${bare(net)} has no ground via within ${FENCE_REACH} mm on both sides along ${Math.round(100 * unfenced / fenceN)} % of its length, from ${where(unfencedAt || undefined)}. An RF feed wants a via fence down both sides, tying the ground beside it to the plane under it, no further apart than a twentieth of a wavelength (board.fence_net("${bare(net)}")).` });
    if (antenna > 0) notes.push(`${r2(antenna)} mm of ${bare(net)} lies in an antenna's clear area: it is part of the antenna, which needs no plane under it, so it is not checked.`);
    // (a short hop that is all pad entries and short gaps is left to those)
    if (total - antenna - entry > Math.max(0.5, shortLen + 0.5) && !Object.keys(refLen).length && !gaps.length) findings.push({ rule: "plane.none", level: "warning", net, text: `${bare(net)} has no plane under it anywhere.` });
    else if (shortLen >= errMm && !Object.keys(refLen).length && !gaps.length) findings.push({ rule: "plane.none", level: "warning", net, length_mm: r2(shortLen), text: `${bare(net)} has no plane under it outside its pads (${r2(shortLen)} mm in short pieces). Pour ground under it.` });

    // ---- the vias: return path and stub
    let worst = 0; let limit: number | null = typeof o.max_stub_mm === "number" && o.max_stub_mm > 0 ? o.max_stub_mm : rate ? 7.62 / rate : null;
    if (limit !== null && typeof o.max_stub_mm === "number" && rate) limit = Math.min(limit, 7.62 / rate);
    for (const v of vias) {
      const span = v.layers.length ? v.layers : names; const joined = joinedLayers(m, nc, fills, net, v.x, v.y, v.size / 2, span);
      const ordered = span.filter((l) => joined.has(l));
      // return path: the reference of each layer the signal is on here, a little out from the via (its own antipad)
      if (ordered.length >= 2) {
        const refs = new Map<string, Ref>();
        for (const l of ordered) {
          const votes = new Map<string, { r: Ref; n: number }>();
          for (let a = 0; a < 8; a++) { const ang = a * Math.PI / 4, rr = v.size / 2 + 0.6; const r = nearest(refAt(l, v.x + Math.cos(ang) * rr, v.y + Math.sin(ang) * rr, net)); if (!r) continue; const key = `${r.layer}|${r.net}`; const e = votes.get(key); if (e) e.n++; else votes.set(key, { r, n: 1 }); }
          const best = Array.from(votes.values()).sort((a, b) => b.n - a.n)[0]; if (best) refs.set(l, best.r);
        }
        const uniq = Array.from(new Map(Array.from(refs.values()).map((r) => [`${r.layer}|${r.net}`, r])).values());
        for (let i = 0; i < uniq.length; i++) for (let j = i + 1; j < uniq.length; j++) {
          const a = uniq[i], b = uniq[j];
          if (a.layer === b.layer && a.net === b.net) continue;
          if (a.net === b.net) {
            if (a.layer === b.layer) continue;
            const d = viaReach(a.net, a.layer, b.layer, v.x, v.y, null);
            if (d > reach) findings.push({ rule: "return.via", level: "warning", net, at: at2(v.x, v.y), refs: [`${a.layer} ${bare(a.net)}`, `${b.layer} ${bare(b.net)}`],
              text: `${bare(net)} changes layer at ${where(at2(v.x, v.y))} and its return current has to move from ${a.layer} to ${b.layer} (${bare(a.net)}), but the nearest ${bare(a.net)} via joining them is ${isFinite(d) ? `${r2(d)} mm` : "nowhere"} away (within ${r2(reach)} mm wanted). Put a ${bare(a.net)} via beside the signal via.` });
          } else {
            const cap = capsBetween(a.net, b.net, v.x, v.y);
            if (!cap || cap.d > reach) findings.push({ rule: "return.cap", level: "warning", net, at: at2(v.x, v.y), refs: [`${a.layer} ${bare(a.net)}`, `${b.layer} ${bare(b.net)}`],
              text: `${bare(net)} changes layer at ${where(at2(v.x, v.y))} from over ${bare(a.net)} (${a.layer}) to over ${bare(b.net)} (${b.layer}). The return current crosses between the two nets only through a capacitor, and the nearest one between them is ${cap ? `${cap.ref}, ${r2(cap.d)} mm away` : "nowhere"}. Add a 100 nF capacitor between ${bare(a.net)} and ${bare(b.net)} beside the via, or keep the signal over the same net on both layers.` });
          }
        }
      }
      // the stub at each end of the barrel
      const node = viaNodeOf(m, v); const drills = backdrillsOf(node);
      const top = span[0], bot = span[span.length - 1];
      const firstUsed = ordered[0], lastUsed = ordered[ordered.length - 1];
      // a backdrill leaves the barrel from the layer it must not cut to the drill's tip: the fab's depth control,
      // `residual` (KiCad's own drill depth, to the middle of the dielectric past the last layer cut, is what the
      // drill file asks for; a fab stops short of the next layer by its tolerance)
      const stubOf = (side: "top" | "bottom"): { len: number; er: number; raw: number; drilled: boolean; atBest: boolean } => {
        const none = { len: 0, er: 4.4, raw: 0, drilled: false, atBest: false };
        if (!ordered.length) return none;
        const used = side === "top" ? firstUsed : lastUsed, end = side === "top" ? top : bot; if (used === end) return none;
        const b = barrel(stack, used, end); let len = b.len, drilled = false, atBest = false;
        const d = drills.find((q) => q.start === end);
        if (d) {
          const ie = idxOf.get(d.end), iu = idxOf.get(used)!; drilled = true;
          if (ie !== undefined) {
            const keep = names[side === "top" ? ie + 1 : ie - 1];   // the first layer the drill leaves
            if (keep === used || (side === "top" ? ie >= iu : ie <= iu)) { len = Math.min(b.len, residual); atBest = true; }
            else len = Math.min(b.len, barrel(stack, used, keep).len + residual);
          }
        }
        return { len, er: b.er, raw: b.len, drilled, atBest };
      };
      const st = stubOf("top"), sb = stubOf("bottom"); const long = st.len >= sb.len ? st : sb;
      const res = long.len > 1e-6 ? C_MM_NS / (4 * long.len * Math.sqrt(long.er)) : null;
      const ok = limit === null || Math.max(st.len, sb.len) <= limit + 1e-9;
      worst = Math.max(worst, st.len, sb.len);
      viaRows.push({ net, at: at2(v.x, v.y), id: v.id, joined: ordered, span: [top, bot], stub_top_mm: r3(st.len), stub_bottom_mm: r3(sb.len), resonance_ghz: res === null ? null : r2(res), limit_mm: limit === null ? null : r3(limit), backdrilled: st.drilled || sb.drilled, ok });
      if (!ok && limit !== null) {
        const planned: string[] = []; let best = true;
        for (const side of ["top", "bottom"] as const) {
          const s = side === "top" ? st : sb; if (s.len <= limit + 1e-9) continue;
          if (s.atBest) continue;   // backdrilled as close to the used layer as it goes
          best = false;
          const used = side === "top" ? firstUsed : lastUsed; const start = side === "top" ? top : bot;
          const iu = idxOf.get(used)!; const endL = names[side === "top" ? iu - 1 : iu + 1];
          const depth = drillDepth(stack, start, endL); const left = Math.min(s.raw, residual);
          const size = r3(v.drill + oversize); const key: "backdrill" | "tertiary_drill" = start === names[0] ? "backdrill" : "tertiary_drill";
          // a pour of another net on a drilled layer closer to the hole than the drill's edge plus a clearance gets cut
          const cut: string[] = []; const range = side === "top" ? names.slice(0, iu) : names.slice(iu + 1);
          for (const l of range) { const fi = fills.get(l); if (!fi) continue; for (let a = 0; a < 12; a++) { const ang = a * Math.PI / 6; const q = fi.netAt(v.x + Math.cos(ang) * (size / 2 + 0.15), v.y + Math.sin(ang) * (size / 2 + 0.15)); if (q && q !== net) { cut.push(`${l} ${bare(q)}`); break; } } }
          const warn: string[] = [];
          if (cut.length) warn.push(`the ${size} mm drill comes within 0.15 mm of ${cut.join(", ")}: widen the antipad there (the pour's clearance round the via) so the drill cuts nothing but the barrel`);
          if (left > limit + 1e-9) warn.push(`even backdrilled, about ${r2(left)} mm is left, still over ${r2(limit)} mm: a blind via or routing on the far layer is the cure`);
          plans.push({ net, at: at2(v.x, v.y), id: v.id, key, start, end: endL, must_not_cut: used, size, stub_before_mm: r3(s.len), stub_after_mm: r3(left), depth_mm: r3(depth), warning: warn.length ? warn.join("; ") : undefined });
          planned.push(`from ${start} through ${endL}`);
        }
        findings.push({ rule: "via.stub", level: best ? "warning" : "error", net, at: at2(v.x, v.y), length_mm: r3(Math.max(st.len, sb.len)),
          text: best ? `${bare(net)}'s via at ${where(at2(v.x, v.y))} is backdrilled as close to ${ordered.join(" and ")} as it can be and still leaves about ${r2(Math.max(st.len, sb.len))} mm, over the ${r2(limit)} mm ${rate ? `a ${rate} Gb/s line allows` : "allowed"}. Use a blind via, or route it on the layers at the far end of the barrel.`
            : `${bare(net)}'s via at ${where(at2(v.x, v.y))} is joined on ${ordered.join(" and ")} and leaves a ${r2(Math.max(st.len, sb.len))} mm stub${res ? ` (it resonates at ${r2(res)} GHz)` : ""}, more than the ${r2(limit)} mm ${rate ? `a ${rate} Gb/s line allows` : "allowed"}. Backdrill it ${planned.join(" and ")} (board.backdrill(), the set_backdrill edit), use a blind via, or route it on the layers at the far end of the barrel.` });
      }
    }
    const layers = Array.from(new Set(tracks.map((t) => t.layer)));
    report.push({ net: bare(net), kind: netKind(net), interface: iface || undefined, rate_gbps: rate ?? undefined, length_mm: r2(total), layers, reference: Object.fromEntries(Object.entries(refLen).map(([k, v]) => [k, r2(v)])),
      solid_pct: total - antenna > 0 ? Math.round(1000 * solid / (total - antenna)) / 10 : 0, gap_mm: r2(gap), edge_mm: r2(edge), far_mm: r2(far), splits, vias: vias.length, antenna_mm: antenna > 0 ? r2(antenna) : undefined,
      worst_stub_mm: vias.length ? r3(worst) : undefined, max_stub_mm: limit === null ? undefined : r3(limit) });
  }
  if (!nets.length) notes.push(o.nets ? "None of those nets has tracks." : "The board has no fast nets by name (RF feeds, differential pairs, clocks, controlled impedance or a known fast interface). Pass nets (or scope \"all\") to check others.");
  const bad = findings.some((f) => f.level === "error");
  return { ok: !bad, stackup: stack.text, nets: report, findings, vias: viaRows, backdrill: plans,
    rules: { margin_h: margin, return_via_mm: reach, step_mm: step, stub_rule: "a via stub is kept under 7.62 mm / line rate in Gb/s (300 mil per Gb/s, Bogatin), or max_stub_mm" }, notes };
}

/** Short words for a result, the way the dialog and the tools open their answer. */
export function siSummary(r: SiResult): string[] {
  const out: string[] = []; const by = (rule: SiRule) => r.findings.filter((f) => f.rule === rule);
  const n = r.nets.length; if (!n) return ["No fast nets were checked."];
  const solid = r.nets.reduce((a, x) => a + x.length_mm * x.solid_pct / 100, 0), total = r.nets.reduce((a, x) => a + x.length_mm, 0);
  out.push(`${n} net${n > 1 ? "s" : ""}, ${r2(total)} mm of track: ${total > 0 ? Math.round(100 * solid / total) : 0} % over a solid reference plane on the next layer.`);
  const sp = by("plane.split").filter((f) => f.level === "error").length, gp = by("plane.gap").length, rv = by("return.via").length + by("return.cap").length, vs = by("via.stub").length;
  if (sp) out.push(`${sp} split crossing${sp > 1 ? "s" : ""} with no stitching capacitor.`);
  if (gp) out.push(`${gp} run${gp > 1 ? "s" : ""} over a gap in the plane.`);
  if (rv) out.push(`${rv} layer change${rv > 1 ? "s" : ""} without a return via or capacitor near it.`);
  if (vs) out.push(`${vs} via${vs > 1 ? "s" : ""} with a stub too long for the line rate; ${r.backdrill.length} backdrill${r.backdrill.length > 1 ? "s" : ""} planned.`);
  if (!sp && !gp && !rv && !vs) out.push("No split crossings, gaps, missing return vias or long stubs.");
  return out;
}

