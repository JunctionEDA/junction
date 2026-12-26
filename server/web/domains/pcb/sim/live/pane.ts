// sim/live/pane.ts — the Simulation pane docked at the bottom of the schematic editor (Inspect > Simulate): the
// analysis strip (the analysis, a short form of its settings, Run), the plot (sim/plot.ts SimPlot in KiCad's plot
// colours, one cursor and the scrubber under it) and the probe list (colour, name, value at the cursor, remove).
import { checkbox, h, select } from "../../dialogs/dom";
import { defineKSelect } from "../../../../shared/components/kselect";
import { closeMark } from "../../../../shared/components/kicon-dom";
import { effectiveTheme } from "../../../../shared/theme";
import { SimPlot, type PlotTrace } from "../plot";
import { findVector } from "../sim-logic";
import { openSimulator } from "../frame";
import { LIVE_TYPES, estimateNote, formFromDirective, formatReading, formatX, nearestIndex, probeNet, scaleOf, traceValues, unitOf, type LiveType, type Probe, type Reading } from "./live-logic";
import { L, changed, listeners } from "./state";
import { cursorMoved, loadCircuit, readSignal, runAnalysis, stopRun } from "./run";
import { netStateLines, refreshTip } from "./canvas";
import { requestRender } from "../../dialogs/editor";

const CSS = `
.simlive{display:flex;height:100%;min-height:0;background:var(--paper);color:var(--ink);font:var(--fs-sm)/1.35 var(--font)}
.simlive [hidden]{display:none !important}
.simlive .sl-strip{flex:none;width:232px;display:flex;flex-direction:column;gap:6px;padding:8px;border-right:1px solid var(--line);background:var(--bench);overflow:auto}
.simlive .sl-row{display:grid;grid-template-columns:68px 1fr;align-items:center;gap:6px}
.simlive .sl-row label{color:var(--ink-2)}
.simlive .sl-row .input{min-height:var(--h-sm);padding:2px 6px}
.simlive k-select{height:var(--h-sm);width:100%}
.simlive .sl-btns{display:flex;gap:6px;margin-top:2px}
.simlive .sl-btns .btn{min-height:var(--h-sm);padding:0 12px}
.simlive .sl-status{color:var(--ink-3);min-height:16px;overflow-wrap:anywhere}
.simlive .sl-note{color:var(--ink-3)}
.simlive .sl-mid{flex:1;min-width:0;display:flex;flex-direction:column}
.simlive .sl-plotwrap{flex:1;position:relative;min-height:60px}
.simlive .sim-plot{position:absolute;inset:0}
.simlive .sim-plot canvas{position:absolute;inset:0;width:100%;height:100%;outline:none}
.simlive .sl-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:16px;text-align:center;color:var(--ink-3)}
.simlive .sl-scrub{flex:none;display:flex;align-items:center;gap:8px;height:26px;padding:0 8px;border-top:1px solid var(--line);background:var(--bench)}
.simlive .sl-scrub input{flex:1}
.simlive .sl-scrub .x{font:var(--fs-xs) var(--mono);color:var(--ink-2);min-width:84px;text-align:right}
.simlive .sl-probes{flex:none;width:268px;display:flex;flex-direction:column;border-left:1px solid var(--line);min-height:0}
.simlive .sl-ph{flex:none;display:flex;align-items:center;height:24px;padding:0 8px;border-bottom:1px solid var(--line);background:var(--bench);color:var(--ink-2)}
.simlive .sl-list{flex:1;overflow:auto}
.simlive .sl-probe{display:grid;grid-template-columns:14px 1fr auto 18px;align-items:center;gap:6px;height:24px;padding:0 4px 0 8px;border-bottom:1px solid var(--line)}
.simlive .sl-probe:hover{background:var(--sel-soft)}
.simlive .sl-sw{width:12px;height:3px}
.simlive .sl-probe .nm{font-family:var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.simlive .sl-probe .val{font-family:var(--mono);color:var(--teal);white-space:nowrap}
.simlive .sl-probe button{width:18px;height:18px;padding:0;border:0;background:transparent;color:var(--ink-3);display:inline-flex;align-items:center;justify-content:center;border-radius:var(--r-2)}
.simlive .sl-probe button:hover{color:var(--ink);background:var(--paper)}
.simlive .sl-hint{padding:8px;color:var(--ink-3)}
.simlive .sl-foot{flex:none;padding:4px 8px;border-top:1px solid var(--line);color:var(--ink-3)}
.simlive-tip{position:fixed;z-index:70;pointer-events:none;padding:4px 8px;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:var(--r-2);box-shadow:var(--shadow);font:var(--fs-xs)/1.45 var(--mono);white-space:nowrap}
.simlive-tip .n{font-family:var(--font);color:var(--ink-3)}
.simlive-tip .st{margin-top:4px;padding-top:4px;border-top:1px solid var(--line)}
.simlive-tip .sr,.simlive .sl-st .sr{display:grid;grid-template-columns:minmax(0,auto) auto auto;gap:8px;align-items:baseline;color:var(--ink-2)}
.simlive-tip .sr .sn,.simlive .sl-st .sn{font-family:var(--font);overflow:hidden;text-overflow:ellipsis}
.simlive-tip .sr .sv,.simlive .sl-st .sv{color:var(--teal);text-align:right}
.simlive-tip .sr .sx,.simlive .sl-st .sx{color:var(--ink-3)}
.simlive-tip .sr.now,.simlive .sl-st .sr.now{color:var(--ink);font-weight:500}
.simlive .sl-probe.exp{background:var(--sel-soft)}
.simlive .sl-probe .tw{color:var(--ink-3);font-family:var(--mono);cursor:pointer}
.simlive .sl-st{padding:4px 8px 6px 28px;border-bottom:1px solid var(--line);font:var(--fs-xs)/1.5 var(--mono);background:var(--paper)}
.simlive .sl-st .sr{grid-template-columns:minmax(0,1fr) auto auto}
.simlive .sl-st .n{color:var(--ink-3);font-family:var(--font)}
`;
let styled = false;
function ensureCss(): void { if (styled) return; styled = true; const st = document.createElement("style"); st.id = "simlive-css"; st.textContent = CSS; document.head.appendChild(st); }

interface Els { root: HTMLElement; type: HTMLSelectElement; fields: HTMLElement; run: HTMLButtonElement; status: HTMLElement; est: HTMLElement;
  plot: SimPlot; empty: HTMLElement; scrub: HTMLInputElement; x: HTMLElement; list: HTMLElement; foot: HTMLElement }
let els: Els | null = null;

const sources = (): string[] => L.circuit.items.filter((i) => /^[vi]/i.test(i.name)).map((i) => i.name);
const nets = (): string[] => L.circuit.nets.filter((n) => n !== "0" && !/^gnd$/i.test(n));

/** The pane in its dock host (built once; the dock keeps it while hidden). */
export async function mountPane(host: HTMLElement): Promise<void> {
  if (els && host.contains(els.root)) { render(); return; }
  ensureCss(); defineKSelect();
  const type = select(LIVE_TYPES.map((t) => [t.type, t.label] as [string, string]), L.form.type, (v) => { L.form.type = v as LiveType; renderFields(); }, { id: "slType" });
  type.setAttribute("aria-label", "Analysis");
  const fields = h("div", { class: "sl-fields", style: "display:flex;flex-direction:column;gap:6px" });
  const run = h("button", { type: "button", class: "btn primary sm", "data-k": "sl-run" }, "Run") as HTMLButtonElement;
  run.addEventListener("click", () => { if (L.running) stopRun(); else void runAnalysis(); });
  const classic = h("button", { type: "button", class: "btn ghost sm", title: "The classic KiCad simulator window" }, "Classic...") as HTMLButtonElement;
  classic.addEventListener("click", () => { void openSimulator(); });
  const estimate = checkbox("Estimate missing models", L.estimate, (on) => { L.estimate = on; changed(); }, { title: "Parts with no SPICE model get one estimated from their datasheet or typical values (marked ~ on the schematic)" });
  const status = h("div", { class: "sl-status", "data-k": "sl-status" });
  const est = h("div", { class: "sl-note", "data-k": "sl-est" });
  const strip = h("div", { class: "sl-strip" }, h("div", { class: "sl-row" }, h("label", { for: "slType" }, "Analysis"), type), fields, estimate, h("div", { class: "sl-btns" }, run, classic), status, est);

  const plot = new SimPlot(); plot.showLegend = false; plot.margins = { left: 64, top: 24, right: 84, bottom: 34 };
  const empty = h("div", { class: "sl-empty" });
  const scrub = h("input", { type: "range", class: "kslider", min: "0", max: "1000", step: "1", value: "500", "aria-label": "Cursor" }) as HTMLInputElement;
  const x = h("span", { class: "x", "data-k": "sl-x" });
  scrub.addEventListener("input", () => scrubTo(Number(scrub.value) / 1000));
  plot.onChange = () => {
    const c = plot.cursorX[0]; if (c === null || c === L.cursorX) return;
    L.cursorX = c; scheduleCursor();
  };
  const mid = h("div", { class: "sl-mid" }, h("div", { class: "sl-plotwrap" }, plot.el, empty), h("div", { class: "sl-scrub" }, scrub, x));
  const list = h("div", { class: "sl-list", "data-k": "sl-list" });
  const foot = h("div", { class: "sl-foot", "data-k": "sl-foot" });
  const probes = h("div", { class: "sl-probes" }, h("div", { class: "sl-ph" }, "Probes"), list, foot);
  const root = h("div", { class: "simlive", id: "simLive" }, strip, mid, probes);
  host.replaceChildren(root);
  els = { root, type, fields, run, status, est, plot, empty, scrub, x, list, foot };
  listeners.changed.add(render);
  renderFields(); render();
  // the circuit: the strip's lists, and the schematic's directive as the first analysis
  try { await loadCircuit(); } catch (e) { L.status = "The netlist could not be built: " + (e instanceof Error ? e.message : String(e)); }
  if (L.schCommand && !L.plot) { L.form = formFromDirective(L.schCommand, L.form); type.value = L.form.type; }
  renderFields(); render();
}

let cursorRaf = 0;
function scheduleCursor(): void { if (cursorRaf) return; cursorRaf = requestAnimationFrame(() => { cursorRaf = 0; cursorMoved(); }); }
function scrubTo(f: number): void {
  const xs = scaleOf(L.plot); if (!xs || !xs.length || !els) return;
  const i = Math.round(f * (xs.length - 1)); L.cursorX = xs[i];
  els.plot.cursorX[0] = L.cursorX; els.plot.render(); scheduleCursor();
}

// ---------------------------------------------------------------- the strip
function field(label: string, el: HTMLElement): HTMLElement { const id = "sl-" + label.toLowerCase().replace(/\W+/g, "-"); el.id = id; return h("div", { class: "sl-row" }, h("label", { for: id }, label), el); }
function text(get: () => string, set: (v: string) => void, title = ""): HTMLInputElement {
  const i = h("input", { type: "text", class: "input mono", value: get(), spellcheck: "false", title: title || undefined }) as HTMLInputElement;
  i.addEventListener("change", () => set(i.value.trim())); return i;
}
function renderFields(): void {
  if (!els) return;
  const f = L.form, out: HTMLElement[] = [];
  switch (f.type) {
    case "OP": out.push(h("div", { class: "sl-note" }, "DC operating point: values at every net and pin.")); break;
    case "TRAN": case "FFT":
      out.push(field("Step", text(() => f.tran.step, (v) => { f.tran.step = v; }, "Time step")), field("Stop", text(() => f.tran.stop, (v) => { f.tran.stop = v; }, "Stop time")));
      if (f.type === "FFT") out.push(h("div", { class: "sl-note" }, "The spectrum of every net over this transient run."));
      break;
    case "DC": {
      const src = sources(); if (!f.dc.source && src.length) f.dc.source = src[0];
      out.push(field("Source", select(src.length ? src : [f.dc.source || ""], f.dc.source, (v) => { f.dc.source = v; })),
        field("Start", text(() => f.dc.start, (v) => { f.dc.start = v; })), field("Stop", text(() => f.dc.stop, (v) => { f.dc.stop = v; })), field("Step", text(() => f.dc.incr, (v) => { f.dc.incr = v; })));
      break;
    }
    case "AC":
      out.push(field("Scale", select([["dec", "Decade"], ["oct", "Octave"], ["lin", "Linear"]], f.ac.scale, (v) => { f.ac.scale = v as "dec"; })),
        field("Points", text(() => f.ac.points, (v) => { f.ac.points = v; }, "Points per decade / octave, or in all")),
        field("Start", text(() => f.ac.fStart, (v) => { f.ac.fStart = v; }, "Start frequency (Hz)")), field("Stop", text(() => f.ac.fStop, (v) => { f.ac.fStop = v; }, "Stop frequency (Hz)")));
      break;
    case "NOISE": {
      const n = nets(), src = sources();
      if (!f.noise.out && n.length) f.noise.out = n[0]; if (!f.noise.source && src.length) f.noise.source = src[0];
      out.push(field("Output", select(n.length ? n : [f.noise.out || ""], f.noise.out, (v) => { f.noise.out = v; })),
        field("Source", select(src.length ? src : [f.noise.source || ""], f.noise.source, (v) => { f.noise.source = v; })),
        field("Start", text(() => f.noise.fStart, (v) => { f.noise.fStart = v; })), field("Stop", text(() => f.noise.fStop, (v) => { f.noise.fStop = v; })));
      break;
    }
  }
  els.fields.replaceChildren(...out);
}

// ---------------------------------------------------------------- the plot and the probes
function readProbe(p: Probe): Reading | null {
  if (p.kind === "W") {
    const seg = L.segments ? L.segments.find((s) => `W(${s.uuid})` === p.signal) : undefined;
    return seg ? { value: seg.current * seg.dir } : null;
  }
  const r = readSignal(p.signal); return r && p.sign === -1 ? { ...r, value: -r.value } : r;
}
function traces(): PlotTrace[] {
  const plot = L.plot; if (!plot) return [];
  const xs = scaleOf(plot); if (!xs) return [];
  const out: PlotTrace[] = [];
  const axis = (p: Probe): 0 | 1 | 2 => (L.ranType === "AC" || L.ranType === "FFT" || L.ranType === "NOISE" ? 0 : p.kind === "V" ? 0 : p.kind === "P" ? 2 : 1);
  for (const p of L.probes) {
    if (p.kind === "W") { if (p.samples && p.sampleXs) out.push({ name: p.label, xs: p.sampleXs, ys: p.samples, color: p.color, axis: axis(p), secondary: true, cursor1: true }); continue; }
    const v = findVector(plot, p.signal); if (!v) continue;
    let ys = traceValues(v); if (p.sign === -1 && !v.im) ys = ys.map((y) => -y);
    out.push({ name: p.label, xs, ys, color: p.color, axis: axis(p), secondary: p.kind !== "V", cursor1: true });
  }
  if (L.ranType === "NOISE" && !out.length) {
    const v = findVector(plot, "onoise_spectrum"); if (v) out.push({ name: "onoise_spectrum", xs, ys: v.re, color: "#E41A1C", axis: 0, cursor1: true });
  }
  return out;
}
let lastPlot: unknown = null, lastProbeSig = "";
function render(): void {
  if (!els) return;
  const e = els, t = L.ranType;
  e.run.textContent = L.running ? "Stop" : "Run";
  e.status.textContent = L.status;
  e.est.textContent = L.estimates.size ? `${L.estimates.size} model${L.estimates.size > 1 ? "s" : ""} estimated (dashed on the schematic)` : "";
  e.est.title = Array.from(L.estimates.values()).map((p) => `${p.ref}: ${p.kind}, ${estimateNote(p.source)}`).join("\n");
  // the plot
  const xs = scaleOf(L.plot);
  const sig = L.probes.map((p) => p.signal + (p.samples ? "+" : "")).join("|");
  if (L.plot !== lastPlot || sig !== lastProbeSig) {
    lastPlot = L.plot; lastProbeSig = sig;
    const refit = true;   // mpWindow::Fit after AddLayer, as the classic plot does
    e.plot.dark = effectiveTheme() === "dark";
    const ac = t === "AC" || t === "FFT" || t === "NOISE";
    e.plot.opts = {
      logX: (t === "AC" && L.form.ac.scale !== "lin") || t === "NOISE",
      x: t === "TRAN" ? { name: "Time", units: "s" } : t === "DC" ? { name: "Swept", units: /^i/i.test(L.form.dc.source) ? "A" : "V" } : { name: "Frequency", units: "Hz" },
      y: ac ? [{ name: t === "NOISE" ? "Noise" : "Gain", units: t === "NOISE" ? "V/√Hz" : "dB" }, null, null]
        : [{ name: "Voltage", units: "V" }, { name: "Current", units: "A" }, L.probes.some((p) => p.kind === "P") ? { name: "Power", units: "W" } : null],
    };
    e.plot.setTraces(traces(), refit);
  }
  const showPlot = !!xs;
  e.plot.el.hidden = !showPlot;
  e.empty.hidden = showPlot && L.probes.length > 0;
  e.empty.textContent = !L.plot ? "Pick an analysis and press Run. Then hover the schematic to read values; click a wire, pin or part to plot it."
    : !showPlot ? "Operating point: hover a wire, pin or part to read it. Values are shown on the schematic too."
    : "Click a wire for its voltage, a pin for its current, a part for its power. Alt-click a wire for that segment's current.";
  e.scrub.disabled = !showPlot;
  if (showPlot && xs && L.cursorX !== null) {
    e.plot.cursorX[0] = L.cursorX; e.plot.render();
    const i = nearestIndex(xs, L.cursorX); if (document.activeElement !== e.scrub) e.scrub.value = String(Math.round((i / Math.max(1, xs.length - 1)) * 1000));
    e.x.textContent = formatX(L.cursorX, t || "TRAN", /^i/i.test(L.form.dc.source) ? "A" : "V");
  } else e.x.textContent = L.plot ? "OP" : "";
  // the probe list
  const rows: HTMLElement[] = [];
  for (const p of L.probes) {
    const sw = h("span", { class: "sl-sw", style: `background:${p.color}` });
    const val = h("span", { class: "val" }, L.plot ? formatReading(readProbe(p), unitOf(p.kind), !!p.estimated) : "");
    const rm = h("button", { type: "button", title: `Remove ${p.label}`, "aria-label": `Remove ${p.label}` }); rm.append(closeMark());
    rm.addEventListener("click", (ev) => { ev.stopPropagation(); L.probes = L.probes.filter((q) => q !== p); L.expanded.delete(p.signal); changed(); });
    const ref = /^[IP]\(([^:)]+)/.exec(p.label);
    const est = ref ? L.estimates.get(ref[1]) : undefined;
    const net = probeNet(p), open = !!net && L.expanded.has(p.signal);
    const row = h("div", { class: "sl-probe" + (open ? " exp" : ""), title: (est ? `${p.label}: ${estimateNote(est.source)}` : p.label) + (net ? "\nClick for the net's possible states" : "") }, sw, h("span", { class: "nm" }, p.label), val, rm);
    if (net) {
      row.style.cursor = "pointer"; row.setAttribute("aria-expanded", String(open));
      row.addEventListener("click", () => { if (L.expanded.has(p.signal)) L.expanded.delete(p.signal); else L.expanded.add(p.signal); changed(); });
    }
    rows.push(row);
    if (open && net) {
      const st = netStateLines(net, 12);
      const kids: HTMLElement[] = [];
      if (!st) kids.push(h("div", { class: "n" }, "Net states need the schematic engine, which this build lacks."));
      else if (st.wait) kids.push(h("div", { class: "n" }, "Working out the states..."));
      else if (st.error) kids.push(h("div", { class: "n" }, st.error));
      else if (!st.lines.length) kids.push(h("div", { class: "n" }, "No states: nothing on this net sets its level."));
      for (const l of st ? st.lines : []) kids.push(h("div", { class: "sr" + (l.now ? " now" : ""), title: l.title }, h("span", { class: "sn" }, l.name + (l.now ? " (now)" : "")), h("span", { class: "sv" }, l.value), h("span", { class: "sx" }, l.reads)));
      if (st && st.more) kids.push(h("div", { class: "n" }, `and ${st.more} more`));
      rows.push(h("div", { class: "sl-st", "data-k": "sl-states" }, ...kids));
    }
  }
  if (!rows.length) rows.push(h("div", { class: "sl-hint" }, "No probes yet. Click the schematic to add one."));
  e.list.replaceChildren(...rows);
  e.foot.textContent = L.engine === false ? "Wire-segment currents and model estimates need the schematic engine, which this build lacks." : "";
  e.foot.hidden = !e.foot.textContent;
  refreshTip(); requestRender();
}
export function paneMounted(): boolean { return !!els; }
