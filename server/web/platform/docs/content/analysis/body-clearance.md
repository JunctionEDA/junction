---
title: 3D body clearance
summary: Check that the parts' real 3D bodies do not hit each other, including on a folded rigid-flex board.
section: analysis
order: 6
new: true
where: Inspect → 3D Body Clearance...
keywords: [3d clearance, body clearance, collision, interference, height, component clearance, fold, rigid flex]
---
KiCad checks parts against each other by their flat courtyards. **Inspect → 3D Body Clearance...** checks their 3D bodies instead: a tall electrolytic overhanging a low chip is fine, two tall parts leaning into each other are not.

![Inspect → 3D Body Clearance](an-body-clearance.webp)

- Bodies come from the parts' 3D models, or a box to the part's height. A footprint's `Height` field sets the height outright.
- Set the minimum gap between bodies.
- On a [rigid-flex](/docs/design/rigid-flex) board, **folded** checks the board as it will be bent, so parts on facing sections do not collide.

## In the desktop app

The desktop board editor has **Inspect → 3D Body Clearance...** with the same two pages. **Clearance** lists every pair of parts whose bodies come closer than the clearance (collisions first, worst first), top, bottom and folded; click a row to select both parts and centre the view on them, and the clashing parts stay lit while the window is open. **Folded View** draws a rigid-flex board folded at its bend areas; **Turn** and **Tilt** turn it. The window stays open while you edit: **Check Again** (or Enter in Clearance) checks the board again. The bodies, gaps and folding are the same code as the browser's, so both apps report the same clashes.
