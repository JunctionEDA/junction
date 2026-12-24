---
title: Assign a net by clicking
summary: Take a net from a pad or track, then click tracks, vias, zones and copper shapes to put them on it.
section: design
order: 12
new: true
where: Route > Assign Net by Clicking; right-click > Net Inspection Tools > Assign Net by Clicking
keywords: [net, assign net, set net, via net, stitching, zone net, eyedropper, altium]
---

A stitching via dropped with no net, a zone drawn on the wrong net or a copper shape that should be ground: instead of opening each item's properties, pick the net once and click the items.

## Using it

1. Select a pad, track, via or zone that is already on the net you want, or select nothing.
2. Choose **Route > Assign Net by Clicking**. With nothing selected, click a pad, track or via to take its net.
3. Click each track, via, zone or copper shape that should be on that net. Each click is its own undo step.
4. Press [[Esc]] when you are done.

The prompt next to the cursor names the net you are assigning.

## What can take a net

| Item | Takes the net |
| --- | --- |
| Tracks and arcs | Yes |
| Vias | Yes |
| Zones | Yes (rule areas have no net) |
| Lines, rectangles, circles and polygons on a copper layer | Yes |
| Pads | No: a pad's net comes from the schematic, through **Update PCB from Schematic** |

Changing a track's net doesn't move it. Run the DRC afterwards to see whether the new net now shorts something.

## In the desktop app

The desktop board editor has the same **Route → Assign Net by Clicking**: the net comes from the selection or from the first pad, track, via or zone you click, each later click puts that item on the net as its own undo step, and [[Esc]] stops. The status bar names the net you are assigning.

## From the AI and scripts

The `set_net` edit of the MCP tool `apply_changes` takes `ids` (from `get_items`) and `net`, and puts those tracks, vias, zones and copper shapes on the net. In Python, use `board.set_net([via_id], "GND")`.
