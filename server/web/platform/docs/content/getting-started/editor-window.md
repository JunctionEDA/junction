---
title: The editor window
summary: A tour of the editor: menus, toolbars, panes, tabs, the status bar and the collaboration controls.
section: start
order: 4
keywords: [interface, ui, toolbar, panes, dock, layout, tabs, status bar, menu, presence, avatars]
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

## Status bar

Coordinates, grid, zoom, the current layer, and messages. When a schematic has changes the board has not picked up yet, **Tools → Update PCB from Schematic** gets a pulsing red dot.

![The status bar](ew-status-bar.webp)

## Command search

Press [[Ctrl+K]] to run any command by typing its name. See [Command search](/docs/getting-started/command-search).
