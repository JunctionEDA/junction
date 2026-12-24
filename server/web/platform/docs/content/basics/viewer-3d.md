---
title: The 3D viewer
summary: See the finished board in 3D with real part models.
section: basics
order: 11
track: basics
keywords: [3d, 3d viewer, step, model, render, raytrace, enclosure]
---
**View → 3D Viewer** ([[Alt+3]]) shows the board as it will be made: board, copper, mask, silkscreen and every part's 3D model. Drag to turn it, scroll to zoom, right-drag to pan.

![The 3D viewer](pcb-3d.webp)

Use it to check that connectors face out, tall parts do not clash and the silkscreen is readable. Parts without a model show as a plain box; [Vendor parts](/docs/design/vendor-parts) usually bring a real model with them.

To take the board into a mechanical CAD tool, use **File → Export → STEP**, or design the enclosure right next to it in a [part studio](/docs/mech/part-studio).
