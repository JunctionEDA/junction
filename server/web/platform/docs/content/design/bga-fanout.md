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

## Taken corners

A ball's via normally goes to the corner that points away from the package centre. If a via or track of another net, or a pad of a part under the package, is already there, the ball takes another free corner instead. A ball next to a via of its own net joins that via and gets no second one. Only a ball with no free corner at all is skipped, with the reason.

## Which layer each ring leaves on

The fanout also plans the escape. The outer rings leave on the surface. Each further signal layer takes one ring, plus one more for every track that fits between two vias. Layers that hold a supply plane are left out, and so is the far side when bypass capacitors sit under the package. If the rings do not all fit, the result says how many more signal layers are needed.

## In the desktop app

The desktop board editor has the same **Route → Fanout BGA...**. Choose the package, the rings left for surface escape, the via size and whether vias may go in the pads; the dialog selects the package and lists the vias and tracks it will add, the balls it skips and why, and which layer each ring leaves on. **Fanout** adds them as one undo step. The plan is worked out by the same C++ as the browser's engine, compared with it on real boards, so both apps fan a package out the same way.

## From the AI and Python

The `fanout` edit of `apply_changes` does the same, and so does `board.fanout("U5", kind="bga")` in [Python](/docs/ai/python) (`via_in_pad=True` where nothing else fits, `skip_rings="auto"` to leave as many rings on the surface as tracks fit between the balls). The result lists `rings`, each with its layer and nets, so the escape can be routed ring by ring: `board.route(nets=ring["nets"], layers=[ring["layer"]])`.
