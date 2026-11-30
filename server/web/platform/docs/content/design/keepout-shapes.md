---
title: Shapes as keep-outs
summary: Draw a circle, rectangle, polygon or line on a Keep-Out layer and copper stays out of it, the way Altium's Keep-Out layer works.
section: design
order: 17
new: true
where: Right-click shapes > Create from Selection > Use as Keep-Out
keywords: [keepout, keep-out, keep out layer, altium, circle keepout, graphic keepout, rule area, barrier, mounting hole clearance]
---

KiCad's keep-outs are rule areas, which are always polygons. Junction also lets ordinary drawing shapes act as keep-outs, so a round keep-out round a mounting hole can simply be a circle. Shapes on the **Keep-Out layer** keep tracks, vias, pads and copper pours out on every copper layer.

## Make a shape a keep-out

1. Draw the shape on any layer: a rectangle, circle, polygon, line or arc.
2. Select it, right-click and pick **Create from Selection → Use as Keep-Out**.

The shape moves to the board's Keep-Out layer. If the board doesn't have one yet, Junction adds a free user layer named **Keep-Out** first. You can also draw straight on that layer.

## What the shapes do

| Shape | Keeps copper out of |
|---|---|
| Rectangle, circle, polygon | Its whole area, filled or not |
| Line, arc, curve | A strip as wide as its stroke, so it works as a wall a route can't cross |

Everything that places copper reads the Keep-Out layer:

- **The design rules check** reports a track, via or another footprint's pad inside a keep-out shape as **Items not allowed**. **Live DRC** marks it as you route.
- **The interactive router** and **the autorouter** route round the shapes.
- **Zone fills** leave the shapes empty.

A keep-out shape inside a footprint, such as a clearance ring round a mounting hole, works the same way but doesn't flag the footprint's own pads.

## One side or one layer

The layer's name decides which copper layers it keeps clear. Rename a user layer in **Board Setup → Board Editor Layers**:

| Layer name | Keeps clear |
|---|---|
| Keep-Out (Keepout and Keep Out work too) | Every copper layer |
| F.Keep-Out or Top Keep-Out | Front copper only |
| B.Keep-Out or Bottom Keep-Out | Back copper only |
| In1.Cu Keep-Out | That one copper layer |

The name is saved in the board file, so the setting travels with the board.

> [!kicad]
> In the KiCad desktop app the shapes stay on their user layer and stay visible, but KiCad's own rules check doesn't treat them as keep-outs. For a keep-out that every tool honours, use **Create Rule Area from Selection** instead.

> [!tip]
> The assistant can add keep-outs for you. Try "keep copper 1 mm clear round the mounting holes" or "put a keep-out under the antenna". It uses the `keepout` op of `apply_changes`.
