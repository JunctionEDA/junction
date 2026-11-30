---
title: Part studios
summary: Model enclosures, brackets and parts next to your board, with sketches, features and a history tree.
section: mech
order: 1
new: true
where: Junction menu → Mechanical CAD, then + → Part Studio
keywords: [mechanical, cad, part studio, enclosure, case, sketch, extrude, revolve, fillet, chamfer, step, stl, 3mf, onshape, fusion, solidworks, parametric]
---
A **part studio** (`.jpart`) is a parametric solid modeller in the browser, on the OpenCascade kernel, synced live like every other document.

## Turn it on

Mechanical CAD is off until you want it: in the Junction menu turn on **Mechanical CAD (part studios and assemblies)**. It takes effect at once and adds part studios, assemblies, the board link and the project Home tab. Then press **+** in the document tabs and pick **Part Studio**, or drop a `.step` file on the tabs.

## Sketch and build

- **Sketches** on a plane or a face: lines, rectangles, circles, arcs, slots; trim, extend, fillet, offset, mirror; constraints and driving dimensions, with expressions and variables. Edges of the model can be used in a sketch.
- **Features:** extrude, revolve, sweep, loft, fillet, chamfer, draft, shell, hole, boolean, split, transform, patterns (linear, circular, mirror), reference planes, axes, points, helix.
- The **feature list** keeps the history: edit, rename, suppress, reorder or delete any feature, and drag the rollback bar to work earlier in the history.

Press [[Ctrl+K]] (or [[S]] at the pointer) to search the part studio's tools.

## Your board in the model

Insert a board of the project and it appears in the model with its parts, following the board editor live. Model openings and standoffs off it. The other way round, the model can **drive the board**: its outline, mounting holes and keep-outs follow the enclosure.

## Check and share

Measure, section views, mass properties with materials, appearances. Import STEP and BREP; export STEP, STL, 3MF, OBJ, GLB, DXF and SVG. Collaborators get live co-editing, follow mode and comments pinned to geometry, plus version history, compare, branches and merging.
