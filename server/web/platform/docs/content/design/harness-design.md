---
title: Harness design
summary: Draw the wiring between connectors, define wires and cables, and get the harness drawing, the cut list and the harness BOM.
section: design
order: 61
new: true
where: + → Harness
keywords: [harness, cable, wire, wiring diagram, cut list, crimp, terminal, splice, AWG, BOM, cable drawing]
---

A **harness** (a `.jhar` document) is the cables between boards and the rest of the product: connectors, splices,
wires with colour, gauge and length, cables that carry them, and the small parts. It draws the wiring diagram,
the harness layout with the wire cut list, and the harness BOM.

## Make a harness

Use **+ → Harness** on the tab bar, or **Place → Add Harness...** in a [system](/docs/design/multi-board-systems).
The Harness Editor opens on the **Wiring Diagram**.

1. **Place → Add Connector...** ([[A]]). When the connector plugs into a board, pick the board and its connector:
   the harness connector takes that connector's pins, and each pin is named with the board's net.
2. Add the other end the same way, or give a pin count for a connector that goes off the boards.
3. **Place → Wire Connectors Pin to Pin...** wires two connectors straight (or reversed) in one step, with the
   gauge, length and colour. To add one wire, pick **Add Wire** ([[W]]), click a pin, then another.
4. **Place → Add Splice** ([[S]]) joins several wires in one point.
5. **Place → Add Cable...** puts the selected wires in a cable (cores, shield, part number).

Drag connectors to arrange the diagram. Select anything to edit it on the right.

> [!tip]
> Wire colours use the IEC 60757 codes: `RD`, `BK`, `BU`, `GNYE`, and a stripe as `WH/BU`. The gauge is AWG; the
> properties show the section in mm² and the current a bundled wire of that gauge carries.

## Checks

**Inspect → Check Harness** finds wires to pins that are not there, two wires on one crimp, pins left open,
missing part numbers, cables with more wires than cores, and wires that join two different board nets.

## The drawing and the lists

The tabs **Sheet 1** to **Sheet 3** are the harness drawing, in a KiCad title block:

- **Diagram**: the connectors with their pin tables and the wires between them.
- **Layout**: the branches with their lengths, and the wire cut list (length plus the strip allowance).
- **BOM**: housings, terminals per pin, splices, wire per gauge and colour by length, cables and parts.

The **Cut List** and **BOM** panels at the bottom show the same lists. **File** exports the drawing as PDF and both
lists as CSV. The title block and strip allowance are in **File → Title Block...** and the harness properties.

> [!kicad]
> KiCad draws no harnesses: wiring is usually a separate tool, with nothing tying it to the boards' nets.

## From the assistant and Python

The `harnesses` MCP tool (`create`, `edit`, `check`, `bom`, `wires`, `render`, `export`) and `get_bom` with
`harness` cover it. In a script:

```python
h = project.new_harness("Cable", title="Main to sensor")
h.add_connector("X1", mates={"board": "main", "ref": "J2"}, mpn="22-01-3047")
h.add_connector("X2", pins=4, mpn="22-01-3047")
h.wire_all("X1", "X2", gauge=24, length=300)
h.export("pdf")
```
