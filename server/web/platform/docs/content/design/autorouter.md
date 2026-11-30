---
title: Autorouter and autoplacer
summary: Place and route a whole board, or just what is left, with rules for USB, RF, power and differential pairs built in.
section: design
order: 2
new: true
where: Tools → External Plugins → Autoroute... / Auto Place...
keywords: [autorouter, autoroute, auto route, autoplace, auto place, placement, routing, ai routing, fanout, differential pairs, length matching, impedance, vias]
---
## Autoroute

**Tools → External Plugins → Autoroute...** routes the connections that are still open. In the dialog choose:

![The Autoroute dialog](design-autoroute.webp)

| Option | Means |
|---|---|
| Route | All unrouted nets, or only the nets of the selection |
| Layers | Which copper layers it may use (plane layers are off by default) |
| Place vias | Whether it may change layers |
| Rip up and retry | Whether it may take its own routes up again to make room |
| Connect to zones | Whether a pad may be joined by reaching its net's pour |
| Effort | How long it keeps trying |

Track width, clearance and via size come from each net's class in Board Setup, and your existing tracks are never moved. Press **Route** and you watch the tracks appear. **Stop and keep** keeps what is routed so far; **Cancel** changes nothing. Undo takes the whole run back in one step. If some connections rely on a pour, refill the zones ([[B]]) afterwards.

What it does beyond plain routing:

- **Fewer vias:** vias cost more than track, and a last pass re-lays routes without vias where it can.
- **Supplies wider:** power nets get wider tracks where the clearances allow.
- **Differential pairs** (found by name, `USB_D+`/`USB_D-`, `_P`/`_N`) are routed as coupled pairs.
- **Impedance:** the width and gap come from your board's real stackup: 90 Ω for USB, 100 Ω for HDMI, Ethernet and LVDS, 50 Ω for RF.
- **Length matching** of buses and pairs, with meanders.
- **Keeps signal kinds apart:** analog and RF tracks are kept further from switching and fast digital ones.
- **Pours:** pads cut off from a ground pour are stitched back to it.

Every connection it cannot make is listed with the reason (no room, a rule that leaves no way out of a pad), so you know what to fix in the placement.

## Auto place

**Tools → External Plugins → Auto Place...** places all unlocked footprints, or only the selected ones, inside the board outline. Small parts are gathered around the larger part they connect to (decoupling capacitors around their chip), each group is laid out as a tight block with the spacing you set, and the blocks are then placed and turned where their connections are shortest. Locked footprints and parts nothing connects to, such as mounting holes, stay where they are and are kept clear of.

![The Auto Place Footprints dialog](design-autoplace.webp)

When it finishes it tells you how many footprints moved and how much connection length is left to route.

## Placing and routing with the AI

The [AI assistant](/docs/ai/assistant) uses the same engine: it plans which connections to route first (USB, RF, crystal, power), lays out each chip's cluster and judges the result. You can ask it to "place and route this board" and watch.

> [!tip]
> Route the critical nets by hand first (RF feeds, USB, crystals), lock them, then let the autorouter do the rest.
