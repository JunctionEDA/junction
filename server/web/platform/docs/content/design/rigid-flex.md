---
title: Rigid-flex boards
summary: Flex regions with their own stackup, bend areas and stiffeners, with checks and fab outputs.
section: design
order: 7
new: true
where: Place → Rigid-Flex
keywords: [rigid flex, flex, flexible, polyimide, coverlay, bend, stiffener, stackup, fold]
---
KiCad has one stackup per board. Junction lets parts of the board have their own.

![Place → Rigid-Flex → Rigid-Flex Setup](design-rigid-flex.webp)

1. **Place → Rigid-Flex → Rigid-Flex Setup...**: define the flex stackups (copper layers, polyimide core, coverlay, adhesive).
2. **Draw Flex Region**: draw the area that is flex, and pick its stackup. Layers it does not have are kept free of copper.
3. **Draw Bend Area**: where the flex bends, with radius, angle and which side is inside. DRC checks the bend radius against the stackup and keeps vias, pads and corners out of bends.
4. **Draw Stiffener**: material, thickness and side, under connectors.

The fabrication package adds a rigid-flex drawing layer and stackup notes, and IPC-2581 carries the regions. **Inspect → 3D Body Clearance...** can show the board folded at its bends and check that parts do not hit each other when it is folded.
