---
title: Manufacturer stackups
summary: Every rigid, flex and rigid-flex stackup the common fabs publish, applied in one click with materials, Er, loss and colours.
section: fab
order: 5
new: true
where: File → Board Setup → Board Stackup → Physical Stackup
keywords: [stackup, manufacturer, jlcpcb, pcbway, osh park, aisler, eurocircuits, seeed, nextpcb, allpcb, flex, rigid-flex, polyimide, coverlay, stiffener, impedance, dielectric, solder mask colour]
---
**File → Board Setup → Physical Stackup** has a **Manufacturer stackups** box above the stackup table. Pick the fab, the board type and a stackup, choose the colours, and press **Apply stackup**.

## What applying does

The whole stack is replaced, not merged into the old one:

- the copper layer count changes when the stackup has another count (items on removed inner layers are listed when you press OK);
- every dielectric gets the fab's material, thickness, Er and loss tangent, with the sheets pressed into one gap as KiCad sub-layers;
- a rigid board gets solder mask in the colour you chose, a flex board gets coverlay (polyimide film and adhesive) in its colour instead of mask;
- the silkscreen takes the colour you chose;
- the board thickness becomes the sum of the stack.

A 1-layer flex keeps an empty **B.Cu** (KiCad needs two copper layers), with no coverlay under it, so the thickness is still right.

A rigid-flex stackup also adds its flex part (which copper layers run through the flex, their copper, the polyimide core and the coverlay) to **Place → Rigid-Flex → Rigid-Flex Setup** when you press OK. Draw the flex regions, bends and stiffeners with the other **Place → Rigid-Flex** tools.

## Which fabs and stackups

| Fab | Rigid | Flex | Rigid-flex |
|---|---|---|---|
| JLCPCB | every 4- and 6-layer impedance stackup, 2-layer at every thickness and copper weight | 1, 2 and 4 layers, 25 or 50 µm polyimide, transparent PET | not offered |
| PCBWay | every published 4-layer laminate, 6-layer, 2-layer at every thickness | 1 to 16 layers, thin, PET | 4-layer 1.6 mm |
| OSH Park | 2-layer, 2 oz 0.8 mm, After Dark, 4- and 6-layer FR408-HR | 2-layer Felios | none |
| Aisler | 4-layer 0.8 and 1.6 mm, 6- and 8-layer, 2-layer | none | none |
| Eurocircuits, Seeed Fusion | 2-layer at every pooled thickness | Seeed: thickness options only | none |
| NextPCB, ALLPCB | quoted from your drawing | options only | options only |

Under the list, the box says what else the fab sells for that board type (other thicknesses, copper weights, stiffener materials and thicknesses) when it publishes no layer-by-layer stackup for it.

Each stackup shows the page it was read from and the date. A stackup marked **derived** is one where the fab gives only totals: the note says how the layers were worked out (for example, the core of a 2-layer board is what the copper and mask leave of the order thickness). The rows show a coloured bar for each layer kind, as in KiCad, and the colour lists show swatches.

> [!tip]
> The estimated 50 Ω outer trace width is shown for rigid stackups. Confirm it with the fab's own impedance calculator before ordering.

## From the AI assistant and MCP

`get_constraints` with `fab_stackups` lists the stackups (filter by vendor, type, layers or words of the name). `apply_changes` with `{op: "set_stackup", fab_stackup: "<id>"}` applies one, with optional `mask_color`, `silk_color` and `coverlay_color`.
