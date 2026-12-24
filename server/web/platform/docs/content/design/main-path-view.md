---
title: Main Path View
summary: See the board as connections between its main devices, with the small parts folded away, or as its supply rails and what they feed.
section: design
order: 15
new: true
where: View → Main Path View...
keywords: [main path view, main paths, placement planning, ratsnest, device connections, bundles, power paths, supply rails, floorplan, zuken]
---

On a board with hundreds of resistors and capacitors the ratsnest is a web: it is hard to see which chips talk to which. **View → Main Path View...** draws only what matters for placing the parts.

## Main paths

The small two-pad parts (resistors, capacitors, inductors, ferrites, diodes) fold away. A connection that runs from a chip through a series resistor to another chip counts as one connection between the two chips. A capacitor to ground joins nothing. Every pair of main devices that share connections is drawn as one line between their centres, as thick as the number of connections, and listed under **Device pairs** with the count, how far apart the two stand, and the nets.

A main device is a footprint with at least three connected pads; change that under **Device: pads at least**. Give a distance under **Flag devices further apart than** to see in red the pairs that stand too far apart. Click a pair to centre the view on it.

Use it before placement to decide which devices go side by side, and after moving parts to check that the busiest pairs stand close.

## Power paths

Choose **Power paths** to see each supply rail (ground is left out) and the devices it feeds, joined along the rail. A ferrite or fuse between two rails, such as VBUS to +5V, joins them into one. Click a rail to light its devices.

## Options

- **Also draw each pin-to-pin line** adds the individual connections under the bundles.
- **Hide the ratsnest while this is open** turns the normal ratsnest off until you close the dialog.
- **Only nets** limits the view to the nets you list.

## From the AI and scripts

The MCP tool `main_paths` returns the same: the device pairs (`links`) with counts, nets and distances, each pin-to-pin line with the small parts it passes through, and in power mode the rails with their devices.

## In the desktop app

The desktop board editor has the same dialog under **View → Main Path View...**, drawn over the board. Both run the same C++ code.
