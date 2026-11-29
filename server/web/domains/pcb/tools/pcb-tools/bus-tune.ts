// pcb-tools/bus-tune.ts — automatic length and phase tuning of a whole match group at once (the Constraint Manager's
// "Tune Group", Route > Tune Match Group…): Cadence's auto-interactive delay tune / phase tune, built on the length
// tuner KiCad already has (tuning-tool.ts: PCB_TUNING_PATTERN and MEANDER_PLACER / DP_MEANDER_PLACER /
// MEANDER_SKEW_PLACER), so every meander it adds is an ordinary KiCad tuning pattern the person can edit afterwards.
//
// For each pass: the group is measured as the DRC measures it (constraint-manager.ts groupStatus); every member short
// of the target gets meanders for the difference.  A single net or a chain (one of its member nets: the series parts
// stay as they are) is tuned as a single track; a differential pair is tuned as a pair (both lines together, so the
// coupling stays), then its shorter line is phase tuned against the other (the skew placer) when the pair has a phase
// tolerance or is in the group.  The tuner tries the net's longest straight runs first, on both sides, and keeps the
// best partial result when one run has too little room, carrying the rest to the next run.  Delays (ps) become lengths
// through the net's tuning profile on the run's layer.  A second pass picks up what the measurement differences
// between the tuner's path and the DRC's (vias, pad-to-die) leave.  Members longer than the target cannot be shortened
// by meanders: they are reported.  All the patterns are one undo step.
import type { PcbCtx, Pt } from "./types";
import { groupStatus, measureNets, pruneModel, readModel, type CmModel, type CmUnit } from "./constraint-manager";
import { IU_PER_PS, canCalculateLengthForDelay, ldContext, lengthForDelay } from "./length-delay";
import { LENGTH_UNCONSTRAINED, TUNE_IU, TUNED, setTargetLength, setTargetSignalLength, setTargetSkew, setTargetSkewDelay } from "./meander";
import { settingsOf } from "./dialogs";
import { tuneBegin, tuneFinish, tuneUpdate, tuningPatternOf, type TunePattern } from "./tuning-tool";
import { chainNets, netOf } from "./nets";
import { netTable } from "./netlist";
import { S } from "./state";
import { layerOf, pt, widthOf } from "./util";

export interface TuneLine { member: string; net: string; before: number; after: number; target: number; ok: boolean; note?: string }
export interface TuneReport { group: string; unit: CmUnit; target: number; targetFrom: string; tolerance: number; lines: TuneLine[]; patterns: number; ok: boolean }
export interface TuneOptions { passes?: number; /** amplitude / spacing overrides (mm) */ maxAmplitude?: number; minAmplitude?: number; spacing?: number; /** a pair's phase tolerance when none is set (mm or the group's unit) */ phase?: number }

interface Run { item: KItem; len: number; a: Pt; b: Pt }
/** The net's tracks outside tuning patterns, longest first. */
function runsOf(doc: KDoc & { items: Map<string, KItem> }, net: string): Run[] {
  const NT = netTable(doc as never); const key = NT.key({ name: net, code: 0 } as never); const out: Run[] = [];
  for (const it of doc.items.values()) {
    if (it.kind !== "segment") continue;
    if (NT.key(netOf(it.node)) !== key) continue;
    const a = pt(it.node, "start"), b = pt(it.node, "end"); if (!a || !b) continue;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 0.5) continue;
    if (tuningPatternOf(doc as never, it.id)) continue;
    out.push({ item: it, len, a: a as Pt, b: b as Pt });
  }
  return out.sort((x, y) => y.len - x.len);
}
const TOOL = { single: "tunesingle", diffpair: "tunediff", skew: "tuneskew" } as const;
type Mode = keyof typeof TOOL;

/**
 * One pattern on a run: the tuner started on the run's first end, its end on the other, the meanders on `side`
 * (+1 / -1 of the run's direction), aiming at `goal` (mm: the tuning path's length for single / pair, the skew for
 * skew) within [lo, hi].  Returns the gain (mm of path, or of skew) and whether it was committed, or null when the
 * tuner could not start there.
 */
function tryRun(ctx: PcbCtx, mode: Mode, run: Run, side: number, goal: (lineLength: number) => { min: number; opt: number; max: number }, st0: Partial<{ maxAmp: number; minAmp: number; spacing: number }>, commit: boolean, span: [number, number] = [0, 1]) {
  const was = S.modTool; S.modTool = TOOL[mode];
  try {
    const u: Pt = [(run.b[0] - run.a[0]) / run.len, (run.b[1] - run.a[1]) / run.len], n: Pt = [-u[1] * side, u[0] * side];
    const inset = Math.min(1, run.len * 0.08);
    const d0 = run.len * span[0] + inset, d1 = run.len * span[1] - inset; if (d1 - d0 < 1) return null;
    const A: Pt = [run.a[0] + u[0] * d0, run.a[1] + u[1] * d0], B: Pt = [run.a[0] + u[0] * d1, run.a[1] + u[1] * d1];
    S.tune.pattern = null; tuneBegin(ctx, run.item, A);
    const T = S.tune.pattern as TunePattern | null; if (!T) return null;
    const st = T.st;
    st.overrideCustomRules = true; st.isTimeDomain = false; st.singleSided = false;
    if (st0.maxAmp) st.maxAmp = Math.round(st0.maxAmp * TUNE_IU); if (st0.minAmp) st.minAmp = Math.round(st0.minAmp * TUNE_IU); if (st0.spacing) st.spacing = Math.round(st0.spacing * TUNE_IU);
    setTargetSignalLength(st, LENGTH_UNCONSTRAINED);
    const g = goal(T.coupled != null ? (T.lastLength ?? T.lineLength) - T.coupled : T.lineLength);
    if (mode === "skew") { setTargetSkew(st, Math.round(g.opt * TUNE_IU)); st.skew.min = Math.round(g.min * TUNE_IU); st.skew.max = Math.round(g.max * TUNE_IU); setTargetSkewDelay(st, 0); }
    else { setTargetLength(st, Math.round(g.opt * TUNE_IU)); st.target.min = Math.round(g.min * TUNE_IU); st.target.max = Math.round(g.max * TUNE_IU); }
    T.hasRuleTarget = true;
    const amp = st.maxAmp / TUNE_IU;
    T.cursor = [B[0] + n[0] * amp, B[1] + n[1] * amp];
    const before = T.coupled != null ? T.lineLength - T.coupled : T.lineLength;   // tuneUpdate moves the skew placer's lastLength
    tuneUpdate(ctx);
    const res = T.res; if (!res || !res.hasMeanders) { S.tune.pattern = null; return { gain: 0, tuned: false, committed: false }; }
    const now = res.length / TUNE_IU - (T.coupled != null ? T.coupled : 0);
    const out = { gain: now - before, tuned: res.status === TUNED, committed: false };
    if (commit) { tuneFinish(ctx); out.committed = true; } else S.tune.pattern = null;
    return out;
  } finally { S.modTool = was; if (!commit) S.tune.pattern = null; }
}

/** Lengthen a net (single track or pair) by `add` mm, within [add - lo, add + hi]; returns what it gained and the patterns added. */
function lengthen(ctx: PcbCtx, mode: "single" | "diffpair", net: string, add: number, lo: number, hi: number, st0: TuneOptions, span?: [number, number]): { gain: number; patterns: number } {
  let left = add, patterns = 0;
  const ov = { maxAmp: st0.maxAmplitude, minAmp: st0.minAmplitude, spacing: st0.spacing };
  for (let round = 0; round < 6 && left > lo * 0.5 && left > 0.01; round++) {
    const runs = runsOf(ctx.doc as never, net).slice(0, 8); if (!runs.length) break;
    let best: { run: Run; side: number; gain: number; tuned: boolean } | null = null;
    for (const run of runs) {
      for (const side of [1, -1]) {
        const want = left;
        const r = tryRun(ctx, mode, run, side, (L) => ({ min: L + want - lo, opt: L + want, max: L + want + hi }), ov, false, span);
        if (!r || r.gain <= 0.001) continue;
        if (!best || (r.tuned && !best.tuned) || (r.tuned === best.tuned && r.gain > best.gain)) best = { run, side, gain: r.gain, tuned: r.tuned };
        if (r.tuned) break;
      }
      if (best && best.tuned) break;
    }
    if (!best) break;
    const want = left;
    const r = tryRun(ctx, mode, best.run, best.side, (L) => ({ min: L + want - lo, opt: L + want, max: L + want + hi }), ov, true, span);
    if (!r || !r.committed) break;
    patterns++; left -= r.gain;
    if (r.tuned) break;
  }
  return { gain: add - left, patterns };
}
/** Phase tune a pair: the shorter line meandered to the longer within ±tol (mm). */
function phaseTune(ctx: PcbCtx, shorter: string, tol: number, st0: TuneOptions, span?: [number, number]): number {
  const ov = { maxAmp: st0.maxAmplitude, minAmp: st0.minAmplitude, spacing: st0.spacing };
  let patterns = 0;
  for (let round = 0; round < 3; round++) {
    const runs = runsOf(ctx.doc as never, shorter).slice(0, 8); let done = false, any = false;
    for (const run of runs) {
      for (const side of [1, -1]) {
        const r = tryRun(ctx, "skew", run, side, () => ({ min: -tol * 0.9, opt: 0, max: tol * 0.9 }), ov, false, span);
        if (!r || r.gain <= 0.001) continue;
        const c = tryRun(ctx, "skew", run, side, () => ({ min: -tol * 0.9, opt: 0, max: tol * 0.9 }), ov, true, span);
        if (c && c.committed) { patterns++; any = true; done = c.tuned; }
        break;
      }
      if (any) break;
    }
    if (done || !any) break;
  }
  return patterns;
}

/** Tune a match group of the model (or of the rules text's model). */
export function tuneGroup(ctx: PcbCtx, groupName: string, model?: CmModel | null, opts: TuneOptions = {}): TuneReport {
  const m = pruneModel(model || readModel((ctx as { customRules?: string | null }).customRules || null));
  const g = m.groups.find((x) => x.name === groupName); if (!g) throw new Error(`No match group named "${groupName}"`);
  const s = settingsOf(ctx);
  // one undo step: the first pattern opens it, the others amend it
  let commits = 0; const base = ctx;
  const wctx = Object.create(base) as PcbCtx;
  wctx.commit = (changes: never, _label?: string, o?: Record<string, unknown>) => { base.commit(changes, "Tune Match Group", Object.assign({}, o || {}, commits++ ? { amend: true } : {})); };
  const measure = () => { const ld = ldContext(ctx.doc, s); return { ld, st: groupStatus(ctx.doc, ld, m, g, measureNets(ld)) }; };
  const first = measure().st;
  const tol = g.tolerance, ps = g.unit === "ps";
  let patterns = 0;
  const pairPhase = new Map<string, number>();
  for (const o of m.objects) if (o.kind === "pair" && typeof o.phase === "number") pairPhase.set(o.name, o.phase);
  const phased = new Set<string>();
  const passes = Math.max(1, Math.min(4, opts.passes ?? 3));
  for (let pass = 0; pass < passes; pass++) {
    const { ld } = measure();
    let work = false;
    // phase first, on the tail of the shorter line's longest run (the pair's length tuning takes the head, and a
    // pair pattern adds the same to both lines, so the phase stays): each pair of the group within its tolerance (the pair's own, else the option's, else a tenth of the group's)
    for (const x of g.members) if (x.kind === "pair") {
      const { st: now } = measure();
      const two = now.entries.filter((y) => y.member.kind === "pair" && y.member.name === x.name); if (two.length !== 2) continue;
      const ptol = pairPhase.get(x.name) ?? opts.phase ?? Math.max(0.05, tol * 0.1);
      const [a, b] = two[0].value <= two[1].value ? [two[0], two[1]] : [two[1], two[0]];
      if (b.value - a.value <= ptol) continue;
      const lenTol = ps ? (() => { const L = (v: number) => { const rep = runsOf(ctx.doc as never, a.net)[0]; const gctx = { net: a.net, layer: rep ? layerOf(rep.item.node) : "F.Cu", width: rep ? widthOf(rep.item.node, 0.2) : 0.2, coupled: true, gap: 0 }; const ld2 = ldContext(ctx.doc, s); return canCalculateLengthForDelay(ld2, gctx) ? lengthForDelay(ld2, v * IU_PER_PS, gctx) : v; }; return L(ptol); })() : ptol;
      const np = phaseTune(wctx, a.net, lenTol, opts, [0.62, 1]); patterns += np; if (np) { work = true; phased.add(x.name); }
    }
    const { st } = measure();
    // the longest at the start stays the target (a member tuned a hair past it does not move it)
    const target = !g.target || g.target.kind === "longest" ? Math.max(first.target, Math.min(st.target, first.target + tol * 0.5)) : st.target;
    const seenPairs = new Set<string>();
    for (const e of st.entries) {
      const short = target - e.value; if (short <= tol * 0.5) continue;
      // the room under the target: aim at the target less a quarter of the tolerance (inside the window on both sides)
      const aim = short - tol * 0.25, lo = tol * 0.7, hi = Math.max(0.001, tol * 0.2);
      const toLen = (v: number, net: string) => {
        if (!ps) return v;
        const rep = runsOf(ctx.doc as never, net)[0]; const layer = rep ? layerOf(rep.item.node) : "F.Cu", width = rep ? widthOf(rep.item.node, 0.2) : 0.2;
        const gctx = { net, layer, width, coupled: e.member.kind === "pair", gap: 0 };
        return canCalculateLengthForDelay(ld, gctx) ? lengthForDelay(ld, v * IU_PER_PS, gctx) : 0;
      };
      if (e.member.kind === "pair") {
        if (seenPairs.has(e.member.name)) continue; seenPairs.add(e.member.name);
        // the pair as a pair: its longer line sets where it stands
        const both = st.entries.filter((x) => x.member === e.member || (x.member.kind === "pair" && x.member.name === e.member.name));
        const longer = both.reduce((a, b) => (b.value > a.value ? b : a));
        const shortP = target - longer.value;
        if (shortP > tol * 0.5) {
          const r = lengthen(wctx, "diffpair", longer.net, toLen(shortP - tol * 0.25, longer.net), toLen(lo, longer.net), toLen(hi, longer.net), opts, phased.has(e.member.name) ? [0, 0.6] : undefined);
          patterns += r.patterns; if (r.patterns) work = true;
        }
        continue;
      }
      // a chain: its member net with the most straight track takes the meanders
      let net = e.net;
      if (e.member.kind === "chain") {
        const ranked = chainMembers(ctx, e.member.name).map((n) => ({ n, room: runsOf(ctx.doc as never, n).reduce((a, r) => a + r.len, 0) })).sort((a, b) => b.room - a.room);
        if (!ranked.length || !ranked[0].room) continue; net = ranked[0].n;
      }
      const r = lengthen(wctx, "single", net, toLen(aim, net), toLen(lo, net), toLen(hi, net), opts);
      patterns += r.patterns; if (r.patterns) work = true;
    }
    if (!work) break;
  }
  const end = measure().st;
  const lines: TuneLine[] = end.entries.map((e) => {
    const was = first.entries.find((f) => f.label === e.label);
    const over = e.delta > g.tolerance + 1e-6;
    return { member: e.member.kind === "pair" ? e.member.name.split("|")[0] : e.member.name, net: e.label, before: was ? was.value : e.value, after: e.value, target: end.target, ok: e.ok,
      note: e.ok ? undefined : over ? "longer than the target: meanders cannot shorten it (reroute it shorter, or pick it as the target)" : "not enough free room beside its tracks for the meanders it needs" };
  });
  for (const n of end.missing) lines.push({ member: n, net: n, before: 0, after: 0, target: end.target, ok: false, note: "not on the board or not routed" });
  return { group: g.name, unit: g.unit, target: end.target, targetFrom: end.targetFrom, tolerance: g.tolerance, lines, patterns, ok: lines.every((l) => l.ok) };
}
const chainMembers = (ctx: PcbCtx, chain: string): string[] => chainNets(ctx.doc as never, chain);
