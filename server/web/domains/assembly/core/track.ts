// track.ts — the track contract: what one file under tracks/ exports.
//
// A motion study (document/motion.ts) is made of tracks, and each track is of a KIND: a mate's value, an exploded
// view coming apart, parts fading, the camera.  One kind is one file with a default export, found by folder
// (generated/tracks.ts, written by scripts/gen-cad-registry.mjs); the timeline, the player, the film and the
// assistant's edits know only this contract.
//
// The player works out each track's value at the time shown (its keys, their easing, the kind's `blend`) and hands
// it to `at`, which writes it into the FRAME: what the assembly is to look like at that moment.  The frame starts
// empty; what no track says is as the document has it.  Then, in this order:
//
//   drives    the mates are solved with these values held, every other mate and relation holding too
//   explode   the exploded view is applied to where they stand
//   moves     instances displaced for show, after everything else
//   opacity   how solid each instance is drawn
//   camera    where it is looked at from
//
// A kind's file runs without a page too (the assistant's host, the node tests): it imports no viewport and no
// React.  Only `capture` sees the editor, by its type.
import type { ItemDoc, Json, JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { RenderCamera } from "../../../shared/render/turntable";
import type { MotionItem, MotionTrack, NewTrack } from "../document/motion";
import type { Pose } from "../solver/math";
import type { AssemblyEditor } from "../ui/assembly";

/** What the assembly is to look like at one moment of a study. */
export interface MotionFrame {
  /** seconds from the start */
  t: number;
  /** mate values held in this frame, by `driveKey(mate, key)`: degrees or millimetres */
  drives: Map<string, { mate: string; key: string; value: number }>;
  /** a saved exploded view, and how many of its steps are done (2.5: two and half of the third; 0 … 1 for one without steps) */
  explode?: { id: string; upTo: number };
  /** instances displaced from where the mates and the exploded view put them: `p` and `q` in assembly space, about the instance's own middle */
  moves: Map<string, Pose>;
  /** how solid an instance is drawn, 0 … 1; 0 is not drawn at all */
  opacity: Map<string, number>;
  camera?: RenderCamera;
}
export const emptyFrame = (t = 0): MotionFrame => ({ t, drives: new Map(), moves: new Map(), opacity: new Map() });
export const driveKey = (mate: string, key: string): string => `${mate}\n${key}`;

/** A mate as a track sees it: one of the assembly's own, or one inside a flexible sub-assembly ("<instance>/<mate>"). */
export interface TrackMate { id: string; name: string; mateType: string; params: JsonObject; suppressed?: boolean }
/** What a kind may ask about the assembly.  The editor and the assistant's host each make one (model/motion.ts `trackContext`). */
export interface TrackContext {
  doc: ItemDoc;
  /** every mate, the inner mates of flexible sub-assemblies included; a suppressed one moves nothing */
  mates(): readonly TrackMate[];
  /** a mate's values where the assembly stands now: degrees, millimetres */
  values(mate: string): { [key: string]: number } | undefined;
}

/** Something a track could be made of now: a line of "Add track". */
export interface TrackOffer extends NewTrack { label: string; /** offers with the same group stand together under it */ group?: string }

/** How a person types a key's value, when it is a number: its unit and what it can be. */
export interface TrackInput { unit?: "deg" | "mm" | "%"; min?: number; max?: number; step?: number; /** what is typed is the value times this (100 for a percentage of 0 … 1) */ scale?: number }

export interface TrackDefinition<V extends Json = Json> {
  /** Stable id, stored in documents as a track's `kind`.  Never rename one that has shipped. */
  kind: string;
  title: string;
  /** one line on what it does: the tooltip of "Add track" */
  hint?: string;
  /** inline SVG markup for a 24×24 stroke glyph, drawn as the part studio's are (mechanical ui/Glyph.tsx) */
  icon: string;
  /** lower first in "Add track"; ties in title order */
  order?: number;
  /** The tracks of this kind the assembly could have, less the ones the study has: each with the keys it starts with. */
  offers(ctx: TrackContext, study: MotionItem): TrackOffer[];
  /** What the track's row in the timeline is called ("Hinge: angle"); "" when what it moves is no longer there. */
  label(track: MotionTrack, ctx: TrackContext): string;
  /** A value in words for its key's tooltip and for the assistant ("90°", "3 of 5 steps"). */
  describe(value: V, track: MotionTrack, ctx: TrackContext): string;
  /** The value `k` of the way from one to the other (easing is already in `k`).  Absent: numbers, straight. */
  blend?(a: V, b: V, k: number, track: MotionTrack): V;
  /** Write what the track says into the frame.  Pure: nothing of the assembly changes here. */
  at(value: V, track: MotionTrack, frame: MotionFrame, ctx: TrackContext): void;
  /** The value of what is on screen now, for "Add key"; null when there is none.  Absent: the value at that time, to be typed. */
  capture?(assembly: AssemblyEditor, track: MotionTrack): V | null;
  /** How its value is typed; null (or absent) for a value that is only captured. */
  input?(track: MotionTrack, ctx: TrackContext): TrackInput | null;
  /** What the assistant gave as a value, as it is stored; a string says what is wrong with it.  Absent: a number. */
  read?(value: unknown, track: MotionTrack, ctx: TrackContext): { value: V } | string;
}

export function defineTrack<V extends Json>(def: TrackDefinition<V>): TrackDefinition { return def as unknown as TrackDefinition; }
