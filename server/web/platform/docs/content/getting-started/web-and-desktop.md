---
title: Web editor and desktop app
summary: The same projects in the browser and in the desktop app, how they differ, and installing the app.
section: start
order: 3
keywords: [desktop, install, download, mac, windows, linux, browser, offline, app, online projects]
---
Junction runs in two places, and both work on the same online projects at the same time. Someone in the browser and someone in the desktop app see each other's cursors and edits live.

## In the browser

Open [junctioneda.com](https://junctioneda.com) in a current Chrome, Edge, Firefox or Safari. Nothing to install. The web editor is a port of KiCad's schematic and board editors, symbol and footprint editors, 3D viewer and most dialogs, so the menus, hotkeys and behaviour match the desktop. It also works on a tablet.

## The desktop app

The desktop app is KiCad 10 with Junction's collaboration built in. Download it from [junctioneda.com/download](https://junctioneda.com/download) for macOS, Windows or Linux.

- **Sign in** from the project manager; the app opens your browser once to confirm.
- The **Online Projects** pane on the right of the project manager lists your projects, shared projects and Trash. Open one and it is downloaded to a local folder and stays linked.
- **Publish Project Online** (File menu or the pane) puts a local KiCad project online.
- Inside the editors, the **File** menu has the collaboration entries: Add Collaborators, Join Shared Project, Copy Invite Link, Comments, Follow, History, Compare and GitHub Sync.

## Working offline

The desktop app keeps working when the connection drops. Your edits are queued and the status bar says **Collaboration: offline · N edits to send**. When you are back online they are merged with what others did in the meantime. Save before you close the app offline: saved work is merged on the next start, unsaved work is lost as it would be in any program.

## What runs where

The schematic and board editors, sharing, comments, history and GitHub sync are in both. Some of Junction's newer tools are built in the web editor first, among them the project chat, Mechanical CAD part studios and assemblies, and many of the tools on the [What's new](/docs/whats-new) list. You can always open the same project in the browser next to the desktop app to use them.

In the web editor, a menu entry that only runs in the desktop app is shown dimmed and says so when you hover it.
