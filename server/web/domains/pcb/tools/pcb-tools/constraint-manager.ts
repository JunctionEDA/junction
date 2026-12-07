// pcb-tools/constraint-manager.ts — the Constraint Manager's model (Inspect > Constraint Manager…): every rule of the
// board in one place, the way Cadence's Constraint Manager keeps them, over what KiCad already has.
//
//  - Objects: net classes, net chains (KiCad's nets joined through series resistors, ferrites and AC-coupling caps:
//    Cadence's xnets), differential pairs (by name, BOARD::MatchDpSuffix) and single nets.  Each can carry track
//    width (min / opt / max), clearance, via diameter and drill, the pair's gap and uncoupled length, a length or
//    delay window (min / opt / max, mm or ps), a maximum via count, a chain's maximum stub (its topology: a daisy
//    chain between the chain's terminal pads) and a pair's phase tolerance (P against N).
//  - Match groups: nets, pairs and chains whose lengths or delays must agree within a tolerance, against the longest
//    member, one named member, or a fixed value (Cadence's relative propagation delay).
//
// Storage: one marked block at the end of the board's .kicad_dru (withManagedBlock, like the clearance matrix), holding
// the model as one JSON comment line and the KiCad custom rules made from it.  The rules are plain KiCad rules, so the
// desktop DRC, the web DRC, the interactive router (track width opt) and the tuning tool (length targets) all follow
// them, and they come after the person's own rules so the manager has the last word.  The only checks KiCad rules
// cannot say are a match group with a net chain in it (KiCad's skew compares nets, not chains), a group against a
// named member or a fixed value, and a pair's phase when the pair is also in a group (one skew rule per item); those
// are checked here (cmMarkers) with KiCad's skew_out_of_range wording, from the same length measurement as the DRC.
import type { BoardDoc, Conductor, DesignSettings, DrcMarker, Pt } from "./types";
import { calculateLengthDetails, chainNetclassSettings, IU_PER_PS, ldContext, lengthItemOf, type LDContext } from "./length-delay";
import { boardChainBridging, chainTopology, type TopologyStatus } from "./drc-chain";
import { matchDpSuffix } from "./diffpair";
import { boardChains, chainNets } from "./nets";
import { marker, netclassConstituents, withKiids } from "./drc";
import { K } from "./state";
import { layerOf, pt } from "./util";

export const CM_BEGIN = "# --- Junction constraint manager: begin (written by Constraint Manager; edit there, not here) ---";
export const CM_END = "# --- Junction constraint manager: end ---";
const CM_JSON = "# cm-model ";

export type CmKind = "class" | "chain" | "pair" | "net";
export type CmUnit = "mm" | "ps";
/** A min / opt / max window; a missing bound is not constrained. */
export interface MOM { min?: number | null; opt?: number | null; max?: number | null }
/** One object's constraints (lengths mm, delays ps). */
export interface CmObject {
  kind: CmKind; name: string;
  width?: MOM | null; clearance?: number | null; viaDiameter?: number | null; viaDrill?: number | null;
  /** a pair's (or a class's pairs') gap window and longest uncoupled stretch */
  gap?: MOM | null; uncoupled?: number | null;
  /** the length (mm) or delay (ps) window: a chain's is the whole chain through its series parts (net_chain_length) */
  length?: MOM | null; lengthUnit?: CmUnit;
  viaCount?: number | null;
  /** a chain's longest stub off the trunk between its terminal pads (stub_length) */
  stub?: number | null;
  /** a pair's phase tolerance: P against N */
  phase?: number | null; phaseUnit?: CmUnit;
  /** ours: the current (A) every track and via of the copper must carry, held to IPC-2221 for the temperature rise (K, 10 when unset) */
  current?: number | null; tempRise?: number | null;
}
export interface CmMember { kind: "net" | "pair" | "chain"; name: string }
export interface CmGroup {
  name: string; members: CmMember[]; tolerance: number; unit: CmUnit;
  /** what the members match: the longest (default), one member (its name, as listed), or a fixed value */
  target?: { kind: "longest" } | { kind: "member"; name: string } | { kind: "value"; value: number } | null;
}
export interface CmModel { v: 1; objects: CmObject[]; groups: CmGroup[] }
export const emptyModel = (): CmModel => ({ v: 1, objects: [], groups: [] });

// ---------------------------------------------------------------- storage
/** The model a rules file's block holds (an empty model without one). */
export function readModel(dru: string | null | undefined): CmModel {
  const t = dru || ""; const b = t.indexOf(CM_BEGIN); if (b < 0) return emptyModel();
  const e = t.indexOf(CM_END, b); const block = t.slice(b, e < 0 ? t.length : e);
  const line = block.split(/\r?\n/).find((l) => l.startsWith(CM_JSON)); if (!line) return emptyModel();
  try {
    const m = JSON.parse(line.slice(CM_JSON.length)) as CmModel;
    return { v: 1, objects: Array.isArray(m.objects) ? m.objects.filter((o) => o && o.name && o.kind) : [], groups: Array.isArray(m.groups) ? m.groups.filter((g) => g && g.name) : [] };
  } catch { return emptyModel(); }
}
/** The rules file with the manager's block replaced (an empty model takes the block out). */
export function withModel(dru: string | null | undefined, model: CmModel): string {
  let text = dru || "";
  const b = text.indexOf(CM_BEGIN), e = b >= 0 ? text.indexOf(CM_END, b) : -1;
  if (b >= 0 && e >= 0) text = (text.slice(0, b).replace(/\n+$/, "\n") + text.slice(e + CM_END.length).replace(/^\n+/, "")).replace(/\n{3,}/g, "\n\n");
  const clean = pruneModel(model);
  if (!/^\s*\(version\s+\d+\)/.test(text)) text = "(version 1)\n" + text.replace(/^\s+/, "");
  if (!clean.objects.length && !clean.groups.length) return text.replace(/\s+$/, "") + "\n";
  const rules = modelRules(clean);
  return text.replace(/\s+$/, "") + "\n\n" + CM_BEGIN + "\n" + CM_JSON + JSON.stringify(clean) + "\n" + rules + (rules ? "\n" : "") + CM_END + "\n";
}
const has = (v: number | null | undefined): v is number => typeof v === "number" && isFinite(v);
const momSet = (m: MOM | null | undefined) => !!m && (has(m.min) || has(m.opt) || has(m.max));
/** Is an object carrying anything? */
export function objectSet(o: CmObject): boolean {
  return momSet(o.width) || has(o.clearance) || has(o.viaDiameter) || has(o.viaDrill) || momSet(o.gap) || has(o.uncoupled) || momSet(o.length) || has(o.viaCount) || has(o.stub) || has(o.phase) || has(o.current);
}
/** The model without empty objects, empty groups or values a kind cannot take. */
export function pruneModel(m: CmModel): CmModel {
  const objects: CmObject[] = [];
  for (const o of m.objects) {
    const c: CmObject = { kind: o.kind, name: o.name };
    const mom = (v: MOM | null | undefined): MOM | null => { if (!momSet(v)) return null; const r: MOM = {}; if (has(v!.min)) r.min = v!.min; if (has(v!.opt)) r.opt = v!.opt; if (has(v!.max)) r.max = v!.max; return r; };
    if (o.kind !== "chain") { const w = mom(o.width); if (w) c.width = w; if (has(o.clearance)) c.clearance = o.clearance; if (has(o.viaDiameter)) c.viaDiameter = o.viaDiameter; if (has(o.viaDrill)) c.viaDrill = o.viaDrill; }
    else { const w = mom(o.width); if (w) c.width = w; if (has(o.clearance)) c.clearance = o.clearance; }
    if (o.kind === "pair" || o.kind === "class") { const g = mom(o.gap); if (g) c.gap = g; if (has(o.uncoupled)) c.uncoupled = o.uncoupled; }
    const l = mom(o.length); if (l) { c.length = l; c.lengthUnit = o.lengthUnit === "ps" ? "ps" : "mm"; }
    if (has(o.viaCount)) c.viaCount = Math.max(0, Math.trunc(o.viaCount));
    if (o.kind === "chain" && has(o.stub)) c.stub = o.stub;
    if (o.kind === "pair" && has(o.phase)) { c.phase = o.phase; c.phaseUnit = o.phaseUnit === "ps" ? "ps" : "mm"; }
    if (has(o.current) && o.current > 0) { c.current = o.current; if (has(o.tempRise) && o.tempRise > 0) c.tempRise = o.tempRise; }
    if (objectSet(c)) objects.push(c);
  }
  const groups = m.groups.filter((g) => g.name && g.members && g.members.length >= 1).map((g) => {
    const t = g.target && g.target.kind === "member" ? { kind: "member" as const, name: g.target.name } : g.target && g.target.kind === "value" && has(g.target.value) ? { kind: "value" as const, value: g.target.value } : null;
    const out: CmGroup = { name: g.name, members: g.members.map((x) => ({ kind: x.kind, name: x.name })), tolerance: has(g.tolerance) ? Math.max(0, g.tolerance) : 0, unit: g.unit === "ps" ? "ps" : "mm" };
    if (t) out.target = t; return out;
  });
  return { v: 1, objects, groups };
}

// ---------------------------------------------------------------- the rules
const q = (s: string): string => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/"/g, '\\"');
const rn = (s: string): string => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
const num = (v: number) => String(Math.round(v * 1e6) / 1e6);
const val = (v: number, unit: CmUnit = "mm") => num(v) + unit;
function momText(m: MOM, unit: CmUnit = "mm"): string {
  const p: string[] = []; if (has(m.min)) p.push(`(min ${val(m.min, unit)})`); if (has(m.opt)) p.push(`(opt ${val(m.opt, unit)})`); if (has(m.max)) p.push(`(max ${val(m.max, unit)})`); return p.join(" ");
}
/** The P and N nets of a pair named by its base (the name without the polarity character), from the board's nets. */
export function pairNets(base: string, nets: Iterable<string>): { P: string; N: string } | null {
  let P = "", N = "";
  for (const n of nets) { const m = matchDpSuffix(n); if (!m.rv || m.base !== base) continue; if (m.rv > 0) P = n; else N = n; }
  return P && N ? { P, N } : null;
}
/** The pair base names in a list of nets (both halves present). */
export function boardPairs(nets: Iterable<string>): { base: string; P: string; N: string }[] {
  // in name order, so that of two nets with the same base (DQS_P0 and DQS_P1) the same one wins everywhere
  const all = [...nets].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), set = new Set(all), out = new Map<string, { base: string; P: string; N: string }>();
  for (const n of all) { const m = matchDpSuffix(n); if (!m.rv || !set.has(m.complement) || out.has(m.base)) continue; out.set(m.base, m.rv > 0 ? { base: m.base, P: n, N: m.complement } : { base: m.base, P: m.complement, N: n }); }
  return [...out.values()].sort((a, b) => (a.base < b.base ? -1 : a.base > b.base ? 1 : 0));
}
/** A pair's two net names from its base: the model keeps "base|P|N" so the rules need no board. */
const pairKey = (o: { name: string }) => { const [base, P, N] = o.name.split("|"); return { base, P: P || base + "P", N: N || base + "N" }; };
export const pairName = (p: { base: string; P: string; N: string }) => `${p.base}|${p.P}|${p.N}`;
export const pairLabel = (name: string) => { const k = pairKey({ name }); return k.base.replace(/_$/, "") || k.base; };
/** The condition that holds for an object's copper. */
export function objectCondition(o: { kind: CmKind | CmMember["kind"]; name: string }): string {
  if (o.kind === "net") return `A.NetName == '${q(o.name)}'`;
  if (o.kind === "class") return `A.hasNetclass('${q(o.name)}')`;
  if (o.kind === "chain") return `A.inNetChain('${q(o.name)}')`;
  const p = pairKey(o); return `A.NetName == '${q(p.P)}' || A.NetName == '${q(p.N)}'`;
}
const ORDER: Record<CmKind, number> = { class: 0, chain: 1, pair: 2, net: 3 };
/** The member nets a member stands for. */
const memberNets = (m: CmMember): string[] => (m.kind === "pair" ? [pairKey(m).P, pairKey(m).N] : [m.name]);
/** Can KiCad's own skew rule check the group (members are nets or pairs, matched against the longest)? */
export function groupIsNative(m: CmModel, g: CmGroup): boolean {
  if (g.target && g.target.kind !== "longest") return false;
  if (g.members.some((x) => x.kind === "chain")) return false;
  const nets = new Set(g.members.flatMap(memberNets));
  // another group sharing a net would need two skew rules on one item
  for (const o of m.groups) if (o !== g && o.members.flatMap(memberNets).some((n) => nets.has(n))) return false;
  return true;
}
/** Is a pair's phase checked by a KiCad rule (it is in no group: one skew rule per item)? */
export function phaseIsNative(m: CmModel, o: CmObject): boolean {
  const p = pairKey(o); return !m.groups.some((g) => g.members.some((x) => memberNets(x).includes(p.P) || memberNets(x).includes(p.N)));
}
/** The KiCad custom rules for the model: classes, then chains, pairs and nets (the more particular later, so it wins), then the groups. */
export function modelRules(model: CmModel): string {
  const m = pruneModel(model); const out: string[] = [];
  const objs = m.objects.slice().sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
  for (const o of objs) {
    const label = o.kind === "pair" ? pairLabel(o.name) : o.name;
    const cond = objectCondition(o), cs: string[] = [];
    if (o.width && momSet(o.width)) cs.push(`(constraint track_width ${momText(o.width)})`);
    if (has(o.clearance)) cs.push(`(constraint clearance (min ${val(o.clearance)}))`);
    if (o.gap && momSet(o.gap)) cs.push(`(constraint diff_pair_gap ${momText(o.gap)})`);
    if (has(o.uncoupled)) cs.push(`(constraint diff_pair_uncoupled (max ${val(o.uncoupled)}))`);
    if (o.length && momSet(o.length)) cs.push(`(constraint ${o.kind === "chain" ? "net_chain_length" : "length"} ${momText(o.length, o.lengthUnit || "mm")})`);
    if (has(o.viaCount)) cs.push(`(constraint via_count (max ${Math.trunc(o.viaCount)}))`);
    if (o.kind === "chain" && has(o.stub)) cs.push(`(constraint stub_length (max ${val(o.stub)}))`);
    if (cs.length) out.push(`(rule "CM ${o.kind} ${rn(label)}"\n\t${cs.join("\n\t")}\n\t(condition "${cond}"))`);
    const vs: string[] = [];
    if (has(o.viaDiameter)) vs.push(`(constraint via_diameter (min ${val(o.viaDiameter)}))`);
    if (has(o.viaDrill)) vs.push(`(constraint hole_size (min ${val(o.viaDrill)}))`);
    if (vs.length) out.push(`(rule "CM ${o.kind} ${rn(label)} vias"\n\t${vs.join("\n\t")}\n\t(condition "A.Type == 'Via' && (${cond})"))`);
  }
  for (const o of objs) if (o.kind === "pair" && has(o.phase) && phaseIsNative(m, o))
    out.push(`(rule "CM pair ${rn(pairLabel(o.name))} phase"\n\t(constraint skew (max ${val(o.phase, o.phaseUnit || "mm")}) (within_diff_pairs))\n\t(condition "${objectCondition(o)}"))`);
  for (const g of m.groups) {
    if (!groupIsNative(m, g)) { out.push(`# match group "${g.name.replace(/\n/g, " ")}": checked by Junction (a net chain, a named target or a value is no KiCad skew rule)`); continue; }
    const cond = g.members.map((x) => objectCondition(x)).join(" || ");
    out.push(`(rule "CM group ${rn(g.name)}"\n\t(constraint skew (max ${val(g.tolerance, g.unit)}))\n\t(condition "${cond}"))`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------- measuring (as DRC_TEST_PROVIDER_MATCHED_LENGTH does)
export interface Measure { length: number; delay: number; /** ps */ vias: number; items: Conductor[] }
const OPTS = { optimiseVias: true, mergeTracks: true, optimiseTracesInPads: true, inferViaInPad: false };
/** Lengths, delays (ps) and via counts of every net with copper, as the matched-length DRC measures a net. */
export function measureNets(ld: LDContext): Map<string, Measure> {
  const by = new Map<string, Conductor[]>();
  for (const c of ld.conds) { if (c.kind === "zone" || !c.net) continue; let l = by.get(c.net); if (!l) by.set(c.net, (l = [])); l.push(c); }
  const out = new Map<string, Measure>();
  for (const [net, items] of by) {
    const d = calculateLengthDetails(ld, items.map((c) => lengthItemOf(ld, c)).filter((it) => it.type !== "unknown"), OPTS, null, null, false, true);
    out.set(net, { length: d.trackLength + d.viaLength + d.padToDieLength, delay: (d.trackDelay + d.viaDelay + d.padToDieDelay) / IU_PER_PS, vias: d.numVias, items });
  }
  return out;
}
export interface ChainMeasure extends Measure { status: TopologyStatus; maxStub: number; stubs: number; nets: string[] }
/** A net chain's length as net_chain_length measures it: the trunk between its terminal pads, or the members' sum plus the series parts. */
export function measureChain(doc: BoardDoc, ld: LDContext, chain: string, nets: Map<string, Measure>): ChainMeasure {
  const members = [...new Set(chainNets(doc as unknown as KDoc, chain))];
  let length = 0, delay = 0, vias = 0; const items: Conductor[] = [];
  for (const n of members) { const m = nets.get(n); if (!m) continue; length += m.length; delay += m.delay; vias += m.vias; items.push(...m.items); }
  const chainOf = (net: string) => { const b = boardChains(doc as unknown as KDoc).get(net); return b ? b.chain : ""; };
  const topo = chainTopology(doc, ld, chain, ld.conds.filter((c) => c.kind !== "zone" && chainOf(c.net) === chain));
  if (topo.status === "OK") { length = topo.trunkLength; delay = topo.trunkDelay / IU_PER_PS; }
  else { const [bl, bd] = boardChainBridging(doc, ld, chain); length += bl; delay += bd / IU_PER_PS; }
  return { length, delay, vias, items, status: topo.status, maxStub: topo.stubs.reduce((a, s) => Math.max(a, s.length), 0), stubs: topo.stubs.length, nets: members };
}
/** A group's members as measured entries: a pair gives two (P, N), a chain one. */
export interface GroupEntry { member: CmMember; label: string; net: string; value: number; items: Conductor[] }
export interface GroupStatus { group: CmGroup; native: boolean; target: number; targetFrom: string; entries: (GroupEntry & { delta: number; ok: boolean })[]; ok: boolean; missing: string[] }
export function groupStatus(doc: BoardDoc, ld: LDContext, model: CmModel, g: CmGroup, nets: Map<string, Measure>, chains?: Map<string, ChainMeasure>): GroupStatus {
  const ps = g.unit === "ps"; const entries: GroupEntry[] = [], missing: string[] = [];
  const pick = (m: Measure) => (ps ? m.delay : m.length);
  for (const x of g.members) {
    if (x.kind === "chain") {
      let c = chains && chains.get(x.name); if (!c) { c = measureChain(doc, ld, x.name, nets); if (chains) chains.set(x.name, c); }
      if (!c.items.length) { missing.push(x.name); continue; }
      entries.push({ member: x, label: x.name, net: x.name, value: pick(c), items: c.items });
    } else for (const n of memberNets(x)) {
      const m = nets.get(n); if (!m) { missing.push(n); continue; }
      entries.push({ member: x, label: n, net: n, value: pick(m), items: m.items });
    }
  }
  let target = 0, from = "";
  const t = g.target || { kind: "longest" as const };
  if (t.kind === "value") { target = t.value; from = "value"; }
  else if (t.kind === "member") { const e = entries.filter((e) => e.member.name === t.name || e.label === t.name); target = e.reduce((a, b) => Math.max(a, b.value), 0); from = e.length ? e.reduce((a, b) => (b.value > a.value ? b : a)).label : t.name; }
  else for (const e of entries) if (e.value > target || !from) { target = e.value; from = e.label; }
  const tol = g.tolerance + (ps ? 1e-6 : 1e-6);   // integer IU rounding in the DRC
  const out = entries.map((e) => { const delta = e.value - target; return Object.assign(e, { delta, ok: Math.abs(delta) <= tol }); });
  return { group: g, native: groupIsNative(model, g), target, targetFrom: from, entries: out, ok: out.every((e) => e.ok) && !missing.length, missing };
}

// ---------------------------------------------------------------- the checks KiCad's rules cannot say
const uidOf = (c: Conductor) => (c.kind === "pad" ? K.uuidOf(c.pad.node) : K.uuidOf(c.item.node)) || c.id;
function posOf(c: Conductor): Pt { if (c.kind === "pad") return [c.pad.x, c.pad.y]; const p = pt(c.item.node, c.kind === "via" ? "at" : "start"); return (p || [0, 0]) as Pt; }
const layerOfC = (c: Conductor) => (c.kind === "segment" || c.kind === "arc" ? layerOf(c.item.node) : "F.Cu");
const fmtV = (v: number, unit: CmUnit) => (unit === "ps" ? v.toFixed(2) + " ps" : (Math.round(v * 10000) / 10000).toFixed(4) + " mm");
function skewMarker(rule: string, e: { items: Conductor[]; label: string; value: number }, delta: number, tol: number, target: number, from: string, unit: CmUnit): DrcMarker {
  const it = e.items[0];
  const m = withKiids(marker("skew_out_of_range", "error", posOf(it)[0], posOf(it)[1],
    `Skew between tracks out of range (rule '${rule}' max skew ${fmtV(tol, unit)}; actual ${fmtV(delta, unit)}; target ${from === "value" ? "value" : "net length"} ${fmtV(target, unit)}${from && from !== "value" ? ` (from ${from})` : ""}; actual ${fmtV(e.value, unit)})`,
    Array.from(new Set(e.items.map((c) => c.id)))), e.items.map(uidOf));
  m.layer = layerOfC(it); m.rule = rule; return m;
}
/** DRC markers for the groups and phases no KiCad rule covers (see the file's head). */
export function cmMarkers(doc: BoardDoc, s: DesignSettings, model: CmModel | null | undefined): DrcMarker[] {
  if (!model || (!model.groups.length && !model.objects.some((o) => (o.kind === "pair" && has(o.phase)) || has(o.current)))) return [];
  const m = pruneModel(model); const out: DrcMarker[] = currentMarkers(doc, s, m);
  const todo = m.groups.filter((g) => !groupIsNative(m, g)), phases = m.objects.filter((o) => o.kind === "pair" && has(o.phase) && !phaseIsNative(m, o));
  if (!todo.length && !phases.length) return out;
  const ld = ldContext(doc, s); const nets = measureNets(ld); const chains = new Map<string, ChainMeasure>();
  for (const g of todo) {
    const st = groupStatus(doc, ld, m, g, nets, chains);
    for (const e of st.entries) if (!e.ok && e.items.length) out.push(skewMarker(`CM group ${g.name}`, e, e.delta, g.tolerance, st.target, st.targetFrom, g.unit));
  }
  for (const o of phases) {
    const p = pairKey(o), a = nets.get(p.P), b = nets.get(p.N); if (!a || !b) continue;
    const unit = o.phaseUnit || "mm", va = unit === "ps" ? a.delay : a.length, vb = unit === "ps" ? b.delay : b.length;
    const longer = va >= vb ? { label: p.P, value: va } : { label: p.N, value: vb }, shorter = va >= vb ? { items: b.items, label: p.N, value: vb } : { items: a.items, label: p.P, value: va };
    if (Math.abs(va - vb) > o.phase! + 1e-6 && shorter.items.length) out.push(skewMarker(`CM pair ${pairLabel(o.name)} phase`, shorter, shorter.value - longer.value, o.phase!, longer.value, longer.label, unit));
  }
  return out;
}

// ---------------------------------------------------------------- current-carrying capacity (ours)
/** IPC-2221's current for a conductor of cross-section `mm2` and a temperature rise (outer layers k 0.048, inner 0.024). */
export function ipc2221Amps(mm2: number, rise: number, inner: boolean): number {
  const mil2 = mm2 / (0.0254 * 0.0254);
  return (inner ? 0.024 : 0.048) * Math.pow(rise, 0.44) * Math.pow(mil2, 0.725);
}
/** IPC-2221: the track width (mm) that carries `amps` for the rise in copper `tmm` thick. */
export function ipc2221Width(amps: number, rise: number, tmm: number, inner: boolean): number {
  const mil2 = Math.pow(amps / ((inner ? 0.024 : 0.048) * Math.pow(rise, 0.44)), 1 / 0.725);
  return mil2 * 0.0254 * 0.0254 / tmm;
}
/** Via barrel plating assumed for a via's current (IPC-6012 class 2, 20 to 25 µm). */
export const VIA_PLATING_MM = 0.025;
/** The current object that applies to a net, the most specific first: the net, its pair, its chain, then its net class. */
export function currentFor(doc: BoardDoc, s: DesignSettings, m: CmModel, net: string): CmObject | null {
  s = chainNetclassSettings(doc, s);
  const withA = m.objects.filter((o) => has(o.current) && o.current! > 0); if (!withA.length || !net) return null;
  const byNet = withA.find((o) => o.kind === "net" && o.name === net); if (byNet) return byNet;
  for (const o of withA) if (o.kind === "pair") { const p = pairKey(o); if (p.P === net || p.N === net) return o; }
  for (const o of withA) if (o.kind === "chain" && chainNets(doc as never, o.name).includes(net)) return o;
  const classes = netclassConstituents(s, net);
  // several classes on one net: the largest current wins; the Default class only fills in for a net whose own
  // classes give none (KiCad's effective class takes from Default what its classes leave unset)
  let best: CmObject | null = null;
  for (const o of withA) if (o.kind === "class" && o.name !== "Default" && classes.includes(o.name) && (!best || o.current! > best.current!)) best = o;
  return best || withA.find((o) => o.kind === "class" && o.name === "Default") || null;
}
const objLabel = (o: CmObject) => (o.kind === "class" ? `net class ${o.name}` : o.kind === "pair" ? `pair ${pairLabel(o.name)}` : `${o.kind} ${o.name}`);
/** Tracks and vias too small for the current their net, pair, chain or net class must carry (IPC-2221 at the stackup's copper thickness). */
export function currentMarkers(doc: BoardDoc, s: DesignSettings, m: CmModel, counts?: Map<string, number>): DrcMarker[] {
  if (!m.objects.some((o) => has(o.current) && o.current! > 0)) return [];
  const ld = ldContext(doc, s); s = ld.s; const thick = new Map<string, number>();
  for (const it of ld.items) if (it.kind === "copper" && it.layer) thick.set(it.layer, it.th.reduce((a, b) => a + b, 0) || 0.035);
  const inner = (l: string) => l !== "F.Cu" && l !== "B.Cu"; const out: DrcMarker[] = []; const memo = new Map<string, CmObject | null>();
  const fmt = (v: number) => String(Math.round(v * 1000) / 1000);
  for (const c of ld.conds) {
    if (c.kind !== "segment" && c.kind !== "arc" && c.kind !== "via") continue;
    if (!memo.has(c.net)) memo.set(c.net, currentFor(doc, s, m, c.net)); const o = memo.get(c.net); if (!o) continue;
    const amps = o.current!, rise = has(o.tempRise) && o.tempRise! > 0 ? o.tempRise! : 10;
    const rule = `CM ${objLabel(o)} current ${fmt(amps)} A`;
    if (c.kind === "via") {
      const lim = ipc2221Amps(Math.PI * (c.drill + VIA_PLATING_MM) * VIA_PLATING_MM, rise, false); if (lim >= amps - 1e-9) continue;
      const p = pt(c.item.node, "at") || [0, 0]; const need = Math.ceil(amps / lim);
      const mk = withKiids(marker("generic_warning", "warning", p[0], p[1], `Via current (rule '${rule}', ${fmt(rise)} K rise; a ${fmt(c.drill)} mm via carries ${fmt(lim)} A; ${need} vias side by side carry it)`, [c.id]), [uidOf(c)]);
      mk.rule = rule; out.push(mk); if (counts) counts.set(c.net, (counts.get(c.net) || 0) + 1); continue;
    }
    const layer = layerOf(c.item.node); const t = thick.get(layer) ?? 0.035; const lim = ipc2221Amps(c.width * t, rise, inner(layer));
    if (lim >= amps - 1e-9) continue;
    const need = ipc2221Width(amps, rise, t, inner(layer)); const a = pt(c.item.node, "start") || [0, 0], b = pt(c.item.node, "end") || a;
    const mk = withKiids(marker("track_width", "error", (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, `Track width (rule '${rule}', ${fmt(rise)} K rise, ${fmt(t * 1000)} µm copper: min width ${fmt(need)} mm; actual ${fmt(c.width)} mm, carries ${fmt(lim)} A)`, [c.id]), [uidOf(c)]);
    mk.layer = layer; mk.rule = rule; out.push(mk); if (counts) counts.set(c.net, (counts.get(c.net) || 0) + 1);
  }
  return out;
}

// ---------------------------------------------------------------- the spreadsheet's figures
export interface ObjectActual { length: number; delay: number; vias: number; routed: boolean; phase?: number; phaseDelay?: number; status?: TopologyStatus; maxStub?: number; nets?: string[]; /** a chain's terminal pads, "J1.1" */ terminals?: string[] }
/** A pad's "REF.number" by its uuid. */
function padLabels(doc: BoardDoc): Map<string, string> {
  const out = new Map<string, string>();
  for (const it of doc.items.values()) {
    if (it.kind !== "footprint") continue;
    let ref = ""; for (const p of K.kids(it.node, "property")) if (K.str(p[1]) === "Reference") ref = K.str(p[2]);
    if (!ref) { const t = K.kids(it.node, "fp_text").find((x) => K.str(x[1]) === "reference"); if (t) ref = K.str(t[2]); }
    for (const pad of K.kids(it.node, "pad")) { const u = K.uuidOf(pad); if (u) out.set(u, `${ref || "?"}.${K.str(pad[1])}`); }
  }
  return out;
}
/** The measured figures of the board's nets, pairs and chains (what the Actual columns show). */
export function boardActuals(doc: BoardDoc, s: DesignSettings) {
  const ld = ldContext(doc, s); const nets = measureNets(ld); const chains = new Map<string, ChainMeasure>();
  const names = [...new Set(((doc.nets || new Map()) as Map<number, string>).values())].filter((n) => n);
  const chainNames = [...new Set([...boardChains(doc as unknown as KDoc).values()].map((c) => c.chain).filter(Boolean))].sort();
  for (const c of chainNames) chains.set(c, measureChain(doc, ld, c, nets));
  const net = (n: string): ObjectActual => { const m = nets.get(n); return m ? { length: m.length, delay: m.delay, vias: m.vias, routed: m.items.some((c) => c.kind !== "pad") } : { length: 0, delay: 0, vias: 0, routed: false }; };
  const pairs = boardPairs(names).map((p) => { const a = net(p.P), b = net(p.N); return { ...p, actual: { length: Math.max(a.length, b.length), delay: Math.max(a.delay, b.delay), vias: Math.max(a.vias, b.vias), routed: a.routed || b.routed, phase: Math.abs(a.length - b.length), phaseDelay: Math.abs(a.delay - b.delay) } as ObjectActual }; });
  const bc = boardChains(doc as unknown as KDoc); let labels: Map<string, string> | null = null;
  const chainRows = chainNames.map((c) => {
    const m = chains.get(c)!; const terms: string[] = [];
    for (const n of m.nets) { const b = bc.get(n); if (!b) continue; for (const u of b.pads) if (u) { labels = labels || padLabels(doc); terms.push(labels.get(u) || u); } }
    return { name: c, actual: { length: m.length, delay: m.delay, vias: m.vias, routed: m.items.some((x) => x.kind !== "pad"), status: m.status, maxStub: m.maxStub, nets: m.nets, terminals: [...new Set(terms)] } as ObjectActual };
  });
  return { ld, nets, chains, names: names.sort(), net, pairs, chainRows };
}
/** One check of an object against its window: "" when it holds (or nothing is set), else why not. */
export function windowCheck(v: number, w: MOM | null | undefined, unit: CmUnit = "mm"): string {
  if (!w) return ""; const eps = 1e-6;
  if (has(w.min) && v < w.min - eps) return `${fmtV(v, unit)} is under the minimum ${fmtV(w.min, unit)}`;
  if (has(w.max) && v > w.max + eps) return `${fmtV(v, unit)} is over the maximum ${fmtV(w.max, unit)}`;
  return "";
}
