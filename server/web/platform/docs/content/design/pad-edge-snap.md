---
title: Snap to pad edges
summary: The cursor snaps onto the edge of a pad, not only its centre and corners, so a track or line can start exactly on the copper's edge.
section: design
order: 12
new: true
where: Preferences → PCB Editor → Snapping → Object Snapping
keywords: [snap, pad edge, magnetic, outline, cursor, easyeda, edge snap]
---

When pads capture the cursor (**Preferences → PCB Editor → Snapping → Object Snapping**, the pads option set to **Always**), the cursor snaps to:

- the pad's centre;
- its corners, the middle of each side, and a round pad's quadrants;
- and now **any point on the pad's edge** within a few pixels of the cursor.

A corner or side midpoint near the cursor still wins, so those stay easy to hit. The edge snap works just inside and just outside the pad, and follows round, oval and rounded pads exactly.

Use it to start a line, a dimension or a keep-out exactly on a pad's edge, or to measure from it with the measure tool.

## In the desktop app

The desktop board editor snaps to pad edges the same way, with the same magnetic setting.

> [!note]
> The desktop app has this too, with the same snapping preference, running the same code as the browser.
