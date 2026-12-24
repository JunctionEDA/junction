---
title: Sketch routing, bus routing and sketch placement
summary: Draw a rough line and the tracks follow it, side by side for a whole bus; draw a line or a loop and the selected parts line up along it or pack inside it.
section: design
order: 13
new: true
where: Route > Sketch Route; Route > Route Bus; Place > Sketch Placement...
keywords: [sketch route, bus routing, multi-trace, multi track, activeroute, guided routing, semi-automatic, freehand, sketch placement, arrange along line, easyeda, altium]
---

The autorouter decides the way on its own. With these three tools you decide it: you draw roughly where the copper or the parts should go, and Junction does the exact work inside the design rules.

## Sketch Route

1. Select what to route: pads, tracks or vias give their nets, a whole footprint gives every net that still has a connection to make at it. With nothing selected, the connections whose ends lie at the two ends of your line are taken.
2. Choose **Route > Sketch Route**.
3. Draw the way. Either drag the line freehand and let go, or click its corners and finish with a double-click (in the browser [[Enter]] finishes too). [[Backspace]] takes the last corner back, [[Esc]] cancels. The band under the line shows how wide the bundle of tracks will be.

The tracks are laid on the active copper layer, following the line with 45 degree corners, each at the width and clearance of its net class. Where the line runs over a pad or another track the bundle goes round it, staying near the line. The whole run is one undo step.

## Route Bus

**Route > Route Bus** is the same tool for several nets at once, and needs two or more nets selected. A typical use: select the eight data pads of a connector, choose **Route Bus**, and draw one line to the chip.

- The tracks run side by side, one clearance apart, in the order their pads lie across the bundle, so they do not cross.
- At each end they fan out to their pads with one 45 degree jog each.
- A net that has no room in the bundle, or whose pads lie in a different order at the two ends, is finished by the [autorouter](/docs/design/autorouter) along the same line, with a via if it needs one. A message lists any net that could not be routed, with the reason.

> [!tip]
> Draw the line where you would route the middle track. The bundle is centred on it.

Only the connection you drew is routed. A net with more pads elsewhere keeps its other connections open for the next line.

## Sketch Placement

1. Select the footprints to place.
2. Choose **Place > Sketch Placement...** and set the spacing between courtyards, whether parts keep their rotation or turn along or across the line, the rotation step and the order (as they lie along the line, by reference, or connected parts next to each other).
3. Draw a line, or a closed loop that ends where it started.

| You draw | What happens |
| --- | --- |
| A line | The parts are spread along it, courtyard to courtyard with the spacing you set. A row of decoupling capacitors or LEDs takes one stroke. |
| A closed loop | The parts are packed inside the loop, row by row. Parts that do not fit stay where they were, and the message says how many. |

Parts never land on top of footprints that were not selected.

## In the desktop app

The desktop board editor has the same three commands in the same menus: **Route → Sketch Route**, **Route → Route Bus** and **Place → Sketch Placement...**. They run the same planner as the browser, so the same line gives the same tracks. Each run is one undo step and is sent to everyone in a live session.

## From the AI and scripts

The MCP tool `apply_changes` has three edits: `sketch_route` and `route_bus` take `path` (the points of the line, in millimetres) and `nets`, with optional `layer`, `gap` and `width`; `sketch_place` takes `path`, `refs`, and optional `closed`, `spacing`, `rotate`, `angle_step` and `sort`. In Python, use `board.route_bus(nets, path)`, `board.sketch_route(path, nets=None)` and `board.sketch_place(refs, path, closed=False)`.

> [!note]
> The desktop app has this too, at the Route and Place menus, running the same code as the browser.
