---
title: Mechanical drawings
summary: A drawing of a part studio or an assembly is a document of its own that opens in a tab, with views that follow the model live, dimensions, notes, tables and PDF, SVG and DXF export.
section: mech
order: 11
new: true
where: + → Drawing, or Create drawing in a part studio or an assembly
keywords: [drawing, mechanical drawing, views, projection, projected view, section view, detail view, dimensions, tolerance, centre mark, hole callout, hole table, balloons, parts list, bill of materials, title block, sheet, pdf, svg, dxf, jmdw]
---
A mechanical drawing is a document of its own (a `.jmdw` file, stored under `drawings/`) that opens in its own tab, in the drawing editor.

Use **+ → Drawing**, or **Create drawing** in a part studio or assembly. The drawing opens with front, top, right and isometric views that follow the model live. Drag views, add projected, section and detail views, dimensions, notes, centre marks, hole tables, a parts list and balloons, then export PDF, SVG or DXF.

## Make one

- **+ → Drawing** asks which part studio or assembly the drawing shows. Make one of those first.
- **In a part studio:** **Create drawing** makes a sheet with a title block and the four views, with the overall dimensions.
- **In an assembly:** **Create drawing** does the same and adds a parts list with a balloon on every part.
- **Through the assistant:** ask for a drawing of a part or an assembly.

Junction says "Drawing created:" with the path and opens the drawing in its tab.

## The editor

The tree of sheets and objects is on the left, the sheet in the middle with a tab per sheet, and the properties of what is selected on the right.

The views are projected from the model as it stands. When the model changes they are projected again; a view that is being drawn shows a spinner and keeps what was drawn before until the new projection arrives. **View → Redraw from the Model** projects everything again. Two people in one drawing see each other's edits, and undo is per person.

| Tool | What it does |
|---|---|
| **Model View** | Front, Top, Right, Left, Back, Bottom, Isometric, Dimetric or Trimetric. Click where it goes. |
| **Projected View** | A view in line with a selected view. |
| **Section View** | A cut through a view, hatched. |
| **Detail View** | A circle of a view, enlarged: click its middle, then its size. |
| **Dimension** | A length, a distance, an angle, a radius or a diameter read from the model. Click an edge or a circle, or two points, then where the number goes. |
| **Note** | Text with an arrow to the model. |
| **Centre Mark** | The cross at the middle of a circle or a hole. **Centre Marks on Every Hole** does a whole view. |
| **Hole Callout** | A hole's diameter, depth and thread, read from the model. |
| **Bill of Materials** | The assembly's parts with item numbers. Only in a drawing of an assembly. |
| **Balloons** | An item number of the parts list on every part of the selected view. Add the bill of materials first. |
| **Hole Table** | Every hole of a view with X, Y and size. |
| **Title Block**, **Add Sheet** | The title, revision, company and names; more sheets. |

In the properties you can set a view's scale, hidden lines, tangent edges and label, a dimension's decimals, tolerance, prefix and suffix, and first or third angle projection and millimetres or inches for the whole drawing.

A dimension whose edge is gone from the model says so, so you know to attach it again.

## Export

**File → Export PDF...** writes every sheet. **Export Sheet as SVG...** and **Export Sheet as DXF...** write the sheet you are on. What is on screen is what the files hold.

## Not finished

- **Presence.** You do not see who else has the drawing open or where they are working.
- **Hole data for assemblies.** Hole callouts and hole tables read their holes from a part studio. In a drawing of an assembly they have no hole data.
- **Earlier drawings.** A model drawing made on 2026-12-26 was stored as a `.jdrw` file and does not open in this editor. Make it again with Create drawing.
- Broken views.
- Auxiliary views, GD&T frames, datum tags, revision tables, cut lists and bend tables can be in a drawing (the assistant can add them) and are drawn and editable in the properties, but have no tool in the toolbar.
