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

## In the desktop app

The desktop board editor has **Inspect → Constraint Manager...** with the same worksheets: Physical, Spacing, Electrical, Topology and Match Groups, one row per net class, net chain, differential pair and net, the measured value beside every constraint (green when it holds, red when it does not, with the reason under the sheet) and what applies now greyed in an empty cell. Click a section heading to fold it, double-click a row's name to select its copper on the board. It reads and writes the same marked block of the `.kicad_dru` and the same net classes, so a change made in one app shows up in the other. The lengths and delays are measured with KiCad's own length calculation and net-chain topology, the same way DRC measures them.

**Route → Tune Match Group...** and the **Tune Group** button on the Match Groups page tune a whole group in the desktop app too. The tuning is worked out by one C++ tuner shared with the browser: it lays KiCad's own tuning patterns (the patterns **Tune Length of a Single Track**, **of a Differential Pair** and **Skew** make), first on a copy of the board, and then adds them to your board as one undo step that **Edit → Undo** takes back whole. In a live session your collaborators see the patterns appear like any other edit. A line under the button says how many patterns were added, which target they were tuned to, and why any member is still outside the tolerance (longer than the target, or no free room beside its tracks). From the menu, the command opens the Match Groups page so you can pick the group.

The checks KiCad's rules cannot say (a match group with a net chain, a named or fixed target, a pair's phase when the pair is in a group, and the current a copper must carry) run in the desktop DRC as well, as **Skew between tracks out of range**, **Track width** and via current warnings.

A net carries the current set on its own row, else on its pair, else on its chain, else the largest current of its net classes. The Default class's current applies only to nets whose own classes set none.
