---
title: Align to grid and off-grid items
summary: Put footprints, vias and tracks back on the grid, and find everything on the board that is off it.
section: design
order: 10
new: true
where: Right-click > Align/Distribute > Align to Grid; Inspect > Off-Grid Items...
keywords: [grid, off grid, align to grid, snap, find off-grid, altium, placement, tidy]
---

A board that was nudged, imported or placed with a different grid ends up with parts a fraction of a millimetre off. Junction can put a selection back on the grid, and list everything that is off it.

## Align to Grid

Select footprints, vias, tracks or graphics, right-click and choose **Align/Distribute > Align to Grid**. Each item moves to the nearest point of the current grid, counted from the grid origin (**Place > Grid Origin**):

| Item | How it moves |
| --- | --- |
| Footprints, vias, text, circles, arcs | The whole item moves, so its anchor lands on the grid |
| Tracks, lines, rectangles, polygons | Each point goes to its own nearest grid point, so two tracks that meet still meet |

Locked items stay where they are. The move is one undo step.

## Finding off-grid items

**Inspect > Off-Grid Items...** lists the footprints, vias and track ends that are not on the grid, with how far off they are. You can also include board graphics and text.

- Pick a row to show the item on the canvas. Hold [[Shift]] or [[Ctrl]] to pick more than one.
- **Fix Selected** and **Fix All** move the items onto the grid in one undo step.
- **Export...** saves the list as CSV.

A track end that sits on a pad or a via is not listed, because that is where it has to be even when the pad itself is off the grid. When a track end is fixed, every other track end at the same point moves with it, so the connection is kept.

The grid and the tolerance start at the editor's current grid and 0.001 mm. Change them in the dialog to check against another grid, such as 0.5 mm for placement while you route on 0.1 mm.

> [!note]
> Coming from Altium? This is its **Find Off-Grid** check and **Align to Grid** command.

## From the AI and scripts

The MCP tool `run_checks` with `off_grid: 0.5` lists what is off a 0.5 mm grid. The `align_to_grid` edit of `apply_changes` takes `grid` with `refs` to align, or `off_grid: true` to fix everything the check lists. In Python, use `board.align_to_grid(["U1", "J1"], grid=0.5)`.

## In the desktop app

The desktop board editor has **Inspect → Off-Grid Items...** and **Align to Grid** (in the **Edit** and **Inspect** menus), with the same rules as the browser: the finder lists the same items, and **Fix Selected**, **Fix All** and **Align to Grid** are each one undo step. The grid starts at the editor's current grid. Rows are marked on the board while the dialog is open; picking one selects the item and zooms to it.
