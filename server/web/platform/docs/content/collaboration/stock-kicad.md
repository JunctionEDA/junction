---
title: Join from stock KiCad
summary: The Junction plugin lets someone in ordinary KiCad 10 edit a Junction board live with the people in the browser and the desktop app.
section: collab
order: 2
new: true
where: KiCad PCB Editor toolbar → Junction button (after installing the plugin)
keywords: [kicad, stock kicad, plugin, ipc, api, kicad 10, live, collaboration, pcm, plugin and content manager, interop, teammate, external]
---
Not everyone on a project has to switch to Junction. Someone who keeps using ordinary KiCad 10 can install the
Junction plugin and edit the same board live: their edits reach everyone within a second or two, and everyone
else's edits land in their KiCad.

![Stock KiCad (left) and the Junction web editor (right) on the same board. The web editor shows where the stock KiCad user is working](stock-kicad-live.webp)

## Install the plugin

1. Download it from [junctioneda.com/download/kicad-plugin](/download/kicad-plugin) (a zip).
2. In KiCad, open **Plugin and Content Manager**, press **Install from File…** and pick the zip.
3. Turn on KiCad's API server: **Preferences → Preferences → Plugins → Enable KiCad API**, then restart KiCad.
   KiCad installs the plugin's Python packages the first time it runs.

The plugin needs KiCad 10.0 or later.

## Join a project

1. Open the board in KiCad's **PCB Editor** and press the **Junction** button in the top toolbar.
   The plugin opens its panel in your browser.
2. **Sign in** with your Junction account (the same sign-in page as the desktop app).
3. Pick the online project the board belongs to. If you don't have the files yet, **Download** fetches the
   project into Documents/Junction and links it; open that board and press the button again.

The link is kept beside the board (`<project>.collab/link.json`, the same file the Junction desktop app writes),
so next time the button joins straight away.

## While you are live

- Your edits are sent as you make them: moves, new and deleted tracks, vias, zones, footprints, text, graphics.
- Other people's edits appear in your KiCad as they make them. Each batch is one step on KiCad's undo list.
- The others see you in the **Collaborators** pane as *in KiCad*, with your selection outlined and a pointer
  where your selection is.
- The board is saved to disk a few seconds after things settle, so the file always matches the online version.
- When someone asks for zones to be refilled and nobody has the Junction desktop app open, your KiCad does the
  fill and sends the result.

## Working offline

Leave (or close KiCad) and keep editing. The next time you press the button, the plugin compares the board with
what it last sent and with what changed online meanwhile: your offline edits are sent, the online ones are loaded.
If the same item changed on both sides, the online version wins.

## What stock KiCad cannot do

KiCad's API is smaller than Junction's own link, so a few things are different from the Junction apps:

- **Boards only.** KiCad 10 has no API for the Schematic Editor, so schematics are not shared live from stock KiCad.
  Edit them in the browser or the Junction desktop app.
- **No live pointers or drag ghosts from stock KiCad**, and other people's pointers are not drawn inside stock
  KiCad. The panel lists who is in the document.
- **Board settings, layers and design rules** are not sent from stock KiCad. Change them in Junction.
- **Tuning patterns and other generated items** stay in the online board but are not shown in stock KiCad.
- Details KiCad's API does not carry are never lost: the server lays
  your change over the online item and keeps everything else.

## MCP

The AI tools see a stock KiCad user like anyone else: `get_selection` returns what they have selected and labels
them *stock KiCad*.
