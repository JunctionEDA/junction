---
title: How the board is drawn (WebGL)
summary: The browser draws the board with WebGL2, so zooming and panning only move the picture on the GPU. It falls back to the 2D canvas by itself when it has to, and you can force either one.
section: reference
order: 10
new: true
where: Board editor, in the browser
keywords: [webgl, webgl2, gpu, renderer, canvas, zoom, lag, slow, firefox, performance, smooth, graphics]
---

In the browser the board editor draws your board with **WebGL2**, the way KiCad's desktop app draws it with OpenGL. The board is turned into one list of shapes (tracks, arcs, pads, zones, text) once, and the graphics card draws that list each frame. Zooming and panning only change where it is drawn, so they stay smooth on big boards, in Firefox as well as Chrome and Safari.

When you select, move, edit or delete something, or a collaborator does, only the shapes of what changed are made again, so a click or a drag costs a few milliseconds even on a big board. Highlighting a net only changes how the rest is shaded. Changing a setting that touches the whole board, like the colour theme or a layer's visibility, makes the whole list again.

## When it uses the 2D canvas

The editor switches to the 2D canvas on its own when:

- your browser or graphics card has no WebGL2,
- the graphics card resets (the drawing comes back once it does),
- the board has something WebGL doesn't draw yet, like a picture on the board.

Schematics, plots, printing and board thumbnails always use the 2D canvas. Both draw the same thing; edges can differ by a pixel of antialiasing.

## Forcing one or the other

Add `?renderer=canvas` to the editor's address to use the 2D canvas, or `?renderer=webgl` to use WebGL. To keep the choice, run this in the browser console:

    localStorage.setItem("junction.renderer", "canvas")

and `localStorage.removeItem("junction.renderer")` to go back to the default.
