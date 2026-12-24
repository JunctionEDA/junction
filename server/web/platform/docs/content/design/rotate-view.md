---
title: Rotate the view
summary: Turn the board on screen by quarter turns or any angle, to work on a part that sits at 45 degrees or a board that is mounted sideways, without moving anything in the design.
section: design
order: 65
new: true
where: View > Rotate View (board editor and Footprint Editor)
keywords: [rotate view, canvas rotation, turn view, rotate canvas, view angle, 45 degrees, sideways, orientation, flip board view]
---

Rotate View turns the board **on your screen only**. Nothing in the design moves, and your collaborators keep their own view.

- **View → Rotate View → Rotate View Counterclockwise** turns it a quarter turn left, **Rotate View Clockwise** a quarter turn right.
- **Rotate View by Angle...** turns it to any angle you type, for example `45` to square up a part that is placed at 45 degrees. Positive angles turn counter-clockwise, as KiCad's angles do.
- **Reset View Rotation** puts the board back the way it is designed.

The board turns about the middle of your screen, so what you were looking at stays in front of you. Rotate View works together with **Flip Board View**: you can look at the bottom side and turn it as well.

While the view is turned:

- Clicking, dragging, routing and the selection box work on the board as you see it. A box you drag on screen selects what is inside that box on screen, even at an odd angle.
- The grid, the crosshair and the cursor keys follow the board's own axes, so the snap points are the same as before.
- Net names and pad numbers stay readable; other text turns with the board.
- Coordinates in the status bar and in dialogs are still the design's coordinates.
- Opening another board starts unturned.

> [!tip]
> The assistant can draw a turned picture too: `render_view` with `rotate: 90`. When it looks at your view with `view_of`, it sees it turned the way you have it.
