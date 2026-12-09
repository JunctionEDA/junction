---
title: Importing other tools' designs
summary: Bring EasyEDA and other non-KiCad schematics and boards into Junction.
section: reference
order: 3
keywords: [import, easyeda, lceda, eprj3, epro2, altium, eagle, cadstar, convert, migrate, non-kicad]
---
- **Upload** a design on the projects page (**New Project → Upload**): EasyEDA projects (Standard and Pro, every version) are converted into a KiCad project.
- EasyEDA Pro project files: `.epro`, `.epro2`, `.eprj` and `.eprj2` (offline-client project databases) and `.eprj3` project folders. An `.eprj2` that EasyEDA Pro 3 or later has edited keeps the design only in EasyEDA's encoded version history; for those, export an `.epro2` from EasyEDA Pro (or save the project as `.eprj3`) and import that. An `.eprj3` file is only the index of its folder, so upload the whole folder (**Choose folder…**) or a `.zip` of it; the sheets in `sch/` and the boards in `pcb/` come with it. In the desktop app, **File → Import Non-KiCad Project → EasyEDA (JLCEDA) Pro Project...** opens the `.eprj3` file where it is, inside its folder.
- In the editors, **File → Import → Non-KiCad Schematic...** and **File → Open Non-KiCad Board File...** do the same for a single file, as a new online project.
- Pick several files in the same dialog (for example an Eagle `.sch` and `.brd`, or an Altium `.PrjPcb` with its documents) and they become one project, board and schematic together, with the board's nets named as in the schematic. KiCad's own importers run in your browser for this.
- KiCad's own importers (Altium, Eagle, CADSTAR, gEDA and more) work in the desktop app: import there, then publish the project online.

![File → Import](ref-import-menu.webp)

Imported symbols are tidied into KiCad library style, and footprints are matched with KiCad standard footprints where they are the same.
