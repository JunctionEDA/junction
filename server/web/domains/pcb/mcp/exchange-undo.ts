// mcp/exchange-undo.ts — taking an accepted MCAD proposal back whole.  Pure.
//
// Accepting a proposal (mcad_exchange import + decide) changes two things: the board, and the exchange state kept
// in the project file (.kicad_pro junction.mcad_exchange: the baseline takes the accepted items, the sequence
// goes up, the held proposal leaves the inbox).  undo_changes must take both back, or the baseline still says the
// accepted place and status reports the undone board as a change of ours.  So the change's undo record carries
// the parts of the exchange state the acceptance changed, as they were (`exchangeBefore`); undoing puts them
// back (`restoreExchange`) and keeps what it replaced for redo_changes.
export type ExchangeState = Record<string, unknown>;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

/** The keys of the exchange state that differ between `before` and `after`, with their values before (null: not there). */
export function exchangeBefore(before: ExchangeState | null | undefined, after: ExchangeState | null | undefined): ExchangeState | null {
  const b = before || {}, a = after || {}, out: ExchangeState = {};
  for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) if (!same(b[k], a[k])) out[k] = b[k] === undefined ? null : b[k];
  return Object.keys(out).length ? out : null;
}

/**
 * Put `saved` (from `exchangeBefore`) back into a project file's JSON, in place.  Returns the values it replaced,
 * in the same shape, for the opposite direction.  Keys the record does not name are left as they are now; a key
 * that was not there is set to null, which the exchange reads as "none" (a project file edit cannot remove a key).
 */
export function restoreExchange(pro: Record<string, unknown>, saved: ExchangeState): ExchangeState {
  const junction = (pro.junction && typeof pro.junction === "object" ? pro.junction : (pro.junction = {})) as Record<string, unknown>;
  const now = (junction.mcad_exchange && typeof junction.mcad_exchange === "object" ? junction.mcad_exchange : {}) as ExchangeState;
  const replaced: ExchangeState = {}, next: ExchangeState = { ...now };
  for (const k of Object.keys(saved)) { replaced[k] = now[k] === undefined ? null : now[k]; next[k] = saved[k]; }
  junction.mcad_exchange = next;
  return replaced;
}
