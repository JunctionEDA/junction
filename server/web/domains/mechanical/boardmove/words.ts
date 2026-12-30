// words.ts — what Move board part says: how far a part goes, and what would be wrong with it there.  Pure
// (static/tests/board-part-move.test.js).
import { turn180, type MoveNotes, type PartPlace } from "../../pcb/exports/board-move";
import type { Pt } from "../../pcb/exports/board-geometry";
import { DEFAULT_UNITS, formatAngle, formatLength, type Units } from "../document/units";
import type { Aimed } from "./place";

const list = (xs: readonly string[], most = 4): string => {
  const shown = xs.length > most ? [...xs.slice(0, most - 1), `${xs.length - most + 1} more`] : xs;
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
};

/** "3.2 mm right and 1 mm up, turned 90°": from one place to another, the chosen point of the part having been at `was` and being at `now`.  As the board editor's sheet is seen. */
export function describeMove(from: PartPlace, to: PartPlace, was: Pt, now: Pt, u: Units = DEFAULT_UNITS): string {
  const out: string[] = [], dx = now[0] - was[0], dy = now[1] - was[1], way: string[] = [];
  const far = (v: number): boolean => Math.abs(v) >= 0.5e-3;
  if (far(dx)) way.push(`${formatLength(Math.abs(dx), u)} ${dx > 0 ? "right" : "left"}`);
  if (far(dy)) way.push(`${formatLength(Math.abs(dy), u)} ${dy > 0 ? "down" : "up"}`);
  if (way.length) out.push(way.join(" and "));
  if (from.side !== to.side) out.push(`turned over to the ${to.side}`);
  else { const t = turn180(to.rot - from.rot); if (Math.abs(t) > 1e-3) out.push(`turned ${formatAngle(Math.abs(t), u)}${Math.abs(t) > 179.99 ? "" : t > 0 ? " counter-clockwise" : " clockwise"}`); }
  return out.join(", ");
}

/** What would be wrong with a part at its new place, a sentence each (`there`: it stands there already). */
export function moveWarnings(n: MoveNotes | null, there = false): string[] {
  if (!n) return [];
  const out: string[] = [];
  if (n.overlaps.length) out.push(there ? `It overlaps ${list(n.overlaps)}.` : `It would overlap ${list(n.overlaps)}.`);
  if (n.offBoard) out.push(n.offBoard >= n.pads ? (there ? "It is off the board." : "It would be off the board.") : `${n.offBoard} of its ${n.pads} pads ${there ? (n.offBoard === 1 ? "is" : "are") : "would be"} off the board.`);
  return out;
}
/** The connections a move leaves behind. */
export const tracksNote = (n: number): string => (n ? `${n === 1 ? "One track end or via is" : `${n} track ends and vias are`} on its pads. ${n === 1 ? "It stays" : "They stay"} where ${n === 1 ? "it is" : "they are"}, so ${n === 1 ? "that connection needs" : "those connections need"} routing again.` : "");

/** What was picked, in words: "Round face of Lid", "Corner of Base", "Line of Sketch 2", "Top plane". */
export function describeAim(kind: "face" | "edge" | "vertex" | "plane" | "datum" | "sketch", g: Aimed, owner: string): string {
  if (kind === "plane" || kind === "datum") return owner;
  const of = owner ? ` of ${owner}` : "";
  if (kind === "sketch") return `${g.kind === "axis" ? "Circle" : g.kind === "edge" ? "Line" : "Point"}${of}`;
  if (kind === "vertex") return `Corner${of}`;
  if (kind === "edge") return `${g.kind === "axis" ? "Round edge" : g.kind === "edge" ? "Edge" : "Curve"}${of}`;
  return `${g.kind === "axis" ? "Round face" : g.kind === "face" ? "Flat face" : "Face"}${of}`;
}
