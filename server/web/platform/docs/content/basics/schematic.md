---
title: Drawing a schematic
summary: Place symbols, wire them, add power and labels, and keep the drawing readable.
section: basics
order: 2
track: basics
keywords: [schematic, select pin, pin properties, place symbol, wire, label, power, ground, junction, no connect, hierarchical sheet, eeschema]
---
Open the schematic from the project's PCB tab. The sheet with its title block is your page.

![A schematic in the web editor](editor-sch.webp)

## Place parts

**Place → Place Symbols** ([[A]]) opens the symbol chooser. Search by name or description ("resistor", "LED", "STM32"), pick one and click to drop it. Before you click:

![Place → Place Symbols](sch-place-menu.webp)

![The symbol chooser, searching for "LED"](sch-symbol-chooser.webp)

- [[R]] rotates, [[X]] and [[Y]] mirror.
- [[Esc]] puts it back.

The KiCad libraries have generic parts (`Device:R`, `Device:C`, `Device:LED`) and thousands of real chips. Junction can also pull real parts from distributors, see [Vendor parts](/docs/design/vendor-parts).

## Power and ground

**Place → Place Power Symbols** ([[P]]) places power symbols such as `GND`, `+3V3`, `+5V`. Every power symbol with the same name is the same net, everywhere on every sheet, so you do not have to draw a wire to every ground pin.

![Power symbols: +3.3V at the top, GND at the bottom](sch-power.webp)

## Wires

**Place → Draw Wires** ([[W]]). Click on a pin to start, click to bend, double-click (or click another pin) to finish. A wire only connects where its end lands exactly on a pin or another wire: a dot (a **junction**) shows a real T-connection. Wires that just cross are not connected.

![Wires; the dot is a junction where three wires meet](sch-wire.webp)

## Labels instead of long wires

A **label** ([[L]]) names a net. Two labels with the same text on one sheet are connected, so you can join far-apart pins without a wire across the page. **Global labels** ([[Ctrl+L]]) connect across every sheet.

![Net labels (GPIO0, GPIO1, ...) join pins without wires](sch-labels.webp)

## Pins you leave open

Put a **No Connect** flag ([[Q]]) on a pin you leave unconnected on purpose; the electrical check will then not complain about it.

![No Connect flags (the blue crosses) on unused pins](sch-no-connect.webp)

## Edit what you placed

- [[E]] edits the item under the cursor: a symbol's reference, value, footprint and other fields.
- [[M]] moves, [[G]] drags with wires attached, [[Del]] deletes, [[Ctrl+D]] duplicates.
- [[Ctrl+Z]] undoes, [[Ctrl+Shift+Z]] redoes.

## Selecting a single pin

As in KiCad, a click on a symbol's pin (its line, number or name) selects just that pin, not the whole symbol. The Properties panel then shows the pin, and [[Shift]]-click adds more pins. A click on the very end of an unconnected pin starts a wire instead.

- A double-click on a pin, or [[E]] with one pin selected, opens the symbol's properties, where the pin table is.
- Dragging a selected pin moves its symbol.
- To make a pin click select the whole symbol, turn on **Preferences > Schematic Editor > Editing Options > Clicking on a pin selects the symbol**, or untick **Pins** in the Selection Filter.

## Bigger designs: sheets

**Place → Draw Hierarchical Sheets** ([[S]]) makes a box that holds another schematic page. Use one sheet per block (power, MCU, USB) and join them with hierarchical labels and sheet pins. Double-click a sheet to go into it; [[Alt+Backspace]] goes back up.

![Place → Draw Hierarchical Sheets](sch-sheet-menu.webp)

> [!tip]
> Draw like a datasheet: inputs on the left, outputs on the right, power up, ground down, decoupling capacitors next to the chip they belong to.
