// sim/live/states.ts — the states each net can be in, from the schematic engine (jx_sim op "net_states",
// common/analysis/net_states.cpp): every driver high or low, released to its pull-up, pull-down or divider (or
// floating), an MCU GPIO's internal pulls, two drivers fighting, what each input reads, an analog net's range.  The
// engine does the solving; this file only asks for a net once (and again with the run's voltage at the cursor, so the
// engine can mark the state the circuit is in) and keeps the answers until the circuit is read again.
import { isSimError, schEngineSim, simEngineAvailable, type NetStatesAnswer } from "./engine-api";
import { L, changed } from "./state";

export type StatesEntry = { answer: NetStatesAnswer } | { pending: true } | { error: string };
const cache = new Map<string, StatesEntry>();
let generation = 0;

/** Forget every answer (the circuit was read again). */
export function clearStates(): void { cache.clear(); generation++; }

const keyOf = (net: string, measured: number | null): string => `${net}|${measured === null || !Number.isFinite(measured) ? "" : measured.toFixed(3)}`;

/** The states of a net (a net name or "REF:pin"); asks the engine the first time and calls changed() on the answer.
 *  null when this build has no engine. */
export function statesOf(net: string, measured: number | null, sheet = "/"): StatesEntry | null {
  if (!net || !simEngineAvailable()) return null;
  const key = keyOf(net, measured);
  const have = cache.get(key);
  if (have) return have;
  // while the run's answer is on its way, the one without a voltage (if any) stands in
  const plain = measured === null ? undefined : cache.get(keyOf(net, null));
  cache.set(key, { pending: true });
  const gen = generation;
  const req: { op: "net_states"; net: string; sheet: string; measured?: number; datasheets?: Record<string, unknown> } = { op: "net_states", net, sheet };
  if (measured !== null && Number.isFinite(measured)) req.measured = measured;
  if (L.facts && Object.keys(L.facts).length) req.datasheets = L.facts;
  void schEngineSim(req).then((a) => {
    if (gen !== generation) return;
    cache.set(key, isSimError(a) ? { error: /unknown op/i.test(a.error) ? "Net states need a newer schematic engine." : a.error } : { answer: a });
    changed();
  });
  return plain && "answer" in plain ? plain : { pending: true };
}
