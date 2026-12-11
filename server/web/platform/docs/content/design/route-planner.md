---
title: Route Planner
summary: See the open connections before you route them by hand: the order, each one's corridor, what blocks them and where the board is too full.
section: design
order: 14
new: true
where: Route → Route Planner...
keywords: [route planner, routing plan, routing order, congestion, global routing, corridor, blocked, probe, escape, via site, plan routes, ai routing, mcp]
---

Routing by hand goes best when the hard connections go in first, while the board is still empty. **Route → Route Planner...** tells you which ones those are. Nothing is laid: it only looks.

The planner reads the board the way the autorouter does (net classes, clearances, keep-outs, pads and the copper already there). It plans every open connection on a coarse grid of tiles and makes the connections share the room, then tries each connection alone on the board as it stands.

## What it shows

- **Route order.** The open connections in the order to route them. Differential pairs come first, then critical nets (USB, RF feeds, clocks), then the connections with the fewest ways through, then the rest, shortest first. A connection is harder when another connection also needs its corridor, when the free way round is much longer than the straight line, or when only a narrow way leads out of one of its pads. Each row says why, and whether the router found a route when it tried the connection alone (with its length and vias).
- **Corridors.** The path each connection's coarse plan takes, with its layer changes, drawn on the board from green (easy) to red (hard). Click a row to draw only that one and centre the view on it.
- **Blocked.** Connections that cannot be made even alone, or whose pad is boxed in. The planner checks the straight line between the pads and lists what is in the way: a pad, a track or via of another net, a keep-out or the board edge, with the gap there and the gap the rules need. Move or reroute that first.
- **Congested.** Places where the coarse plan could not fit everything, with the layer, how many millimetres of track are over capacity and which nets want through. Put some of those nets on another layer, or move parts apart to widen the channel.

## Probe a line

Type a start and an end point (and a layer, or leave it empty for every copper layer) under **Probe a line** and click **Plan**. The planner lists, layer by layer, everything a track would come too close to along that line, the layers it is clear on, and where a via fits just before the first obstacle.

## Scope

Plan the whole board, only the connections of the selected footprint, or only those in the visible area. **Only nets** limits it to the nets you list. **Search time** caps how long the planner spends trying connections alone; on a big board the rest show as *not tried*.

## From the AI and scripts

The MCP tool `plan_routes` returns the same plan: the order with each connection's corridor points, the blocked connections with what is in their way, the congested places and any `probes` you pass as `{from: [x, y], to: [x, y], layer?, net?}`. An AI that routes by hand calls it first, routes from the top of the order with `route`, `route_bus` or `sketch_route` edits, and calls it again: routed connections drop out and the rest are planned round them.

When a `route` edit stops short, or lays nothing, its answer says why. It gives `stopped_at` (the end of the copper it did lay), `next_point` (the waypoint it was heading for) and `in_the_way`: for each leg still to go, what a track of the net would hit on that leg's layer, with the gap there and the gap needed, plus where a via fits just before the first obstacle. The same prober runs a probe line with no net given: it uses the net of the copper the line starts on, so its own pads are not counted as obstacles.

## In the desktop app

The desktop board editor has the same dialog under **Route → Route Planner...**, with the plan drawn over the board. Both run the same C++ planner.
