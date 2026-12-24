---
title: 3D thermal simulation
summary: The board and its parts solved in 3D: junction, case and board temperatures, thermal resistances, coupling between parts, heatsinks and cold plates.
section: analysis
order: 4
new: true
where: Inspect → 3D Thermal Simulation...
keywords: [thermal, 3d, temperature, junction temperature, theta ja, psi jt, psi jb, theta jc, theta jb, heatsink, cold plate, airflow, convection, radiation, coupling, kitherm, fem, cfd, celsius, vtk, paraview]
---
**Inspect → 3D Thermal Simulation...** solves the board and every part on it in three dimensions for their steady temperature. Use it when the [thermal map](/docs/analysis/thermal-map) is not enough: when you need a chip's junction temperature, how much a heatsink or a cold plate helps, or how much one part heats its neighbour.

![Inspect → 3D Thermal Simulation, the 3D view of a feather board with two chips heating it](an-thermal-3d.webp)

## What is modelled

- **The board.** Every copper layer is a slab of its own thickness. Its conductivity follows how much of each cell the pours, pads and tracks cover. The laminate sits between the layers, and via and plated-hole barrels conduct through it.
- **The parts.** Each part stands on the board as a body, sized from its `Height` field, its 3D model or its class. Inside the body is a package model picked from the footprint, which you can override under **Packages**:
  - *chip*: resistors, capacitors and inductors, with their terminations.
  - *leaded*: SOIC, SOT, QFP and the like, with the die on a paddle and leads out to the pads.
  - *exposed pad*: QFN, DFN, PowerPAD, DPAK and the like, with the die on a paddle soldered to the board.
  - *BGA* and *LGA*: balls, substrate, die and mould.
  - *bare die*: WLCSP and flip-chip.
  - *module*: its own laminate under a shield.
  - *through-hole*: the body standing on its pins.

  The solder joints and the air under the body are part of the model.
- **The heat.** Each part's power goes into its die. The **Heat sources** grid fills it in from the part's `Power` field, its datasheet or what the part is, with regulator, LED and termination losses worked out ([Inputs worked out for you](/docs/analysis/design-inputs)); type over any number. Each rail's current is worked out from its loads and its copper's I²R heat is added, with the copper's resistance following its temperature. You can also put heat into a box of a copper layer.
- **The cooling.** Every free face loses heat to the air by natural convection (with the board lying flat or standing) or by forced airflow, and by radiation. You can add:
  - a heatsink on a part (its K/W to the air);
  - a cold plate under or over the board;
  - clamps at mounting holes;
  - insulated faces.

The solver splits the board into a grid that is finer around the parts that make heat, as commercial board thermal tools do. It updates the air's coefficients from the surface temperatures until they settle.

## Reading the result

- **Parts** lists each part with:
  - its junction (die) temperature, case (top) temperature and the board under it;
  - its θJA on this board, its ΨJT (junction to the top of the case) and ΨJB (junction to the board under it), and how much of its heat goes into the board. ΨJT and ΨJB are the in-system values that datasheets also list, not the θJC and θJB of the JEDEC test fixtures, which hold one face of the part at a fixed temperature;
  - its limit. This is the `Max Temp` field, else 125 °C, or 85 °C for an electrolytic capacitor.
- **3D View** shows the board and the parts coloured by temperature. Drag it to turn it.
- **Maps** shows each copper layer and the top and bottom surfaces, as an IR camera would see them. The chosen map is also drawn over the board.
- **Section** shows the temperatures of a plane cut through the board and the parts.
- **Coupling** shows how many kelvin a watt in one part raises another's junction. Type other powers to see the junctions straight away, without a new run.
- **Sweep** runs the board again across a range of ambient temperatures, airflows or power levels.
- **Export VTK** saves the whole temperature field for ParaView. **Report** prints or saves a summary.

## Tips

- Fill the zones first: unfilled pours do not spread heat.
- Give tall parts a `Height` field, or a 3D model, so their bodies are the right size.
- Coarse resolution is quick for comparing layouts. Use fine resolution for the final numbers.

## In the desktop app

**Inspect → 3D Thermal Simulation...** in the desktop board editor runs the same C++ solver as the browser, with the same settings and pages. The map is drawn over the board, and you can click a part to go to it. **Export VTK...** and **Save Report...** ask where to save the file. In the browser, the dialog needs the board engine. In the MCP tools, it is `simulate_power` with mode `thermal3d`.

## Accuracy

The solver is a finite-volume model on a grid that is finer around the parts that make heat, the method commercial board thermal tools use. On a JEDEC 2s2p test board with a 3 mm QFN-16 it gives ΨJT within 10 % of the datasheet figure. Its θJA comes out about a third lower than the datasheet's, which is measured in a closed test box with a board layout the datasheet does not give. Treat the junction temperatures as estimates, and leave margin when a part is close to its limit. **Coarse** is quick for a first look; **Fine** changes the answer by a few percent at most and takes about three times as long.

> [!note]
> The desktop app has this too, at Inspect → 3D Thermal Simulation..., running the same code as the browser.
