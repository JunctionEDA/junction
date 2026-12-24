---
title: Shove footprints while moving
summary: Move a footprint into a crowded spot and the parts in the way slide aside, the way the router shoves tracks.
section: design
order: 23
new: true
where: Edit > Shove Footprints While Moving (board editor)
keywords: [shove, push, footprint, placement, move, crowded, make room, courtyard, push and shove]
---

Making room for a part usually means moving its neighbours one by one. With shove on, you move the part and the neighbours make room for it.

1. Choose **Edit → Shove Footprints While Moving** to turn it on. The setting is kept for you.
2. Move or drag a footprint (or several) as usual. Footprints in the way slide aside while you move, so you see the result before you click.
3. Click to drop. The move and every push are one step, so one undo puts them all back. Escape puts everything back.

How a push works:

- Each footprint takes up its courtyard. A footprint without a courtyard uses its outline without text.
- A pushed footprint moves the shortest way out along X or Y, away from what pushed it. If that pushes into another footprint, that one moves too.
- Only footprints on the same side push each other. A part with through-hole pads takes up room on both sides.
- Locked footprints never move. If a push runs into one, the parts stay overlapping and Junction tells you which ones.
- Only footprints move. Their tracks stay where they are and the ratsnest follows, so reroute or drag the tracks afterwards.

Choose the menu entry again to turn shove off.

> [!tip]
> The assistant can shove too: `apply_changes` with `{op: "move", ref: "U3", x, y, shove: true}`.
