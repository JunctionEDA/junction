---
title: Enclosure from Board
summary: Get a two-part case that fits the board in one step: walls round the outline, standoffs at the mounting holes, openings for the connectors at the edge. Download it as STEP or STL.
section: design
order: 8
new: true
where: Tools → Enclosure from Board...
keywords: [enclosure, case, housing, box, 3d print, standoffs, mounting holes, connector openings, usb cutout, lid, step, stl, mechanical]
---
A board needs a case before it can go anywhere. **Enclosure from Board** makes one from the board itself, with no CAD work: a **base** the board sits in and a **lid** that closes over it.

## Make an enclosure

1. Open the board and choose **Tools → Enclosure from Board...**
2. The preview shows the case from above (the board in green, the walls in grey, standoffs in orange, openings in red) and a section through it with the split between base and lid.
3. Change any number on the left; the plan and preview follow at once.
4. Untick an opening in the list to leave the wall closed there.
5. Press **Download STEP** for a model for your CAD tool, or **Download STL** for a printer.

## What it fits

| | How it is decided |
|---|---|
| Walls | They follow the board outline (any shape, curves included) at **Gap to the board**, **Wall** thick, rounded at the corners. |
| Floor and lid top | **Floor and top** thick. |
| Room above the board | The tallest part on the front (from its 3D body, or its `Height` field) plus **Room above parts**. |
| Standoffs | One under every mounting hole: the holes of `MountingHole` footprints and the round holes drawn on Edge.Cuts. They are as high as the tallest part on the back plus **Room below parts**, and never lower than **Lowest standoff**. |
| Screws | Chosen to fit each hole (M2 in a 2.2 mm hole, M3 in a 3.2 mm hole...), or the size you pick. The standoff has a tap hole for a thread-forming screw. |
| Lid posts | With **Screw the lid through the board** on, the lid has a post over every hole with a clearance hole and a counterbore: one screw goes through the lid and the board into the standoff and holds all three. The summary gives the screw length that fits. |
| Lip | The inner half of the base's wall stands up into a rebate in the lid, so the halves line up. |
| Openings | The wall is opened in front of every connector or switch (`J`, `P`, `CN`, `X`, `USB`, `SW`...) within 1 mm of the board edge, and every part that reaches over it, with **Around each part** of clearance. An opening that crosses the split is cut half in the base and half in the lid. |
| Vents | Optional rows of slots in the lid, clear of the walls and the posts. |

The warnings under the summary say what to check: a board with no mounting holes, a hole too small for a screw, or no standard screw length that fits.

> [!tip]
> A part without a 3D model is measured from its courtyard and an estimated height. Give it a `Height` field (for example `11 mm`) when the room above it matters.

## The files

- **STEP:** one file with two named parts, *Base* and *Lid*, in the same frame as the board's own STEP export (File → Export → STEP), so the two line up when you open them together.
- **STL:** one file per part, laid out to print: the base on its floor, the lid turned over onto its top.

With **Mechanical CAD** turned on, **Open as Part Studio** adds the case to the project as a part studio in the `Enclosure` folder, where you can add features of your own (fillets, text, a logo) and export it like any other part.

## In the desktop app

The desktop board editor has the same **Tools → Enclosure from Board...** window, with **Export STEP...** and **Export STL...**. Both apps run one C++ planner, so a board gives the same case in either.

## For AI assistants

The `enclosure_from_board` tool returns the plan (size, standoffs, screws, openings, warnings) and, with `format` `step` or `stl`, a download of the case; `part_studio: true` adds it to the project. See [AI assistant tools](/docs/ai/mcp).

> [!note]
> The desktop app has this too, at Tools → Enclosure from Board..., running the same code as the browser.
