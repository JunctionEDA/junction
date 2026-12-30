---
title: STEP export and MCAD exchange
summary: Send the board to mechanical CAD as STEP or GLB, and trade changes with MCAD tools through IDX.
section: fab
order: 4
new: true
where: File → Export → STEP..., File → Export → MCAD Exchange (IDX)...
keywords: [step, glb, stl, mcad, idx, edmd, solidworks, fusion, creo, nx, enclosure, export, 3d, mechanical, height]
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

### Where a part's height comes from

1. The footprint's **Height** field, when it has one: millimetres, or with a unit (`5.2`, `5.2 mm`, `0.2 in`).
2. The part's **3D models**, as the 3D view shows them: the highest point above the side of the board the part sits on. Hidden models do not count.
3. An **estimate** from the package name, when no 3D model of that package can be read. The file marks it `HEIGHT_ESTIMATED`, and the MCAD Exchange window names these parts. Give them a Height field before you build an enclosure around them.

A file that is sent waits ten seconds at most for the 3D models. A height that was an estimate and is known later is not listed as a change: an add-in takes it over on its next pull, a new baseline has it too.

## Without files

- **Onshape**: a [live link](/docs/fab/onshape-link) keeps an Onshape document in step with the board.
- **Fusion 360 and FreeCAD**: the [Junction add-ins](/docs/fab/mcad-addins) pull the board and push your changes back.
- **Junction**: design the enclosure next to the board in a [part studio](/docs/mech/part-studio).
