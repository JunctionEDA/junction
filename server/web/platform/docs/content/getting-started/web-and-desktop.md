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

The desktop app is KiCad 10 with Junction's collaboration built in. Download it from [junctioneda.com/download](https://junctioneda.com/download) for macOS, Windows or Linux. From then on it [keeps itself up to date](/docs/reference/desktop-updates).

- **Sign in** from the project manager; the app opens your browser once to confirm.
- The **Online Projects** pane on the right of the project manager lists your projects, shared projects and Trash. Open one and it is downloaded to a local folder and stays linked.
- **Publish Project Online** (File menu or the pane) puts a local KiCad project online.
- Inside the editors, the **File** menu has the collaboration entries: Add Collaborators, Join Shared Project, Copy Invite Link, Comments, Follow, History, Compare and GitHub Sync.

## Working offline

The desktop app keeps working when the connection drops. Your edits are queued and the status bar says **Collaboration: offline · N edits to send**. When you are back online they are merged with what others did in the meantime. Save before you close the app offline: saved work is merged on the next start, unsaved work is lost as it would be in any program.

## What runs where

The schematic and board editors, sharing, comments, history and GitHub sync are in both. So are almost all of Junction's board tools, at the same menu entries:

| Menu | In the desktop app too |
|---|---|
| Inspect | [Power Integrity](/docs/analysis/signal-power-integrity) (DC drop and AC impedance), [Thermal Map](/docs/analysis/thermal-map), [3D Thermal Simulation](/docs/analysis/thermal-3d), [Signal Integrity](/docs/analysis/signal-power-integrity) with [waveforms, eyes and DDR timing](/docs/analysis/signal-waveforms), [EM simulation](/docs/analysis/em-simulation), [Manufacturing Checks, Clearance Matrix and Reliability](/docs/analysis/manufacturing-checks), [Off-Grid Items](/docs/design/off-grid), [Printed Electronics](/docs/design/printed-electronics), [Design Rule Sets, Library Drift and Live DRC](/docs/design/rules-tools), [Constraint Manager](/docs/design/constraint-manager), [Requirements](/docs/collaboration/requirements) with [design assertions](/docs/collaboration/design-assertions), [3D Body Clearance](/docs/analysis/body-clearance), [AR Inspect](/docs/analysis/ar-inspect), [exposed copper in Board Statistics](/docs/analysis/exposed-copper) |
| Route | [Autoroute](/docs/design/autorouter), [Sketch Route and Route Bus](/docs/design/sketch-route), [Route Planner](/docs/design/route-planner), [ActiveRoute and Route Multiple Tracks](/docs/design/active-route), [Fanout BGA](/docs/design/bga-fanout), [Retrace](/docs/design/layout-tools), [Assign Net by Clicking](/docs/design/assign-net), [Tune Match Group](/docs/design/constraint-manager) |
| Place, Edit | [Sketch Placement](/docs/design/sketch-route), [Align Vias and Holes to Part Centres](/docs/design/align-to-part-centres), [snap to pad edges](/docs/design/pad-edge-snap), [Split into Units](/docs/design/split-into-units) in the symbol editor |
| Tools | [Testpoint Manager, pin and gate swaps, Auto Place](/docs/design/testpoints), [BOM with vendor prices and Part Libraries](/docs/design/vendor-parts), [Enclosure from Board](/docs/design/enclosure), [Reuse Past Layout](/docs/design/layout-reuse), [Layout Candidates](/docs/design/layout-candidates) |
| File | [Panelize](/docs/fab/panelize) (panels of different boards too), [New Symbol / Footprint from Datasheet](/docs/design/part-from-datasheet) in the symbol and footprint editors |
| View | [Main Path View](/docs/design/main-path-view), the Design Blocks pane's [Library](/docs/design/library) (Junction Library in the desktop tree), blocks that keep their board layout through Update PCB |
| Help | [Report a bug with a screen recording](/docs/reference/record-bug-report) and **Getting Started with Junction**, which opens [Your first project](/docs/getting-started/first-project) |

The desktop and the browser run these on the same C++ code, so both give the same answer. A few tools are still in the web editor only, among them the project chat, Mechanical CAD part studios and assemblies, project releases and PLM webhooks, database libraries, Gerber import, HDI setup, rigid-flex, embedded components and the drawing editor. You can always open the same project in the browser next to the desktop app to use them.

In the web editor, a menu entry that only runs in the desktop app is shown dimmed and says so when you hover it.
