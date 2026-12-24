---
title: KiCad's engine in the browser
summary: The web editor checks, fills, routes, tunes and exports boards with the desktop app's own engine, running in your browser on the board as it is on your screen.
section: analysis
order: 8
new: true
where: Inspect > Design Rules Checker; Edit > Fill All Zones; Route > Route Single Track; Route > Autoroute Selected; Route > Tune Length
keywords: [engine, wasm, webassembly, drc, zone fill, router, push and shove, drag, ratsnest, teardrops, length tuning, autoroute selected, kicad, desktop, parity, offline]
---

The desktop app checks and fills a board with KiCad's C++ engine. The web editor runs that same engine, compiled to WebAssembly, inside your browser. The design rules check, zone fills, the ratsnest, the interactive router, the length tuner, teardrops and the exporters give what the desktop gives, and they run on the board as it is on your screen, with no round trip to the server.

It is on for every board. There is nothing to switch on.

![The Design Rules Checker reporting a run on KiCad's engine in the browser](kicad-engine-drc.webp)

The engine is downloaded once, the first time a board needs it. After that your browser keeps it until a new version is published. If it cannot start (an old browser, or not enough memory), the editor carries on with its own versions of these tools and says so.

`?engine=ts` in a board's address leaves the engine off for one visit, which helps when you want to compare.

## What runs on it

| Command | What runs |
| --- | --- |
| Inspect > Design Rules Checker | KiCad's DRC. The dialog ends with "KiCad engine in the browser". |
| Edit > Fill All Zones, Fill Zone | KiCad's zone filler, with the teardrops rebuilt first as on the desktop. The fills go to everyone in the board. |
| Teardrops after an edit | KiCad's teardrop manager rebuilds the teardrops of what you moved or routed, in the same undo step. |
| The ratsnest | KiCad's connectivity draws the lines, also the ones that follow a part while you move it. |
| Route Single Track, Route Differential Pair | KiCad's push and shove router lays the track. |
| Drag (45 degree mode), Drag Free Angle | KiCad's dragger moves the track or via, shoving what is in the way. |
| Route > Route Selected, Autoroute Selected | KiCad's router starts at each unrouted end of the selection. Autoroute finishes each with Attempt Finish; what it cannot finish waits for you. |
| Route > Tune Length (single track, differential pair, skew) | KiCad's length tuner places the pattern and its meanders. The status box shows the tuner's own length and target. |
| Plot, Drill Files, Component Placement, IPC-2581, ODB++, IPC-D-356, Specctra DSN, GenCAD, IDFv3 | KiCad's exporters write the files. See [KiCad's exporters in the browser](/docs/fab/kicad-exporters). |
| Export Netlist, Update PCB from Schematic | KiCad's netlist exporters and board updater. A symbol's pin map binds its pins to the footprint's pads, as on the desktop: footprints from libraries outside the project are fetched from the library service. |
| File > Import > Non-KiCad Board File, Non-KiCad Schematic | KiCad's importers read the file in your browser and the result becomes a new project. Several files at once (a board and its schematic, an Altium project with its documents) become one project the way `kicad-cli import` makes it: the board importers and the schematic importers both run, the board takes the schematic's net names, and the project file links them. An archive goes to the server's importers. |
| Export > For Older KiCad Version | KiCad's compatibility report and writer, in the browser. |
| Shapes on a layer named Keep-Out | KiCad's DRC, router and zone filler keep copper out of them (see below). |

## Routing on the engine

With the engine on, the Route tools and the track drag run KiCad's interactive router, the one the desktop app has. Every click, mouse move and key goes to the router and the canvas shows what the router shows: the track being laid, the tracks it pushes aside, collisions in green, and the clearance outline.

Everything you know from the desktop works the same way:

| Action | Key |
| --- | --- |
| Place a via and change layer | V |
| Pick the layer for the via | < |
| Switch the track posture | / |
| Undo the last segment | Backspace |
| Finish to the nearest ratsnest end | F |
| Carry on from the other end | Ctrl+E |
| End the track | End, or double click |
| Cancel | Esc |

The router mode (Highlight collisions, Shove, Walk around) and every option in **Route > Interactive Router Settings** apply. Track and via sizes come from the size selection in the toolbar, the net class and the custom rules, as on the desktop.

A finished route is one undo step and reaches everyone in the board like any edit. While you are routing, changes other people make wait and are applied when the route ends.

## How it stays in step with a live board

The engine reads the board once when it is first needed. After that every edit reaches it as a single item: your own edits, other people's, undo and redo. A board with ten thousand tracks is not read again because one track moved.

Three things make the engine read its board again, each taking about as long as opening it: a change in Board Setup, a change to the project's rules, and a font arriving that the board's text uses.

## The same engine everywhere

| Where | Engine |
| --- | --- |
| Desktop app | KiCad's C++ engine, native |
| Web editor, engine on | The same C++, as WebAssembly |
| MCP `run_checks` with `engine: "kicad"` | The same WebAssembly engine, on the live board |
| Python harness `board.check(engine="kicad")` | The same, from a `run_python` script |
| MCP `apply_changes` with a `route` edit | KiCad's router lays a track through the points you give |
| Python harness `board.push_route([...])` | The same, from a `run_python` script |
| MCP `apply_changes` with `route_selected`, `tune`, `teardrops`, `regenerate` edits | KiCad's Autoroute Selected, length tuner, teardrop manager and pattern regeneration |
| Python harness `board.autoroute_selected()`, `board.tune()`, `board.teardrops()`, `board.regenerate()` | The same, from a `run_python` script |
| MCP `list_nets` with `engine: "kicad"`, harness `board.nets(engine="kicad")` | KiCad's ratsnest: the connections still to route |
| MCP `kicad_export`, harness `project.kicad_export(...)` | KiCad's exporters: Gerbers, drill, placement, IPC-2581, ODB++, netlists and more |
| MCP `apply_changes` with `update_from_schematic` and `engine: "kicad"`, harness `board.sync(engine="kicad")` | KiCad's netlist and board updater |

So a rule or a fix written once in the engine reaches all of them.

## Keep-out shapes

Name a user layer "Keep-Out" in **Board Setup > Board Editor Layers** and every rectangle, circle, polygon, line or arc you draw on it keeps tracks, vias, pads and copper pours out, on every copper layer. "F.Keep-Out" or "Top Keep-Out" limits it to the front copper, "B.Keep-Out" or "Bottom Keep-Out" to the back, "In1.Cu Keep-Out" to that layer. A line or arc is a barrier as wide as its stroke. The engine treats each shape as a keep-out rule area, so the checker reports copper inside it, the router goes round it and pours leave it empty.

## Limits

- Text set in a font that the project does not hold a file for is checked in KiCad's stroke font. Add the font to the project to check it as drawn.
- The checks that Junction adds on top of KiCad's (match groups with chains, square track corners) run in the editor's own checker.
- The whole-board autorouter (Route > Autoroute) is Junction's own and runs in the editor.
