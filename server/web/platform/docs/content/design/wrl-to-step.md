---
title: WRL 3D models to STEP
summary: When a board opens with old VRML (.wrl) 3D models, they are pointed at STEP models automatically, and a STEP model is found or converted for the ones that have none.
section: design
order: 65
new: true
where: Automatic on board open; Tools > Migrate 3D Models (board editor)
keywords: [wrl, vrml, step, 3d model, convert, migrate, replace, missing model, 3dshapes, mcad]
---

KiCad 10's 3D library ships STEP models only, so a board made with an older library often names `.wrl` models that are no longer there. When you open such a board for editing, Junction swaps them for STEP models on its own, with no click needed:

1. Every WRL reference with a STEP model of the same name is pointed at it (one undo step).
2. For each one left over, Junction looks for a model, in this order:
   - a `.wrl` file of that name anywhere in the project, **converted to STEP**;
   - KiCad's 3D library: the STEP model of that name, or from KiCad 9's library (the last one with VRML files) its STEP model or its `.wrl` file **converted to STEP**;
   - the part's own STEP model from LCSC, when the footprint has an **LCSC Part** field.
3. What it finds is saved in the project as `3dshapes/<name>.step` and the footprint points at it (a second undo step).

A notice says what changed, for example:

> Replaced 24 WRL 3D models with the STEP models of the same names. SOT-23-5_L2.9-W1.6.wrl now uses 3dshapes/SOT-23-5_L2.9-W1.6.step (converted from KiCad 9's library).

Undo (Ctrl+Z) takes either step back. It only happens for people who can edit the board, and not in a version history view.

How the conversion works: the VRML model is read exactly as the 3D viewer reads it (KiCad's own VRML reader), every mesh becomes faceted STEP faces, flat areas are merged back into single faces, closed meshes become solids, and each part keeps its colour. The result sits on the footprint exactly where the WRL model did, so the footprint's offset, rotation and scale stay as they are. A conversion is a faceted solid, not the manufacturer's curved model, so a real STEP model is used whenever one exists.

Only the footprints' 3D model file names change: nothing else on the board is touched.

If nothing is found, the notice says why and offers **Show options** (for example the `.wrl` file was never added to the project). Add the model file to the project, or pick a model by hand in **Tools → Migrate 3D Models**.

The desktop app does the same when a board opens: same-named STEP models first, then any `.wrl` file of that name found in the project folder is converted to STEP. From the command line: `kicad-cli pcb convert-model model.wrl -o model.step`.

> [!tip]
> The assistant can do it too: `apply_changes` with `{op: "migrate_wrl_models"}`, or `board.migrate_wrl_models()` in a Python script.
