---
title: Assemblies
summary: Put parts and boards together with mates, check interference and get a bill of materials.
section: mech
order: 2
new: true
where: + → Assembly (with Mechanical CAD on)
keywords: [assembly, mates, joints, interference, exploded view, bom, motion, gears, mechanical]
---
An **assembly** (`.jasm`) places parts from the project's part studios, other assemblies and boards as instances, and ties them together with **mates**. A solver keeps the mates true while you drag parts and while the part studios change.

- **Mates** (fastened, revolute, slider, planar, cylindrical, ball and more) between mate connectors that are found on the parts' faces, edges and holes.
- **Relations** such as gears, rack and pinion and screws, so moving one part moves another.
- **Patterns**, rigid groups, folders and named positions; **Replicate** puts a screw into every hole like the one you mated.
- **Exploded views** you can save and step through, and **animate** joints.
- **Interference** check, **mass properties**, **measure**, and a **bill of materials**.
- A board of the project is placed like a part and follows the board editor. A connector that does not meet its hole can be [moved from here](/docs/mech/move-board-parts).
- Insert [standard parts](/docs/mech/standard-parts) by name: screws, bearings, pulleys, lead screws, stepper motors. The same search finds suppliers' 3D models.
- **Edit in context** opens a part with the [other parts around it](/docs/mech/edit-in-context), to model against them.
- **Flexible sub-assembly** lets the parts inside a sub-assembly move here, and **Configurations** makes variants of an assembly.
- **Dissolve sub-assembly**, **Mirror**, a structured or flattened parts list, and more through the assistant: see [Assembly structure, parts lists and display](/docs/mech/assembly-structure).
- **Export…** the whole assembly as one file: see [exporting assemblies](/docs/mech/import-export).
- **Create drawing** makes a [mechanical drawing](/docs/mech/drawings) with a parts list and balloons.
