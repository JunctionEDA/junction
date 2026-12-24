// pcbdialogs/si-analysis — the Signal Integrity dialog's simulation pages: Waveform (reflections and crosstalk on one
// routed net, sim/si-wave.ts), Eye / Channel (the eye at the receiver after equalisation, from the routing or a
// Touchstone file, sim/si-channel.ts) and DDR Timing (sim/si-ddr.ts).  They run in the browser through the same tool
// wrapper the MCP server uses (sim/integrity-run.ts checkSignalIntegrity), with the project's IBIS, AMI and Touchstone
// files read from the project, so the dialog and a script see the same answer.  Laid out like the other pages: the
// settings on the left, the result on the right, Run in the footer.
import { E } from "../state";
import { fabContext, loadFab } from "../fab-outputs";
import { focusOnLocation } from "./find";
import { projectDocs } from "../projectfile";
import { designInputs } from "./design-inputs";
import { box, checkField, grid, h, note, numField, selectField, textField, type Field, type GridApi } from "./ui";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Fab = { checkSignalIntegrity(ctx: unknown, a: unknown): { result: any; svg?: string; svgs?: string[] } };
const MODEL_FILE = /\.(ibs|ami|s\d+p)$/i;
const row = (label: string, f: { el: HTMLElement }): HTMLElement => h("div", { style: "display:grid;grid-template-columns:150px 1fr;gap:6px;align-items:center;margin:3px 0" }, h("label", null, label), f.el);
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const fmt = (v: number | null | undefined, d = 3): string => (typeof v === "number" && isFinite(v) ? String(Math.round(v * 10 ** d) / 10 ** d) : "-");

/** The project's model files (IBIS, AMI, Touchstone), read once per run. */
async function modelFiles(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const d of projectDocs().filter((x) => MODEL_FILE.test(x.path)).slice(0, 24)) {
    try { const r = await fetch(`/api/docs/${encodeURIComponent(d.docId)}/content?v=${Date.now()}`, { credentials: "same-origin" }); if (r.ok) out[d.path] = await r.text(); } catch { /* left out */ }
  }
  return out;
}
const fileOptions = (re: RegExp): [string, string][] => [["", "(none)"], ...projectDocs().filter((d) => re.test(d.path)).map((d) => [d.path, d.path] as [string, string])];

/** "U1 = part.ibs [component] [model]; * = vdd 1.8": pin models typed into the dialog. */
function parseModels(text: string): Record<string, any> | undefined {
  const out: Record<string, any> = {}; let any = false;
  for (const line of text.split(/[;\n]+/)) {
    const m = /^\s*([^=\s]+)\s*=\s*(.+)$/.exec(line); if (!m) continue; const spec: any = {}; const toks = m[2].trim().split(/\s+/);
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (/\.ibs$/i.test(t)) { spec.ibis = t; if (toks[i + 1] && !/^(vdd|ron|rise|c|vih|vil|odt)$/i.test(toks[i + 1])) spec.component = toks[++i]; if (toks[i + 1] && !/^(vdd|ron|rise|c|vih|vil|odt)$/i.test(toks[i + 1])) spec.model = toks[++i]; }
      else if (/^(vdd|ron|rise|c|vih|vil|odt)$/i.test(t) && toks[i + 1] !== undefined) { const k = t.toLowerCase(); spec[k === "rise" ? "rise_ns" : k === "c" ? "c_pf" : k] = Number(toks[++i]); }
    }
    out[m[1]] = spec; any = true;
  }
  return any ? out : undefined;
}

function netSelect(key: string, value: string): Field<string> & { fill(nets: string[]): void } {
  const input = h("k-select", { "data-k": key }) as HTMLSelectElement;
  const fill = (nets: string[]): void => { input.replaceChildren(...nets.map((n) => h("option", { value: n }, n))); if (value && nets.includes(value)) input.value = value; };
  return { el: input, input, get: () => input.value, set: (v: string) => { input.value = v; }, fill };
}
function picture(holder: HTMLElement, svg: string | undefined): void {
  holder.innerHTML = svg || ""; const s = holder.querySelector("svg"); if (s) { s.setAttribute("width", "100%"); s.removeAttribute("height"); }
}
function themed(): { bg: string; text: string; grid: string } {
  const cs = getComputedStyle(document.documentElement); const tok = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
  return { bg: tok("--bench", "#ffffff"), text: tok("--ink", "#333"), grid: tok("--line", "#d0d0d0") };
}
function signalNets(): string[] {
  const doc = E.kdoc as KDoc | null; if (!doc) return [];
  const withTracks = new Set<string>(); for (const it of doc.items.values()) { const n = (it as any).net; if ((it.kind === "track" || it.kind === "segment" || it.kind === "arc") && n) withTracks.add(doc.nets.get(n) || String(n)); }
  return Array.from(new Set(Array.from(doc.nets.values()))).filter((n) => n && !/^\/?unconnected-/i.test(n) && !/^\/?(GND|VSS)/i.test(n)).sort((a, b) => Number(withTracks.has(b)) - Number(withTracks.has(a)) || a.localeCompare(b));
}

async function call(a: Record<string, unknown>): Promise<{ result: any; svg?: string; svgs?: string[] }> {
  const [f, fctx, files] = await Promise.all([loadFab(), fabContext(), modelFiles()]);
  if (!fctx) throw new Error("The board is not loaded.");
  const out = (f as unknown as Fab).checkSignalIntegrity(fctx, Object.assign({ __files: files, width_px: 720 }, a));
  return out;
}
const findingsList = (holder: HTMLElement, list: { level: string; text: string; at?: [number, number] }[], notes: string[], ctx: ToolCtx): void => {
  holder.replaceChildren(...list.map((x) => { const d = h("div", { style: `cursor:${x.at ? "pointer" : "default"};color:${x.level === "error" ? "var(--danger, #c33)" : x.level === "warning" ? "var(--warn, #b7791f)" : "inherit"}` }, x.text); if (x.at) d.addEventListener("click", () => { focusOnLocation(x.at![0], x.at![1]); try { ctx.requestRender(); } catch { /* not up */ } }); return d; }),
    ...notes.map((t) => h("div", { style: "color:var(--muted)" }, t)));
};
/** The net's sections in the order the signal meets them (layer, length, width, impedance, the step from the one
 *  before): a click shows the section on the board. */
function sectionsGrid(key: string, ctx: ToolCtx): { el: HTMLElement; set(list: any[] | undefined, more?: number): void } {
  let rows: any[] = [];
  const g: GridApi = grid([{ label: "#", key: "n", type: "ro", width: "34px" }, { label: "Section", key: "what", type: "ro" }, { label: "Layer", key: "layer", type: "ro" }, { label: "Length", key: "len", type: "ro" },
    { label: "Width", key: "w", type: "ro" }, { label: "Z0", key: "z", type: "ro" }, { label: "Step", key: "step", type: "ro" }, { label: "Delay", key: "td", type: "ro" }, { label: "From → to (mm)", key: "at", type: "ro", width: "26%" }], [],
  { ro: true, height: "170px", key, onSelect: (i) => { const x = rows[i]; if (x) { focusOnLocation((x.from[0] + x.to[0]) / 2, (x.from[1] + x.to[1]) / 2); try { ctx.requestRender(); } catch { /* not up */ } } } });
  const what = (x: any): string => (x.what === "part" ? `${x.ref || "part"} in series` : x.what === "stub" ? "stub" : x.what) + (x.route === "branch" ? " (branch)" : "");
  const set = (list: any[] | undefined, more?: number): void => {
    rows = list || [];
    g.setRows(rows.map((x, i) => ({ n: String(i + 1), what: what(x), layer: x.layer || "", len: `${fmt(x.len_mm, 2)} mm`, w: x.width_mm !== undefined ? `${fmt(x.width_mm)} mm` : "", z: x.what === "part" ? "" : `${fmt(x.z0, 1)} Ω`,
      step: x.step_pct === undefined ? "" : `${x.step_pct > 0 ? "+" : ""}${x.step_pct} %${Math.abs(x.step_pct) > 10 ? " !" : ""}`, td: `${fmt(x.td_ps, 1)} ps`, at: `${fmt(x.from[0], 2)}, ${fmt(x.from[1], 2)} → ${fmt(x.to[0], 2)}, ${fmt(x.to[1], 2)}` })).concat(more ? [{ n: "", what: `${more} more`, layer: "", len: "", w: "", z: "", step: "", td: "", at: "" }] : []));
  };
  return { el: g.el, set };
}
const head = (ok: boolean, good: string, bad: string): HTMLElement => h("div", { style: `font-weight:600;color:${ok ? "var(--ok, #2a8a3a)" : "var(--danger, #c33)"}` }, ok ? good : bad);

// ---------------------------------------------------------------- Waveform
const wSaved = { net: "", driver: "", models: "", freq: 0, crosstalk: true, corner: "typ" };
export function waveformPage(ctx: ToolCtx): { el: HTMLElement; run(): Promise<void>; nets(n: string[]): void } {
  const net = netSelect("w-net", wSaved.net); const driver = textField(wSaved.driver, { key: "w-driver", placeholder: "found: an output pin, e.g. U1.12" });
  const models = textField(wSaved.models, { key: "w-models", placeholder: "U1 = part.ibs; * = vdd 1.8 ron 30 rise 0.8" });
  const freq = numField(wSaved.freq, { key: "w-freq", digits: 2 }); const xt = checkField(wSaved.crosstalk, "Crosstalk from the tracks beside it", { key: "w-xt" });
  const corner: Field<string> = selectField(wSaved.corner, [["typ", "Typical"], ["min", "Slow (min)"], ["max", "Fast (max)"]], { key: "w-corner" });
  const summary = h("div", { style: "font-size:12px;line-height:1.5;min-height:36px" }, "Choose a routed net and run.");
  const plot = h("div"), xplot = h("div"), finds = h("div", { style: "font-size:12px;line-height:1.5" });
  const rxGrid: GridApi = grid([{ label: "Receiver", key: "pin", type: "ro" }, { label: "Delay rise / fall (ns)", key: "delay", type: "ro" }, { label: "Route", key: "route", type: "ro" }, { label: "Overshoot", key: "os", type: "ro" },
    { label: "Undershoot", key: "us", type: "ro" }, { label: "Ringback margin", key: "rb", type: "ro" }, { label: "Settles (ns)", key: "settle", type: "ro" }, { label: "Crosstalk", key: "xt", type: "ro" }], [], { ro: true, height: "110px", key: "w-rx" });
  const wSections = sectionsGrid("w-sections", ctx);
  let xrows: any[] = [];
  const xGrid: GridApi = grid([{ label: "Aggressor", key: "agg", type: "ro" }, { label: "Layer", key: "layer", type: "ro" }, { label: "Coupled", key: "len", type: "ro" }, { label: "Gap", key: "gap", type: "ro" },
    { label: "Kb / Kf", key: "k", type: "ro" }, { label: "Near / far end", key: "nf", type: "ro" }, { label: "At receiver", key: "rx", type: "ro" }], [], { ro: true, height: "110px", key: "w-xt", onSelect: (i) => { const x = xrows[i]; if (x) { focusOnLocation(x.at[0], x.at[1]); try { ctx.requestRender(); } catch { /* */ } } } });
  const run = async (): Promise<void> => {
    if (!net.get()) { summary.textContent = "Choose the net."; return; }
    Object.assign(wSaved, { net: net.get(), driver: driver.get(), models: models.get(), freq: freq.get(), crosstalk: xt.get(), corner: corner.get() });
    summary.textContent = "Simulating…"; await new Promise((r) => setTimeout(r, 30));
    try {
      const { result: r, svgs } = await call({ mode: "waveform", net: net.get(), driver: driver.get().trim() || undefined, models: parseModels(models.get()), freq_mhz: freq.get() > 0 ? freq.get() : undefined, crosstalk: xt.get(), corner: corner.get() });
      summary.replaceChildren(head(r.ok, "Clean edges", "Needs work"), ...r.summary.map((t: string) => h("div", null, t)));
      const th = themed();
      picture(plot, svgs && svgs[0] ? svgs[0].replace('fill="#ffffff"', `fill="${th.bg}"`) : ""); picture(xplot, svgs && svgs[1] ? svgs[1].replace('fill="#ffffff"', `fill="${th.bg}"`) : "");
      rxGrid.setRows(r.receivers.map((x: any) => ({ pin: x.pin, delay: `${fmt(x.delay_rise_ns)} / ${fmt(x.delay_fall_ns)}`, route: `${fmt(x.route_mm, 2)} mm, ${x.vias} vias`, os: `${fmt(x.overshoot_v)} V`, us: `${fmt(x.undershoot_v)} V`, rb: x.ringback_margin_v === null ? "-" : `${fmt(x.ringback_margin_v)} V`, settle: fmt(x.settle_ns), xt: x.crosstalk_mv === undefined ? "" : `${x.crosstalk_mv} mV` })));
      wSections.set(r.sections, r.more_sections);
      xrows = r.crosstalk || []; xGrid.setRows(xrows.map((x: any) => ({ agg: x.aggressor, layer: x.layer, len: `${fmt(x.coupled_mm, 2)} mm`, gap: `${fmt(x.gap_mm)} mm`, k: `${fmt(x.kb)} / ${fmt(x.kf)}`, nf: `${x.next_mv} / ${x.fext_mv} mV`, rx: `${x.at_receiver_mv} mV` })));
      findingsList(finds, r.findings, r.notes || [], ctx);
    } catch (e) { summary.replaceChildren(h("div", { style: "color:var(--danger, #c33)" }, errorText(e))); }
  };
  const el = h("div", { style: "display:flex;gap:10px;flex:1 1 auto;min-height:0" },
    h("div", { style: "flex:0 0 300px;display:flex;flex-direction:column;gap:6px" },
      box("Net", row("Net:", net), row("Driver pin:", driver)), box("Models", row("Pin models:", models), row("Corner:", corner)), box("Stimulus", row("Clock (MHz, 0 pulse):", freq), xt.el),
      note("The routed net is read as transmission lines: each track at the impedance and delay its width gives on the stackup, each via barrel a short line with its stub, the series parts and terminations as they are. The driver and receivers come from their IBIS files (a pin model line such as U1 = mcu.ibs names the file, its component and model; a footprint whose Sim.Library field names an .ibs file is read from it), else the interface's usual CMOS pin. Crosstalk takes each track beside the net, simulates its own driver, and couples its edge with the coefficients a 2D field solve of the pair's cross-section gives.")),
    h("div", { style: "flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px;overflow:auto" },
      box("Result", summary), box("Waveforms", plot), box("Receivers", rxGrid.el), box("Sections (driver to receiver, then branches)", wSections.el), box("Crosstalk", xGrid.el, xplot), box("Findings", finds)));
  return { el, run, nets: (n) => net.fill(n) };
}

// ---------------------------------------------------------------- Eye / Channel
const cSaved = { net: "", rate: 0, ffe: "", ctle: "auto", dfe: 0, tx: "", rx: "", ts: "", models: "", rj: 0, mask: "" };
export function channelPage(ctx: ToolCtx): { el: HTMLElement; run(): Promise<void>; nets(n: string[]): void } {
  const net = netSelect("c-net", cSaved.net); const rate = numField(cSaved.rate, { key: "c-rate", digits: 3 });
  const ffe = textField(cSaved.ffe, { key: "c-ffe", placeholder: "-0.1, 0.8, -0.1 (or auto)" }); const ctle = textField(cSaved.ctle, { key: "c-ctle", placeholder: "dB, or auto" });
  const dfe = numField(cSaved.dfe, { key: "c-dfe", digits: 0 }); const rj = numField(cSaved.rj, { key: "c-rj", digits: 2 });
  const txAmi: Field<string> = selectField(cSaved.tx, fileOptions(/\.ami$/i), { key: "c-tx" }); const rxAmi: Field<string> = selectField(cSaved.rx, fileOptions(/\.ami$/i), { key: "c-rx" });
  const ts: Field<string> = selectField(cSaved.ts, fileOptions(/\.s\d+p$/i), { key: "c-ts" });
  const models = textField(cSaved.models, { key: "c-models", placeholder: "U1 = phy.ibs" });
  const summary = h("div", { style: "font-size:12px;line-height:1.5;min-height:36px" }, "Choose the net (a pair's positive net) and run."); const eye = h("div"), finds = h("div", { style: "font-size:12px;line-height:1.5" });
  const cSections = sectionsGrid("c-sections", ctx);
  const run = async (): Promise<void> => {
    if (!net.get() && !ts.get()) { summary.textContent = "Choose the net or a Touchstone file."; return; }
    Object.assign(cSaved, { net: net.get(), rate: rate.get(), ffe: ffe.get(), ctle: ctle.get(), dfe: dfe.get(), tx: txAmi.get(), rx: rxAmi.get(), ts: ts.get(), models: models.get(), rj: rj.get() });
    summary.textContent = "Building the eye…"; await new Promise((r) => setTimeout(r, 30));
    try {
      const f = ffe.get().trim(); const c = ctle.get().trim();
      const { result: r, svg } = await call({ mode: "channel", net: ts.get() ? undefined : net.get(), touchstone: ts.get() || undefined, rate_gbps: rate.get() > 0 ? rate.get() : undefined,
        ffe: f === "auto" ? "auto" : f ? f.split(/[,\s]+/).map(Number).filter((x) => isFinite(x)) : undefined, ctle_db: c === "auto" ? "auto" : c ? Number(c) : undefined, dfe_taps: dfe.get() > 0 ? dfe.get() : undefined,
        tx_ami: txAmi.get() || undefined, rx_ami: rxAmi.get() || undefined, rj_ps: rj.get() > 0 ? rj.get() : undefined, models: parseModels(models.get()) });
      summary.replaceChildren(head(r.ok, "Passes the mask", "Fails the mask"), ...r.summary.map((t: string) => h("div", null, t)),
        h("div", null, `Equalisation: FFE ${r.equalisation.ffe.join(" / ")}, CTLE ${r.equalisation.ctle_db} dB, DFE ${r.equalisation.dfe.length ? r.equalisation.dfe.map((x: number) => fmt(x * 1000, 1)).join(" / ") + " mV" : "off"}.`));
      picture(eye, svg); cSections.set(r.sections, r.more_sections); findingsList(finds, r.findings, r.notes || [], ctx);
    } catch (e) { summary.replaceChildren(h("div", { style: "color:var(--danger, #c33)" }, errorText(e))); }
  };
  const el = h("div", { style: "display:flex;gap:10px;flex:1 1 auto;min-height:0" },
    h("div", { style: "flex:0 0 300px;display:flex;flex-direction:column;gap:6px" },
      box("Channel", row("Net:", net), row("Or Touchstone:", ts), row("Line rate (Gb/s, 0 auto):", rate)),
      box("Equalisation", row("Tx FFE taps:", ffe), row("Rx CTLE (dB):", ctle), row("Rx DFE taps:", dfe), row("Tx .ami:", txAmi), row("Rx .ami:", rxAmi)),
      box("Pins and jitter", row("Pin models:", models), row("Random jitter (ps):", rj)),
      note("The channel's transfer function from the driver to the receiver's die, with conductor and dielectric loss on every line, the vias, stubs and other loads, or from a Touchstone file (simulate_em writes one). Its pulse response builds the eye of a pseudo-random pattern, after a transmitter FFE, a receiver CTLE and a DFE: the statistical flow of IBIS-AMI. An .ami file's executable cannot run in the browser: its declared taps, CTLE peaking and DFE taps set the built-in equalisers. The eye is checked against the interface's receiver mask at a 1e-12 bit error ratio.")),
    h("div", { style: "flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px;overflow:auto" }, box("Result", summary), box("Eye", eye), box("Sections (driver to receiver, then branches)", cSections.el), box("Findings", finds)));
  return { el, run, nets: (n) => net.fill(n) };
}

// ---------------------------------------------------------------- DDR Timing
const dSaved = { family: "", rate: 0, controller: "", memories: "", simulate: true, models: "" };
export function ddrPage(ctx: ToolCtx): { el: HTMLElement; run(): Promise<void> } {
  const family: Field<string> = selectField(dSaved.family, [["", "Found from the nets"], ["ddr2", "DDR2"], ["ddr3", "DDR3"], ["ddr4", "DDR4"], ["lpddr4", "LPDDR4"]], { key: "d-family" });
  const rate = numField(dSaved.rate, { key: "d-rate", digits: 0 }); const controller = textField(dSaved.controller, { key: "d-ctl", placeholder: "found: U1" });
  const memories = textField(dSaved.memories, { key: "d-mem", placeholder: "found by part: U2, U3" }); const sim = checkField(dSaved.simulate, "Simulate each net (else electrical length)", { key: "d-sim" });
  const models = textField(dSaved.models, { key: "d-models", placeholder: "U2 = mt41k.ibs" });
  const summary = h("div", { style: "font-size:12px;line-height:1.5;min-height:36px" }, "Run to find the memory bus and check its timing."); const finds = h("div", { style: "font-size:12px;line-height:1.5" });
  // the family, rate, controller and memories worked out from the parts (design_inputs.cpp): the rate is the lower of
  // what the memory's speed grade and the controller's data sheet allow
  const found = h("div", { class: "pd-note", "data-k": "d-found" }, "Reading the memory and controller part numbers…");
  void designInputs({}, undefined, { datasheets: false }).then((d) => {
    if (!d || !d.ddr) { found.textContent = d ? "No DDR memory part was recognised: the family is found from the net names." : ""; return; }
    const x = d.ddr;
    if (!family.get() && x.family) family.set(x.family);
    if (!(rate.get() > 0) && x.rate_mts > 0) rate.set(x.rate_mts);
    if (!controller.get().trim() && x.controller) controller.set(x.controller);
    if (!memories.get().trim() && x.memories.length) memories.set(x.memories.join(", "));
    found.textContent = `${x.family.toUpperCase()} at ${x.rate_mts} MT/s: ${x.rate_from}.`;
  }).catch(() => { found.textContent = ""; });
  const cGrid: GridApi = grid([{ label: "", key: "ok", type: "ro", width: "44px" }, { label: "Check", key: "check", type: "ro", width: "22%" }, { label: "Group", key: "group", type: "ro" }, { label: "Memory", key: "mem", type: "ro" }, { label: "Value", key: "value", type: "ro" }, { label: "Limit", key: "limit", type: "ro" }, { label: "Margin", key: "margin", type: "ro" }, { label: "Worst", key: "worst", type: "ro" }], [], { ro: true, height: "220px", key: "d-checks" });
  const nGrid: GridApi = grid([{ label: "Net", key: "net", type: "ro" }, { label: "Group", key: "group", type: "ro" }, { label: "Flight time (ns) per memory", key: "flight", type: "ro", width: "40%" }, { label: "Routed (mm)", key: "mm", type: "ro" }], [], { ro: true, height: "160px", key: "d-nets" });
  const run = async (): Promise<void> => {
    Object.assign(dSaved, { family: family.get(), rate: rate.get(), controller: controller.get(), memories: memories.get(), simulate: sim.get(), models: models.get() });
    summary.textContent = "Simulating the bus…"; await new Promise((r) => setTimeout(r, 30));
    try {
      const mems = memories.get().split(/[,\s]+/).filter(Boolean);
      const { result: r } = await call({ mode: "ddr", family: family.get() || undefined, rate_mts: rate.get() > 0 ? rate.get() : undefined, controller: controller.get().trim() || undefined, memories: mems.length ? mems : undefined, simulate: sim.get(), models: parseModels(models.get()) });
      summary.replaceChildren(head(r.ok, "Timing met", "Timing fails"), ...r.summary.map((t: string) => h("div", null, t)), h("div", { style: "color:var(--muted)" }, `tDS ${r.timing.t_ds_ps} / tDH ${r.timing.t_dh_ps} / tIS ${r.timing.t_is_ps} / tIH ${r.timing.t_ih_ps} ps${r.timing.dq_mask_ui ? `, DQ mask ${r.timing.dq_mask_ui} UI` : ""}: ${r.timing.source}`));
      cGrid.setRows(r.checks.map((c: any) => ({ check: c.check, group: c.group, mem: c.memory || "", value: `${c.value_ps} ps`, limit: `${fmt(c.limit_ps, 1)} ps`, margin: `${c.margin_ps} ps`, worst: c.worst || "", ok: c.ok ? "OK" : "Fails" })));
      nGrid.setRows(r.nets.map((n: any) => ({ net: n.net, group: n.lane !== undefined ? `${n.group} ${n.lane}` : n.group, flight: n.flight_ns, mm: (n.route_mm || []).join(", ") })));
      findingsList(finds, r.findings, r.notes || [], ctx);
    } catch (e) { summary.replaceChildren(h("div", { style: "color:var(--danger, #c33)" }, errorText(e))); }
  };
  const el = h("div", { style: "display:flex;gap:10px;flex:1 1 auto;min-height:0" },
    h("div", { style: "flex:0 0 300px;display:flex;flex-direction:column;gap:6px" },
      box("Memory", row("Family:", family), row("Data rate (MT/s):", rate), row("Controller:", controller), row("Memories:", memories), found), box("Pins", row("Pin models:", models), sim.el),
      note("The bus is found by its net names (DQ, DQS, DM, address and command, CK). Each net is simulated from the controller's pin into every memory pin's load; the DQ to DQS skew of every byte lane, the address and command to clock skew at every memory and the skew inside each pair are checked, with the setup and hold margins they leave against JEDEC's base tDS / tDH / tIS / tIH (DDR4: the DQ receiver mask). Type your memory's own values into a script or the MCP tool to override them.")),
    h("div", { style: "flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px;overflow:auto" }, box("Result", summary), box("Timing checks", cGrid.el), box("Nets", nGrid.el), box("Findings", finds)));
  return { el, run };
}

export { signalNets };
