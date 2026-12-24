---
title: Packing a board tight
summary: How AI layouts come out as small as your own boards: the outline pulled in, the gaps between clusters closed, and a BGA's capacitors under its balls.
section: ai
order: 4
new: true
where: MCP tool run_python (board.pack, board.density, board.under_caps)
keywords: [pack, tight, compact, density, fill, board size, outline, shrink, empty space, bga, decoupling, back side, capacitors under bga, autoplace]
---
A layout with big empty areas between its parts is not finished, however clean its DRC is. Junction's Python harness measures how full a board is and packs it, so a board laid out by an AI assistant comes out as tight as one laid out by hand.

```python
board = project.board()
print(board.density())     # fill, empty board on each side, the largest empty square
board.pack()               # close the gaps between clusters, pull the outline in
board.under_caps("U1")     # a BGA's small capacitors on the back, under its balls
```

## What tight means

Measured on hand-laid boards: part courtyards cover 37 to 46 % of the board, ordinary parts sit 0.6 to 2 mm from the edge, and connectors stand on the edge, facing out.

- `board.density()` gives the fill (front and back added), the empty board between each side and the nearest part, the largest empty square and what to do about each.
- The review rule **size** warns when the fill is under 30 %, when a side has more than 2 mm of empty board that no connector holds, or when an empty square opens between the clusters.
- `board.design()` refuses a board under 25 % fill unless you accept it (`accept=["board.loose"]`), for a size set by a case.

## Packing

- `board.pack()` slides the clusters together, left then up. Parts within 1 mm of each other move as one, so a chip keeps its ring of capacitors and a BGA its capacitors underneath. A connector on an edge stays on that edge, fiducials keep their corners, and the outline comes in after the parts in whole millimetres. `gap=` sets the room left between clusters for tracks (2 mm) and `margin=` the room to the edge (1 mm). It never packs past 46 % fill, where routing runs out of room.
- `board.shrink()` pulls in only the outline, side by side, never past a connector on that side.
- `board.autoplace(fit=True)` and `board.design()` pull the outline in by default, and pack a hand floor plan given as `fixed=`. Pass `fit=False` when the board's size is fixed.

Pack before routing: moving parts would leave their tracks behind, so `pack()` refuses a board with copper unless you pass `unroute=True`.

## Capacitors under a BGA

A ball-grid chip's small decoupling capacitors (0201 and 0402) go on the back of the board, directly under its balls, each with its pads on a supply via and the ground via beside it, so they need no track. This is the one exception to keeping every part on the top side. `autoplace` and `design()` do it; before the fan-out the capacitors stand where the BGA fan-out will put its vias, and `board.under_caps("U1")` after `board.fanout("U1", kind="bga")` snaps them onto the real ones. Bulk capacitors stay on top beside the chip.
