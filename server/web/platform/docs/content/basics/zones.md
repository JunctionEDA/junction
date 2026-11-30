---
title: Copper zones and ground planes
summary: Fill areas with copper, usually ground, and keep them filled as you edit.
section: basics
order: 9
track: basics
keywords: [zone, pour, polygon, ground plane, fill, copper pour, thermal relief, stitching vias, keepout, rule area]
---
A **zone** is an area filled with copper connected to one net. Most boards have a ground zone on one or both sides: it gives every signal a short return path and saves routing ground at all.

## Add a ground zone

1. **Place → Draw Filled Zones** ([[Ctrl+Shift+Z]]).
2. Click inside the board. In the dialog pick the layer (B.Cu, say) and the net (`GND`).
3. Draw the shape around the whole board and double-click to close it. It can be larger than the board; it is cut to the outline.
4. Press [[B]] to fill all zones.

![The zone dialog: layer, net and fill settings](pcb-zone-dialog.webp)

The fill flows around other nets' copper with the clearance from the rules, and joins `GND` pads with small spokes (**thermal relief**) so they can still be soldered.

## Keep it whole

- Refill ([[B]]) after you move things. DRC warns when a fill is out of date.
- On a two-layer board, put ground on both sides and **stitch** them with vias along the edges and around chips.
- **Place → Draw Rule Area** makes a keep-out: no copper, no vias or no tracks in an area (under an antenna, say).

> [!kicad]
> In Junction the zone fill is a port of KiCad's own filler, so fills match the desktop exactly, and a fill done by one person shows up for everyone.
