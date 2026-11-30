---
title: Striped net colours
summary: Draw a net's tracks striped, dashed or dotted so nets with close colours, or no colours, still stand apart.
section: design
order: 13
new: true
where: Appearance panel > Nets, right-click a net > Striped Tracks / Dashed Tracks / Dotted Tracks
keywords: [net colour, net color, pattern, stripes, dashed, dotted, colour blind, appearance, nets]
---

Net colours run out quickly on a busy board, and some pairs of colours are hard to tell apart, especially with colour blindness. A track pattern gives a net a second mark that doesn't depend on colour.

## Setting a pattern

In the **Appearance** panel, open the **Nets** tab, right-click a net and choose one of:

| Pattern | What you see |
| --- | --- |
| **Solid Tracks** | The track as usual (the default) |
| **Striped Tracks** | Bands across the full width of the track |
| **Dashed Tracks** | A thin dashed line along the middle of the track |
| **Dotted Tracks** | A row of dots along the middle of the track |

The pattern is drawn over the track in a shade that stands off its colour: darker on a light track, lighter on a dark one. It works with or without net colours, and in every net colour mode.

Patterns are saved with the project's net settings, so everyone working on the board sees them. They only change how the editor shows tracks. Plots, Gerbers and the 3D view are not affected.

> [!tip]
> Pair a pattern with a net colour for the nets you care about most, such as a striped red for the battery input and a dotted red for the regulated rail.

## From the AI and scripts

The `net_pattern` edit of the MCP tool `apply_changes` takes `net` and `pattern` (`stripes`, `dashes`, `dots` or `solid`).
