---
title: Python scripting
summary: Script whole designs with the kicad_harness Python package, in Junction's sandbox or on your own machine.
section: ai
order: 3
new: true
where: MCP tool run_python
keywords: [python, script, scripting, harness, kicad_harness, automation, api, generate, run_python, board.design]
---
`kicad_harness` is a Python package that describes a design in a few lines and turns it into ordinary edits. It is how AI assistants do big jobs in one step, and you can use it yourself.

```python
sch = project.schematic()
u1 = sch.place("MCU_RaspberryPi:RP2040", ref="U1")
sch.decouple(u1, "100nF", per_pin=True)
sch.connect(u1.pin("USB_DP"), "USB_D+")
board = project.board()
board.design()      # cluster, place, route critical nets, pour, stitch, check
print(board.check())
```

## Where it runs

- **Through MCP:** the `run_python` tool runs a script in a sandbox on Junction's server, with `project`, `kh` and `parts` ready. A script that fails is rolled back, and every script is one undo step per document. Use `dry_run` to try a script first.
- **On your machine:** `kh.connect(url, token, project)` drives an online project over MCP, or point it at KiCad files on disk.

## What it covers

Placing and wiring schematics, decoupling, nets and labels, syncing to the board, outlines, rules and stackups, zones, placement and routing, checks, reviews, silkscreen, signal and power integrity, thermal, EM, fabrication outputs, drawings, panels, and parts from LCSC, Mouser, DigiKey, TI and ADI, including symbols and IPC-7351 footprints made from datasheets.

The full API reference is the MCP tool `get_design_guide` with topic `python`.
