---
title: Layout helpers
summary: Retrace, pin and gate swapping, query and batch edit, Board Insight HUD, Timing Vision and dynamic shape voiding.
section: design
order: 5
new: true
keywords: [retrace, pin swap, gate swap, swap groups, query, batch edit, find similar, hud, board insight, timing vision, dynamic shapes, refill, altium, allegro]
---
## Retrace

**Route → Retrace...** fits tracks you have already routed to the rules as they are now, after you changed a width or a pair gap, without re-routing. Each track keeps its path; widths change, and the two sides of a differential pair move apart or together to the new gap. A preview lists every change, and the changes that would break a clearance are left out and listed.

In the desktop app, **Route → Retrace...** does the same with the same C++ plan: choose the selected tracks, their whole nets or every track, and whether to fit widths, pair gaps or both. The list shows each change and the ones kept for clearance; click a row to see it on the board, and OK applies them as one undo step.

## Pin and gate swapping

Tell Junction which pins of a part are interchangeable in its **Swap Groups** field, for example `IO: 1-8, 11; ADC: A1-A4`. Then **Tools → Optimize Pin and Gate Swaps...** lets those pins (and the identical gates of multi-unit parts) take the nets that make the connections shortest, which untangles the ratsnest before you route. Afterwards **Update Schematic from PCB** carries the swaps back.

![Tools → Optimize Pin and Gate Swaps](design-pin-swap.webp)

In the desktop app, **Tools → Optimize Pin and Gate Swaps...** works the same way (same method, ported to C++ and compared with the browser), offers **Update Schematic from PCB** when it is done, and **Swap Pad Nets** refuses a swap between pads that are not in one swap group.

## Query and Batch Edit

**Edit → Query and Batch Edit...** finds items with an expression in KiCad's rule language, for example `A.Type == 'Via' && A.NetClass == 'Power'`, lists them, and sets one property on all of them at once (like Altium's Find Similar Objects).

![Edit → Query and Batch Edit](design-query-batch.webp)

## Board Insight HUD

**View → Board Insight HUD** shows what is under the cursor right beside it: the item, its net and net class, layer and size, the net's routed length and vias, and the nearest copper of another net with the clearance the rules ask for.

![The Board Insight HUD beside the cursor](design-insight-hud.webp)

## Timing Vision

**View → Timing Vision** colours every net that has a length or delay rule by its margin while you route: green inside its window, amber when short (or close to a limit), red when too long. A small legend lists the nets that are off.

## Dynamic Shape Voiding

**View → Dynamic Shape Voiding** refills zones after every edit, so pours clear around new copper as you route, as Allegro's dynamic shapes do.
