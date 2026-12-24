---
title: Layout candidates
summary: Place the board several ways, see each result scored side by side, apply the best or keep them as branches to route and compare.
section: design
order: 42
new: true
where: Tools > Layout Candidates... (board editor, browser and desktop)
keywords: [layout, placement, candidates, auto place, score, variants, ranking, branches, compare, seeds, congestion, crossings, ratsnest, parallel layouts]
---

A first placement is rarely the best one. **Tools > Layout Candidates...** runs Auto Place several ways, scores every result and shows them beside the board as it stands, so you choose a placement by its figures before you route anything.

## Generate

- **Place** takes all unlocked footprints, or only the selected ones. Locked footprints stay where they are in every candidate.
- **Candidates** is how many ways to try (2 to 12). They differ in which group of parts goes down first, the order the groups follow in and the spacing between parts.
- **Spacing** is the gap Auto Place keeps between courtyards. **Seed** makes the run repeatable: the same seed on the same board gives the same candidates.
- **Weights** say what matters most to you: length to route, crossings, congestion and area. Raise one and the ranking follows it.

**Generate** places the board in memory only. Nothing on the board moves until you apply a candidate.

## Read the cards

Each candidate is a card with a small picture of the placement and its figures. **Board now** is the first card, scored the same way.

| Figure | What it is |
| --- | --- |
| To route | The shortest length that would join every signal net, in mm |
| Crossings | How many of those connections cross each other |
| Busiest spot | Routing demand over capacity in the densest cell (above 100 % is tight) |
| Over capacity | The share of the board where demand is above capacity |
| Clashes | Courtyards that overlap |
| Off board | Parts outside the board outline |
| Area | The box round all parts |

The score is 100 for the best candidate and lower for the others. Green marks the best figure in each row. Red cells on the picture are where routing would be tight.

## Keep one, or keep several

- **Apply to Board** moves the parts to the picked candidate in one undo step.
- Tick **Keep as a branch** on the candidates worth a closer look and press **Save as Branches**. Each becomes a [branch](/docs/collaboration/history) of the project named "Layout A", "Layout B" and so on, with that placement already on its board. Route each one, then merge the winner.
- **Compare with Main...** opens the side by side [compare view](/docs/collaboration/history) between the main board and a saved branch. **Open Branch** opens it in the editor.

> [!note]
> Branches need an online project, and they start from the main line, so open the dialog on the main project rather than on a branch.

## For the AI

The MCP tool `layout_candidates` does the same: `mode: "find"` answers the scored candidates, `mode: "apply"` places one, and `mode: "branches"` saves the ones you name as branches. See [Claude and other AI tools (MCP)](/docs/ai/mcp).

## Whole-board runs in Python

`board.design(candidates=4)` goes further and lays out and routes the whole board several ways (connector edge, via budget, pin swaps, untangle pass), scoring each with `board.score_layout` from unrouted connections, DRC errors, via count, track length and compactness. The best one stays on the board.

```python
result = board.design(candidates=4)
for c in result["candidates"]:
    print(c["name"], c["score"])
```

`board.snapshot()` and `board.restore(snap)` put a board back exactly, if you want to compare by hand.

> [!tip]
> Candidates multiply the run time. Start with 3 or 4 on a small board.
