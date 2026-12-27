---
title: Fasten, manufacturing checks and board openings
summary: Put a screw with its washers and nut into a hole and every hole like it in one step, ask the assistant whether a part can be printed, milled or cut from sheet, and cut openings for a board's connectors that follow the board.
section: mech
order: 16
new: true
where: Fasten is in an assembly's Pattern menu. Board openings is in a part studio's Board menu. The manufacturing checks are Inspect > Manufacturing check in a part studio, and through the AI assistant.
keywords: [fasten, screw, bolt, nut, washer, fastener, stack, hole, hardware, m3, 3d print, overhang, support, bridge, cnc, milling, undercut, pocket, laser, sheet, manufacturability, dfm, board openings, connector, usb, cutout, switch, led, light pipe]
---
## Fasten

**Fasten** puts a whole screw stack into an assembly in one step.

1. In an assembly, choose **Pattern → Fasten**.
2. Click a hole, on its wall or its rim, on the side the screw's head goes.
3. Junction measures the stack of parts the hole runs through and proposes a screw. Change what you like and accept.

The form shows the parts in the stack with their hole diameters, the grip, and the fit. Its fields:

| Field | What it does |
|---|---|
| **Size** | M1.6 to M24. Chosen from the clearance fit of the holes. |
| **Head** | socket, button, hex or flat. |
| **Length** | 0 lets Junction choose a stock length from the grip, the washers and the nut, or from the thread engagement in a tapped hole. |
| **Washer under the head** | On unless the head is countersunk or sits in a counterbore. |
| **Nut**, **Washer under the nut** | For a hole that goes through. Not shown when the last part is tapped. |
| **Every hole like it** | Also fastens every other hole with the same stack. |

The hardware is Junction's standard parts. Each piece is fastened to the rim of the hole it sits on, so it follows the part when its thickness changes.

Notes say when something is off, for example when less than one diameter of thread engages in a tapped hole. If something already sits in the hole, Junction says so and does nothing.

Through the assistant, the same step is one edit. Where the parts have no hole at the place, nothing is changed and the assistant is offered the Hole features to add to each part studio.

### Limits

- Metric coarse sizes only. A hole for an inch screw is reported, not fastened.
- Size and head are typed as text in the form, not picked from a list.
- There is no preview of the screw before you accept.

## Manufacturing checks

Three checks say whether a part can be made. In a part studio, **Inspect > Manufacturing check** (also in the Inspect toolbar and Ctrl+K) opens the **Manufacturing check** panel; the assistant has the same checks.

| Check | What it reports |
|---|---|
| **3D print** | Overhangs past 45° from upright, flat spans longer than 10 mm, an estimate of the support needed, walls thinner than two nozzle widths (nozzle 0.4 mm), holes under 2 mm, what rests on the bed, whether the part fits a 220 × 220 × 250 mm printer, the best way up, and parts printed together that would fuse (closer than 0.3 mm). |
| **CNC** | For 3-axis milling from a list of setups: sharp inside corners, inside radii smaller than the cutter (3 mm diameter), pockets deeper than 4 cutter diameters, faces no setup can reach, walls thinner than 1 mm. |
| **Sheet** | For a part cut from sheet by laser, water jet or punch: holes narrower than the sheet is thick, slots and notches too narrow, strips of material between cuts too narrow. |

The numbers in the table are the limits at first. Say your own, for example:

- "Can I print the lid with the flat side down? My nozzle is 0.6 mm."
- "Check the bracket for milling from the top and the bottom with a 6 mm cutter."
- "Is the panel fine for laser cutting in 3 mm sheet?"

The answer lists what is wrong in plain sentences with the face and the place, and the assistant can highlight it in a picture.

### In the panel

1. Choose the check in **Made by**: 3D printing, CNC milling or Cut from sheet.
2. Change the limits if yours differ: the way up on the printer, the overhang angle, nozzle, build volume; the setups (where the tool comes from) and the cutter; the sheet's thickness (empty: measured) and the ratios.
3. Press **Run check**.

The model is coloured by what the check measures, with a legend at the top left of the view, the same as a simulation's:

| Check | The colour |
|---|---|
| 3D printing | How far each surface leans past upright looking down: blue needs nothing under it, red is a ceiling. The legend marks the overhang limit. |
| CNC milling | Red where no setup's tool reaches, blue where one does. |
| Cut from sheet | On a cut wall, how much material is behind it: red is narrow. Grey is not a cut wall. The legend marks the narrowest web. |

**Findings** lists what is wrong, each with a dot for how bad it is. Hover a finding to see its face and its place in the model; click it to select the face. For 3D printing, **Ways up** lists the ways the part could stand, best first; **Turn it this way** checks it again standing that way up and turns the view so that way is up. **Show in model** turns the colours off and on; a part rebuilt since keeps its own look until the check is run again.

The checks work on the mesh of the part. The support volume is an estimate.

## Board openings

**Board openings** cuts an opening in a wall for every connector, switch and LED of a board that looks at it, in one feature. It **follows the board**: a connector that moves takes its opening along, one swapped for another footprint gets an opening of the new size, one removed loses its opening, and one added near the wall gets one.

In a part studio with a Board feature, choose **Board ▾ → Board openings** and pick a flat face of the wall. Pick the lid's face for parts that look up.

| Field | What it does |
|---|---|
| **Wall** | A flat face of the wall, inside or outside. |
| **Boards** | Leave empty for every board in the part studio. |
| **Parts** | **Connectors, switches, LEDs** (by reference: J, P, CN, USB, X; SW, S, BTN; D, LED) or **Every part near the wall**. |
| **Only these** | Reference designators such as `J1, SW2`. Exactly these get openings, wherever they stand. |
| **Within** | A part whose envelope comes this near the wall's face gets an opening. |
| **Clearance** | Room round each part. |
| **Shape** | **By the part** (a stadium for a USB-C sized slot, a round hole for a round part, a switch or an LED, else a rectangle), **Rectangle**, **Stadium** or **Round**. |
| **Corner radius** | Of rectangular openings. |
| **LED hole** | The round hole over an LED, for a light pipe. 0 uses the LED's own size. |
| **Past the face**, **Start behind** | How far the cut goes. 0 past the face cuts through everything in the way. |
| **Per part** | Overrides by reference, for example `J1: stadium, clearance 0.3; SW1: round; D1: skip; J2: rectangle, radius 1, width 12, height 6, dx 0, dy 1`. |
| **Bodies to cut** | Leave empty for every body. |

An opening is the part's envelope as the wall sees it: the 3D model's extent, or the courtyard when there is no model.

### Limits

- The wall's face must be flat.
- The feature needs a Board feature before it in the list.
- **Per part** is typed as text. There is no table to edit the overrides in.
