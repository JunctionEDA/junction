---
title: Fusion 360 and FreeCAD add-ins
summary: Pull the board into Fusion 360 or FreeCAD, design the enclosure round it, and push mechanical changes back for review.
section: fab
order: 5
new: true
where: Fusion 360 Utilities > Junction, FreeCAD Junction workbench; in Junction, File > Export > MCAD Exchange (IDX)...
keywords: [fusion, fusion 360, freecad, mcad, codesigner, add-in, workbench, enclosure, idx, push, pull, mechanical]
---

The Junction add-ins connect Fusion 360 and FreeCAD to a Junction project, so the electrical and mechanical sides work on the same board without passing files around. They exchange the board's mechanical view: the outline and thickness, cutouts, mounting holes, parts with their place, side, outline and height, and keep-outs. Underneath they use the same [IDX exchange](/docs/fab/mcad-exchange) as File > Export > MCAD Exchange.

## Install

**Fusion 360** (Windows and macOS)

1. Download [Junction-Fusion360-AddIn.zip](/download/mcad/fusion) and unzip it. You get a folder called `Junction`.
2. Move the folder to a place where it can stay. Fusion looks for add-ins in this one by itself:
   - Windows: `%APPDATA%\Autodesk\Autodesk Fusion 360\API\AddIns`
   - macOS: `~/Library/Application Support/Autodesk/Autodesk Fusion 360/API/AddIns`
3. In Fusion, open the **Utilities** tab and choose **Scripts and Add-Ins**. If you put the folder somewhere else, press **+**, choose **Script or add-in from device** and pick the `Junction` folder.
4. Find **Junction** in the list and switch it on. Tick its **Run on Startup** box, so that it is there the next time. A **Junction** panel appears on the Utilities and Solid tabs.

To update the add-in, switch it off in that list, replace the folder with the new one and switch it on again. Your designs keep their link to Junction.

**FreeCAD** (0.20 or newer)

1. Download [Junction-FreeCAD-Workbench.zip](/download/mcad/freecad) and unzip it into FreeCAD's `Mod` folder, so you have `Mod/Junction`. FreeCAD 1.1 and newer have a `Mod` folder for each version: `v1-1` for FreeCAD 1.1, `v26-3` for FreeCAD 26.3. Make the `Mod` folder if it is not there yet.
   - Windows: `%APPDATA%\FreeCAD\v1-1\Mod` (before FreeCAD 1.1: `%APPDATA%\FreeCAD\Mod`)
   - macOS: `~/Library/Application Support/FreeCAD/v1-1/Mod` (before FreeCAD 1.1: `~/Library/Application Support/FreeCAD/Mod`)
   - Linux: `~/.local/share/FreeCAD/v1-1/Mod` (before FreeCAD 1.1: `~/.local/share/FreeCAD/Mod`)
2. Restart FreeCAD and switch to the **Junction** workbench.

Not sure which folder it is? Type `App.getUserAppDataDir()` in FreeCAD's Python console (**View > Panels > Python console**): the `Mod` folder belongs there. When you move to a newer FreeCAD, copy the `Junction` folder to the new version's `Mod` folder.

## Sign in

The first command you use asks you to sign in. Your browser opens Junction, you press **Allow**, and the add-in is signed in for 30 days, the same way the desktop app signs in. In FreeCAD a small window waits meanwhile: it can open the page again, or cancel. **Junction Settings** changes the server (for a self-hosted Junction), signs in again or signs out. The sign-in is kept in `~/.junction/mcad.json`, readable only by you.

## Pull the board

**Pull from Junction** asks for the project. The first pull brings the whole board:

- the board as a solid, its outline (with the cutouts) as a sketch you can edit, and its holes
- every part as a block of its real outline and height, on top of the board or hanging under it for bottom-side parts
- each keep-out as a sketch named `Keep-out: Name [kind]`

After that, a pull lists what changed on the board since the last agreed version, change by change. Untick the ones you do not take; Junction is told which ones you took and which you rejected. A pull also asks before it replaces anything you changed here and have not pushed yet.

A part's height comes from its **Height** field, else from its 3D model. Only a part with neither comes in with an estimated height; give its footprint a Height field in millimetres for the real one. More in [where a part's height comes from](/docs/fab/mcad-exchange).

## Push your changes

Change the board from the mechanical side:

- move, turn or flip a part (in FreeCAD, through its Placement)
- edit the outline sketch, or draw a circle in it for a new hole
- move or resize a hole
- add a keep-out: a sketch named `Keep-out: Antenna [route]`, where the kind is `component`, `route`, `via` or `other`

**Push to Junction** lists what changed since the last pull and sends it as a proposal. Nothing on the board moves yet. In Junction, **File > Export > MCAD Exchange (IDX)...** shows "Fusion 360 sent changes" (or FreeCAD). **Review them** opens the list: tick the changes to take, give a reason for the ones you reject, and press OK. The board changes as one undoable step. Your next pull brings the board as it was agreed, so a rejected change goes back to where it was.

If you can edit the project and are working on both sides yourself, tick **Take them in Junction now** when you push, and the board changes at once.

Some changes cannot be taken on the board side and are said so: a part is added or removed in the schematic, and the hole of a part's pad moves with its part.

## In Fusion 360

- **Sign in.** While your browser is open, Fusion shows a small window with the link, in case no page opened, and a **Cancel** button. The pull or push you started goes on by itself once you have pressed **Allow**.
- **Which design.** The board needs a design that can hold components. In a part design, Junction asks whether to turn it into a hybrid design. Fusion allows no modelling in an assembly design: pull into a hybrid design, save it, and insert that one into the assembly.
- **Which board.** For a project with several boards, the pull window also asks for the board. A design is linked to one of them.
- **Where it is.** Everything is in one component called `Junction PCB`. Draw your enclosure outside of it. You can move the component as a whole: places are measured on the board, so that is no change to it.
- **Your enclosure stays attached.** A pull changes the sketch, the solid and the parts that are there already, instead of making new ones. What you built on a face, an edge or a part of the board stays on it, as long as that face, edge or part is still on the board.
- **Round is round.** Round corners are arcs and holes are circles in the sketch, so you can snap to their centres and change their radius.
- **Moving parts.** Drag a part, or use **Move/Copy**. If Fusion asks about moved parts, choose **Capture Position**. A board only knows parts that lie flat on it: the push window tells you when a part is tilted or lifted off, and sends its place without that.
- **The outline has to be closed.** If a curve of it is missing, the push window says so and sends nothing. A pull brings the outline back.
- **One step back.** A pull is one step of **Undo**. If you cancel it, or something goes wrong half way, the design is as it was before.

## In FreeCAD

The board is a group called **Junction PCB**: the outline sketch, the board, its holes, a block for each part and a sketch for each keep-out.

- **A pull changes these objects where they are.** What you built on them stays in place: a sketch on the board's top face, a shape binder, a pocket over a part, a line taken from the board's edge. If the face or edge something stood on is no longer on the board, the message after the pull names it.
- **One pull is one undo step.** Ctrl+Z takes it back in your document, and the next pull brings it again.
- **Your own changes** that are not in Junction yet are listed in the pull window. Keep them as they are, or replace them with the board.
- **The answer to a push** comes with the next pull: which changes Junction took, and which went back to the board's place.
- **In the push window,** untick what you do not want to send yet. It stays in your model and is listed again the next time.
- **A new hole** is a circle in the outline sketch, or a copy of one of the hole cylinders. Delete a cylinder to remove its hole.
- **A keep-out** is any closed shape in a sketch parallel to the board, also a circle.
- **When the outline or a cutout changes on the board,** its lines in the sketch are drawn again, and dimensions you put on them go. The other lines keep theirs.

A second board opens in a document of its own: pick the other project in the pull window.

## Other CAD programs

Onshape runs in the browser and needs no add-in: see the [live link to Onshape](/docs/fab/onshape-link). Other programs exchange [IDX files](/docs/fab/mcad-exchange).

## With an AI assistant

The add-ins call the `mcad_exchange` tool of [Junction's MCP server](/docs/ai/mcp). An assistant can do the same: `status` shows a waiting proposal as `inbox`, `import` without a file lists its changes, and `decide` takes or rejects them.
