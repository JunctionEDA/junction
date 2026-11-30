---
title: Routing tracks
summary: Turn the ratsnest into copper tracks and vias, with the interactive router.
section: basics
order: 8
track: basics
keywords: [route, routing, track, trace, via, interactive router, push and shove, differential pair, layer switch, width]
---
## Route a track

**Route → Route Single Track** ([[X]]). Click a pad, move towards the pad it should reach (the ratsnest line shows which), click to fix a corner, double-click on the target pad to finish. The router walks around other copper and keeps the clearances from the design rules.

![The Route menu](pcb-route-menu.webp)

While routing:

| Key | Does |
|---|---|
| [[V]] | Place a via and continue on the other layer |
| [[W]] / [[Shift+W]] | Next or previous track width |
| [[/]] | Toggle the corner style (45° first or straight first) |
| [[Backspace]] | Undo the last segment |
| [[Esc]] | Stop |

[[PgUp]] and [[PgDn]] switch between the top (F.Cu) and bottom (B.Cu) copper layers when you are not routing.

## Differential pairs

USB data, Ethernet and other fast pairs are routed together: **Route → Route Differential Pair** ([[6]]). Name the nets with a `_P`/`_N` or `+`/`-` suffix so KiCad pairs them.

## Tidy up

- [[U]] selects a whole connection, [[Del]] removes it.
- [[D]] drags a track segment and the router keeps the rest attached.
- **Route → Tune Length of a Single Track** ([[7]]) adds meanders to match lengths.

## Habits that make good boards

- Short and direct beats pretty. Avoid right angles; use 45° bends.
- Keep the ground under fast signals unbroken.
- Power tracks wider than signal tracks.
- Few vias; each one costs space and adds a little inductance.

![Short tracks, 45° bends and a ground pour](pcb-routing.webp)
