// enclosure-follow.ts — an Enclosure from board feature follows its board.
//
// The feature (features/board-enclosure.ts) names a board and keeps the planner's options.  The plan is the board
// engine's (pcbnew/analysis/enclosure.cpp, analysis kind "enclosure"), which runs apart from the modelling worker
// and takes a moment, so it cannot be worked out inside the feature.  An `EnclosureFollower` sits beside the
// boards of a part studio (board/link.ts on its page, board/feed.ts everywhere else) and does it:
//
//   the board changed what a case depends on (outline, holes, a footprint)   touch(docId)
//   the features as they are about to be built                                filter(inputs)
//     a feature whose board and options have a fresh plan gets it: `bodies`, `bottom`, `top` replaced, and
//       `$follow: { state: "following", seq }`
//     one whose plan is still on its way is built from the plan before (or its stored recipe) and is asked for;
//       `changed(featureId)` is called when the answer differs, and the caller builds again
//     one that cannot be planned (no engine here, the board cannot be read, the planner refused) is built from the
//       last good recipe with `$follow: { state: "frozen", note }`: the feature says "Not following the board: …"
//
// The planner is a seam: in a browser it is the board engine in a worker of its own (enclosure-engine.ts); the
// assistant's host sets the engine of its own process (`setEnclosurePlanner`, pcb/mcp/host.ts); a test sets a
// function.  Where there is none every feature is frozen, which is the behaviour before any of this existed.
import type { JsonObject } from "../../../shared/itemdoc/itemdoc";
import { stableJson } from "../../../shared/itemdoc/itemdoc";
import type { FeatureInput } from "../kernel/protocol";
import { ENCLOSURE_FEATURE, enclosureOptions, fingerprint, type EnclosureBuiltFor, type EnclosureFollowState } from "./enclosure-plan";
import { browserEnclosurePlanner } from "./enclosure-engine";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** What the planner answers: the plan (enclosure.h EnclosurePlanJson, with its recipe), or why there is none. */
export interface EnclosurePlanAnswer { error?: string; bodies?: unknown[]; z?: { bottom: number; top: number }; warnings?: string[]; [key: string]: any }
/** Plan a case for a board given as .kicad_pcb text.  Null: there is no engine here.  It may throw. */
export type EnclosurePlanner = (board: { docId: string; text: string }, options: { [key: string]: any }) => Promise<EnclosurePlanAnswer | null>;

const NO_ENGINE = "the board engine is not available here";
let chosen: EnclosurePlanner | null | undefined;
/** Use this planner from now on (null: none).  The assistant's host and the tests call it. */
export function setEnclosurePlanner(planner: EnclosurePlanner | null): void { chosen = planner; }
/** The planner in use: the one set, else the browser's engine worker, else none. */
export function enclosurePlanner(): EnclosurePlanner | null {
  if (chosen === undefined) chosen = browserEnclosurePlanner();
  return chosen;
}

/** A board as the follower needs it: its text for the engine, and the number of its last change on the server. */
export interface FollowBoard { text(): string; seq: number; path?: string }
export interface FollowerOptions {
  /** the board as it is now, or null while it has not been read (or cannot be) */
  board(docId: string): FollowBoard | null;
  /** why a board that is not there cannot be read ("" while it is still loading) */
  why?(docId: string): string;
  /** a feature's plan arrived and differs from what it was last built from: build again */
  changed(featureId: string): void;
  /** an answer arrived, whatever it was (for a caller waiting to build once) */
  answered?(): void;
}

/** A plan that was good, as the feature takes it. */
export interface GoodPlan { bodies: unknown[]; bottom: number; top: number; warnings: string[]; json: string; builtFor: EnclosureBuiltFor }
interface Held { key: string; good: GoodPlan | null; error: string }

/** True for a feature this file plans: an enclosure that names a board and has not been told to stay as it is. */
export function followsBoard(f: { type?: string; featureType?: string; suppressed?: boolean; params: { [key: string]: any } }): boolean {
  return (f.type || f.featureType) === ENCLOSURE_FEATURE && typeof f.params.board === "string" && !!f.params.board && f.params.follow !== false;
}
const sentence = (s: string): string => s.trim().replace(/[.\s]+$/, "");

export class EnclosureFollower {
  /** per board: bumped by every change a plan depends on */
  private revs = new Map<string, number>();
  private held = new Map<string, Held>();
  /** per feature: the key of the plan that is on its way */
  private asking = new Map<string, string>();
  private wanted = new Map<string, FeatureInput>();
  private line: Promise<void> = Promise.resolve();
  private closed = false;
  /** plans asked of the engine since the start (for tests and the console) */
  asked = 0;

  constructor(private readonly opts: FollowerOptions) {}

  /** The boards the enclosure features of an input name. */
  static boards(inputs: readonly { type?: string; featureType?: string; params: { [key: string]: any } }[]): string[] {
    return Array.from(new Set(inputs.filter(followsBoard).map((f) => f.params.board as string)));
  }
  /** True while a plan is on its way. */
  get pending(): boolean { return this.asking.size > 0; }
  /** The last good plan of a feature, when it is the plan of the board as it is now. */
  planOf(featureId: string, params?: { [key: string]: any }): GoodPlan | null {
    const f = params ? { params } : this.wanted.get(featureId), h = this.held.get(featureId);
    return f && h && h.good && !h.error && h.key === this.keyOf(f) ? h.good : null;
  }

  /** The board changed something a case depends on: its outline, a hole or a footprint. */
  touch(docId: string): void { this.revs.set(docId, (this.revs.get(docId) || 0) + 1); }
  /** Look at the features of the last input again (after `touch`, or when a board has arrived). */
  refresh(): void { if (!this.closed) for (const f of this.wanted.values()) this.stateOf(f); }

  private keyOf(f: { params: { [key: string]: any } }): string {
    const docId = f.params.board as string;
    return `${docId}|${this.revs.get(docId) || 0}|${stableJson(enclosureOptions(f.params) as JsonObject)}`;
  }

  /** What a feature is built from now; asks for the plan when the one held is not the board's. */
  private stateOf(f: FeatureInput): { good: GoodPlan | null; follow: EnclosureFollowState } {
    const docId = f.params.board as string, had = this.held.get(f.id) || null;
    const planner = enclosurePlanner();
    if (!planner) return { good: had && had.good, follow: { state: "frozen", note: NO_ENGINE } };
    const board = this.opts.board(docId);
    if (!board) {
      const why = this.opts.why ? this.opts.why(docId) : "";
      return { good: had && had.good, follow: why ? { state: "frozen", note: sentence(why) } : { state: "planning" } };
    }
    const key = this.keyOf(f);
    if (had && had.key === key) {
      if (had.error) return { good: had.good, follow: { state: "frozen", note: had.error } };
      return { good: had.good, follow: { state: "following", seq: had.good!.builtFor.seq, ...(had.good!.warnings.length ? { warnings: had.good!.warnings } : {}) } };
    }
    if (this.asking.get(f.id) !== key) this.ask(f.id, key, docId, board, enclosureOptions(f.params), planner);
    return { good: had && had.good, follow: { state: "planning" } };
  }

  private ask(id: string, key: string, docId: string, board: FollowBoard, options: { [key: string]: any }, planner: EnclosurePlanner): void {
    this.asking.set(id, key);
    let text = "", seq = 0;
    try { text = board.text(); seq = board.seq; } catch (e) { text = ""; }
    this.line = this.line.then(async () => {
      if (this.closed || this.asking.get(id) !== key) return;   // a newer plan was asked for meanwhile
      let answer: EnclosurePlanAnswer | null = null, error = "";
      if (!text) error = "the board could not be written out for the engine";
      else {
        this.asked++;
        try { answer = await planner({ docId, text }, options); if (!answer) error = NO_ENGINE; }
        catch (e) { error = sentence(String((e as Error).message || e)) || NO_ENGINE; }
      }
      if (this.closed || this.asking.get(id) !== key) return;
      this.asking.delete(id);
      const had = this.held.get(id) || null;
      if (answer && answer.error) error = sentence(String(answer.error));
      else if (answer && (!Array.isArray(answer.bodies) || !answer.bodies.length || !answer.z)) error = "the plan came without its recipe";
      let now: Held;
      if (error) now = { key, good: had && had.good, error };
      else {
        const a = answer as EnclosurePlanAnswer, warnings = Array.isArray(a.warnings) ? a.warnings.map(String) : [];
        const json = stableJson({ bodies: a.bodies, bottom: a.z!.bottom, top: a.z!.top, warnings } as unknown as JsonObject);
        // the same plan again (the edit changed nothing the case is made of): keep the object, so nothing rebuilds
        const same = had && had.good && !had.error && had.good.json === json;
        now = { key, error: "", good: same ? had!.good : { bodies: a.bodies as unknown[], bottom: a.z!.bottom, top: a.z!.top, warnings, json,
          builtFor: { board: docId, ...(board.path ? { path: board.path } : {}), seq, fingerprint: fingerprint(text), at: new Date().toISOString() } } };
      }
      this.held.set(id, now);
      // the plan before under a new key: the feature was built from it all along, so nothing is built again
      const quiet = !!had && !had.error && !error && had.good === now.good;
      if (!quiet) this.opts.changed(id);
      if (this.opts.answered) this.opts.answered();
    });
  }

  /** The input filter: every enclosure that follows a board gets its plan as far as there is one. */
  filter = (inputs: FeatureInput[]): FeatureInput[] => {
    if (this.closed) return inputs;
    const wanted = new Map<string, FeatureInput>();
    for (const f of inputs) if (followsBoard(f) && !f.suppressed) wanted.set(f.id, f);
    this.wanted = wanted;
    for (const id of Array.from(this.held.keys())) if (!wanted.has(id)) { this.held.delete(id); this.asking.delete(id); }
    if (!wanted.size) return inputs;
    return inputs.map((f) => {
      if (!wanted.has(f.id)) return f;
      const { good, follow } = this.stateOf(f);
      // while a plan is on its way the feature is built from the plan before, as that plan's; with none yet, from
      // its stored recipe, saying nothing
      if (!good) return { ...f, params: { ...f.params, $follow: follow as unknown as JsonObject } };
      const state: EnclosureFollowState = follow.state === "planning" ? { state: "following", seq: good.builtFor.seq, ...(good.warnings.length ? { warnings: good.warnings } : {}) } : follow;
      return { ...f, params: { ...f.params, bodies: good.bodies as JsonObject[], bottom: good.bottom, top: good.top, $follow: state as unknown as JsonObject } };
    });
  };

  close(): void { this.closed = true; this.held.clear(); this.asking.clear(); this.wanted.clear(); }
}
