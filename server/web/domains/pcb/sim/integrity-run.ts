// web/domains/pcb/sim/integrity-run — the check_signal_integrity and simulate_power tools, shared by the MCP host
// and the harness's local engine: the arguments read, the engines run (si-check.ts, ir-drop.ts) and the answer cut
// down to what a reader (a person or a model) needs, with the edits that carry out a backdrill plan and a map.
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FabContext } from "../fab";
import { boardHeader } from "../canvas/board-setup";
import { boardModel, type BoardModel, type Node } from "../fab/model";
import { isSupply } from "../router/netkind";
import { siCheckModel, siSummary, SiError, type SiOptions, type SiResult } from "./si-check";
import { irBestLayer, irDropModel, irMapSvg, irSummary, voltsOf, IrError, type IrOptions, type IrResult } from "./ir-drop";
import { bare, edgeLines, isGround, netCopper } from "./integrity-base";
import { pdnAc, pdnBrief, pdnPlotSvg } from "./pdn-ac";
import { thermalModel, thermalMapSvg, thermalSummary, ThermalError, type ThermalOptions, type ThermalResult } from "./thermal";

export { SiError, IrError, ThermalError };
const num = (v: unknown): number | undefined => (typeof v === "number" && isFinite(v) ? v : undefined);

const modelOf = (ctx: FabContext): BoardModel => boardModel(ctx.doc, typeof ctx.setup === "string" ? ((boardHeader(ctx.setup).setup as Node | null) || null) : (ctx.setup || null), ctx.variant);
const LEVEL: Record<string, number> = { error: 0, warning: 1, note: 2 };

/** A backdrill plan as the set_backdrill edit that carries it out. */
export function backdrillEdits(r: SiResult): any[] {
  return r.backdrill.map((b) => Object.assign(b.id ? { op: "set_backdrill", id: b.id } : { op: "set_backdrill", x: b.at[0], y: b.at[1] }, { start: b.start, end: b.end, size: b.size }));
}

export function siArgs(a: any): SiOptions {
  const o: SiOptions = {};
  if (Array.isArray(a.nets) && a.nets.length) o.nets = a.nets.map(String); else if (typeof a.net === "string" && a.net) o.nets = [a.net];
  if (a.scope === "all") o.scope = "all";
  for (const k of ["margin", "step", "return_via_mm", "rate_gbps", "max_stub_mm", "backdrill_oversize", "backdrill_residual_mm", "perforation_mm"] as const) if (typeof a[k] === "number") (o as any)[k] = a[k];
  if (a.rates && typeof a.rates === "object") o.rates = a.rates;
  return o;
}

/** check_signal_integrity: the reference plane under the fast nets, their return vias, via stubs and a backdrill plan. */
export function checkSignalIntegrity(ctx: FabContext, a: any): { result: any } {
  const r = siCheckModel(modelOf(ctx), siArgs(a || {}));
  const findings = r.findings.slice().sort((p, q) => LEVEL[p.level] - LEVEL[q.level]);
  const max = typeof a.max_findings === "number" ? Math.max(1, a.max_findings) : 60;
  const vias = r.vias.filter((v) => !v.ok);
  return { result: {
    ok: r.ok, summary: siSummary(r), stackup: r.stackup,
    nets: r.nets.slice(0, 60), more_nets: r.nets.length > 60 ? r.nets.length - 60 : undefined,
    findings: findings.slice(0, max), more_findings: findings.length > max ? findings.length - max : undefined,
    stubs_too_long: vias.length ? vias.slice(0, 40) : undefined, vias_checked: r.vias.length,
    backdrill: r.backdrill.length ? r.backdrill : undefined,
    backdrill_edits: r.backdrill.length ? backdrillEdits(r) : undefined,
    next: r.backdrill.length ? "To backdrill them, pass backdrill_edits to apply_changes (propose: true to let the people decide); export_fab then writes the backdrill drill files." : undefined,
    rules: r.rules, notes: r.notes.length ? r.notes : undefined,
  } };
}

/** The supply nets of a board that have copper to solve: tracks or a pour, and two or more pads. */
export function supplyNets(m: BoardModel): string[] {
  const nc = netCopper(m); const out: string[] = [];
  const pours = new Set(m.fills.map((f) => f.net).filter(Boolean) as string[]);
  for (const [net, pads] of nc.pads) {
    if (!net || isGround(net) || !isSupply(net) || pads.length < 2) continue;
    if (nc.tracks.has(net) || pours.has(net)) out.push(net);
  }
  return out.sort((p, q) => (voltsOf(q) || 0) - (voltsOf(p) || 0) || p.localeCompare(q));
}

export function irArgs(a: any, net: string): IrOptions {
  const o: IrOptions = { net };
  if (a.source !== undefined) o.source = Array.isArray(a.source) ? a.source.map(String) : String(a.source);
  if (a.loads && typeof a.loads === "object") o.loads = a.loads;
  for (const k of ["volts", "current", "cell", "plating", "temp_c", "max_drop_pct", "rise_c"] as const) if (typeof a[k] === "number") (o as any)[k] = a[k];
  return o;
}

function brief(r: IrResult, all: boolean): any {
  const loads = r.loads.slice().sort((p, q) => q.drop_mv - p.drop_mv);
  const tracks = r.tracks.slice().sort((p, q) => Number(q.over) - Number(p.over) || q.amps / q.limit_a - p.amps / p.limit_a);
  const vias = r.vias.slice().sort((p, q) => Number(q.over) - Number(p.over) || q.amps / q.limit_a - p.amps / p.limit_a);
  return {
    net: r.net, ok: r.ok, summary: irSummary(r), volts: r.volts, current_a: r.current, source: r.source,
    worst: r.worst, loads: all ? loads.slice(0, 40) : loads.slice(0, 5), more_loads: loads.length > (all ? 40 : 5) ? loads.length - (all ? 40 : 5) : undefined,
    peak_density: r.peak_density, power_mw: r.power_mw,
    tracks: all ? tracks.slice(0, 20) : tracks.filter((t) => t.over).slice(0, 5), vias: all ? vias.slice(0, 20) : vias.filter((v) => v.over).slice(0, 5),
    findings: r.findings.slice(0, all ? 40 : 8),
    solver: all ? { cell_mm: r.cell_mm, unknowns: r.unknowns, iterations: r.iterations, residual: r.residual, resistivity_ohm_m: r.resistivity } : undefined,
    assumed: r.assumed.length ? r.assumed : undefined, notes: all && r.notes.length ? r.notes : undefined,
    layers: r.maps.map((q) => q.layer),
  };
}

/** simulate_power: DC voltage drop and current density on one supply net (or every one), with a map. */
export function simulatePower(ctx: FabContext, a: any): { result: any; svg?: string } {
  a = a || {}; const m = modelOf(ctx);
  if (a.mode === "ac") {
    // the AC impedance of the net's PDN at its load against the target, with decaps that would meet it (pdn-ac.ts)
    const nets = typeof a.net === "string" && a.net ? [a.net] : supplyNets(m);
    if (!nets.length) throw new IrError("The board has no supply net to analyse (3V3, +5V, VBUS …). Name the net.");
    if (nets.length > 1 && !(typeof a.net === "string" && a.net)) throw new IrError(`mode ac looks at one net: name it (${nets.slice(0, 8).map(bare).join(", ")}).`);
    const r = pdnAc(m, { net: nets[0], target_ohm: num(a.target_ohm), volts: num(a.volts), ripple_pct: num(a.ripple_pct), transient_a: num(a.transient_a ?? a.current), load: typeof a.load === "string" ? a.load : undefined,
      vrm_r: num(a.vrm_r), vrm_l_nh: num(a.vrm_l_nh), f_max: num(a.f_max), suggest: a.suggest !== false, add: Array.isArray(a.add) ? a.add : undefined });
    return { result: Object.assign(pdnBrief(r), { plot: a.plot === false ? undefined : "|Z| against frequency with the target (dashed red) and the curve with the suggested capacitors (dashed green)" }), svg: a.plot === false ? undefined : pdnPlotSvg(r, { width: typeof a.width_px === "number" ? a.width_px : undefined }) };
  }
  if (a.mode === "thermal") return simulateThermal(m, a);
  const what: "drop" | "density" = a.map === "density" ? "density" : "drop";
  const nets = typeof a.net === "string" && a.net ? [a.net] : supplyNets(m);
  if (!nets.length) throw new IrError("The board has no supply net with copper to solve (3V3, +5V, VBUS …). Name the net.");
  if (nets.length === 1) {
    const r = irDropModel(m, irArgs(a, nets[0]));
    const layer = typeof a.layer === "string" && r.maps.some((q) => q.layer === a.layer) ? a.layer : irBestLayer(r);
    const svg = a.plot === false || !layer ? undefined : irMapSvg(r, layer, what, { outline: edgeLines(m) });
    return { result: Object.assign(brief(r, true), { map: svg ? `${what === "drop" ? "voltage drop" : "current density"} on ${layer}` : undefined }), svg: svg || undefined };
  }
  // every supply net: each solved with the defaults, the worst one drawn
  const out: any[] = []; const failed: { net: string; why: string }[] = []; let worst: IrResult | null = null;
  for (const net of nets.slice(0, 12)) {
    try {
      const r = irDropModel(m, irArgs(Object.assign({}, a, { source: undefined, loads: undefined, volts: undefined }), net)); out.push(brief(r, false));
      if (r.worst && (!worst || !worst.worst || r.worst.drop_pct > worst.worst.drop_pct)) worst = r;
    } catch (e) { failed.push({ net: bare(net), why: e instanceof Error ? e.message : String(e) }); }
  }
  const layer = worst ? irBestLayer(worst) : null;
  const svg = worst && layer && a.plot !== false ? irMapSvg(worst, layer, what, { outline: edgeLines(m) }) : "";
  return { result: { ok: out.every((x) => x.ok), nets: out, could_not_solve: failed.length ? failed : undefined, more_nets: nets.length > 12 ? nets.slice(12).map(bare) : undefined,
    map: svg && worst ? `${what === "drop" ? "voltage drop" : "current density"} of ${worst.net} on ${layer}, the net with the largest drop` : undefined,
    next: "Name one net (with its source, loads or current) for the full answer: every load, track and via." }, svg: svg || undefined };
}

export function thermalArgs(a: any): ThermalOptions {
  const o: ThermalOptions = {};
  const rec = (v: unknown): Record<string, number> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => typeof x === "number")) as Record<string, number> : undefined);
  o.powers = rec(a.powers); o.limits = rec(a.limits); o.theta_jb = rec(a.theta_jb);
  if (a.rails && typeof a.rails === "object" && !Array.isArray(a.rails)) o.rails = a.rails;
  else if (typeof a.net === "string" && a.net && (typeof a.current === "number" || (a.loads && typeof a.loads === "object"))) o.rails = { [a.net]: { current: num(a.current), loads: a.loads, source: a.source, volts: num(a.volts) } };
  for (const k of ["ambient_c", "airflow_ms", "h_top", "h_bottom", "board_max_c", "cell", "plating"] as const) if (typeof a[k] === "number") (o as any)[k] = a[k];
  if (a.couple === false) o.couple = false;
  return o;
}

/** The thermal answer cut down for a reader: no cell arrays. */
export function thermalBrief(r: ThermalResult): any {
  return { ok: r.ok, summary: thermalSummary(r), ambient_c: r.ambient_c, max: r.max, heat: r.heat, parts: r.parts.slice(0, 30), more_parts: r.parts.length > 30 ? r.parts.length - 30 : undefined,
    hotspots: r.hotspots, rails: r.rails.length ? r.rails : undefined, findings: r.findings.slice(0, 40), air: r.air,
    solver: { cell_mm: r.cell_mm, unknowns: r.unknowns, iterations: r.iterations, coupling_rounds: r.coupling.iterations, settled: r.coupling.settled, materials: r.materials, stackup: r.stackup },
    assumed: r.assumed.length ? r.assumed : undefined, notes: r.notes.length ? r.notes : undefined, layers: r.maps.map((q) => q.layer) };
}

/** simulate_power mode thermal: the board's temperature from the parts' power and the rails' copper, coupled with the DC drop. */
export function simulateThermal(m: BoardModel, a: any): { result: any; svg?: string } {
  const r = thermalModel(m, thermalArgs(a));
  const layer = typeof a.layer === "string" && r.maps.some((q) => q.layer === a.layer) ? a.layer : r.max.layer;
  const svg = a.plot === false ? undefined : thermalMapSvg(r, layer, { outline: edgeLines(m), width: typeof a.width_px === "number" ? Math.min(1400, a.width_px) : undefined });
  return { result: Object.assign(thermalBrief(r), { map: svg ? `temperature on ${layer}` : undefined,
    next: r.ok ? undefined : "Spread the heat (a pour on the hot part's pads' net, thermal vias under its exposed pad to a plane, inner-layer copper) with apply_changes, then run it again." }), svg: svg || undefined };
}
