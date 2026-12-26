// sim/live/engine-api.ts — what the Simulate pane asks of KiCad's schematic engine (eeschema/sim/sim_model_estimate.cpp
// and sim_probe.cpp, the wasm export jx_sim routed through the schematic worker as { t: "sim" }).  The engine is the
// only place models are estimated and wire currents are solved; this file only names the request and answer shapes of
// the spec (sim-modernize/spec.md, "Shared C++ core" 3) and forwards them.
//
// The forwarding function is the core's `schEngineSim(request)` in ../../engine/bridge.ts (it boots the schematic
// worker, hands it the project as engine jobs do and posts { t: "sim", request }, the way engineDatasheet posts
// { t: "datasheet" }).  It is looked up at run time, so a build without it still opens the pane: every call then
// answers { error } and the pane keeps to what ngspice alone gives (voltages, pin currents, power) and leaves out
// the wire-segment arrows and the estimated models.
import * as bridge from "../../engine/bridge";

/** A model parameter the estimator chose, and where it came from ("datasheet p.4", "typical"). */
export interface EstimateParam { name: string; value: number | string; unit?: string; from?: string }
/** One symbol's model as the estimator sees it. */
export interface EstimatedPart {
  ref: string; kind: string; estimated: boolean;
  /** "datasheet p.N" or "typical" */
  source: string;
  params: EstimateParam[];
  spice?: string;
}
/** A netlist item of an estimated part (the netlist answer's `items`): its SPICE name, current vectors and model pins. */
export interface EngineItem { name: string; currents?: string[]; pins?: { symbolPin: string; modelPin: string }[] }
/** The item as jx_sim writes it (sch_engine_main.cpp simItems): pin number -> { net, current vector, sign }. */
interface CoreItem { name: string; pins?: Record<string, { net?: string; current?: string; sign?: number }> }
/** jx_sim's items in the pane's shape: one current per model pin, or the one current of a two-pin part. */
export function normalizeItems(items: unknown): Record<string, EngineItem> {
  const out: Record<string, EngineItem> = {};
  for (const [ref, raw] of Object.entries((items || {}) as Record<string, EngineItem | CoreItem>)) {
    if (!raw || typeof raw !== "object") continue;
    if (Array.isArray((raw as EngineItem).pins) || Array.isArray((raw as EngineItem).currents)) { out[ref] = raw as EngineItem; continue; }
    const entries = Object.entries((raw as CoreItem).pins || {});
    const pins = entries.map(([num]) => ({ symbolPin: num, modelPin: num }));
    const cur = entries.map(([, p]) => p.current || "");
    const two = entries.length === 2 && cur[0] && cur[0] === cur[1];
    if (two) { const first = entries.findIndex(([, p]) => (p.sign ?? 1) > 0); if (first === 1) pins.reverse(); }
    out[ref] = { name: raw.name, pins, currents: two ? [cur[0]] : cur };
  }
  return out;
}
/** A wire segment's current (mm, Y down; `dir` 1 when the current flows start → end, -1 the other way). */
export interface WireSegment { uuid: string; start: [number, number]; end: [number, number]; net: string; current: number; dir: 1 | -1 }

export interface EstimateRequest { op: "estimate"; input?: string; datasheets?: Record<string, unknown> }
export interface NetlistRequest { op: "netlist"; input?: string; estimate: boolean }
/** `pins`: "REF:pinNumber" → the current flowing INTO the part at that pin, in amperes, at one instant. */
export interface WireCurrentsRequest { op: "wire_currents"; input?: string; sheet: string; pins: Record<string, number> }
export type SimRequest = EstimateRequest | NetlistRequest | WireCurrentsRequest;

export interface EstimateAnswer { parts: EstimatedPart[]; netlist?: string; items?: Record<string, EngineItem>; error?: undefined }
export interface NetlistAnswer { netlist: string; items?: Record<string, EngineItem>; parts?: EstimatedPart[]; error?: undefined }
export interface WireCurrentsAnswer { segments: WireSegment[]; error?: undefined }
export interface SimError { error: string }

type Answer<R> = R extends EstimateRequest ? EstimateAnswer : R extends NetlistRequest ? NetlistAnswer : WireCurrentsAnswer;
type SimFn = (request: Record<string, unknown>) => Promise<Record<string, unknown> | null>;

/** The bridge's forwarder, when this build has it. */
function simFn(): SimFn | null {
  const name = "schEngineSim";   // a computed key: the bundler does not insist on the export
  const f = (bridge as unknown as Record<string, unknown>)[name];
  return typeof f === "function" ? (f as SimFn) : null;
}
/** Test seam (and the screenshot rig's stand-in): a function to answer instead of the engine; null restores it. */
let override: SimFn | null = null;
export function setSimEngineOverride(fn: SimFn | null): void { override = fn; known = null; }
if (typeof window !== "undefined") (window as unknown as { __junctionSimEngine?: (fn: SimFn | null) => void }).__junctionSimEngine = setSimEngineOverride;

/** Whether this build can ask the engine at all (it may still answer that it cannot). */
export function simEngineAvailable(): boolean { return !!(override || simFn()); }
/** Whether the engine took the last request (null before any): the pane says so once, quietly. */
let known: boolean | null = null;
export function simEngineKnown(): boolean | null { return known; }

/** One request to jx_sim; { error } when the engine is not here, does not know the op, or fails. */
export async function schEngineSim<R extends SimRequest>(request: R): Promise<Answer<R> | SimError> {
  const fn = override || simFn();
  if (!fn) { known = false; return { error: "the schematic engine has no simulation support in this build" }; }
  try {
    const a = await fn(request as unknown as Record<string, unknown>);
    if (!a) { known = false; return { error: "the schematic engine is not available" }; }
    if (typeof a.error === "string") { if (/unknown|not.*(support|available)/i.test(a.error)) known = false; return { error: a.error }; }
    known = true;
    return a as unknown as Answer<R>;
  } catch (e) { known = false; return { error: e instanceof Error ? e.message : String(e) }; }
}
export const isSimError = (a: unknown): a is SimError => !!a && typeof (a as SimError).error === "string";
