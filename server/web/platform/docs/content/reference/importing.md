---
title: Importing other tools' designs
summary: Bring EasyEDA and other non-KiCad schematics and boards into Junction.
section: reference
order: 3
keywords: [import, easyeda, lceda, altium, eagle, cadstar, convert, migrate, non-kicad]
---
- **Upload** a design on the projects page (**New Project → Upload**): EasyEDA projects (Standard and Pro, every version) are converted into a KiCad project.
- In the editors, **File → Import → Non-KiCad Schematic...** and **File → Open Non-KiCad Board File...** do the same for a single file, as a new online project.
- KiCad's own importers (Altium, Eagle, CADSTAR, gEDA and more) work in the desktop app: import there, then publish the project online.

![File → Import](ref-import-menu.webp)

Imported symbols are tidied into KiCad library style, and footprints are matched with KiCad standard footprints where they are the same.
