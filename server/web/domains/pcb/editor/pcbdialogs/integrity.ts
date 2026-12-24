// pcbdialogs/integrity — Inspect > Signal Integrity... and Inspect > Power Integrity... (DC drop and AC impedance): the board's fast nets
// checked against the stackup (sim/si-check.ts: the reference plane under every track, return vias, via stubs and a
// backdrill plan the dialog can carry out) and a supply net's copper solved for its DC voltage drop and current density
// (sim/ir-drop.ts), drawn over the board as a heat map.  Both run in the browser on the fabrication writers' own model
// of the board (static/dist/fab.js), so they read the zone fills as they stand.  KiCad has no such dialogs; they are
// laid out like its DRC dialog: settings on the left, the report on the right, markers on the canvas, Run / Close.
import { E } from "../state";
import { fabContext, loadFab } from "../fab-outputs";
import { overlayHooks } from "../overlays";
import { focusOnLocation } from "./find";
import { backdrills, setBackdrills } from "./track-via-model";
import { box, checkField, grid, h, note, notebook, numField, openDialog, selectField, textField, type Field, type GridApi } from "./ui";
import type { KiCadFabApi } from "../../fab/index";
import type { SiResult, SiFinding } from "../../sim/si-check";
import type { IrResult } from "../../sim/ir-drop";
import type { PdnResult } from "../../sim/pdn-ac";
import type { ThermalResult } from "../../sim/thermal";
import { channelPage, ddrPage, signalNets, waveformPage } from "./si-analysis";
import { engineAnalysis } from "../../engine/bridge";
import { designInputs, heatPanel, sheetsLine, type DesignInputs } from "./design-inputs";

type Pt = [number, number];
const K = (): any => (window as unknown as { KiCadCanvas: any }).KiCadCanvas;   // eslint-disable-line @typescript-eslint/no-explicit-any

// ---------------------------------------------------------------- what is drawn over the board while a dialog is open
interface SiOverlay { res: SiResult; sel: number; show: boolean }
interface IrOverlay { res: IrResult; layer: string; what: "drop" | "density"; show: boolean; image: HTMLCanvasElement | null; key: string; range: [number, number]; ramp: (u: number) => [number, number, number] }
interface ThOverlay { res: ThermalResult; layer: string; show: boolean; image: HTMLCanvasElement | null; key: string; range: [number, number]; ramp: (u: number) => [number, number, number]; sel: [number, number] | null }
const ov: { si: SiOverlay | null; ir: IrOverlay | null; th: ThOverlay | null } = { si: null, ir: null, th: null };
let hooked = false;

function hook(): void {
  if (hooked) return; hooked = true;
  overlayHooks.push(drawTh, drawIr, drawSi);
}

const LEVEL_RGB: Record<string, string> = { error: "230,60,60", warning: "245,180,40", note: "90,160,240" };

function drawSi(g: CanvasRenderingContext2D): void {
  const s = ov.si; if (!s || !s.show) return;
  g.save(); g.setLineDash([]);
  s.res.findings.forEach((f, i) => {
    if (!f.at) return; const sel = i === s.sel; const c = LEVEL_RGB[f.level] || LEVEL_RGB.note;
    const r = sel ? 0.9 : 0.5;
    g.strokeStyle = `rgba(${c},${sel ? 1 : 0.85})`; g.lineWidth = sel ? 0.15 : 0.08;
    g.beginPath(); g.arc(f.at[0], f.at[1], r, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.moveTo(f.at[0] - r * 0.6, f.at[1] - r * 0.6); g.lineTo(f.at[0] + r * 0.6, f.at[1] + r * 0.6); g.moveTo(f.at[0] + r * 0.6, f.at[1] - r * 0.6); g.lineTo(f.at[0] - r * 0.6, f.at[1] + r * 0.6); g.stroke();
  });
  // planned backdrills: a ring the size of the drill
  g.strokeStyle = "rgba(200,120,255,0.95)"; g.lineWidth = 0.06;
  for (const b of s.res.backdrill) { g.beginPath(); g.arc(b.at[0], b.at[1], b.size / 2 + 0.12, 0, Math.PI * 2); g.stroke(); }
  g.restore();
}

function irImage(o: IrOverlay): HTMLCanvasElement | null {
  const key = `${o.layer}|${o.what}`; if (o.image && o.key === key) return o.image;
  const mp = o.res.maps.find((m) => m.layer === o.layer); if (!mp) return null;
  const cv = document.createElement("canvas"); cv.width = mp.nx; cv.height = mp.ny;
  const c2 = cv.getContext("2d"); if (!c2) return null;
  const img = c2.createImageData(mp.nx, mp.ny); const vals = o.what === "drop" ? mp.drop : mp.j; const [lo, hi] = o.range; const span = hi - lo || 1;
  for (let k = 0; k < vals.length; k++) {
    const v = vals[k]; if (!isFinite(v)) continue;
    const [r, gg, b] = o.ramp((v - lo) / span); img.data[k * 4] = r; img.data[k * 4 + 1] = gg; img.data[k * 4 + 2] = b; img.data[k * 4 + 3] = 215;
  }
  c2.putImageData(img, 0, 0); o.image = cv; o.key = key; return cv;
}

function drawIr(g: CanvasRenderingContext2D): void {
  const o = ov.ir; if (!o || !o.show) return;
  const mp = o.res.maps.find((m) => m.layer === o.layer); if (!mp) return;
  const cv = irImage(o); g.save();
  if (cv) { g.imageSmoothingEnabled = false; g.drawImage(cv, mp.x0, mp.y0, mp.nx * mp.h, mp.ny * mp.h); }
  const [lo, hi] = o.range; const span = hi - lo || 1; g.lineCap = "round";
  for (const sg of o.res.segments) {
    if (sg.layer !== o.layer) continue; const v = o.what === "drop" ? (sg.mv1 + sg.mv2) / 2 : sg.j;
    const [r, gg, b] = o.ramp((v - lo) / span); g.strokeStyle = `rgba(${r},${gg},${b},0.9)`; g.lineWidth = sg.w;
    g.beginPath(); g.moveTo(sg.x1, sg.y1); g.lineTo(sg.x2, sg.y2); g.stroke();
  }
  g.lineWidth = 0.08; g.strokeStyle = "rgba(255,255,255,0.95)";
  for (const l of o.res.loads) if (isFinite(l.drop_mv)) { g.beginPath(); g.arc(l.at[0], l.at[1], 0.45, 0, Math.PI * 2); g.stroke(); }
  g.restore();
}

/** The thermal map: the layer's temperature as an image under the hot parts' rings (red over their limit) and the hotspots' crosses. */
function drawTh(g: CanvasRenderingContext2D): void {
  const o = ov.th; if (!o || !o.show) return;
  const mp = o.res.maps.find((m) => m.layer === o.layer); if (!mp) return;
  if (!o.image || o.key !== o.layer) {
    const cv = document.createElement("canvas"); cv.width = mp.nx; cv.height = mp.ny; const c2 = cv.getContext("2d");
    if (c2) {
      const img = c2.createImageData(mp.nx, mp.ny); const [lo, hi] = o.range; const span = hi - lo || 1;
      for (let k = 0; k < mp.t.length; k++) { const v = mp.t[k]; if (!isFinite(v)) continue; const [r, gg, b] = o.ramp((v - lo) / span); img.data[k * 4] = r; img.data[k * 4 + 1] = gg; img.data[k * 4 + 2] = b; img.data[k * 4 + 3] = 200; }
      c2.putImageData(img, 0, 0); o.image = cv; o.key = o.layer;
    }
  }
  g.save();
  if (o.image) { g.imageSmoothingEnabled = true; g.drawImage(o.image, mp.x0, mp.y0, mp.nx * mp.h, mp.ny * mp.h); }
  for (const p of o.res.parts) {
    if (!(p.watts > 0) && !p.over) continue;
    g.strokeStyle = p.over ? "rgba(255,60,60,1)" : "rgba(255,255,255,0.95)"; g.lineWidth = 0.1; g.beginPath(); g.arc(p.at[0], p.at[1], 0.8, 0, Math.PI * 2); g.stroke();
  }
  g.strokeStyle = "rgba(255,255,255,0.95)"; g.lineWidth = 0.08;
  for (const s of o.res.hotspots) { const [x, y] = s.at; g.beginPath(); g.moveTo(x - 0.5, y); g.lineTo(x + 0.5, y); g.moveTo(x, y - 0.5); g.lineTo(x, y + 0.5); g.stroke(); }
  if (o.sel) { g.strokeStyle = "rgba(90,200,255,1)"; g.lineWidth = 0.15; g.beginPath(); g.arc(o.sel[0], o.sel[1], 1.3, 0, Math.PI * 2); g.stroke(); }
  g.restore();
}

const fmt = (v: number | null | undefined, d = 2): string => (typeof v === "number" && isFinite(v) ? String(Math.round(v * 10 ** d) / 10 ** d) : "");
const where = (at?: Pt): string => (at ? `(${fmt(at[0])}, ${fmt(at[1])})` : "");
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const row = (label: string, f: { el: HTMLElement }): HTMLElement => h("div", { style: "display:grid;grid-template-columns:150px 1fr;gap:6px;align-items:center;margin:3px 0" }, h("label", null, label), f.el);
/** A drop-down whose entries are filled in later (selectField keeps the entries it was built with). */
function liveSelect(key: string, first: [string, string][], onChange?: () => void): Field<string> & { fill(opts: [string, string, boolean?][]): void } {
  const input = h("k-select", { "data-k": key }) as HTMLSelectElement;
  const fill = (opts: [string, string, boolean?][]): void => { input.replaceChildren(...opts.map(([v, t, off]) => h("option", { value: v, disabled: !!off }, t))); };
  fill(first); if (onChange) input.addEventListener("change", onChange);
  return { el: input, input, get: () => input.value, set: (v: string) => { input.value = v; }, fill };
}
function requestRender(ctx: ToolCtx): void { try { ctx.requestRender(); } catch { /* the canvas is not up */ } }

// ---------------------------------------------------------------- Signal Integrity
const siSaved = { scope: "fast", nets: "", rate: 0, stub: 0, margin: 3, reach: 5.08, show: true };

export function openSignalIntegrity(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb") { ctx.toast("Signal Integrity needs a board"); return; }
  hook();
  const scope: Field<string> = selectField(siSaved.scope, [["fast", "Fast nets (found by name and interface)"], ["all", "Every signal net"]], { key: "scope" });
  const nets = textField(siSaved.nets, { key: "nets", placeholder: "or only these, e.g. USB_DP, USB_DN" });
  const rate = numField(siSaved.rate, { key: "rate", digits: 3 });
  const stub = numField(siSaved.stub, { key: "stub", digits: 3 });
  const margin = numField(siSaved.margin, { key: "margin", digits: 2 });
  const reach = numField(siSaved.reach, { key: "reach", digits: 3 });
  const show = checkField(siSaved.show, "Show markers on the board", { key: "show", onChange: (v) => { if (ov.si) ov.si.show = v; requestRender(ctx); } });
  const summary = h("div", { class: "si-summary", style: "font-size:12px;line-height:1.5;min-height:36px" }, "Run the check to see how the fast nets' return path and via stubs fare.");
  let res: SiResult | null = null; let fab: KiCadFabApi | null = null;
  const netGrid: GridApi = grid([
    { label: "Net", key: "net", type: "ro", width: "22%" }, { label: "Interface", key: "iface", type: "ro" }, { label: "Length", key: "len", type: "ro" },
    { label: "Solid %", key: "solid", type: "ro" }, { label: "Gap", key: "gap", type: "ro" }, { label: "Edge", key: "edge", type: "ro" }, { label: "Far", key: "far", type: "ro" },
    { label: "Antenna", key: "ant", type: "ro" }, { label: "Splits", key: "splits", type: "ro" }, { label: "Worst stub", key: "stub", type: "ro" }, { label: "Stub limit", key: "limit", type: "ro" },
  ], [], { ro: true, height: "150px", key: "si-nets" });
  const findGrid: GridApi = grid([
    { label: "", key: "level", type: "ro", width: "64px" }, { label: "Check", key: "rule", type: "ro", width: "110px" }, { label: "Net", key: "net", type: "ro", width: "120px" }, { label: "Description", key: "text", type: "ro" },
  ], [], { ro: true, height: "210px", key: "si-findings", onSelect: (i) => {
    const f = shown[i]; if (!f || !res) return; if (ov.si) ov.si.sel = res.findings.indexOf(f);
    if (f.at) focusOnLocation(f.at[0], f.at[1]); requestRender(ctx);
  } });
  const drillGrid: GridApi = grid([
    { label: "Net", key: "net", type: "ro" }, { label: "Via", key: "at", type: "ro" }, { label: "From", key: "start", type: "ro" }, { label: "Through", key: "end", type: "ro" },
    { label: "Must not cut", key: "keep", type: "ro" }, { label: "Drill", key: "size", type: "ro" }, { label: "Depth", key: "depth", type: "ro" }, { label: "Stub before / after", key: "stub", type: "ro" },
  ], [], { ro: true, height: "110px", key: "si-drills", onSelect: (i) => { const b = res && res.backdrill[i]; if (b) { focusOnLocation(b.at[0], b.at[1]); requestRender(ctx); } } });
  const drillNotes = h("div", { style: "font-size:12px;line-height:1.45;color:var(--muted)" });
  let shown: SiFinding[] = [];
  let runBtn: HTMLButtonElement | null = null, applyBtn: HTMLButtonElement | null = null;

  const run = async (): Promise<void> => {
    Object.assign(siSaved, { scope: scope.get(), nets: nets.get(), rate: rate.get(), stub: stub.get(), margin: margin.get(), reach: reach.get(), show: show.get() });
    summary.textContent = "Checking…"; if (runBtn) runBtn.disabled = true;
    try {
      const [f, fctx] = await Promise.all([loadFab(), fabContext()]); fab = f; if (!fctx) throw new Error("The board is not loaded.");
      const list = nets.get().split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
      const opts = { scope: scope.get() === "all" ? "all" as const : "fast" as const, nets: list.length ? list : undefined, rate_gbps: rate.get() > 0 ? rate.get() : undefined,
        max_stub_mm: stub.get() > 0 ? stub.get() : undefined, margin: margin.get() > 0 ? margin.get() : undefined, return_via_mm: reach.get() > 0 ? reach.get() : undefined };
      // the shared C++ check (pcbnew/analysis/si_check.cpp, the desktop's Inspect > Signal Integrity) when the engine
      // runs it; its answer is the TS one's shape.  A refusal comes back as { error } and is shown like the TS throw.
      const fromEngine = await engineAnalysis({ kind: "si_check", ...opts });
      if (fromEngine && typeof fromEngine.error === "string") throw new Error(fromEngine.error);
      res = fromEngine ? (fromEngine as unknown as SiResult) : f.siCheck(fctx, opts);
      const r = res;
      summary.replaceChildren(h("div", { style: `font-weight:600;color:${r.ok ? "var(--ok, #2a8a3a)" : "var(--danger, #c33)"}` }, r.ok ? "No errors" : "Needs work"),
        ...f.siSummary(r).map((t) => h("div", null, t)), h("div", { style: "color:var(--muted)" }, `Stackup: ${r.stackup}`), ...r.notes.map((t) => h("div", { style: "color:var(--muted)" }, t)));
      netGrid.setRows(r.nets.map((n) => ({ net: n.net, iface: n.interface || n.kind, len: `${fmt(n.length_mm)} mm`, solid: fmt(n.solid_pct, 1), gap: fmt(n.gap_mm), edge: fmt(n.edge_mm), far: fmt(n.far_mm), ant: n.antenna_mm ? fmt(n.antenna_mm) : "", splits: n.splits,
        stub: n.worst_stub_mm === undefined ? "" : `${fmt(n.worst_stub_mm, 3)} mm`, limit: n.max_stub_mm === undefined || n.max_stub_mm === null ? "" : `${fmt(n.max_stub_mm, 2)} mm` })));
      const order: Record<string, number> = { error: 0, warning: 1, note: 2 };
      shown = r.findings.slice().sort((a, b) => order[a.level] - order[b.level]);
      findGrid.setRows(shown.map((x) => ({ level: x.level === "error" ? "Error" : x.level === "warning" ? "Warning" : "Note", rule: x.rule, net: x.net, text: x.text })));
      drillGrid.setRows(r.backdrill.map((b) => ({ net: b.net, at: where(b.at), start: b.start, end: b.end, keep: b.must_not_cut, size: `${fmt(b.size, 3)} mm`, depth: `${fmt(b.depth_mm, 3)} mm`, stub: `${fmt(b.stub_before_mm, 3)} / ${fmt(b.stub_after_mm, 3)} mm` })));
      drillNotes.replaceChildren(...(r.backdrill.length ? r.backdrill.filter((b) => b.warning).map((b) => h("div", null, `${b.net} ${where(b.at)}: ${b.warning}`)) : [h("div", null, r.vias.length ? `${r.vias.length} vias checked; no stub is too long.` : "No vias on these nets.")]));
      if (applyBtn) applyBtn.disabled = !r.backdrill.some((b) => !!b.id);
      ov.si = { res: r, sel: -1, show: show.get() }; requestRender(ctx);
    } catch (e) { summary.replaceChildren(h("div", { style: "color:var(--danger, #c33)" }, errorText(e))); }
    if (runBtn) runBtn.disabled = false;
  };

  /** Via Properties, Backdrill, on every via of the plan: one commit, undone as one. */
  const applyBackdrills = (): void => {
    if (!res || !res.backdrill.length) return; const d = E.kdoc as KDoc | null; if (!d) return;
    const k = K(); const nodes = new Map<string, any>();   // eslint-disable-line @typescript-eslint/no-explicit-any
    for (const b of res.backdrill) {
      if (!b.id) continue; const it = d.items.get(b.id); if (!it || it.kind !== "via") continue;
      const n = nodes.get(b.id) || k.cloneNode(it.node); const cur = backdrills(n);
      const next = { size: b.size, end: b.end };
      setBackdrills(n, b.start === "F.Cu" ? next : cur.front, b.start === "B.Cu" ? next : cur.back, (t: string) => k.parse(t));
      nodes.set(b.id, n);
    }
    const changes: unknown[] = [];
    for (const [id, n] of nodes) { const it = d.items.get(id) as KItem; if (k.serialize(n) !== k.serialize(it.node)) changes.push(k.replaceChange(d, { ...it, node: n, geom: [], bbox: null })); }
    if (!changes.length) { ctx.toast("Those vias are already backdrilled that way"); return; }
    ctx.commit(changes as never[], "Backdrill Vias");
    ctx.toast(`Backdrilled ${changes.length} via${changes.length > 1 ? "s" : ""}; the drill files now carry them`);
    void run();
  };

  // the simulation pages: Waveform, Eye / Channel, DDR Timing (si-analysis.ts)
  const wave = waveformPage(ctx), chan = channelPage(ctx), ddr = ddrPage(ctx);
  let page = 0;
  openDialog({
    title: "Signal Integrity", width: 1060, height: 800, noOk: true, noEnter: true, modeless: true,
    extra: [{ label: "Backdrill Vias", fn: applyBackdrills }, { label: "Run", fn: () => { void (page === 1 ? wave.run() : page === 2 ? chan.run() : page === 3 ? ddr.run() : run()); } }],
    cancel: () => { ov.si = null; requestRender(ctx); return true; },
    build(body, dlg) {
      const buttons = Array.from(dlg.dialog.querySelectorAll<HTMLButtonElement>(".kd-foot > button"));
      runBtn = buttons.find((b) => b.textContent === "Run") || null; applyBtn = buttons.find((b) => b.textContent === "Backdrill Vias") || null;
      if (applyBtn) applyBtn.disabled = true;
      const left = h("div", { style: "flex:0 0 300px;display:flex;flex-direction:column;gap:6px" },
        box("Nets", scope.el, nets.el),
        box("Limits", row("Line rate (Gb/s):", rate), row("Longest stub (mm):", stub), row("Plane margin (h):", margin), row("Return via within (mm):", reach)),
        show.el,
        note("Every track of the checked nets is walked over the copper of the layers above and below it, through the board's stackup: the reference plane should be on the next layer, solid for three dielectric heights either side, and not change net under the track. An antenna and its keep-out need no plane, so tracks there are not checked; a plane cut away on purpose under an RF feed makes the next plane down its reference. A line rate of 0 takes each net's rate from its interface (USB 2 0.48, USB 3 10, PCIe 16 Gb/s ...); a stub is kept under 300 mil per Gb/s. Fill the zones first."));
      const right = h("div", { style: "flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px;overflow:auto" },
        box("Result", summary), box("Nets", netGrid.el), box("Findings", findGrid.el), box("Backdrill plan", drillGrid.el, drillNotes));
      const checks = h("div", { style: "display:flex;gap:10px;flex:1 1 auto;min-height:0" }, left, right);
      const routed = signalNets(); wave.nets(routed); chan.nets(routed);
      const nb = notebook([{ label: "Return Path and Stubs", build: (el) => el.append(checks) }, { label: "Waveform", build: (el) => el.append(wave.el) }, { label: "Eye / Channel", build: (el) => el.append(chan.el) }, { label: "DDR Timing", build: (el) => el.append(ddr.el) }],
        { fill: true, onShow: (i) => { page = i; if (applyBtn) applyBtn.style.display = i === 0 ? "" : "none"; } });
      body.append(nb.el);
      void run();
    },
  });
}

// ---------------------------------------------------------------- Power Integrity (DC drop)
const acSaved = { net: "", target: 0, ripple: 5, step: 1, load: "", fmax: 100, vrmR: 5, vrmL: 30, suggest: true };
const piSaved = { net: "", source: "", current: 1, loads: "", maxPct: 3, rise: 10, cell: 0, what: "drop" as "drop" | "density", show: true };

function parseLoads(text: string): Record<string, number> | undefined {
  const out: Record<string, number> = {}; let any = false;
  for (const part of text.split(/[,;\n]+/)) { const m = /^\s*([A-Za-z_]+\d+(?:[.:][^=\s]+)?)\s*[=:]\s*([\d.eE+-]+)\s*(m?A)?\s*$/.exec(part); if (!m) continue; const v = Number(m[2]) * (m[3] === "mA" ? 1e-3 : 1); if (isFinite(v)) { out[m[1].replace(":", ".")] = v; any = true; } }
  return any ? out : undefined;
}

export function openPowerIntegrity(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb") { ctx.toast("Power Integrity needs a board"); return; }
  hook();
  const allNets = Array.from(new Set(Array.from(doc.nets.values()).filter((n) => n && !/^\/?unconnected-/i.test(n)))).sort();
  const net = liveSelect("net", [["", "(reading the board…)"]], () => fillDc());
  const source = textField(piSaved.source, { key: "source", placeholder: "found: the regulator output, e.g. U2.5" });
  const current = numField(piSaved.current, { key: "current", digits: 3 });
  const loads = textField(piSaved.loads, { key: "loads", placeholder: "optional: U1=0.25, U3.7=50mA" });
  const maxPct = numField(piSaved.maxPct, { key: "maxpct", digits: 2 });
  const rise = numField(piSaved.rise, { key: "rise", digits: 1 });
  const cell = numField(piSaved.cell, { key: "cell", digits: 3 });
  const what: Field<string> = selectField(piSaved.what, [["drop", "Voltage drop"], ["density", "Current density"]], { key: "what", onChange: (v) => { piSaved.what = v as "drop" | "density"; restyle(); } });
  const layer = liveSelect("layer", [["", "(after a run)"]], () => restyle());
  const show = checkField(piSaved.show, "Show the map on the board", { key: "show", onChange: (v) => { if (ov.ir) ov.ir.show = v; requestRender(ctx); } });
  const summary = h("div", { style: "font-size:12px;line-height:1.5;min-height:36px" }, "Choose the supply net and run.");
  const findings = h("div", { style: "font-size:12px;line-height:1.5" });
  const picture = h("div", { style: "margin-top:4px" });
  let res: IrResult | null = null; let fab: KiCadFabApi | null = null; let outline: Pt[][] = [];
  const loadGrid: GridApi = grid([
    { label: "Pad", key: "pad", type: "ro" }, { label: "Current", key: "amps", type: "ro" }, { label: "Voltage", key: "volts", type: "ro" }, { label: "Drop", key: "mv", type: "ro" }, { label: "Drop %", key: "pct", type: "ro" },
  ], [], { ro: true, height: "150px", key: "pi-loads", onSelect: (i) => { const l = res && sortedLoads[i]; if (l) { focusOnLocation(l.at[0], l.at[1]); requestRender(ctx); } } });
  const copperGrid: GridApi = grid([
    { label: "Copper", key: "what", type: "ro" }, { label: "Where", key: "at", type: "ro" }, { label: "Current", key: "amps", type: "ro" }, { label: "IPC-2221 limit", key: "limit", type: "ro" }, { label: "", key: "over", type: "ro" },
  ], [], { ro: true, height: "120px", key: "pi-copper", onSelect: (i) => { const r = copperRows[i]; if (r) { focusOnLocation(r.at[0], r.at[1]); requestRender(ctx); } } });
  let sortedLoads: IrResult["loads"] = []; let copperRows: { at: Pt }[] = [];
  let runBtn: HTMLButtonElement | null = null;
  // ---- the AC tab: the PDN's impedance at the load against the target, with the decaps that would meet it (sim/pdn-ac.ts)
  const acNet = liveSelect("acnet", [["", "(reading the board…)"]], () => fillAc());
  const acTarget = numField(acSaved.target, { key: "actarget", digits: 4 });
  const acRipple = numField(acSaved.ripple, { key: "acripple", digits: 2 });
  const acStep = numField(acSaved.step, { key: "acstep", digits: 3 });
  const acLoad = textField(acSaved.load, { key: "acload", placeholder: "found: the chips on the net, e.g. U1" });
  const acFmax = numField(acSaved.fmax, { key: "acfmax", digits: 1 });
  const acVrmR = numField(acSaved.vrmR, { key: "acvrmr", digits: 2 });
  const acVrmL = numField(acSaved.vrmL, { key: "acvrml", digits: 1 });
  const acSuggest = checkField(acSaved.suggest, "Suggest capacitors to meet the target", { key: "acsuggest" });
  const acSummary = h("div", { style: "font-size:12px;line-height:1.5;min-height:36px" }, "Choose the supply net and run.");
  const acPlot = h("div", { style: "margin-top:4px" });
  const acSuggestions = h("div", { style: "font-size:12px;line-height:1.5" });
  let acCaps: PdnResult["caps"] = [];
  const capGrid: GridApi = grid([
    { label: "Capacitor", key: "ref", type: "ro" }, { label: "Value", key: "value", type: "ro" }, { label: "ESR", key: "esr", type: "ro" }, { label: "ESL + mount + spread", key: "l", type: "ro" }, { label: "Resonance", key: "srf", type: "ro" }, { label: "From load", key: "d", type: "ro" },
  ], [], { ro: true, height: "170px", key: "pi-caps", onSelect: (i) => { const c = acCaps[i]; if (c) { focusOnLocation(c.at[0], c.at[1]); requestRender(ctx); } } });
  // ---- the source, loads and currents worked out from the design (design-inputs.ts): filled in for the chosen net,
  // a field the person typed in is left alone
  let inputs: DesignInputs | null = null;
  const dcFrom = h("div", { class: "pd-note", "data-k": "pi-from" }, "Working out the rails' loads…");
  const acFrom = h("div", { class: "pd-note", "data-k": "pi-acfrom" });
  const lastAuto = new Map<string, string>();
  const filledFor = new Map<string, string>();   // field -> the net its value was worked out for
  const put = (key: string, f: { get(): unknown; set(v: never): void }, v: string | number, forNet: string): void => {
    const was = lastAuto.get(key); const now = String(f.get());
    if (was !== undefined && was !== now && filledFor.get(key) === forNet) return;   // typed over for this net
    f.set(v as never); lastAuto.set(key, String(f.get())); filledFor.set(key, forNet);
  };
  const railOf = (n: string) => (inputs ? inputs.rails.find((r) => r.net === n) : undefined);
  const amps = (a: number): string => (a < 0.1 ? `${fmt(a * 1000, 1)}mA` : String(fmt(a, 3)));
  const fillDc = (): void => {
    const r = railOf(net.get()); if (!r) { if (inputs) dcFrom.textContent = "Nothing on this net is known to draw current: give the load current."; return; }
    if (r.source.length) put("source", source, r.source.join(", "), r.net);
    put("current", current, Math.round(r.current_a * 1000) / 1000, r.net);
    put("loads", loads, Object.entries(r.loads).map(([ref, a]) => `${ref}=${amps(a)}`).join(", "), r.net);
    dcFrom.textContent = `${r.net}: ${r.volts} V (${r.volts_from}) ${r.source_ref ? `from ${r.source_ref}` : "(no regulator or connector found feeding it: give the source)"}, ${fmt(r.current_a, 3)} A worked out from its loads${inputs ? "; " + sheetsLine(inputs) : ""}`;
  };
  const fillAc = (): void => {
    const r = railOf(acNet.get()); if (!r) { acFrom.textContent = ""; return; }
    put("acstep", acStep, Math.max(0.05, Math.round(r.current_a * 500) / 1000), r.net);
    const best = Object.entries(r.loads).filter(([ref]) => { const p = inputs!.parts.find((x) => x.ref === ref); return !p || (p.from !== "series" && p.from !== "regulator"); }).sort((a, b) => b[1] - a[1])[0];
    if (best) put("acload", acLoad, best[0], r.net);
    acFrom.textContent = `Step: half of the ${fmt(r.current_a, 3)} A the rail's loads draw` + (best ? `; load: ${best[0]}, the biggest (${amps(best[1])})` : "") + ".";
  };
  const hz = (f: number): string => (f >= 1e6 ? `${fmt(f / 1e6)} MHz` : `${fmt(f / 1e3)} kHz`);
  const farad = (c: number): string => (c >= 1e-6 ? `${fmt(c * 1e6, 3)} µF` : c >= 1e-9 ? `${fmt(c * 1e9, 3)} nF` : `${fmt(c * 1e12, 1)} pF`);
  let page = 0;
  const runAc = async (): Promise<void> => {
    if (!acNet.get()) { acSummary.textContent = "Choose the supply net."; return; }
    Object.assign(acSaved, { net: acNet.get(), target: acTarget.get(), ripple: acRipple.get(), step: acStep.get(), load: acLoad.get(), fmax: acFmax.get(), vrmR: acVrmR.get(), vrmL: acVrmL.get(), suggest: acSuggest.get() });
    acSummary.textContent = "Solving…"; if (runBtn) runBtn.disabled = true;
    await new Promise((r) => setTimeout(r, 30));
    try {
      const [f, fctx] = await Promise.all([loadFab(), fabContext()]); if (!fctx) throw new Error("The board is not loaded.");
      const F = f as unknown as { pdnAc(c: unknown, o: unknown): PdnResult; pdnPlotSvg(r: PdnResult, o?: unknown): string };
      const av = railOf(acNet.get());
      const r = F.pdnAc(fctx, { net: acNet.get(), volts: av && av.volts_from !== "its name" ? av.volts : undefined, target_ohm: acTarget.get() > 0 ? acTarget.get() : undefined, ripple_pct: acRipple.get() > 0 ? acRipple.get() : undefined, transient_a: acStep.get() > 0 ? acStep.get() : undefined,
        load: acLoad.get().trim() || undefined, f_max: acFmax.get() > 0 ? acFmax.get() * 1e6 : undefined, vrm_r: acVrmR.get() > 0 ? acVrmR.get() / 1000 : undefined, vrm_l_nh: acVrmL.get() > 0 ? acVrmL.get() : undefined, suggest: acSuggest.get() });
      const cs = getComputedStyle(document.documentElement); const tok = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
      acSummary.replaceChildren(h("div", { style: `font-weight:600;color:${r.ok ? "var(--ok, #2a8a3a)" : "var(--danger, #c33)"}` }, r.ok ? `Under the target (${r.target_ohm} Ω) up to ${hz(r.f_max)}` : `Over the target (${r.target_ohm} Ω)`),
        ...r.over.map((o) => h("div", null, `${hz(o.from_hz)} to ${hz(o.to_hz)}: peak ${o.peak_ohm} Ω at ${hz(o.at_hz)}`)),
        h("div", null, `Load ${r.load.join(", ")}; ${r.caps.length} capacitor${r.caps.length === 1 ? "" : "s"}` + (r.plane ? `; plane pair ${r.plane.layer} / ${r.plane.ground}, ${r.plane.h_mm} mm apart, ${r.plane.c_nf} nF` : "; no plane pair")),
        ...r.notes.map((t) => h("div", { style: "color:var(--muted)" }, t)));
      acPlot.innerHTML = F.pdnPlotSvg(r, { width: 640, colors: { bg: tok("--bench", "#ffffff"), text: tok("--ink", "#333"), grid: tok("--line", "#d0d0d0") } });
      const svg = acPlot.querySelector("svg"); if (svg) { svg.setAttribute("width", "100%"); svg.removeAttribute("height"); }
      acCaps = r.caps.slice().sort((a, b) => b.value_f - a.value_f);
      capGrid.setRows(acCaps.map((c) => ({ ref: c.ref, value: `${farad(c.value_f)} ${c.package}`, esr: `${fmt(c.esr * 1000, 1)} mΩ`, l: `${fmt(c.esl_nh + c.mount_nh + c.spread_nh)} nH`, srf: hz(c.srf_hz), d: `${fmt(c.distance_mm, 1)} mm` })));
      acSuggestions.replaceChildren(...(r.suggestions.length ? [h("div", { style: "font-weight:600" }, r.ok_after ? "Adding these meets the target:" : "Adding these is the closest it gets:"), ...r.suggestions.map((x) => h("div", null, `${x.count} x ${x.value} ${x.package}: ${x.why}`))] : [h("div", null, r.ok ? "Nothing to add." : "No standard capacitor helps further: look at the plane pair and the mounting.")]));
    } catch (e) { acSummary.replaceChildren(h("div", { style: "color:var(--danger, #c33)" }, errorText(e))); }
    if (runBtn) runBtn.disabled = false;
  };

  const restyle = (): void => {
    if (!res || !fab) return; const w = what.get() === "density" ? "density" : "drop"; const ly = layer.get() || fab.irBestLayer(res) || "";
    ov.ir = { res, layer: ly, what: w, show: show.get(), image: null, key: "", range: fab.irRange(res, w), ramp: fab.irRamp };
    picture.innerHTML = ly ? fab.irMapSvg(res, ly, w, { width: 620, outline }) : "";
    const svg = picture.querySelector("svg"); if (svg) { svg.setAttribute("width", "100%"); svg.removeAttribute("height"); }
    requestRender(ctx);
  };

  const run = async (): Promise<void> => {
    if (!net.get()) { summary.textContent = "Choose the supply net."; return; }
    Object.assign(piSaved, { net: net.get(), source: source.get(), current: current.get(), loads: loads.get(), maxPct: maxPct.get(), rise: rise.get(), cell: cell.get(), show: show.get() });
    summary.textContent = "Solving…"; if (runBtn) runBtn.disabled = true;
    await new Promise((r) => setTimeout(r, 30));   // let the dialog paint first: a large board takes a few seconds
    try {
      const [f, fctx] = await Promise.all([loadFab(), fabContext()]); fab = f; if (!fctx) throw new Error("The board is not loaded.");
      outline = f.edgeLines(fctx);
      const src = source.get().split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
      const rv = railOf(net.get());
      const r = f.irDrop(fctx, { net: net.get(), volts: rv && rv.volts_from !== "its name" ? rv.volts : undefined, source: src.length ? src : undefined, current: current.get() > 0 ? current.get() : undefined, loads: parseLoads(loads.get()),
        max_drop_pct: maxPct.get() > 0 ? maxPct.get() : undefined, rise_c: rise.get() > 0 ? rise.get() : undefined, cell: cell.get() > 0 ? cell.get() : undefined });
      res = r;
      summary.replaceChildren(h("div", { style: `font-weight:600;color:${r.ok ? "var(--ok, #2a8a3a)" : "var(--danger, #c33)"}` }, r.ok ? "Within limits" : "Needs work"), ...f.irSummary(r).map((t) => h("div", null, t)),
        ...r.assumed.map((t) => h("div", { style: "color:var(--muted)" }, `Assumed: ${t}`)),
        h("div", { style: "color:var(--muted)" }, `Solved on ${r.cell_mm} mm cells, ${r.unknowns} unknowns, ${r.iterations} iterations; copper ${(r.resistivity * 1e8).toFixed(3)} µΩ·cm.`));
      sortedLoads = r.loads.slice().sort((a, b) => (isFinite(b.drop_mv) ? b.drop_mv : -1) - (isFinite(a.drop_mv) ? a.drop_mv : -1));
      loadGrid.setRows(sortedLoads.map((l) => ({ pad: l.pad, amps: `${fmt(l.amps, 3)} A`, volts: isFinite(l.volts) && isFinite(l.drop_mv) ? `${fmt(l.volts, 4)} V` : "not joined", mv: isFinite(l.drop_mv) ? `${fmt(l.drop_mv)} mV` : "", pct: isFinite(l.drop_pct) ? fmt(l.drop_pct) : "" })));
      const rows = [...r.tracks.slice(0, 15).map((t) => ({ what: `${t.width} mm track, ${t.layer}`, at: t.at, amps: `${fmt(t.amps, 3)} A`, limit: `${fmt(t.limit_a, 3)} A`, over: t.over ? "Over" : "" })),
        ...r.vias.slice(0, 15).map((v) => ({ what: `${v.drill} mm via`, at: v.at, amps: `${fmt(v.amps, 3)} A`, limit: `${fmt(v.limit_a, 3)} A`, over: v.over ? "Over" : "" }))];
      copperRows = rows; copperGrid.setRows(rows.map((x) => ({ ...x, at: where(x.at) })));
      findings.replaceChildren(...r.findings.map((x) => h("div", { style: `color:${x.level === "error" ? "var(--danger, #c33)" : x.level === "warning" ? "var(--warn, #b7791f)" : "inherit"}` }, x.text)), ...r.notes.map((t) => h("div", { style: "color:var(--muted)" }, t)));
      const keep = layer.get(); const best = f.irBestLayer(r) || "";
      const opts = r.maps.map((m) => [m.layer, m.layer] as [string, string]);
      layer.fill(opts);
      layer.set(opts.some(([v]) => v === keep) ? keep : best);
      restyle();
    } catch (e) { res = null; ov.ir = null; requestRender(ctx); summary.replaceChildren(h("div", { style: "color:var(--danger, #c33)" }, errorText(e))); }
    if (runBtn) runBtn.disabled = false;
  };

  openDialog({
    title: "Power Integrity", width: 1040, height: 780, noOk: true, noEnter: true, modeless: true,
    extra: [{ label: "Run", fn: () => { void (page === 1 ? runAc() : run()); } }],
    cancel: () => { ov.ir = null; requestRender(ctx); return true; },
    build(body, dlg) {
      runBtn = Array.from(dlg.dialog.querySelectorAll<HTMLButtonElement>(".kd-foot > button")).find((b) => b.textContent === "Run") || null;
      const left = h("div", { style: "flex:0 0 310px;display:flex;flex-direction:column;gap:6px" },
        box("Supply", row("Net:", net), row("Source:", source)),
        box("Load", row("Total current (A):", current), row("Per part or pin:", loads), dcFrom),
        box("Limits", row("Drop allowed (%):", maxPct), row("Temperature rise (K):", rise), row("Cell (mm, 0 auto):", cell)),
        box("Map", row("Show:", what), row("Layer:", layer), show.el),
        note("The net's copper on every layer (pours, tracks, pads and via barrels, at the stackup's copper thickness) is solved as a resistor network: the source holds the voltage and each load pin draws its share of the current. Tracks and vias are held to IPC-2221 for the temperature rise. Fill the zones first."));
      const right = h("div", { style: "flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px;overflow:auto" },
        box("Result", summary, findings), box("Map", picture), box("Loads", loadGrid.el), box("Tracks and vias", copperGrid.el));
      const dc = h("div", { style: "display:flex;gap:10px;flex:1 1 auto;min-height:0" }, left, right);
      const acLeft = h("div", { style: "flex:0 0 310px;display:flex;flex-direction:column;gap:6px" },
        box("Supply", row("Net:", acNet), row("Load:", acLoad), acFrom),
        box("Target", row("Target (Ω, 0 auto):", acTarget), row("Ripple allowed (%):", acRipple), row("Current step (A):", acStep), row("Up to (MHz):", acFmax)),
        box("Regulator", row("Output R (mΩ):", acVrmR), row("Output L (nH):", acVrmL)), acSuggest.el,
        note("The power delivery network as the load sees it, from 10 kHz to 1 GHz: the regulator, every capacitor from the net to ground with its ESR and ESL (an ESR or ESL field wins over the package's usual value), its mounting (the run to its via and the via down to the plane) and the plane's spreading inductance to the load, and the capacitance of the plane pair. The target is the voltage times the ripple over the current step. The suggestions add standard MLCCs, mounted as the board's own are, until the curve is under the target."));
      const acRight = h("div", { style: "flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px;overflow:auto" },
        box("Result", acSummary), box("Impedance", acPlot), box("Capacitors", capGrid.el), box("Suggestions", acSuggestions));
      const ac = h("div", { style: "display:flex;gap:10px;flex:1 1 auto;min-height:0" }, acLeft, acRight);
      const nb = notebook([{ label: "DC Drop", build: (el) => el.append(dc) }, { label: "AC Impedance", build: (el) => el.append(ac) }], { fill: true, onShow: (i) => { page = i; } });
      body.append(nb.el);
      // the supply nets with copper first, then every other net
      void (async () => {
        try {
          const [f, fctx] = await Promise.all([loadFab(), fabContext()]); fab = f; if (!fctx) return;
          const supplies = f.supplyNets(fctx); const rest = allNets.filter((n) => !supplies.includes(n));
          net.fill([...supplies.map((n) => [n, n] as [string, string]), ...(rest.length ? [["", "---", true] as [string, string, boolean]] : []), ...rest.map((n) => [n, n] as [string, string])]);
          net.set(piSaved.net && allNets.includes(piSaved.net) ? piSaved.net : supplies[0] || "");
          acNet.fill([...supplies.map((n) => [n, n] as [string, string]), ...(rest.length ? [["", "---", true] as [string, string, boolean]] : []), ...rest.map((n) => [n, n] as [string, string])]);
          acNet.set(acSaved.net && allNets.includes(acSaved.net) ? acSaved.net : supplies[0] || "");
          if (!supplies.length) summary.textContent = "No supply net with copper was found by name (3V3, +5V, VBUS …): choose the net.";
          const got = (d: DesignInputs): void => {
            inputs = d;
            // the busiest rail first when nothing was chosen before
            const busiest = d.rails.find((r) => r.current_a > 0 && allNets.includes(r.net));
            if (busiest && !piSaved.net) net.set(busiest.net);
            if (busiest && !acSaved.net) acNet.set(busiest.net);
            fillDc(); fillAc();
          };
          const d = await designInputs({}, (x, n) => { got(x); dcFrom.textContent += ` ${sheetsLine(x, n)}`; });
          if (d) got(d); else dcFrom.textContent = "The loads cannot be worked out here (KiCad's engine is not running): give the current.";
        } catch (e) { summary.textContent = errorText(e); }
      })();
    },
  });
}

// ---------------------------------------------------------------- Thermal Map
const thSaved = { couple: true, ambient: 25, airflow: 0, boardMax: 105, cell: 0, show: true };

export function openThermalMap(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb") { ctx.toast("Thermal Map needs a board"); return; }
  hook();
  // the heat sources and the rails' currents, worked out from the design (design-inputs.ts); every cell can be typed over
  const heat = heatPanel((at) => focus(at));
  const couple = checkField(thSaved.couple, "Couple with the DC drop (copper resistance follows its temperature)", { key: "couple" });
  const ambient = numField(thSaved.ambient, { key: "ambient", digits: 1 });
  const airflow = numField(thSaved.airflow, { key: "airflow", digits: 2 });
  const boardMax = numField(thSaved.boardMax, { key: "boardmax", digits: 1 });
  const cell = numField(thSaved.cell, { key: "cell", digits: 3 });
  const layer = liveSelect("thlayer", [["", "(after a run)"]], () => restyle());
  const show = checkField(thSaved.show, "Show the map on the board", { key: "show", onChange: (v) => { if (ov.th) ov.th.show = v; requestRender(ctx); } });
  const summary = h("div", { style: "font-size:12px;line-height:1.5;min-height:36px" }, "The parts' power and the rails' current are worked out from the design and its datasheets; type over any of them, then run.");
  const findings = h("div", { style: "font-size:12px;line-height:1.5" });
  const picture = h("div", { style: "margin-top:4px" });
  let res: ThermalResult | null = null; let fab: KiCadFabApi | null = null; let outline: Pt[][] = [];
  const focus = (at: Pt) => { if (ov.th) ov.th.sel = at; focusOnLocation(at[0], at[1]); requestRender(ctx); };
  const partGrid: GridApi = grid([
    { label: "Part", key: "ref", type: "ro" }, { label: "Power", key: "w", type: "ro" }, { label: "From", key: "from", type: "ro" }, { label: "Board", key: "board", type: "ro" },
    { label: "Junction", key: "junction", type: "ro" }, { label: "Limit", key: "max", type: "ro" }, { label: "Margin", key: "margin", type: "ro" }, { label: "", key: "over", type: "ro" },
  ], [], { ro: true, height: "170px", key: "th-parts", onSelect: (i) => { const p = res && res.parts[i]; if (p) focus(p.at); } });
  const spotGrid: GridApi = grid([
    { label: "Temperature", key: "c", type: "ro" }, { label: "Where", key: "at", type: "ro" }, { label: "Layer", key: "layer", type: "ro" }, { label: "Near", key: "near", type: "ro" }, { label: "Copper heat", key: "cw", type: "ro" },
  ], [], { ro: true, height: "110px", key: "th-spots", onSelect: (i) => { const s = res && res.hotspots[i]; if (s) focus(s.at); } });
  const railGrid: GridApi = grid([
    { label: "Rail", key: "net", type: "ro" }, { label: "Current", key: "a", type: "ro" }, { label: "Drop cold", key: "cold", type: "ro" }, { label: "Drop hot", key: "hot", type: "ro" },
    { label: "Copper loss", key: "p", type: "ro" }, { label: "Hottest copper", key: "cu", type: "ro" },
  ], [], { ro: true, height: "80px", key: "th-rails" });
  let runBtn: HTMLButtonElement | null = null;
  const FROM: Record<string, string> = { given: "Worked out", field: "Power field", regulator: "Regulator (Vin - Vout) I", none: "" };

  const restyle = (): void => {
    if (!res || !fab) return; const ly = layer.get() || res.max.layer;
    const keepSel = ov.th ? ov.th.sel : null;
    ov.th = { res, layer: ly, show: show.get(), image: null, key: "", range: fab.thermalRange(res), ramp: fab.irRamp, sel: keepSel };
    const cs = getComputedStyle(document.documentElement); const tok = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
    picture.innerHTML = fab.thermalMapSvg(res, ly, { width: 620, outline, colors: { bg: tok("--bench", "#111"), text: tok("--ink", "#ddd") } });
    const svg = picture.querySelector("svg"); if (svg) { svg.setAttribute("width", "100%"); svg.removeAttribute("height"); }
    requestRender(ctx);
  };

  const run = async (): Promise<void> => {
    Object.assign(thSaved, { couple: couple.get(), ambient: ambient.get(), airflow: airflow.get(), boardMax: boardMax.get(), cell: cell.get(), show: show.get() });
    summary.textContent = "Solving…"; if (runBtn) runBtn.disabled = true;
    await new Promise((r) => setTimeout(r, 30));   // let the dialog paint first: the coupled solve takes a few seconds on a large board
    try {
      const [f, fctx] = await Promise.all([loadFab(), fabContext()]); fab = f; if (!fctx) throw new Error("The board is not loaded.");
      outline = f.edgeLines(fctx);
      const r = f.thermal(fctx, { ...heat.options(), couple: couple.get(), ambient_c: ambient.get(), airflow_ms: airflow.get() > 0 ? airflow.get() : undefined,
        board_max_c: boardMax.get() > 0 ? boardMax.get() : undefined, cell: cell.get() > 0 ? cell.get() : undefined });
      res = r;
      summary.replaceChildren(h("div", { style: `font-weight:600;color:${r.ok ? "var(--ok, #2a8a3a)" : "var(--danger, #c33)"}` }, r.ok ? "Within limits" : "Too hot"), ...f.thermalSummary(r).map((t) => h("div", null, t)),
        ...r.assumed.map((t) => h("div", { style: "color:var(--muted)" }, `Assumed: ${t}`)),
        h("div", { style: "color:var(--muted)" }, `Solved on ${r.cell_mm} mm cells over ${r.maps.length} copper layers, ${r.unknowns} unknowns; ${r.coupling.iterations} round${r.coupling.iterations === 1 ? "" : "s"} with the DC drop${r.coupling.settled ? "" : " (not settled)"}. Stackup: ${r.stackup}.`));
      partGrid.setRows(r.parts.map((p) => ({ ref: p.ref, w: p.watts ? `${fmt(p.watts * 1000, 0)} mW` : "", from: p.power_from === "given" ? heat.from(p.ref) || "Given" : FROM[p.power_from] || "", board: `${fmt(p.board_c, 1)} °C`, junction: p.junction_c !== undefined ? `${fmt(p.junction_c, 1)} °C` : "",
        max: `${fmt(p.max_c, 0)} °C`, margin: `${fmt(p.margin_c, 1)} K`, over: p.over ? "Over" : p.margin_c < 10 ? "Close" : "" })));
      spotGrid.setRows(r.hotspots.map((s) => ({ c: `${fmt(s.c, 1)} °C`, at: where(s.at), layer: s.layer, near: s.near || "", cw: s.copper_w ? `${fmt(s.copper_w * 1000, 1)} mW` : "" })));
      railGrid.setRows(r.rails.map((x) => ({ net: x.net, a: `${fmt(x.current_a, 3)} A`, cold: `${fmt(x.drop_mv_cold)} mV`, hot: `${fmt(x.drop_mv)} mV`, p: `${fmt(x.power_mw, 1)} mW`, cu: `${fmt(x.copper_max_c, 1)} °C` })));
      findings.replaceChildren(...r.findings.map((x) => h("div", { style: `color:${x.level === "error" ? "var(--danger, #c33)" : x.level === "warning" ? "var(--warn, #b7791f)" : "inherit"}` }, x.text)), ...r.notes.map((t) => h("div", { style: "color:var(--muted)" }, t)));
      const keep = layer.get(); const opts = r.maps.map((m) => [m.layer, m.layer] as [string, string]);
      layer.fill(opts); layer.set(opts.some(([v]) => v === keep) ? keep : r.max.layer);
      restyle();
    } catch (e) { res = null; ov.th = null; requestRender(ctx); summary.replaceChildren(h("div", { style: "color:var(--danger, #c33)" }, errorText(e))); }
    if (runBtn) runBtn.disabled = false;
  };

  openDialog({
    title: "Thermal Map", width: 1060, height: 800, noOk: true, noEnter: true, modeless: true,
    extra: [{ label: "Run", fn: () => { void run(); } }],
    cancel: () => { ov.th = null; requestRender(ctx); return true; },
    build(body, dlg) {
      runBtn = Array.from(dlg.dialog.querySelectorAll<HTMLButtonElement>(".kd-foot > button")).find((b) => b.textContent === "Run") || null;
      const left = h("div", { style: "flex:0 0 340px;display:flex;flex-direction:column;gap:6px;overflow:auto" },
        box("Heat sources", heat.parts),
        box("Rail currents", heat.rails, couple.el),
        box("Air", row("Ambient (°C):", ambient), row("Airflow (m/s, 0 still):", airflow)),
        box("Limits", row("Board under (°C):", boardMax)),
        box("Map", row("Layer:", layer), row("Cell (mm, 0 auto):", cell), show.el),
        note("The parts' power is worked out from the design: a Power field when a part has one, else its datasheet's supply current at the rail it sits on, a regulator's loss from its input, output and efficiency, LED and termination currents from their resistors, and a typical figure for what the part is when nothing better is known. Select a part to see how its number was found. The board is then solved for its steady temperature over every copper layer of its stackup; each rail's copper heats as I²R from the DC drop solve. A part is held to its datasheet's Tj max or Max Temp field (else 85 °C for a chip, 125 °C for a passive). Fill the zones first."));
      const right = h("div", { style: "flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px;overflow:auto" },
        box("Result", summary, findings), box("Map", picture), box("Parts", partGrid.el), box("Hotspots", spotGrid.el), box("Rails", railGrid.el));
      body.append(h("div", { style: "display:flex;gap:10px;flex:1 1 auto;min-height:0" }, left, right));
    },
  });
}
