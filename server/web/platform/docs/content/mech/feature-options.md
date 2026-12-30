---
title: New feature options
summary: More end conditions, start places and thin walls for Extrude and Revolve, new choices in Split, Boolean, Shell and Draft, new kinds of fillet, sweep and loft controls, three new curves, and patterns that rebuild each copy.
section: mech
order: 6
new: true
where: In a part studio, the dialog of each feature
keywords: [extrude, revolve, up to vertex, up to part, thin wall, start offset, direction, split, boolean, offset, shell, draft, parting plane, fillet, full round, asymmetric, conic, curvature, partial fillet, sweep, twist, scale, guide, loft, guides, path, closed loft, offset curve, isoparametric, edit curve, pattern, rebuild each copy, apply per instance]
---
## Extrude

- **End:** Depth, Symmetric, Through all, Up to face, Up to next, **Up to vertex** and **Up to part**. Up to face, vertex and part take an **End offset**: positive goes on past it, negative stops short.
- **Start:** Sketch plane, **Offset** (at a distance from the sketch) or **Face** (on a flat face or plane).
- **Direction:** Normal, or **Along** a straight edge, a sketch line, an axis or a face's normal. The depth is measured along it.
- **Second direction** with an end of its own.
- **Draft** up to 89°.
- **Thin wall:** a wall along the outline instead of the whole region. A sketch's open curves become walls too. **Wall side** is Inside, Outside, Mid-plane or Two sides.
- The profile can be flat faces of a part as well as a sketch.

## Revolve

- **End:** Full, Angle, Symmetric, **Two angles** (one each way from the sketch) and **Up to face** (the profile turns until its plane reaches a flat face, a vertex or a point).
- **Axis:** a sketch line, the sketch's X or Y, or anything picked: an edge, a line of any sketch, a reference axis.
- **Thin wall**, as for Extrude.

## Split, Boolean, Shell, Draft

- **Split** cuts with a **Plane**, a **Surface** (a surface body or another part) or a **Sketch** (its curves carried through the part). **Keep** Both, Front or Back.
- **Boolean** Subtract takes an **Offset**: the tools are grown by it first, which leaves a clearance all round what is cut away. Negative shrinks them.
- **Shell** can put the **Walls outside**, and can give flat faces an **Other thickness** (a thicker floor). There is one other thickness per shell.
- **Draft** has **Both sides (parting plane)**: the part narrows away from the plane on both sides, as the two halves of a mould release.

## Fillet

| Option | What it does |
|---|---|
| **Type: Full round** | The face between two side faces becomes a rounding that touches all three. Pick the side faces, the centre faces and the opposite side faces. |
| **Measurement: Width** | Size the rounding by its width across the edge instead of its radius. |
| **Asymmetric** | A **Second radius** for the other face of each edge. |
| **Cross section: Conic** | An ellipse, parabola or hyperbola by **Rho** (0.5 is a parabola; higher keeps the corner sharper). |
| **Cross section: Curvature** | The rounding leaves flat faces with no jump in curvature. |
| **Tangent propagation** | On: edges that run on smoothly from a picked edge are rounded with it. Off: only the picked edges. |
| **Partial** | Round only a stretch of each edge, **From (%)** **To (%)** of its length. |

Limits: a rounding does not flow over a neighbouring edge it is too big for, and a curvature cross section is exact only against flat faces. If a fillet cannot be built, try a smaller radius or fewer edges at once.

## Sweep

- The path can be sketch curves, edges or a curve such as a helix, and may be closed. **Corners:** Round or Sharp.
- **Profile control:** Follow path, Keep orientation, **Lock direction** (the profile turns only about a picked direction) or **Follow guide** (it stays turned towards a second curve).
- **Twist** (degrees by the end of the path) and **Scale at the end**. These two are not offered with Lock direction or Follow guide.
- **Thin:** a wall along the profile's outline.

## Loft

- Profiles are sketches, flat faces of a part, or a point as the first or last.
- **Guides:** curves the loft follows between the profiles. Each must touch every profile.
- **Path:** a centreline the profiles are carried along. A loft follows guides and end conditions, or a path, not both.
- **Start** and **End:** None, Normal to profile or Tangent to faces, each with a magnitude.
- **Connections:** Automatic or Corner to corner. **Closed** (three or more profiles), **Ruled**, **Thin**.

## Patterns

A pattern copies what its features did to the model, moved to each place. With **Rebuild each copy** on, the features are built again at every place instead, so each copy fits where it lands:

- a peg that ends **Up to next** reaches down to a lower step, where a plain copy would hang in the air,
- a fillet or a chamfer finds the edge that is there.

It is in Linear, Circular, Curve, Fill and Surface pattern when they copy features. It takes longer to build than plain copies and goes up to 250 of them. Mirror always copies.

## Curves

In the toolbar's **Curve** menu:

- **Offset curve:** an edge or a curve that lies on a face, moved across the face by a distance measured along the surface.
- **Isoparametric curve:** curves that run along a face in one of its surface's two directions, at a **Position (%)** or several evenly spaced.
- **Edit curve:** a copy of a curve rebuilt as one smooth curve through 2 to 200 points. Move points one by one, **Flatten** it onto a plane, or free its ends.
