// pcbdialogs/em-sim — Inspect > EM Simulation (openEMS)...: the board's antenna or RF feed through openEMS on the
// server (src/em_sim.rs), or a feed solved here as transmission lines (sim/em-line.ts).  The model is read out of the board here with the fabrication writers' own geometry
// (static/dist/fab.js, web/domains/pcb/sim/em-model.ts), the run is queued and followed, and the answer shown as the
// MCP tool gives it: the verdict, S11 over the sweep with the band shaded, the input impedance and a matching network.
// KiCad has no such dialog; it is laid out like its own (a settings column, a report, Run / Close).
import { E } from "../state";
import { state } from "../appstore";
import { api } from "../util";
import { fabContext, loadFab } from "../fab-outputs";
import { box, checkField, h, note, numField, openDialog, selectField, textField, type Field } from "./ui";
import { effectiveTheme } from "../../../../shared/theme";
import type { EmOptions, EmPlan } from "../../sim/em-model";
import { emPlotSvg, emVerdict, type EmResult } from "../../sim/em-result";
import { solveFeed } from "../../sim/em-line";

const ANT = /^(AE|ANT)\d/i;
const saved: { antenna: string; net: string; source: string; load: string; b0: number; b1: number; quality: string; farfield: boolean; whole: boolean; solver: string } =
  { antenna: "", net: "", source: "", load: "", b0: 0, b1: 0, quality: "normal", farfield: true, whole: false, solver: "auto" };

interface JobView { state: string; phase: string; progress: number; mesh?: { cells?: number; fine_cell_mm?: number }; log?: string[]; result?: EmResult; error?: string; ran_s?: number; waited_s?: number }

export function openEmSimulation(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null; const docId = state.docId as string | null;
  if (!doc || doc.type !== "pcb" || !docId) { ctx.toast("EM Simulation needs a board"); return; }
  const fps = Array.from(doc.items.values()).filter((i) => i.kind === "footprint");
  const antennas = fps.filter((f) => ANT.test(f.ref || "") || /antenna/i.test(`${f.lib || ""} ${f.value || ""}`)).map((f) => f.ref || "").filter(Boolean);
  const nets = Array.from(new Set(Array.from(doc.nets.values()).filter((n) => n && !/^\/?unconnected-/i.test(n)))).sort();
  const antenna: Field<string> = selectField(saved.antenna && antennas.includes(saved.antenna) ? saved.antenna : antennas[0] || "", [["", "(none: check a feed)"] as [string, string]].concat(antennas.map((a) => [a, a] as [string, string])), { key: "antenna", onChange: () => preview() });
  const net: Field<string> = selectField(saved.net, [["", "(found from the antenna)"] as [string, string]].concat(nets.map((n) => [n, n] as [string, string])), { key: "net", onChange: () => preview() });
  const source = textField(saved.source, { key: "source", placeholder: "found: the chip pin, e.g. U1.12" });
  const load = textField(saved.load, { key: "load", placeholder: "optional second port, e.g. J1.1" });
  const b0 = numField(saved.b0, { key: "b0", digits: 4 }), b1 = numField(saved.b1, { key: "b1", digits: 4 });
  const quality: Field<string> = selectField(saved.quality, [["draft", "Draft (fast, coarse mesh)"], ["normal", "Normal"], ["fine", "Fine (slow)"]], { key: "quality" });
  const solver: Field<string> = selectField(saved.solver, [["auto", "Fast for a feed, 3D for an antenna"], ["openems", "3D (openEMS, on the server)"]], { key: "solver" });
  const farfield = checkField(saved.farfield, "Radiation efficiency and gain (far field)", { key: "farfield" });
  const whole = checkField(saved.whole, "Simulate the whole board", { key: "whole", tip: "By default the whole board is simulated when it is small, else the antenna and feed with a margin" });
  const found = h("div", { class: "em-found", style: "font-size:12px;line-height:1.45;min-height:64px" });
  const status = h("div", { class: "em-status", style: "font-size:12px;margin:6px 0" });
  const bar = h("div", { style: "height:100%;width:0;background:var(--accent, #2f6fd6);transition:width .3s" });
  const gauge = h("div", { role: "progressbar", style: "height:10px;border:1px solid var(--line);border-radius:var(--r-1);background:var(--paper);overflow:hidden;display:none" }, bar);
  const report = h("div", { class: "em-report", style: "font-size:12px;line-height:1.5" });
  const plot = h("div", { class: "em-plot", style: "margin-top:6px" });
  let job: string | null = null, timer: number | null = null, plan: EmPlan | null = null, closed = false;
  const opts = (): EmOptions => {
    const band = b0.get() > 0 && b1.get() > b0.get() ? [b0.get() * 1e9, b1.get() * 1e9] as [number, number] : undefined;
    return { antenna: antenna.get() || undefined, net: net.get() || undefined, source: source.get().trim() || undefined, load: load.get().trim() || undefined,
      mode: antenna.get() ? "auto" : "line", band, quality: quality.get() as EmOptions["quality"], farfield: farfield.get(), whole_board: whole.get() || undefined };
  };
  const setBusy = (on: boolean): void => { if (run) run.disabled = on; if (stop) stop.disabled = !on; gauge.style.display = on ? "" : "none"; };
  let previewSeq = 0;
  const preview = async (): Promise<void> => {
    const seq = ++previewSeq; found.textContent = "Reading the board…";
    try {
      const [fab, fctx] = await Promise.all([loadFab(), fabContext()]); if (seq !== previewSeq || !fctx) return;
      plan = (fab as unknown as { emModel(c: unknown, o: EmOptions): EmPlan }).emModel(fctx, opts());
      const w = plan.what; if (!b0.get() && !b1.get()) { b0.set(Math.round(w.band_ghz[0] * 1e4) / 1e4); b1.set(Math.round(w.band_ghz[1] * 1e4) / 1e4); }
      found.replaceChildren(
        h("div", null, `${w.mode === "antenna" ? "Antenna" : "Feed"}: ${plan.model.title}${w.antenna_kind ? ` (${w.antenna_kind} antenna)` : ""}`),
        h("div", null, `Ports: ${plan.model.ports.map((p) => p.label).join("; ")}`),
        h("div", null, `Nets: ${w.chain_nets.join(", ")}${w.parts.length ? `; parts: ${w.parts.join(", ")}` : ""}`),
        h("div", null, `Region: ${w.region_mm[0]} x ${w.region_mm[1]} mm on ${w.layers.join(", ")}${w.whole_board ? " (whole board)" : ""}; ${plan.model.vias.length} vias; stackup ${w.stackup}`),
        ...plan.notes.map((n) => h("div", { style: "color:var(--muted)" }, n)));
      if (run) run.disabled = !!job;
    } catch (e) { if (seq !== previewSeq) return; plan = null; found.replaceChildren(h("div", { style: "color:var(--danger, #c33)" }, e instanceof Error ? e.message : String(e))); if (run) run.disabled = true; }
  };
  const show = (st: JobView): void => {
    const pct = Math.round((st.progress || 0) * 100); bar.style.width = `${pct}%`;
    if (st.state === "queued") status.textContent = `Waiting for the solver (another run is ahead)… ${st.waited_s || 0} s`;
    else if (st.state === "running") status.textContent = `Solving: ${st.phase || ""} ${pct} %${st.mesh && st.mesh.cells ? `, ${(st.mesh.cells / 1e6).toFixed(2)} M cells` : ""}${st.ran_s ? `, ${st.ran_s} s` : ""}`;
    else if (st.state === "failed") status.textContent = `The simulation failed: ${st.error || "openEMS stopped"}`;
    else if (st.state === "cancelled") status.textContent = "Stopped.";
    if (st.state === "done" && st.result) {
      const res = st.result; const mode = (res.info && res.info.mode) || (plan ? plan.what.mode : "antenna");
      const v = emVerdict(res, mode, 50);
      status.textContent = `Done in ${res.info && res.info.seconds ? res.info.seconds : st.ran_s} s${res.info && res.info.cells ? ` (${(res.info.cells / 1e6).toFixed(2)} M cells, ${res.info.fine_cell_mm} mm finest cell)` : ""}.`;
      report.replaceChildren(h("div", { style: `font-weight:600;color:${v.ok ? "var(--ok, #2a8a3a)" : "var(--danger, #c33)"}` }, v.ok ? "Matched" : "Needs work"), ...v.verdict.map((t) => h("div", null, t)),
        ...(v.match ? [h("div", { style: "margin-top:4px" }, `A matching network for ${(v.match.at_hz / 1e9).toFixed(3)} GHz: ${v.match.networks.map((n) => `${n.parts.join(", ")} (${n.topology})`).join("; or ")}.`)] : []));
      plot.innerHTML = emPlotSvg(res, `${plan ? plan.model.title : "openEMS"}`, undefined, effectiveTheme() === "dark");
      const svg = plot.querySelector("svg"); if (svg) { svg.setAttribute("width", "100%"); svg.removeAttribute("height"); }
    }
    if (st.state !== "queued" && st.state !== "running") { setBusy(false); job = null; if (timer !== null) { clearInterval(timer); timer = null; } }
  };
  const poll = async (): Promise<void> => {
    if (!job || closed) return;
    try { show(await api(`/api/em/${job}`) as JobView); } catch (e) { status.textContent = `Lost the run: ${e instanceof Error ? e.message : String(e)}`; setBusy(false); job = null; if (timer !== null) { clearInterval(timer); timer = null; } }
  };
  const start = async (): Promise<void> => {
    if (job) return;
    Object.assign(saved, { antenna: antenna.get(), net: net.get(), source: source.get(), load: load.get(), b0: b0.get(), b1: b1.get(), quality: quality.get(), farfield: farfield.get(), whole: whole.get(), solver: solver.get() });
    await preview(); if (!plan) return;
    report.replaceChildren(); plot.replaceChildren();
    // a feed (a chip antenna's, or one between two ports) is a transmission line: solved here, in a moment
    if (plan.model.mode === "line" && plan.circuit && solver.get() !== "openems") {
      status.textContent = "Solving the feed's cross-sections…"; await new Promise((r) => setTimeout(r, 30));
      try {
        const t0 = performance.now(); const { result: res, sections } = solveFeed(plan.circuit, plan.model.fmin, plan.model.fmax, plan.model.band, 401);
        res.info = { mode: "line", engine: "line", seconds: Math.round((performance.now() - t0) / 100) / 10 };
        show({ state: "done", phase: "", progress: 1, result: res });
        status.textContent = `Done in ${res.info.seconds} s on this computer: the feed as transmission lines (${sections.map((q) => `${q.len_mm} mm of ${q.w_mm} mm track on ${q.layer}, ${q.z0} ohm`).join("; ")}). Solver "3D (openEMS)" checks it in full on the server.`;
        if (plan.circuit.notes.length) report.append(...plan.circuit.notes.map((t) => h("div", { style: "color:var(--muted)" }, t)));
      } catch (e) { status.textContent = `The feed could not be solved: ${e instanceof Error ? e.message : String(e)}`; }
      return;
    }
    setBusy(true); status.textContent = "Starting…";
    try {
      const avail = await api("/api/em") as { available: boolean };
      if (!avail.available) { status.textContent = "This server cannot run openEMS (it is not installed here)."; setBusy(false); return; }
      const r = await api(`/api/docs/${docId}/em`, { method: "POST", body: JSON.stringify({ model: plan.model }) }) as { job: string; queued: number };
      job = r.job; timer = window.setInterval(() => { void poll(); }, 2000); void poll();
    } catch (e) { status.textContent = `Could not start: ${e instanceof Error ? e.message.replace(/^\d+ /, "") : String(e)}`; setBusy(false); }
  };
  let run: HTMLButtonElement | null = null, stop: HTMLButtonElement | null = null;
  openDialog({
    title: "EM Simulation (openEMS)", width: 900, height: 720, noOk: true, noEnter: true, modeless: true,
    extra: [{ label: "Stop", fn: () => { if (job) void api(`/api/em/${job}`, { method: "DELETE" }).catch(() => undefined); } }, { label: "Run", fn: () => { void start(); } }],
    cancel: () => { closed = true; if (timer !== null) clearInterval(timer); return true; },
    build(body, dlg) {
      const buttons = Array.from(dlg.dialog.querySelectorAll<HTMLButtonElement>(".kd-foot > button"));
      stop = buttons.find((b) => b.textContent === "Stop") || null; run = buttons.find((b) => b.textContent === "Run") || null;
      if (stop) stop.disabled = true; if (run) run.disabled = true;
      const row = (label: string, f: Field<unknown>) => h("div", { style: "display:grid;grid-template-columns:120px 1fr;gap:6px;align-items:center;margin:3px 0" }, h("label", null, label), f.el);
      const left = h("div", { style: "flex:0 0 300px;display:flex;flex-direction:column;gap:6px" },
        box("What to simulate", row("Antenna:", antenna as Field<unknown>), row("Feed net:", net as Field<unknown>), row("Source pad:", source as Field<unknown>), row("Second port:", load as Field<unknown>)),
        box("Sweep", row("Band from (GHz):", b0 as Field<unknown>), row("Band to (GHz):", b1 as Field<unknown>), row("Solver:", solver as Field<unknown>), row("3D quality:", quality as Field<unknown>), farfield.el, whole.el),
        note("A feed (a chip antenna's, or a line between two ports) is solved here in a moment: each track's cross-section by the field solver, the tracks, vias and matching parts cascaded as transmission lines. A printed antenna radiates, so it goes to openEMS on the server, which solves the copper, vias and stackup in 3D (a few minutes)."));
      const right = h("div", { style: "flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px;overflow:auto" }, box("Found on the board", found), box("Result", status, gauge, report, plot));
      body.append(h("div", { style: "display:flex;gap:10px;flex:1 1 auto;min-height:0" }, left, right));
      for (const f of [source, load]) f.input.addEventListener("change", () => { void preview(); });
      void preview();
    },
  });
}
