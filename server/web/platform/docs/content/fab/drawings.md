---
title: Fabrication and assembly drawings
summary: Drawing documents with live board views, tables, dimensions and notes, exported as PDF.
section: fab
order: 2
new: true
where: File → Fabrication Outputs → Fabrication Drawings...
keywords: [drawings, fabrication drawing, assembly drawing, draftsman, pdf, drill table, bom table, stackup table, dimensions, notes, title block]
---
**File → Fabrication Outputs → Fabrication Drawings...** opens the drawing editor. A drawing is a document of its own in the project (a tab next to the board), so the whole team can edit it.

## Start from a template

Pick **Fabrication**, **Assembly**, **Fabrication and assembly** or **Blank**. A template lays out a sheet with a title block, board views and tables.

![A new drawing: pick a template](fab-drawing-editor.webp)

## What goes on a sheet

- **Board views:** top, bottom, a layer, the drill map. They redraw from the live board, so the drawing never goes stale.
- **Tables:** drill table, layer stackup, bill of materials (long BOMs continue on extra sheets).
- **Dimensions** snapped to the board outline and holes, **notes**, and the title block.

Export the drawing as **PDF**, and it is included when you build a fabrication package.

## Quick assembly drawing

**File → Fabrication Outputs → Assembly Drawing (PDF)...** makes a one-click PDF assembly drawing of each side with references, without opening the editor.
