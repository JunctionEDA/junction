---
title: SPICE simulation
summary: Simulate the schematic with ngspice in the browser, including Monte Carlo and smoke analysis.
section: analysis
order: 5
where: Inspect → Simulate
keywords: [spice, ngspice, simulate, probe, wire current, estimated models, simulation, simulator, transient, ac, dc, operating point, monte carlo, tolerance, smoke, stress, models]
---
**Inspect → Simulate** (or the simulator button on the top toolbar) turns the schematic editor into a simulator, running ngspice in your browser. The **Simulation** pane opens at the bottom of the editor:

- On the left, pick the analysis (operating point, transient, DC sweep, AC, noise or FFT), fill in its few settings and press **Run**.
- In the middle is the plot. Drag its cursor, or the slider under it, to move through time or frequency.
- On the right is the list of what is plotted, with each value at the cursor.

While the pane is open, the schematic is live:

- **Hover** a wire to see its net's voltage at the cursor, and the current in that wire segment. Every segment of the hovered net shows its own current with an arrow, drawn thicker where more current flows.
- **Click** a wire to plot its voltage, a pin to plot the current into it, or a part to plot its power. **Alt-click** or **Shift-click** a wire to plot the current through that one segment.
- The operating point texts (**View → Show OP Voltages / Currents**) follow the cursor as you scrub.

**Estimate missing models** (on by default in the pane) gives parts with no SPICE model one worked out from their datasheet, or from typical values when there is no datasheet. Those parts get a dashed outline, their values start with `~`, and hovering them says where the estimate came from. Treat these values as estimates.

KiCad's own simulator window is still under **Inspect → Classic Simulator...**.

![The classic simulator](an-simulator.webp)

## Junction additions

- **Monte Carlo:** run the analysis many times with every part's value spread over its tolerance, and see the spread of the results.
- **Smoke analysis:** checks each part's voltage, current and power in the simulation against its ratings and flags the ones that are overstressed.

> [!note]
> Parts need a SPICE model. KiCad's `Simulation_SPICE` library and most passives work as they are; for chips, add the manufacturer's model in **Symbol Properties → Simulation Model**.
