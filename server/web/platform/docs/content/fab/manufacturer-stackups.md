---
title: Manufacturer stackups
summary: Every rigid, flex and rigid-flex stackup the common fabs publish, applied in one click with materials, Er, loss and colours.
section: fab
order: 5
new: true
where: File → Board Setup → Board Stackup → Physical Stackup
keywords: [stackup, manufacturer, jlcpcb, pcbway, osh park, aisler, eurocircuits, seeed, nextpcb, allpcb, flex, rigid-flex, polyimide, coverlay, stiffener, impedance, dielectric, solder mask colour]
---
**File → Board Setup → Physical Stackup** has a **Stackup source** box above the stackup table. Choose **Manufacturer stackup**, pick the fab and the board type, choose the options the way you would on the fab's order page, choose the colours, and press **Apply stackup**.

## Manufacturer or custom

The **Stackup** choice at the top of the box says where the board's stackup comes from:

- **Manufacturer stackup** shows the fab, board type and option dropdowns. Once a stackup is applied the box folds to one line naming it, its fab and its thickness, so the stackup table stays in view; **Change...** opens the dropdowns again.
- **Custom** hides the dropdowns. Edit the layers in the table yourself, as in KiCad.

New boards start on **Custom**. The choice and the applied stackup are saved in the project when you press OK (the `junction.fab_stackup` entry of the `.kicad_pro` file), so the next time Board Setup opens it shows the same stackup folded to one line. The browser and the desktop app read and write the same entry. Choosing **Custom** keeps the layers you applied; it only stops naming them as a manufacturer's stackup.

## Choosing the options

Instead of one long list of every stackup, the box has one dropdown per option, as on JLCPCB's order page:

| Dropdown | What it is |
|---|---|
| Layers | copper layers sold (a 1-layer flex is still two layers in KiCad) |
| Board thickness | the thickness you order |
| Outer copper | finished copper weight of the outer layers |
| Inner copper | copper weight of the inner layers (4 layers and up) |
| Residual copper | how much copper is left on the inner layers, which sets how thin the prepreg presses (PCBWay) |
| Material | FR-4, Black FR-4, FR408-HR, polyimide, transparent PET |
| Stackup | only when the fab publishes several builds for the same options, such as JLCPCB's 4- and 6-layer impedance stackups |

Each dropdown offers only the values a published stackup has with the options above it, so every combination is a real stackup; the one it resolves to is named under the dropdowns with its thickness and source. Changing an option keeps the ones below it where the fab still offers them, and changing the fab or board type keeps your options where the new one offers them. A dropdown with a single value is shown greyed so you can see what the fab gives. Options a fab never varies (for example residual copper outside PCBWay) are left out.

The dropdowns start at the board's own copper layer count, 1.6 mm and 1 oz where the fab offers them.

## What applying does

The whole stack is replaced, not merged into the old one:

- the copper layer count changes when the stackup has another count (items on removed inner layers are listed when you press OK);
- every dielectric gets the fab's material, thickness, Er and loss tangent, with the sheets pressed into one gap as KiCad sub-layers;
- a rigid board gets solder mask in the colour you chose, a flex board gets coverlay (polyimide film and adhesive) in its colour instead of mask;
- the silkscreen takes the colour you chose;
- the board thickness becomes the sum of the stack.

A 1-layer flex keeps an empty **B.Cu** (KiCad needs two copper layers), with no coverlay under it, so the thickness is still right.

The box works the same in the desktop app and in the browser. A rigid-flex stackup also adds its flex part (which copper layers run through the flex, their copper, the polyimide core and the coverlay) to **Place → Rigid-Flex → Rigid-Flex Setup** when you press OK, in the desktop app as in the browser. Draw the flex regions, bends and stiffeners with the other **Place → Rigid-Flex** tools.

## Which fabs and stackups

| Fab | Rigid | Flex | Rigid-flex |
|---|---|---|---|
| JLCPCB | every 4- and 6-layer impedance stackup, 2-layer at every thickness and copper weight | 1, 2 and 4 layers, 25 or 50 µm polyimide, transparent PET | not offered |
| PCBWay | every published 4-layer laminate, 6-layer, 2-layer at every thickness | 1 to 16 layers, thin, PET | 4-layer 1.6 mm |
| OSH Park | 2-layer, 2 oz 0.8 mm, After Dark, 4- and 6-layer FR408-HR | 2-layer Felios | none |
| Aisler | 4-layer 0.8 and 1.6 mm, 6- and 8-layer, 2-layer | none | none |
| Eurocircuits, Seeed Fusion | 2-layer at every pooled thickness | Seeed: thickness options only | none |
| NextPCB, ALLPCB | quoted from your drawing | options only | options only |

Under the dropdowns, the box says what else the fab sells for that board type (other thicknesses, copper weights, stiffener materials and thicknesses) when it publishes no layer-by-layer stackup for it.

Each stackup shows the page it was read from and the date. A stackup marked **derived** is one where the fab gives only totals: the note says how the layers were worked out (for example, the core of a 2-layer board is what the copper and mask leave of the order thickness). The rows show a coloured bar for each layer kind, as in KiCad, and the colour lists show swatches.

> [!tip]
> The estimated 50 Ω outer trace width is shown for rigid stackups. Confirm it with the fab's own impedance calculator before ordering.

## From the AI assistant and MCP

`get_constraints` with `fab_stackups` lists the stackups (filter by vendor, type, layers or words of the name), each with its order options. With just `{vendor, type}` it also returns `order_options`: every value of each dropdown. `apply_changes` with `{op: "set_stackup", fab_stackup: "<id>"}` applies one, or pick it by options the way the dropdowns do:

```json
{"op": "set_stackup", "fab_options": {"vendor": "PCBWay", "layers": 4, "thickness": 1.6, "outer_copper": "1 oz", "residual_copper": "70%"}}
```

An option that still has several values and was not given is named in the error with its values. `mask_color`, `silk_color` and `coverlay_color` are optional with either form.
