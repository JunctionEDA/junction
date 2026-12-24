---
title: Manufacturing checks
summary: Factory presets for your design rules, and design-for-assembly checks KiCad's DRC does not have.
section: analysis
order: 1
new: true
where: Inspect → Manufacturing Checks...
keywords: [dfm, dfa, manufacturing, assembly, fab presets, jlcpcb, pcbway, osh park, capabilities, tombstone, via in pad, fiducials, part to edge]
---
**Inspect → Manufacturing Checks...** does two things. It is in the browser editor and in the desktop board editor.

![Inspect → Manufacturing Checks](an-manufacturing-checks.webp)

## Factory presets

Pick your factory (JLCPCB 2 or 4 layer, PCBWay, OSH Park) and Junction sets the board's minimums to what it can make: track and space, drill, annular ring, via size, hole to hole, copper to edge. They are written to the project and a managed block of custom rules, so the regular [DRC](/docs/basics/drc) and desktop KiCad check against them.

## Assembly checks

Checks for problems at assembly that are not rule violations:

| Check | Finds |
|---|---|
| Part to edge | Parts too close to the board edge for the assembler to hold the panel (USB-C overhangs and edge connectors that cross the edge on purpose are left alone) |
| Via in pad | Vias in SMD pads that will wick solder away |
| Tombstoning | Tiny passives (0402 and smaller) whose two pads connect to very different amounts of copper |
| Fiducials | Boards with parts on a side and no fiducials there |
| Two-sided | Parts on both sides, which costs a second assembly pass |

Click a finding to zoom to it.

## In the desktop app

The desktop board editor has the same **Inspect → Manufacturing Checks...**, laid out like the browser's: the factory and its minimums beside the board's on the left, the assembly checks and what they find on the right.

- **Apply Fab Rules** sets the board's minimums (Board Setup → Constraints) and writes the same managed block of custom rules into the project's `.kicad_dru`, so a board set up in either app reads the same in the other. Save the board to keep the new minimums.
- **Run Assembly Checks** runs the browser's checks, ported to C++ and compared with it on real boards. Each finding is marked on the board; click one to select its parts and zoom to it.

The MCP tool `run_checks` with `dfa: true` gives the same findings.
