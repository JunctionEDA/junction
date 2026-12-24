// pcb-tools/fp-shove.ts — Edit > Shove Footprints While Moving (ours; KiCad issue 2052 and the forums' "push and
// shove placement"): while footprints move, the footprints they run into are pushed out of the way, and those push
// the next ones, as the router shoves tracks.  Each footprint is its courtyard's box (its body's box when it has no
// courtyard) on the sides it occupies (its own, and both for through-hole pads); a pushed footprint moves the
// shortest way out along x or y, away from what pushed it, and keeps `gap` from it.  Locked footprints are never
// pushed.  Only footprints are moved: their tracks stay where they are and the ratsnest follows.  Pure but for
// the editor state (the toggle).
import { courtyardOutlines } from "./drc-more";
import { footprintBox } from "./multichannel";
import { isLocked } from "./groups";
import { translateNode } from "./transforms";
import { replacedChange } from "./changes";
import { clone, r6 } from "./util";
import { K, S } from "./state";
import type { BoardDoc, PcbChange, PcbCtx, SelectMove } from "./types";

type Box = [number, number, number, number];
export interface ShoveOpts { /** the gap kept between pushed footprints, mm (default 0) */ gap?: number; /** most pushes in one step (default 400) */ limit?: number; /** locked footprints are pushed too */ overrideLocks?: boolean }
export interface ShoveMove { id: string; ref: string; dx: number; dy: number }
export interface ShovePlan { moves: ShoveMove[]; /** footprints left overlapping because a locked one or the push limit stopped them */ blocked: string[] }

const KEY = "junction_fp_shove";
export function shoveOn(): boolean { const s = S as { fpShove?: boolean }; if (s.fpShove === undefined) { try { s.fpShove = globalThis.localStorage ? localStorage.getItem(KEY) === "1" : false; } catch { s.fpShove = false; } } return !!s.fpShove; }
export function setShove(on: boolean): void { (S as { fpShove?: boolean }).fpShove = on; try { if (globalThis.localStorage) localStorage.setItem(KEY, on ? "1" : "0"); } catch { /* private window */ } }

/** A footprint's box for shoving: its courtyard, else its body without texts. */
export function shoveBox(it: KItem): Box | null {
  let b: Box | null = null;
  try {
    const cy = courtyardOutlines(it);
    for (const k of Object.keys(cy)) for (const loop of cy[k].loops) for (const p of loop) b = b ? [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])] : [p[0], p[1], p[0], p[1]];
  } catch { /* no courtyard */ }
  if (b && b[2] - b[0] > 1e-6 && b[3] - b[1] > 1e-6) return b;
  const f = footprintBox(it); return f ? [f[0], f[1], f[2], f[3]] : null;
}
/** The sides a footprint takes room on: its own, and the other one too when it has a through-hole pad. */
function sidesOf(it: KItem): number {
  const l = K.kid(it.node, "layer"); const back = l && K.str(l[1]) === "B.Cu";
  let th = false; for (const c of it.node) if (Array.isArray(c) && c[0] === "pad" && (c[2] === "thru_hole" || c[2] === "np_thru_hole")) { th = true; break; }
  return th ? 3 : back ? 2 : 1;
}

/**
 * The footprints `moving` pushes as the board stands now (the moving footprints already where they are being
 * dropped), and how far each goes.  Footprints that already overlapped before anything moved stay as they are
 * unless one of them is pushed.
 */
export function shovePlan(doc: BoardDoc, moving: Iterable<string>, o: ShoveOpts = {}): ShovePlan {
  const gap = Math.max(0, o.gap || 0), limit = o.limit || 400;
  type Fp = { id: string; ref: string; box: Box; sides: number; fixed: boolean; dx: number; dy: number };
  const fps = new Map<string, Fp>(); const mv = new Set(moving);
  for (const it of doc.items.values()) {
    if (it.kind !== "footprint") continue; const box = shoveBox(it); if (!box) continue;
    fps.set(it.id, { id: it.id, ref: String(it.ref || ""), box, sides: sidesOf(it), fixed: mv.has(it.id) || (!o.overrideLocks && isLocked(it.node)), dx: 0, dy: 0 });
  }
  const queue: Fp[] = [...mv].map((id) => fps.get(id)).filter((f): f is Fp => !!f);
  const blocked = new Set<string>(); let pushes = 0;
  while (queue.length) {
    const p = queue.shift() as Fp;
    for (const q of fps.values()) {
      if (q === p || mv.has(q.id) || !(q.sides & p.sides)) continue;
      const a = p.box, b = q.box;
      const ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0]) + gap, oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]) + gap;
      if (ox <= 1e-6 || oy <= 1e-6) continue;
      if (q.fixed) { if (!mv.has(p.id)) blocked.add(p.ref || p.id); continue; }
      if (++pushes > limit) { blocked.add(q.ref || q.id); continue; }
      // the shortest way out, away from the pusher's centre (ties: the axis the pusher came along)
      const pcx = (a[0] + a[2]) / 2, pcy = (a[1] + a[3]) / 2, qcx = (b[0] + b[2]) / 2, qcy = (b[1] + b[3]) / 2;
      const sx = qcx > pcx + 1e-9 ? 1 : qcx < pcx - 1e-9 ? -1 : (p.dx < 0 ? -1 : 1);
      const sy = qcy > pcy + 1e-9 ? 1 : qcy < pcy - 1e-9 ? -1 : (p.dy < 0 ? -1 : 1);
      // the distance to clear along each axis in that direction (not the overlap, which may be the other way)
      const needX = sx > 0 ? a[2] + gap - b[0] : b[2] - (a[0] - gap), needY = sy > 0 ? a[3] + gap - b[1] : b[3] - (a[1] - gap);
      const alongX = needX < needY || (Math.abs(needX - needY) < 1e-9 && Math.abs(qcx - pcx) >= Math.abs(qcy - pcy));
      const dx = alongX ? sx * needX : 0, dy = alongX ? 0 : sy * needY;
      q.box = [b[0] + dx, b[1] + dy, b[2] + dx, b[3] + dy]; q.dx += dx; q.dy += dy;
      queue.push(q);
    }
  }
  const moves: ShoveMove[] = [];
  for (const f of fps.values()) if (!mv.has(f.id) && (Math.abs(f.dx) > 1e-9 || Math.abs(f.dy) > 1e-9)) moves.push({ id: f.id, ref: f.ref, dx: r6(f.dx), dy: r6(f.dy) });
  return { moves, blocked: [...blocked] };
}

/** The changes that carry out a plan (each footprint translated whole). */
export function shoveChanges(doc: BoardDoc, plan: ShovePlan, from?: Map<string, SNode>): PcbChange[] {
  const out: PcbChange[] = [];
  for (const m of plan.moves) { const it = doc.items.get(m.id); if (!it) continue; const n = clone((from && from.get(m.id)) || it.node); translateNode(n, m.dx, m.dy); out.push(replacedChange(it, n)); }
  return out;
}

// ---------------------------------------------------------------- live, while a selection moves (select-move.ts)
type Shoving = { orig: Map<string, SNode>; plan: ShovePlan | null };
const shoving = (m: SelectMove): Shoving => (m.shove as Shoving) || (m.shove = { orig: new Map(), plan: null } as Shoving) as Shoving;
const movingFootprints = (doc: BoardDoc, m: SelectMove): string[] => m.ids.filter((id) => { const it = doc.items.get(id); return !!it && it.kind === "footprint"; });

/** Put the footprints the last frame pushed back where they were. */
export function shoveRestore(ctx: PcbCtx, m: SelectMove): void {
  const sh = m.shove as Shoving | undefined; if (!sh) return;
  for (const [id, node] of sh.orig) { const it = ctx.doc.items.get(id); if (!it) continue; it.node.length = 0; it.node.push(...clone(node)); K.replaceChange(ctx.doc, it); }
  sh.orig.clear(); sh.plan = null;
}
/** One frame of a move: the footprints in the way pushed as a preview (the document's own nodes; restored on finish). */
export function shoveFrame(ctx: PcbCtx, m: SelectMove): void {
  if (!m.shove && !shoveOn()) return;
  shoveRestore(ctx, m);
  if (!shoveOn() || m.gen) return;
  const ids = movingFootprints(ctx.doc, m); if (!ids.length) return;
  const sh = shoving(m); const plan = shovePlan(ctx.doc, ids);
  for (const mv of plan.moves) {
    const it = ctx.doc.items.get(mv.id); if (!it) continue;
    sh.orig.set(mv.id, clone(it.node)); const n = clone(it.node); translateNode(n, mv.dx, mv.dy);
    it.node.length = 0; it.node.push(...n); K.replaceChange(ctx.doc, it);
  }
  sh.plan = plan;
}
/** At the move's commit: the pushed footprints back to their originals, and the changes that push them for real. */
export function shoveCommit(ctx: PcbCtx, m: SelectMove): PcbChange[] {
  const sh = m.shove as Shoving | undefined; if (!sh || !sh.plan) { shoveRestore(ctx, m); return []; }
  const plan = sh.plan; const orig = new Map(sh.orig);
  shoveRestore(ctx, m);
  if (plan.blocked.length) ctx.toast(`Shove stopped at locked footprints: ${plan.blocked.slice(0, 6).join(", ")}${plan.blocked.length > 6 ? "…" : ""} still overlap`);
  return shoveChanges(ctx.doc, plan, orig);
}

export const fpShoveApi = { shovePlan, shoveChanges, shoveBox, shoveOn, setShove };
