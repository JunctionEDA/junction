---
title: Assembly structure, parts lists and display
summary: Flexible sub-assemblies, dissolve, mirror, a structured parts list with part properties, and what is available through the assistant for now.
section: mech
order: 9
new: true
where: In an assembly, the toolbar and the Bill of materials panel
keywords: [assembly, flexible, sub-assembly, dissolve, mirror, mate connector, pattern, parts list, bom, structured, flattened, part number, revision, display state, named view, exploded view, steps]
---
## In the editor

- **Dissolve sub-assembly** brings the parts of the selected sub-assembly into this assembly, with their mates.
- **Move to origin** and **Move to origin and align**, in an instance's right-click menu in the instance list, put the instance's origin on the assembly's (and its axes along the assembly's). Its mates come along as in a drag; a fixed instance does not move.
- **Mirror** makes a copy of the selected instances on the other side of a plane (**YZ: left to right**, **XZ: front to back** or **XY: top to bottom**, picked from a list, through a distance you type). Its form, like the other assembly forms (Position, patterns, mate values), opens in the **Properties** pane at the top of the right dock, not over the model. A part that is its own mirror image is mirrored exactly. A part with a hand is placed the same hand and Junction tells you: mirror the part in its part studio and Replace the copy.
- **Bill of materials** has **Structured** (parts under the sub-assembly they are in) and **Flattened** (every part once, its quantities added up), and a **Rev** column. A click on a line selects its instances.
- **Flexible sub-assembly** marks the selected sub-assembly as flexible, so its own mates are solved with this assembly's and its parts can move here. Its parts' places are kept in this assembly; the sub-assembly's own document is not changed.

> [!warn]
> A flexible sub-assembly is solved by the assistant and stored in the document, but the editor does not move or draw its inner parts yet. Interference, the bill of materials and mass properties read its parts where its own document has them.

## Through the assistant only, for now

These are in the document and work when the assistant makes them. The editor has no controls for them yet.

| Feature | What it is |
|---|---|
| **Move to new sub-assembly** | The selected instances become a new assembly document, placed where they were. |
| **Part-studio mate connectors** | A mate connector made in a part studio is offered on every instance of that part, so a mate can use it. |
| **Two-direction patterns** | A linear pattern with a second direction: rows of the first, a spacing apart. |
| **Pattern from a part's pattern** | Copies placed where a part studio's pattern put its copies. The places are given as numbers, not by naming the feature. |
| **Part properties** | Part number, description, vendor, revision, state and "exclude from BOM", kept in the part studio so every assembly sees them. They show in the bill of materials. |
| **Display states** | A named set of hidden and transparent instances that a person applies to their own view. |
| **Named views** | A camera, with an optional section, display state and exploded view. |
| **Exploded views in steps** | Steps that move or turn groups of parts in order, with lines along each part's path. |
| **Named positions as mate values** | A position reached by driving the mates to stored numbers, which still means something after a part changes. |
| **Snap on insert** | A part placed onto a matching connector, with its mate. |

## Limits

- Mirror places a copy; it does not make a mirrored part, and the copies do not follow their originals.
- The bill of materials is not sortable.
- An exploded view made in the editor is one offset per instance.
