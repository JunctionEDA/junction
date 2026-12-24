---
title: SPICE simulation
summary: Simulate the schematic with ngspice in the browser, including Monte Carlo and smoke analysis.
section: analysis
order: 5
where: Inspect → Simulator
keywords: [spice, ngspice, simulation, simulator, transient, ac, dc, operating point, monte carlo, tolerance, smoke, stress, models]
---
**Inspect → Simulator** in the schematic editor is KiCad's simulator, running ngspice in your browser. Set up an analysis (operating point, DC sweep, AC, transient, noise), run it and probe nets and pins on the schematic to plot them. **View → Show OP Voltages / Currents** writes the operating point onto the schematic.

![The simulator](an-simulator.webp)

## Junction additions

- **Monte Carlo:** run the analysis many times with every part's value spread over its tolerance, and see the spread of the results.
- **Smoke analysis:** checks each part's voltage, current and power in the simulation against its ratings and flags the ones that are overstressed.

> [!note]
> Parts need a SPICE model. KiCad's `Simulation_SPICE` library and most passives work as they are; for chips, add the manufacturer's model in **Symbol Properties → Simulation Model**.
