---
title: Split a big symbol into units
summary: Redraw a symbol too tall to wire, such as a 200-ball memory or an FPGA, as several units by function without touching a single pin number or name.
section: design
order: 8
new: true
where: Symbol Editor → Edit → Split into Units...
keywords: [split, units, automatic split, auto split, import, multi-unit, big symbol, tall symbol, lpddr4, ddr, memory, fpga, bank, bga, mcu, ports, power unit, ground unit, nc, dnu, pin groups, functional blocks]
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

Every pin keeps its number, name, electrical type, shape, alternate functions and visibility, and pins that were stacked stay stacked. The split is checked against the original before it is offered, and nothing changes if any pin does not match. Only where each pin sits, which unit it is in and its length change. The units are not interchangeable. The tops of all the units line up, with the Reference above them and the Value below the tallest one, so neither lands on a pin.

Tick **Stack supply and ground pins of the same name** to put, say, all fifty VSS pins in one place with the extra ones hidden, as KiCad's library conventions do. This one does change those pins' visibility.

> [!note]
> Symbols already placed in a schematic keep their old drawing. Update them from the library (**Tools → Update Symbols from Library**), then place the other units.

## Automatic split

A big symbol is split as it comes into a library, so you do not have to open the window. This happens when you:

- add a vendor part (LCSC, DigiKey, Mouser, Farnell) from **Choose Symbol** or **Part Libraries**, or place one straight onto a schematic,
- use **File → Import → Symbol**,
- make a symbol with **File → New Symbol from Datasheet**,
- make a symbol with **File → Import → Symbol from Pinout CSV** (unless you already gave it a unit per I/O bank).

It is split when it is one unit and has more than 64 pins, counting stacked pins once. A symbol that already has several units, a derived symbol and a power symbol are left alone, and so is any symbol the split refuses. The info bar says what happened, for example "LPDDR4_X was split into 7 units (Data A, CA/Clock A, ...)". In the Symbol Editor it is one edit: **Undo** gives you the single box back, and **Edit → Split into Units...** splits it a different way.

Symbols already in your libraries or placed in a schematic never change on their own.

Turn it off, or change the number of pins, in **Preferences → Symbol Editor → Editing Options**: **Split imported symbols with more than [64] pins into units**. The desktop app and the web editor each keep the setting.

## From the AI assistant

The MCP tool `split_symbol_units` does the same for a symbol of a project library: it reports the units first, and writes the split symbol back with `apply: true`.

`part_from_datasheet`, `pin_planning` (action `symbol`) and vendor parts placed with `apply_changes` `add_symbol` take `split_units`: `"auto"` (the default) splits by the rule above, `true` always splits and `false` never does. When a symbol was split, the result names its units.
