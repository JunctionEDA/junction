---
title: Files and KiCad compatibility
summary: Junction keeps your projects as plain KiCad files that stock KiCad 9 and 10 open.
section: reference
order: 2
keywords: [compatibility, file format, kicad 9, kicad 10, kicad_pcb, kicad_sch, kicad_pro, kicad_dru, download, zip, export, lock in]
---
A Junction project is a KiCad project: `.kicad_pro`, `.kicad_sch`, `.kicad_pcb`, `.kicad_dru`, symbol and footprint libraries. There is no other format and nothing to convert.

- **Download** a project as a `.zip` from the Junction menu (if the owner allows it) and open it in stock KiCad.
- Junction never raises a file's format version on save unless the content needs a newer feature, so files stay readable by the KiCad version that made them.
- What Junction adds lives in places KiCad ignores or reads as normal rules: marked blocks of plain rules in the `.kicad_dru` (Constraint Manager, rule sets, clearance matrix, factory presets), a `junction` section in the `.kicad_pro`, and ordinary fields on symbols and footprints.
- Junction's own documents (part studios `.jpart`, assemblies `.jasm`, drawings `.jdrw`) sit next to the KiCad files.

**File → Export → For Older KiCad Version...** writes a file an older KiCad can open.
