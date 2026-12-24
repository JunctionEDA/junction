---
title: Per-channel population
summary: In a multi-channel design, fit a part in one channel and leave it out of another, per design variant, from one table.
section: design
order: 66
new: true
where: Tools > Variants > Per-Channel Population... (schematic editor)
keywords: [per-channel DNP, channel, multi-channel, repeated sheet, do not populate, not fitted, variant, exclude from BOM, population]
---

When a sheet is used more than once (channel 1, channel 2 and so on), every part on it has a reference in each channel: R1 might be **R101** in channel 1 and **R201** in channel 2. **Per-Channel Population** lets you decide, channel by channel, which of those copies get fitted.

1. Add a design variant if you have none (**Tools → Variants → Add Design Variant...**). Per-channel choices live in a variant, because the default variant's Do Not Populate covers every channel at once.
2. Choose **Tools → Variants → Per-Channel Population...**.
3. Pick the variant at the top. Each part used in more than one channel is listed with one row per channel: the channel's sheet path and the reference it has there.
4. Tick **Do not populate** or **Exclude from BOM** for the channels that should leave the part out, and click **Apply**.

The filter box narrows the list by reference or value. Changes are made on every sheet at once and can be undone.

The choices are stored the way KiCad stores variant attributes, per sheet instance, so the desktop app reads them as they are. The schematic's BOM and netlist exports for that variant, `get_bom` with the variant, and **Compare Variants** all follow them, and a part left out shows its not-fitted mark on that channel's sheet while the variant is current.

> [!tip]
> The assistant can do it too: `apply_changes` with `{op: "channel_flags", ref: "R201", variant: "Lite", dnp: true}` changes only channel 2's copy of R1.
