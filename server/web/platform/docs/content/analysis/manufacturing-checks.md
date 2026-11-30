---
title: Manufacturing checks
summary: Factory presets for your design rules, and design-for-assembly checks KiCad's DRC does not have.
section: analysis
order: 1
new: true
where: Inspect → Manufacturing Checks...
keywords: [dfm, dfa, manufacturing, assembly, fab presets, jlcpcb, pcbway, osh park, capabilities, tombstone, via in pad, fiducials, part to edge]
---
**Inspect → Manufacturing Checks...** does two things.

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
