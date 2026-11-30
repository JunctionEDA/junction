// web/domains/pcb/sim/thermal — the board's steady temperature: a thermal map of every copper layer from the heat the
// parts give off and the Joule heat of the supply nets' copper, solved through the stackup, coupled both ways with
// the DC voltage drop (sim/ir-drop.ts: copper's resistance rises 0.393 % per kelvin, so a hot rail drops more, and
// drops more heat).
//
// The board is cut into square cells (`cell` mm, chosen so a layer stays near 40 000 cells) inside its Edge.Cuts
// outline, one node per copper layer and cell.  A node's sheet conductance is its copper's (k_cu t_cu times the
// share of the cell the copper covers: every net's pours, pads, tracks and via rings) plus half of the dielectric's
// above and below it in-plane (k 0.8 W/m K for FR-4's glass weave); neighbours join through the harmonic mean, so a
// strip of copper conducts k t W / L.  Adjacent layers join through the dielectric between them (k 0.3 W/m K
// through the plane, h^2 / t) and through every via and plated hole's barrel in the cell, k_cu pi (d + tp) tp / l.
// The outer layers lose heat to the air: natural convection, 1.32 (dT / Lc)^0.25 W/m2 K on top and half that
// underneath (Lc = area / perimeter of the board), or 3.9 sqrt(v / L) with airflow, and radiation from solder mask
// (emissivity 0.9) linearised at the surface's mean temperature; both are refreshed from the solution until it
// settles.  The parts' power goes into the copper under their pads in proportion to the pads' area; the rails' copper
// heat is the IR solver's I^2 R, cell by cell and along each narrow track.  Solved with the IR solver's
// preconditioned conjugate gradients.
//
// Each part's temperature is the board's under its pads (its case, near enough for a part soldered down); with a
// junction-to-board resistance (theta_jb) it is the junction's, P theta_jb above that.
import type { FabContext } from "../fab";
import { boardHeader } from "../canvas/board-setup";
import { kid, str } from "../canvas/sexpr";
import { boardModel, type BoardModel, type Footprint, type Node, type Pad } from "../fab/model";
import type { Pt } from "../fab/prims";
import { isSupply } from "../router/netkind";
import { bare, boardStack, cuOf, edgeLines, inPolys, isGround, padPolys, r2, r3, trackAt, trackLength } from "./integrity-base";
import { irDropModel, pcg, ramp, rasterRings, S, voltsOf, IrError, type IrOptions, type IrResult } from "./ir-drop";

export interface ThermalRail { current?: number; loads?: Record<string, number>; source?: string | string[]; volts?: number; /** the IR solve's cell, mm */ cell?: number }
export interface ThermalOptions {
  /** each part's power, W: {"U1": 0.8} (default: the part's Power / Pd field, a linear regulator's (Vin - Vout) I) */
  powers?: Record<string, number>;
  /** the supply nets whose copper heats: {"3V3": 0.5} (A) or {"3V3": {loads: {"U1": 0.3}, source: "U2"}} */
  rails?: Record<string, number | ThermalRail>;
  /** the air round the board, C (25) */
  ambient_c?: number;
  /** air blown over the board, m/s (0: still air) */
  airflow_ms?: number;
  /** fixed heat transfer coefficients to the air, W/m2 K (default: convection and radiation from the solution) */
  h_top?: number; h_bottom?: number;
  /** each part's temperature limit, C (default: its Max Temp field, else 85 for chips and 125 for passives; with theta_jb the junction's, 125) */
  limits?: Record<string, number>;
  /** junction-to-board thermal resistance, K/W, by part (default: its Theta JB field) */
  theta_jb?: Record<string, number>;
  /** the copper temperature the board laminate should stay under, C (105; FR-4's glass transition is 130) */
  board_max_c?: number;
  /** cell size, mm (default: chosen for the board) */
  cell?: number;
  /** via plating, mm (0.025) */
  plating?: number;
  /** false: the rails' copper is solved once at the ambient temperature (no coupling) */
  couple?: boolean;
}

export interface ThermalPart {
  ref: string; value: string; watts: number; power_from: "given" | "field" | "regulator" | "none";
  /** the board under its pads, C */
  board_c: number; junction_c?: number; theta_jb?: number;
  /** its temperature against the limit: the junction's with theta_jb, else the board's under it */
  temp_c: number; max_c: number; margin_c: number; over: boolean; at: [number, number];
}
export interface ThermalHotspot { c: number; at: [number, number]; layer: string; near?: string; copper_w?: number }
export interface ThermalRailOut { net: string; current_a: number; source: string[]; drop_mv_cold: number; drop_mv: number; drop_pct: number; power_mw_cold: number; power_mw: number; copper_max_c: number; ok: boolean; findings: string[] }
export interface ThermalMap { layer: string; x0: number; y0: number; h: number; nx: number; ny: number; t: Float32Array }
export interface ThermalFinding { rule: "thermal.part" | "thermal.board" | "thermal.rail" | "thermal.power" | "zones.unfilled"; level: "error" | "warning" | "note"; text: string; at?: [number, number]; ref?: string }
export interface ThermalResult {
  ok: boolean; ambient_c: number;
  max: { c: number; at: [number, number]; layer: string };
  parts: ThermalPart[]; hotspots: ThermalHotspot[]; rails: ThermalRailOut[];
  heat: { parts_w: number; copper_w: number; total_w: number; to_air_top_w: number; to_air_bottom_w: number };
  air: { h_top: number; h_bottom: number; airflow_ms: number };
  materials: { k_cu: number; k_diel_plane: number; k_diel_through: number };
  coupling: { iterations: number; settled: boolean };
  cell_mm: number; unknowns: number; iterations: number; stackup: string;
  findings: ThermalFinding[]; assumed: string[]; notes: string[];
  maps: ThermalMap[];
}

export class ThermalError extends Error {}

const K_CU = 385, K_DP = 0.8, K_DZ = 0.3, EMIS = 0.9, SIGMA_SB = 5.670e-8;
const modelOf = (ctx: FabContext): BoardModel => boardModel(ctx.doc, typeof ctx.setup === "string" ? ((boardHeader(ctx.setup).setup as Node | null) || null) : (ctx.setup || null), ctx.variant);
const at2 = (x: number, y: number): [number, number] => [r2(x), r2(y)];
const pinFn = (p: Pad): string => { const k = kid(p.node, "pinfunction"); return k ? str(k[1] as never) : ""; };
const isPassive = (f: Footprint): boolean => /^(R|C|L|FB|D|LED|TP|JP|SJ|NT|F)\d/i.test(f.ref);
const LINEAR = /ldo|linear|ams1117|ap2112|ap7\d|tlv7\d|tlv1117|lm1117|lp2985|lp5907|lp38|xc62|me62|ht7|rt9\d|mcp17|ncp1117|ld1117|ld39|spx3819|mic5|tps7\d|tlv755|78\d\d|l78|79\d\d/i;
const IN_PIN = /^(VIN|IN|INPUT|VI|VCC_?IN|V_?IN\d*)$/i;

/** "0.5W", "500 mW", "1/4W", "0.25" as watts; null when it does not read. */
export function parseWatts(s: string): number | null {
  const t = s.trim().replace(/\s+/g, ""); let m = /^(\d+)\/(\d+)W?$/i.exec(t); if (m) return Number(m[1]) / Number(m[2]);
  m = /^(\d+(?:\.\d+)?)(m|µ|u)?W?$/i.exec(t); if (!m) return null;
  return Number(m[1]) * (m[2] ? (m[2].toLowerCase() === "m" ? 1e-3 : 1e-6) : 1);
}
/** "125", "125C", "-40~+85°C", "-40 to 105 °C" as the upper temperature. */
export function parseMaxTemp(s: string): number | null {
  const ns = Array.from(s.replace(/[–~]/g, " ").matchAll(/[+-]?\d+(?:\.\d+)?/g)).map((x) => Number(x[0])).filter(isFinite);
  return ns.length ? Math.max(...ns) : null;
}
const field = (f: Footprint, re: RegExp): string | null => { for (const [k, v] of f.props) if (re.test(k.trim()) && v.trim()) return v; return null; };
const POWER_F = /^(power|pd|p_?d|power[ _-]?dissipation|dissipation|heat|watts?)$/i;
const TMAX_F = /^(t_?max|tj_?max|max(imum)?[ _-]?temp(erature)?|temp(erature)?[ _-]?max|operating[ _-]?temp(erature)?([ _-]?range)?|temperature)$/i;
const THETA_F = /^(theta[ _-]?jb|rth[ _-]?jb|θjb|theta[ _-]?jc|rth[ _-]?jc|θjc)$/i;

export function thermal(ctx: FabContext, o: ThermalOptions): ThermalResult { return thermalModel(modelOf(ctx), o || {}); }

export function thermalModel(m: BoardModel, o: ThermalOptions = {}): ThermalResult {
  const ambient = typeof o.ambient_c === "number" ? o.ambient_c : 25;
  const airflow = typeof o.airflow_ms === "number" && o.airflow_ms > 0 ? o.airflow_ms : 0;
  const tp = typeof o.plating === "number" && o.plating > 0 ? o.plating : 0.025;
  const boardMax = typeof o.board_max_c === "number" && o.board_max_c > 0 ? o.board_max_c : 105;
  const assumed: string[] = [], notes: string[] = [], findings: ThermalFinding[] = [];
  const layers = m.copper.slice(); const L = layers.length; if (!L) throw new ThermalError("The board has no copper layer.");
  const stack = boardStack(m); if (stack.assumed) assumed.push(`the stackup (none is set: ${stack.text})`);
  if (m.unfilledZones) findings.push({ rule: "zones.unfilled", level: "warning", text: `${m.unfilledZones} zone${m.unfilledZones > 1 ? "s are" : " is"} not filled, so their copper does not spread the heat. Fill the zones and run it again.` });

  // ---- the outline and the grid
  const outline = edgeLines(m);
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  for (const r of outline) for (const p of r) { bx0 = Math.min(bx0, p[0]); by0 = Math.min(by0, p[1]); bx1 = Math.max(bx1, p[0]); by1 = Math.max(by1, p[1]); }
  if (!isFinite(bx0) || bx1 - bx0 < 0.5 || by1 - by0 < 0.5) {
    for (const f of m.footprints) for (const p of f.pads) { bx0 = Math.min(bx0, p.x - 3); by0 = Math.min(by0, p.y - 3); bx1 = Math.max(bx1, p.x + 3); by1 = Math.max(by1, p.y + 3); }
    if (!isFinite(bx0)) throw new ThermalError("The board has no outline and no parts.");
    assumed.push("the board's extent (there is no Edge.Cuts outline: the parts' area and 3 mm round it)"); outline.length = 0;
  }
  const W = bx1 - bx0, Hh = by1 - by0;
  let h = typeof o.cell === "number" && o.cell > 0 ? o.cell : Math.max(0.2, Math.min(2, Math.sqrt(W * Hh / 40000)));
  h = Math.max(0.05, Math.round(h * 20) / 20);
  const nx = Math.max(1, Math.ceil(W / h)), ny = Math.max(1, Math.ceil(Hh / h)); const ncell = nx * ny;
  if (ncell * L > 3e6) throw new ThermalError(`${r2(W)} x ${r2(Hh)} mm on ${L} layers is too many cells at ${h} mm. Pass a larger cell.`);
  const g = { x0: bx0, y0: by0, h, nx, ny };
  const cellAt = (x: number, y: number): number => { const i = Math.floor((x - g.x0) / h), j = Math.floor((y - g.y0) / h); return i < 0 || j < 0 || i >= nx || j >= ny ? -1 : j * nx + i; };
  // inside the outline: even-odd on its segments along each row of cell centres
  const mask = new Uint8Array(ncell);
  if (!outline.length) mask.fill(1);
  else {
    const xs: number[] = [];
    for (let j = 0; j < ny; j++) {
      const y = g.y0 + (j + 0.5) * h; xs.length = 0;
      for (const r of outline) for (let k = 0; k + 1 < r.length; k++) { const a = r[k], b = r[k + 1]; if ((a[1] > y) !== (b[1] > y)) xs.push(a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1])); }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) { const i0 = Math.max(0, Math.ceil((xs[k] - g.x0) / h - 0.5)), i1 = Math.min(nx - 1, Math.floor((xs[k + 1] - g.x0) / h - 0.5)); for (let i = i0; i <= i1; i++) mask[j * nx + i] = 1; }
    }
    if (!mask.some((v) => v)) { mask.fill(1); notes.push("The Edge.Cuts outline is not closed: the whole of its extent is taken as the board."); }
  }
  let area = 0; for (let c = 0; c < ncell; c++) if (mask[c]) area += h * h;   // mm2
  let perim = 0; for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const c = j * nx + i; if (!mask[c]) continue; if (i === 0 || !mask[c - 1]) perim += h; if (i === nx - 1 || !mask[c + 1]) perim += h; if (j === 0 || !mask[c - nx]) perim += h; if (j === ny - 1 || !mask[c + nx]) perim += h; }

  // ---- the stackup: copper thickness and the dielectric between neighbours (m)
  const cuT: number[] = [], cuZ: number[] = []; let stackOk = true;
  for (const l of layers) { const c = cuOf(stack, l); if (!c) { stackOk = false; break; } cuT.push(c.t * 1e-3); cuZ.push(c.z * 1e-3); }
  if (!stackOk) { cuT.length = 0; cuZ.length = 0; const tot = 1.6e-3; for (let i = 0; i < L; i++) { cuT.push(35e-6); cuZ.push(L > 1 ? i * tot / (L - 1) : 0); } assumed.push("1.6 mm of FR-4 between the outer layers, evenly shared"); }
  const dz: number[] = []; for (let i = 0; i + 1 < L; i++) dz.push(Math.max(20e-6, cuZ[i + 1] - (cuZ[i] + cuT[i])));
  const total = L > 1 ? cuZ[L - 1] + cuT[L - 1] - cuZ[0] : 1.6e-3;
  const dielHalf = layers.map((_, i) => (L === 1 ? total : (i > 0 ? dz[i - 1] / 2 : 0) + (i + 1 < L ? dz[i] / 2 : 0)));

  // ---- copper cover of each layer, every net
  const NX = nx * S, NY = ny * S; const hm = h * 1e-3;
  const cover: Float32Array[] = [];
  for (let li = 0; li < L; li++) {
    const layer = layers[li]; const bits = new Uint8Array(NX * NY);
    for (const f of m.fills) if (f.layer === layer && f.pts.length > 2) rasterRings([f.pts], g, bits);
    for (const f of m.footprints) for (const p of f.pads) { const polys = padPolys(p, layer, m); if (polys.length) rasterRings(polys, g, bits); }
    const cov = new Float32Array(ncell);
    for (let j = 0; j < NY; j++) { const cj = Math.floor(j / S) * nx; const row = j * NX; for (let i = 0; i < NX; i++) if (bits[row + i]) cov[cj + Math.floor(i / S)] += 1 / (S * S); }
    // tracks and via rings by their area (a track narrower than a sample would be missed by the raster)
    for (const t of m.tracks) {
      if (t.layer !== layer) continue; const len = trackLength(t); const n = Math.max(1, Math.ceil(len / (h / 4)));
      for (let s = 0; s < n; s++) { const p = trackAt(t, (s + 0.5) / n); const c = cellAt(p.x, p.y); if (c >= 0) cov[c] += (len / n) * t.w / (h * h); }
    }
    for (const v of m.vias) if (v.layers.includes(layer)) { const c = cellAt(v.x, v.y); if (c >= 0) cov[c] += Math.PI * v.size * v.size / 4 / (h * h); }
    for (let c = 0; c < ncell; c++) if (cov[c] > 1) cov[c] = 1;
    cover.push(cov);
  }
  // vertical conductance added by barrels, per gap between layers and cell (W/K)
  const barrelG: Float32Array[] = dz.map(() => new Float32Array(ncell));
  const holes: { x: number; y: number; drill: number; span: number[] }[] = [];
  for (const v of m.vias) holes.push({ x: v.x, y: v.y, drill: v.drill, span: v.layers.map((l) => layers.indexOf(l)).filter((i) => i >= 0).sort((a, b) => a - b) });
  for (const f of m.footprints) for (const p of f.pads) if (p.type === "thru_hole" && p.drill) holes.push({ x: p.x, y: p.y, drill: Math.min(p.drill.w, p.drill.h), span: layers.map((_, i) => i) });
  for (const ho of holes) {
    const c = cellAt(ho.x, ho.y); if (c < 0 || ho.span.length < 2) continue; const a = Math.PI * (ho.drill + tp) * tp * 1e-6;
    for (let i = ho.span[0]; i < ho.span[ho.span.length - 1]; i++) barrelG[i][c] += K_CU * a / (dz[i] + (cuT[i] + cuT[i + 1]) / 2);
  }

  // ---- the unknowns: layer-major, cell order, so every row's columns come sorted
  const id = new Int32Array(L * ncell).fill(-1); let U = 0;
  for (let li = 0; li < L; li++) for (let c = 0; c < ncell; c++) if (mask[c]) id[li * ncell + c] = U++;
  const ks = cover.map((cov, li) => { const a = new Float64Array(ncell); for (let c = 0; c < ncell; c++) a[c] = K_CU * cuT[li] * cov[c] + K_DP * dielHalf[li]; return a; });
  const hm2 = hm * hm;
  const gz = dz.map((d, i) => { const a = new Float64Array(ncell); for (let c = 0; c < ncell; c++) a[c] = K_DZ * hm2 / d + barrelG[i][c]; return a; });
  const harm = (a: number, b: number) => (a > 0 && b > 0 ? 2 * a * b / (a + b) : 0);
  // the structure once; the surface terms (the diagonal) change with the air's coefficients
  const rs = new Int32Array(U + 1); const colsTmp: number[] = [], valsTmp: number[] = []; const selfAt = new Int32Array(U); const baseDiag = new Float64Array(U);
  for (let li = 0; li < L; li++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = j * nx + i; const r = id[li * ncell + c]; if (r < 0) continue;
    const nb: [number, number][] = [];
    if (li > 0) nb.push([id[(li - 1) * ncell + c], gz[li - 1][c]]);
    if (j > 0 && mask[c - nx]) nb.push([id[li * ncell + c - nx], harm(ks[li][c], ks[li][c - nx])]);
    if (i > 0 && mask[c - 1]) nb.push([id[li * ncell + c - 1], harm(ks[li][c], ks[li][c - 1])]);
    const lo = nb.length;
    if (i + 1 < nx && mask[c + 1]) nb.push([id[li * ncell + c + 1], harm(ks[li][c], ks[li][c + 1])]);
    if (j + 1 < ny && mask[c + nx]) nb.push([id[li * ncell + c + nx], harm(ks[li][c], ks[li][c + nx])]);
    if (li + 1 < L) nb.push([id[(li + 1) * ncell + c], gz[li][c]]);
    let d = 0; for (const [, v] of nb) d += v;
    for (let k = 0; k < lo; k++) { colsTmp.push(nb[k][0]); valsTmp.push(-nb[k][1]); }
    selfAt[r] = colsTmp.length; colsTmp.push(r); valsTmp.push(d); baseDiag[r] = d;
    for (let k = lo; k < nb.length; k++) { colsTmp.push(nb[k][0]); valsTmp.push(-nb[k][1]); }
    rs[r + 1] = colsTmp.length;
  }
  const ci = Int32Array.from(colsTmp), cv = Float64Array.from(valsTmp); const diag = new Float64Array(U);

  // ---- the parts' power
  const want = o.powers || {}; const given = new Map<string, number>();
  for (const [k, v] of Object.entries(want)) {
    if (!(typeof v === "number" && v >= 0)) throw new ThermalError(`The power of ${k} must be in watts.`);
    if (!m.footprints.some((f) => f.ref === k.trim())) throw new ThermalError(`There is no part ${k} on the board.`); given.set(k.trim(), v);
  }
  const power = new Map<string, { w: number; from: ThermalPart["power_from"] }>();
  for (const f of m.footprints) {
    if (given.has(f.ref)) { power.set(f.ref, { w: given.get(f.ref)!, from: "given" }); continue; }
    const fv = field(f, POWER_F); const w = fv ? parseWatts(fv) : null;
    if (w !== null && w > 0) power.set(f.ref, { w, from: "field" });
  }
  // ---- the rails
  const railSpecs: { net: string; opt: IrOptions }[] = [];
  for (const [net, spec] of Object.entries(o.rails || {})) {
    // the rail's copper on cells no finer than half the thermal grid's (narrow tracks stay resistors of their own)
    const opt: IrOptions = { net, temp_c: ambient, plating: tp, cell: Math.max(0.1, h / 2) };
    if (typeof spec === "number") opt.current = spec;
    else if (spec && typeof spec === "object") { if (typeof spec.cell === "number") opt.cell = spec.cell; if (typeof spec.current === "number") opt.current = spec.current; if (spec.loads) opt.loads = spec.loads; if (spec.source) opt.source = spec.source; if (typeof spec.volts === "number") opt.volts = spec.volts; }
    else throw new ThermalError(`The rail ${net} needs a current in amps, or {loads, source}.`);
    if (opt.current === undefined && !opt.loads) throw new ThermalError(`Say what ${net} carries: {"${net}": 0.5} (A) or its loads.`);
    railSpecs.push({ net, opt });
  }
  if (!power.size && !railSpecs.length) throw new ThermalError("Nothing heats the board: give each part's power (powers {\"U1\": 0.5}, or a Power field on the part) or the current of a supply net (rails {\"3V3\": 0.5}).");

  // where each part's heat goes in: the cells under its pads, weighted by the pads' area
  const padCells = (f: Footprint): { k: number; w: number }[] => {
    const acc = new Map<number, number>(); const sideLi = Math.max(0, layers.indexOf(f.side === "B.Cu" ? "B.Cu" : "F.Cu"));
    for (const p of f.pads) {
      const li0 = p.type === "thru_hole" ? sideLi : layers.findIndex((l) => p.layers.has(l)); if (li0 < 0) continue;
      const polys = padPolys(p, layers[li0], m); const pa = Math.max(1e-4, p.base.w * p.base.h);
      const pts: number[] = [];
      if (polys.length) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const r of polys) for (const q of r) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
        const st = Math.max(0.02, Math.min(h / 3, (x1 - x0) / 3, (y1 - y0) / 3));
        for (let y = y0 + st / 2; y < y1; y += st) for (let x = x0 + st / 2; x < x1; x += st) if (inPolys(polys, x, y)) { const c = cellAt(x, y); if (c >= 0) pts.push(c); }
      }
      if (!pts.length) { const c = cellAt(p.x, p.y); if (c >= 0) pts.push(c); }
      for (const c of pts) { const k = id[li0 * ncell + c]; if (k >= 0) acc.set(k, (acc.get(k) || 0) + pa / pts.length); }
    }
    if (!acc.size) { const c = cellAt(f.x, f.y); const k = c >= 0 ? id[sideLi * ncell + c] : -1; if (k >= 0) acc.set(k, 1); }
    const tot = Array.from(acc.values()).reduce((a, b) => a + b, 0);
    return Array.from(acc.entries()).map(([k, w]) => ({ k, w: w / tot }));
  };
  const cellsOf = new Map<string, { k: number; w: number }[]>();
  const partCells = (f: Footprint) => { let e = cellsOf.get(f.ref); if (!e) { e = padCells(f); cellsOf.set(f.ref, e); } return e; };

  // ---- the coupled solve
  const theta = new Float64Array(U); const q = new Float64Array(U); const surfTop = new Float64Array(U), surfBot = new Float64Array(U);
  for (let c = 0; c < ncell; c++) { if (!mask[c]) continue; surfTop[id[c]] = hm2; surfBot[id[(L - 1) * ncell + c]] += hm2; }
  const Lc = Math.max(1e-3, (area / Math.max(perim, 1e-6)) * 1e-3), Lflow = Math.max(1e-3, W * 1e-3);
  const fixedTop = typeof o.h_top === "number" && o.h_top > 0 ? o.h_top : null, fixedBot = typeof o.h_bottom === "number" && o.h_bottom > 0 ? o.h_bottom : null;
  const airH = (rise: number, top: boolean): number => {
    const dT = Math.max(1, rise); const Tk = ambient + 273.15, Ts = Tk + rise;
    const conv = airflow > 0 ? Math.max(3.9 * Math.sqrt(airflow / Lflow), (top ? 1.32 : 0.66) * Math.pow(dT / Lc, 0.25)) : (top ? 1.32 : 0.66) * Math.pow(dT / Lc, 0.25);
    return conv + EMIS * SIGMA_SB * (Ts * Ts + Tk * Tk) * (Ts + Tk);
  };
  let hTop = fixedTop ?? airH(10, true), hBot = fixedBot ?? airH(10, false); let hUsed = [hTop, hBot];
  const tempFn = (layer: string, x: number, y: number): number => { const li = layers.indexOf(layer); const c = cellAt(x, y); const k = li >= 0 && c >= 0 ? id[li * ncell + c] : -1; return k >= 0 ? ambient + theta[k] : ambient; };
  const couple = o.couple !== false;
  let irs: (IrResult | null)[] = [], irsCold: (IrResult | null)[] = []; let it = 0, settled = false, solverIt = 0, copperW = 0, partsW = 0;
  const railErr: string[] = [];
  const maxIt = 12;
  for (; it < maxIt; it++) {
    // the rails' copper, at the temperature it is now
    irs = railSpecs.map((r) => {
      try { return irDropModel(m, Object.assign({}, r.opt, it > 0 && couple ? { temp_at: tempFn } : {})); }
      catch (e) { if (it === 0) railErr.push(`${bare(r.net)}: ${e instanceof Error ? e.message : String(e)}`); return null; }
    });
    if (it === 0) irsCold = irs;
    q.fill(0); copperW = 0; partsW = 0;
    // a linear regulator's (Vin - Vout) I, for a regulator whose power is not otherwise known
    if (it === 0) for (let i = 0; i < railSpecs.length; i++) {
      const r = irs[i]; if (!r) continue; const ref = (r.source[0] || "").split(".")[0]; const f = m.footprints.find((x) => x.ref === ref);
      if (!f || power.has(ref) || !LINEAR.test(`${f.lib} ${f.value}`)) continue;
      const inPad = f.pads.find((p) => IN_PIN.test(pinFn(p)) && p.net && !isGround(p.net)); const vin = inPad && inPad.net ? voltsOf(inPad.net) : null;
      if (vin !== null && vin > r.volts) { power.set(ref, { w: (vin - r.volts) * r.current, from: "regulator" }); assumed.push(`${ref}'s power: a linear regulator, (${vin} - ${r.volts} V) x ${r.current} A = ${r2((vin - r.volts) * r.current * 1000)} mW`); }
      else notes.push(`${ref} looks like a linear regulator, but the voltage of its input pin's net does not show in its name: give its power in powers.`);
    }
    for (const [ref, p] of power) { const f = m.footprints.find((x) => x.ref === ref); if (!f || !(p.w > 0)) continue; for (const { k, w } of partCells(f)) q[k] += p.w * w; partsW += p.w; }
    for (const r of irs) {
      if (!r) continue;
      for (const mp of r.maps) {
        const li = layers.indexOf(mp.layer); if (li < 0) continue;
        for (let c2 = 0; c2 < mp.heat.length; c2++) { const w = mp.heat[c2]; if (!(w > 0)) continue; const c = cellAt(mp.x0 + ((c2 % mp.nx) + 0.5) * mp.h, mp.y0 + (Math.floor(c2 / mp.nx) + 0.5) * mp.h); const k = c >= 0 ? id[li * ncell + c] : -1; if (k >= 0) { q[k] += w; copperW += w; } }
      }
      for (const hp of r.heat_points) { const li = layers.indexOf(hp.layer); const c = cellAt(hp.x, hp.y); const k = li >= 0 && c >= 0 ? id[li * ncell + c] : -1; if (k >= 0) { q[k] += hp.w; copperW += hp.w; } }
      for (const sg of r.segments) {
        if (!(sg.p > 0)) continue; const li = layers.indexOf(sg.layer); if (li < 0) continue; const len = Math.hypot(sg.x2 - sg.x1, sg.y2 - sg.y1); const n = Math.max(1, Math.ceil(len / (h / 2)));
        for (let s = 0; s < n; s++) { const u = (s + 0.5) / n; const c = cellAt(sg.x1 + (sg.x2 - sg.x1) * u, sg.y1 + (sg.y2 - sg.y1) * u); const k = c >= 0 ? id[li * ncell + c] : -1; if (k >= 0) { q[k] += sg.p / n; copperW += sg.p / n; } }
      }
    }
    if (!(partsW + copperW > 0)) break;
    for (let r = 0; r < U; r++) { diag[r] = baseDiag[r] + hTop * surfTop[r] + hBot * surfBot[r]; cv[selfAt[r]] = diag[r]; }
    const prev = Float64Array.from(theta);
    const sol = pcg(rs, ci, cv, diag, q, theta); solverIt += sol.iterations; hUsed = [hTop, hBot];
    let change = 0; for (let r = 0; r < U; r++) change = Math.max(change, Math.abs(theta[r] - prev[r]));
    // the air's coefficients at the surfaces' mean rise
    let topRise = 0, botRise = 0, nTop = 0, nBot = 0;
    for (let c = 0; c < ncell; c++) if (mask[c]) { topRise += theta[id[c]]; botRise += theta[id[(L - 1) * ncell + c]]; nTop++; nBot++; }
    const hT2 = fixedTop ?? airH(topRise / Math.max(1, nTop), true), hB2 = fixedBot ?? airH(botRise / Math.max(1, nBot), false);
    const hMoved = Math.abs(hT2 - hTop) > 0.02 * hTop || Math.abs(hB2 - hBot) > 0.02 * hBot; hTop = hT2; hBot = hB2;
    const railsMove = couple && railSpecs.length > 0;
    if (it > 0 && change < 0.1 && !hMoved) { settled = true; it++; break; }
    if (!railsMove && !hMoved && it > 0) { settled = true; it++; break; }
    if (!railsMove && fixedTop !== null && fixedBot !== null) { settled = true; it++; break; }
  }
  if (railErr.length) for (const t of railErr) findings.push({ rule: "thermal.rail", level: "warning", text: `Could not solve the rail ${t}` });
  if (!(partsW + copperW > 0)) throw new ThermalError(railErr.length ? `Nothing heats the board: ${railErr.join(" ")}` : "Nothing heats the board: the parts given have no power and the rails carry no current.");
  if (!settled) notes.push(`The coupling had not settled after ${maxIt} rounds; the temperatures are the last round's.`);

  // ---- answers
  const maps: ThermalMap[] = []; let hot = { c: -Infinity, at: [0, 0] as [number, number], layer: layers[0] };
  for (let li = 0; li < L; li++) {
    const t = new Float32Array(ncell).fill(NaN);
    for (let c = 0; c < ncell; c++) { const k = id[li * ncell + c]; if (k < 0) continue; t[c] = ambient + theta[k]; if (t[c] > hot.c) hot = { c: t[c], at: at2(g.x0 + ((c % nx) + 0.5) * h, g.y0 + (Math.floor(c / nx) + 0.5) * h), layer: layers[li] }; }
    maps.push({ layer: layers[li], x0: g.x0, y0: g.y0, h, nx, ny, t });
  }
  // the heat to the air at the coefficients the last solve used (it balances what went in)
  hTop = hUsed[0]; hBot = hUsed[1];
  let toTop = 0, toBot = 0; for (let r = 0; r < U; r++) { toTop += hTop * surfTop[r] * theta[r]; toBot += hBot * surfBot[r] * theta[r]; }
  // the parts: their board temperature, their junction's with theta_jb, against their limit
  const parts: ThermalPart[] = [];
  for (const f of m.footprints) {
    if (!f.pads.length) continue; const cells = partCells(f); if (!cells.length) continue;
    const board = ambient + cells.reduce((a, { k, w }) => a + theta[k] * w, 0);
    const p = power.get(f.ref); const watts = p ? p.w : 0;
    const thGiven = o.theta_jb && typeof o.theta_jb[f.ref] === "number" ? o.theta_jb[f.ref] : null; const thF = field(f, THETA_F); const th = thGiven ?? (thF ? parseFloat(thF) : NaN);
    const junction = isFinite(th) && th > 0 && watts > 0 ? board + watts * th : undefined;
    const limGiven = o.limits && typeof o.limits[f.ref] === "number" ? o.limits[f.ref] : null; const limF = field(f, TMAX_F); const limField = limF ? parseMaxTemp(limF) : null;
    const max = limGiven ?? limField ?? (junction !== undefined ? 125 : isPassive(f) ? 125 : 85);
    const temp = junction ?? board;
    parts.push({ ref: f.ref, value: f.value, watts: r3(watts), power_from: p ? p.from : "none", board_c: r2(board), junction_c: junction !== undefined ? r2(junction) : undefined, theta_jb: junction !== undefined ? th : undefined,
      temp_c: r2(temp), max_c: max, margin_c: r2(max - temp), over: temp > max, at: at2(f.x, f.y) });
  }
  const rise = hot.c - ambient;
  const shown = parts.filter((p) => p.watts > 0 || p.over || p.margin_c < 10 || p.temp_c - ambient > 0.5 * rise).sort((a, b) => a.margin_c - b.margin_c);
  const limitsDefaulted = shown.some((p) => !(o.limits && typeof o.limits[p.ref] === "number") && !field(m.footprints.find((f) => f.ref === p.ref)!, TMAX_F));
  if (limitsDefaulted) assumed.push("the parts' limits where no Max Temp field or limit is given: 85 C for a chip's case (the board under it), 125 C for a passive and for a junction (theta_jb given)");
  // hotspots: the local peaks of the hottest layer at each cell, at least 3 mm apart
  const top = new Float32Array(ncell).fill(NaN); const topLayer = new Int8Array(ncell);
  for (let li = 0; li < L; li++) for (let c = 0; c < ncell; c++) { const v = maps[li].t[c]; if (isFinite(v) && !(v <= top[c])) { top[c] = v; topLayer[c] = li; } }
  const cand: { c: number; v: number }[] = [];
  const R = 2;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = j * nx + i; const v = top[c]; if (!isFinite(v) || v - ambient < 0.3 * rise || rise < 0.5) continue; let peak = true;
    for (let dj = -R; dj <= R && peak; dj++) for (let di = -R; di <= R; di++) { const ii = i + di, jj = j + dj; if ((di || dj) && ii >= 0 && jj >= 0 && ii < nx && jj < ny && top[jj * nx + ii] > v) { peak = false; break; } }
    if (peak) cand.push({ c, v });
  }
  cand.sort((a, b) => b.v - a.v);
  const hotspots: ThermalHotspot[] = [];
  for (const k of cand) {
    const x = g.x0 + ((k.c % nx) + 0.5) * h, y = g.y0 + (Math.floor(k.c / nx) + 0.5) * h;
    if (hotspots.some((s) => Math.hypot(s.at[0] - x, s.at[1] - y) < 3)) continue;
    let near: string | undefined, nd = 5; for (const f of m.footprints) { const d = Math.min(Math.hypot(f.x - x, f.y - y), ...f.pads.map((p) => Math.hypot(p.x - x, p.y - y))); if (d < nd) { nd = d; near = f.ref; } }
    let cw = 0; for (const r of irs) if (r) for (const mp of r.maps) { const i2 = Math.floor((x - mp.x0) / mp.h), j2 = Math.floor((y - mp.y0) / mp.h); const rr = Math.ceil(1.5 / mp.h); for (let dj = -rr; dj <= rr; dj++) for (let di = -rr; di <= rr; di++) { const ii = i2 + di, jj = j2 + dj; if (ii >= 0 && jj >= 0 && ii < mp.nx && jj < mp.ny) cw += mp.heat[jj * mp.nx + ii] || 0; } }
    hotspots.push({ c: r2(k.v), at: at2(x, y), layer: layers[topLayer[k.c]], near, copper_w: cw > 1e-4 ? r3(cw) : undefined });
    if (hotspots.length >= 8) break;
  }
  // the rails, hot against cold
  const railsOut: ThermalRailOut[] = [];
  railSpecs.forEach((s, i) => {
    const r = irs[i], c = irsCold[i]; if (!r || !c) return;
    railsOut.push({ net: r.net, current_a: r.current, source: r.source, drop_mv_cold: c.worst ? c.worst.drop_mv : 0, drop_mv: r.worst ? r.worst.drop_mv : 0, drop_pct: r.worst ? r.worst.drop_pct : 0,
      power_mw_cold: c.power_mw, power_mw: r.power_mw, copper_max_c: r.copper_max_c ?? ambient, ok: r.ok, findings: r.findings.filter((x) => x.level !== "note" && x.rule !== "zones.unfilled").slice(0, 4).map((x) => x.text) });
    const cold = c.worst ? c.worst.drop_mv : 0, hotD = r.worst ? r.worst.drop_mv : 0;
    if (couple && cold > 0 && hotD > cold * 1.03) findings.push({ rule: "thermal.rail", level: "note", text: `${r.net}'s copper runs up to ${r.copper_max_c ?? ambient} C, so its drop is ${r2(hotD)} mV hot against ${r2(cold)} mV at ${ambient} C (${r2(100 * (hotD / cold - 1))} % more).` });
    // the drop's own errors, one line per kind (every unjoined pin of a rail is one finding there)
    const byRule = new Map<string, typeof r.findings>(); for (const fd of r.findings) if (fd.level === "error") { const l = byRule.get(fd.rule) || []; l.push(fd); byRule.set(fd.rule, l); }
    for (const [, l] of byRule) findings.push({ rule: "thermal.rail", level: "warning", at: l[0].at, text: l.length === 1 ? `${r.net}: ${l[0].text}` : `${r.net}: ${l[0].text} (and ${l.length - 1} more like it; simulate_power or Power Integrity lists them)` });
  });
  // ---- the verdict
  for (const p of shown) {
    const what = p.junction_c !== undefined ? `its junction runs at ${p.temp_c} C (${p.board_c} C under it plus ${p.watts} W x ${p.theta_jb} K/W)` : `the board under it runs at ${p.temp_c} C`;
    if (p.over) findings.push({ rule: "thermal.part", level: "error", ref: p.ref, at: p.at, text: `${p.ref}${p.watts ? ` (${p.watts} W)` : ""}: ${what}, over its ${p.max_c} C limit. Spread its heat: a pour on its pads' net, thermal vias under its exposed pad to a plane, more copper on the inner layers, or airflow.` });
    else if (p.margin_c < 10) findings.push({ rule: "thermal.part", level: "warning", ref: p.ref, at: p.at, text: `${p.ref}: ${what}, within ${p.margin_c} K of its ${p.max_c} C limit.` });
  }
  if (hot.c >= 130) findings.push({ rule: "thermal.board", level: "error", at: hot.at, text: `The board reaches ${r2(hot.c)} C on ${hot.layer} near (${hot.at[0]}, ${hot.at[1]}), over FR-4's 130 C glass transition.` });
  else if (hot.c > boardMax) findings.push({ rule: "thermal.board", level: "warning", at: hot.at, text: `The board reaches ${r2(hot.c)} C on ${hot.layer} near (${hot.at[0]}, ${hot.at[1]}), over the ${boardMax} C the laminate should stay under.` });
  const unpowered = m.footprints.filter((f) => !power.has(f.ref) && /^(U|IC|Q|VR|REG|PS|M)\d/i.test(f.ref));
  if (unpowered.length && power.size) findings.push({ rule: "thermal.power", level: "note", text: `No power is known for ${unpowered.slice(0, 8).map((f) => f.ref).join(", ")}${unpowered.length > 8 ? ` and ${unpowered.length - 8} more` : ""}: they are taken as cold. Give it in powers, or a Power field on the part.` });
  if (fixedTop === null || fixedBot === null) assumed.push(`${airflow > 0 ? `${airflow} m/s of air` : "still air"} at ${ambient} C (convection and radiation: ${r2(hTop)} W/m2 K on top, ${r2(hBot)} underneath)`);
  notes.push("A part's case is taken as the board under its pads; its own body's convection is left out, which errs hot.");
  const ok = !findings.some((f) => f.level === "error");
  return { ok, ambient_c: ambient, max: { c: r2(hot.c), at: hot.at, layer: hot.layer }, parts: shown.slice(0, 60), hotspots, rails: railsOut,
    heat: { parts_w: r3(partsW), copper_w: r3(copperW), total_w: r3(partsW + copperW), to_air_top_w: r3(toTop), to_air_bottom_w: r3(toBot) },
    air: { h_top: r2(hTop), h_bottom: r2(hBot), airflow_ms: airflow }, materials: { k_cu: K_CU, k_diel_plane: K_DP, k_diel_through: K_DZ },
    coupling: { iterations: it, settled }, cell_mm: h, unknowns: U, iterations: solverIt, stackup: stack.text, findings, assumed, notes, maps };
}

/** The supply nets a thermal run could heat (named like a supply, with copper). */
export const railCandidates = (m: BoardModel): string[] => Array.from(new Set(m.tracks.map((t) => t.net || "").concat(m.fills.map((f) => f.net || "")))).filter((n) => n && !isGround(n) && isSupply(n)).sort();

/** The range the map's colours span: ambient to the hottest copper on any layer, so the layers compare. */
export function thermalRange(r: ThermalResult): [number, number] { return [r.ambient_c, Math.max(r.max.c, r.ambient_c + 0.1)]; }

/** One layer's temperature as SVG, with the outline, the hot parts and a scale. */
export function thermalMapSvg(r: ThermalResult, layer?: string, opts: { width?: number; outline?: Pt[][]; buckets?: number; colors?: { bg?: string; text?: string } } = {}): string {
  const mp = r.maps.find((q) => q.layer === layer) || r.maps[0]; if (!mp) return "";
  const [lo, hi] = thermalRange(r); const span = hi - lo || 1; const nb = opts.buckets || 28;
  let fx0 = mp.x0, fy0 = mp.y0, fx1 = mp.x0 + mp.nx * mp.h, fy1 = mp.y0 + mp.ny * mp.h;
  if (opts.outline && opts.outline.length) { fx0 = fy0 = Infinity; fx1 = fy1 = -Infinity; for (const rr of opts.outline) for (const q of rr) { fx0 = Math.min(fx0, q[0]); fy0 = Math.min(fy0, q[1]); fx1 = Math.max(fx1, q[0]); fy1 = Math.max(fy1, q[1]); } }
  fx0 -= 1; fy0 -= 1; fx1 += 1; fy1 += 1;
  const px = opts.width || 900; const sc = px / (fx1 - fx0); const legend = 76; const H = Math.max((fy1 - fy0) * sc, 160);
  const X = (x: number) => ((x - fx0) * sc).toFixed(1), Y = (y: number) => ((y - fy0) * sc).toFixed(1);
  const bucket = (v: number) => Math.min(nb - 1, Math.max(0, Math.floor((v - lo) / span * nb)));
  const colour = (b: number) => { const [cr, cg, cb] = ramp((b + 0.5) / nb); return `rgb(${cr},${cg},${cb})`; };
  const k = Math.max(1, Math.ceil(Math.max(mp.nx, mp.ny) / 400)); const rects: string[] = [];
  for (let j = 0; j < mp.ny; j += k) {
    let run: { b: number; i0: number } | null = null;
    const flush = (i: number) => { if (!run) return; rects.push(`<rect x="${X(mp.x0 + run.i0 * mp.h)}" y="${Y(mp.y0 + j * mp.h)}" width="${((i - run.i0) * mp.h * sc + 0.6).toFixed(1)}" height="${(k * mp.h * sc + 0.6).toFixed(1)}" fill="${colour(run.b)}"/>`); run = null; };
    for (let i = 0; i < mp.nx; i += k) {
      let v = NaN; for (let dj = 0; dj < k && j + dj < mp.ny; dj++) for (let di = 0; di < k && i + di < mp.nx; di++) { const q = mp.t[(j + dj) * mp.nx + i + di]; if (isFinite(q) && !(q <= v)) v = q; }
      if (!isFinite(v)) { flush(i); continue; } const b = bucket(v); if (run && run.b !== b) flush(i); if (!run) run = { b, i0: i };
    }
    flush(mp.nx);
  }
  const bg = (opts.colors && opts.colors.bg) || "#111", ink = (opts.colors && opts.colors.text) || "#ddd";
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const outline = (opts.outline || []).map((rr) => `<path d="M${rr.map((q) => `${X(q[0])},${Y(q[1])}`).join("L")}" fill="none" stroke="#9a9a9a" stroke-width="1"/>`).join("");
  const marks = r.parts.filter((p) => p.watts > 0 || p.over).slice(0, 20).map((p) => `<circle cx="${X(p.at[0])}" cy="${Y(p.at[1])}" r="4" fill="none" stroke="${p.over ? "#ff4040" : "#fff"}" stroke-width="1.5"/><text x="${(Number(X(p.at[0])) + 6).toFixed(1)}" y="${(Number(Y(p.at[1])) - 6).toFixed(1)}" fill="#fff" stroke="#000" stroke-width="2" paint-order="stroke">${esc(p.ref)} ${p.temp_c.toFixed(0)}°</text>`).join("");
  const stops = Array.from({ length: 11 }, (_, i) => { const [cr, cg, cb] = ramp(1 - i / 10); return `<stop offset="${i / 10}" stop-color="rgb(${cr},${cg},${cb})"/>`; }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${(px + legend).toFixed(0)}" height="${H.toFixed(0)}" viewBox="0 0 ${(px + legend).toFixed(0)} ${H.toFixed(0)}" font-family="sans-serif" font-size="11">` +
    `<rect width="100%" height="100%" fill="${bg}"/><g shape-rendering="crispEdges">${rects.join("")}</g>${outline}${marks}` +
    `<text x="6" y="14" fill="${ink}">${esc(`Temperature, ${mp.layer} (${r.ambient_c} C air, ${r.heat.total_w} W)`)}</text>` +
    `<defs><linearGradient id="th-g" x1="0" y1="0" x2="0" y2="1">${stops}</linearGradient></defs>` +
    `<rect x="${px + 12}" y="10" width="14" height="${(H - 30).toFixed(0)}" fill="url(#th-g)"/>` +
    `<text x="${px + 30}" y="18" fill="${ink}">${hi.toFixed(1)}</text><text x="${px + 30}" y="${(H - 22).toFixed(0)}" fill="${ink}">${lo.toFixed(1)}</text>` +
    `<text x="${px + 12}" y="${(H - 6).toFixed(0)}" fill="${ink}">°C</text></svg>`;
}

/** A few sentences for the top of the answer. */
export function thermalSummary(r: ThermalResult): string[] {
  const out: string[] = [];
  out.push(`${r.heat.total_w} W in all (${r.heat.parts_w} W from parts, ${r.heat.copper_w} W in the rails' copper) into ${r.air.airflow_ms ? `${r.air.airflow_ms} m/s of air` : "still air"} at ${r.ambient_c} C.`);
  out.push(`Hottest: ${r.max.c} C on ${r.max.layer} near (${r.max.at[0]}, ${r.max.at[1]})${r.hotspots[0] && r.hotspots[0].near ? `, at ${r.hotspots[0].near}` : ""}.`);
  const hotPart = r.parts[0]; if (hotPart) out.push(`Closest to its limit: ${hotPart.ref} at ${hotPart.temp_c} C of ${hotPart.max_c} C (${hotPart.margin_c} K ${hotPart.over ? "over" : "to spare"}).`);
  for (const rl of r.rails) if (rl.drop_mv_cold > 0) out.push(`${rl.net}: ${rl.drop_mv} mV drop hot (${rl.drop_mv_cold} mV cold), copper up to ${rl.copper_max_c} C.`);
  return out;
}

export { IrError };
