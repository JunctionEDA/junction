---
title: ActiveRoute and routing several tracks together
summary: Pick ratsnest lines, pads or parts and they are routed at once, buses side by side; or pull a group of tracks along with the cursor, corner by corner.
section: design
order: 14
new: true
where: Route > ActiveRoute; Route > ActiveRoute Along a Guide; Route > ActiveRoute Settings...; Route > Route Multiple Tracks
keywords: [activeroute, active route, multi-trace, multi track, multi-routing, interactive multi-routing, route multiple tracks, route selected connections, ratsnest, bus routing, route guide, river routing, altium]
---

[Sketch Route and Route Bus](/docs/design/sketch-route) follow a line you draw. The tools on this page need no line: **ActiveRoute** routes the connections you pick by itself, and **Route Multiple Tracks** pulls a group of tracks behind the cursor.

## ActiveRoute

1. Pick what to route, in one of two ways.
   - Select first: pads, tracks, vias or whole footprints. Two or more footprints mean the connections between them. Then choose **Route > ActiveRoute** ([[Shift+A]]) and the routing starts at once.
   - Or choose **Route > ActiveRoute** with nothing selected and pick the ratsnest lines themselves: click a line to take it (click again to let it go), or drag a line across several to take them all. [[Backspace]] lets the last one go. A double-click or [[Enter]] starts the routing, [[Esc]] cancels.
2. Junction routes the picked connections and reports how many it made.

Connections that leave from one place and arrive at another together, such as the eight data lines between a connector and a chip, are gathered into a group. Each group is laid as parallel tracks one clearance apart, in the order of its pads so that the tracks do not cross, and every pad joins its track with one 45 degree jog. A connection on its own is routed as a single track. Widths and clearances come from the net classes. The whole run is one undo step.

ActiveRoute places no vias unless you allow them. A group is laid on the layer its pads are on; a connection between through-hole pads may use another allowed layer when the first is full. What no group could take is then tried one connection at a time on the allowed layers. A connection that still cannot be made without a via is left open and listed in the message, with the reason.

Only the connections you picked get tracks: ActiveRoute adds nothing to any other net, and where two connections of one net meet, the tracks are joined at a junction.

> [!tip]
> Route the wide buses first and the single connections after, in separate runs. Each run sees the tracks of the one before.

### Along a guide

**Route > ActiveRoute Along a Guide** picks the connections the same way and then asks for a line: drag it, or click its corners and double-click the last. All the picked connections follow that line as one group. Use it when the straight way is blocked or when you want the bus to take a particular channel.

### Settings

**Route > ActiveRoute Settings...** holds three things.

| Setting | What it does |
| --- | --- |
| Layers | The copper layers ActiveRoute may use. A group is tried first on the layer most of its pads are on; the active layer wins a tie. |
| Allow vias | Off by default. On, a connection that cannot stay on one layer may change layers. |
| Gap between tracks of a group | The space between neighbouring tracks, in mm. 0 uses the clearance of the net classes, which is also the least it can be. |

## Route Multiple Tracks

1. Select the pads to start from (hold [[Shift]] to add pads), or tracks whose open ends you want to carry on from, or a footprint.
2. Choose **Route > Route Multiple Tracks**. Move the cursor away from the pads: the tracks follow it side by side on the active copper layer, each joined to its pad.
3. Click to set a corner and move on. [[Backspace]] takes the last corner back.
4. Press [[,]] and [[.]] to narrow and widen the gap between the tracks while you route.
5. Double-click, or press [[Enter]], to finish. [[Esc]] cancels.

When you finish with the cursor at the pads the nets go to, the tracks join those pads. When you finish anywhere else, the tracks stop where you are, side by side, and you can select their ends later and carry on, on this layer or after placing vias.

A track that meets a pad, a hole or another track stops short of it and the others go on. The message beside the cursor says how many of the nets have room.

## In the desktop app

The desktop board editor has the same four commands in the **Route** menu, with [[Shift+A]] for ActiveRoute. They run the same planner as the browser, so the same picks give the same tracks. Each run is one undo step and is sent to everyone in a live session.

## From the AI and scripts

The MCP tool `apply_changes` has two edits. `active_route` takes any of `nets`, `refs` and `pads` (`"U1.3"`) to pick the connections, with optional `layers`, `path` (the guide), `gap`, `width` and `allow_vias`; with none of the three it routes every open connection that is not a pour's. `route_multiple` takes `nets` and `path`, with optional `layer`, `gap`, `open_end` and `from`. In Python, use `board.active_route(refs=["J1", "U1"])` and `board.route_multiple(nets, path)`.

> [!note]
> The desktop app has this too, in the Route menu, running the same code as the browser.
