// web/domains/pcb/sim/si-ddr — DDR timing on the routed board: the memory bus's nets found by name (data lanes DQ /
// DQS / DM, address and command, the clock), each simulated from the controller's pin to every memory pin it reaches
// (si-wave.ts: the flight time into the receiver's load, as IBIS measures it, and the signal quality), then the
// timing a JEDEC part needs checked against it: DQ to DQS skew in every byte lane and the setup and hold margins
// that leaves against tDS / tDH (DDR4: the DQ receiver mask TdIVW), address and command to clock skew at every
// memory with tIS / tIH, and the skew inside the DQS and clock pairs.  The base values are JEDEC's without slew-rate
// derating; the memory's own datasheet values can be passed.
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { BoardModel, Footprint } from "../fab/model";
import { bare, r2, r3 } from "./integrity-base";
import { siWaveform, type PinSpec, type WaveResult } from "./si-wave";
import { netTopology, pathBetween, pathDelay, TopologyError } from "./si-topology";

export interface DdrOptions {
  family?: "ddr2" | "ddr3" | "ddr4" | "lpddr4";
  /** MT/s (found: the usual top rate of the family) */
  rate_mts?: number;
  /** the controller (U1) and the memories (U2, U3): found by part */
  controller?: string; memories?: string[];
  /** skew budgets, ps (found per family) and the timing the memory needs, ps (JEDEC base when left out) */
  dq_dqs_ps?: number; addr_ck_ps?: number; pair_ps?: number;
  t_ds_ps?: number; t_dh_ps?: number; t_is_ps?: number; t_ih_ps?: number;
  /** the controller's own output skew, ps, taken off every margin */
  controller_skew_ps?: number;
  models?: Record<string, PinSpec>;
  /** simulate each net (default) or take the routed electrical length only (faster) */
  simulate?: boolean;
}

export interface DdrNet { net: string; group: string; lane?: number; to: { memory: string; pin: string; flight_ns: number | null; route_ns: number; route_mm: number }[]; quality?: { overshoot_v: number; ringback_margin_v: number | null; ok: boolean } }
export interface DdrCheck { check: string; group: string; memory?: string; value_ps: number; limit_ps: number; margin_ps: number; ok: boolean; worst?: string }
export interface DdrResult {
  family: string; rate_mts: number; ui_ps: number; tck_ps: number; controller: string; memories: string[];
  nets: DdrNet[]; checks: DdrCheck[]; ok: boolean;
  timing: { t_ds_ps: number; t_dh_ps: number; t_is_ps: number; t_ih_ps: number; source: string; dq_mask_ui?: number };
  findings: { level: "error" | "warning" | "note"; text: string }[]; notes: string[];
}

const MEMORY = /DDR|SDRAM|MT4[0-2]|MT5[2-3]|MT6[0-2]|K4[ABEFHU]|H5[ATAN]|H9|IS4[36]|NT5|W63|W97|W94|AS4C|EDB|KVR|LPDDR/i;
/** JEDEC base setup / hold (ps) by family and data rate, before slew derating (JESD79-2, -3, -4). */
const TIMING: Record<string, Record<number, [number, number, number, number]>> = {
  ddr2: { 400: [150, 275, 350, 475], 533: [100, 225, 250, 375], 667: [100, 175, 200, 275], 800: [50, 125, 175, 250] },
  ddr3: { 800: [75, 150, 200, 275], 1066: [25, 100, 125, 200], 1333: [30, 65, 65, 140], 1600: [10, 45, 45, 120], 1866: [68, 70, 65, 100], 2133: [55, 55, 60, 95] },
  ddr4: { 1600: [0, 0, 115, 140], 1866: [0, 0, 100, 125], 2133: [0, 0, 80, 105], 2400: [0, 0, 62, 87], 2666: [0, 0, 55, 80], 3200: [0, 0, 40, 65] },
  lpddr4: { 3200: [0, 0, 62, 62], 4266: [0, 0, 62, 62] },
};
const TOP: Record<string, number> = { ddr2: 800, ddr3: 1600, ddr4: 2400, lpddr4: 3200 };
const BUDGET: Record<string, { dq: number; addr: number; pair: number }> = { ddr2: { dq: 30, addr: 50, pair: 5 }, ddr3: { dq: 20, addr: 25, pair: 3 }, ddr4: { dq: 10, addr: 20, pair: 2 }, lpddr4: { dq: 8, addr: 15, pair: 2 } };

/** Which DDR signal a net is: its group and byte lane. */
export function ddrGroup(net: string): { group: "dq" | "dqs" | "dm" | "addr" | "ck"; lane?: number; neg?: boolean } | null {
  const b = bare(net).toUpperCase().replace(/^.*[/.]/, "").replace(/^(DDR\d?|MEM|SDRAM|DRAM|LP\d?)_?/, "");
  let m = /^DQS(\d*)(_?[PNTC]|[+-]|#|_?BAR)?$/.exec(b) || /^(?:L|U)?DQS(\d*)(_?[PNTC]|[+-])?$/.exec(b);
  if (m) return { group: "dqs", lane: m[1] ? Number(m[1]) : 0, neg: /N|C|-|#|BAR/.test(m[2] || "") };
  // the lane after the polarity: DQS_P3, DQS_N3, DQSP0
  m = /^DQS_?([PNTC])(\d+)$/.exec(b); if (m) return { group: "dqs", lane: Number(m[2]), neg: /N|C/.test(m[1]) };
  m = /^DQ(\d+)$/.exec(b); if (m) return { group: "dq", lane: Math.floor(Number(m[1]) / 8) };
  m = /^(?:DM|DQM|DMI)(\d*)$/.exec(b); if (m) return { group: "dm", lane: m[1] ? Number(m[1]) : 0 };
  m = /^(?:CK|CLK)(\d*)(_?[PNTC]|[+-]|#)?$/.exec(b); if (m) return { group: "ck", neg: /N|C|-|#/.test(m[2] || "") };
  if (/^(M?A\d+|BA\d|BG\d|RAS[#N]?|CAS[#N]?|WE[#N]?|CS\d*[#N]?|CKE\d*|ODT\d*|ACT[#N]?|PAR(ITY)?|CA\d+)$/.test(b)) return { group: "addr" };
  return null;
}

/** DDR timing of the board's memory bus. */
export function ddrTiming(m: BoardModel, o: DdrOptions = {}): DdrResult {
  const names = Array.from(new Set(m.tracks.map((t) => t.net || "").concat(m.footprints.flatMap((f) => f.pads.map((p) => p.net))))).filter(Boolean);
  const bus = names.map((n) => ({ net: n, g: ddrGroup(n) })).filter((x) => x.g) as { net: string; g: NonNullable<ReturnType<typeof ddrGroup>> }[];
  if (!bus.length) throw new TopologyError("No DDR nets were found by name (DQ0, DQS0_P, DM0, A0, BA0, CK_P …).");
  // a DDR bus has its strobes or at least its differential clock: data lines alone (an older SDRAM or DRAM, a
  // parallel bus with D0..D7 called DQ) are not checked against DDR timing
  if (!bus.some((x) => x.g.group === "dqs") && !(bus.some((x) => x.g.group === "ck" && !x.g.neg) && bus.some((x) => x.g.group === "ck" && x.g.neg)))
    throw new TopologyError(`${bus.length} nets are named like a memory bus (${bus.slice(0, 3).map((x) => bare(x.net)).join(", ")} …) but there is no data strobe (DQS) or differential clock (CK_P / CK_N): this is not a DDR bus, so its DDR timing is not checked.`);
  const family = o.family || (bus.some((x) => /DDR4/i.test(x.net)) ? "ddr4" : bus.some((x) => /LPDDR4/i.test(x.net)) ? "lpddr4" : bus.some((x) => /DDR2/i.test(x.net)) ? "ddr2" : "ddr3");
  const rate = o.rate_mts || TOP[family]; const ui = 1e6 / rate; const tck = 2 * ui;
  // the chips on the bus: the memories by part, the controller the other chip with most bus pins
  const count = new Map<Footprint, number>();
  for (const f of m.footprints) { if (!/^(U|IC)\d/i.test(f.ref)) continue; const n = f.pads.filter((p) => bus.some((x) => x.net === p.net)).length; if (n) count.set(f, n); }
  const chips = Array.from(count.entries()).sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  const mems = o.memories ? chips.filter((f) => o.memories!.includes(f.ref)) : chips.filter((f) => MEMORY.test(`${f.value} ${f.lib}`));
  const ctrl = o.controller ? chips.find((f) => f.ref === o.controller) : chips.find((f) => !mems.includes(f));
  if (!ctrl) throw new TopologyError("The controller was not found: name it (controller: \"U1\").");
  const memList = mems.length ? mems : chips.filter((f) => f !== ctrl);
  if (!memList.length) throw new TopologyError("No memory part was found on the bus: name them (memories: [\"U2\"]).");
  const tv = TIMING[family] || TIMING.ddr3; const near = Number(Object.keys(tv).reduce((a, b) => (Math.abs(Number(b) - rate) < Math.abs(Number(a) - rate) ? b : a)));
  const [tds0, tdh0, tis0, tih0] = tv[near];
  const timing = { t_ds_ps: o.t_ds_ps ?? tds0, t_dh_ps: o.t_dh_ps ?? tdh0, t_is_ps: o.t_is_ps ?? tis0, t_ih_ps: o.t_ih_ps ?? tih0,
    source: `${o.t_ds_ps || o.t_is_ps ? "given, else " : ""}JEDEC ${family.toUpperCase()}-${near} base values (no slew derating)`, dq_mask_ui: family === "ddr4" || family === "lpddr4" ? (family === "ddr4" ? 0.2 : 0.22) : undefined };
  const budget = BUDGET[family] || BUDGET.ddr3; const notes: string[] = []; const findings: DdrResult["findings"] = [];
  const simulate = o.simulate !== false;
  const nets: DdrNet[] = [];
  for (const { net, g } of bus) {
    const drv = ctrl.pads.find((p) => p.net === net); if (!drv) continue;
    const out: DdrNet = { net: bare(net), group: g.group, lane: g.lane, to: [] };
    let w: WaveResult | null = null; let t;
    try { t = netTopology(m, net); } catch { continue; }
    const drvPin = t.pins.find((p) => p.pad === drv); if (!drvPin) continue;
    const memPins = t.pins.filter((p) => memList.includes(p.pad.fp));
    if (!memPins.length) continue;
    if (simulate) {
      try { w = siWaveform(m, { net, driver: drvPin.name, receivers: t.pins.filter((p) => p !== drvPin).map((p) => p.name), crosstalk: false, models: o.models }); }
      catch (e) { notes.push(`${bare(net)}: ${e instanceof Error ? e.message : String(e)}`); }
    }
    for (const mp of memPins) {
      const path = pathBetween(t, drvPin.node, mp.node); if (!path) { findings.push({ level: "error", text: `${bare(net)} does not reach ${mp.name} through the routing.` }); continue; }
      const pd = pathDelay(t, path); const rx = w ? w.receivers.find((r) => r.pin === mp.name) : null;
      out.to.push({ memory: mp.ref, pin: mp.name, flight_ns: rx ? rx.delay_rise_ns : null, route_ns: r3(pd.td * 1e9), route_mm: r2(pd.len) });
    }
    if (w) { const worst = w.receivers.filter((r) => memPins.some((p) => p.name === r.pin)).sort((a, b) => Number(a.ok) - Number(b.ok))[0]; if (worst) out.quality = { overshoot_v: worst.overshoot_v, ringback_margin_v: worst.ringback_margin_v, ok: worst.ok }; if (worst && !worst.ok) findings.push({ level: "warning", text: `${bare(net)} at ${worst.pin}: ${w.findings.filter((f) => f.pin === worst.pin).map((f) => f.text).join(" ")}` }); }
    nets.push(out);
  }
  const tOf = (n: DdrNet, mem: string): number | null => { const x = n.to.find((q) => q.memory === mem); return x ? (x.flight_ns ?? x.route_ns) * 1000 : null; };
  const checks: DdrCheck[] = []; const cs = o.controller_skew_ps ?? 0;
  const push = (c: Omit<DdrCheck, "ok" | "margin_ps"> & { margin_ps?: number }): void => { const margin = c.margin_ps ?? c.limit_ps - Math.abs(c.value_ps); checks.push(Object.assign({}, c, { value_ps: Math.round(c.value_ps * 10) / 10, margin_ps: Math.round(margin * 10) / 10, ok: margin >= 0 })); };
  for (const mem of memList.map((f) => f.ref)) {
    // byte lanes: DQ and DM against their strobe
    const lanes = new Set(nets.filter((n) => n.lane !== undefined && (n.group === "dq" || n.group === "dm")).map((n) => n.lane!));
    for (const lane of lanes) {
      const dqs = nets.filter((n) => n.group === "dqs" && n.lane === lane && !ddrGroup(n.net)!.neg).map((n) => tOf(n, mem)).find((x) => x !== null);
      if (dqs === undefined || dqs === null) { const any = nets.some((n) => n.lane === lane && n.to.some((q) => q.memory === mem)); if (any) findings.push({ level: "warning", text: `Byte lane ${lane} reaches ${mem} but its DQS${lane} does not: the lane's skew cannot be checked.` }); continue; }
      const dq = nets.filter((n) => n.lane === lane && (n.group === "dq" || n.group === "dm")).map((n) => ({ n, t: tOf(n, mem) })).filter((x) => x.t !== null) as { n: DdrNet; t: number }[];
      if (!dq.length) continue;
      const sk = dq.map((x) => ({ net: x.n.net, s: x.t - dqs })); const late = sk.reduce((a, b) => (b.s > a.s ? b : a)), early = sk.reduce((a, b) => (b.s < a.s ? b : a));
      const worst = Math.abs(late.s) > Math.abs(early.s) ? late : early;
      push({ check: "DQ to DQS skew", group: `lane ${lane}`, memory: mem, value_ps: worst.s, limit_ps: budget.dq, worst: worst.net });
      if (timing.dq_mask_ui) {
        const win = (ui - timing.dq_mask_ui * ui) / 2 - Math.max(Math.abs(late.s), Math.abs(early.s)) - cs;
        push({ check: "DQ receiver mask margin", group: `lane ${lane}`, memory: mem, value_ps: Math.max(Math.abs(late.s), Math.abs(early.s)), limit_ps: (ui - timing.dq_mask_ui * ui) / 2, margin_ps: win, worst: worst.net });
      } else {
        push({ check: "Data setup margin (tDS)", group: `lane ${lane}`, memory: mem, value_ps: Math.max(0, late.s), limit_ps: ui / 2 - timing.t_ds_ps, margin_ps: ui / 2 - timing.t_ds_ps - Math.max(0, late.s) - cs, worst: late.net });
        push({ check: "Data hold margin (tDH)", group: `lane ${lane}`, memory: mem, value_ps: Math.max(0, -early.s), limit_ps: ui / 2 - timing.t_dh_ps, margin_ps: ui / 2 - timing.t_dh_ps - Math.max(0, -early.s) - cs, worst: early.net });
      }
    }
    // address and command against the clock
    const ck = nets.filter((n) => n.group === "ck" && !ddrGroup(n.net)!.neg).map((n) => tOf(n, mem)).find((x) => x !== null);
    const addr = nets.filter((n) => n.group === "addr").map((n) => ({ n, t: tOf(n, mem) })).filter((x) => x.t !== null) as { n: DdrNet; t: number }[];
    if (addr.length && ck !== undefined && ck !== null) {
      const sk = addr.map((x) => ({ net: x.n.net, s: x.t - ck })); const late = sk.reduce((a, b) => (b.s > a.s ? b : a)), early = sk.reduce((a, b) => (b.s < a.s ? b : a));
      const worst = Math.abs(late.s) > Math.abs(early.s) ? late : early;
      push({ check: "Address/command to CK skew", group: "addr/cmd", memory: mem, value_ps: worst.s, limit_ps: budget.addr, worst: worst.net });
      push({ check: "Address setup margin (tIS)", group: "addr/cmd", memory: mem, value_ps: Math.max(0, late.s), limit_ps: tck / 2 - timing.t_is_ps, margin_ps: tck / 2 - timing.t_is_ps - Math.max(0, late.s) - cs, worst: late.net });
      push({ check: "Address hold margin (tIH)", group: "addr/cmd", memory: mem, value_ps: Math.max(0, -early.s), limit_ps: tck / 2 - timing.t_ih_ps, margin_ps: tck / 2 - timing.t_ih_ps - Math.max(0, -early.s) - cs, worst: early.net });
    } else if (addr.length) findings.push({ level: "warning", text: `The clock does not reach ${mem}: the address and command timing cannot be checked.` });
    // DQS to CK at the memory: trained by write levelling on DDR3 and later, a hard limit (tDQSS) on DDR2
    const dqs0 = nets.filter((n) => n.group === "dqs" && !ddrGroup(n.net)!.neg).map((n) => ({ n, t: tOf(n, mem) })).filter((x) => x.t !== null) as { n: DdrNet; t: number }[];
    if (dqs0.length && ck !== undefined && ck !== null) {
      const worst = dqs0.reduce((a, b) => (Math.abs(b.t - ck) > Math.abs(a.t - ck) ? b : a));
      if (family === "ddr2") push({ check: "DQS to CK (tDQSS)", group: "strobe", memory: mem, value_ps: worst.t - ck, limit_ps: 0.25 * tck, worst: worst.n.net });
      else notes.push(`DQS to CK at ${mem}: ${Math.round(worst.t - ck)} ps (${worst.n.net}); write levelling trains it out on ${family.toUpperCase()}.`);
    }
  }
  // pairs: the two halves of each DQS and of the clock
  for (const g of ["dqs", "ck"] as const) {
    const ps = nets.filter((n) => n.group === g); const byLane = new Map<string, DdrNet[]>();
    for (const n of ps) { const k = `${n.lane ?? ""}`; (byLane.get(k) || byLane.set(k, []).get(k)!).push(n); }
    for (const [k, l] of byLane) {
      const p = l.find((n) => !ddrGroup(n.net)!.neg), q = l.find((n) => ddrGroup(n.net)!.neg); if (!p || !q) continue;
      for (const mem of memList.map((f) => f.ref)) {
        const a = p.to.find((x) => x.memory === mem), b = q.to.find((x) => x.memory === mem); if (!a || !b) continue;
        push({ check: `${g === "dqs" ? `DQS${k}` : "CK"} pair skew`, group: g === "dqs" ? `lane ${k}` : "clock", memory: mem, value_ps: (a.route_ns - b.route_ns) * 1000, limit_ps: o.pair_ps ?? budget.pair, worst: `${p.net} / ${q.net}` });
      }
    }
  }
  for (const c of checks) if (!c.ok) findings.push({ level: "error", text: `${c.check} (${c.group}${c.memory ? ` at ${c.memory}` : ""}): ${c.value_ps} ps${c.worst ? ` on ${c.worst}` : ""}, margin ${c.margin_ps} ps.` });
  if (!simulate) notes.push("Timing from the routed electrical length only (simulate: true adds each receiver's load).");
  notes.push(`${family.toUpperCase()}-${rate}: UI ${r2(ui)} ps, tCK ${r2(tck)} ps. Flight times are from ${ctrl.ref}'s pin into each memory pin's load; skews are compared at each memory.`);
  return { family, rate_mts: rate, ui_ps: r2(ui), tck_ps: r2(tck), controller: ctrl.ref, memories: memList.map((f) => f.ref), nets, checks, ok: !findings.some((f) => f.level === "error"), timing, findings, notes };
}

export function ddrSummary(r: DdrResult): string[] {
  const bad = r.checks.filter((c) => !c.ok); const tight = r.checks.slice().sort((a, b) => a.margin_ps - b.margin_ps)[0];
  return [`${r.family.toUpperCase()}-${r.rate_mts}: ${r.controller} to ${r.memories.join(", ")}, ${r.nets.length} nets, ${r.checks.length} timing checks.`,
    bad.length ? `${bad.length} check${bad.length === 1 ? "" : "s"} fail; the worst: ${bad[0].check} at ${bad[0].memory}, margin ${bad[0].margin_ps} ps.` : tight ? `Every check passes; the tightest: ${tight.check} (${tight.group} at ${tight.memory}), margin ${tight.margin_ps} ps.` : "No timing could be checked."];
}
