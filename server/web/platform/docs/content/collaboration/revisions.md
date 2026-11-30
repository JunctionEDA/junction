---
title: Block and part revisions
summary: Every saved design block, symbol and footprint gets a revision you can release, restore, and trace to every project that uses it.
section: collab
order: 22
new: true
where: Design Blocks > Revision History...; symbol and footprint editor Inspect > Where Used and Revisions...
keywords: [revision, where used, design block, library, part, restore, release, lifecycle]
---

Each time a [design block](/docs/design/design-blocks), or a symbol or footprint in one of the project's own libraries, is saved, Junction records a revision.

## Design blocks

Right-click a block in the Design Blocks pane and choose **Revision History...**. You can:

- **Release Current** to record the block as it is now as a released revision, with a note,
- **Mark Released** or **Mark Obsolete** on a revision, so others know which one to use,
- **Restore** an older revision into the library.

## Symbols and footprints

In the symbol or footprint editor, choose **Inspect > Where Used and Revisions...**. It shows:

- **Where used**: every project you can open that places the part, with the references, so you know what a change affects,
- **Revisions**: the part's saved revisions, which you can release or restore.

## From the AI and Python

The `part_revisions` MCP tool has `revisions`, `release`, `restore` and `where_used`. `design_blocks` has `revisions`, `release` and `restore`. `get_library_part` with `where_used: true` lists the projects too. In [Python](/docs/ai/python): `project.part_revisions(...)`, `project.where_used("Device:R")` and `project.design_blocks("revisions", block="blocks:ldo")`.
