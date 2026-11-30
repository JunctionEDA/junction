---
title: KiCad's engine in the browser
summary: Run the design rules check and zone fills on the desktop app's own engine, in your browser, on the board as it is on your screen.
section: analysis
order: 8
new: true
where: Preferences > PCB Editor > KiCad Engine; Inspect > Design Rules Checker; Edit > Fill All Zones
keywords: [engine, wasm, webassembly, drc, zone fill, kicad, desktop, parity, offline, preview]
---

The desktop app checks and fills a board with KiCad's C++ engine. The web editor can now run that same engine, compiled to WebAssembly, inside your browser. The design rules check and zone fills then give what the desktop gives, and they run on the board as it is on your screen, with no round trip to the server.

It is a preview and it is off until you switch it on.

![The Design Rules Checker reporting a run on KiCad's engine in the browser](kicad-engine-drc.webp)

## Switching it on

Open **Preferences > PCB Editor > KiCad Engine** and tick **Run the design rules check and zone fills on KiCad's engine in this browser**. The setting is kept in this browser and takes effect the next time you open a board.

To try it for one visit, add `?engine=wasm` to a board's address. `?engine=ts` switches it off for one visit.

The engine is downloaded once, about 6 MB, the first time a board needs it. After that your browser keeps it until a new version is published.

## What runs on it

| Command | With the engine on |
| --- | --- |
| Inspect > Design Rules Checker | KiCad's DRC. The dialog ends with "KiCad engine in the browser". |
| Edit > Fill All Zones, Fill Zone | KiCad's zone filler. The fills go to everyone in the board, as before. |
| Refill all zones before performing DRC | Fills on the engine, then checks. |

The schematic parity test still compares against the schematic in the editor, and live hints while you edit are unchanged for now.

If the engine cannot start, the check runs the way it did before and the dialog says how it ran.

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

So a rule or a fix written once in the engine reaches all of them.

## Limits of the preview

- Text set in a font that the project does not hold a file for is checked in KiCad's stroke font. Add the font to the project to check it as drawn.
- The checks that Junction adds on top of KiCad's (match groups with chains, square track corners) still run in the editor's own checker.
