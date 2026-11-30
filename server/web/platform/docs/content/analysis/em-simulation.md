---
title: EM simulation (openEMS)
summary: Simulate your antenna and its RF feed with openEMS and get S11, the resonance and a matching network.
section: analysis
order: 4
new: true
where: Inspect → EM Simulation (openEMS)...
keywords: [em, electromagnetic, openems, fdtd, antenna, rf, s11, return loss, matching, pi match, l match, bluetooth, wifi, 2.4 ghz]
---
**Inspect → EM Simulation (openEMS)...** runs a full-wave simulation of the board's antenna and the feed that leads to it, on Junction's servers.

![Inspect → EM Simulation, with the chip antenna found](an-em-simulation.webp)

1. Junction finds the antenna and its feed through the matching parts, with the real stackup, copper and vias.
2. Pick the quality: **Draft** is quick, **Normal** is more accurate.
3. The job runs in the background. Two-layer boards take a few minutes; four-layer boards with thin prepregs can take tens of minutes.

## Results

- **S11** over frequency and the return loss at your band.
- The resonant frequency, so you can see whether the antenna needs trimming.
- A suggested **L-match** to fix the matching, with part values.
- Loss along the feed.

Chip antennas, which are small next to the wavelength, are simulated as a 50 Ω line to their pad rather than as radiators.
