---
title: Printed electronics
summary: Check that every crossing of conductive inks on different layers has printed dielectric under it, and add the missing patches.
section: design
order: 41
new: true
where: Tools > Printed Electronics... (board editor)
keywords: [printed electronics, conductive ink, dielectric, crossover, flexible, film]
---

Printed electronics boards are made of conductive ink printed in layers on a film, with no core between them. Where two nets cross on different layers, a printed dielectric patch has to separate them, or they short.

## Turn it on

Open **Tools > Printed Electronics...** in the board editor and tick **This board is printed electronics**. Choose the layer that holds the dielectric (a user layer such as User.1) and the margin: how far the dielectric must reach past the wider trace on every side. **Save** stores the setting in the project.

![Tools → Printed Electronics](design-printed-electronics.webp)

## Check the crossings

The dialog lists every place where two different nets cross on different copper layers. Each row says whether a filled shape or zone on the dielectric layer covers it with the margin. Click a row to highlight the two traces.

Once the mode is on, the board's checks report any crossing without dielectric as an error (`dfa_crossover_dielectric` in `run_checks`).

## Add the patches

**Add Dielectric Patches** draws a filled rectangle on the dielectric layer over every uncovered crossing. Crossings close enough to share a patch get one patch. It's one undo step.

> [!tip]
> Draw your own patches as filled rectangles, polygons or zones on the dielectric layer when you want a different shape. The check accepts any of them.

## From the AI assistant and MCP

`apply_changes` takes `{op: "dielectric_patches", layer?, margin?}`. It turns the mode on and adds the missing patches in one change.

## In the desktop app

The desktop board editor has **Tools → Printed Electronics...** with the same settings, list and **Add Dielectric Patches** button; **Save** writes the setting into the `.kicad_pro`, where the browser reads it too. Once the mode is on, **Inspect → Manufacturing Checks...** lists every crossing without dielectric as an error. The check is the browser's, ported to C++ and compared with it crossing by crossing.
