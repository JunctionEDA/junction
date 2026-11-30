---
title: Board setup and outline
summary: Draw the board outline, choose layers and stackup, and set the design rules your factory needs.
section: basics
order: 6
track: basics
keywords: [board setup, outline, edge cuts, layers, stackup, design rules, net classes, clearance, track width, via size, jlcpcb, pcbway]
---
## Draw the outline

Pick the **Edge.Cuts** layer in the Layers pane, then draw the board's shape with **Place → Draw Rectangle** (or lines, arcs and circles). The outline must be one closed shape. Rounded corners (1 mm is a good default) are kinder to hands and cheap to make.

> [!tip]
> Make the board as small as the parts allow. Draw a rough outline, place the parts, then shrink the outline to fit.

## Board Setup

**File → Board Setup** holds everything the board needs to know:

- **Board Stackup → Physical Stackup:** the number of copper layers (2 or 4 for most boards), board thickness and materials. Junction lists every JLCPCB and PCBWay stackup, so you can pick your factory's and get the right layer thicknesses for impedance.
- **Design Rules → Constraints:** the smallest track width, clearance, via size and drill your factory can make. Start from your factory's capabilities page.
- **Design Rules → Net Classes:** widths and clearances per group of nets, for example a `Power` class with 0.5 mm tracks.
- **Design Rules → Pre-defined Sizes:** the track widths and via sizes you can pick from while routing.

> [!kicad]
> Junction adds a **Constraint Manager** for rules KiCad cannot express, see [Constraint Manager](/docs/design/constraint-manager).
