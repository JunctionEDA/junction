---
title: Draft, curvature and continuity checks
summary: Ask the assistant whether a part will release from a mould, where its tightest radius is, and how its faces meet.
section: mech
order: 7
new: true
where: Through the AI assistant (the cad_check tool)
keywords: [analysis, draft analysis, undercut, curvature, radius, continuity, tangent, g1, g2, zebra, comb, wall thickness, mould, check]
---
Three new checks look at the surfaces of a part. For now they are available **through the assistant only**: ask it in the chat, or from Claude through the [MCP connector](/docs/ai/mcp). Colour maps drawn on the model are coming; they are not on screen yet.

| Check | What it tells you |
|---|---|
| **Draft** | How far each face leans back from a pull direction. Faces are sorted into those that release, those with too little draft, undercuts, and faces that lean both ways. |
| **Curvature** | The tightest radius of each part and of each curved face, and where it is. |
| **Continuity** | How the faces meet along every edge: sharp, tangent, or curvature-continuous. Edges that are nearly but not quite smooth are listed as findings. |

The assistant can also look at one edge closely: its curvature along its length and the angle between its two faces.

## Ask for a check

Say what you want to know, for example:

- "Check the lid for draft, pulling along Z, with at least 2 degrees."
- "What is the smallest radius on the handle?"
- "Are the faces round the grip tangent to each other?"

The answer lists what is wrong in plain sentences and names the faces or edges, which the assistant can then highlight in a picture.

## What it does not do yet

- No draft, curvature or zebra colours on the model in the editor, and no curvature comb drawn on a curve.
- Wall thickness is measured on the mesh, so it is good to about the mesh's tolerance.
