---
title: Pin planning from a pinout CSV
summary: Make a symbol from an FPGA or MCU pinout table, one unit or a unit per bank, and put the package's pad-to-die delays on its footprint.
section: design
order: 67
new: true
where: Symbol Editor File > Import > Symbol from Pinout CSV...; board and Footprint Editor File > Import > Pad-to-Die Delays...
keywords: [pin planning, pinout, FPGA, MCU, STM32CubeMX, package file, CSV, bank, symbol from table, pad to die delay, die length, flight time, package delay]
---

FPGA vendors publish a package file for every device and package, and STM32CubeMX exports the pinout of your configured chip. Junction reads these tables directly, so a 600-ball part becomes a symbol in a minute and its package delays reach length tuning without retyping.

## Symbol from a pinout table

1. Open the **Symbol Editor** and pick one of the project's libraries.
2. Choose **File → Import → Symbol from Pinout CSV...** and pick the table (CSV, TSV or semicolon separated).
3. Choose the options and check the preview:
   - **A unit per I/O bank**: one unit per bank, with every power and ground pin in a separate **Power** unit. Without it, the symbol has one unit.
   - **Only pins in use**: I/O with no signal assigned is left off. Power, ground and dedicated pins always stay.
   - **Name pins by their signal**: pins take the signal or label from the table (`LED`, `USART1_TX`) instead of the package name.
4. Click **Create Symbol**. A symbol with the same name is replaced.

Power pins go on top, ground at the bottom, inputs on the left and outputs on the right. Pins of the same power net are stacked into one visible pin, the way KiCad libraries draw them. Pin types come from the table's type column, or from the pin name when there is none.

The table needs a header row with a pin column (**Pin**, **Ball**, **Pin Number** or **Position**). Name, type, bank, signal and label columns are used when they are there. Preamble lines and comment lines before the header are skipped.

## Pad-to-die delays

1. On the board, select the footprint (in the Footprint Editor, the open footprint is used).
2. Choose **File → Import → Pad-to-Die Delays...** and pick the vendor's delay table.
3. Choose whether to import delays, lengths or both, and whether to clear the values of pads the table does not list, then click **Import**.

Delays can be in ps or ns, and lengths in mm, mil, inches or µm. When the table has a minimum and a maximum delay column, their average is used. The values are written as each pad's **Pad To Die Delay** and **Pad To Die Length**, which the length tuner, Timing Vision and the Net Inspector already count. The change can be undone.

> [!tip]
> The assistant can do both. `pin_planning` with `action: "symbol"` builds the symbol from the table's text and writes it into a project library. `apply_changes` with `{op: "pad_delays", ref: "U1", csv: "..."}` puts a delay table on a footprint's pads.
