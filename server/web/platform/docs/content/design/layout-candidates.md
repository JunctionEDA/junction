---
title: Layout candidates
summary: Lay a board out several ways, score each layout and keep the best one.
section: design
order: 42
new: true
where: AI assistant, or board.design(candidates=4) in Python
keywords: [layout, placement, candidates, auto place, score, variants, ranking]
---

A first placement is rarely the best one. Layout candidates lay the board out several ways and score each one, then keep the best and show you the ranking.

## What changes between candidates

Each candidate changes one thing that has a big effect on the result:

- which board edge the connectors face,
- the via budget the router may spend,
- pin and gate swaps before routing,
- an untangle pass that rotates parts so their nets cross less.

Each layout gets a score (`board.score_layout`) from unrouted connections, DRC errors, via count, track length and how compact the board is. The best one stays on the board.

## Run it

Ask the [AI assistant](/docs/ai/assistant) to "lay out the board and try 4 candidates", or in [Python](/docs/ai/python):

```python
result = board.design(candidates=4)
for c in result["candidates"]:
    print(c["name"], c["score"])
```

`board.snapshot()` and `board.restore(snap)` put a board back exactly, if you want to compare by hand.

> [!tip]
> Candidates multiply the run time. Start with 3 or 4 on a small board.
