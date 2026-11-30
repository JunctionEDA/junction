---
title: Compare design variants
summary: See every part that two design variants build differently, side by side, and save the list as CSV.
section: design
order: 62
new: true
where: Tools > Variants > Compare Variants... (schematic editor)
keywords: [variant, variants, compare, diff, difference, dnp, assembly variant, bom, build option, populate]
---

When a design has several variants, such as a Lite and a Pro build, it is hard to tell from the schematic what really changes between them. Compare Variants lists it for you.

1. Open the schematic and choose **Tools → Variants → Compare Variants...**.
2. Pick the two variants to compare. Either one can be **< Default >**, the design as drawn.
3. The list shows each part that the two variants build differently, with both values side by side.

What counts as a difference:

- **Do not populate**, **Exclude from BOM**, **Exclude from board**, **Exclude from simulation** and **Exclude from position files**.
- A field one of the variants overrides, such as **Value** or a part number, when the two read differently.
- An alternate symbol one variant uses in place of the drawn one.

Parts that both variants build the same are left out. Every sheet of the schematic is read, and a sheet used more than once shows each of its references.

Choose **Export CSV...** to save the list, one line per difference, for a build sheet or a review.

> [!tip]
> The assistant can compare variants too: `get_bom` with `{variant: "Lite", compare_with: "Pro"}`.
