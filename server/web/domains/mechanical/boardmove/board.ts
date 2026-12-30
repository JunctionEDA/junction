// board.ts — a board shown in a model, as Move board part (session.ts) needs it: read, drawn, and written.
//
// The part studio has one per Board feature (board/link.ts `movable`), the assembly one per board instance
// (assembly/viewport/boards.ts `movable`).  Two of them can show the same board document: a part moved in one
// moves in both.
import type { BoardChange } from "../../pcb/exports/board-geometry";
import type { BoardDisplay } from "../board/display";
import type { BoardReader } from "../board/model";
import type { BoardWrite } from "../board/source";
import type { BoardPose } from "./place";

export interface MovableBoard {
  /** tells this showing of the board from another: the Board feature's id, or the instance's */
  readonly key: string;
  readonly docId: string;
  /** what it is called where it is shown ("Main board") */
  readonly name: string;
  readonly display: BoardDisplay;
  /** null until the board has been read */
  reader(): BoardReader | null;
  /** where it stands in the model; null while it is not drawn */
  pose(): BoardPose | null;
  /** "" when this person may change the board now; otherwise why not, in a sentence */
  readOnly(): string;
  /** change the board: applied here at once, resolved when the server has stored it (board/source.ts) */
  write(changes: BoardChange[]): Promise<BoardWrite>;
}
