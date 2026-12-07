---
title: Library drift report
summary: Check every symbol or footprint of a design against its library at once, including Description and the other fields.
section: design
order: 63
new: true
where: Inspect > Library Drift Report... (schematic and board editors)
keywords: [library, drift, compare, out of date, update, symbol, footprint, mismatch, sync, description, datasheet, library parity]
---

Libraries change after a design uses them. **Compare Symbol with Library** and **Compare Footprint with Library** answer for one part at a time. The drift report checks the whole design in one go.

1. Choose **Inspect → Library Drift Report...**. In the schematic it reads every sheet. On the board it reads every footprint.
2. Each library item that has drifted is listed once, with the parts that use it and what differs.
3. Choose **Update Symbols from Library...** or **Update Footprints from Library...** to bring them up to date, or **Save...** to keep the report as a text file.

What the report finds:

- **Differs from library**: the symbol's graphics, pins, flags or fields, or the footprint's pads and graphics, are no longer what the library has. For symbols it also compares each part's **Description**, **Datasheet** and other library fields, and names the parts whose text differs. Reference, Value and Footprint are left out because a design sets those per part.
- **Not in library**: the library no longer has the item, for example after a rename.
- **Library missing**: the library isn't in the project's or the global library table, or its files can't be found.

Tick **Also list ... that match their library** to see everything that was checked.

Symbols are compared with the settings in **Schematic Setup → Compare Symbol with Library**, so you can choose what counts as a difference.

> [!tip]
> The assistant can run the report too: `run_checks` with `library_drift: true`.

## In the desktop app

The desktop board editor has **Inspect → Library Drift Report...** for its footprints: the same list, worst first, with the same lines KiCad's own **Compare Footprint with Library** reports, grouped per footprint and naming the parts a line is about when it is not all of them. **Update Footprints from Library...** opens KiCad's update dialog and **Save...** writes the report as text.
