// board-move.ts — cad_move_board_part: a part of a circuit board put somewhere else from the 3D model it stands in,
// as an assistant asks for it.  It is Move board part (boardmove/) without the pointer: the same reading of what a
// picked hole, edge, face or point says about a place on the board (boardmove/place.ts), the same change to the
// board (pcb/exports/board-move.ts), the same warnings.
//
// Pure: mcp/host.ts finds the boards that stand in the model and measures what the part is lined up with, hands
// both in here, and writes the change the plan holds (static/tests/board-part-move.test.js).
import type { BoardChange, BoardDoc, BoardItem, Pt } from "../../pcb/exports/board-geometry";
import {
  copyOfPart, flippedSpot, isPart, lockText, moveNotes, movePart, onBoard, partLock, partMiddle, partName, placeOf, samePlace, tracksOn, type PartPlace,
} from "../../pcb/exports/board-move";
import type { JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { BoardWrite } from "../board/source";
import { aimMode, aimOf, aimed, faceHeight, isSquareTo, spotAt, squareTo, toModel, turnedOver, turnedTo, type Aim, type Aimed, type BoardPose } from "../boardmove/place";
import { spotNamed, spotsOf } from "../boardmove/spots";
import { describeMove, moveWarnings } from "../boardmove/words";

/** A board that stands in a model: a Board feature of a part studio, a board instance of an assembly. */
export interface StandingBoard {
  /** the Board feature's id, or the instance's, and what it is called there */
  key: string; name: string;
  docId: string; /** the board document's path in the project */ path: string;
  pose: BoardPose;
  doc(): BoardDoc;
  readOnly(): string;
  write(changes: BoardChange[]): Promise<BoardWrite>;
}
/** What the part is lined up with, measured: in the space the boards stand in. */
export interface Target { label: string; geometry: Aimed }

export interface BoardMovePlan {
  board: StandingBoard; id: string; name: string;
  from: PartPlace; to: PartPlace;
  /** null when nothing was asked, or the part stands there already */
  change: BoardChange | null;
  /** the footprint as it is, and as the change writes it (null with the change) */
  before: SNode; after: SNode | null;
  /** the reply */
  said: JsonObject;
  /** "Move J1 on main.kicad_pcb", and what was done to it in words */
  title: string; edits: string[];
}

/** A call that cannot be done, with what to do instead. */
export class MoveError extends Error { constructor(message: string) { super(message); this.name = "MoveError"; } }

const r4 = (v: number): number => { const x = Math.round(v * 1e4) / 1e4; return x === 0 ? 0 : x; };
const placeJson = (p: PartPlace): JsonObject => ({ x: r4(p.x), y: r4(p.y), angle: r4(p.rot), side: p.side });
const some = (list: string[], most: number): string => (list.length > most ? `${list.slice(0, most).join(", ")} and ${list.length - most} more` : list.join(", "));
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const baseName = (p: string): string => p.split("/").pop() || p;

/** The boards a word names: what they are called in the model, or the board document. */
function boardsNamed(boards: readonly StandingBoard[], word: unknown): StandingBoard[] {
  if (word === undefined || word === null || word === "") return boards.slice();
  const w = String(word).trim().toLowerCase(), stem = (p: string): string => baseName(p).replace(/\.kicad_pcb$/i, "").toLowerCase();
  for (const is of [(b: StandingBoard) => b.key === word || b.name.toLowerCase() === w, (b: StandingBoard) => b.docId === word || b.path.toLowerCase() === w, (b: StandingBoard) => baseName(b.path).toLowerCase() === w || stem(b.path) === stem(w)]) {
    const hit = boards.filter(is);
    if (hit.length) return hit;
  }
  throw new MoveError(`There is no board "${word}" in this model. There ${boards.length === 1 ? "is" : "are"}: ${boards.map((b) => `${b.name} (${b.path})`).join(", ")}.`);
}

/** The part a call names, and the board it is on. */
function partNamed(boards: readonly StandingBoard[], word: unknown, needsPose: boolean): { board: StandingBoard; item: BoardItem } {
  const listed = (b: StandingBoard): string[] => Array.from(b.doc().items.values()).filter(isPart).map(partName).sort((x, y) => x.localeCompare(y, "en", { numeric: true }));
  if (typeof word !== "string" || !word.trim()) throw new MoveError(`part is the part's reference on the board ("J1"). On ${boards[0].name}: ${some(listed(boards[0]), 40)}.`);
  const w = word.trim().toLowerCase();
  const hits = boards.flatMap((board) => Array.from(board.doc().items.values()).filter((i) => isPart(i) && (i.id === word || (i.ref || "").toLowerCase() === w)).map((item) => ({ board, item })));
  if (!hits.length) throw new MoveError(`There is no part "${word}" on ${boards.map((b) => b.name).join(" or ")}. ${boards.length === 1 ? "Its parts are" : `The parts of ${boards[0].name} are`}: ${some(listed(boards[0]), 40)}.`);
  const items = new Set(hits.map((h) => `${h.board.docId}/${h.item.id}`));
  if (items.size > 1) {
    const docs = new Set(hits.map((h) => h.board.docId));
    throw new MoveError(docs.size > 1 ? `${word} is on more than one board here: say which (board): ${Array.from(new Set(hits.map((h) => h.board.name))).join(", ")}.` : `${items.size} parts of ${hits[0].board.name} are called ${word}. Name one by its id: ${hits.map((h) => h.item.id).join(", ")}.`);
  }
  // one board standing in the model twice: it matters which only when the part is lined up with the model
  if (hits.length > 1 && needsPose) throw new MoveError(`${hits[0].board.path} stands here ${hits.length} times. Say which one is lined up (board): ${hits.map((h) => h.board.name).join(", ")}.`);
  return hits[0];
}

/**
 * What a call does to the part.  With no place asked for it only says where the part is.  Throws a MoveError that
 * says what to do instead.
 */
export function planBoardMove(boards: readonly StandingBoard[], ask: JsonObject, target: Target | null, o: { /** the model's space in words */ space: string }): BoardMovePlan {
  if (!boards.length) throw new MoveError("No circuit board stands in this model. In a part studio add one: cad_edit_features { op: \"add\", type: \"board-reference\", params: { board: \"<the board's path>\", plane: \"top\" } }; in an assembly: cad_edit_assembly { op: \"insert\", board: \"<the board's path>\" }.");
  const { board, item } = partNamed(boardsNamed(boards, ask.board), ask.part, !!target), doc = board.doc(), name = partName(item), from = placeOf(item);

  const xy = ask.x !== undefined || ask.y !== undefined;
  for (const k of ["x", "y", "angle", "distance"]) if (ask[k] !== undefined && !isNum(ask[k])) throw new MoveError(`${k} is a number.`);
  if (xy && target) throw new MoveError("Give to (what of the model it lines up with) or x and y (a place on the board), not both.");
  if (ask.side !== undefined && ask.side !== "front" && ask.side !== "back") throw new MoveError('side is "front" or "back".');
  if (ask.mode !== undefined && ask.mode !== "line" && ask.mode !== "on") throw new MoveError('mode is "line" (in line with it) or "on" (right on it).');
  if ((ask.mode !== undefined || ask.distance !== undefined || ask.square === true) && !target) throw new MoveError("mode, distance and square are about what the part lines up with: give it as to.");
  if (ask.square === true && ask.angle !== undefined) throw new MoveError("Give angle or square, not both.");

  // the point of the part that is placed
  const by = ask.by === undefined || ask.by === null || ask.by === "" ? (target ? "middle" : "anchor") : String(ask.by);
  const spot0 = spotNamed(item, by);
  if (!spot0) throw new MoveError(`${name} has no "${by}". by is "middle", "anchor" or one of its pads: ${some(spotsOf(item).slice(2).map((s) => s.label.toLowerCase()), 30) || "it has none"}.`);
  let spot: Pt = spot0.at, to: PartPlace = from;

  if (ask.side !== undefined && ask.side !== from.side) { const t = turnedOver(to, spot); to = t.place; spot = t.spot; }
  if (isNum(ask.angle)) to = turnedTo(to, spot, ask.angle);
  let aim: Aim | null = null, mode: "line" | "on" = "on";
  if (target) {
    aim = aimOf(board.pose, to.side, target.geometry);
    mode = (ask.mode as "line" | "on" | undefined) || aimMode(aim);
    if (mode === "line" && !aim.line) throw new MoveError(`${target.label} has no direction along the board, so nothing can be in line with it: leave mode out, and the part goes right on it.`);
    if (ask.distance !== undefined && mode !== "line") throw new MoveError(`distance is measured along what the part is in line with, and ${target.label} is a place it stands on.`);
    if (ask.square === true) {
      if (!aim.line) throw new MoveError(`${target.label} has no direction along the board, so the part cannot be turned square to it: give angle.`);
      to = turnedTo(to, spot, squareTo(to.rot, aim.line));
    }
    const now = onBoard(to, spot);
    let at = aimed(aim, mode, now);
    if (isNum(ask.distance) && aim.line) {
      const k = (now[0] - aim.at[0]) * aim.line[0] + (now[1] - aim.at[1]) * aim.line[1], d = ask.distance * (k < 0 ? -1 : 1);
      at = [aim.at[0] + aim.line[0] * d, aim.at[1] + aim.line[1] * d];
    }
    to = spotAt(to, spot, at);
  } else if (xy) {
    const now = onBoard(to, spot);
    to = spotAt(to, spot, [isNum(ask.x) ? ask.x : now[0], isNum(ask.y) ? ask.y : now[1]]);
  }

  const asked = !!target || xy || isNum(ask.angle) || ask.side !== undefined, still = samePlace(from, to);
  const change = asked && !still ? movePart(doc, item.id, to, { anyway: ask.anyway === true }) : null;
  const lock = partLock(doc, item.id);
  if (change && !change.change) {
    if (lock && ask.anyway !== true) throw new MoveError(`${lockText(item, lock)} Nothing was moved. anyway: true moves it all the same (it stays locked): ask the person first, somebody fixed it there on purpose.`);
    throw new MoveError(change.why || `${name} could not be moved.`);
  }
  if (still) to = from;
  const middle = partMiddle(item), mid = onBoard(to, from.side === to.side ? middle : flippedSpot(middle));
  const words = describeMove(from, to, onBoard(from, spot0.at), onBoard(to, spot));
  const tracks = change ? tracksOn(doc, item.id) : 0;
  const warnings = change ? moveWarnings(moveNotes(doc, item.id, to), ask.dry_run !== true) : [];
  if (tracks) warnings.push(`${tracks === 1 ? "One track end or via" : `${tracks} track ends and vias`} on its pads ${tracks === 1 ? "stays" : "stay"} where ${tracks === 1 ? "it was" : "they were"}: ${tracks === 1 ? "that connection has" : "those connections have"} to be routed again.`);
  const said: JsonObject = {
    board: board.path, ...(boards.length > 1 ? { stands_as: board.name } : {}), part: name,
    ...(change ? { moved: words, was: placeJson(from) } : {}),
    at: placeJson(to), middle: [r4(mid[0]), r4(mid[1])],
    middle_in_model: toModel(board.pose, mid, faceHeight(board.pose, to.side)).map(r4),
    ...(lock ? { locked: true } : {}),
    ...(target && aim ? {
      lined_up_with: target.label, mode,
      ...(mode === "line" && aim.line ? { distance: r4(Math.abs((onBoard(to, spot)[0] - aim.at[0]) * aim.line[0] + (onBoard(to, spot)[1] - aim.at[1]) * aim.line[1])), ...(isSquareTo(to.rot, aim.line) ? {} : { note_angle: "It is not square to it; square: true turns it." }) } : {}),
    } : {}),
    warnings: warnings.length ? warnings : (undefined as never),
    units: `x, y, middle: mm on the board's sheet (y down), angle: degrees counter-clockwise from the front, as in the board editor; middle_in_model: mm in ${o.space}`,
    ...(asked && still ? { note: "It stands there already: nothing was changed." } : {}),
  };
  return { board, id: item.id, name, from, to, change: change ? change.change : null, before: copyOfPart(item), after: change ? change.node : null, said, title: `Move ${name} on ${baseName(board.path)}`, edits: [`${name}: ${words}`] };
}
