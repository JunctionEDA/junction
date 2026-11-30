---
title: Smart guides
summary: Line parts up as you drag them, Figma style, by their pins and pads, edges, centres, courtyards and equal spacing.
section: design
order: 9
new: true
where: Any move or drag in the schematic and board editors; Preferences > Snapping > Smart Guides
keywords: [snap, align, guides, alignment, distribute, spacing, figma, pins, pads, courtyard]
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
| Equal spacing | Centred between two neighbours, or the same gap as the rest of the row | Same |

A cross marks each pin or pad that lines up. When a guide holds, the distance to the aligned neighbour is shown in a red label, and equal gaps are each measured so you can see they match.

The nearest guide wins. Pins only line up with pins and pads with pads, so dragging a resistor near a connector puts its pad in line with a connector pad rather than with the connector's outline.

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
- **Snap distance** is how close, in screen pixels, a part has to come before a guide catches it (6 px by default).

> [!note]
> KiCad's own **Alignment and equal spacing** snap inference option on the same page is separate and stays off by default.

## From Claude and scripts

Claude can line parts up through the MCP server's `apply_changes` tool:

- `align` takes `refs`, a `mode` and an optional `to` reference: `left`, `right`, `top`, `bottom`, `center_x`, `center_y`, `pins_x` or `pins_y` (put pins or pads in a column or row), and `distribute_x` or `distribute_y` (equal gaps between three or more parts).
- `snap` moves a part to `x`, `y` and lets it settle onto the nearest guide within `tolerance` millimetres (0.5 by default). `pins`, `edges`, `centers`, `courtyard` and `equal_spacing` turn each kind of guide on or off, the same as the settings above.

In a Python script the same two are `sch.align(["R1", "R2", "R3"], "pins_x")` and `board.snap("C3", (12, 8))`.
