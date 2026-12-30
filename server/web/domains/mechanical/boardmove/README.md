# Moving a board part from the model

A part of a board that stands in a part studio (a Board feature) or in an assembly (a board instance) is put
somewhere else from there: dragged, turned, flipped, typed, or lined up with a hole, an edge, a face or a point of
the model. The board changes, once, when the person says OK; everybody who has it open sees it like any edit.

## The pieces

| File | What |
|---|---|
| `../../pcb/exports/board-move.ts` | The board's half, exported by the electronics domain: where a footprint is, the change that puts it somewhere else (`movePart`, by the exchange's own `applyProposals`, so a flip is KiCad's), locks, what it would overlap, the tracks on its pads, putting it back. |
| `../board/source.ts` `BoardSource.write` | Sends the change on the board's socket: applied here at once, kept on top of what arrives before the answer, sent again after a lost connection, taken back when refused. `readOnly()` says why it cannot. |
| `place.ts` | The geometry. Model to board and back, a part turned and turned over about a point of it, and what a pick means as a place on the board (`aimOf`). Pure. |
| `spots.ts`, `words.ts` | The points a part is placed by (its middle, its anchor, its pads); what is said. Pure. |
| `../kernel/ops/aimed.ts`, `../services/aim.ts` | What a picked face, edge, vertex, plane, reference geometry or sketch curve is: a point and a direction, measured by the kernel. |
| `session.ts` | One move: the part, where it is and where it is to go, the point it is placed by, what it is lined up with. No editor, no React. |
| `board.ts` `MovableBoard` | What a session needs of a board shown in a model. The part studio's are `boardLinkOf(studio).movable()`, the assembly's `boards.movable()`. |
| `MovePane.tsx`, `Handles.tsx`, `pointer.ts`, `keys.ts` | The dialog, the outline with its arrows and ring, the part under the pointer, the keys. The same for both editors. |
| `studio.ts`, `../tools/board-move.ts`, `../panels/board-move.tsx` | The part studio's side. |
| `../../assembly/tools/move-board-part.ts` | The assembly's. |
| `../mcp/board-move.ts` | `cad_move_board_part`: the same reading of a pick and the same change, without a pointer. |

## What a pick means

`aimedAt` gives a kind, a point and a direction; `aimOf` reads it on the board (`static/tests/board-part-aim.test.js`
runs it on the real kernel).

| Picked | Kind | On the board |
|---|---|---|
| a round hole, a pin, the rim of either, a countersink | `axis` | along the board: the part goes **in line** with it and keeps its distance. More than 45° out of the board's plane: **on** the point where the axis meets the face the part stands on |
| a flat face, a plane | `face` | in line with its middle, along its normal; a face that lies like the board is a point |
| a straight edge, a sketch line, an axis | `edge` | in line with its middle, square to it; an edge that goes through the board is a point |
| a corner, a point, anything else | `point` | on it |

A round edge has a point where it begins, and a round wall a line where it is sewn up. A click can land on them;
`meant` takes them for the rim and the wall they are part of.

## Rules

- **Nothing is written before OK.** The display draws the part at its new place (`BoardDisplay.tryPart`); the board
  is not touched. Cancel, another tool, or closing the tab leaves no trace.
- **One change, of one footprint.** Tracks stay (KiCad's Move, not its Drag); the dialog says how many ends are on
  its pads. A locked part, or one in a locked group, is moved only when the person says so, and stays locked.
- **The coordinates are the board editor's**: millimetres on the sheet, y down, angles counter-clockwise seen from
  the front, for the anchor or for the point that is chosen.
- **Undo is a step of the document it was made in**, although it changed another one (`OutsideStep`,
  `shared/itemdoc/sync.ts`). It puts the footprint back to the letter while nobody has touched it, puts back only
  its place when something else of it was edited, and leaves it alone when somebody has moved it since.
- **Another person's edit wins until a place is chosen here**, then this one does. A part that is deleted, or a
  board that is no longer shown, ends the move with a word.

## Limits

- One part at a time.
- From an assembly the part is lined up with what an instance shows: a face, an edge or a corner. Reference geometry
  and sketches are there in a part studio.
