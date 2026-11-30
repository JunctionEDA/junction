---
title: From schematic to board
summary: Bring the parts and nets onto the board with Update PCB from Schematic.
section: basics
order: 5
track: basics
keywords: [update pcb, netlist, ratsnest, forward annotation, back annotation, sync, schematic to board]
---
Open the board from the PCB tab, then **Tools → Update PCB from Schematic** ([[F8]]). The dialog lists what will change: footprints added, values and footprints changed, nets renamed. Press **Update PCB**.

![Tools → Update PCB from Schematic](pcb-update.webp)

The footprints arrive in a cluster next to the board, joined by thin **ratsnest** lines that show which pads must be connected.

## Keep them in step

Every time you change the schematic, run **Update PCB from Schematic** again. It only changes what changed and leaves your placement and routing alone. Junction marks the menu entry with a pulsing red dot when the schematic has changes the board does not have yet.

The other way round, **Tools → Update Schematic from PCB** carries changes made on the board (for example swapped pins or renumbered references) back to the schematic.

> [!kicad]
> In a shared project the schematic and the board can be open by different people at once. Update PCB works on the live documents, so the board updates for everyone.
