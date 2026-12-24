---
title: Smart guides
summary: Line parts up as you drag them, Figma style, by their pins and pads, edges, centres, courtyards and equal spacing.
section: design
order: 9
new: true
where: Any move or drag in the schematic and board editors; Preferences > Snapping > Smart Guides
keywords: [snap, align, guides, alignment, distribute, spacing, figma, pins, pads, courtyard, geometry, corners, resize, measure, redline]
---

While you drag a part, red guides appear when it lines up with the parts around it, and the part snaps there. It works in the schematic editor and the board editor, for one part or a whole selection.

![Smart guides lining up a footprint's pads with its neighbour's](smart-guides-pcb.webp)

## What lines up

| Guide | Schematic | Board |
| --- | --- | --- |
| Pins and pads | Pins line up with other symbols' pins and sheet pins, label and junction points | Pad centres line up with other footprints' pads and with vias |
| Edges | Symbol body (without its fields), sheets, labels, text and graphics | Footprint outline (without its texts), board graphics, the board outline |
| Centres | The middle of each box | The middle of each box and of the board outline |
| Courtyards | | Courtyard edges |
| Geometry | Corners and ends of lines, rectangles, polygons, arcs and curves, circle centres | Same, for board graphics |
| Midpoints | Centred between two pins or parts that stand in a row | Centred between two vias, pads or parts that stand in a row |
| Equal spacing | Centred between two neighbours, or the same gap as the rest of the row | Same |

A cross marks each pin or pad that lines up. When a guide holds, the distance to the aligned neighbour is shown in a red label, and equal gaps are each measured so you can see they match.

Each axis is decided on its own: the part can line up across with one thing and up and down with another. On each axis the nearest guide within reach wins, with an exact tie going to alignment first, then equal spacing, then a midpoint. Pins only line up with pins, pads with pads and corners with corners, and those pull twice as hard as an outline, so dragging a resistor near a connector puts its pad in line with a connector pad rather than with the connector's outline.

A midpoint is the middle of two pins, pads, vias or part centres that stand in a row (the same height for a left and right pair, the same column for a pair above and below), one on each side of the part. The guide runs from the middle of the pair to the part, and the two halves are measured.

A guide catches the part when it comes within 8 pixels on screen, so snapping feels the same at every zoom: zoomed in, it reaches a shorter distance on the board. Only the parts you can see guide the move.

## Texts

Dragging a field text, such as a symbol's reference or value or a footprint's texts, shows guides too. The text lines up with the edges and centres of the other texts and parts in view, and with the same gap they leave between them.

## Resizing and edit points

Dragging a corner, an end or a side handle of a line, rectangle, polygon, arc, sheet or zone shows the same guides. The handle lines up with any pin, pad, corner, edge or centre around it, and on a schematic it stays on the grid.

## Locked to one axis

When an arrow key has locked a move to one axis, the guides only work along that axis.

![Smart guides in the schematic editor](smart-guides-sch.webp)

## Moving without guides

Hold [[Shift]] while you drag to move without smart guides (and without snapping to other items' anchors, as in KiCad). Hold [[Ctrl]] to move off the grid; the guides still work then.

> [!kicad]
> Schematic pins always stay on the 1.27 mm connection grid. A guide that would put a pin off the grid, such as lining up the edge of a body that is not on the grid, is skipped and the next one is used. With the grid turned off ([[Ctrl]]) every guide is allowed.

## Settings

Each editor has its own settings in **Preferences > Snapping > Smart Guides**:

- **Show smart guides while moving** turns the feature on or off.
- **Pins** (schematic) or **Pad centres** (board), **Edges**, **Centres**, **Courtyards** (board) and **Equal spacing** choose what the guides line up to.
- **Distances** shows or hides the distance labels.
- **Geometry** lines up the corners and ends of graphics.
- **Midpoints** centres a part between two vias, pads, pins or parts in a row.
- **Snap distance** is how close, in screen pixels, a part has to come before a guide catches it (8 px by default).
- **Show all snap candidates (debug)** marks every box, centre, pin and corner the guides can snap to while you move.

> [!note]
> KiCad's own **Alignment and equal spacing** snap inference option on the same page is separate and stays off by default.

## Align and Distribute

Right-click a selection and open **Align** (schematic) or **Align/Distribute** (board), or find the commands under **Edit > Align and Distribute** and in [[Ctrl]]+[[K]]:

- **Align to Left, Horizontal Center, Right, Top, Vertical Center, Bottom** line the selection up with one of its items, as in KiCad.
- **Align Selection to Page** (schematic) or **to Board** (board) **Left, Middle, Right, Top, Center, Bottom** move the whole selection as one block to the page inside its margins or to the board outline. This works with a single item too.
- **Distribute** spaces three or more items evenly: with even gaps, by centres, or by their left, right, top or bottom edges.
- **Add Measurement Between Items** (board, two items selected) adds a dimension across the gap between them on the comments layer.

## From Claude and scripts

Claude can line parts up through the MCP server's `apply_changes` tool:

- `align` takes `refs`, a `mode` and an optional `to` reference: `left`, `right`, `top`, `bottom`, `center_x`, `center_y`, `pins_x` or `pins_y` (put pins or pads in a column or row), and `distribute_x` or `distribute_y` (equal gaps between three or more parts).
- `align` also takes `distribute_left`, `distribute_right`, `distribute_top`, `distribute_bottom`, `distribute_center_x` and `distribute_center_y`, and `group_left`, `group_right`, `group_top`, `group_bottom`, `group_center_x` and `group_center_y` to move the parts as one block onto `to`, the board outline or the page.
- `measure` (board) takes two `refs` and adds the measurement between them.
- `snap` moves a part to `x`, `y` and lets it settle onto the nearest guide within `tolerance` millimetres (0.5 by default). `pins`, `edges`, `centers`, `courtyard`, `geometry` and `equal_spacing` turn each kind of guide on or off, the same as the settings above.

In a Python script the same are `sch.align(["R1", "R2", "R3"], "pins_x")`, `board.snap("C3", (12, 8))` and `board.measure("J1", "U1")`.
