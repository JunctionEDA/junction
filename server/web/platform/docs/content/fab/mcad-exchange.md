---
title: STEP export and MCAD exchange
summary: Send the board to mechanical CAD as STEP or GLB, and trade changes with MCAD tools through IDX.
section: fab
order: 4
new: true
where: File → Export → STEP..., File → Export → MCAD Exchange (IDX)...
keywords: [step, glb, stl, mcad, idx, edmd, solidworks, fusion, creo, nx, enclosure, export, 3d, mechanical]
---
## STEP and other 3D formats

**File → Export → STEP/GLB/BREP/XAO/PLY/STL...** writes the board with its parts' 3D models, in the browser, for your mechanical CAD tool or a renderer.

![File → Export → STEP](fab-step-export.webp)

## IDX: incremental exchange with MCAD

IDX (the ProStep ECAD/MCAD collaboration format) lets the electrical and mechanical designers trade changes without re-importing the whole board:

![File → Export → MCAD Exchange (IDX)](fab-mcad-exchange.webp)

1. **File → Export → MCAD Exchange (IDX)...** sends a **baseline**: the outline and thickness, cutouts, mounting holes, parts with their place, side, outline and height, and keep-outs.
2. After that only **what changed** goes back and forth, as proposals.
3. **File → Import → IDX from MCAD...** reads the mechanical side's proposal; you **accept** or **reject** each change (a moved connector, a new keep-out).

To exchange straight from Fusion 360 or FreeCAD without files, use the [Junction add-ins](/docs/fab/mcad-addins).

Or design the enclosure next to the board in Junction itself, see [Part studios](/docs/mech/part-studio).
