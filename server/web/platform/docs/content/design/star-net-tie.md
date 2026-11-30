---
title: Star net ties
summary: Join two or more nets at one point on the board, such as analog, digital and power ground, without adding a part to the schematic.
section: design
order: 21
new: true
where: Place > Star Net Tie (board editor), or right-click tracks > Create from Selection > Star Net Tie
keywords: [net tie, star ground, star point, ground split, agnd, dgnd, kelvin, sense, join nets, short nets]
---

A star point joins separate nets at one spot, for example analog, digital and power ground meeting beside the regulator. In KiCad you need a net-tie symbol in the schematic and a matching footprint with the right pad count. In Junction you place one straight on the board.

1. Select a track, via or zone of each net you want to join (two nets or more, up to 16).
2. Choose **Place → Star Net Tie**, or right-click → **Create from Selection → Star Net Tie**.
3. The tie appears at the centre of what you selected, on the active side (top or bottom copper). Move it to where the nets should meet.
4. Route each net to its own pad.

The tie is a normal KiCad net-tie footprint, so the desktop app opens, checks and plots it like any other net tie:

- one round pad per net, each on an arm out from a small copper disc in the middle
- all pads in one net-tie pad group, so the rules check lets that copper join the nets and doesn't report a short
- marked **Not in schematic**, **Exclude from BOM** and **Exclude from position files**, so it doesn't need a symbol and doesn't show up as a part to buy or place
- references `NT1`, `NT2` and so on

Copper that belongs to the nets, such as tracks and pours, still has to keep its clearance everywhere except at the tie.

> [!note]
> Update PCB from Schematic leaves board-only footprints where they are. If you rename a net in the schematic, change the net on the tie's pad as well.

> [!tip]
> The assistant places one with the `star_net_tie` op of `apply_changes`: `{op: "star_net_tie", nets: ["AGND", "DGND"], at: [x, y]}`.
