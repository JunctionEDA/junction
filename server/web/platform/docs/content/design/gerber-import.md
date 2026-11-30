---
title: Import Gerber files as a board
summary: Turn a set of Gerber and drill files, with their IPC-D-356 netlist if you have it, into an editable board with tracks, vias and nets.
section: design
order: 68
new: true
where: File > Import > Gerber Files... (PCB editor)
keywords: [gerber import, gerber to pcb, reverse engineer, legacy board, CAMtastic, rs-274x, excellon, ipc-d-356, ipc 356 netlist, rescue old design]
---

When all that is left of a design is its manufacturing files, you can bring it back as a board you can edit.

1. Open the project the board should go into and choose **File → Import → Gerber Files...**.
2. Pick every Gerber and drill file of the board in one go, and the **IPC-D-356** netlist (`.ipc`, `.d356`) if the fab files came with one.
3. Each file is given a layer automatically: from the file's X2 attributes when it has them, else from KiCad's names (`-F_Cu.gbr`, `-In1_Cu.g2`, `-Edge_Cuts.gm1`) or Protel's extensions (`.GTL`, `.GBL`, `.GTO`, `.GTS`, `.G1`, `.GKO`, `.DRL`). Click **Check Layers** to see what each file became, and pick a layer for any file that was guessed wrong or not at all (or **Leave out**).
4. Click **Import**. The board is added to the project as a new board, next to anything already there, and opens.

What comes in:

- **Tracks and arcs** for the copper lines, **vias** for the plated holes, and **copper shapes** for pads and pours. Gerber files have no footprints, so pads stay copper shapes; slots become one-pad parts.
- **Nets**, when you gave the netlist: every piece of connected copper, joined through the holes to the other layers, takes the net of the netlist's test points on it. The report says if a piece of copper was touched by two nets, or if test points landed on no copper.
- Silkscreen, mask, paste, fab and outline layers as graphics on their layers, so the board outline is ready for checks and 3D.

The conversion runs on the KiCad engine the desktop app uses (the same as GerbView's **Export to PCB Editor**), so the desktop app's `kicad-cli gerber convert pcb` makes the same board from the same files.

> [!tip]
> The assistant can do it too: the `import_gerbers` tool takes the files' text and an optional `netlist`, and `dry_run: true` reports the layers first.
