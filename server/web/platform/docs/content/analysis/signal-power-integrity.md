---
title: Signal and power integrity
summary: Check return paths, via stubs and backdrill on fast signals, and the DC voltage drop and AC impedance of your power rails.
section: analysis
order: 2
new: true
where: Inspect → Signal Integrity..., Inspect → Power Integrity...
keywords: [signal integrity, si, power integrity, pi, ir drop, voltage drop, current density, return path, reference plane, via stub, backdrill, pdn, impedance, decoupling, rf fence]
---
## Signal integrity

**Inspect → Signal Integrity...** checks fast and RF nets for the things that ruin them:

![Inspect → Signal Integrity: return paths and stubs](an-signal-integrity.webp)

- **Reference plane:** how much of each track runs over solid ground on the next layer, and where it crosses a gap or a split. Tracks over a gap are drawn on the board. A gap counts against the signal's edge: a short gap under a slow signal such as USB 2.0 is left out or is a warning, and only a long one is an error. The pad entry inside the part a net connects to is not checked, since the pour is cut back round pads there by design. [Waveforms, eyes and DDR timing](/docs/analysis/signal-waveforms) simulate the signal itself.
- **Return vias:** when a signal changes layers, is there a ground via close by for its return current?
- **Via stubs:** the unused barrel of a through via on a fast signal, with its length and the frequency it starts to hurt. Mark a via for **backdrill** and the drill files include the backdrill job.
- **RF feeds:** a ground via fence on both sides of the feed (within 2.5 mm), with the antenna's own pads and keep-outs left out of the check.
- **In the desktop app:** **Inspect → Signal Integrity...** in the desktop board editor runs the same return path and stub checks as the browser, ported to C++ and checked against it on real boards, finding by finding. It runs as it opens: the verdict, every checked net with its solid, gap, edge and far lengths and its worst stub, the findings (errors first) and the backdrill plan are listed, and each finding is marked on the board. Click a finding or a planned backdrill to go to it. **Backdrill Vias** writes the plan into the vias' backdrill settings in one step you can undo, so the drill files carry it. The dialog stays open while you edit. Its Waveform, Eye / Channel and DDR Timing pages are described in [Waveforms, eyes and DDR timing](/docs/analysis/signal-waveforms).

## Power integrity

**Inspect → Power Integrity...**

![Inspect → Power Integrity: DC drop with its map](an-power-integrity.webp)

- **DC drop:** set the load currents on a rail and its source. Junction solves the voltage across every pour and track and shows the drop as a colour map, with the worst voltage at each load and where the current density is too high.
- **AC:** the impedance of the power distribution network over frequency, from your decoupling capacitors, planes and vias, against a target impedance.

- **Every rail after routing:** when the AI lays out and routes a board, it solves the DC drop of every supply rail before calling the board done. A rail over 3 % gets its thin feed tracks widened where the rules allow; a rail still over the limit is reported with what feeds it badly (a track that runs round the board edge, a plane cut up by signal tracks) and the fix, a plane or pour under its loads. From Python: `board.power_check()`.

- **Junctions and thin tracks:** both solvers follow a track that ends in the middle of another one (a T), even when it lands a little off the other track's centre line or when two tracks leave the same point. A via sitting on a track, or a pad a track runs straight through, joins it there. On a coarse grid (0.2 mm cells) a thin track that feeds a small pad is no longer called an island.

- **Short answers for the AI:** on a big board the full answer lists every load, track and via. The AI can ask for `summary` (the verdict, the worst load, the first findings and counts of the rest) or a `limit` on every list. From Python: `board.ir_drop(net, summary=True)`.

- **In the desktop app:** **Inspect → Power Integrity...** in the desktop board editor runs the same DC drop solve as the browser, ported to C++ and checked against it board by board. Pick the net, set the current and run: the verdict, the loads and the tracks and vias over their IPC-2221 limit are listed, and the drop or the current density is drawn over the board on the layer you choose. Click a load or a track to go to it. The dialog stays open while you edit, so you can widen a track, refill the zones and run again. Its **AC Impedance** page runs the AC check above the same way: pick the net, set the target or the ripple and current step, and run. The impedance curve is drawn against the target with the curve after the suggested capacitors, every capacitor is listed with its ESR, its total inductance and its resonance (click one to go to it), and the suggestions are listed under it.

> [!tip]
> The DC drop and the [thermal map](/docs/analysis/thermal-map) are solved together: hot copper has more resistance.
