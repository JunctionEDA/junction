---
title: KiCad's exporters in the browser
summary: Gerbers, drill files, placement, IPC-2581, ODB++, netlists and Update PCB from Schematic written by the desktop app's own code, running in your browser.
section: fab
order: 6
new: true
where: Preferences > PCB Editor > KiCad Engine; File > Fabrication Outputs; File > Export; Tools > Update PCB from Schematic
keywords: [engine, wasm, webassembly, export, gerber, drill, placement, ipc-2581, odb++, ipc-d-356, gencad, specctra, dsn, idf, netlist, update pcb from schematic, older version, kicad-cli, import]
---

The desktop app writes its output files with KiCad's C++ exporters. With the [KiCad engine](/docs/analysis/kicad-engine) switched on, the web editor runs those same exporters, compiled to WebAssembly, in your browser. A Gerber made in the browser is then the Gerber the desktop makes from the same board, and it is made from the board as it is on your screen.

It is part of the engine preview, so it is off until you switch it on in **Preferences > PCB Editor > KiCad Engine**.

## What runs on the engine

| Command | With the engine on |
| --- | --- |
| File > Plot, File > Fabrication Outputs > Gerbers | KiCad's plotter in every format of the dialog: Gerber, PostScript, SVG, DXF, PDF and PNG, with the layers and options you set |
| File > Fabrication Outputs > Drill Files | KiCad's Excellon and Gerber drill writers, with the drill map |
| File > Fabrication Outputs > Component Placement | KiCad's placement writer: text, CSV or Gerber X3 |
| File > Fabrication Outputs > IPC-2581 | KiCad's IPC-2581 writer |
| File > Fabrication Outputs > ODB++ | KiCad's ODB++ writer, one package per variant or all in one |
| File > Fabrication Outputs > IPC-D-356 Netlist File | KiCad's IPC-D-356 writer |
| File > Export > Specctra DSN, GenCAD, IDFv3 | KiCad's writers, in the browser instead of on the server |
| File > Export > For Older KiCad Version | KiCad's compatibility report and the older file, for a board or a schematic |
| File > Export > Netlist (schematic) | KiCad's netlist exporters: KiCad, OrcadPCB2, CadStar, PADS, Allegro |
| Tools > Update PCB from Schematic | KiCad's netlist and KiCad's board updater |

The dialogs are the ones you know. Only the code that writes the files changes. The files download the same way: one file as itself, several as a zip laid out under the output folder.

If the engine cannot start or cannot run a job, the command runs the way it did before.

![The Fabrication Outputs menu of the board editor](fab-outputs-menu.webp)

## Update PCB from Schematic

With the engine on, **Tools > Update PCB from Schematic** works in two steps, as on the desktop:

1. KiCad's netlist exporter reads every sheet of the project as it is now and writes the netlist.
2. KiCad's board updater applies that netlist to the board. The list under **Changes to Be Applied** is the updater's own report, and **Update PCB** applies it as one undo step that everyone in the board sees.

![The Update PCB from Schematic dialog with the list of changes](pcb-update.webp)

New footprints are read from the project's libraries and the shared libraries, and are handed to the cursor when you close the dialog.

**Apply design block layouts to new groups** still runs in the editor's own updater.

## Two engines

The board engine holds your board and follows every edit. The schematic engine is a second download that starts the first time a schematic command needs it. It reads the project's sheets from the server once your own edits have arrived there.

## From the MCP and the Python harness

| Where | What |
| --- | --- |
| MCP `kicad_export` | One output written by KiCad's exporter, as a download link. `format` picks it: `gerbers`, `drill`, `position`, `svg`, `pdf`, `dxf`, `ps`, `ipc2581`, `ipc_d356`, `odb`, `gencad`, `specctra_dsn`, `idf`, `stats`, `stackup` from the board; `netlist`, `bom`, `sch_pdf`, `sch_svg`, `sch_dxf`, `sch_ps` from the schematic |
| MCP `apply_changes` with `update_from_schematic` and `engine: "kicad"` | KiCad's netlist and board updater, with its report |
| Python harness `project.kicad_export("gerbers")` | The same export from a `run_python` script |
| Python harness `board.sync(engine="kicad")` | The same update from a script |

`settings` overrides an exporter's options by the names a KiCad jobset file stores, for example `{"format": "gerber", "generate_map": true}` for `drill`.

```python
p = open_project("my-board")
p.kicad_export("gerbers", layers="F.Cu,B.Cu,F.Mask,B.Mask,Edge.Cuts")
p.kicad_export("netlist", settings={"format": "orcadpcb2"})
```

## How we know it matches

Every exporter is run on the demo projects twice: once as WebAssembly and once as a desktop build of the same source. The files are compared byte for byte, leaving out only the line that carries the time of the run. On the eleven demo projects all 33 board and schematic exports come out identical, and the desktop build's files are in turn the ones `kicad-cli` writes.

Where an output used to depend on the order things happened to sit in memory (which differs between the browser and the desktop), the order is now fixed: by position in the board, then by ID. The same change makes two desktop runs write the same file.

## Limits of the preview

- The SPICE netlists still use the editor's own writer.
- The IDF export uses the server when component heights come from 3D models, because the model library is kept there.
- Footprint pin maps are not applied by the schematic engine's netlist: pins map to pads of the same number.
