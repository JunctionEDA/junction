---
title: Mechanical drawings
summary: A drawing of a part studio or an assembly with views, dimensions and tables that follow the model. Made with Create drawing or through the assistant; the on-screen editor for them is not finished.
section: mech
order: 11
new: true
where: Create drawing in a part studio or an assembly, or through the AI assistant
keywords: [drawing, mechanical drawing, views, projection, section view, detail view, dimensions, tolerance, gd&t, balloons, parts list, hole table, title block, pdf, svg, dxf]
---
A mechanical drawing is a `.jdrw` document stored beside its model under `drawings/`. Its views are hidden-line drawings made by the modelling kernel, and they follow the model as it changes.

> [!warn]
> The on-screen drawing editor does not show or edit mechanical views yet. For now a mechanical drawing is made by **Create drawing** or by the assistant, and is read, added to and exported through the assistant.

## Make one

- **In a part studio:** **Create drawing** makes a sheet with a title block and front, top, right and isometric views, with the overall dimensions.
- **In an assembly:** **Create drawing** does the same and adds a parts list with a balloon on every part.
- **Through the assistant:** ask for a drawing of a part or an assembly. It can lay out the standard views or place its own.

Junction says "Drawing created:" with the path. The drawing is listed among the project's files.

## What a drawing can hold

| | |
|---|---|
| **Views** | Base views (front, back, top, bottom, left, right, isometric and more), projected views in line with their parent, section views with a hatched cut, detail views and auxiliary views. First or third angle. |
| **Dimensions** | Linear, aligned, angular, radius and diameter, with tolerances. They attach to named edges, faces and vertices and read their value from the model. |
| **Annotations** | Centre marks, centrelines, leader notes, GD&T frames, datum tags, hole and thread callouts, balloons. |
| **Tables** | Bill of materials, hole table, revision table, cut list and bend table. |

A dimension whose geometry is gone is reported as dangling, so you know to attach it again.

## Export

Through the assistant: **PDF** (the default), **SVG** or **DXF**.

## Not finished

- Placing views and dimensions by hand in the drawing editor, and seeing them update live there.
- Broken views.
- Opening the drawing straight after Create drawing.
