---
title: Assembly structure, parts lists and display
summary: Flexible sub-assemblies, configurations of an assembly, dissolve, mirror, a structured parts list with part properties, and what is available through the assistant for now.
section: mech
order: 9
new: true
where: In an assembly, the toolbar and the Bill of materials panel
keywords: [assembly, flexible, sub-assembly, configuration, variant, dissolve, mirror, mate connector, pattern, parts list, bom, structured, flattened, part number, revision, display state, named view, exploded view, steps]
---
## In the editor

- **Dissolve sub-assembly** brings the parts of the selected sub-assembly into this assembly, with their mates.
- **Move to origin** and **Move to origin and align**, in an instance's right-click menu in the instance list, put the instance's origin on the assembly's (and its axes along the assembly's). Its mates come along as in a drag; a fixed instance does not move.
- **Mirror** makes a copy of the selected instances on the other side of a plane (**YZ: left to right**, **XZ: front to back** or **XY: top to bottom**, picked from a list, through a distance you type). Its form, like the other assembly forms (Position, patterns, mate values), opens in the **Properties** pane at the top of the right dock, not over the model. A part that is its own mirror image is mirrored exactly. A part with a hand is placed the same hand and Junction tells you: mirror the part in its part studio and Replace the copy.
- **Bill of materials** has **Structured** (parts under the sub-assembly they are in) and **Flattened** (every part once, its quantities added up), and a **Rev** column. A click on a line selects its instances.
- **Edit in context**, in an instance's right-click menu, opens the part with the other parts around it: see [Edit a part in its assembly](/docs/mech/edit-in-context).

## Flexible sub-assemblies

A sub-assembly is placed as one rigid piece: a hinge you insert is as open as its own document has it. Select it and choose **Flexible sub-assembly** (type it in the tool search, or find it under **More**) to let its parts move here.

- Drag a part inside it. It moves the way the sub-assembly's own mates let it: the leaf of a hinge turns, a drawer slides.
- Where its parts stand is kept in this assembly, for this instance. The sub-assembly's own document is not changed, so two hinges in one assembly can be open by different amounts.
- A mate of this assembly can hold a part inside it, and then moves it.
- Mass properties, interference, export and the picture of the assembly use the parts where you see them.
- Choose the command again to make it rigid. Its parts go back to where its own document has them.

## Configurations of an assembly

One assembly can be several variants: with and without a handle, with the short or the long bracket, with the door at another offset.

1. Choose **Configurations** (in the tool search or under **More**). The panel opens at the right.
2. **Add list** for named variants, or **Add checkbox** for an option that is on or off.
3. **Add column** to say what the variants change: an instance's **Suppressed**, the **Configuration** of its part, or a number of a mate, such as its offset or a limit.
4. Fill in the table. A cell for a part's configuration takes what its part studio calls it, such as `Large` or `Size=Large`. An empty cell leaves the assembly as it is.

The chooser beside each input shows you that variant. It is your own view: the document and other people's screens stay as they are. **Default** goes back.

To use one part in another size without making variants of the assembly, right-click the instance and choose **Configuration…**. Only that instance changes.

The assistant makes them too, with `configure` in [`cad_edit_assembly`](/docs/ai/mcp): name the variants and say what each one changes. It reads, measures, draws and exports the assembly in any of them, and places a part or a sub-assembly in the configuration you ask for.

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
