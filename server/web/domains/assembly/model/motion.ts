// motion.ts — playing a motion study (document/motion.ts): where every part stands t seconds in.
//
//   frameAt      the study's tracks at a moment, written into a frame (core/track.ts): which mate values are held
//                at what, which exploded view, what is faded, where it is looked at from
//   MotionRun    the parts at a moment: the mates solved with the frame's values held
//
// Where the parts are depends on how they got there: a gear that has been round twice, a linkage that closes two
// ways, a slide nothing holds.  So a run goes through its study from the start, in steps small enough for the solver
// to follow, and keeps where each one left the parts.  A moment is solved from the step before it: it is the same
// whether it is played to, scrubbed to or asked for alone, in the editor and in the assistant's host.
//
// A value the mates will not let through (the slide it moves is at its limit) goes as far as it can and stays there
// while the others go on; the moment says so (`stopped`), and it moves again as soon as it can.
//
// Pure: no page, no document session.  The problem it plays is the editor's own (model/problem.ts), built from the
// placements the assembly has now.
import type { ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { driveKey, emptyFrame, type MotionFrame, type TrackContext, type TrackDefinition, type TrackMate } from "../core/track";
import { durationOf, keysOf, tracksOf, trackValue, type MotionItem } from "../document/motion";
import { instancesOf, matesOf } from "../document/format";
import { frameInWorld } from "../solver/frames";
import { wrapAngle, type Pose } from "../solver/math";
import { solve } from "../solver/solver";
import type { SolverBody, SolverMate, SolveResult } from "../solver/types";
import { isFlexible } from "./flexible";
import { isPatternMate, reachOf, unwrapped, type Problem } from "./problem";

const RAD = Math.PI / 180;

// ---------------------------------------------------------------- what the tracks may ask

/** Every mate of an assembly and, inside its flexible sub-assemblies, of those: "<instance>/<mate>", as the solver names them. */
export function matesThrough(doc: ItemDoc, sub: (docId: string) => ItemDoc | null, prefix = "", label = "", trail: readonly string[] = []): TrackMate[] {
  const out: TrackMate[] = matesOf(doc).map((m) => ({ id: prefix + m.id, name: label + m.name, mateType: m.mateType, params: m.params || {}, ...(m.suppressed ? { suppressed: true } : {}) }));
  for (const i of instancesOf(doc)) {
    if (!isFlexible(i) || i.suppressed || trail.includes(i.source.docId)) continue;
    const inner = sub(i.source.docId);
    if (inner) out.push(...matesThrough(inner, sub, `${prefix}${i.id}/`, `${label}${i.name}/`, [...trail, i.source.docId]));
  }
  return out;
}

/** The context the track kinds are given: `values` are the mates' values where the assembly stands now. */
export function trackContext(doc: ItemDoc, values: (mate: string) => { [key: string]: number } | undefined, sub: (docId: string) => ItemDoc | null = () => null): TrackContext {
  let list: TrackMate[] | null = null;
  return { doc, values, mates: () => (list = list || matesThrough(doc, sub)) };
}

/** The study at `t` seconds, as a frame.  A muted track, one with no keys and one of a kind this Junction does not know say nothing. */
export function frameAt(study: MotionItem, t: number, kinds: readonly TrackDefinition[], ctx: TrackContext): MotionFrame {
  const frame = emptyFrame(t);
  for (const { track } of tracksOf(study)) {
    const kind = track.off ? undefined : kinds.find((k) => k.kind === track.kind);
    const value = kind && trackValue(track, t, kind.blend);
    if (kind && value !== undefined) kind.at(value, track, frame, ctx);
  }
  return frame;
}

/** What a clock that has run for `seconds` shows of a study: it stops at the end, starts again, or goes back the way it came. */
export function playhead(study: MotionItem, seconds: number): { t: number; done: boolean } {
  const d = durationOf(study);
  if (study.repeat === "loop") return { t: seconds % d, done: false };
  if (study.repeat === "back") { const x = seconds % (2 * d); return { t: x <= d ? x : 2 * d - x, done: false }; }
  return { t: Math.min(seconds, d), done: seconds >= d };
}

// ---------------------------------------------------------------- the parts through time

/** A mate value the study could not bring where it wanted: how far it got, and what is in its way. */
export interface Stop { mate: string; key: string; /** degrees or millimetres */ wanted: number; reached: number; /** ids of the mates it cannot go on with; the mate's own id: its own limit */ by: string[] }
export interface MotionMoment {
  t: number;
  frame: MotionFrame;
  /** every body of the problem: the instances, and the parts inside flexible sub-assemblies */
  poses: Map<string, Pose>;
  stopped: readonly Stop[];
  /** angles counted through whole turns, radians, of the mates whose limits are wider than one */
  turns: ReadonlyMap<string, { [key: string]: number }>;
}

/** How far a driven value goes in one solve: a linkage keeps the way it is closed, a gear does not skip a tooth. */
const STEP_DEG = 10;
/** how near to where a value is stopped is near enough, in steps: a thousandth of a degree */
const NEAR = 1e-4;
/** how finely the tracks are looked at for the moments to stop and solve at, seconds */
const LOOK = 1 / 60;

interface Drive { mate: string; key: string; value: number }
type Drives = Map<string, Drive>;
/** the angles counted through whole turns, radians: mate → value → where it stands (model/problem.ts `_turns`) */
type Turns = Map<string, { [key: string]: number }>;
interface State { held: Drives; bodies: readonly SolverBody[]; turns: Turns }
interface Step extends State { t: number; frame: MotionFrame; wanted: Drives; stopped: Stop[] }

export class MotionRun {
  readonly duration: number;
  private readonly problem: Problem;
  private readonly reach: number;
  private readonly stepMm: number;
  private readonly mates = new Map<string, SolverMate>();
  private readonly steps: Step[] = [];
  /** the tracks have been looked at up to here for the next step */
  private looked = 0;
  /** the times of the study's keys, in order: a step ends at each, so what was set is what is solved */
  private readonly keyTimes: number[];

  /** `without`: mates and relations that do not hold where the assembly stands (a conflict): it is played as it is shown, without them. */
  constructor(readonly study: MotionItem, problem: Problem, private readonly kinds: readonly TrackDefinition[], private readonly ctx: TrackContext, without: ReadonlySet<string> = new Set()) {
    this.problem = without.size ? { ...problem, mates: problem.mates.filter((m) => !without.has(m.id)), relations: problem.relations.filter((r) => !without.has(r.id) && !without.has(r.a.mate) && !without.has(r.b.mate)) } : problem;
    this.duration = durationOf(study);
    this.reach = reachOf(problem.mates);
    this.stepMm = Math.max(0.5, Math.min(25, this.reach / 10));
    for (const m of this.problem.mates) if (!isPatternMate(m.id)) this.mates.set(m.id, m);
    this.keyTimes = Array.from(new Set(tracksOf(study).filter((x) => !x.track.off).flatMap((x) => keysOf(x.track).map((k) => k.key.t)))).sort((a, b) => a - b);
  }

  /** Where everything stands `t` seconds in (0 … the study's length). */
  at(t: number): MotionMoment {
    const time = Math.max(0, Math.min(this.duration, t));
    this.walk(time);
    let from = this.steps[0];
    for (let i = this.steps.length - 1; i >= 0; i--) if (this.steps[i].t <= time) { from = this.steps[i]; break; }
    const frame = from.t === time ? from.frame : this.frame(time), wanted = from.t === time ? from.wanted : this.wants(frame);
    const step = from.t === time || same(wanted, from.wanted) ? from : this.go(from, wanted, frame, time);
    return { t: time, frame, poses: new Map(step.bodies.map((b) => [b.id, b.pose])), stopped: step.stopped, turns: step.turns };
  }

  /** Every mate's values at a moment of this run: millimetres, and degrees counted through whole turns where a track or the mate's limits do. */
  values(moment: MotionMoment): Map<string, { [key: string]: number }> {
    const out = new Map<string, { [key: string]: number }>();
    const stopped = new Map(moment.stopped.map((s) => [driveKey(s.mate, s.key), s.reached]));
    for (const [id, m] of this.mates) {
      const pa = moment.poses.get(m.a.body), pb = moment.poses.get(m.b.body), values = m.solve.values;
      if (!pa || !pb || !values || !values.length) continue;
      const a = frameInWorld(pa, m.a.frame), b = frameInWorld(pb, m.b.frame), v: { [key: string]: number } = {};
      for (const x of values) {
        const raw = x.measure(a, b), k = driveKey(id, x.key), held = stopped.get(k) ?? moment.frame.drives.get(k)?.value, near = held === undefined ? moment.turns.get(id)?.[x.key] : held * RAD;
        v[x.key] = x.unit === "deg" ? (near === undefined ? raw : unwrapped(raw, near)) / RAD : raw;
      }
      out.set(id, v);
    }
    return out;
  }

  /** The moments the run stopped to solve at, up to `t`: what a clash check looks at, besides the ones in between. */
  times(t = this.duration): number[] { this.walk(t); return this.steps.filter((s) => s.t <= t).map((s) => s.t); }

  /** The stretches of the study in which a value could not go where it was wanted, up to `t`. */
  stops(t = this.duration): (Stop & { from: number; to: number })[] {
    this.walk(t);
    const out: (Stop & { from: number; to: number })[] = [], open = new Map<string, Stop & { from: number; to: number }>();
    for (const s of this.steps) {
      if (s.t > t) break;
      const now = new Set<string>();
      for (const x of s.stopped) {
        const k = driveKey(x.mate, x.key), have = open.get(k);
        now.add(k);
        if (have) { have.to = s.t; have.wanted = x.wanted; have.reached = x.reached; } else { const o = { ...x, from: s.t, to: s.t }; open.set(k, o); out.push(o); }
      }
      for (const k of Array.from(open.keys())) if (!now.has(k)) open.delete(k);
    }
    return out;
  }

  // -------------------------------------------------------------- the walk

  private frame(t: number): MotionFrame { return frameAt(this.study, t, this.kinds, this.ctx); }
  /** The values a frame wants held, of the mates that are there. */
  private wants(frame: MotionFrame): Drives {
    const out: Drives = new Map();
    for (const [k, d] of frame.drives) if (this.mates.get(d.mate)?.solve.values?.some((v) => v.key === d.key) && Number.isFinite(d.value)) out.set(k, d);
    return out;
  }
  private unit(d: Drive): "deg" | "mm" { return this.mates.get(d.mate)!.solve.values!.find((v) => v.key === d.key)!.unit; }
  /** how many steps it is from one set of values to another */
  private apart(a: Drives, b: Drives): number {
    let n = 0;
    for (const [k, d] of b) { const was = a.get(k); if (was) n = Math.max(n, Math.abs(d.value - was.value) / (this.unit(d) === "deg" ? STEP_DEG : this.stepMm)); }
    return n;
  }

  /** Go through the study up to `t`, keeping a step at every key and wherever a value has gone far enough since the last. */
  private walk(t: number): void {
    if (!this.steps.length) this.steps.push(this.first());
    let last = this.steps[this.steps.length - 1];
    while (this.looked < t) {
      const look = (Math.floor(this.looked / LOOK + 1e-6) + 1) * LOOK, key = this.keyTimes.find((k) => k > this.looked + 1e-9);
      const next = key !== undefined && key <= look + 1e-9 ? key : look;
      if (next > t) break;
      this.looked = next;
      const frame = this.frame(next), wanted = this.wants(frame), far = this.apart(last.wanted, wanted);
      if (far < 1 - 1e-9 && !(far > 0 && next === key)) continue;
      last = this.go(last, wanted, frame, next);
      this.steps.push(last);
    }
  }

  /** The start: from where the assembly stands to the values the study begins with, the short way round. */
  private first(): Step {
    const frame = this.frame(0), wanted = this.wants(frame), held: Drives = new Map(), turns: Turns = new Map();
    const bodies = this.problem.bodies, at = new Map(bodies.map((b) => [b.id, b.pose]));
    for (const m of this.mates.values()) { const base = m.params._turns; if (base && typeof base === "object") turns.set(m.id, { ...(base as { [key: string]: number }) }); }
    for (const [k, d] of wanted) {
      const m = this.mates.get(d.mate)!, v = m.solve.values!.find((x) => x.key === d.key)!, pa = at.get(m.a.body), pb = at.get(m.b.body);
      const raw = pa && pb ? v.measure(frameInWorld(pa, m.a.frame), frameInWorld(pb, m.b.frame)) : 0;
      const now = v.unit === "deg" ? d.value - wrapAngle(d.value * RAD - raw) / RAD : raw;
      held.set(k, { ...d, value: now });
      const base = turns.get(m.id);
      if (base && v.key in base) base[v.key] = now * RAD;
    }
    return this.go({ t: 0, frame, wanted: held, held, bodies, turns, stopped: [] }, wanted, frame, 0);
  }

  /** From one step to the values wanted at `t`: in as many solves as it takes, and as far as the mates let each go. */
  private go(from: Step, wanted: Drives, frame: MotionFrame, t: number): Step {
    const inside: Drives = new Map(), own: Stop[] = [];
    // no further than each mate's own limits
    for (const [k, d] of wanted) { const v = this.within(d); inside.set(k, v === d.value ? d : { ...d, value: v }); if (Math.abs(v - d.value) > 1e-6) own.push({ mate: d.mate, key: d.key, wanted: d.value, reached: v, by: [d.mate] }); }
    // what was stopped and is wanted still further stays where it is while the others go on
    const still = new Map<string, Stop>(), target: Drives = new Map(inside);
    for (const s of from.stopped) {
      const k = driveKey(s.mate, s.key), d = inside.get(k), held = from.held.get(k);
      if (!d || !held || (s.by.length === 1 && s.by[0] === s.mate)) continue;
      if ((d.value - held.value) * (s.wanted - s.reached) > 0) { still.set(k, { ...s, wanted: d.value }); target.set(k, held); }
    }
    let here: State = { held: from.held, bodies: from.bodies, turns: from.turns };
    const moved = !same(target, from.held), stopped: Stop[] = [];
    if (moved) {
      const n = Math.max(1, Math.ceil(this.apart(from.held, target) - 1e-9));
      for (let i = 1; i <= n; i++) {
        const goal = i === n ? target : between(from.held, target, i / n), next = this.solve(here, goal);
        if (next) { here = next; continue; }
        // not all of them can be had: together as far as they go, then each in turn
        here = this.halve(here, goal);
        for (const [k, d] of target) if (!still.has(k)) { const r = this.push(here, k, d); here = r.state; if (r.stop) stopped.push(r.stop); }
        break;
      }
    }
    for (const [k, s] of still) {
      // has it come free?  A small way on tells; if it has, on as far as it goes
      const d = inside.get(k)!, held = here.held.get(k)!, a = (this.unit(d) === "deg" ? STEP_DEG : this.stepMm) / 100, way = d.value - held.value;
      const free = moved ? this.solve(here, new Map(here.held).set(k, { ...d, value: held.value + Math.sign(way) * Math.min(a, Math.abs(way)) })) : null;
      if (!free) { stopped.push({ ...s, reached: held.value }); continue; }
      const r = this.push(free, k, d); here = r.state; if (r.stop) stopped.push(r.stop);
    }
    return { t, frame, wanted, ...here, stopped: [...stopped, ...own.filter((o) => !stopped.some((x) => x.mate === o.mate && x.key === o.key))] };
  }

  /** One solve: the bodies with these values held, or null when the mates do not let them be. */
  private solve(from: State, held: Drives): State | null {
    const r = this.ask(from, held);
    if (!r.ok) return null;
    const turns: Turns = new Map();
    for (const [id, base] of from.turns) {
      const m = this.mates.get(id)!, a = frameInWorld(r.poses.get(m.a.body)!, m.a.frame), b = frameInWorld(r.poses.get(m.b.body)!, m.b.frame), next: { [key: string]: number } = {};
      for (const v of m.solve.values || []) if (v.key in base) next[v.key] = unwrapped(v.measure(a, b), (held.get(driveKey(id, v.key))?.value ?? base[v.key] / RAD) * RAD);
      turns.set(id, next);
    }
    return { held, bodies: from.bodies.map((b) => ({ ...b, pose: r.poses.get(b.id) || b.pose })), turns };
  }
  private ask(from: State, held: Drives, analyze = false): SolveResult {
    for (const [id, base] of from.turns) this.mates.get(id)!.params._turns = base;
    const drives = Array.from(held.values(), (d) => ({ mate: d.mate, key: d.key, value: this.unit(d) === "deg" ? d.value * RAD : d.value }));
    return solve(from.bodies, this.problem.mates, { drives, relations: this.problem.relations, reach: this.reach, analyze });
  }

  /** As far towards values that cannot be had as every one of them goes, all in step. */
  private halve(from: State, wanted: Drives): State {
    const start = from.held, size = this.apart(start, wanted);
    let here = from, good = 0, bad = 1;
    while ((bad - good) * size > NEAR) { const mid = (good + bad) / 2, next = this.solve(here, between(start, wanted, mid)); if (next) { good = mid; here = next; } else bad = mid; }
    return here;
  }
  /** One value towards where it is wanted, the others held: as far as it goes, and what stopped it. */
  private push(from: State, k: string, d: Drive): { state: State; stop?: Stop } {
    let here = from;
    const start = from.held.get(k)?.value ?? d.value, to = (f: number): Drives => new Map(from.held).set(k, { ...d, value: start + (d.value - start) * f });
    const n = Math.max(1, Math.ceil(this.apart(from.held, to(1)) - 1e-9));
    for (let i = 1; i <= n; i++) {
      const next = this.solve(here, to(i / n));
      if (next) { here = next; continue; }
      here = this.halve(here, to(i / n));
      return { state: here, stop: { mate: d.mate, key: d.key, wanted: d.value, reached: here.held.get(k)?.value ?? start, by: this.blamed(this.ask(here, to(i / n), true), d.mate) } };
    }
    return { state: here };
  }

  /** The mates a value cannot go on with: the ones the solver finds in conflict, and what a relation in conflict ties. */
  private blamed(r: SolveResult, mate: string): string[] {
    const by = new Set<string>();
    for (const [id, m] of r.mates) if (m.status === "conflict") for (const x of [id, ...(m.against || [])]) by.add(x);
    for (const [id, x] of r.relations) if (x.status === "conflict") { const rel = this.problem.relations.find((y) => y.id === id); if (rel) { by.add(rel.a.mate); by.add(rel.b.mate); } }
    return Array.from(by).filter((x) => x !== mate && !isPatternMate(x));
  }

  private within(d: Drive): number {
    const p = this.mates.get(d.mate)!.params;
    if (!p.limits) return d.value;
    let lo = typeof p[d.key + "Min"] === "number" ? (p[d.key + "Min"] as number) : -Infinity, hi = typeof p[d.key + "Max"] === "number" ? (p[d.key + "Max"] as number) : Infinity;
    if (lo > hi) [lo, hi] = [hi, lo];
    return Math.max(lo, Math.min(hi, d.value));
  }
}

function same(a: Drives, b: Drives): boolean {
  if (a.size !== b.size) return false;
  for (const [k, d] of a) { const x = b.get(k); if (!x || Math.abs(x.value - d.value) > 1e-12) return false; }
  return true;
}
function between(a: Drives, b: Drives, k: number): Drives {
  const out: Drives = new Map();
  for (const [id, d] of b) { const was = a.get(id); out.set(id, was ? { ...d, value: was.value + (d.value - was.value) * k } : d); }
  return out;
}
