// pcbdialogs/thermal3d — Inspect > 3D Thermal Simulation...: the board and its parts solved in 3D for their steady
// temperature (pcbnew/analysis/thermal_3d.cpp, kind "thermal3d" of the shared C++ engine; the same code the desktop
// dialog runs).  There is no TypeScript copy of the solver: without the engine the dialog says so.
//
// Laid out like the other Inspect dialogs: settings on the left, the answer on the right in pages (result, 3D view,
// maps, parts with their thermal resistances, coupling with what-if powers, sweep), the chosen map over the board.
import { E } from "../state";
import { overlayHooks } from "../overlays";
import { focusOnLocation } from "./find";
import { box, checkField, download, grid, h, note, notebook, numField, openDialog, selectField, textField, type Field, type GridApi } from "./ui";
import { heatPanel } from "./design-inputs";
import { engineAnalysis, engineHasAnalysis, engineSync, engineUsable } from "../../engine/bridge";

type Pt = [number, number];

/** The answer of kind "thermal3d" (thermal_3d.cpp Thermal3dJson). */
export interface T3Map { layer: string; x0: number; y0: number; h: number; nx: number; ny: number; v: (number | null)[] }
export interface T3Part {
  ref: string; value: string; package: string; watts: number; power_from: string; height_mm: number; height_from: string;
  junction_c?: number; junction_mean_c?: number; case_c: number | null; board_c: number | null; limit_c: number; limit_from: string;
  margin_c: number; over: boolean; at: Pt; back: boolean; heatsink?: boolean;
  thermal?: { theta_ja: number; psi_jt: number | null; psi_jb: number | null; psi_ba: number | null; to_air_from_body_pct: number; to_board_pct: number };
}
export interface T3View { ref: string; c: Pt; u: Pt; hu: number; hv: number; z0: number; z1: number; back: boolean; top_c: number; max_c: number }
export interface T3Result {
  ok: boolean; ambient_c: number; airflow_ms: number; orientation: string;
  max: { c: number; ref: string }; board_max: { c: number; at: Pt; layer: string };
  parts: T3Part[]; rails: { net: string; current_a: number; drop_mv: number | null; drop_pct: number | null; power_mw: number; ok: boolean }[];
  heat: { parts_w: number; copper_w: number; sources_w: number; in_w: number; to_air_w: number; convection_w: number; radiation_w: number; board_faces_w: number; part_bodies_w: number; sinks: { name: string; w: number }[] };
  coupling: { refs?: string[]; k_per_w?: number[][]; offset_c?: number[]; note?: string };
  grid: { nx: number; ny: number; nz: number; cells: number; unknowns: number; min_mm: number };
  solver: { rounds: number; cg_iterations: number; residual: number; settled: boolean; rail_passes: number; seconds: number };
  stackup: string; findings: { rule: string; level: string; text: string; at?: Pt }[]; assumed: string[]; notes: string[]; summary: string[];
  maps?: T3Map[]; view?: T3View[];
  section?: { axis: string; at: number; along: number[]; z: number[]; c: (number | null)[][] };
  sweep?: { param: string; rows: { value: number; junction_c: Record<string, number>; hottest_c: number | null; board_max_c: number }[] };
  vtk?: string; error?: string;
}

/** Blue through green and yellow to red, for u in 0..1 (board_physics.cpp Ramp). */
export function ramp(u: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, isFinite(u) ? u : 0));
  const stops: [number, number, number][] = [[40, 60, 200], [30, 170, 220], [60, 200, 90], [240, 220, 40], [240, 120, 30], [220, 30, 30]];
  const x = t * (stops.length - 1); const i = Math.min(stops.length - 2, Math.floor(x)); const f = x - i;
  return [0, 1, 2].map((k) => Math.round(stops[i][k] + (stops[i + 1][k] - stops[i][k]) * f)) as [number, number, number];
}

/** "U1=0.8, U3=250mW" as { U1: 0.8, U3: 0.25 }. */
export function parseValues(text: string, unit: "W" | "A" | "C" | "K/W" | "mm"): Record<string, number> | undefined {
  const out: Record<string, number> = {}; let any = false;
  const u = unit === "C" ? "°?C" : unit === "K/W" ? "K\\/W" : unit;
  const re = new RegExp(`^\\s*([^=:,;\\s]+)\\s*[=:]\\s*([\\d.eE+-]+)\\s*(m?)\\s*(?:${u})?\\s*$`, "i");
  for (const part of text.split(/[,;\n]+/)) {
    const m = re.exec(part); if (!m) continue;
    const v = Number(m[2]) * (m[3] && (unit === "W" || unit === "A") ? 1e-3 : 1);
    if (isFinite(v)) { out[m[1]] = v; any = true; }
  }
  return any ? out : undefined;
}

/** "U1=QFN, U2=bga" as { U1: "exposed_pad", U2: "bga" }. */
export function parsePackages(text: string): Record<string, string> | undefined {
  const names: Record<string, string> = { qfn: "exposed_pad", dfn: "exposed_pad", ep: "exposed_pad", exposed: "exposed_pad", exposed_pad: "exposed_pad", dpak: "exposed_pad",
    bga: "bga", lga: "bga", csp: "bare_die", wlcsp: "bare_die", die: "bare_die", bare_die: "bare_die", soic: "leaded", qfp: "leaded", sot: "leaded", leaded: "leaded",
    chip: "chip", passive: "chip", tht: "tht", module: "module", body: "body" };
  const out: Record<string, string> = {}; let any = false;
  for (const part of text.split(/[,;\n]+/)) {
    const m = /^\s*([^=:,;\s]+)\s*[=:]\s*([A-Za-z_]+)\s*$/.exec(part); if (!m) continue;
    const c = names[m[2].toLowerCase()]; if (c) { out[m[1]] = c; any = true; }
  }
  return any ? out : undefined;
}

const fmt = (v: number | null | undefined, d = 2): string => (typeof v === "number" && isFinite(v) ? String(Math.round(v * 10 ** d) / 10 ** d) : "");
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const row = (label: string, f: { el: HTMLElement }): HTMLElement => h("div", { style: "display:grid;grid-template-columns:150px 1fr;gap:6px;align-items:center;margin:3px 0" }, h("label", null, label), f.el);
function requestRender(ctx: ToolCtx): void { try { ctx.requestRender(); } catch { /* the canvas is not up */ } }

// ---------------------------------------------------------------- the map over the board
interface T3Overlay { res: T3Result; layer: string; show: boolean; image: HTMLCanvasElement | null; key: string; range: [number, number]; sel: Pt | null }
let ov: T3Overlay | null = null; let hooked = false;

function mapImage(mp: T3Map, range: [number, number], alpha = 210): HTMLCanvasElement | null {
  const cv = document.createElement("canvas"); cv.width = mp.nx; cv.height = mp.ny; const c2 = cv.getContext("2d"); if (!c2) return null;
  const img = c2.createImageData(mp.nx, mp.ny); const [lo, hi] = range; const span = hi - lo || 1;
  for (let k = 0; k < mp.v.length; k++) {
    const v = mp.v[k]; if (v === null || !isFinite(v)) continue;
    const [r, g, b] = ramp((v - lo) / span); img.data[k * 4] = r; img.data[k * 4 + 1] = g; img.data[k * 4 + 2] = b; img.data[k * 4 + 3] = alpha;
  }
  c2.putImageData(img, 0, 0); return cv;
}

function drawT3(g: CanvasRenderingContext2D): void {
  const o = ov; if (!o || !o.show || !o.res.maps) return;
  const mp = o.res.maps.find((m) => m.layer === o.layer); if (!mp) return;
  if (!o.image || o.key !== o.layer) { o.image = mapImage(mp, o.range); o.key = o.layer; }
  g.save();
  if (o.image) { g.imageSmoothingEnabled = true; g.drawImage(o.image, mp.x0, mp.y0, mp.nx * mp.h, mp.ny * mp.h); }
  for (const p of o.res.parts) {
    if (!(p.watts > 0) && !p.over) continue;
    g.strokeStyle = p.over ? "rgba(255,60,60,1)" : "rgba(255,255,255,0.95)"; g.lineWidth = 0.1; g.beginPath(); g.arc(p.at[0], p.at[1], 0.8, 0, Math.PI * 2); g.stroke();
  }
  if (o.sel) { g.strokeStyle = "rgba(90,200,255,1)"; g.lineWidth = 0.15; g.beginPath(); g.arc(o.sel[0], o.sel[1], 1.3, 0, Math.PI * 2); g.stroke(); }
  g.restore();
}

function rangeOf(res: T3Result): [number, number] {
  let lo = res.ambient_c, hi = res.ambient_c + 1;
  for (const m of res.maps || []) for (const v of m.v) if (v !== null && isFinite(v)) hi = Math.max(hi, v);
  for (const p of res.parts) if (p.junction_c !== undefined) hi = Math.max(hi, p.junction_c);
  return [lo, hi];
}

// ---------------------------------------------------------------- the 3D view: an orthographic picture on a 2D canvas
/** Draws the board (its top and bottom surface maps) and every part's body coloured by temperature, turned by az/el. */
export function drawView3d(cv: HTMLCanvasElement, res: T3Result, az: number, el: number, range: [number, number], colors: { bg: string; text: string }): void {
  const g = cv.getContext("2d"); if (!g || !res.maps) return;
  const W = cv.width, H = cv.height; g.fillStyle = colors.bg; g.fillRect(0, 0, W, H);
  const top = res.maps.find((m) => m.layer === "Top surface"), bot = res.maps.find((m) => m.layer === "Bottom surface");
  const base = top || res.maps[0]; if (!base) return;
  const x0 = base.x0, y0 = base.y0, x1 = base.x0 + base.nx * base.h, y1 = base.y0 + base.ny * base.h;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2; const thick = 1.6;
  const ca = Math.cos(az), sa = Math.sin(az), ce = Math.cos(el), se = Math.sin(el);
  // board x right, y towards the viewer (KiCad's y down), z up; screen: rotate about z by az, tilt by el
  const proj = (x: number, y: number, z: number): [number, number, number] => {
    const X = (x - cx) * ca - (y - cy) * sa, Y = (x - cx) * sa + (y - cy) * ca;
    return [X, Y * se - z * ce, Y * ce + z * se];
  };
  const span = Math.max(x1 - x0, y1 - y0) * 1.25; const s = Math.min(W, H) / span;
  const toScreen = (p: [number, number, number]): Pt => [W / 2 + p[0] * s, H / 2 + p[1] * s];
  const [lo, hi] = range; const col = (t: number, shade = 1): string => { const [r, gg, b] = ramp((t - lo) / (hi - lo || 1)); return `rgb(${Math.round(r * shade)},${Math.round(gg * shade)},${Math.round(b * shade)})`; };

  // a face: its corners in board space, a fill; drawn far to near
  interface Face { pts: [number, number, number][]; fill: string | HTMLCanvasElement; depth: number; map?: T3Map; z?: number }
  const faces: Face[] = [];
  const seeTop = se >= 0;
  const surface = seeTop ? top : bot; const zS = seeTop ? 0 : -thick;
  if (surface) {
    const img = mapImage(surface, range, 255);
    if (img) faces.push({ pts: [[x0, y0, zS], [x1, y0, zS], [x0, y1, zS]], fill: img, depth: -1e9, map: surface, z: zS });
  }
  for (const v of res.view || []) {
    if (v.back === seeTop) continue;   // the far side's parts are hidden by the board
    const vx = -v.u[1], vy = v.u[0];
    const corner = (a: number, b: number, z: number): [number, number, number] => [v.c[0] + a * v.u[0] + b * vx, v.c[1] + a * v.u[1] + b * vy, z];
    const za = v.back ? -thick - v.z0 : v.z0, zb = v.back ? -thick - v.z1 : v.z1;
    const ring = [[-v.hu, -v.hv], [v.hu, -v.hv], [v.hu, v.hv], [-v.hu, v.hv]] as const;
    const cap = ring.map(([a, b]) => corner(a, b, zb));
    faces.push({ pts: cap, fill: col(v.top_c), depth: 0 });
    for (let i = 0; i < 4; i++) {
      const [a, b] = ring[i], [c, d] = ring[(i + 1) % 4];
      faces.push({ pts: [corner(a, b, za), corner(c, d, za), corner(c, d, zb), corner(a, b, zb)], fill: col((v.top_c + v.max_c) / 2, 0.82), depth: 0 });
    }
  }
  for (const f of faces) if (f.depth !== -1e9) f.depth = f.pts.reduce((acc, p) => acc + proj(p[0], p[1], p[2])[2], 0) / f.pts.length;
  faces.sort((a, b) => a.depth - b.depth);
  // nearer faces have a larger depth along the view; the board goes first
  for (const f of faces) {
    if (typeof f.fill !== "string" && f.map) {
      const m = f.map; const p0 = toScreen(proj(f.pts[0][0], f.pts[0][1], f.pts[0][2])), p1 = toScreen(proj(f.pts[1][0], f.pts[1][1], f.pts[1][2])), p2 = toScreen(proj(f.pts[2][0], f.pts[2][1], f.pts[2][2]));
      g.save(); g.imageSmoothingEnabled = true;
      g.setTransform((p1[0] - p0[0]) / m.nx, (p1[1] - p0[1]) / m.nx, (p2[0] - p0[0]) / m.ny, (p2[1] - p0[1]) / m.ny, p0[0], p0[1]);
      g.drawImage(f.fill, 0, 0); g.restore();
      continue;
    }
    const sp = f.pts.map((p) => toScreen(proj(p[0], p[1], p[2])));
    g.beginPath(); g.moveTo(sp[0][0], sp[0][1]); for (let i = 1; i < sp.length; i++) g.lineTo(sp[i][0], sp[i][1]); g.closePath();
    g.fillStyle = f.fill as string; g.fill(); g.strokeStyle = "rgba(0,0,0,0.35)"; g.lineWidth = 0.6; g.stroke();
  }
  // the colour scale
  const bw = 12, bh = Math.min(200, H - 40), bx = W - 54, by = 20;
  for (let i = 0; i < bh; i++) { const [r, gg, b] = ramp(1 - i / bh); g.fillStyle = `rgb(${r},${gg},${b})`; g.fillRect(bx, by + i, bw, 1); }
  g.fillStyle = colors.text; g.font = "11px sans-serif"; g.fillText(`${fmt(hi, 1)} °C`, bx - 6, by - 6); g.fillText(`${fmt(lo, 1)} °C`, bx - 6, by + bh + 14);
}

// ---------------------------------------------------------------- the dialog
const saved = { powers: "", rails: "", sources: "", ambient: 25, airflow: 0, flowDir: "x", orientation: "flat", heatsinks: "", coldPlate: false, plateSide: "bottom", plateTemp: 25,
  clamps: "", insulate: "", resolution: "normal", bodies: "all", heights: "", packages: "", limits: "", boardMax: 105, couple: true, show: true,
  sweepParam: "ambient_c", sweepValues: "25, 40, 55, 70" };

export function thermal3dRequest(): Record<string, unknown> {
  const clamps = saved.clamps.split(/;+/).map((s) => s.trim()).filter(Boolean).map((s) => {
    const n = s.split(/[\s,]+/).map(Number); return { x: n[0], y: n[1], r: isFinite(n[2]) ? n[2] : 2.5, temp_c: isFinite(n[3]) ? n[3] : saved.ambient };
  }).filter((c) => isFinite(c.x) && isFinite(c.y));
  const heatsinks = Object.entries(parseValues(saved.heatsinks, "K/W") || {}).map(([ref, r]) => ({ ref, r_sa: r }));
  const sources = saved.sources.split(/;+/).map((s) => s.trim()).filter(Boolean).map((s) => {
    const m = /^([\w.&]+)\s+([\d.+-]+)\s+([\d.+-]+)\s+([\d.+-]+)\s+([\d.+-]+)\s*[=:]\s*([\d.eE+-]+)\s*(m?)W?$/i.exec(s);
    return m ? { layer: m[1], x0: +m[2], y0: +m[3], x1: +m[4], y1: +m[5], watts: +m[6] * (m[7] ? 1e-3 : 1) } : null;
  }).filter(Boolean);
  const rq: Record<string, unknown> = {
    kind: "thermal3d", maps: true, view: true, ambient_c: saved.ambient, airflow_ms: saved.airflow, airflow_dir: saved.flowDir, orientation: saved.orientation,
    resolution: saved.resolution, bodies: saved.bodies, couple: saved.couple, board_max_c: saved.boardMax,
    powers: parseValues(saved.powers, "W"), rails: parseValues(saved.rails, "A"), limits: parseValues(saved.limits, "C"), heights: parseValues(saved.heights, "mm"), packages: parsePackages(saved.packages),
  };
  if (heatsinks.length) rq.heatsinks = heatsinks;
  if (clamps.length) rq.clamps = clamps;
  if (sources.length) rq.sources = sources;
  if (saved.coldPlate) rq.cold_plate = { side: saved.plateSide, temp_c: saved.plateTemp };
  const ins = saved.insulate.split(/[\s,]+/).filter((s) => s === "top" || s === "bottom");
  if (ins.length) rq.insulate = ins;
  return rq;
}

export function openThermal3d(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb") { ctx.toast("3D Thermal Simulation needs a board"); return; }
  if (!hooked) { hooked = true; overlayHooks.push(drawT3); }

  // the parts' power, limits and the rails' currents worked out from the design and its datasheets (design-inputs.ts)
  const heat = heatPanel((at) => focus(at));
  const sources = textField(saved.sources, { key: "sources", placeholder: "F.Cu x0 y0 x1 y1 = 0.5W; ..." });
  const couple = checkField(saved.couple, "Couple with the DC drop", { key: "couple" });
  const ambient = numField(saved.ambient, { key: "ambient", digits: 1 });
  const airflow = numField(saved.airflow, { key: "airflow", digits: 2 });
  const flowDir = selectField(saved.flowDir, [["x", "Along x"], ["y", "Along y"]], { key: "flowdir" });
  const orientation = selectField(saved.orientation, [["flat", "Flat (components up)"], ["vertical", "Standing (top edge up)"]], { key: "orient" });
  const heatsinks = textField(saved.heatsinks, { key: "heatsinks", placeholder: "U1=12 (K/W to the air)" });
  const coldPlate = checkField(saved.coldPlate, "Cold plate", { key: "plate" });
  const plateSide = selectField(saved.plateSide, [["bottom", "Under the board"], ["top", "Over the board"]], { key: "plateside" });
  const plateTemp = numField(saved.plateTemp, { key: "platetemp", digits: 1 });
  const clamps = textField(saved.clamps, { key: "clamps", placeholder: "x y r °C; ... (mounting holes to a chassis)" });
  const insulate = textField(saved.insulate, { key: "insulate", placeholder: "bottom (an insulated face)" });
  const resolution = selectField(saved.resolution, [["coarse", "Coarse (fast)"], ["normal", "Normal"], ["fine", "Fine"], ["extra_fine", "Extra fine (slow)"]], { key: "res" });
  const bodies = selectField(saved.bodies, [["all", "Every part's body"], ["powered", "Only the parts that make heat"]], { key: "bodies" });
  const heights = textField(saved.heights, { key: "heights", placeholder: "J1=8.5 (mm, else Height field or 3D model)" });
  const packages = textField(saved.packages, { key: "packages", placeholder: "U1=qfn, U2=bga, U3=soic (else from the footprint)" });
  const boardMax = numField(saved.boardMax, { key: "boardmax", digits: 1 });
  const layer: Field<string> & { fill(o: [string, string][]): void } = (() => {
    const input = h("k-select", { "data-k": "t3layer" }) as HTMLSelectElement;
    const fill = (o: [string, string][]): void => { input.replaceChildren(...o.map(([v, t]) => h("option", { value: v }, t))); };
    fill([["", "(after a run)"]]); input.addEventListener("change", () => restyle());
    return { el: input, input, get: () => input.value, set: (v: string) => { input.value = v; }, fill };
  })();
  const show = checkField(saved.show, "Show the map on the board", { key: "show", onChange: (v) => { if (ov) ov.show = v; requestRender(ctx); } });

  const summary = h("div", { style: "font-size:12px;line-height:1.5;min-height:36px" }, "The parts' power and the rails' current are worked out from the design and its datasheets; type over any of them, then run.");
  const findingsEl = h("div", { style: "font-size:12px;line-height:1.5" });
  const viewCanvas = h("canvas", { width: 680, height: 430, style: "width:100%;max-width:680px;cursor:grab;border-radius:4px" }) as HTMLCanvasElement;
  const mapPicture = h("canvas", { width: 680, height: 430, style: "width:100%;max-width:680px" }) as HTMLCanvasElement;
  const sectionCanvas = h("canvas", { width: 680, height: 220, style: "width:100%;max-width:680px" }) as HTMLCanvasElement;
  const sectionAxis = selectField<string>("x", [["x", "Plane x ="], ["y", "Plane y ="]], { key: "secaxis" });
  const sectionAt = numField(0, { key: "secat", digits: 3 });
  let res: T3Result | null = null; let range: [number, number] = [25, 26]; let az = -0.6, el = 0.75; let runBtn: HTMLButtonElement | null = null;
  const focus = (at: Pt): void => { if (ov) ov.sel = at; focusOnLocation(at[0], at[1]); requestRender(ctx); };
  const tok = (n: string, d: string): string => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || d;

  const partGrid: GridApi = grid([
    { label: "Part", key: "ref", type: "ro" }, { label: "Package", key: "pkg", type: "ro" }, { label: "Power", key: "w", type: "ro" }, { label: "Junction", key: "tj", type: "ro" },
    { label: "Case", key: "tc", type: "ro" }, { label: "Board", key: "tb", type: "ro" }, { label: "θJA", key: "ja", type: "ro" }, { label: "ΨJT", key: "jc", type: "ro" },
    { label: "ΨJB", key: "jb", type: "ro" }, { label: "To board", key: "tob", type: "ro" }, { label: "Limit", key: "lim", type: "ro" }, { label: "Margin", key: "margin", type: "ro" }, { label: "", key: "over", type: "ro" },
  ], [], { ro: true, height: "300px", key: "t3-parts", onSelect: (i) => { const p = res && res.parts[i]; if (p) focus(p.at); } });
  const couplingHost = h("div", { style: "overflow:auto;font-size:12px" });
  const sweepParam = selectField(saved.sweepParam, [["ambient_c", "Ambient (°C)"], ["airflow_ms", "Airflow (m/s)"], ["power_scale", "Power (x the given)"]], { key: "sweepparam" });
  const sweepValues = textField(saved.sweepValues, { key: "sweepvalues", placeholder: "25, 40, 55, 70" });
  const sweepHost = h("div", { style: "overflow:auto;font-size:12px" });

  const pull = (): void => {
    Object.assign(saved, { sources: sources.get(), ambient: ambient.get(), airflow: airflow.get(), flowDir: flowDir.get(), orientation: orientation.get(),
      heatsinks: heatsinks.get(), coldPlate: coldPlate.get(), plateSide: plateSide.get(), plateTemp: plateTemp.get(), clamps: clamps.get(), insulate: insulate.get(),
      resolution: resolution.get(), bodies: bodies.get(), heights: heights.get(), packages: packages.get(), boardMax: boardMax.get(), couple: couple.get(), show: show.get(),
      sweepParam: sweepParam.get(), sweepValues: sweepValues.get() });
  };

  const restyle = (): void => {
    if (!res || !res.maps) return; const ly = layer.get() || "Top surface";
    const keep = ov ? ov.sel : null;
    ov = { res, layer: ly, show: show.get(), image: null, key: "", range, sel: keep };
    const mp = res.maps.find((m) => m.layer === ly); const g = mapPicture.getContext("2d");
    if (g && mp) {
      g.fillStyle = tok("--bench", "#111"); g.fillRect(0, 0, mapPicture.width, mapPicture.height);
      const img = mapImage(mp, range, 255); const sc = Math.min(mapPicture.width / mp.nx, (mapPicture.height - 10) / mp.ny);
      if (img) { g.imageSmoothingEnabled = true; g.drawImage(img, (mapPicture.width - mp.nx * sc) / 2, 5, mp.nx * sc, mp.ny * sc); }
    }
    drawView3d(viewCanvas, res, az, el, range, { bg: tok("--bench", "#111"), text: tok("--ink", "#ddd") });
    requestRender(ctx);
  };

  const showCoupling = (): void => {
    const c = res && res.coupling; if (!c || !c.refs || !c.k_per_w || !c.offset_c) { couplingHost.textContent = "No part makes heat, or the coupling was not asked for."; return; }
    const refs = c.refs, M = c.k_per_w, off = c.offset_c;
    const watts = refs.map((r) => { const p = res && res.parts.find((x) => x.ref === r); return p ? p.watts : 0; });
    const inputs = refs.map((r, i) => { const inp = h("input", { type: "text", value: String(watts[i]), style: "width:64px" }) as HTMLInputElement; inp.addEventListener("input", () => update()); return inp; });
    const outs = refs.map(() => h("td", { style: "text-align:right;padding:2px 6px;font-weight:600" }));
    const update = (): void => {
      const w = inputs.map((x) => Number(x.value) || 0);
      outs.forEach((o, i) => { const t = off[i] + M[i].reduce((s, k, j) => s + k * w[j], 0); o.textContent = `${fmt(t, 1)} °C`; });
    };
    const head = h("tr", null, h("th", { style: "text-align:left;padding:2px 6px" }, "Rise of ↓ per W in →"), ...refs.map((r) => h("th", { style: "padding:2px 6px" }, r)), h("th", { style: "padding:2px 6px" }, "What-if power (W)"), h("th", { style: "padding:2px 6px" }, "Junction"));
    const rows = refs.map((r, i) => h("tr", null, h("td", { style: "padding:2px 6px" }, r), ...M[i].map((k, j) => h("td", { style: `text-align:right;padding:2px 6px;${i === j ? "font-weight:600" : ""}` }, `${fmt(k, 2)}`)), h("td", { style: "padding:2px 6px" }, inputs[i]), outs[i]));
    couplingHost.replaceChildren(h("table", { style: "border-collapse:collapse" }, head, ...rows), h("div", { style: "color:var(--muted);margin-top:6px" }, "K/W: how many kelvin a watt in the column's part raises the row's junction, the diagonal its own θJA on this board. Change the powers to see the junctions without a new run (the air's coefficients stay as this run left them)."));
    update();
  };

  const showSweep = (r: T3Result): void => {
    const s = r.sweep; if (!s) { sweepHost.textContent = ""; return; }
    const refs = Array.from(new Set(s.rows.flatMap((x) => Object.keys(x.junction_c))));
    sweepHost.replaceChildren(h("table", { style: "border-collapse:collapse" },
      h("tr", null, h("th", { style: "padding:2px 6px" }, s.param), ...refs.map((x) => h("th", { style: "padding:2px 6px" }, `${x} (°C)`)), h("th", { style: "padding:2px 6px" }, "Board max (°C)")),
      ...s.rows.map((x) => h("tr", null, h("td", { style: "padding:2px 6px" }, String(x.value)), ...refs.map((k) => h("td", { style: "text-align:right;padding:2px 6px" }, fmt(x.junction_c[k], 1))), h("td", { style: "text-align:right;padding:2px 6px" }, fmt(x.board_max_c, 1))))));
  };

  const drawSection = (r: T3Result): void => {
    const s = r.section; const g = sectionCanvas.getContext("2d"); if (!g) return;
    g.fillStyle = tok("--bench", "#111"); g.fillRect(0, 0, sectionCanvas.width, sectionCanvas.height); if (!s) return;
    const a0 = s.along[0], a1 = s.along[s.along.length - 1], z0 = s.z[0], z1 = s.z[s.z.length - 1];
    // z is thin: stretched so the board and the parts both show
    const W = sectionCanvas.width - 20, H = sectionCanvas.height - 20; const sx = W / (a1 - a0), sz = H / (z1 - z0);
    for (let k = 0; k < s.c.length; k++) for (let i = 0; i < s.c[k].length; i++) {
      const v = s.c[k][i]; if (v === null) continue; const [rr, gg, b] = ramp((v - range[0]) / (range[1] - range[0] || 1));
      g.fillStyle = `rgb(${rr},${gg},${b})`;
      g.fillRect(10 + (s.along[i] - a0) * sx, 10 + H - (s.z[k + 1] - z0) * sz, Math.max(1, (s.along[i + 1] - s.along[i]) * sx), Math.max(1, (s.z[k + 1] - s.z[k]) * sz));
    }
  };

  const solve = async (extra: Record<string, unknown> = {}): Promise<T3Result | null> => {
    // the engine may still be starting (it loads in the background with the editor): wait for it
    if (engineUsable() && !engineHasAnalysis("thermal3d")) await engineSync();
    if (!engineHasAnalysis("thermal3d")) throw new Error("3D Thermal Simulation runs on the board engine, which is not loaded here yet. Reload the editor with the engine on, or run it in the desktop app (Inspect > 3D Thermal Simulation).");
    const given = heat.options();
    // with the grids filled the engine takes them as they stand; before the design is read it works them out itself
    const a = await engineAnalysis({ ...thermal3dRequest(), ...(given.powers ? { powers: given.powers, limits: given.limits, rails: given.rails, auto: false } : {}), ...extra } as { kind: string });
    if (!a) throw new Error("The board engine did not answer.");
    if (typeof a.error === "string") throw new Error(a.error);
    return a as unknown as T3Result;
  };

  const run = async (): Promise<void> => {
    pull(); summary.textContent = "Solving in 3D…"; if (runBtn) runBtn.disabled = true;
    await new Promise((r) => setTimeout(r, 30));
    try {
      const r = await solve(); if (!r) return; res = r; range = rangeOf(r);
      summary.replaceChildren(h("div", { style: `font-weight:600;color:${r.ok ? "var(--ok, #2a8a3a)" : "var(--danger, #c33)"}` }, r.ok ? "Within limits" : "Too hot"),
        ...r.summary.map((t) => h("div", null, t)),
        ...r.assumed.map((t) => h("div", { style: "color:var(--muted)" }, `Assumed: ${t}`)),
        h("div", { style: "color:var(--muted)" }, `${r.grid.nx} × ${r.grid.ny} × ${r.grid.nz} cells (finest ${r.grid.min_mm} mm), ${r.grid.unknowns} unknowns, ${r.solver.rounds} rounds with the air${r.solver.settled ? "" : " (not settled)"}, ${r.solver.seconds} s. Convection ${fmt(r.heat.convection_w, 3)} W, radiation ${fmt(r.heat.radiation_w, 3)} W. Stackup: ${r.stackup}.`));
      findingsEl.replaceChildren(...r.findings.map((x) => h("div", { style: `color:${x.level === "error" ? "var(--danger, #c33)" : x.level === "warning" ? "var(--warn, #b7791f)" : "inherit"};cursor:${x.at ? "pointer" : "default"}`, onclick: () => { if (x.at) focus(x.at); } }, x.text)),
        ...r.notes.map((t) => h("div", { style: "color:var(--muted)" }, t)));
      partGrid.setRows(r.parts.map((p) => ({ ref: p.ref, pkg: p.package.replace("_", " "), w: p.watts ? `${fmt(p.watts * 1000, 0)} mW` : "", tj: p.junction_c !== undefined ? `${fmt(p.junction_c, 1)} °C` : "",
        tc: p.case_c !== null ? `${fmt(p.case_c, 1)} °C` : "", tb: p.board_c !== null ? `${fmt(p.board_c, 1)} °C` : "", ja: p.thermal ? `${fmt(p.thermal.theta_ja, 1)}` : "",
        jc: p.thermal && p.thermal.psi_jt !== null ? fmt(p.thermal.psi_jt, 1) : "", jb: p.thermal && p.thermal.psi_jb !== null ? fmt(p.thermal.psi_jb, 1) : "",
        tob: p.thermal ? `${fmt(p.thermal.to_board_pct, 0)} %` : "", lim: `${fmt(p.limit_c, 0)} °C`, margin: `${fmt(p.margin_c, 1)} K`, over: p.over ? "Over" : p.margin_c < 10 ? "Close" : "" })));
      const keep = layer.get(); const opts = (r.maps || []).map((m) => [m.layer, m.layer] as [string, string]);
      layer.fill(opts); layer.set(opts.some(([v]) => v === keep) ? keep : "Top surface");
      showCoupling(); restyle();
    } catch (e) { res = null; ov = null; requestRender(ctx); summary.replaceChildren(h("div", { style: "color:var(--danger, #c33)" }, errorText(e))); }
    if (runBtn) runBtn.disabled = false;
  };

  const runSweep = async (): Promise<void> => {
    pull(); sweepHost.textContent = "Sweeping…";
    try {
      const values = saved.sweepValues.split(/[\s,;]+/).map(Number).filter((v) => isFinite(v));
      const r = await solve({ sweep: { param: saved.sweepParam, values }, maps: false, view: false, coupling: false });
      if (r) showSweep(r);
    } catch (e) { sweepHost.textContent = errorText(e); }
  };

  const runSection = async (): Promise<void> => {
    try { const r = await solve({ section: { axis: sectionAxis.get(), at: sectionAt.get() }, maps: false, view: false, coupling: false }); if (r) drawSection(r); }
    catch (e) { ctx.toast(errorText(e)); }
  };

  const exportVtk = async (): Promise<void> => {
    try {
      const r = await solve({ vtk: true, maps: false, view: false, coupling: false }); if (!r || !r.vtk) return;
      download("board-thermal.vtr", r.vtk, "application/xml");
    } catch (e) { ctx.toast(errorText(e)); }
  };

  const report = (): void => {
    if (!res) { ctx.toast("Run it first"); return; }
    const r = res; const w = window.open("", "_blank"); if (!w) return;
    const view = viewCanvas.toDataURL("image/png"), map = mapPicture.toDataURL("image/png");
    const esc = (s: string): string => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c] as string));
    const rows = r.parts.map((p) => `<tr><td>${esc(p.ref)}</td><td>${esc(p.package)}</td><td>${fmt(p.watts * 1000, 0)}</td><td>${p.junction_c !== undefined ? fmt(p.junction_c, 1) : ""}</td><td>${fmt(p.case_c, 1)}</td><td>${fmt(p.board_c, 1)}</td><td>${p.thermal ? fmt(p.thermal.theta_ja, 1) : ""}</td><td>${fmt(p.limit_c, 0)}</td><td>${p.over ? "OVER" : ""}</td></tr>`).join("");
    w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Thermal report: board</title><style>body{font:12px sans-serif;margin:24px;color:#111}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:3px 6px;text-align:right}td:first-child,th:first-child{text-align:left}img{max-width:48%;margin-right:1%}</style></head><body>
<h2>3D thermal simulation: board</h2><p>${r.summary.map(esc).join("<br>")}</p><p>Ambient ${r.ambient_c} °C, airflow ${r.airflow_ms} m/s, board ${esc(r.orientation)}. Stackup: ${esc(r.stackup)}.</p>
<img src="${view}"><img src="${map}"><h3>Parts</h3><table><tr><th>Part</th><th>Package</th><th>mW</th><th>Junction °C</th><th>Case °C</th><th>Board °C</th><th>θJA K/W</th><th>Limit °C</th><th></th></tr>${rows}</table>
<h3>Findings</h3><ul>${r.findings.map((f) => `<li>${esc(f.text)}</li>`).join("") || "<li>None</li>"}</ul><h3>Assumed</h3><ul>${r.assumed.map((a) => `<li>${esc(a)}</li>`).join("") || "<li>Nothing</li>"}</ul>
<p style="color:#666">${r.grid.nx} × ${r.grid.ny} × ${r.grid.nz} cells, ${r.grid.unknowns} unknowns, ${r.solver.seconds} s. Junction.</p><script>setTimeout(()=>print(),300)</script></body></html>`);
    w.document.close();
  };

  // turn the 3D view by dragging
  let drag: Pt | null = null;
  viewCanvas.addEventListener("pointerdown", (e) => { drag = [e.clientX, e.clientY]; viewCanvas.setPointerCapture(e.pointerId); viewCanvas.style.cursor = "grabbing"; });
  viewCanvas.addEventListener("pointermove", (e) => {
    if (!drag || !res) return; az += (e.clientX - drag[0]) * 0.01; el = Math.max(-1.5, Math.min(1.5, el + (e.clientY - drag[1]) * 0.01)); drag = [e.clientX, e.clientY];
    drawView3d(viewCanvas, res, az, el, range, { bg: tok("--bench", "#111"), text: tok("--ink", "#ddd") });
  });
  viewCanvas.addEventListener("pointerup", () => { drag = null; viewCanvas.style.cursor = "grab"; });

  openDialog({
    title: "3D Thermal Simulation", width: 1180, height: 840, noOk: true, noEnter: true, modeless: true,
    extra: [{ label: "Export VTK...", fn: () => { void exportVtk(); } }, { label: "Report...", fn: report }, { label: "Run", fn: () => { void run(); } }],
    cancel: () => { ov = null; requestRender(ctx); return true; },
    build(body, dlg) {
      runBtn = Array.from(dlg.dialog.querySelectorAll<HTMLButtonElement>(".kd-foot > button")).find((b) => b.textContent === "Run") || null;
      const left = h("div", { style: "flex:0 0 340px;display:flex;flex-direction:column;gap:6px;overflow:auto" },
        box("Heat sources", heat.parts, row("Other heat:", sources)),
        box("Rail currents", heat.rails, couple.el),
        box("Air", row("Ambient (°C):", ambient), row("Airflow (m/s, 0 still):", airflow), row("Airflow direction:", flowDir), row("Board:", orientation)),
        box("Cooling", row("Heatsinks:", heatsinks), coldPlate.el, row("Plate side:", plateSide), row("Plate (°C):", plateTemp), row("Clamps:", clamps), row("Insulated faces:", insulate)),
        box("Model", row("Resolution:", resolution), row("Bodies:", bodies), row("Heights:", heights), row("Packages:", packages)),
        box("Limits", row("Board (°C):", boardMax)),
        box("Map", row("Layer:", layer), show.el),
        note("The board and its parts are solved in 3D for their steady temperature. Every copper layer is a slab of its own thickness whose copper follows the pours, pads and tracks; the laminate and the via barrels join them. Each part stands on its joints as a body from its Height field, 3D model or class, with its package inside (the die on its paddle, lead frame or substrate, the mould, the leads, the solder, the air under it). Heat goes into the die; every free face loses heat to the air by natural or forced convection and radiation, or to a heatsink, cold plate or clamp you give. Fill the zones first."));
      const pages = notebook([
        { label: "Result", build: (el) => el.append(box("Result", summary, findingsEl), box("Parts", partGrid.el)) },
        { label: "3D View", build: (el) => el.append(box("Drag to turn", viewCanvas)) },
        { label: "Maps", build: (el) => el.append(box("Map", mapPicture)) },
        { label: "Section", build: (el) => el.append(box("Section", h("div", { style: "display:flex;gap:6px;align-items:center;margin-bottom:6px" }, sectionAxis.el, sectionAt.el, h("button", { onclick: () => { void runSection(); } }, "Show")), sectionCanvas)) },
        { label: "Coupling", build: (el) => el.append(box("Coupling and what-if", couplingHost)) },
        { label: "Sweep", build: (el) => el.append(box("Sweep", row("Step:", sweepParam), row("Values:", sweepValues), h("button", { onclick: () => { void runSweep(); } }, "Run Sweep"), sweepHost)) },
      ], { fill: true, onShow: () => { if (res) restyle(); } });
      const right = h("div", { style: "flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px;overflow:auto" }, pages.el);
      body.append(h("div", { style: "display:flex;gap:10px;flex:1 1 auto;min-height:0" }, left, right));
    },
  });
}
