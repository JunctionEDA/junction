---
title: AR Inspect
summary: See the board drawing over the live camera, find a part or a net on the real board, and flip to the bottom side.
section: analysis
order: 23
new: true
where: Inspect > AR Inspect (board editor, browser and desktop)
keywords: [ar, augmented reality, inspect, camera, bring-up, rework, debug, inspectar, overlay]
---

AR Inspect puts the board drawing on top of the camera's picture. Point a phone or laptop camera at the real board and you can see where each part and net is, which helps during bring-up, debugging and rework.

## Use it

1. Open the board and choose **Inspect > AR Inspect**. Allow the camera when the browser asks. On a phone, the back camera is used.
2. Pan and zoom the drawing until it lies on the real board. On a phone, drag and pinch as usual.
3. Type a reference (U3) or a net (GND) in the search box and pick a result. A part is highlighted and centred; a net is highlighted everywhere.
4. Move **Opacity** to see more of the camera or more of the drawing.
5. Click **Flip** to see the bottom side, then turn the board over.
6. Click **Freeze** to hold the camera picture so you can put the phone down. Click **Live** to go back.

Click **Exit**, or choose the command again, to stop the camera.

> [!tip]
> An assistant using [MCP](/docs/ai/mcp) can call `highlight` to point things out. They show up on your AR view too, because it is the normal editor canvas.

> [!note]
> Camera access needs a secure (https) page, which junctioneda.com is. A self-hosted server on plain http cannot open the camera.

## In the desktop app

The desktop board editor has **Inspect → AR Inspect** too, as a small window in the corner of the canvas. The picture under the board stays fixed on the screen while you pan and zoom the board onto it, as in the browser.

- **Photo...** opens a photo of the board (taken from straight above works best). **Paste** uses a picture from the clipboard.
- **Camera** shows the live camera. The desktop app reads the camera through [ffmpeg](https://ffmpeg.org), which must be installed (macOS: `brew install ffmpeg`); it uses the first camera, and macOS asks once whether Junction may use it. **Freeze** holds the current frame, **Live** goes back.
- Search, **Opacity**, **Flip** (View → Flip Board View), **Clear** and **Exit** work as in the browser. The grid is hidden while AR Inspect is open.
