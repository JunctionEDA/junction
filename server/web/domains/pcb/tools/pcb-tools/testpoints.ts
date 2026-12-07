// pcb-tools/testpoints.ts — Tools > Testpoint Manager (Altium's Testpoint Manager): which nets a bed-of-nails
// fixture or a flying probe can reach, and the assignment of one test point per net.
//
// A test point is a pad with KiCad's fabrication property "Test point pad" (pad_prop_testpoint, what IPC-D-356,
// IPC-2581 and ODB++ mark as a test pad), every pad of a TestPoint footprint, or a via left open in the solder mask
// on the probe side (KiCad has no test point flag on vias; an exposed via is what a fixture probes, and IPC-D-356
// lists it).  The rules are Altium's testpoint style: the probe side (top, bottom or both), the smallest pad or via a
// probe lands on, the centre-to-centre pitch between test points, the distance from the board edge and from other
// parts' courtyards, and whether a part's own SMD pins may be probed.  Assigning picks one point per net that has
// none, in the order existing test pads, through-hole pads, vias, then part pads, keeping the pitch to the points
// already chosen; it writes the pad property or opens the via's mask (its tenting) on the probe side.
import type { BoardDoc, PcbChange, Pt } from "./types";
import { boardOutline, courtyards, designSettings } from "./drc";
import { maskSetup } from "./drc-silk";
import { dPS, padCopperLayers } from "./distances";
import { pointInPoly } from "./hit";
import { netName } from "./dru-eval";
import { padsOf } from "./route-geom";
import { strNumCmp } from "./reannotate";
import { replacedChange } from "./changes";
import { K } from "./state";
import { clone, pt } from "./util";

export type ProbeSide = "top" | "bottom" | "both";
export interface TestpointRules {
  side?: ProbeSide;
  /** the smallest pad or via (its smaller dimension) a probe lands on, mm (default 0.8) */
  minSize?: number;
  /** centre to centre between two test points, mm (default 1.27; 2.54 for a 100 mil fixture) */
  minPitch?: number;
  /** from the board edge, mm (default 1.0) */
  edgeClearance?: number;
  /** from another part's courtyard, mm (default 0.25) */
  partClearance?: number;
  /** allow a part's own SMD pads as test points (default false: only test pads, through-hole pads and vias) */
  componentPads?: boolean;
  /** leave out nets with a single pad (default true) */
  skipSinglePad?: boolean;
}
export type PointKind = "testpad" | "tht" | "via" | "smd";
export interface ProbePoint {
  kind: PointKind; id: string; ref: string; pad: string; index: number; x: number; y: number;
  /** the sides a probe reaches it from */
  sides: ("top" | "bottom")[]; size: number; assigned: boolean; problems: string[];
}
export interface NetTestpoints { net: string; pads: number; status: "covered" | "missing" | "unreachable"; points: ProbePoint[]; candidates: ProbePoint[]; problems: string[] }
export interface TestpointReport { rules: Required<TestpointRules>; nets: NetTestpoints[]; covered: number; missing: number; unreachable: number; total: number }

export const DEFAULT_TP_RULES: Required<TestpointRules> = { side: "bottom", minSize: 0.8, minPitch: 1.27, edgeClearance: 1.0, partClearance: 0.25, componentPads: false, skipSinglePad: true };
const RANK: Record<PointKind, number> = { testpad: 0, tht: 1, via: 2, smd: 3 };
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** A TestPoint footprint (KiCad's TestPoint library), or a part whose reference is TPn. */
function isTestFootprint(fp: KItem): boolean { return /(^|:)TestPoint/i.test(K.str(fp.node[1] || "")) || /^TP\d/i.test(refOf(fp)); }
function padProp(pad: SNode): string { const p = K.kid(pad, "property"); return p ? K.str(p[1]) : ""; }
function tentOpen(n: SNode, side: "front" | "back", deflt: boolean): boolean {
  const t = K.kid(n, "tenting"); const s = t ? K.kid(t, side) : null;
  if (s && K.str(s[1]) !== "none") return K.str(s[1]) === "no";
  if (t && t.slice(1).some((c) => !Array.isArray(c) && K.str(c) === side)) return false;   // the older (tenting front back) form
  return !deflt;
}

/** Every point of every net a probe could land on, with what is wrong with each under the rules. */
export function probePoints(doc: BoardDoc, rules: TestpointRules = {}, tent?: { front: boolean; back: boolean }): Map<string, { pads: number; points: ProbePoint[] }> {
  const R = Object.assign({}, DEFAULT_TP_RULES, rules); const copper = doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"];
  let ms: { tentFront: boolean; tentBack: boolean } = { tentFront: true, tentBack: true }; if (!tent) { try { ms = maskSetup(doc as never, designSettings(null)); } catch { /* KiCad's default: tented */ } }
  const tf = tent ? tent.front : ms.tentFront, tb = tent ? tent.back : ms.tentBack;
  const outline = boardOutline(doc).outline;
  const yards: { id: string; side: "top" | "bottom"; poly: Pt[] }[] = [];
  for (const it of doc.items.values()) if (it.kind === "footprint") { const c = courtyards(it); for (const p of c["F.CrtYd"]) yards.push({ id: it.id, side: "top", poly: p }); for (const p of c["B.CrtYd"]) yards.push({ id: it.id, side: "bottom", poly: p }); }
  const nets = new Map<string, { pads: number; points: ProbePoint[] }>();
  const at = (net: string) => { let e = nets.get(net); if (!e) { e = { pads: 0, points: [] }; nets.set(net, e); } return e; };
  const judge = (p: ProbePoint, owner: string) => {
    if (p.size + 1e-6 < R.minSize) p.problems.push(`${r3(p.size)} mm is smaller than the ${R.minSize} mm a probe needs`);
    const want = R.side === "both" ? ["top", "bottom"] : [R.side];
    if (!p.sides.some((s) => want.includes(s))) p.problems.push(`not reachable from the ${R.side === "top" ? "top" : "bottom"}`);
    if (outline) {
      let d = Infinity; for (let i = 0; i < outline.length; i++) d = Math.min(d, dPS([p.x, p.y], outline[i], outline[(i + 1) % outline.length]));   // the closing edge too
      if (d < R.edgeClearance) p.problems.push(`${r3(d)} mm from the board edge (${R.edgeClearance} mm)`);
    }
    if (p.kind !== "smd") for (const y of yards) {
      if (y.id === owner || !p.sides.includes(y.side)) continue;
      if (pointInPoly(y.poly, p.x, p.y)) { p.problems.push(`under ${refOf(doc.items.get(y.id))}`); break; }
      let d = Infinity; for (let i = 0; i < y.poly.length; i++) d = Math.min(d, dPS([p.x, p.y], y.poly[i], y.poly[(i + 1) % y.poly.length]));
      if (d - p.size / 2 < R.partClearance) { p.problems.push(`${r3(Math.max(0, d - p.size / 2))} mm from ${refOf(doc.items.get(y.id))} (${R.partClearance} mm)`); break; }
    }
  };
  for (const it of doc.items.values()) {
    if (it.kind === "footprint") {
      const ref = refOf(it), test = isTestFootprint(it);
      for (const p of padsOf(it)) {
        const net = netName(doc, p.node!); if (!net || /^unconnected-/.test(net)) continue;
        const layers = padCopperLayers(p, copper); if (!layers.size) continue; at(net).pads++;
        const tht = p.type === "thru_hole", front = layers.has("F.Cu"), bot = layers.has("B.Cu");
        const sides: ("top" | "bottom")[] = []; if (front) sides.push("top"); if (bot) sides.push("bottom");
        if (!front && !bot) continue;
        const testpad = test || padProp(p.node!) === "pad_prop_testpoint";
        const kind: PointKind = testpad ? "testpad" : tht ? "tht" : "smd";
        const pp: ProbePoint = { kind, id: it.id, ref, pad: p.number, index: p.index, x: r3(p.x), y: r3(p.y), sides, size: r3(Math.min(p.w, p.h)), assigned: testpad, problems: [] };
        judge(pp, it.id); if (kind === "smd" && !R.componentPads) pp.problems.push("a part's own pad (allow part pads to probe it)");
        at(net).points.push(pp);
      }
    } else if (it.kind === "via") {
      const net = netName(doc, it.node); if (!net) continue; const a = pt(it.node, "at"); if (!a) continue;
      const ls = K.kid(it.node, "layers"); const span = ls ? [K.str(ls[1]), K.str(ls[2])] : ["F.Cu", "B.Cu"];
      const sides: ("top" | "bottom")[] = []; if (span.includes("F.Cu")) sides.push("top"); if (span.includes("B.Cu")) sides.push("bottom");
      if (!sides.length) continue;
      const openF = sides.includes("top") && tentOpen(it.node, "front", tf), openB = sides.includes("bottom") && tentOpen(it.node, "back", tb);
      const want = R.side === "both" ? ["top", "bottom"] : [R.side];
      const pp: ProbePoint = { kind: "via", id: it.id, ref: "", pad: "", index: -1, x: r3(a[0]), y: r3(a[1]), sides, size: r3(K.num((K.kid(it.node, "size") || [0, 0.6])[1], 0.6)), assigned: (openF && want.includes("top")) || (openB && want.includes("bottom")), problems: [] };
      judge(pp, ""); at(net).points.push(pp);
    }
  }
  return nets;
}
const refOf = (it: KItem | undefined): string => { if (!it) return "?"; const r = K.kids(it.node, "property").find((p) => K.str(p[1]) === "Reference"); return r ? K.str(r[2]) : ((it as { ref?: string }).ref || "?"); };

/** The report: per net, its test points (the assigned ones) and the candidates that pass the rules. */
export function testpointReport(doc: BoardDoc, rules: TestpointRules = {}, tent?: { front: boolean; back: boolean }): TestpointReport {
  const R = Object.assign({}, DEFAULT_TP_RULES, rules); const all = probePoints(doc, R, tent); const nets: NetTestpoints[] = [];
  const assigned: ProbePoint[] = []; for (const e of all.values()) for (const p of e.points) if (p.assigned) assigned.push(p);
  for (const [net, e] of all) {
    if (R.skipSinglePad && e.pads < 2) continue;
    const points = e.points.filter((p) => p.assigned).map((p) => Object.assign({}, p, { problems: p.problems.slice() }));
    for (const p of points) for (const q of assigned) { if (q.id === p.id && q.index === p.index) continue; const d = Math.hypot(p.x - q.x, p.y - q.y); if (d > 1e-6 && d < R.minPitch && q.sides.some((s) => p.sides.includes(s))) { p.problems.push(`${r3(d)} mm from another test point (pitch ${R.minPitch} mm)`); break; } }
    const candidates = e.points.filter((p) => !p.assigned && !p.problems.length).sort((a, b) => RANK[a.kind] - RANK[b.kind] || b.size - a.size);
    const good = points.some((p) => !p.problems.length);
    const status = good ? "covered" : candidates.length ? "missing" : (points.length ? "missing" : "unreachable");
    nets.push({ net, pads: e.pads, status: points.length && !good && !candidates.length ? "unreachable" : status, points, candidates, problems: points.flatMap((p) => p.problems.map((t) => `${label(p)}: ${t}`)) });
  }
  nets.sort((a, b) => (a.status === b.status ? 0 : a.status === "covered" ? 1 : b.status === "covered" ? -1 : a.status === "unreachable" ? -1 : 1) || strNumCmp(a.net, b.net));   // StrNumCmp, ignoring case, as the desktop sorts
  const n = (s: string) => nets.filter((x) => x.status === s).length;
  return { rules: R, nets, covered: n("covered"), missing: n("missing"), unreachable: n("unreachable"), total: nets.length };
}
export const label = (p: ProbePoint): string => p.kind === "via" ? `via at ${p.x}, ${p.y}` : `${p.ref} pad ${p.pad}`;

/** Assign one test point to each net that has none (or only the named nets), keeping the pitch; the changes and what was picked. */
export function assignTestpoints(doc: BoardDoc, rules: TestpointRules = {}, o: { nets?: string[] | null; tent?: { front: boolean; back: boolean } } = {}): { changes: PcbChange[]; picked: { net: string; point: ProbePoint }[]; left: { net: string; reason: string }[]; label: string } {
  const rep = testpointReport(doc, rules, o.tent); const R = rep.rules; const want = o.nets && o.nets.length ? new Set(o.nets.map((n) => n.replace(/^\//, ""))) : null;
  const taken: ProbePoint[] = []; for (const nt of rep.nets) for (const p of nt.points) taken.push(p);
  const todo = rep.nets.filter((nt) => nt.status !== "covered" && (!want || want.has(nt.net.replace(/^\//, "")))).sort((a, b) => a.candidates.length - b.candidates.length);
  const picked: { net: string; point: ProbePoint }[] = [], left: { net: string; reason: string }[] = [];
  const probeSide = (p: ProbePoint): "top" | "bottom" => R.side === "both" ? p.sides[0] : R.side;
  // every point on the board, worked out once and only if a net is left without one (per net it took minutes on big boards)
  let all: ReturnType<typeof probePoints> | null = null; const allPoints = () => all || (all = probePoints(doc, R, o.tent));
  for (const nt of todo) {
    const c = nt.candidates.find((p) => taken.every((q) => Math.hypot(p.x - q.x, p.y - q.y) >= R.minPitch - 1e-6 || !q.sides.includes(probeSide(p))));
    if (!c) { left.push({ net: nt.net, reason: nt.candidates.length ? `every candidate is closer than ${R.minPitch} mm to another test point` : (nt.points.concat(allPoints().get(nt.net)?.points || []).find((p) => p.problems.length)?.problems[0] || "nothing a probe can reach") }); continue; }
    taken.push(c); picked.push({ net: nt.net, point: c });
  }
  const changes = testpointChanges(doc, picked, R.side);
  return { changes, picked, left, label: `Assign ${picked.length} test point${picked.length === 1 ? "" : "s"}` };
}

/**
 * The edits that make picked points test points (one node per item): a pad gets the test point property, a via is
 * opened in the mask on its probe side.  Shared by assignTestpoints and by the engine's picks (analysis kind
 * testpoints with assign, pcbnew/analysis/testpoints.cpp), so both give the same commit.
 */
export function testpointChanges(doc: BoardDoc, picked: { net: string; point: ProbePoint; side?: string }[], ruleSide: ProbeSide): PcbChange[] {
  const probeSide = (p: ProbePoint): "top" | "bottom" => ruleSide === "both" ? p.sides[0] : ruleSide;
  const nodes = new Map<string, SNode>(); const get = (id: string) => { let n = nodes.get(id); if (!n) { n = clone(doc.items.get(id)!.node); nodes.set(id, n); } return n; };
  for (const { point: p } of picked) {
    if (p.kind === "via") {
      const n = get(p.id); const side = probeSide(p) === "top" ? "front" : "back";
      let t = K.kid(n, "tenting"); if (t && t.slice(1).some((c) => !Array.isArray(c))) { const i = n.indexOf(t); const was = t.slice(1).filter((c) => !Array.isArray(c)).map((c) => K.str(c)); t = ["tenting", ["front", was.includes("front") ? "yes" : "no"], ["back", was.includes("back") ? "yes" : "no"]]; n[i] = t; }
      if (!t) { t = ["tenting"]; const before = n.findIndex((c) => Array.isArray(c) && ["capping", "covering", "plugging", "filling", "net", "uuid", "tstamp"].includes(c[0] as string)); n.splice(before >= 0 ? before : n.length, 0, t); }
      const s = K.kid(t, side); if (s) s[1] = "no"; else t.push([side, "no"]);
    } else {
      const n = get(p.id); const pad = K.kids(n, "pad")[p.index]; if (!pad) continue;
      const pr = K.kid(pad, "property"); if (pr) pr[1] = "pad_prop_testpoint";
      else { const li = pad.findIndex((c) => Array.isArray(c) && c[0] === "layers"); pad.splice(li >= 0 ? li : pad.length, 0, ["property", "pad_prop_testpoint"]); }
    }
  }
  return Array.from(nodes.entries()).map(([id, n]) => replacedChange(doc.items.get(id)!, n));
}

/** Take the test point property off pads (not off TestPoint footprints) and close the vias' mask again; all when no nets are named. */
export function clearTestpoints(doc: BoardDoc, o: { nets?: string[] | null; vias?: boolean } = {}): { changes: PcbChange[]; label: string; count: number } {
  const want = o.nets && o.nets.length ? new Set(o.nets.map((n) => n.replace(/^\//, ""))) : null; const changes: PcbChange[] = []; let count = 0;
  for (const it of doc.items.values()) {
    if (it.kind === "footprint" && !isTestFootprint(it)) {
      const n = clone(it.node); let hit = false;
      for (const pad of K.kids(n, "pad")) { if (padProp(pad) !== "pad_prop_testpoint") continue; const net = netName(doc, pad); if (want && !want.has(net.replace(/^\//, ""))) continue; pad.splice(pad.indexOf(K.kid(pad, "property")!), 1); hit = true; count++; }
      if (hit) changes.push(replacedChange(it, n));
    } else if (it.kind === "via" && o.vias) {
      const net = netName(doc, it.node); if (want && !want.has(net.replace(/^\//, ""))) continue;
      const t = K.kid(it.node, "tenting"); if (!t || !t.slice(1).some((c) => Array.isArray(c) && K.str(c[1]) === "no")) continue;
      const n = clone(it.node); const i = n.findIndex((c) => Array.isArray(c) && c[0] === "tenting"); n.splice(i, 1); changes.push(replacedChange(it, n)); count++;
    }
  }
  return { changes, label: `Clear ${count} test point${count === 1 ? "" : "s"}`, count };
}

/** The report as CSV: one line per test point, then the nets still without one. */
export function testpointCsv(rep: TestpointReport): string {
  const q = (s: string) => /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  const lines = ["Net,Kind,Reference,Pad,X (mm),Y (mm),Side,Size (mm),Status"];
  for (const nt of rep.nets) {
    for (const p of nt.points) lines.push([q(nt.net), p.kind, q(p.ref), q(p.pad), p.x, p.y, p.sides.join("+"), p.size, p.problems.length ? q(p.problems.join("; ")) : "ok"].join(","));
    if (!nt.points.length) lines.push([q(nt.net), "", "", "", "", "", "", "", nt.status === "unreachable" ? "no point a probe can reach" : "no test point"].join(","));
  }
  return lines.join("\n") + "\n";
}

export const testpointsApi = { probePoints, testpointReport, assignTestpoints, testpointChanges, clearTestpoints, testpointCsv, DEFAULT_TP_RULES };
