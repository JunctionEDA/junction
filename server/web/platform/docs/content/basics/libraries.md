---
title: Symbols, footprints and libraries
summary: Make your own symbols and footprints, and manage the libraries a project uses.
section: basics
order: 13
track: basics
keywords: [symbol editor, footprint editor, library, lib table, kicad_sym, pretty, custom part, footprint wizard, pads]
---
When a part is not in any library, draw it.

## Symbol Editor

**Tools → Symbol Editor**. Make a new symbol in a library, add **pins** ([[P]]) with numbers and names that match the datasheet, draw a body rectangle, and set the fields (reference prefix like `U`, value, footprint, datasheet). Pin numbers must match the footprint's pad numbers.

![The Symbol Editor](sch-symbol-editor.webp)

## Footprint Editor

**Tools → Footprint Editor** (from the board). Add **pads** with the sizes and spacing from the datasheet's land pattern, a **courtyard** (the keep-out around the part), a **silkscreen** outline and pin 1 mark, and the fab layer outline. **Place → Footprint Wizard**-style generators make standard packages (QFN, SOIC, BGA, chip parts) from a few numbers, using IPC-7351 rules.

![The Footprint Editor](pcb-footprint-editor.webp)

## Library tables

**Preferences → Manage Symbol Libraries / Manage Footprint Libraries** list the libraries a project can use. Libraries stored in the project travel with it, so collaborators and the factory get the same parts.

![Preferences → Manage Symbol Libraries](sch-lib-table.webp)

> [!kicad]
> In Junction, project libraries are stored online with the project and shared with everyone in it. [Vendor parts](/docs/design/vendor-parts) can fill them for you.
