---
title: Coming from Altium or Cadence
summary: Altium Designer and OrCAD/Allegro terms, and where to find the same thing in Junction.
section: reference
order: 4
track: kicad
keywords: [altium, cadence, orcad, allegro, pads, switching, terms, glossary, rosetta, rooms, polygon, xsignals, outjob, draftsman, constraint manager]
---
Junction is KiCad underneath, with many of Altium's and Cadence's tools added. If you think in their terms, here is where things are.

## Altium Designer

| Altium | In Junction |
|---|---|
| Project (.PrjPcb), schematic and PCB documents | Project with a schematic and a board (KiCad files) |
| Polygon pour | Zone ([Copper zones](/docs/basics/zones)) |
| Rooms | Rule areas; **Generate Placement Rule Areas** for channels |
| Design rules, rule queries | Board Setup, custom rules, [Constraint Manager](/docs/design/constraint-manager), [rule sets](/docs/design/rules-tools) |
| Clearance matrix | **Inspect → Clearance Matrix...** |
| xSignals | Net chains in the Constraint Manager |
| Find Similar Objects, PCB List | **Edit → Query and Batch Edit...** |
| Board Insight HUD | **View → Board Insight HUD** |
| Retrace | **Route → Retrace...** |
| ActiveRoute, Situs | [Autorouter](/docs/design/autorouter) |
| Pin/part swapping | **Tools → Optimize Pin and Gate Swaps...** |
| Testpoint Manager | **Tools → Testpoint Manager...** |
| Embedded board array | **Panelize (Board Array)...** |
| Draftsman | [Fabrication drawings](/docs/fab/drawings) |
| OutJob | [Fabrication package](/docs/fab/fab-package) |
| Manufacturer Portal, share with manufacturer | **Share with Manufacturer...** |
| Component clearance (3D) | [3D body clearance](/docs/analysis/body-clearance) |
| Rigid-flex, bending lines | [Rigid-flex](/docs/design/rigid-flex) |
| Embedded components, cavities | [Embedded components](/docs/design/embedded-components) |
| Workspace collaboration, comments | [Live editing](/docs/collaboration/live-editing), [comments](/docs/collaboration/comments-review) |
| Manufacturer part search, lifecycle | [Vendor parts](/docs/design/vendor-parts) |
| MCAD CoDesigner | [IDX exchange](/docs/fab/mcad-exchange) or a [part studio](/docs/mech/part-studio) |

## OrCAD and Allegro

| Cadence | In Junction |
|---|---|
| Capture schematic, Allegro PCB | Schematic and board editors |
| Constraint Manager | [Constraint Manager](/docs/design/constraint-manager) |
| Auto-interactive delay / phase tune | **Route → Tune Match Group...** |
| Timing Vision | **View → Timing Vision** |
| Dynamic shapes | Zones, with **View → Dynamic Shape Voiding** |
| Swap groups | The **Swap Groups** field and pin/gate swapping |
| Sigrity checks | [Signal and power integrity](/docs/analysis/signal-power-integrity) |
| Celsius thermal | [Thermal map](/docs/analysis/thermal-map) |
| PSpice, Monte Carlo, smoke | [SPICE simulation](/docs/analysis/spice) |
| IDX / EDMD | [MCAD exchange](/docs/fab/mcad-exchange) |
| Embedded components, cavities, depth routing | [Embedded components](/docs/design/embedded-components) |

## Keys

Junction uses KiCad's hotkeys by default. Pick **Altium Designer** in **Preferences → Hotkeys → Keymap** to get Altium's keys back, chained ones like P then T included ([Altium keymap and chained hotkeys](/docs/reference/keymaps)). [[Ctrl+K]] finds any command by name.
