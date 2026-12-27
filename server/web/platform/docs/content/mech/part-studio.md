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

- **Sketches** on a plane or a face: lines, rectangles, circles, arcs, slots, ellipses, splines and text; trim, extend, fillet, chamfer, offset, mirror, patterns; constraints and driving dimensions, with expressions and variables. Edges of the model used in a sketch follow the model. See [Sketch projections and new sketch tools](/docs/mech/sketch-tools).
- **Features:** extrude, revolve, sweep, loft, fillet, chamfer, draft, shell, hole, external thread, boolean, split, split face, transform, patterns (linear, circular, mirror), reference planes, axes, points, helix and curves. See [Holes, threads and split face](/docs/mech/holes-threads) and [New feature options](/docs/mech/feature-options).
- **Variables** of the part studio and of the whole project, **Derived** parts from another part studio, and **configurations**. See [Project variables, Derived and configurations](/docs/mech/variables-configurations).
- The **feature list** keeps the history: edit, rename, suppress, reorder or delete any feature, and drag the rollback bar to work earlier in the history.

Press [[Ctrl+K]] (or [[S]] at the pointer) to search the part studio's tools.

## The Properties pane

A feature you make or edit opens in the **Properties** pane on the right, not over the model, and the model previews it as you change it.

- The fields that take geometry are outlined while they listen and say what to click ("Click edges in the model"). What you picked shows as chips: × takes one out, **Clear** takes all.
- Number fields take units ("1 in") and expressions ("width / 2"); under an expression is what it comes to. [[↑]] and [[↓]] step a value; drag a field's label to scrub it ([[Shift]] for fine steps, [[Ctrl]] for coarse ones).
- Options most features leave off (a second direction, draft, a thin wall) sit under **More options**; a badge counts the ones that are on.
- [[Enter]] accepts and [[Esc]] cancels; **Cancel** is at the left of the pane's foot and **Accept** at the right.
- A feature that fails says why at the top of the pane, in plain words, with **Re-pick**, **Edit**, **Suppress** and **Roll back here**. The modelling kernel's own message is under **Details**.
- With nothing being edited, the pane shows what is selected: a feature's type and parameters (with **Edit**), a part's material, volume and mass, a face's area or an edge's length.

## Your board in the model

Insert a board of the project and it appears in the model with its parts, following the board editor live. Model openings and standoffs off it. A case made by Enclosure from Board follows the board too, and **Board fit** checks that the parts have room: see [An enclosure that follows the board](/docs/mech/board-enclosure). The other way round, the model can **drive the board**: its outline, mounting holes and keep-outs follow the enclosure.

## Check and share

Measure, section views, mass properties with materials, appearances. Import STEP and BREP, and STL, OBJ and 3MF meshes (see [Importing meshes and drawings](/docs/mech/import-export)); export STEP, STL, 3MF, OBJ, GLB, DXF and SVG. **Create drawing** makes a [mechanical drawing](/docs/mech/drawings). The assistant can run [draft, curvature and continuity checks](/docs/mech/analysis). Collaborators get live co-editing, follow mode and comments pinned to geometry, plus version history, compare, branches and merging.

A deleted part studio goes to the project's [trash](/docs/mech/trash).
