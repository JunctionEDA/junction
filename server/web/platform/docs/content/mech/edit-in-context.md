---
title: Edit a part in its assembly
summary: Open a part with the assembly's other parts standing around it, and model against their faces and edges.
section: mech
order: 17
new: true
where: In an assembly, right-click a part → Edit in context
keywords: [edit in context, in context, top-down, context, assembly, reference, lid, project, up to face, neighbour, clearance]
---
A lid has to fit its box, and a bracket has to reach the wall it is screwed to. **Edit in context** opens the part you want to change with the rest of its assembly around it, so you can use what is there instead of measuring it and typing numbers.

## Use it

1. In an assembly, right-click a part in the model or in the instance list and choose **Edit in context**.
2. Its part studio opens in its tab. The other parts are drawn where they stand around it, and are listed under **Parts** as `reference`.
3. Model as usual, and pick from the parts around you: start a sketch on a neighbour's face, project its edges into a sketch, end an extrude with **Up to face**, or put a plane on it.

The parts around are for reference only. No feature cuts them or joins them, they have no mass here, and they are not exported with this part.

## What follows what

- **A change to a neighbour's shape** arrives here by itself: make the box wider and a lid built from its edges is wider too.
- **Moving a neighbour in the assembly** changes nothing here until you ask. Choose **Edit in context** on the part again to take the new places. This keeps the part from shifting while you work on it.
- A part inside a sub-assembly is shown too. In a [flexible sub-assembly](/docs/mech/assembly-structure) it stands where this assembly has it, such as a door left open.
- **Two parts can be shaped around each other.** The box can follow the lid while the lid follows the box: each uses the other as it was when you last chose **Edit in context**.
- Another copy of the same part is shown as it is at that point of the feature list. If the context comes before the part's own features, drag it below them.

It is one feature in the list, **Context:** and the assembly's name. Suppress it to hide everything it brings, or delete it when nothing uses it any more.

## With an AI assistant

`cad_edit_assembly` has the edit `edit_in_context` with the instance's name. The part studio then has the parts around it for `cad_find_geometry` and `cad_edit_features`, as reference bodies.

## Limits

- Boards and model files placed in the assembly are not shown. Use the **Board** feature to see a board in a part studio.
- A copy of the same part in another configuration is not shown.
- Hidden and suppressed instances are left out.
