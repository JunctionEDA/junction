---
title: Move board parts from the model
summary: Drag a connector in the 3D model, or line it up with the hole it plugs in through, and the board follows.
section: mech
order: 10
new: true
where: In a part studio or an assembly that shows a board, Move board part in the toolbar
keywords: [move, connector, board, pcb, footprint, line up, align, hole, wall, enclosure, light, led, mcad, ecad, follow, push back]
---
A connector has to meet the hole in the wall, and an LED has to sit under its light hole. You can see that in the model, so you can fix it there: **Move board part** moves a part of the board from the part studio or the assembly it stands in, and everybody who has the board open sees it move.

## Line a part up with a hole

![A USB connector lined up with the hole in the wall of its enclosure](cad-move-board-part.webp)

1. Click **Move board part** in the toolbar, then the part. Parts that something hides are in the list next to **Part**.
2. Click the hole in the wall, or its rim. The part goes in line with it and stays as far from the wall as it was.
3. Press [[Enter]] or ✓. The part is moved on the board.

Nothing changes on the board before that. [[Esc]] or ✗ leaves it as it was.

What you click says where the part goes:

| Click | The part goes |
|---|---|
| A hole or a pin that runs along the board, or its rim | in line with it |
| A wall, or a straight edge | in line with its middle, square to it |
| A hole over the board, such as a light hole in a lid | right under it |
| A corner, a point, a plane, reference geometry, a sketch line, circle or point | to it, or in line with it when it has a direction |

**In line with it** keeps the part's distance. **On it** puts it right at the middle. If the part is at an angle to the wall, a button turns it square.

**Point** is the point of the part that goes there: its middle, its anchor, or one of its pads.

## Move it by hand

![The same connector in the board editor, where it has just moved](cad-move-board-part-pcb.webp)

- Drag the part, its arrows (one direction) or its ring (turn). It stops at round places and angles. Hold [[Alt]] to move it freely.
- Type **X**, **Y** and **Angle**. They are the board editor's numbers, and take sums and units such as `106 + 1.5` or `3.2 in`.
- [[R]] turns it a quarter turn and [[F]] turns it over to the other side of the board. The arrow keys nudge it ([[Shift]] for smaller steps).

## What it tells you

- The dashed outline is where the part stands now.
- **It would overlap R1**, or **2 of its 4 pads would be off the board**: you can still move it, and see why it may not fit.
- **Tracks stay where they are**, as with Move in the board editor. The dialog says how many ends on its pads have to be routed again.
- A **locked** part says so, or that its group is locked. Tick **Move it anyway** to move it. It stays locked.

## Undo, and other people

Undo in the part studio or the assembly puts the part back on the board. If somebody has moved it since, it stays where they put it.

If somebody moves the part while your dialog is open, the dialog follows. You need the editor role on the project to move a part.

## With an AI assistant

`cad_move_board_part` does the same: it says where a part is, lines it up with a face, an edge, a point or a sketch curve, or puts it at a place on the board. `dry_run` says what would overlap before anything changes, and `undo_changes` takes it back. An assistant can also put a board in an assembly, with the `board` of an `insert` edit.
