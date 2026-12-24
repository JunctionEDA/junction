// pcb-tools/pin-swap.ts — swap groups and Optimize Pin and Gate Swaps.
//
// KiCad lets any two pads trade nets (Swap Pad Nets) and any two units of equal pin count trade theirs (Swap Gate
// Nets), and leaves it to the person to know which pins of a part are really interchangeable.  Allegro and OrCAD
// keep that knowledge with the part ("swap groups" / pin groups) and can then do the swapping themselves.  Here it
// lives in a symbol field that KiCad already carries from the schematic to the footprint:
//
//     Swap Groups = "IO: 1-8, 11; ADC: A1-A4"
//
// Pins in one group may trade nets with each other and with nothing else.  Gates (the footprint's (units …) list,
// which Update PCB writes from the symbol's units) may trade nets with a unit of the same pin count.
//
// optimizeSwaps works out, for the chosen footprints, which net each pin of a group (and which gate each unit) should
// carry so that the connections to the parts around it are as short as they can be.  A minimum-total-length
// assignment of straight connections never has two of them crossing (swapping the ends of two crossing segments is
// always shorter), so this is also the assignment with no crossings in the ratsnest, which is what costs vias.
// Only pads with nothing routed to them are moved: a pad whose net already leaves on a track keeps it.  The result is
// a plan of pad net changes that applyNetSwap (swap-nets.ts) commits, and that Update Schematic from PCB then carries
// back to the schematic (as pin swaps or label renames, its own options).
import type { BoardDoc, NetRef, PcbChange } from "./types";
import { clusterRoots, conductors, netTable } from "./netlist";
import { edgeShapes } from "./drc";
import { shapeBBox, shapesTouch } from "./distances";
import { EPS } from "./transforms";
import { netOf } from "./nets";
import { padsOf } from "./route-geom";
import { K } from "./state";
import { footprintUnits, applyNetSwap, type NetSwapPlan } from "./swap-nets";

/** The field names read for a footprint's swap groups (the first one present wins). */
export const SWAP_GROUP_FIELDS = ["Swap Groups", "Pin Swap Groups", "Swap_Groups"];

export interface SwapGroup { name: string; pins: string[] }

/** Expand "1-8" / "A1-A8" / "PA0-PA7" into pin numbers; anything else is one pin number. */
function expandRange(tok: string): string[] {
  const m = /^([A-Za-z_]*)(\d+)\s*-\s*([A-Za-z_]*)(\d+)$/.exec(tok);
  if (!m || (m[3] && m[3] !== m[1])) return tok ? [tok] : [];
  const a = +m[2], b = +m[4], step = a <= b ? 1 : -1, out: string[] = [];
  if (Math.abs(b - a) > 4096) return [tok];
  for (let i = a; ; i += step) { out.push(m[1] + String(i)); if (i === b) break; }
  return out;
}

/**
 * Parse a swap group field: groups separated by ";" (or new lines), each "name: pins" or just "pins", pins separated
 * by "," or spaces, with ranges.  A pin named in two groups belongs to the first.  Returns the groups with two or
 * more pins and the problems found (for the field's own check).
 */
export function parseSwapGroups(text: string): { groups: SwapGroup[]; errors: string[] } {
  const groups: SwapGroup[] = [], errors: string[] = [], seen = new Map<string, string>();
  const parts = String(text || "").split(/[;\n]/).map((s) => s.trim()).filter(Boolean);
  parts.forEach((part, gi) => {
    const c = part.indexOf(":");
    const name = (c >= 0 ? part.slice(0, c).trim() : "") || `Group ${gi + 1}`, body = c >= 0 ? part.slice(c + 1) : part;
    const pins: string[] = [];
    for (const tok of body.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean)) {
      for (const p of expandRange(tok)) {
        const was = seen.get(p);
        if (was !== undefined) { if (was !== name) errors.push(`Pin ${p} is in both "${was}" and "${name}".`); continue; }
        seen.set(p, name); pins.push(p);
      }
    }
    if (pins.length < 2) errors.push(`Group "${name}" has fewer than two pins.`);
    else groups.push({ name, pins });
  });
  return { groups, errors };
}

/** The footprint's swap group field text, "" when it has none. */
export function swapGroupText(fp: KItem | { node: SNode } | null | undefined): string {
  if (!fp) return "";
  const props = K.kids(fp.node, "property");
  for (const f of SWAP_GROUP_FIELDS) { const p = props.find((q) => K.str(q[1]).toLowerCase() === f.toLowerCase()); if (p) return K.str(p[2]); }
  return "";
}
/** The footprint's swap groups, limited to the pads it really has. */
export function swapGroupsOf(fp: KItem | { node: SNode } | null | undefined): SwapGroup[] {
  const text = swapGroupText(fp); if (!text || !fp) return [];
  const have = new Set(K.kids(fp.node, "pad").map((p) => K.str(p[1])));
  return parseSwapGroups(text).groups.map((g) => ({ name: g.name, pins: g.pins.filter((p) => have.has(p)) })).filter((g) => g.pins.length >= 2);
}

const refOf = (fp: KItem): string => { const p = K.kids(fp.node, "property").find((q) => K.str(q[1]) === "Reference"); if (p) return K.str(p[2]); const t = K.kids(fp.node, "fp_text").find((q) => K.str(q[1]) === "reference"); return t ? K.str(t[2]) : ""; };
const padOfKey = (doc: BoardDoc, key: string): { fp: KItem; node: SNode } | null => {
  const h = key.lastIndexOf("#"); if (h < 0) return null;
  const fp = doc.items.get(key.slice(0, h)); if (!fp || fp.kind !== "footprint") return null;
  const node = K.kids(fp.node, "pad")[+key.slice(h + 1)]; return node ? { fp, node } : null;
};

/**
 * The swap group rule on Swap Pad Nets: when the footprint declares swap groups, the selected pads must all be in one
 * of them.  Null when the swap may go ahead (pads of several footprints, or a footprint without groups, are KiCad's
 * unconstrained swap).
 */
export function swapGroupRefusal(doc: BoardDoc, padKeys: string[]): string | null {
  const pads = padKeys.map((k) => padOfKey(doc, k)); if (pads.some((p) => !p)) return null;
  const fp = pads[0]!.fp; if (pads.some((p) => p!.fp !== fp)) return null;
  const groups = swapGroupsOf(fp); if (!groups.length) return null;
  const nums = pads.map((p) => K.str(p!.node[1]));
  if (groups.some((g) => nums.every((n) => g.pins.includes(n)))) return null;
  const where = (n: string): string => { const g = groups.find((x) => x.pins.includes(n)); return g ? `"${g.name}"` : "no swap group"; };
  return `${refOf(fp)}: pads ${nums.join(", ")} are not in one swap group (${nums.map((n) => `${n} in ${where(n)}`).join(", ")}). Edit the footprint's Swap Groups field to allow it.`;
}

// ---------------------------------------------------------------- the assignment problem

/** Minimum-cost perfect assignment of a square cost matrix (the Hungarian method, O(n³)): row i gets column result[i]. */
export function assign(cost: number[][]): number[] {
  const n = cost.length; if (!n) return [];
  const INF = Number.POSITIVE_INFINITY, u = new Array(n + 1).fill(0), v = new Array(n + 1).fill(0), p = new Array(n + 1).fill(0), way = new Array(n + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i; let j0 = 0; const minv = new Array(n + 1).fill(INF), used = new Array(n + 1).fill(false);
    do {
      used[j0] = true; const i0 = p[j0]; let delta = INF, j1 = 0;
      for (let j = 1; j <= n; j++) if (!used[j]) {
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= n; j++) { if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta; }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const out = new Array(n).fill(0);
  for (let j = 1; j <= n; j++) if (p[j]) out[p[j] - 1] = j - 1;
  return out;
}

// ---------------------------------------------------------------- the plan

export interface SwapOptions {
  /** footprint ids to optimise; all footprints with swap groups or gates when left out */
  ids?: string[];
  /** move pins within swap groups (default true) */
  pins?: boolean;
  /** move gates between units of equal pin count (default true) */
  gates?: boolean;
  /** a gate swap must save at least this much (mm) to be made (default 0.05) */
  minGain?: number;
}
export interface SwapMove { key: string; ref: string; pad: string; from: string; to: string }
export interface SwapSummary { ref: string; id: string; kind: "pins" | "gates"; group: string; before: number; after: number; moves: number; skipped: string[] }
export interface SwapResult { moves: SwapMove[]; summary: SwapSummary[]; before: number; after: number; plan: NetSwapPlan | null }

interface PadSlot { key: string; num: string; x: number; y: number; net: NetRef; netKey: string; free: boolean }

/** Every footprint's swap candidates: its pads as slots, its groups and its units. */
function boardContext(doc: BoardDoc) {
  const NT = netTable(doc), k = (n: NetRef): string => NT.key(n);
  // what is connected to each pad without zones (a routed pad is not free to move)
  const conds = conductors(doc).filter((c) => c.kind !== "zone"), roots = clusterRoots(conds);
  const keyOf = (c: (typeof conds)[number]): string => (c.kind === "pad" ? c.id + "#" + (c as { index: number }).index : c.id);
  const size = new Map<number, number>(), rootOf = new Map<string, number>();
  conds.forEach((c, i) => { rootOf.set(keyOf(c), roots[i]); size.set(roots[i], (size.get(roots[i]) || 0) + 1); });
  // a copper drawing on the board that touches a pad is routed copper to KiCad's connectivity too (a pour drawn as a
  // polygon round a connector's shield pins), so such a pad is not free either
  const drawn = new Set<string>(), padConds = conds.filter((c) => c.kind === "pad");
  for (const layer of doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"]) {
    const es = edgeShapes(doc, { layer });
    es.shapes.forEach((sh, i) => {
      const it = doc.items.get(es.ids[i]); if (!it || !it.kind.startsWith("gr_")) return; const bb = shapeBBox(sh);
      for (const c of padConds) {
        const pb = c.bbox; if (!c.layers.has(layer) || pb[0] > bb[2] + EPS || pb[2] < bb[0] - EPS || pb[1] > bb[3] + EPS || pb[3] < bb[1] - EPS) continue;
        if (shapesTouch(c.shape, sh, EPS)) drawn.add(keyOf(c));
      }
    });
  }
  // where each net can be reached: the pads of every footprint and every track or via end on it
  const reach = new Map<string, { fp: string; x: number; y: number }[]>();
  // every point on whole nanometres, as the board holds it (a parsed "12.3456" and 12345600 / 1e6 can differ in the last
  // bit, and equal-cost swaps must tie the same way as on the desktop)
  const nm = (v: number): number => Math.round(v * 1e6) / 1e6;
  const put = (net: string, fp: string, x: number, y: number): void => { if (!net) return; let l = reach.get(net); if (!l) reach.set(net, (l = [])); l.push({ fp, x: nm(x), y: nm(y) }); };
  const slots = new Map<string, PadSlot[]>();
  for (const it of doc.items.values()) {
    if (it.kind === "footprint") {
      const list: PadSlot[] = [];
      for (const p of padsOf(it)) {
        const key = it.id + "#" + p.index, netKey = k(p.net), r = rootOf.get(key);
        const x = nm(p.x), y = nm(p.y);
        list.push({ key, num: p.number, x, y, net: p.net, netKey, free: (r === undefined || (size.get(r) || 0) <= 1) && !drawn.has(key) });
        put(netKey, it.id, x, y);
      }
      slots.set(it.id, list);
    } else if (it.kind === "segment" || it.kind === "arc" || it.kind === "via") {
      const nk = k(netOf(it.node));
      if (it.kind === "via") { const [x, y] = K.atOf(it.node); put(nk, "", x, y); }
      else { const s = K.kid(it.node, "start"), e = K.kid(it.node, "end"); if (s) put(nk, "", K.num(s[1]), K.num(s[2])); if (e) put(nk, "", K.num(e[1]), K.num(e[2])); }
    }
  }
  /** the straight distance from a point to the nearest place its net reaches outside footprint `fp` (0 when nowhere) */
  const dist = (net: string, fp: string, x: number, y: number): number => {
    const l = reach.get(net); if (!l) return 0; let d = Infinity;
    for (const q of l) if (q.fp !== fp) { const dx = q.x - x, dy = q.y - y; d = Math.min(d, Math.sqrt(dx * dx + dy * dy)); }   // not Math.hypot: its last bit differs from C's, and equal-cost swaps must tie the same way as on the desktop
    return Number.isFinite(d) ? d : 0;
  };
  return { NT, k, slots, dist };
}

const usable = (s: PadSlot): boolean => !!s.netKey && !/^unconnected-\(/i.test(s.net.name || "");

/** Optimize Pin and Gate Swaps: the plan for the chosen footprints.  Gates first (a gate swap moves whole units),
 *  then the pins inside each swap group on the result. */
export function optimizeSwaps(doc: BoardDoc, o: SwapOptions = {}): SwapResult {
  const ctx = boardContext(doc), minGain = o.minGain === undefined ? 0.05 : o.minGain;
  const wantPins = o.pins !== false, wantGates = o.gates !== false;
  const moves: SwapMove[] = [], summary: SwapSummary[] = [], newNets = new Map<string, NetRef>(); let before = 0, after = 0;
  const ids = o.ids && o.ids.length ? o.ids : Array.from(doc.items.values()).filter((it) => it.kind === "footprint").map((it) => it.id);
  for (const id of ids) {
    const fp = doc.items.get(id); if (!fp || fp.kind !== "footprint") continue;
    const ref = refOf(fp), slots = ctx.slots.get(id) || [], byNum = new Map<string, PadSlot[]>();
    for (const s of slots) { let l = byNum.get(s.num); if (!l) byNum.set(s.num, (l = [])); l.push(s); }
    const netNow = new Map<string, { net: NetRef; key: string }>(slots.map((s) => [s.key, { net: s.net, key: s.netKey }]));
    const cost = (s: PadSlot, netKey: string): number => ctx.dist(netKey, id, s.x, s.y);
    // ---- gates
    const units = wantGates ? footprintUnits(fp) : [];
    if (units.length >= 2) {
      const bySize = new Map<number, number[]>();
      units.forEach((u, i) => { let l = bySize.get(u.pins.length); if (!l) bySize.set(u.pins.length, (l = [])); l.push(i); });
      for (const [n, members] of bySize) {
        if (n === 0 || members.length < 2) continue;
        const pads = members.map((ui) => units[ui].pins.map((pin) => (byNum.get(pin) || [])[0]));
        const skipped: string[] = [];
        // a gate takes part only when every one of its pins is there and nothing is routed to any of them
        const ok = members.filter((ui, m) => { const ps = pads[m]; const good = ps.every((s) => !!s && s.free); if (!good) skipped.push(units[ui].name || `unit ${ui + 1}`); return good; });
        if (ok.length < 2) continue;
        const pm = ok.map((ui) => pads[members.indexOf(ui)] as PadSlot[]);
        const sig = pm.map((ps) => ps.map((s) => netNow.get(s.key)!.key));
        if (sig.every((s) => s.join("\u0001") === sig[0].join("\u0001"))) continue;
        const c = pm.map((ps) => sig.map((nets) => ps.reduce((a, s, i) => a + cost(s, nets[i]), 0)));
        const was = c.reduce((a, row, i) => a + row[i], 0), pick = assign(c), now = pick.reduce((a, j, i) => a + c[i][j], 0);
        if (was - now < minGain) continue;
        let count = 0; const was0 = pm.map((ps) => ps.map((s) => netNow.get(s.key)!));   // the nets before any of this swap
        pick.forEach((j, i) => {
          if (j === i) return;
          pm[i].forEach((s, pi) => { const to = was0[j][pi]; if (to.key === was0[i][pi].key) return; netNow.set(s.key, to); count++; });
        });
        // nets moved as whole units: the reached-from points do not change (they are outside the footprint)
        summary.push({ ref, id, kind: "gates", group: `${n}-pin units`, before: was, after: now, moves: count, skipped });
      }
    }
    // ---- pins in swap groups
    if (wantPins) for (const g of swapGroupsOf(fp)) {
      const members: PadSlot[] = [], skipped: string[] = [];
      for (const pin of g.pins) for (const s of byNum.get(pin) || []) {
        if (!usable({ ...s, net: netNow.get(s.key)!.net, netKey: netNow.get(s.key)!.key })) continue;
        if (!s.free) { skipped.push(pin); continue; }
        members.push(s);
      }
      if (members.length < 2) { if (skipped.length) summary.push({ ref, id, kind: "pins", group: g.name, before: 0, after: 0, moves: 0, skipped }); continue; }
      const nets = members.map((s) => netNow.get(s.key)!);
      const c = members.map((s) => nets.map((n) => cost(s, n.key)));
      const was = c.reduce((a, row, i) => a + row[i], 0), pick = assign(c), now = pick.reduce((a, j, i) => a + c[i][j], 0);
      let count = 0;
      if (was - now > 1e-6) pick.forEach((j, i) => { if (nets[j].key === nets[i].key) return; netNow.set(members[i].key, nets[j]); count++; });
      summary.push({ ref, id, kind: "pins", group: g.name, before: was, after: count ? now : was, moves: count, skipped });
    }
    for (const s of slots) {
      const to = netNow.get(s.key)!; if (to.key === s.netKey) continue;
      moves.push({ key: s.key, ref, pad: s.num, from: s.net.name || s.netKey, to: to.net.name || to.key }); newNets.set(s.key, to.net);
    }
  }
  for (const s of summary) { before += s.before; after += s.after; }
  if (!moves.length) return { moves, summary, before, after, plan: null };
  return { moves, summary, before, after, plan: { label: "Optimize Pin and Gate Swaps", newNets, swapPads: new Set(newNets.keys()), unselectedPads: [] } };
}

/**
 * A result whose moves came from elsewhere (the C++ core's analysis kind pin_swap, pcbnew/analysis/pin_swap.cpp, which
 * the desktop's dialog runs) made whole: the plan applyNetSwap commits, built from the moves' pad keys and new nets.
 */
export function swapResultFromMoves(doc: BoardDoc, r: { moves: SwapMove[]; summary: SwapSummary[]; before: number; after: number }): SwapResult {
  const NT = netTable(doc), newNets = new Map<string, NetRef>();
  for (const m of r.moves) {
    const byName = NT.byName.get(m.to);
    const code = /^#(\d+)$/.exec(m.to);
    newNets.set(m.key, byName || (code ? { code: +code[1], name: "" } : { code: 0, name: m.to }));
  }
  if (!r.moves.length) return { moves: r.moves, summary: r.summary, before: r.before, after: r.after, plan: null };
  return { moves: r.moves, summary: r.summary, before: r.before, after: r.after, plan: { label: "Optimize Pin and Gate Swaps", newNets, swapPads: new Set(newNets.keys()), unselectedPads: [] } };
}

/** The changes that make a plan so (one commit; the pads moved have nothing routed, so nothing else changes). */
export function optimizeSwapsChanges(doc: BoardDoc, r: SwapResult, override = false): { changes: PcbChange[]; label: string } | { error: string } {
  if (!r.plan) return { changes: [], label: "Optimize Pin and Gate Swaps" };
  return applyNetSwap(doc, r.plan, false, override);
}

/** Problems in the swap group fields of the board's footprints (a pin listed twice, a pin the footprint does not have). */
export function swapGroupProblems(doc: BoardDoc): { id: string; ref: string; message: string }[] {
  const out: { id: string; ref: string; message: string }[] = [];
  for (const it of doc.items.values()) {
    if (it.kind !== "footprint") continue;
    const text = swapGroupText(it); if (!text) continue;
    const { groups, errors } = parseSwapGroups(text), ref = refOf(it);
    const have = new Set(K.kids(it.node, "pad").map((p) => K.str(p[1])));
    for (const e of errors) out.push({ id: it.id, ref, message: `${ref} Swap Groups: ${e}` });
    for (const g of groups) { const missing = g.pins.filter((p) => !have.has(p)); if (missing.length) out.push({ id: it.id, ref, message: `${ref} Swap Groups: "${g.name}" names pads the footprint does not have (${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ", …" : ""}).` }); }
  }
  return out;
}

/** The pads that have copper of their own net routed to them (tracks, arcs, vias; zones not counted): "fpId#index". */
export function routedPads(doc: BoardDoc): Set<string> {
  const out = new Set<string>();
  for (const l of boardContext(doc).slots.values()) for (const s of l) if (!s.free) out.add(s.key);
  return out;
}
