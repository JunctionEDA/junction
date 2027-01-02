---
title: Python scripting
summary: Script whole designs with the kicad_harness Python package, in Junction's sandbox or on your own machine.
section: ai
order: 3
new: true
where: MCP tool run_python
keywords: [python, script, scripting, harness, kicad_harness, automation, api, generate, run_python, board.design]
---
`kicad_harness` is a Python package that describes a design in a few lines and turns it into ordinary edits. For example, you can start with the schematic.

```python
sch = project.schematic()
u1 = sch.place("MCU_RaspberryPi:RP2040", ref="U1")
sch.decouple(u1, "100nF", per_pin=True)
sch.connect(u1.pin("USB_DP"), "USB_D+")
sch.tidy()
print(sch.check(warnings=True))
```

Finish wiring and [review every sheet](/docs/ai/mcp#review-the-schematic-before-pcb-layout) before moving to the PCB. Through MCP, submit board edits in a separate script after verification.

```python
board = project.board()
board.design()      # cluster, place, route critical nets, pour, stitch, check
print(board.check())
```

## Where it runs

- **Through MCP:** the `run_python` tool runs a script in a sandbox on Junction's server, with `project`, `kh` and `parts` ready. A script that fails is rolled back, and every script is one undo step per document. Use `dry_run` to try a script first. In a project with several PCBs, pass `pcb` with the PCB's name (`pcb: "Motor driver"`, together with `dry_run: true` while trying it): a script that names no PCB there is refused rather than run on whichever PCB was used last.
- **On your machine:** `kh.connect(url, token, project)` drives an online project over MCP, or point it at KiCad files on disk.

## What it covers

Placing and wiring schematics, [hierarchical sub-sheets](/docs/ai/sub-sheets), decoupling, nets and labels, syncing to the board, outlines, rules and stackups, zones (with priorities, so a pour of one rail can sit inside another net's plane), changing a part's footprint, placement and routing, checks, reviews, silkscreen, signal and power integrity, thermal, EM, fabrication outputs, drawings, panels, and parts from LCSC, Mouser, DigiKey, TI and ADI, including symbols and IPC-7351 footprints made from datasheets.

The full API reference is the MCP tool `get_design_guide` with topic `python`.

## Pours on a shared layer

`board.zone(net, layer, box, priority=None)` adds a copper pour over a rectangle or a polygon. Where two nets pour on one layer, the higher priority fills first and the lower one flows round it. Left out, a pour that sits inside another net's pour gets one priority above it, and a pour that would cover another net's pour at the same priority is refused with a note to pass `priority`.

```python
board.zone("GND", layer="In2.Cu")                                   # the plane, priority 0
board.zone("+1V0", layer="In2.Cu", box=[143.6, 67.4, 157.6, 88.2])  # an island in it, priority 1
```

