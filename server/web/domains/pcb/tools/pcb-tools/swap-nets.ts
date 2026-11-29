// pcb-tools/swap-nets.ts — EDIT_TOOL::SwapPadNets and SwapGateNets (pcbnew/tools/edit_tool_move_fct.cpp) with the
// GATE_SWAP_MENU conditions (edit_tool.cpp).  Pad nets turn cyclically in selection order (Swap Pad Nets), or a
// multi-gate footprint's units (its (units (unit (name …) (pins …)) …) list) hand their pins' nets on to the next unit
// (Swap Gate Nets); the copper connected to each pad on its old net (zones left out) follows.  The plan is made first
// so the editor can ask PromptConnectedPadDecision's question; applying it checks ValidateNetSwapLocks.
import type { BoardDoc, NetRef, PcbChange } from "./types";
import { replacedChange } from "./changes";
import { clusterRoots, conductors, netTable } from "./netlist";
import { netNode, netOf } from "./nets";
import { K } from "./state";
import { clone } from "./util";
import { isLocked } from "./groups";
import { swapGroupRefusal } from "./pin-swap";

/** FOOTPRINT::FP_UNIT_INFO: a unit's name and its pin (pad) numbers. */
export interface FpUnit { name: string; pins: string[] }
export function footprintUnits(fp: KItem | undefined | null): FpUnit[] {
  const u = fp ? K.kid(fp.node, "units") : null; if (!u) return [];
  return K.kids(u, "unit").map((n) => { const nm = K.kid(n, "name"), p = K.kid(n, "pins"); return { name: nm ? K.str(nm[1]) : "", pins: p ? p.slice(1).map(K.str) : [] }; });
}
const padOf = (doc: BoardDoc, key: string): { fp: KItem; index: number; node: SNode } | null => {
  const h = key.lastIndexOf("#"); if (h < 0) return null;
  const fp = doc.items.get(key.slice(0, h)), index = +key.slice(h + 1); if (!fp || fp.kind !== "footprint") return null;
  const node = K.kids(fp.node, "pad")[index]; return node ? { fp, index, node } : null;
};
const padNumber = (n: SNode): string => K.str(n[1]);
const refOf = (fp: KItem): string => { const p = K.kids(fp.node, "property").find((q) => K.str(q[1]) === "Reference"); if (p) return K.str(p[2]); const t = K.kids(fp.node, "fp_text").find((q) => K.str(q[1]) === "reference"); return t ? K.str(t[2]) : ""; };

/** The swap as planned: each item's new net (pads as "footprintId#index"), the unselected pads it would change. */
export interface NetSwapPlan { label: string; newNets: Map<string, NetRef>; swapPads: Set<string>; unselectedPads: { key: string; ref: string; number: string }[] }
export type PlanResult = NetSwapPlan | { error: string } | null;

/** The net of an item or a pad key as NetRef, and its comparable key. */
function netRefOf(doc: BoardDoc, id: string): NetRef { const p = padOf(doc, id); if (p) return netOf(p.node); const it = doc.items.get(id); return it ? netOf(it.node) : { code: 0, name: "" }; }

/** GetConnectedItems( pad, EXCLUDE_ZONES ): tracks, arcs, vias and pads in the pad's copper island, zones not counted. */
function connectedOf(doc: BoardDoc): (padKey: string) => string[] {
  const conds = conductors(doc).filter((c) => c.kind !== "zone"), roots = clusterRoots(conds);
  const keyOf = (c: (typeof conds)[number]): string => (c.kind === "pad" ? c.id + "#" + (c as { index: number }).index : c.id);
  const byRoot = new Map<number, string[]>(), rootOf = new Map<string, number>();
  conds.forEach((c, i) => { const k = keyOf(c); rootOf.set(k, roots[i]); let l = byRoot.get(roots[i]); if (!l) byRoot.set(roots[i], (l = [])); l.push(k); });
  return (padKey) => { const r = rootOf.get(padKey); return r === undefined ? [] : (byRoot.get(r) || []).filter((k) => k !== padKey); };
}

/** The shared part of both swaps: schedule (ScheduleNetSwap) each swapped pad and the copper on its old net. */
function schedule(doc: BoardDoc, label: string, moves: { key: string; to: NetRef }[]): PlanResult {
  const NT = netTable(doc), k = (n: NetRef): string => NT.key(n);
  const newNets = new Map<string, NetRef>(), swapPads = new Set(moves.map((m) => m.key)), unselected: string[] = [];
  const put = (id: string, to: NetRef): boolean => { const was = newNets.get(id); if (was && k(was) !== k(to)) return false; if (!was) newNets.set(id, to); return true; };
  const conflict = { error: "Cannot swap nets: connected items would receive conflicting nets." };
  for (const m of moves) if (!put(m.key, m.to)) return conflict;
  const connected = connectedOf(doc);
  for (const m of moves) {
    const from = k(netRefOf(doc, m.key));
    for (const ci of connected(m.key)) {
      if (k(netRefOf(doc, ci)) !== from) continue;
      if (!put(ci, m.to)) return conflict;
      if (ci.includes("#") && !swapPads.has(ci)) unselected.push(ci);
    }
  }
  const seen = new Set<string>(), unselectedPads: NetSwapPlan["unselectedPads"] = [];
  for (const key of unselected) { if (seen.has(key)) continue; seen.add(key); const p = padOf(doc, key)!; unselectedPads.push({ key, ref: refOf(p.fp), number: padNumber(p.node) }); }
  return { label, newNets, swapPads, unselectedPads };
}

/** EDIT_TOOL::SwapPadNets on the selected pads in selection order (oldest first); null when there is nothing to do. */
export function swapPadNetsPlan(doc: BoardDoc, padKeys: string[]): PlanResult {
  const pads = padKeys.filter((key) => padOf(doc, key));
  if (pads.length < 2 || pads.length !== padKeys.length) return null;
  const NT = netTable(doc), nets = pads.map((key) => netRefOf(doc, key));
  if (nets.every((n) => NT.key(n) === NT.key(nets[0]))) return null;
  const refused = swapGroupRefusal(doc, pads); if (refused) return { error: refused };   // the footprint's Swap Groups field (pin-swap.ts)
  return schedule(doc, "Swap Pad Nets", pads.map((key, i) => ({ key, to: nets[(i + 1) % pads.length] })));
}

const GATE_ERROR = "Gate swapping must be performed on pads within one multi-gate footprint.";
/** EDIT_TOOL::SwapGateNets on the selected pads in selection order; `target` names the unit to swap with when the
 *  pads hit one unit only (the GATE_SWAP_MENU's "Swap with %s"). */
export function swapGateNetsPlan(doc: BoardDoc, padKeys: string[], target?: string): PlanResult {
  let fp: KItem | null = null;
  for (const key of padKeys) {
    const p = padOf(doc, key); if (!p) return { error: GATE_ERROR };
    if (!fp) fp = p.fp; else if (fp !== p.fp) return { error: GATE_ERROR };
  }
  const units = footprintUnits(fp);
  if (!fp || units.length < 2) return { error: GATE_ERROR };
  const hit = units.map(() => false), order: number[] = [];
  for (const key of padKeys) {
    const num = padNumber(padOf(doc, key)!.node);
    const i = units.findIndex((u) => u.pins.includes(num));
    if (i >= 0) { if (!hit[i]) order.push(i); hit[i] = true; }
  }
  let active: number[];
  if (order.length >= 2) active = order;
  else if (order.length === 1 && target) {
    const src = order[0]; let t = -1;
    units.forEach((u, i) => { if (i !== src && u.pins.length === units[src].pins.length && u.name === target) t = i; });
    if (t < 0) return { error: GATE_ERROR };
    active = [src, t];
  } else return { error: GATE_ERROR };
  const pinCount = units[active[0]].pins.length;
  if (active.some((i) => units[i].pins.length !== pinCount)) return { error: "Gate swapping must be performed on gates with equal pin counts." };
  const pads = K.kids(fp.node, "pad"), unitPads: string[][] = [], unitNets: NetRef[][] = [];
  for (const ui of active) {
    const keys: string[] = [], nets: NetRef[] = [];
    for (const pin of units[ui].pins) {
      const idx = pads.findIndex((p) => padNumber(p) === pin);   // FindPadByNumber
      if (idx < 0) return { error: "Gate swapping failed: pad in unit missing from footprint." };
      keys.push(fp.id + "#" + idx); nets.push(netOf(pads[idx]));
    }
    unitPads.push(keys); unitNets.push(nets);
  }
  const NT = netTable(doc), sig = (l: NetRef[]): string => l.map((n) => NT.key(n)).join("\u0001");
  if (unitNets.every((l) => sig(l) === sig(unitNets[0]))) return { error: "Gate swapping has no effect: all selected gates have identical nets." };
  const moves: { key: string; to: NetRef }[] = [];
  for (let pi = 0; pi < pinCount; pi++) for (let ui = 0; ui < active.length; ui++) moves.push({ key: unitPads[ui][pi], to: unitNets[(ui + 1) % active.length][pi] });
  return schedule(doc, "Swap Gate Nets", moves);
}

/** GATE_SWAP_MENU::GetSingleEligibleFootprint / GetUnitsHitIndices / GetCompatibleTargets for the context menu:
 *  the one multi-gate footprint the selected pads belong to, the units they hit, and for a single unit the others with
 *  as many pins (by name). */
export function gateSwapState(doc: BoardDoc, padKeys: string[]): { multiple: boolean; targets: string[] } {
  let fp: KItem | null = null;
  for (const key of padKeys) {
    const p = padOf(doc, key); if (!p) continue;
    const units = footprintUnits(p.fp); if (units.length < 2) continue;
    if (!units.some((u) => u.pins.includes(padNumber(p.node)))) continue;
    if (!fp) fp = p.fp; else if (fp !== p.fp) return { multiple: false, targets: [] };
  }
  if (!fp) return { multiple: false, targets: [] };
  const units = footprintUnits(fp), nums = new Set<string>();
  for (const key of padKeys) { const p = padOf(doc, key); if (p && p.fp === fp) nums.add(padNumber(p.node)); }
  const hit = units.map((u, i) => (u.pins.some((n) => nums.has(n)) ? i : -1)).filter((i) => i >= 0);
  if (hit.length >= 2) return { multiple: hit.every((i) => units[i].pins.length === units[hit[0]].pins.length), targets: [] };
  if (hit.length !== 1) return { multiple: false, targets: [] };
  const src = hit[0];
  return { multiple: false, targets: units.filter((u, i) => i !== src && u.pins.length === units[src].pins.length).map((u) => u.name) };
}

/**
 * Apply a plan: ValidateNetSwapLocks (unless Override Locks), then the swapped pads and the connected items take their
 * new nets; the unselected connected pads only with `includeConnectedPads` ("Swap All Connected Pads").
 */
export function applyNetSwap(doc: BoardDoc, plan: NetSwapPlan, includeConnectedPads: boolean, override: boolean): { changes: PcbChange[]; label: string } | { error: string } {
  const NT = netTable(doc), k = (n: NetRef): string => NT.key(n);
  const lockedPad = (key: string): boolean => { const p = padOf(doc, key)!; return isLocked(p.fp.node) || isLocked(p.node); };   // PAD::IsLocked: the footprint's lock first
  if (!override) {
    for (const [id, to] of plan.newNets) {
      if (k(netRefOf(doc, id)) === k(to)) continue;
      const pad = id.includes("#");
      if (pad && !includeConnectedPads && !plan.swapPads.has(id)) continue;
      const it = pad ? null : doc.items.get(id);
      if (pad ? lockedPad(id) : !!it && isLocked(it.node)) return { error: "Cannot swap nets of locked pads or connected copper unless Override Locks is enabled." };
    }
  }
  const fpNodes = new Map<string, SNode>(), changes: PcbChange[] = [];
  // a pad of a board written with net codes carries the name too, (net 3 "GND"); a pad on no net carries none
  const setNet = (n: SNode, to: NetRef, pad: boolean): void => {
    const i = n.findIndex((c) => Array.isArray(c) && c[0] === "net");
    let nn: SNode | null = netNode(doc, to);
    if (pad && typeof nn[1] === "number") nn = nn[1] > 0 ? ["net", nn[1], to.name || NT.byCode.get(nn[1]) || ""] : null;
    if (pad && nn && nn[1] === "") nn = null;
    if (i >= 0) { if (nn) n[i] = nn; else n.splice(i, 1); }
    else if (nn) { const u = n.findIndex((c) => Array.isArray(c) && (c[0] === "uuid" || c[0] === "pinfunction" || c[0] === "pintype")); n.splice(u >= 0 ? u : n.length, 0, nn); }
  };
  for (const [id, to] of plan.newNets) {
    if (k(netRefOf(doc, id)) === k(to)) continue;
    const p = padOf(doc, id);
    if (p) {
      if (!plan.swapPads.has(id) && !includeConnectedPads) continue;
      let fn = fpNodes.get(p.fp.id); if (!fn) fpNodes.set(p.fp.id, (fn = clone(p.fp.node)));
      setNet(K.kids(fn, "pad")[p.index], to, true);
    } else {
      const it = doc.items.get(id); if (!it) continue;
      const n = clone(it.node); setNet(n, to, false); changes.push(replacedChange(it, n));
    }
  }
  for (const [id, n] of fpNodes) changes.unshift(replacedChange(doc.items.get(id)!, n));
  return { changes, label: plan.label };
}
