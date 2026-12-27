---
title: Possible states of a net
summary: Hover a net in Simulate mode to see every state it can be in, with its voltage, the current into each pin and what each input reads.
section: analysis
order: 59
new: true
where: Inspect → Simulate
keywords: [simulation, net states, gpio, floating, pull-up, pull-down, contention, logic level, analog range, threshold, high-z]
---

A net's voltage after one run is one answer. A GPIO line can be driven high, driven low, left floating, or pulled up inside the microcontroller, and an I2C line goes low whenever any part on it pulls it down. Junction lists every state a net can be in, without running the simulator, so you can see which ones work.

## See the states

Turn on **Inspect → Simulate**. Hover a wire or a pin. Under the voltage and current, the readout lists the net's **possible states**:

| State | What it means |
|---|---|
| Driven high, driven low | One driver sets the net (each driver in turn). The others are released. |
| All drivers released | Nothing drives: the net settles to its pull-up, pull-down or divider, or it is **floating** |
| Internal pull-up, pull-down | A microcontroller GPIO set as an input with its own pull turned on |
| Contention | Two drivers disagree. The short current between them is shown |
| Rail | A power net held at its voltage |
| Analog range | The lowest and highest voltage the net can reach, for a net with an ADC input, an op-amp output or a divider |

Each state shows its voltage and what the inputs on the net read: `1`, `0` or `undefined` (between the input thresholds, or floating). For an ADC input it says whether the voltage is within the input's range. After a run, the state that matches the simulated voltage at the plot cursor comes first and is marked **(now)**.

Click a net's probe in the probe list to open all its states. Hover a state for the current into each pin, the conditions (a driver over its rated current, the time a capacitor takes to settle) and where its figures came from.

## Where the numbers come from

Each state is a DC solve of the net. A driver is its supply (high) or 0 V (low) behind its output resistance. A resistor goes to the voltage of the net at its other end, when that net is a rail. Rails come from power symbols, DC sources to ground and the outputs of regulators whose model was estimated.

The figures for each pin come from its part's datasheet where Junction has read them. Anything else takes a typical value for the kind of part: CMOS thresholds at 0.3 and 0.7 of the supply, 8 mA drive and 50 Ω output resistance for a microcontroller pin, 40 kΩ internal pulls. A state that uses a typical figure starts with `~`, and its details say `estimated from typical values`. Treat those as estimates.

> [!note]
> A resistor to a net that is not a rail is left out, because its other end depends on that net's own state. The details say so.

## From the AI assistant and MCP

The `simulate` tool's `mode: "states"` answers for a `net` (or a pin such as `U1:12`, or up to 16 `nets`) with every state, its voltage, the current into each pin, what each input reads and whether typical figures went in. It runs no simulation. Add `datasheets: true` to read the parts' datasheets first.
