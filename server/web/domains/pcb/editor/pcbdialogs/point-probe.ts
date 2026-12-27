// pcbdialogs/point-probe — Inspect > Analyze Point and the board's right-click Analyze Point: the docked "Point
// Analysis" pane at the bottom of the board editor (the desktop's PANEL_POINT_PROBE AUI pane).  The point (mm, Y down)
// and the active copper layer go to the shared C++ engine (pcbnew/analysis/point_probe.cpp, kind "point_probe", the
// code the desktop and the MCP's simulate_power mode "point" run); the pane shows the answer's `values` rows grouped
// (Where, Stackup here, Line, DC, Thermal, Signal; estimates marked "~" with their source), its profile along the net
// from the source through the point, and pinned probes side by side with their deltas.  The canvas shows a crosshair
// at each probed point and the path as a thin outline; while the pane is open, hovering copper of a probed net shows a
// small readout at the cursor.  Nothing is computed here: the model (point-probe-model.ts) only formats the answer.
import { E } from "../state";
import { overlayHooks } from "../overlays";
import { showPane } from "../panes";
import { selectionItems, stage, worldMm } from "../gestures";
import { requestRender } from "../view";
import { toast } from "../util";
import { centerOn } from "../../dialogs/editor";
import { engineAnalysis, engineHasAnalysis, engineSync, engineUsable } from "../../engine/bridge";
import { BOARD_GAL_DEFAULT } from "../../canvas/colors";
import { PLOT_COLORS } from "../../sim/plot";
import { bitmapToggle } from "../../../../shared/components/kicon-dom";
import { h } from "./ui";
import { answerError, deltas, groupRows, headerOf, hoverText, plotModel, pointAlong, probeRequest, rowKey, seriesAt, formatNumber, displayName, GROUP_ORDER, type PlotModel, type ProbeAnswer, type ProbeRequestIn, type ProbeValue } from "./point-probe-model";

interface Probe { id: number; req: ProbeRequestIn; ans: ProbeAnswer | null; error: string | null; busy: boolean }
const S: { cur: Probe | null; pins: Probe[]; cmp: number[]; probeMode: boolean; n: number } = { cur: null, pins: [], cmp: [], probeMode: false, n: 0 };
const MAX_PINS = 6;
const PANE = "probe";
const DESKTOP = "Inspect > Analyze Point";

const CSS = `
.pp{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;font-size:var(--fs-sm);background:var(--paper);color:var(--ink)}
.pp-bar{display:flex;align-items:center;gap:8px;flex:none;height:28px;padding:0 6px;border-bottom:1px solid var(--line);background:var(--bench)}
.pp-bar .meta{display:flex;gap:12px;min-width:0;overflow:hidden;white-space:nowrap;font-family:var(--mono);font-size:var(--fs-xs);color:var(--ink-3)}
.pp-bar .meta b{font-weight:500;color:var(--ink)}
.pp-bar .sp{flex:1 1 auto}
.pp-bar .btn{height:22px;padding:0 8px}
.pp-main{display:grid;grid-template-columns:minmax(320px,520px) minmax(0,1fr);flex:1 1 auto;min-height:0}
.pp-rows{overflow:auto;min-height:0;border-right:1px solid var(--line);background:var(--panel)}
.pp table{border-collapse:collapse;width:100%}
.pp th,.pp td{height:20px;padding:0 6px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
.pp tbody td:first-child{white-space:normal;min-width:110px;padding-top:2px;padding-bottom:2px}
.pp thead th{position:sticky;top:0;z-index:1;background:var(--bench);font-weight:600}
.pp tr.grp td{background:var(--bench);font-weight:600}
.pp td.v{font-family:var(--mono);text-align:right}
.pp td.u{color:var(--ink-2);font-family:var(--mono)}
.pp td.src{color:var(--ink-3);font-size:var(--fs-xs)}
.pp tr.est td.v{color:var(--ink-2)}
.pp-right{display:flex;flex-direction:column;min-width:0;min-height:0;overflow:auto}
.pp-plot{flex:none;padding:6px 8px 2px}
.pp-plot svg{display:block;width:100%}
.pp-plot .cap{display:flex;justify-content:space-between;font-size:var(--fs-xs);color:var(--ink-3);margin:0 0 2px}
.pp-pins{flex:none;border-top:1px solid var(--line);padding:4px 8px 8px}
.pp-pins h4{margin:4px 0;font-size:var(--fs-sm);font-weight:600}
.pp-pins th .x{margin-left:6px;cursor:pointer;color:var(--ink-3)} .pp-pins th .x:hover{color:var(--err)}
.pp-pins th label{display:inline-flex;gap:4px;align-items:center;font-weight:500}
.pp-pins td.d{font-family:var(--mono);text-align:right;color:var(--ink)}
.pp-msg{padding:12px;color:var(--ink-3)}
.pp-notes{padding:4px 8px;color:var(--ink-3);font-size:var(--fs-xs)}
.pp-hover{position:fixed;z-index:60;pointer-events:none;padding:2px 6px;border:1px solid var(--line);border-radius:var(--r-1);background:var(--panel);color:var(--ink);font-family:var(--mono);font-size:var(--fs-xs);box-shadow:var(--shadow);white-space:nowrap}
.pp-hover[hidden]{display:none}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }

const rr = (): void => { try { requestRender(); } catch { /* the canvas is not up */ } };
const isBoard = (): boolean => { const d = E.kdoc as KDoc | null; return !!d && d.type === "pcb" && !(d as KDoc).fpEditor; };
const paneOpen = (): boolean => !!(E.panes as Record<string, boolean>)[PANE];

// ---------------------------------------------------------------- running the engine
/** The one selected copper item (track, arc, via, zone): the item the point is on, so the engine need not guess. */
function selectedCopper(): string | undefined {
  try {
    const its = selectionItems() as KItem[];
    if (its.length === 1 && ["segment", "track", "arc", "via", "zone"].includes(its[0].kind)) return its[0].id;
  } catch { /* no selection tool yet */ }
  return undefined;
}

async function solve(p: Probe): Promise<void> {
  p.busy = true; p.error = null; render();
  try {
    const kind = "point_probe";
    if (!engineUsable()) throw new Error(`Point Analysis runs on the board engine, which is not loaded here. Reload the editor with the engine on, or use the desktop app (${DESKTOP}).`);
    if (!engineHasAnalysis(kind)) await engineSync();
    if (!engineHasAnalysis(kind)) throw new Error("This board engine is older than the editor and has no Point Analysis yet. Reload the page to load the updated engine.");
    const a = (await engineAnalysis(probeRequest(p.req))) as ProbeAnswer | null;
    const err = answerError(a);
    if (err) throw new Error(err);
    p.ans = a;
  } catch (e) { p.ans = null; p.error = e instanceof Error ? e.message : String(e); }
  p.busy = false; render(); rr();
}

/** Probe the board at (x, y) mm: the pane opens and shows the answer. */
export async function probeAt(x: number, y: number, o: { layer?: string; item?: string } = {}): Promise<void> {
  if (!isBoard()) { toast("Point Analysis needs a board"); return; }
  css(); install();
  if (!paneOpen()) showPane(PANE, true);
  const p: Probe = { id: ++S.n, req: { x, y, layer: o.layer || (E.activeLayer as string) || undefined, item: o.item }, ans: null, error: null, busy: true };
  S.cur = p;
  await solve(p);
}

/** The right-click menu's Analyze Point: the point the menu was opened at (ACTION_MENU's g_menu_open_position). */
export function analyzePointHere(): void {
  const at = (E.lastCursorMm as number[] | null) || [0, 0];
  void probeAt(at[0], at[1], { item: selectedCopper() });
}
/** Inspect > Analyze Point: the pane opens in probe mode; the next click on the board probes there. */
export function openPointAnalysis(): void {
  if (!isBoard()) { toast("Point Analysis needs a board"); return; }
  css(); install();
  showPane(PANE, true);
  setProbeMode(true);
  toast("Click a point on the board to analyse it");
}
function setProbeMode(on: boolean): void { S.probeMode = on; try { stage.classList.toggle("pp-probing", on); } catch { /* no stage */ } render(); }

// ---------------------------------------------------------------- the canvas: crosshair, path, hover readout
function drawOverlay(g: CanvasRenderingContext2D): void {
  if (!paneOpen() || !isBoard()) return;
  const t = g.getTransform(); const px = 1 / (Math.hypot(t.a, t.b) || 1);
  const col = BOARD_GAL_DEFAULT.drc_highlighted;
  g.save(); g.lineCap = "round"; g.lineJoin = "round"; g.strokeStyle = col;
  const cur = S.cur && S.cur.ans;
  const path = cur && cur.profile && Array.isArray(cur.profile.path) ? cur.profile.path : null;
  if (path && path.length > 1) {
    g.lineWidth = 1.2 * px; g.setLineDash([]);
    g.beginPath(); g.moveTo(path[0][0], path[0][1]); for (let i = 1; i < path.length; i++) g.lineTo(path[i][0], path[i][1]); g.stroke();
  }
  const cross = (x: number, y: number, r: number, ring: boolean): void => {
    g.lineWidth = 1.5 * px; g.beginPath(); g.moveTo(x - r * px, y); g.lineTo(x + r * px, y); g.moveTo(x, y - r * px); g.lineTo(x, y + r * px); g.stroke();
    if (ring) { g.lineWidth = 1 * px; g.beginPath(); g.arc(x, y, r * 0.6 * px, 0, Math.PI * 2); g.stroke(); }
  };
  for (const p of S.pins) if (p !== S.cur) cross(p.req.x, p.req.y, 6, true);
  if (S.cur) cross(S.cur.req.x, S.cur.req.y, 9, false);
  g.restore();
}

let hoverEl: HTMLElement | null = null;
function hoverReadout(ev: PointerEvent): void {
  const show = (text: string): void => {
    if (!hoverEl) { hoverEl = h("div", { class: "pp-hover", hidden: true }); document.body.append(hoverEl); }
    if (!text) { hoverEl.hidden = true; return; }
    hoverEl.textContent = text; hoverEl.hidden = false;
    hoverEl.style.left = `${ev.clientX + 14}px`; hoverEl.style.top = `${ev.clientY + 16}px`;
  };
  if (!paneOpen() || !isBoard() || !(ev.target instanceof Node) || !stage.contains(ev.target)) { if (hoverEl) hoverEl.hidden = true; return; }
  const doc = E.kdoc as KDoc; const id = E.hoverId as string | null; const it = id ? doc.items.get(id) as (KItem & { net?: number }) | undefined : undefined;
  const net = it && it.net ? doc.nets.get(it.net) || "" : "";
  if (!net) { show(""); return; }
  const all = [...(S.cur ? [S.cur] : []), ...S.pins.slice().reverse()];
  const p = all.find((q) => q.ans && ((q.ans.net && q.ans.net.name) || (q.ans.item && q.ans.item.net)) === net);
  show(p && p.ans ? hoverText(p.ans) : "");
}

/** Probe mode: a left click on the board probes there instead of selecting (taken before the board's own handler). */
function probeClick(ev: PointerEvent): void {
  if (!S.probeMode || ev.button !== 0 || ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (!(ev.target instanceof Node) || !stage.contains(ev.target) || !isBoard() || !paneOpen()) return;
  ev.preventDefault(); ev.stopImmediatePropagation();
  const at = worldMm(ev);
  void probeAt(at[0], at[1]);
}

let installed = false;
function install(): void {
  if (installed || typeof window === "undefined") return; installed = true;
  overlayHooks.push(drawOverlay);
  window.addEventListener("pointerdown", probeClick, true);
  window.addEventListener("pointermove", hoverReadout, { passive: true });
  window.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && S.probeMode) setProbeMode(false); }, true);
}

// ---------------------------------------------------------------- the pane
const SVG = "http://www.w3.org/2000/svg";
function svg(tag: string, attrs: Record<string, string | number>, text?: string): SVGElement {
  const el = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v)); if (text !== undefined) el.textContent = text; return el;
}

/** The profile: one strip per quantity sharing the distance axis; white plot, grey 1-2-5 grid, the probe's cursor. */
function profilePlot(m: PlotModel, width: number, path: [number, number][] | undefined): HTMLElement {
  const C = PLOT_COLORS.light;
  const L = 58, R = 12, T = 6, STRIP = 74, GAP = 8, XAX = 18;
  const W = Math.max(260, Math.round(width)), H = T + m.series.length * STRIP + (m.series.length - 1) * GAP + XAX;
  const sx = (s: number): number => L + ((s - m.sMin) / (m.sMax - m.sMin || 1)) * (W - L - R);
  const root = svg("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, "font-family": "IBM Plex Mono, monospace", "font-size": 10, role: "img", "aria-label": "Profile along the path" }) as SVGSVGElement;
  root.append(svg("rect", { x: 0, y: 0, width: W, height: H, fill: C.bg }));
  const caps: SVGElement[] = [];
  m.series.forEach((se, k) => {
    const y0 = T + k * (STRIP + GAP), y1 = y0 + STRIP;
    const sy = (v: number): number => y1 - ((v - se.min) / (se.max - se.min || 1)) * STRIP;
    const grid = svg("g", { stroke: C.axis, "stroke-opacity": 0.35, "stroke-width": 1, "shape-rendering": "crispEdges" });
    for (const t of m.sTicks) grid.append(svg("line", { x1: sx(t), x2: sx(t), y1: y0, y2: y1 }));
    for (const t of se.ticks) grid.append(svg("line", { x1: L, x2: W - R, y1: sy(t), y2: sy(t) }));
    root.append(grid);
    root.append(svg("rect", { x: L, y: y0, width: W - L - R, height: STRIP, fill: "none", stroke: C.axis, "stroke-width": 1, "shape-rendering": "crispEdges" }));
    for (const t of se.ticks) root.append(svg("text", { x: L - 4, y: sy(t) + 3, "text-anchor": "end", fill: C.fg }, formatNumber(t)));
    root.append(svg("text", { x: 4, y: y0 + 10, fill: se.colour, "font-weight": 600 }, `${se.name}${se.unit ? " (" + se.unit + ")" : ""}`));
    let d = ""; se.ys.forEach((v, i) => { if (v === null) return; d += `${d && se.ys[i - 1] !== null ? "L" : "M"}${sx(se.xs[i]).toFixed(1)},${sy(v).toFixed(1)}`; });
    root.append(svg("path", { d, fill: "none", stroke: se.colour, "stroke-width": 1.25, "stroke-linejoin": "round" }));
    const cap = svg("text", { x: W - R - 2, y: y0 + 10, "text-anchor": "end", fill: C.fg }); caps.push(cap); root.append(cap);
  });
  const xAxisY = T + m.series.length * STRIP + (m.series.length - 1) * GAP;
  for (const t of m.sTicks) root.append(svg("text", { x: sx(t), y: xAxisY + 13, "text-anchor": "middle", fill: C.fg }, formatNumber(t)));
  root.append(svg("text", { x: W - R, y: xAxisY + 13, "text-anchor": "end", fill: C.axis }, "mm"));
  const cursorLine = (s: number, dash: string): SVGElement => svg("line", { x1: sx(s), x2: sx(s), y1: T, y2: xAxisY, stroke: C.fg, "stroke-width": 1, "stroke-dasharray": dash, "shape-rendering": "crispEdges" });
  const readAt = (s: number, label: string): void => { m.series.forEach((se, k) => { const v = seriesAt(se, s); caps[k].textContent = v === null ? "" : `${label} ${formatNumber(v)}${se.unit ? " " + se.unit : ""}`; }); };
  if (m.probe !== null) { root.append(cursorLine(m.probe, "")); readAt(m.probe, "at the point:"); }
  // a second cursor follows the pointer; a click centres the board on that place of the path
  const hover = cursorLine(m.sMin, "3 3"); hover.setAttribute("visibility", "hidden"); root.append(hover);
  const sAt = (ev: MouseEvent): number => { const r = root.getBoundingClientRect(); const x = (ev.clientX - r.left) * (W / (r.width || W)); return Math.max(m.s[0], Math.min(m.s[m.s.length - 1], m.sMin + ((x - L) / (W - L - R)) * (m.sMax - m.sMin))); };
  root.addEventListener("mousemove", (ev) => { const s = sAt(ev); hover.setAttribute("x1", String(sx(s))); hover.setAttribute("x2", String(sx(s))); hover.setAttribute("visibility", "visible"); readAt(s, `${formatNumber(s)} mm:`); });
  root.addEventListener("mouseleave", () => { hover.setAttribute("visibility", "hidden"); if (m.probe !== null) readAt(m.probe, "at the point:"); else caps.forEach((c) => { c.textContent = ""; }); });
  if (path && path.length > 1) { root.style.cursor = "crosshair"; root.addEventListener("click", (ev) => { const at = pointAlong(path, m.s, sAt(ev)); if (at) centerOn(at[0], at[1]); }); }
  return h("div", { class: "pp-plot" }, h("div", { class: "cap" }, h("span", null, "Along the path from the source"), h("span", null, "Click the plot to go there on the board")), root as unknown as HTMLElement);
}

function rowsTable(values: ProbeValue[] | undefined): HTMLElement {
  const groups = groupRows(values);
  if (!groups.length) return h("p", { class: "pp-msg" }, "The engine reported no values for this point.");
  const body = h("tbody");
  for (const g of groups) {
    body.append(h("tr", { class: "grp" }, h("td", { colspan: 4 }, g.title)));
    for (const r of g.rows) body.append(h("tr", { class: r.estimated ? "est" : "", title: r.tip }, h("td", null, r.name), h("td", { class: "v" }, r.value), h("td", { class: "u" }, r.unit), h("td", { class: "src" }, r.source)));
  }
  return h("table", null, h("thead", null, h("tr", null, h("th", null, "Quantity"), h("th", { style: "text-align:right" }, "Value"), h("th", null, "Unit"), h("th", null, "Source"))), body);
}

const probeName = (p: Probe, i: number): string => { const hd = p.ans ? headerOf(p.ans, p.req) : null; return `${String.fromCharCode(65 + i)}: ${hd ? hd.item : "Point"}${hd && hd.net ? " " + hd.net : ""}`; };

function pinsTable(): HTMLElement | null {
  if (!S.pins.length) return null;
  S.cmp = S.cmp.filter((id) => S.pins.some((p) => p.id === id));
  if (S.cmp.length < 2) for (const p of S.pins) { if (S.cmp.length >= 2) break; if (!S.cmp.includes(p.id)) S.cmp.push(p.id); }
  const [ia, ib] = S.cmp; const pa = S.pins.find((p) => p.id === ia), pb = S.pins.find((p) => p.id === ib);
  const keys = new Map<string, { group: string; name: string; unit: string }>();
  for (const p of S.pins) for (const v of (p.ans && p.ans.values) || []) if (typeof v.value === "number" && v.group !== "where" && !keys.has(rowKey(v))) keys.set(rowKey(v), { group: v.group, name: v.name, unit: v.unit || "" });
  const rank = (g: string): number => { const i = GROUP_ORDER.indexOf(g as never); return i < 0 ? 99 : i; };
  const rows = Array.from(keys.entries()).sort((x, y) => rank(x[1].group) - rank(y[1].group));
  const dl = pa && pb ? new Map(deltas(pa.ans?.values, pb.ans?.values).map((d) => [d.key, d.delta])) : new Map<string, string>();
  const head = h("tr", null, h("th", null, "Quantity"), ...S.pins.map((p, i) => {
    const chk = h("input", { type: "checkbox", checked: S.cmp.includes(p.id), title: "Compare this probe" }) as HTMLInputElement;
    chk.addEventListener("change", () => { S.cmp = chk.checked ? [...S.cmp.filter((x) => x !== p.id), p.id].slice(-2) : S.cmp.filter((x) => x !== p.id); render(); });
    const x = h("span", { class: "x", title: "Unpin", role: "button" }, "×"); x.addEventListener("click", () => { S.pins = S.pins.filter((q) => q !== p); render(); rr(); });
    const name = h("span", { style: "cursor:pointer", title: `${headerOf(p.ans || {}, p.req).at}: show on the board` }, probeName(p, i)); name.addEventListener("click", () => centerOn(p.req.x, p.req.y));
    return h("th", null, h("label", null, chk, name), x);
  }), h("th", { style: "text-align:right" }, pa && pb ? `${probeName(pb, S.pins.indexOf(pb)).slice(0, 1)} − ${probeName(pa, S.pins.indexOf(pa)).slice(0, 1)}` : "Δ"), h("th", null, "Unit"));
  const body = h("tbody");
  for (const [k, r] of rows) {
    const cells = S.pins.map((p) => { const v = ((p.ans && p.ans.values) || []).find((q) => rowKey(q) === k); return h("td", { class: "v" }, v && typeof v.value === "number" ? (v.estimated ? "~" : "") + formatNumber(v.value) : "-"); });
    body.append(h("tr", null, h("td", null, displayName(r.name)), ...cells, h("td", { class: "d" }, dl.get(k) || ""), h("td", { class: "u" }, r.unit)));
  }
  return h("div", { class: "pp-pins" }, h("h4", null, "Pinned probes"), h("table", null, h("thead", null, head), body));
}

let host: HTMLElement | null = null, observed: HTMLElement | null = null, lastWidth = 0;
function render(): void {
  if (typeof document === "undefined") return;
  const el = (host && host.isConnected ? host : null) || document.getElementById("pointProbePane");
  if (!el) return; host = el; css();
  if (observed !== el && typeof ResizeObserver !== "undefined") {
    observed = el;
    new ResizeObserver(() => { const w = el.clientWidth; if (Math.abs(w - lastWidth) > 24) { lastWidth = w; render(); } }).observe(el);
  }
  lastWidth = el.clientWidth;
  const p = S.cur, a = p && p.ans;
  const probeBtn = bitmapToggle("sim_probe", "Probe mode: click a point on the board to analyse it (Esc leaves)", S.probeMode, (on) => setProbeMode(on), { cls: "pp-probe" });
  const hd = a ? headerOf(a, p!.req) : p ? { item: "Point", net: "", layer: p.req.layer || "", at: headerOf({}, p.req).at } : null;
  const meta = h("div", { class: "meta" }, ...(hd ? [h("span", null, h("b", null, hd.item)), hd.net ? h("span", null, "Net ", h("b", null, hd.net)) : null, hd.layer ? h("span", null, "Layer ", h("b", null, hd.layer)) : null, h("span", null, hd.at)] : [h("span", null, "Right-click the board and choose Analyze Point, or turn on probe mode and click.")]));
  const pin = h("button", { type: "button", class: "btn sm", disabled: !a || S.pins.includes(p!) || S.pins.length >= MAX_PINS, title: S.pins.length >= MAX_PINS ? `At most ${MAX_PINS} pinned probes` : "Keep this probe to compare it with others" }, "Pin");
  pin.addEventListener("click", () => { if (p && a && !S.pins.includes(p)) { S.pins.push(p); render(); rr(); } });
  const clear = h("button", { type: "button", class: "btn sm", disabled: !p && !S.pins.length, title: "Clear the probe and the pinned probes" }, "Clear");
  clear.addEventListener("click", () => { S.cur = null; S.pins = []; S.cmp = []; render(); rr(); });
  const again = h("button", { type: "button", class: "btn sm", disabled: !p || p.busy, title: "Solve this point again with the board as it is now" }, "Refresh");
  again.addEventListener("click", () => { if (p) void solve(p); });
  const bar = h("div", { class: "pp-bar" }, probeBtn, meta, h("div", { class: "sp" }), again, pin, clear);

  let main: HTMLElement;
  if (!p) main = h("p", { class: "pp-msg" }, "No point analysed yet. The analysis takes the stackup at the point into account: copper, reference planes, line impedance, DC drop and current, temperature and, on signal nets, the path from the driver.");
  else if (p.busy) main = h("p", { class: "pp-msg" }, "Analysing the point…");
  else if (p.error || !a) main = h("div", { class: "callout err", style: "margin:8px" }, p.error || "No answer.");
  else {
    const m = plotModel(a.profile);
    const notes = [...(a.assumed || []).map((s) => `Assumed: ${s}`), ...(a.notes || [])];
    const right = h("div", { class: "pp-right" },
      m ? profilePlot(m, Math.max(260, el.clientWidth - 460), a.profile && a.profile.path) : h("p", { class: "pp-msg" }, (a.notes || []).find((n) => /^No profile/.test(n)) || "No profile along a path for this point."),
      notes.length ? h("div", { class: "pp-notes" }, ...notes.map((n) => h("div", null, n))) : null,
      pinsTable());
    main = h("div", { class: "pp-main" }, h("div", { class: "pp-rows" }, rowsTable(a.values)), right);
  }
  if (p && (p.busy || p.error)) { const pt = pinsTable(); if (pt) main = h("div", { class: "pp-right" }, main, pt); }
  el.replaceChildren(h("div", { class: "pp", "data-point-probe": "" }, bar, main));
}

/** The pane's React shell hands its body element here when it mounts (shared/components/panes/PointProbe.tsx). */
export function mountPointProbe(el: HTMLElement): void { host = el; render(); }
if (typeof window !== "undefined") (window as unknown as { PcbPointProbe?: unknown }).PcbPointProbe = { mount: mountPointProbe, probeAt, state: () => ({ cur: S.cur, pins: S.pins.length, probeMode: S.probeMode }) };
