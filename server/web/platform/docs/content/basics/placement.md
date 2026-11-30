---
title: Placing footprints
summary: Arrange the parts on the board so the routing is short and clean.
section: basics
order: 7
track: basics
keywords: [placement, place footprints, move, rotate, flip, align, layout, decoupling, connectors]
---
Good placement is most of a good board. Route nothing until the placement looks right.

## Moving parts

- Drag a footprint, or press [[M]] over it to move it.
- [[R]] rotates, [[F]] flips it to the other side of the board.
- Select several and right-click for **Align/Distribute**.
- **Place → Auto-Place Footprints** places selected or off-board footprints roughly.

![Two parts selected and the right-click menu](pcb-placement.webp)

## An order that works

1. **Connectors and fixed parts first**: USB, headers, buttons and mounting holes go where the enclosure needs them, on the edge, facing out.
2. **The main chips** next, turned so their pins face what they connect to.
3. **Each chip's helpers** around it: decoupling capacitors right next to the power pins they serve, crystals right next to the clock pins, resistors in line with their pins.
4. Watch the **ratsnest**: lines that cross a lot mean a part should turn or move.

> [!kicad]
> Junction's [autoplacer](/docs/design/autorouter) can do this for you and follows the same rules.
