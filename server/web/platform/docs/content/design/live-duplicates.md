---
title: Live duplicate references and locked references
summary: A reference used twice is marked on the schematic as you edit, and resetting the annotation leaves locked symbols' references alone.
section: design
order: 20
new: true
where: Inspect > Live Duplicate References (schematic editor); Tools > Annotate Schematic > Keep references of locked symbols
keywords: [duplicate reference, duplicate designator, refdes, annotate, annotation, reset annotation, lock, locked, released parts, erc]
---

## Duplicate references, as you edit

KiCad finds two symbols with the same reference only when you run ERC or update the board. Junction checks after each of your edits on a schematic sheet. If a symbol's reference is already used anywhere in the schematic, including on another sheet, the symbol gets an ERC marker straight away. The marker goes once the clash is fixed.

The check uses the same rule as ERC (**Duplicate reference designators**), so units of one multi-unit part sharing a reference are fine. It runs while **Inspect → Live Duplicate References** is on, which it is by default. That's the same setting as **Live DRC** in the board editor.

## Locked references

Once a board is released, its reference designators are on the assembly drawings and the BOM, so they shouldn't change. Lock those symbols (select them, then right-click → **Lock**) and they'll keep their references when you renumber the rest:

1. Open **Tools → Annotate Schematic**.
2. Choose **Reset existing annotations**.
3. Leave **Keep references of locked symbols** checked.

Each locked symbol keeps its reference, and no other symbol gets its number. Uncheck the option to renumber locked symbols too. **Keep existing annotations** never changes an annotated symbol, locked or not.

The lock is KiCad's own (`locked yes` in the file), so the desktop app shows the symbols as locked too.

> [!tip]
> The assistant can annotate a sheet with the `annotate` op of `apply_changes` (`reset: true` renumbers; locked symbols are kept unless `keep_locked: false`). `run_checks` on a schematic reports duplicate references.
