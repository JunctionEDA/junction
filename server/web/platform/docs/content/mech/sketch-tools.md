---
title: Sketch projections and new sketch tools
summary: Edges used in a sketch now follow the model, and the sketcher gains chamfer, slot from a curve, patterns that stay patterns, and more dimensions and constraints.
section: mech
order: 4
new: true
where: In a part studio, open a sketch
keywords: [sketch, axes, direction, face, mirrored, use edge, project, projection, intersection, silhouette, pierce, chamfer, slot, pattern, linear pattern, circular pattern, arc length, dimension, quadrant, constraint]
---
## Geometry that follows the model

**Use edge** draws an edge or a corner of the model in the sketch. It is no longer a copy: when the model changes, the curve is worked out again and the rest of the sketch is solved round it. The same goes for:

- **Use edge** on a round face: its two silhouette lines.
- **Intersection:** the curves where the sketch plane cuts a face (hold [[Shift]] for a whole part).
- **Pierce:** a sketch point placed where an edge passes through the sketch plane.

A followed curve is held in place; you constrain other things to it. If its source is removed, the sketch feature shows a warning and the curve stays where it last was. A copy of a followed curve (Mirror, Sketch transform, a pattern) is a plain curve.

A sketch can only use geometry from features above it in the feature list.

> [!note]
> Sketches made before this change keep their copied edges as they were. Use the edge again to make it follow.

## New tools

| Tool | What it does |
|---|---|
| **Sketch chamfer** | Click a corner where two lines meet to cut it straight. Type a distance and press [[Enter]] to change it. A dimension each way holds it. |
| **Slot from curve** | Click a line or an arc to make a slot round it. Type a width and press [[Enter]]. The curve becomes the slot's centre line. |
| **Sketch linear pattern** | Select what to pattern, take the tool, click a point, then where its first copy goes. **N** sets how many. |
| **Sketch circular pattern** | Select, take the tool, click the centre, then move round (or type 360). **N** sets how many. |
| **Quadrant** | Click a point and a circle or arc: the point goes to the nearest quadrant, level with the centre or straight above or below it. |

Patterns stay patterns: the copies follow the original, so a change to the original reaches every copy. Changing the number of copies or the spacing after the pattern is made is available through the assistant for now, not yet on screen.

## Which way a sketch on a face runs

A sketch on a face follows the face, not the model: its origin is the point of the face's plane nearest the model's origin, and on the underside of a box, for example, Y runs the other way.

The assistant now reads those directions with every sketch it makes, so what it draws lands where you asked. It can also turn a new sketch's axes: ask for a sketch whose X runs along the model's X, or for one that is turned over. A sketch turned like that stays turned when you edit it or pick another plane for it.

Sketches you already have stay exactly where they are.

## More dimensions

While you place a dimension, press [[Tab]] to step through the kinds the same picks can make:

- **An arc:** its radius, or its **length** along the arc.
- **A circle or arc and something else:** from its centre, to the **nearest edge**, or to the **far edge**.

Find any of these tools by name with [[Ctrl+K]] in the part studio.
