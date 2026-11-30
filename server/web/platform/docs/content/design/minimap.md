---
title: Minimap
summary: A small overview of the whole board or sheet in the corner of the canvas, with the part on screen framed. Click it to jump there.
section: design
order: 15
new: true
where: View > Show Minimap (board and schematic editors)
keywords: [minimap, overview, bird's eye, world view, navigator, pan, zoom]
---

On a large board it's easy to lose track of where you are. The minimap shows the whole board, or the whole sheet in the schematic editor, in the bottom-right corner of the canvas. An orange frame marks the part you are looking at.

## Using it

- Choose **View > Show Minimap** to turn it on or off. The setting is kept for you in this browser.
- Click anywhere in the minimap to centre the view there, or drag to pan continuously.
- Scroll over the minimap to zoom the main view in and out.

The frame follows every pan and zoom at once. The picture itself catches up a moment after the design changes, so it never slows down editing.

> [!note]
> Coming from Allegro or Altium? This is the World View / board overview window.

## From the AI

The AI doesn't need a minimap. The MCP tool `render_view` draws the whole board, or any area of it, as a picture.
