---
title: Copy and move between projects
summary: Put parts, assemblies, boards or whole folders of one project in another, with everything they need.
section: collab
order: 6
new: true
where: Right-click a tab, or a row on the Home tab → Copy or move to another project…
keywords: [copy, move, project, duplicate, transfer, reuse, another project, folder, part studio, assembly, board, export, import]
---
A design can go from one project to another as a **copy**, or the documents themselves can **move**, with their links, comments and history.

1. Right-click a tab, or a PCB, part, assembly, folder or file on the **Home** tab, and choose **Copy or move to another project…**
2. Choose **Copy** or **Move**, and the project: type to find it, or take **New project**. Pick a folder there if you want one.
3. **What goes** lists everything that will arrive, and why. Press **Copy** or **Move**, then **Open** in the note to go there.

![Copy or move to another project](copy-to-project.webp)

An AI that is [connected to Junction](/docs/ai/mcp) can do it too: "copy the Motor mount assembly into my Drill press project, in the folder Jigs".

You need to be able to edit the project the documents go to. To move them, you need to be able to edit the one they come from as well. Someone who may only view a project can copy from it, unless its owner turned that off.

## What comes along

Nothing in the other project reads from the one it came from, so a document brings what it needs:

- An **assembly** brings its part studios and sub-assemblies, and what those are made from.
- A **part studio** brings the parts it derives from, the board its case is fitted to, and the files it imported.
- A **board**, a **schematic** or a **project file** brings its whole PCB: the KiCad project with all its sheets, libraries and 3D models. A library or a 3D model can go on its own.
- A **drawing** brings what it is a drawing of.
- A **folder** brings everything in it, and what that needs from elsewhere.

A part held to an earlier version comes with its history, so it still looks the way it did at that version.

Something both projects have already, such as the same standard screw, is used where it is and not copied again. When the other project has something else under the same name, the one that arrives gets a number: **Lid 2**.

## Moving

A moved document keeps its link, its comments and its history, and people who have it open stay in it. What another document in the old project still uses stays there, and the new project gets a copy of that.

A move is refused when something that stays would lose the very document you asked for: an assembly without its part, a release without its board. The dialog names what uses it. Copy it instead, or press **Move anyway** and those documents show the part as missing.

## Copying a whole project

**Make a copy** of a project, and **Duplicate** on a folder, work the same way: the parts, assemblies and drawings of the copy use the parts of the copy. Changing one leaves the other alone.
