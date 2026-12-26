---
title: Split a big symbol into units
summary: Redraw a symbol too tall to wire, such as a 200-ball memory or an FPGA, as several units by function without touching a single pin number or name.
section: design
order: 8
new: true
where: Symbol Editor → Edit → Split into Units...
keywords: [split, units, multi-unit, big symbol, tall symbol, lpddr4, ddr, memory, fpga, bank, bga, mcu, ports, power unit, ground unit, nc, dnu, pin groups, functional blocks]
---
A vendor symbol for a big part often comes as one box: a 200-ball LPDDR4 can be taller than an A4 sheet and impossible to wire. **Split into Units** redraws it as several units, each a tidy box for one job, the way KiCad's own memory, FPGA and MCU symbols are drawn.

## Split a symbol

1. Open the symbol in the **Symbol Editor**.
2. Choose **Edit → Split into Units...**
3. The window lists the units it will make, with the number of pins in each, and shows the unit you pick. Change **Most pins in one unit** to cut long units into shorter ones.
4. Press **Split**. It is one edit: **Undo** puts the old drawing back.

The pins are shared out like this, in this order:

| Unit | Pins in it |
|---|---|
| Data A, Data B... | A memory's DQ, DQS, DM and DMI pins, one unit per channel |
| CA/Clock A... | Command, address, clock, chip select, CKE, ODT, plus the shared RESET and ZQ pins |
| Bank 34, Transceivers 216... | An FPGA's I/O banks and transceiver quads |
| Port A, Port B..., GPIO | A microcontroller's ports |
| SPI, I2C, ETH... | Buses with four pins or more |
| Control | Reset, boot, clock, debug and the small groups |
| Power, Ground | Supplies and grounds (one Power unit when they are few) |
| NC/DNU | Unconnected and do-not-use pins |

## What stays the same

Every pin keeps its number, name, electrical type, shape, alternate functions and visibility, and pins that were stacked stay stacked. The split is checked against the original before it is offered, and nothing changes if any pin does not match. Only where each pin sits, which unit it is in and its length change. The units are not interchangeable, and the Reference and Value sit by the first unit.

Tick **Stack supply and ground pins of the same name** to put, say, all fifty VSS pins in one place with the extra ones hidden, as KiCad's library conventions do. This one does change those pins' visibility.

> [!note]
> Symbols already placed in a schematic keep their old drawing. Update them from the library (**Tools → Update Symbols from Library**), then place the other units.

## From the AI assistant

The MCP tool `split_symbol_units` does the same for a symbol of a project library: it reports the units first, and writes the split symbol back with `apply: true`.
