---
title: Inputs worked out for you
summary: The parts' power, the rails' currents and the DDR rate come from the design and its datasheets, so the thermal, power and DDR tools need no typing.
section: analysis
order: 2
new: true
where: Inspect → Thermal Map..., 3D Thermal Simulation..., Power Integrity..., Signal Integrity... → DDR Timing
keywords: [power budget, part power, datasheet, supply current, quiescent current, theta ja, theta jb, tj max, regulator efficiency, feedback divider, rail current, ddr rate, speed grade, auto fill]
---
The thermal, power and DDR tools fill in their own inputs. Open a dialog and the numbers are already there, each with where it came from. You can type over any of them.

## What is worked out

- **Each part's power.** A `Power` or `Current` field wins. Otherwise the part's datasheet is read: its supply current at the rail the part sits on. Without a datasheet, a typical figure for what the part is (an FPGA by family and size, a DDR chip, a microcontroller, a flash, an oscillator).
- **Regulators.** A linear regulator loses (Vin − Vout) × I plus its quiescent current. A switcher loses what its efficiency leaves (from its datasheet, else a typical figure), and its inductor gets the copper loss.
- **Rail voltages.** From the net name, else from the regulator's feedback divider and the reference voltage in its datasheet. A DDR termination rail is half the memory supply.
- **LEDs, resistors, fuses.** An LED's current comes from its series resistor and colour. Termination resistors to VTT, pull-ups across rails and fuses get their I²R.
- **Rail currents.** Each rail's loads are added up and walked back through the regulators, fuses and ferrites to the connector, so the input rail carries what every regulator draws.
- **Limits.** Each part's Tj max and θJB from its datasheet.
- **DDR.** The family, the data rate, the controller and the memory chips come from the part numbers. The rate is the lower of what the memory's speed grade allows and what the controller's data sheet allows (for example an Artix-7 −1 runs DDR3L at 667 MT/s).

Select a part in **Heat sources** to see how its number was found, for example "a switching regulator: 341 mA at 1.35 V from 5 V, 82 % efficient".

## Datasheets

Each part's `Datasheet` link is fetched and read once, in the background, while the dialog is open. The answer is kept, so the next time the numbers are there at once. The line under the grid says how many were read and why any were not (a site that refuses downloads, a link that is not a PDF).

## Typing over a number

Every number in the grids can be typed over. A typed value says **Typed** and stays while the program runs, even after the datasheets come in. In the Power Integrity dialog a field you typed in is kept for that net; choosing another net fills its own values.

## In the desktop app

The same dialogs on the desktop do the same: the work is KiCad C++ shared with the browser (`pcbnew/analysis/design_inputs.cpp`, `common/datasheet/datasheet_power.cpp`). The desktop fetches the datasheets itself and keeps their facts in its cache folder.

## For AI assistants

`simulate_power` and `check_signal_integrity` (mode `ddr`) fill what a call leaves out the same way and list it under `auto_filled`. `simulate_power` mode `inputs` answers the numbers without solving. Pass `auto: false` to use only what you give.
