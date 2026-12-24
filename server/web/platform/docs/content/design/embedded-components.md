---
title: Embedded components and cavities
summary: Parts placed on inner layers inside the stackup, cavities cut in the dielectric, with cavity checks, 3D and fab outputs.
section: design
order: 10
new: true
where: Place → Embedded Components
keywords: [embedded, cavity, cavities, inner layer, buried component, depth routing, back drill, stackup, milling]
---
A part can sit inside the board, soldered to an inner copper layer, in a cavity cut through the dielectric above or below it.

1. **Place → Embedded Components → Place on Inner Layer...**: pick the inner copper layer for the selected parts. The side the part was on says which way it faces. Junction can cut a cavity around them at the same time, open to the surface or closed (buried under the next layer), with the margin you choose. The pads move to that layer with no paste or mask, and silk moves to the Fab layer.
2. **Draw Cavity**: draw a cavity yourself and pick its floor (the layer the parts sit on) and ceiling. An open cavity is milled to the outer layer. Copper on the layers it removes is kept out.
3. **Return to Surface**: puts the selected parts back exactly as they were.
4. **Embedded Components Setup...**: lists every cavity and embedded part with its depth from the stackup, and sets the wall clearance, copper clearance, height margin and depth tolerance the checks use. The same list is under **Board Setup → Physical Stackup**.

DRC checks that each cavity has valid layers, sits inside the board, does not overlap another cavity and holds a part; that no via, track, pad or pour enters it and copper keeps its clearance from the wall; and that each embedded part is surface mount, sits on its cavity's floor, faces the opening, keeps its wall clearance and fits under the ceiling (from its **Height** field, or an estimate from its package). Courtyards at different depths do not count as overlapping.

The 3D view cuts the cavities out of the board and shows the parts at their depth. The fabrication package adds a cavity outline Gerber, one depth-routing Gerber per depth and side (`Depthrout`), cavity notes with depths and dielectrics, and an embedded parts position file; embedded parts are left out of the assembly placement file. Fabrication drawings get a cavity table.

For AI and scripts: `get_board_info` lists `cavities` and `embedded_parts`; the edits `add_cavity`, `embed`, `unembed` and `set_embedded`, and `set_stackup` with `cavities`. In the Python harness: `board.embed("R1", layer="In1.Cu")`, `board.cavity("In2.Cu", "F.Cu", box)`, `board.unembed("R1")`.
