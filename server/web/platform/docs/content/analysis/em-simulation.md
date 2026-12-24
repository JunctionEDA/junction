---
title: EM simulation (openEMS)
summary: Simulate your antenna and its RF feed with openEMS and get S11, the resonance and a matching network.
section: analysis
order: 4
new: true
where: Inspect → EM Simulation (openEMS)...
keywords: [em, electromagnetic, openems, fdtd, antenna, rf, s11, return loss, matching, pi match, l match, bluetooth, wifi, 2.4 ghz]
---
**Inspect → EM Simulation (openEMS)...** runs a full-wave simulation of the board's antenna and the feed that leads to it, on Junction's servers. It is in the browser editor and in the desktop board editor.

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

## In the desktop app

The desktop board editor has the same **Inspect → EM Simulation (openEMS)...**, laid out like the browser's: what to simulate and the sweep on the left; what was found, the verdict, the S11 (and S21) plot and the feed's sections on the right. The simulated region and the ports are drawn over the board while the dialog is open.

- A feed (a chip antenna's, or a line between two ports) is solved on your computer in about a second: each track's cross-section by the field solver, then the tracks, vias and matching parts as transmission lines. The answer is the same as the browser's.
- A printed antenna, or a feed with **Solver: 3D (openEMS)**, runs openEMS. For an online board it runs on the Junction server, like the browser. For a board that is only on your computer it runs openEMS on your computer, if openEMS and its Python module are installed. Junction looks for it in the usual places; set `JUNCTION_EM_PYTHON` to the Python that imports `openEMS` if it is somewhere else.
- **Save Touchstone...** writes the S-parameters as an `.s1p` or `.s2p` file.

The MCP tool `simulate_em` and the harness's `board.em()` give the same answer.
