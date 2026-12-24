---
title: Fabrication files
summary: Make the Gerbers, drill files, BOM and placement files a factory needs, and order the board.
section: basics
order: 12
track: basics
keywords: [gerber, drill, excellon, bom, pick and place, cpl, position file, fabrication, order, jlcpcb, pcbway, manufacturing, zip]
---
A factory needs:

![File → Fabrication Outputs](fab-outputs-menu.webp)

| File | What it is | Where |
|---|---|---|
| Gerbers | One file per layer: copper, mask, silkscreen, outline | **File → Fabrication Outputs → Gerbers** |
| Drill files | Hole positions and sizes | **File → Fabrication Outputs → Drill Files** |
| BOM | The parts list, for assembly | **File → Fabrication Outputs → Bill of Materials** |
| Placement (CPL) | Where each part goes, for assembly | **File → Fabrication Outputs → Component Placement** |

## The quick way

**File → Fabrication Package...** makes all of them in one go with your factory's settings (JLCPCB and PCBWay presets are built in) and downloads one `.zip` to upload to the factory. See [Fabrication package](/docs/fab/fab-package).

![File → Fabrication Package](pcb-fab-package.webp)

## Before you order

1. Run [DRC](/docs/basics/drc) and fix everything.
2. Refill zones ([[B]]).
3. Look at the board in the [3D viewer](/docs/basics/viewer-3d).
4. Check the Gerbers in the factory's own viewer after you upload them.
