---
title: Free pads
summary: Drop a single pad anywhere on the board, with no component behind it, for test points, contact pads or mounting pads.
section: design
order: 64
new: true
where: Place > Free Pad (board editor)
keywords: [free pad, pad, standalone pad, test point, contact, mounting, ground pad, no footprint, place pad]
---

Sometimes a board needs just a pad: a test or probe point, a spring contact, a ground pad for a shield. With **Free Pad** you place one without making a footprint or adding a symbol to the schematic.

1. Choose **Place → Free Pad**.
2. Click where each pad goes. The tool stays on until you press Escape.
3. Select a pad and press **E** to change its size, shape, layer or net, or give it a drill to make it a plated through-hole pad.

How it works:

- A pad goes on the active copper side (top or bottom). An inner layer places it on top.
- Each pad is a one-pad footprint named **PAD1**, **PAD2** and so on. It is marked *board only*, so **Update PCB from Schematic** leaves it alone and the parity check doesn't flag it.
- Free pads are left out of the BOM and the position files.
- The board is still a plain KiCad board: the desktop app opens, checks and plots free pads like any footprint.

To put a pad on a net, use **Route → Assign Net by Clicking**, or set the net in the pad's properties.

> [!tip]
> The assistant can place them too: `apply_changes` with `{op: "free_pad", x, y, net: "GND", size: 1.5}` (add `drill` for a through-hole pad).
