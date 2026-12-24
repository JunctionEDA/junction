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
2. In Fusion, open **Utilities > Add-Ins > Scripts and Add-Ins**, go to **Add-Ins**, press **+** and pick the `Junction` folder. Or move the folder into Fusion's AddIns folder yourself:
   - Windows: `%APPDATA%\Autodesk\Autodesk Fusion 360\API\AddIns`
   - macOS: `~/Library/Application Support/Autodesk/Autodesk Fusion 360/API/AddIns`
3. Select **Junction**, press **Run**, and tick **Run on Startup**. A **Junction** panel appears on the Utilities and Solid tabs.

**FreeCAD** (0.21 or newer)

1. Download [Junction-FreeCAD-Workbench.zip](/download/mcad/freecad) and unzip it into FreeCAD's `Mod` folder, so you have `Mod/Junction`:
   - Windows: `%APPDATA%\FreeCAD\Mod`
   - macOS: `~/Library/Application Support/FreeCAD/Mod`
   - Linux: `~/.local/share/FreeCAD/Mod` (`~/.FreeCAD/Mod` before FreeCAD 1.0)
2. Restart FreeCAD and switch to the **Junction** workbench.

## Sign in

The first command you use asks you to sign in. Your browser opens Junction, you press **Allow**, and the add-in is signed in for 30 days, the same way the desktop app signs in. **Junction Settings** changes the server (for a self-hosted Junction), signs in again or signs out. The sign-in is kept in `~/.junction/mcad.json`, readable only by you.

## Pull the board

**Pull from Junction** asks for the project. The first pull brings the whole board:

- the board as a solid, its outline (with the cutouts) as a sketch you can edit, and its holes
- every part as a block of its real outline and height, on top of the board or hanging under it for bottom-side parts
- each keep-out as a sketch named `Keep-out: Name [kind]`

After that, a pull lists what changed on the board since the last agreed version, change by change. Untick the ones you do not take; Junction is told which ones you took and which you rejected. A pull also asks before it replaces anything you changed here and have not pushed yet.

Parts without a **Height** field come in with an estimated height. Give the footprint a Height field in millimetres for the real one.

## Push your changes

Change the board from the mechanical side:

- move, turn or flip a part (in FreeCAD, through its Placement)
- edit the outline sketch, or draw a circle in it for a new hole
- move or resize a hole
- add a keep-out: a sketch named `Keep-out: Antenna [route]`, where the kind is `component`, `route`, `via` or `other`

**Push to Junction** lists what changed since the last pull and sends it as a proposal. Nothing on the board moves yet. In Junction, **File > Export > MCAD Exchange (IDX)...** shows "Fusion 360 sent changes" (or FreeCAD). **Review them** opens the list: tick the changes to take, give a reason for the ones you reject, and press OK. The board changes as one undoable step. Your next pull brings the board as it was agreed, so a rejected change goes back to where it was.

If you can edit the project and are working on both sides yourself, tick **Take them in Junction now** when you push, and the board changes at once.

Some changes cannot be taken on the board side and are said so: a part is added or removed in the schematic, and the hole of a part's pad moves with its part.

## With an AI assistant

The add-ins call the `mcad_exchange` tool of [Junction's MCP server](/docs/ai/mcp). An assistant can do the same: `status` shows a waiting proposal as `inbox`, `import` without a file lists its changes, and `decide` takes or rejects them.
