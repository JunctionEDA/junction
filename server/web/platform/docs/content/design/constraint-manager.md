---
title: Constraint Manager
summary: A Cadence-style spreadsheet of every rule: net classes, pairs, net chains, match groups, length and delay targets.
section: design
order: 3
new: true
where: Inspect → Constraint Manager...
keywords: [constraint manager, constraints, rules, net class, differential pair, match group, length, delay, skew, phase, net chain, xnet, topology, stub, cadence, allegro]
---
**Inspect → Constraint Manager...** shows the board's rules as tables, like Cadence Allegro's Constraint Manager, so you set them in one place instead of writing custom rules by hand.

![Inspect → Constraint Manager](design-constraint-manager.webp)

## What you can set

| Sheet | Rules |
|---|---|
| Net classes | Width, clearance, via size, pair width and gap |
| Differential pairs | Width, gap, uncoupled length, phase tolerance |
| Net chains | Nets that run through series parts (resistors, AC caps) treated as one: total length, stub length, daisy-chain topology |
| Match groups | Nets and pairs that must be the same length or delay, to a target, a member or a tolerance |
| Nets | Min and max length or delay for one net |

Every row shows its **status** against the board as it is now: routed length, delay, the margin and whether it passes.

## Tune a whole group

**Route → Tune Match Group...** (or **Tune Group** in the Constraint Manager) adds the meanders that bring every member of a group into its window in one go. Pairs are tuned as pairs, phase first. Each meander is an ordinary KiCad tuning pattern you can edit afterwards, and the whole run is one undo step.

## Where the rules live

The rules are written to the project's `.kicad_dru` as plain KiCad rules, in a marked block, and net class values to the `.kicad_pro`, so desktop KiCad reads and checks them. A few things KiCad's rules cannot say (a match group that contains a net chain, a pair's phase when the pair is also in a group) are checked by Junction's DRC.

> [!tip]
> Turn on **View → Timing Vision** while routing to see each constrained net coloured by its margin.
