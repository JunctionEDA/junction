// pcb-tools/timing-vision — Timing Vision (Allegro's timing vision): every net with a length or delay rule drawn in
// the colour of its margin while you route.  Green: inside the window; amber: short of its minimum (or within 5 % of
// a bound); red: past its maximum.  The rule is the one the DRC uses (the custom rules, the Constraint Manager's
// rules among them, the last matching rule winning), the measure the matched-length DRC's (pads to die, vias).
// The colour follows the committed copper, so it moves as each routed leg is fixed.
import type { BoardDoc, Conductor, DesignSettings } from "./types";
import { parseDru, ruleMatches, setRuleConstraint, type DruConstraint, type DruRule } from "./dru";
import { ruleItem } from "./drc-length";
import { ldContext } from "./length-delay";
import { measureNets } from "./constraint-manager";
import { S } from "./state";
import { designSettings } from "./drc";

let setFor: { src: unknown; s: DesignSettings } | null = null;
/** The design settings for a project file, parsed once per file. */
export function timingSettings(src: unknown): DesignSettings { if (!setFor || setFor.src !== src) setFor = { src, s: designSettings(src as never) }; return setFor.s; }

export type TimingState = "ok" | "near" | "short" | "long";
export interface NetTiming { net: string; state: TimingState; value: number; unit: "mm" | "ps"; min: number | null; max: number | null; rule: string; margin: number; ids: string[] }


/** A net key as the conductors carry it ("#3" for a net only the board's (net …) table names) as its name. */
export function netLabel(doc: BoardDoc, key: string): string {
  const m = /^#(\d+)$/.exec(key || ""); if (!m) return key; const n = (doc.nets as Map<number, string> | undefined)?.get(Number(m[1])); return n || key;
}

const TYPES = ["length", "net_chain_length"];
let cache: { doc: BoardDoc; ver: number; rules: string; out: NetTiming[] } | null = null;

/** Each constrained net's status, cached per board revision and rules text. */
export function netTimings(doc: BoardDoc, s: DesignSettings, rulesText: string | null | undefined): NetTiming[] {
  const text = rulesText || "";
  if (cache && cache.doc === doc && cache.ver === S.docVer && cache.rules === text) return cache.out;
  let rules: DruRule[] = []; try { rules = text ? parseDru(text).rules : []; } catch { rules = []; }
  const out: NetTiming[] = [];
  const lengthRules = rules.filter((r) => r.severity !== "ignore" && r.constraints.some((c) => TYPES.includes(c.type)));
  if (lengthRules.length) {
    const ld = ldContext(doc, s); const nets = measureNets(ld);
    const found = new Map<string, { rule: DruRule; c: DruConstraint }>();
    for (const cnd of ld.conds as Conductor[]) {
      if (cnd.kind === "zone" || !cnd.net || found.has(cnd.net)) continue;
      const A = ruleItem(cnd);
      for (const type of TYPES) {
        setRuleConstraint(type);
        for (let i = rules.length - 1; i >= 0; i--) {
          const r = rules[i]; const c = r.constraints.find((k) => k.type === type); if (!c || !ruleMatches(r, doc, s, A, null)) continue;
          if (r.severity !== "ignore" && (c.min != null || c.max != null)) found.set(cnd.net, { rule: r, c }); break;
        }
        if (found.has(cnd.net)) break;
      }
    }
    setRuleConstraint(null);
    for (const [net, { rule, c }] of found) {
      const m = nets.get(net); if (!m) continue;
      const time = !!c.timeDomain, v = time ? m.delay : m.length, unit = time ? "ps" as const : "mm" as const;
      const min = c.min ?? null, max = c.max ?? null;
      let state: TimingState = "ok"; let margin = Infinity;
      if (min !== null) margin = Math.min(margin, v - min);
      if (max !== null) margin = Math.min(margin, max - v);
      if (min !== null && v < min) state = "short"; else if (max !== null && v > max) state = "long";
      else { const span = Math.max(Math.abs(max ?? min ?? 0), 1e-9) * 0.05; if (margin < span) state = "near"; }
      out.push({ net: netLabel(doc, net), state, value: Math.round(v * 1000) / 1000, unit, min, max, rule: rule.name, margin: Math.round(margin * 1000) / 1000, ids: [...new Set(m.items.filter((x) => x.kind !== "pad").map((x) => x.id))] });
    }
  }
  out.sort((a, b) => a.net.localeCompare(b.net));
  cache = { doc, ver: S.docVer, rules: text, out };
  return out;
}

export const TIMING_COLORS: Record<TimingState, string> = { ok: "#2fb36b", near: "#e0a100", short: "#e0a100", long: "#e03a3a" };

/** Draw the constrained nets' tracks and vias in their status colour (the overlay pass, px = one screen pixel in mm). */
export function paintTiming(c: CanvasRenderingContext2D, doc: BoardDoc, timings: NetTiming[], px: number): void {
  if (!timings.length) return;
  c.save(); c.globalAlpha = 0.55; c.lineCap = "round"; c.lineJoin = "round";
  const K = (globalThis as unknown as { KiCadCanvas: { kid(n: SNode, k: string): SNode | undefined; num(v: unknown): number } }).KiCadCanvas;
  for (const t of timings) {
    c.strokeStyle = TIMING_COLORS[t.state]; c.fillStyle = TIMING_COLORS[t.state];
    for (const id of t.ids) {
      const it = doc.items.get(id); if (!it) continue;
      const a = K.kid(it.node, "start"), b = K.kid(it.node, "end"), w = K.kid(it.node, "width");
      if (it.kind === "via") { const at = K.kid(it.node, "at"), sz = K.kid(it.node, "size"); if (!at) continue; c.beginPath(); c.arc(K.num(at[1]), K.num(at[2]), Math.max(sz ? K.num(sz[1]) / 2 : 0.3, 2 * px), 0, Math.PI * 2); c.fill(); continue; }
      if (!a || !b) continue;
      c.lineWidth = Math.max(w ? K.num(w[1]) : 0.2, 3 * px);
      c.beginPath(); c.moveTo(K.num(a[1]), K.num(a[2]));
      const mid = it.kind === "arc" ? K.kid(it.node, "mid") : undefined;
      if (mid) c.quadraticCurveTo(2 * K.num(mid[1]) - (K.num(a[1]) + K.num(b[1])) / 2, 2 * K.num(mid[2]) - (K.num(a[2]) + K.num(b[2])) / 2, K.num(b[1]), K.num(b[2]));
      else c.lineTo(K.num(b[1]), K.num(b[2]));
      c.stroke();
    }
  }
  c.restore();
}

export const timingVisionApi = { netTimings, paintTiming, TIMING_COLORS, timingSettings, set(on: boolean) { S.timingVision = on; }, get: () => !!S.timingVision };
