---
title: Estimated models and wire currents
summary: Parts with no SPICE model get one estimated from their datasheet or typical values, and every wire of a net shows the current it carries.
section: analysis
order: 58
new: true
where: Inspect → Simulate
keywords: [spice, simulation, estimate, model, datasheet, current, probe, wire current, ngspice, missing model]
---

Most schematics have parts with no SPICE model: the regulator, the microcontroller, the LED. KiCad's simulator stops at the first one. Junction can estimate a model for each of them, so the circuit runs, and it tells you which numbers rest on an estimate.

## Estimated models

With **Estimate missing models** on, every symbol with no simulation fields (no `Sim.*` fields; resistors, capacitors, inductors and sources are modelled as drawn) gets a small model before the netlist goes to ngspice. Its figures come from the part's datasheet when Junction can read it: the supply and quiescent current, the output and feedback voltage, the output current, the forward voltage, the efficiency. Each figure keeps the page it came from. What the datasheet does not say takes a typical value for the class of part, and says so.

| Part | Model |
|---|---|
| LDO | A regulating stage from input to output with dropout, current limit (1.5 times the rated current) and quiescent current |
| Buck, boost | An averaged stage that regulates the feedback pin; the input draws the output power over the efficiency (no switching ripple) |
| MCU, other ICs | A supply current on each power pin; I/O pins at high impedance, outputs not driven |
| Op-amp | One pole with gain-bandwidth, slew rate and output limits, one per amplifier of the package |
| LED, diode, zener, TVS | A diode with the forward voltage at its test current, and the breakdown voltage from the value |
| BJT, MOSFET | Gummel-Poon or level 1 with typical gain, threshold and on resistance; a MOSFET's body diode |
| Crystal, oscillator | The crystal's motional branch at its frequency; an oscillator's square wave at its supply |
| Fuse, ferrite, switch, jumper, battery | A resistance (a switch open), a voltage source with its internal resistance |

Connectors, test points and mounting holes are left out. A part that cannot be estimated (an LDO whose output voltage nothing states, for example) is listed with the reason.

On the canvas, an estimated part has a dashed outline and its readouts start with `~`. The probe list and the part's tooltip say where its figures came from: `estimated from datasheet p.4` or `estimated from typical values`. Treat these numbers as estimates. Give the part real `Sim` fields when it matters.

> [!note]
> The setting is on in the simulation pane and off in the classic simulator and in `kicad-cli`, which write the netlist they always wrote.

## Current along a wire

While the simulation pane is open, hover a wire. Each wire segment of the net shows the current it carries, with an arrow for its direction, at the plot cursor's time. Junction takes the current at every pin of the net from ngspice and follows it along the wires by Kirchhoff's current law. Where wires form a loop, the current splits as wires of equal resistance per length would split it. Labels, power symbols and sheet pins are where the net leaves the sheet: they take whatever current the pins on this sheet leave over.

## From the AI assistant and MCP

The `simulate` tool takes `estimate: true` to run with estimated models. Its answer lists every estimated part under `estimated`, with each parameter and where it came from (`datasheets: false` uses typical values only). `mode: "probe"` runs once and answers with the current in every wire segment of a net (`net`, `sheet`, and `at` for a time in a transient). Each segment has its wire, its ends in mm, the current and its direction.
