---
title: KiCad's engine in the browser
summary: Run the design rules check, zone fills, the interactive router and the exporters on the desktop app's own engine, in your browser, on the board as it is on your screen.
section: analysis
order: 8
new: true
where: Preferences > PCB Editor > KiCad Engine; Inspect > Design Rules Checker; Edit > Fill All Zones; Route > Route Single Track
keywords: [engine, wasm, webassembly, drc, zone fill, router, push and shove, drag, ratsnest, kicad, desktop, parity, offline, preview]
---

The desktop app checks and fills a board with KiCad's C++ engine. The web editor can now run that same engine, compiled to WebAssembly, inside your browser. The design rules check, zone fills and the interactive router then give what the desktop gives, and they run on the board as it is on your screen, with no round trip to the server.

It is a preview and it is off until you switch it on.

![The Design Rules Checker reporting a run on KiCad's engine in the browser](kicad-engine-drc.webp)

## Switching it on

Open **Preferences > PCB Editor > KiCad Engine** and tick **Run the design rules check, zone fills and the router on KiCad's engine in this browser**. The setting is kept in this browser and takes effect the next time you open a board.

To try it for one visit, add `?engine=wasm` to a board's address. `?engine=ts` switches it off for one visit.

The engine is downloaded once, about 6 MB, the first time a board needs it. After that your browser keeps it until a new version is published.

## What runs on it

| Command | With the engine on |
| --- | --- |
| Inspect > Design Rules Checker | KiCad's DRC. The dialog ends with "KiCad engine in the browser". |
| Edit > Fill All Zones, Fill Zone | KiCad's zone filler. The fills go to everyone in the board, as before. |
| Refill all zones before performing DRC | Fills on the engine, then checks. |
| Route Single Track, Route Differential Pair | KiCad's push and shove router lays the track. |
| Drag (45 degree mode), Drag Free Angle | KiCad's dragger moves the track or via, shoving what is in the way. |
| Plot, Drill Files, Component Placement, IPC-2581, ODB++, IPC-D-356, Specctra DSN, GenCAD, IDFv3 | KiCad's exporters write the files. See [KiCad's exporters in the browser](/docs/fab/kicad-exporters). |
| Export Netlist, Update PCB from Schematic | KiCad's netlist exporters and board updater. |
| Export > For Older KiCad Version | KiCad's compatibility report and writer, in the browser. |

The schematic parity test still compares against the schematic in the editor, and live hints while you edit are unchanged for now.

If the engine cannot start, the check runs the way it did before and the dialog says how it ran.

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
| MCP `list_nets` with `engine: "kicad"`, harness `board.nets(engine="kicad")` | KiCad's ratsnest: the connections still to route |
| MCP `kicad_export`, harness `project.kicad_export(...)` | KiCad's exporters: Gerbers, drill, placement, IPC-2581, ODB++, netlists and more |
| MCP `apply_changes` with `update_from_schematic` and `engine: "kicad"`, harness `board.sync(engine="kicad")` | KiCad's netlist and board updater |

So a rule or a fix written once in the engine reaches all of them.

## Limits of the preview

- Text set in a font that the project does not hold a file for is checked in KiCad's stroke font. Add the font to the project to check it as drawn.
- Route Selected, the autorouter and the length tuning tools still run in the editor's own router.
- The checks that Junction adds on top of KiCad's (match groups with chains, square track corners) still run in the editor's own checker.
