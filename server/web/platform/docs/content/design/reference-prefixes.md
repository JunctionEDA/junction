---
title: Reference prefixes per sheet
summary: Give each sheet its own reference prefix, such as PWR_ or MCU_, so its parts are numbered PWR_R1, PWR_C1 and so on.
section: design
order: 24
new: true
where: Sheet Properties > Reference Prefix field, then Tools > Annotate Schematic
keywords: [annotation, annotate, reference prefix, designator, sheet prefix, PWR_R1, numbering, annotation style, hierarchical]
---

On a large hierarchical design it helps to see from a reference which sheet a part is on. Give a sheet a prefix and the parts on it are numbered with it: `PWR_R1`, `PWR_C1`, `PWR_U1` on the power sheet, `MCU_R1`, `MCU_C1` on the microcontroller sheet.

1. Open the parent sheet, select the sheet symbol and edit its properties (**E**).
2. Type the prefix in the **Reference Prefix** field, for example `PWR_`. Leave it empty for no prefix.
3. Choose **Tools → Annotate Schematic** with **Entire schematic** selected.

Annotating keeps references that are already numbered, so only new parts get the prefix. To renumber the parts already on the sheet, choose **Reset existing annotations** in the dialog.

How the numbering works:

- Each prefix is numbered on its own, so `PWR_R1` and `R1` can both exist.
- The sheet-number styles (sheet number × 100 or × 1000) work with prefixes too.
- If sheets are nested, the closest sheet with a prefix wins.
- Change a sheet's prefix and reset its annotation, and the parts move to the new prefix. Locked symbols keep their references.
- Power symbols aren't affected.

The references are plain text, so the KiCad desktop app reads and keeps them. Desktop annotation doesn't add the prefix to new parts, so annotate in Junction after adding parts on the desktop.

> [!tip]
> The assistant annotates with a prefix through `apply_changes`: `{op: "annotate", reset: true, ref_prefix: "PWR_"}` on the open sheet.
