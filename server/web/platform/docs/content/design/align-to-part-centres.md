---
title: Align vias and holes to part centres
summary: Move vias and mounting holes onto the centre of the part they sit under, in one step.
section: design
order: 11
new: true
where: Edit → Align Vias and Holes to Part Centres
keywords: [align, centre, center, via, mounting hole, thermal via, heatsink, part centre, easyeda]
---

A thermal via under a QFN's pad, a screw hole under a heatsink or a shield's mounting hole belongs exactly on the part's centre. **Edit → Align Vias and Holes to Part Centres** moves them there.

1. Select the vias and mounting holes (footprints whose pads are all holes, such as the `MountingHole` footprints).
2. To send them all to one part, select that part too.
3. Choose **Edit → Align Vias and Holes to Part Centres**.

Without a selected part, each via or hole goes to the centre of the part it sits over: the smallest part whose courtyard holds it. A part's centre is the middle of its pads, which for most packages is where the thermal pad is. Locked items, and items that are over no part, stay where they are; the message says how many. The move is one undo step.

## From the AI and scripts

The `align_centres` edit of the MCP tool `apply_changes` takes `ids` (vias) or `refs` (mounting holes), and `target` to send them to one part. `axis: "x"` or `"y"` moves along one axis only.

## In the desktop app

The desktop board editor has the same command under **Edit → Align Vias and Holes to Part Centres**; both run the same C++ code.

> [!note]
> The desktop app has this too, at Edit → Align Vias and Holes to Part Centres, running the same code as the browser.
