---
title: Design Rules Check
summary: Check the board for clearance, width, unrouted and manufacturing problems before you order it.
section: basics
order: 10
track: basics
keywords: [drc, design rules check, clearance, unrouted, errors, markers, exclusions, courtyard, silkscreen]
---
**Inspect → Design Rules Checker**, then **Run DRC**. It checks the board against the rules in Board Setup:

![The Design Rules Checker after a run](pcb-drc.webp)

- copper too close to other copper, tracks too thin, holes too small;
- connections still **unrouted**;
- parts overlapping (courtyards), silkscreen over pads, copper too near the edge;
- zones that need a refill, and the board out of step with the schematic.

Each problem is a marker on the board; click it in the list to zoom there. Fix, run again, repeat until it is clean. You can **exclude** a marker you have checked and accept, with a note.

Junction runs the same DRC as desktop KiCad on the server, so a clean report here is a clean report there. Live checks also run while you edit.

> [!kicad]
> Junction adds checks KiCad does not have: [manufacturing checks](/docs/analysis/manufacturing-checks), [signal and power integrity](/docs/analysis/signal-power-integrity) and a [thermal map](/docs/analysis/thermal-map).
