// pcb-tools/retrace.ts — Route > Retrace Selected (Altium's Retrace): fit routed copper to the rules as they stand
// now, after a rule change, without re-routing it.  Each track keeps its path:
//   - its width becomes the one the rules give it (a custom rule's track_width, else its net class; a differential
//     pair member takes the pair width), and
//   - the coupled runs of a differential pair are moved apart or together, each by half the change, so the pair's gap
//     is the rule's diff_pair_gap; the segments that join a moved run are stretched to its new ends, and a run that
//     ends on a pad or a via gets a short neck back to it.
// A change that would bring copper closer than its clearance to copper of another net is left out and reported, so
// a retrace never adds a clearance violation.  Everything is one commit.
import type { BoardDoc, Conductor, DesignSettings, PcbChange, PcbCtx, Pt } from "./types";
import { settingsOf } from "./dialogs";
import { boxGrid, shapeBBox, shapeGap } from "./distances";
import { netClearance, netclassOf } from "./drc";
import { matchDpSuffix } from "./diffpair";
import { netName } from "./dru-eval";
import { ruleSize } from "./global-tracks";
import { conductors } from "./netlist";
import { unflashedLayers } from "./drc-flash";
import { replacedChange, upsertChange } from "./changes";
import { K } from "./state";
import { clone, layerOf, pt, r6, widthOf } from "./util";

export interface RetraceOpts {
  /** the items to retrace (tracks and arcs; a footprint or via picks nothing); none: every track of `nets`, or of the board */
  ids?: string[] | null;
  nets?: string[] | null;
  /** fit widths (default true) and differential pair gaps (default true) */
  widths?: boolean; gaps?: boolean;
}
export interface RetraceRow { id: string; net: string; layer: string; what: "width" | "gap"; from: number; to: number }
export interface RetraceSkip { id: string; net: string; layer: string; what: "width" | "gap"; reason: string }
export interface RetracePlan { changes: PcbChange[]; rows: RetraceRow[]; skipped: RetraceSkip[]; label: string; tracks: number; pairs: number }

const sub = (a: Pt, b: Pt): Pt => [a[0] - b[0], a[1] - b[1]];
const len = (v: Pt): number => Math.hypot(v[0], v[1]);
const near = (a: Pt, b: Pt, tol = 1e-4) => Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol;
const setPt = (n: SNode, key: string, p: Pt) => { const k = K.kid(n, key); if (k) { k[1] = r6(p[0]); k[2] = r6(p[1]); } };
function setWidth(n: SNode, w: number) { const k = K.kid(n, "width"); if (k) k[1] = r6(w); else n.push(["width", r6(w)]); }

/** The two lines' crossing (null when they are parallel). */
function cross(a0: Pt, a1: Pt, b0: Pt, b1: Pt): Pt | null {
  const r = sub(a1, a0), s = sub(b1, b0), den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < 1e-9) return null;
  const t = ((b0[0] - a0[0]) * s[1] - (b0[1] - a0[1]) * s[0]) / den;
  return [a0[0] + t * r[0], a0[1] + t * r[1]];
}

/** The width the rules give a track: a custom track_width rule, a pair member's diff_pair_width, else the net class width. */
export function ruleWidth(doc: BoardDoc, s: DesignSettings, n: SNode): number {
  const net = netName(doc, n); const nc = netclassOf(s, net) as Record<string, number | undefined>;
  const pair = !!matchDpSuffix(net).rv && typeof nc.diff_pair_width === "number" && nc.diff_pair_width > 0;
  const base = pair ? nc.diff_pair_width! : (typeof nc.track_width === "number" && nc.track_width > 0 ? nc.track_width : s.trackWidth);
  return ruleSize(doc, s, n, "track_width", base) || base;
}
/** The gap the rules give a pair (a diff_pair_gap rule, else the net class's), or null when nothing sets one. */
export function ruleGap(doc: BoardDoc, s: DesignSettings, n: SNode): number | null {
  const nc = netclassOf(s, netName(doc, n)) as Record<string, number | undefined>;
  const base = typeof nc.diff_pair_gap === "number" && nc.diff_pair_gap > 0 ? nc.diff_pair_gap : undefined;
  const v = ruleSize(doc, s, n, "diff_pair_gap", base); return v && v > 0 ? v : null;
}

interface Seg { id: string; item: KItem; node: SNode; net: string; layer: string; a: Pt; b: Pt; w: number; arc: boolean }

export function retracePlan(doc: BoardDoc, s: DesignSettings, o: RetraceOpts = {}): RetracePlan {
  const wantW = o.widths !== false, wantG = o.gaps !== false;
  const netSet = o.nets && o.nets.length ? new Set(o.nets.map((n) => String(n).replace(/^\//, ""))) : null;
  const idSet = o.ids && o.ids.length ? new Set(o.ids) : null;
  const all: Seg[] = [];
  for (const it of doc.items.values()) {
    if (it.kind !== "segment" && it.kind !== "arc") continue;
    const a = pt(it.node, "start"), b = pt(it.node, "end"); if (!a || !b) continue;
    all.push({ id: it.id, item: it, node: it.node, net: netName(doc, it.node), layer: layerOf(it.node), a, b, w: widthOf(it.node, 0.25), arc: it.kind === "arc" });
  }
  const picked = all.filter((g) => g.net && (!idSet || idSet.has(g.id)) && (!netSet || netSet.has(g.net.replace(/^\//, ""))));
  // the pairs' partners come along: retracing one side of a pair moves both
  if (wantG) {
    const have = new Set(picked.map((g) => g.id)); const nets = new Set(picked.map((g) => g.net));
    for (const net of Array.from(nets)) { const m = matchDpSuffix(net); if (m.rv && m.complement && !nets.has(m.complement)) nets.add(m.complement); }
    for (const g of all) if (!have.has(g.id) && nets.has(g.net) && matchDpSuffix(g.net).rv && (!idSet || picked.some((p) => p.layer === g.layer && matchDpSuffix(p.net).complement === g.net))) { picked.push(g); have.add(g.id); }
  }
  const rows: RetraceRow[] = [], skipped: RetraceSkip[] = [];
  const out = new Map<string, { node: SNode; item: KItem }>();   // the new nodes by id
  const nodeOf = (g: Seg) => { let e = out.get(g.id); if (!e) { e = { node: clone(g.node), item: g.item }; out.set(g.id, e); } return e.node; };
  const added: SNode[] = [];

  // clearance: the copper of other nets, by box
  const conds: Conductor[] = conductors(doc).filter((c) => c.kind !== "zone");
  const grid = boxGrid(conds, (c) => c.bbox, 2);
  // a via or plated hole that is not flashed on a layer (remove unused layers) is only its hole there (GetEffectiveShape)
  const unfl = unflashedLayers(conds, doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"]);
  const conflict = (net: string, layer: string, a: Pt, b: Pt, w: number, ignore: Set<string>): string | null => {
    const shape = { t: "seg" as const, a, b, r: w / 2 }; const bb = shapeBBox(shape); const myClr = netClearance(s, net);
    // the closest offender is named (then pad, via, track, then by net), so the desktop's C++ names the same one
    const rank = (k: string) => (k === "pad" ? 0 : k === "via" ? 1 : 2);
    let best: { kind: string; net: string; gap: number; need: number } | null = null;
    for (const c of grid.query(bb, 2)) {
      if (!c.net || c.net === net || ignore.has(c.id) || !c.layers.has(layer)) continue;
      const need = Math.max(myClr, netClearance(s, c.net)), d = shapeGap(shape, unfl.get(c)?.get(layer) || c.shape);
      if (!(d < need - 1e-4)) continue;
      const gap = Math.round(d * 1000) / 1000;
      const tie = !!best && Math.abs(gap - best.gap) <= 0.0015;   // within 1.5 um: equal (each engine rounds a moved end its own way)
      if (!best || (!tie && gap < best.gap) || (tie && (rank(c.kind) < rank(best.kind) || (rank(c.kind) === rank(best.kind) && c.net < best.net)))) best = { kind: c.kind, net: c.net, gap, need };
    }
    return best ? `${best.kind === "pad" ? "a pad" : best.kind === "via" ? "a via" : "a track"} of ${best.net} would be ${best.gap} mm away (clearance ${best.need} mm)` : null;
  };

  // 1. gaps: the coupled runs of each pair on each layer
  let pairs = 0;
  const moved = new Map<string, { a: Pt; b: Pt }>();   // a run's new ends
  if (wantG) {
    const byNet = new Map<string, Seg[]>(); for (const g of picked) if (!g.arc) { const l = byNet.get(g.net); if (l) l.push(g); else byNet.set(g.net, [g]); }
    for (const [net, segs] of byNet) {
      const m = matchDpSuffix(net); if (!(m.rv > 0) || !m.complement) continue;   // from the P side once
      const other = byNet.get(m.complement); if (!other) continue;
      const gap = ruleGap(doc, s, segs[0].node); if (gap === null) continue;
      let any = false;
      for (const p of segs) {
        const dp = sub(p.b, p.a), lp = len(dp); if (lp < 0.05) continue; const u: Pt = [dp[0] / lp, dp[1] / lp];
        const nrm: Pt = [-u[1], u[0]];
        let best: Seg | null = null, bestD = Infinity;
        for (const q of other) {
          if (q.layer !== p.layer) continue;
          const dq = sub(q.b, q.a), lq = len(dq); if (lq < 0.05) continue;
          if (Math.abs((u[0] * dq[1] - u[1] * dq[0]) / lq) > 0.01) continue;   // parallel within 0.6°
          const d = (q.a[0] - p.a[0]) * nrm[0] + (q.a[1] - p.a[1]) * nrm[1];
          const t0 = (q.a[0] - p.a[0]) * u[0] + (q.a[1] - p.a[1]) * u[1], t1 = (q.b[0] - p.a[0]) * u[0] + (q.b[1] - p.a[1]) * u[1];
          const ov = Math.min(lp, Math.max(t0, t1)) - Math.max(0, Math.min(t0, t1));
          if (ov < 0.5 * Math.min(lp, lq)) continue;
          const pitch = Math.abs(d); if (pitch > 4 * (gap + Math.max(p.w, q.w))) continue;
          if (pitch < bestD) { bestD = pitch; best = q; }
        }
        if (!best) continue;
        const q = best; const wp = wantW ? ruleWidth(doc, s, p.node) : p.w, wq = wantW ? ruleWidth(doc, s, q.node) : q.w;
        const want = gap + (wp + wq) / 2;                     // centre to centre
        const side = Math.sign((q.a[0] - p.a[0]) * nrm[0] + (q.a[1] - p.a[1]) * nrm[1]) || 1;
        const delta = (want - bestD) / 2; if (Math.abs(delta) < 0.0005) { any = true; continue; }
        const offP: Pt = [-side * nrm[0] * delta, -side * nrm[1] * delta], offQ: Pt = [side * nrm[0] * delta, side * nrm[1] * delta];
        const pa: Pt = [p.a[0] + offP[0], p.a[1] + offP[1]], pb: Pt = [p.b[0] + offP[0], p.b[1] + offP[1]];
        const qa: Pt = [q.a[0] + offQ[0], q.a[1] + offQ[1]], qb: Pt = [q.b[0] + offQ[0], q.b[1] + offQ[1]];
        const ig = new Set([p.id, q.id]);
        const why = conflict(p.net, p.layer, pa, pb, wp, ig) || conflict(q.net, q.layer, qa, qb, wq, ig);
        if (why) { skipped.push({ id: p.id, net: p.net, layer: p.layer, what: "gap", reason: why }); continue; }
        moved.set(p.id, { a: pa, b: pb }); moved.set(q.id, { a: qa, b: qb });
        rows.push({ id: p.id, net: `${p.net} / ${q.net}`, layer: p.layer, what: "gap", from: r6(bestD - (p.w + q.w) / 2), to: r6(gap) });
        any = true;
      }
      if (any) pairs++;
    }
    // the joints: a moved run's end that a neighbour shared follows it
    const ends = (g: Seg): [Pt, Pt] => { const m = moved.get(g.id); return m ? [m.a, m.b] : [g.a, g.b]; };
    const byNetAll = new Map<string, Seg[]>(); for (const g of all) { const l = byNetAll.get(g.net); if (l) l.push(g); else byNetAll.set(g.net, [g]); }
    const done = new Set<string>();   // "id:start" ends already placed
    for (const [id, m] of moved) {
      const g = all.find((x) => x.id === id)!; const nb = byNetAll.get(g.net) || [];
      for (const [old, now, key] of [[g.a, m.a, "start"], [g.b, m.b, "end"]] as [Pt, Pt, string][]) {
        if (done.has(id + ":" + key)) continue;
        let joined = false, at: Pt = now;
        for (const h of nb) {
          if (h.id === g.id || h.layer !== g.layer) continue;
          for (const [hEnd, hKey] of [[h.a, "start"], [h.b, "end"]] as [Pt, string][]) {
            if (!near(hEnd, old)) continue; joined = true;
            if (moved.has(h.id)) {                         // both moved: meet where their new lines cross
              const [ha, hb] = ends(h); const hNow = hKey === "start" ? ha : hb; const x = cross(m.a, m.b, ha, hb);
              if (x && len(sub(x, now)) < 5 * (g.w + 0.5)) { at = x; setPt(nodeOf(h), hKey, x); }
              else { setPt(nodeOf(h), hKey, hNow); if (!near(hNow, now)) added.push(neck(g, now, hNow)); }
              done.add(h.id + ":" + hKey);
            } else if (!h.arc) setPt(nodeOf(h), hKey, now); // stretch the neighbour to the run's new end
            else if (!near(old, now)) added.push(neck(g, now, old));   // an arc keeps its shape: a neck back to it
          }
        }
        setPt(nodeOf(g), key, at); done.add(id + ":" + key);
        if (!joined && !near(old, now)) added.push(neck(g, now, old));   // a pad or a via: a neck back to it
      }
    }
  }

  // 2. widths
  if (wantW) {
    for (const g of picked) {
      const want = ruleWidth(doc, s, g.node); if (Math.abs(want - g.w) < 0.0005) continue;
      const node = out.get(g.id)?.node || g.node; const a = pt(node, "start")!, b = pt(node, "end")!;
      if (want > g.w) {
        const why = g.arc ? null : conflict(g.net, g.layer, a, b, want, new Set([g.id]));
        if (why) { skipped.push({ id: g.id, net: g.net, layer: g.layer, what: "width", reason: why }); continue; }
      }
      setWidth(nodeOf(g), want); rows.push({ id: g.id, net: g.net, layer: g.layer, what: "width", from: g.w, to: r6(want) });
    }
  }

  const changes: PcbChange[] = [];
  for (const { node, item } of out.values()) changes.push(replacedChange(item, node));
  // a plan only: the necks go out as ADDED changes without joining the board (the dialog previews the plan on every option change)
  for (const n of added) { const a = pt(n, "start")!, b = pt(n, "end")!; if (len(sub(a, b)) > 1e-4) changes.push(upsertChange({ id: K.str(K.kid(n, "uuid")![1]), kind: "segment", node: n } as never, "ADDED", { name: netName(doc, n), code: 0 } as never)); }
  const nw = rows.filter((r) => r.what === "width").length, ng = rows.filter((r) => r.what === "gap").length;
  const label = `Retrace ${[nw ? `${nw} track width${nw === 1 ? "" : "s"}` : "", ng ? `${ng} pair gap${ng === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ") || "nothing"}`;
  return { changes, rows, skipped, label, tracks: picked.length, pairs };
}

/** A short track from `from` (a moved run's end) back to `to` on the run's layer, net and width. */
function neck(g: Seg, from: Pt, to: Pt): SNode {
  const n = clone(g.node).filter((c) => !(Array.isArray(c) && (c[0] === "uuid" || c[0] === "tstamp" || c[0] === "mid")));
  n[0] = "segment"; setPt(n, "start", from); setPt(n, "end", to);
  n.push(["uuid", K.newUuid()]);
  return n;
}


/** The editor's entry: the board's settings and custom rules as the context has them (settingsOf loads the .kicad_dru). */
export function retraceForCtx(ctx: PcbCtx, o: RetraceOpts): RetracePlan { return retracePlan(ctx.doc as BoardDoc, settingsOf(ctx), o); }

export const retraceApi = { retracePlan, retraceForCtx, ruleWidth, ruleGap };
