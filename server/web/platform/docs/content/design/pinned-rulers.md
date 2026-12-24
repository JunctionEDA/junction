---
title: Pinned rulers
summary: Keep a measurement on the board while you work, instead of losing it when you leave the Measure tool.
section: design
order: 14
new: true
where: Inspect > Measure Tool, then P; View > Pin Ruler; View > Clear Pinned Rulers
keywords: [measure, ruler, pin, distance, dimension, clearance, keep measurement]
---

The Measure tool's ruler disappears as soon as you click again or pick another tool. Pin it and it stays on the canvas, so you can keep an eye on a gap while you move parts around.

## Pinning a ruler

1. Choose **Inspect > Measure Tool** (or press [[Ctrl+Shift+M]]).
2. Click the start point, then click the end point to freeze the ruler.
3. Press [[P]], or choose **View > Pin Ruler**.

A pinned ruler is drawn like the live one, with its length, its X and Y and its angle. It stays when you switch tools, zoom or pan, and when you come back to the board later.

## Removing rulers

- With the Measure tool, put the cursor on a pinned ruler and press [[Delete]] to remove that one.
- **View > Clear Pinned Rulers** removes them all.

Pinned rulers are yours only. They are kept per board in this browser and are not saved in the design, so they never reach plots or Gerbers. When you need a measurement in the design itself, place a dimension with **Place > Draw Dimensions**.

## From the AI

When you have the board open, the MCP tool `get_selection` lists your pinned rulers with their ends and lengths, so you can ask the AI about "this distance".
