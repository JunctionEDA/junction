---
title: Sub-sheets for AI-drawn schematics
summary: An AI working through the MCP connector or a Python script can split a schematic into hierarchical sub-sheets, one per function, and the board follows.
section: ai
order: 5
new: true
where: MCP edits add_sheet and sheet_pins; project.new_sheet() in Python
keywords: [hierarchical sheet, sub-sheet, subsheet, hierarchy, sheet symbol, sheet pin, hierarchical label, global label, new_sheet, add_sheet, split schematic]
---

A design with more than two or three blocks reads better as a hierarchy: a root sheet that holds one sheet symbol per function, and a sub-sheet behind each symbol for the power supplies, the processor, the memory, each interface. The AI tools can now make that hierarchy themselves instead of drawing everything on one sheet.

## In Python

```python
power = project.new_sheet("Power", title="Power supplies")
power.build(parts, nets, groups, ports=["EN_3V3", "PGOOD"])

mcu = project.new_sheet("MCU", title="Processor")
mcu.build(mcu_parts, mcu_nets, mcu_groups, ports=["EN_3V3", "PGOOD", "SPI_SCK"])

board = project.board()
board.sync()
```

`project.new_sheet(name, title)` makes the sub-sheet's file (`power.kicad_sch`) and draws its sheet symbol on the root sheet, then returns the sub-sheet to draw on like any other sheet. `project.sheet("power")` opens it again later, `project.sheets()` lists the files and `project.schematic()` is the root sheet.

Give `build` only the parts and nets of that sheet. `ports` names the nets that carry on to other sheets, so each one ends in a label even when only one of its pins is on this sheet.

## How nets cross sheets

- **Supplies and ground** cross by their power symbols. Nothing to do.
- **Signals** cross by global labels of the same name. This is what `ports` draws, and it needs nothing on the root sheet.
- **Hierarchical labels** are there for when you want the root sheet to show the wiring between blocks. Pass `hierarchical=True` to `build`, then `root.sheet_pins("Power")` adds a pin on the sheet symbol for every hierarchical label of the sub-sheet, inputs on the left and the rest on the right. Each new pin ends in a short wire with its name, so pins of two sheets that share a name are joined on the root.

## The board

`board.sync()` reads the whole hierarchy. A reference is used once in the project, and new parts and power symbols are numbered across all sheets. To move a part from one sheet to another, remove it where it is and draw it on the other sheet: the next `board.sync()` keeps its footprint, its place and its tracks, and only updates which sheet the footprint belongs to.

## Through the MCP connector

`apply_changes` has two edits for this:

| Edit | What it does |
|---|---|
| `add_sheet` | `{name, file?, x?, y?, width?, height?}` on a schematic: makes the sub-sheet's file and draws its sheet symbol. Pass the new file as `document` to draw on it. |
| `sheet_pins` | `{sheet, ports?, labels?}` on the sheet that holds the symbol: adds a sheet pin for each hierarchical label of the sub-sheet. |

A dry run makes no file. A script that fails, or a dry run of a script, leaves no empty sheet behind. The files are ordinary KiCad hierarchical sheets, so the desktop app and stock KiCad open them as they are.
