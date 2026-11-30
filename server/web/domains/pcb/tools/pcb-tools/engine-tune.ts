// pcb-tools/engine-tune.ts — the length tuners (Tune Length of a Single Track / of a Differential Pair / Skew) on
// KiCad's own tuner: PCB_TUNING_PATTERN and the router's MEANDER_PLACER in the wasm engine (PNS_HEADLESS_SESSION's
// "tune" steps), the way DRAWING_TOOL::PlaceTuningPattern runs them.  Motion picks the track under the cursor and
// tries a pattern on it (the status box shows its length against the target); the first click starts the pattern,
// motion stretches it, the second click commits the pattern with its meanders; Escape and Undo drop it; 1 / 2 / 3 / 4
// step the spacing and amplitude.  The tool's settings (S.tuneSettings, the Length Tuning Settings dialog) go with
// each start.  tuning-patterns.ts keeps the TypeScript tuner for when the engine cannot run.
import type { PcbCtx, Pt } from "./types";
import type { MeanderSettings, TuneRange } from "./meander";
import { drawEnginePreview, engineRouting, engineSend, type EngineAnswer } from "./engine-route";
import { sizeUnits } from "./edit-commands";
import { msgTime } from "./length-delay";
import { msgValue, unescapeName } from "./msgpanel";
import { netOf } from "./nets";
import { netNameOf } from "./app-state";
import { S } from "./state";
import { tuneMode } from "./tuning-tool";

type Range = { min: number; opt: number; max: number };
interface EngineMeander {
  minAmplitude: number; maxAmplitude: number; spacing: number; cornerStyle: "round" | "chamfer"; cornerRadiusPercentage: number;
  singleSided: boolean; initialSide: "left" | "right" | "default"; overrideCustomRules: boolean; isTimeDomain: boolean; lengthTolerance?: number;
  targetLength: Range; targetLengthDelay: Range; targetSkew: Range; targetSkewDelay: Range;
}
/** PNS_HEADLESS_SESSION::tuneStatus. */
type TuneAnswer = EngineAnswer & {
  picked?: string; settings?: EngineMeander; patternSettings?: EngineMeander; ruleTarget?: boolean; origin?: [number, number]; end?: [number, number];
  status?: "too_short" | "too_long" | "tuned"; statusText?: string; length?: number; delay?: number; hasMeanders?: boolean;
};

const T = { active: false, starting: false, last: null as TuneAnswer | null, ctx: null as PcbCtx | null };

/** The tuners run on the engine while it can route. */
export const engineTuning = (): boolean => engineRouting();
/** A pattern is being placed on the engine. */
export const engineTuneActive = (): boolean => T.active || T.starting;

const range = (r: TuneRange | undefined): Range => ({ min: Math.round(r ? r.min : 0), opt: Math.round(r ? r.opt : 0), max: Math.round(r ? r.max : 0) });
/** The tool's settings (MeanderSettings, IU = nm) as the engine reads them (readMeanderSettings). */
function meanderOf(st: MeanderSettings): EngineMeander {
  return {
    minAmplitude: Math.round(st.minAmp), maxAmplitude: Math.round(st.maxAmp), spacing: Math.round(st.spacing),
    cornerStyle: st.round ? "round" : "chamfer", cornerRadiusPercentage: Math.round(st.crPct), singleSided: !!st.singleSided,
    initialSide: st.initialSide < 0 ? "left" : st.initialSide > 0 ? "right" : "default", overrideCustomRules: !!st.overrideCustomRules,
    isTimeDomain: !!st.isTimeDomain, targetLength: range(st.target), targetLengthDelay: range(st.targetDelay), targetSkew: range(st.skew), targetSkewDelay: range(st.skewDelay),
  };
}
/** The engine's answer onto the tools: commit what the tuner committed, show what it shows. */
function apply(ctx: PcbCtx, a: TuneAnswer | null): TuneAnswer | null {
  const U = S.tune;
  if (!a) { if (T.active) ctx.toast("The KiCad engine stopped. Start the pattern again."); T.active = false; T.last = null; U.picker = null; ctx.requestRender(); return null; }
  if (a.changes && a.changes.length && !ctx.viewOnly) ctx.commit(Object.assign(a.changes, { skipTeardrops: true }), "Tune");
  if (a.error) ctx.toast(a.error);
  T.active = a.state === "tune"; T.last = a;
  U.picker = a.picked || null;
  // the settings the steps left (the spacing / amplitude keys) are the tool's
  const keep = S.tuneSettings[tuneMode()];
  if (a.settings && keep) { keep.spacing = a.settings.spacing; keep.maxAmp = a.settings.maxAmplitude; keep.minAmp = a.settings.minAmplitude; }
  ctx.requestRender();
  return a;
}
function send(ctx: PcbCtx, step: string, at?: Pt | null, extra?: Record<string, unknown>): Promise<TuneAnswer | null> {
  T.ctx = ctx;
  const cmd: Record<string, unknown> & { op: string } = { op: "tune", step, mode: tuneMode(), ...(extra || {}) };
  return engineSend(ctx, cmd, at || null, { raw: true }).then((a) => apply(ctx, a as TuneAnswer | null));
}

/** Motion: the track under the cursor is picked (no pattern yet) or the pattern stretches to the cursor. */
export function engineTuneMove(ctx: PcbCtx, mm: Pt): void {
  S.tune.cursor = mm.slice();
  if (T.starting) return;
  // DRAWING_TOOL's collector: within a few pixels of the cursor
  const threshold = Math.round((6 / Math.max(ctx.zoom || 1, 1e-6)) * 1e6);
  void send(ctx, "hover", mm, { threshold });
}
/** A click: the first starts the pattern on the picked track (with the tool's settings), the second commits it. */
export function engineTuneClick(ctx: PcbCtx, mm: Pt): void {
  if (ctx.viewOnly) { ctx.toast("View-only access"); return; }
  S.tune.cursor = mm.slice();
  if (T.starting) return;
  if (!T.active) {
    if (!S.tune.picker) return;
    T.starting = true;
    void send(ctx, "start", mm, { meander: meanderOf(S.tuneSettings[tuneMode()]) }).finally(() => { T.starting = false; });
    return;
  }
  void send(ctx, "fix", mm);
}
/** Escape / Undo / another tool: the pattern is dropped, the board untouched (EditCancel). */
export function engineTuneCancel(ctx: PcbCtx | null): boolean {
  if (!T.active && !T.starting) { T.last = null; return false; }
  T.active = false; T.last = null;
  const c = ctx || T.ctx; if (c) void send(c, "cancel");
  return true;
}
/** 1 / 2 / 3 / 4: MEANDER_PLACER_BASE::SpacingStep / AmplitudeStep on the pattern being placed. */
export function engineTuneStep(ctx: PcbCtx, what: "spacing" | "amplitude", sign: number): void { void send(ctx, what, null, { sign }); }
/** The Length Tuning Settings dialog closed with OK: the pattern being placed takes the tool's settings (ApplyToolSettings). */
export function engineTuneSettings(ctx: PcbCtx): void { if (T.active) void send(ctx, "settings", null, { meander: meanderOf(S.tuneSettings[tuneMode()]) }); }

/** What the status box (TUNING_STATUS_VIEW_ITEM) shows, from the engine's placer. */
export function engineTuneStatus(ctx: PcbCtx): { scope: string; label: string; value: string; min: string; max: string } | null {
  const a = T.last; if (!a || (!T.active && !a.picked)) return null;
  const skew = tuneMode() === "skew", st = a.patternSettings || a.settings; const td = !!(st && st.isTimeDomain);
  const units = sizeUnits(); const mm = (v: number) => msgValue(v / 1e6, units).replace(/ (mm|mils|in)$/, "");
  const ps = (v: number) => (v / 1e6).toFixed(2);   // attoseconds to ps, no units
  let min = "---", max = "---";
  if (st) {
    const r = skew ? (td ? st.targetSkewDelay : st.targetSkew) : (td ? st.targetLengthDelay : st.targetLength);
    const huge = 1e15;   // MINOPTMAX's unset max (std::numeric_limits<int>::max)
    if (r && (r.min || (r.max && r.max < huge))) { min = td ? ps(r.min) : mm(r.min); max = r.max && r.max < 2147483647 ? (td ? ps(r.max) : mm(r.max)) : "---"; }
  }
  const it = a.picked ? ctx.doc.items.get(a.picked) : null;
  const name = it ? netNameOf(ctx, netOf(it.node)) : "";
  const value = td ? msgTime(a.delay || 0) : msgValue((a.length || 0) / 1e6, units);
  return { scope: name ? unescapeName(name) : "", label: skew ? "current skew" : td ? "current delay" : "current length", value: (skew ? "Skew: " : "Net: ") + value, min, max };
}
/** The tuned path (or the trial pattern on the picked track) over the board. */
export function drawEngineTune(c: CanvasRenderingContext2D, px: number): boolean {
  const a = T.last; if (!a || !a.preview) return false;
  drawEnginePreview(c, a.preview, px); return true;
}
/** What the board render leaves out while the tuned path is shown: the router's hidden originals. */
export function engineTuneHiddenIds(): Set<string> | null {
  const a = T.last; return T.active && a && a.preview && a.preview.hidden && a.preview.hidden.length ? new Set(a.preview.hidden) : null;
}
