---
title: Packed footprint libraries
summary: Send, attach or keep a whole footprint library as one file, and bring one into a project in one step.
section: design
order: 22
new: true
where: Footprint Editor > File > Export > Library as Packed File, and File > Import > Packed Library
keywords: [packed library, footprint library, pretty, zip, single file, share library, export library, import library, vendor footprints]
---

A KiCad footprint library is a `.pretty` folder with one file per footprint, which is awkward to email, attach to an issue or keep next to a datasheet. Junction packs the whole folder into one file and unpacks it again.

## Pack a library

1. Open the Footprint Editor.
2. Select the library in the Libraries pane (or open one of its footprints).
3. Choose **File → Export → Library as Packed File**, or right-click the library → **Export as Packed Library**.

You get `<Library>.pretty.zip`. Inside is the library's `.pretty` folder with every footprint as KiCad writes it. Anyone using the KiCad desktop app unzips it and adds the folder as a library, so nothing new is needed on their side. You can pack your project's libraries and the global KiCad libraries.

## Unpack a library

1. Open the Footprint Editor.
2. Choose **File → Import → Packed Library** and pick the file.

Each footprint becomes part of the project under `<Library>.pretty/`, and a library the project doesn't have yet is added to its footprint library table. Everyone in the project sees the new library at once. If some footprints already exist, Junction asks before replacing them.

Any ZIP file works: one with several `.pretty` folders brings in each library, and loose `.kicad_mod` files go into a library named after the ZIP file. Files that aren't footprints are skipped.

> [!tip]
> The assistant uses the `footprint_libraries` tool: `list`, `pack` (returns a download link) and `unpack` (takes the file as base64).
