---
title: BGA fanout
summary: Give every ball of a BGA a dogbone track and via in one step, leaving the outer rings to escape on the surface.
section: design
order: 43
new: true
where: Route > Fanout BGA... (board editor)
keywords: [bga, fanout, dogbone, via in pad, escape, grid array]
---

Route > Fanout BGA... fans out a grid-array footprint: each ball gets a short track to a via between the balls (a dogbone), so inner balls can reach the inner layers.

## Use it

1. Select the BGA, or let the dialog pick the first one on the board.
2. Set **Rings left for surface escape**. The outer rings usually route out on the top layer, so they get no via.
3. Set the via diameter and hole. They start from the board's via rules.
4. Turn on **Via in pad** for balls where a dogbone via does not fit between the balls.
5. Check the preview, which lists every skipped ball and why, then click OK.

The tracks and vias go in as one step, so [[Ctrl+Z]] takes them all back.

## From the AI and Python

The `fanout` edit of `apply_changes` does the same, and so does `board.fanout("U5", kind="bga")` in [Python](/docs/ai/python) (`via_in_pad=True` where nothing else fits).
