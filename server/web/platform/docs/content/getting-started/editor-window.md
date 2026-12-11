---
title: The editor window
summary: A tour of the editor: menus, toolbars, panes, tabs, the status bar and the collaboration controls.
section: start
order: 4
keywords: [interface, ui, toolbar, panes, dock, layout, reopen, closed panel, closed pane, tabs, status bar, menu, presence, avatars, touch, phone, tablet, mobile, pan, pinch]
---
![The board editor in the browser](editor-pcb.webp)

## Top bar

From left to right: the **Junction** menu (projects, Explore, part libraries, plugins, GitHub, AI connections, your account), KiCad's menu bar (**File, Edit, View, Place, Route, Inspect, Tools, Preferences, Help**), then the people in the project, **Chat**, **AI** and **Share**.

![The top bar: Junction menu, KiCad menus, the project, search, Chat and AI](ew-top-bar.webp)

## Document tabs

Below the menus are the project's tabs: **Home**, each PCB (with its schematic, board and BOM inside), and any part studios, assemblies or drawings. Press **+** to add a document.

## Toolbars

As in KiCad: the main toolbar along the top, display options down the left, and drawing and placing tools down the right. Hover a button to see its name and hotkey.

![The drawing and placing tools on the right](ew-right-toolbar.webp)

## Panes

Panes dock at the sides and the bottom. **View → Panels** shows or hides them:

![View → Panels](ew-panels-menu.webp)

- **Properties** of the selection, **Layers** (Appearance), **Selection Filter**, **Net Inspector**, **Search**, **Hierarchy** (schematic).
- Junction's own: **Collaborators**, **Comments**, **History** and **Chat**.

Drag a pane's tab to move it; the layout is remembered per browser.

Closed a pane by mistake? **View → Reopen Last Closed Panel** ([[Alt+Shift+T]]) brings back the pane you closed last, like reopening a closed browser tab. In the desktop app **View → Closed Panels** also lists every closed pane, the last closed first, including Junction's **History**; pick one to show it again.

## Status bar

Coordinates, grid, zoom, the current layer, and messages. When a schematic has changes the board has not picked up yet, **Tools → Update PCB from Schematic** gets a pulsing red dot.

![The status bar](ew-status-bar.webp)

## On a phone or tablet

The canvas follows the usual touch gestures in a mobile browser:

- **Drag one finger** to pan. It never draws a selection box or moves a part, even when the drag starts on one.
- **Pinch two fingers** to zoom about the point between them.
- **Tap** to click: select an item, place a point with a drawing tool, or drop an item that is moving. Two quick taps are a double click, which opens properties or enters a sheet.
- **Hold a finger** still to open the context menu.

A mouse, trackpad or pen keeps the desktop behaviour.

## Command search

Press [[Ctrl+K]] to run any command by typing its name. See [Command search](/docs/getting-started/command-search).
