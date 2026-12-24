---
title: Reuse a past layout
summary: Select a chip and see how it was placed on your other boards, with its decoupling capacitors, crystal and their tracks, then apply that layout here in one step.
section: design
order: 15
new: true
where: Tools > Reuse Past Layout...
keywords: [layout reuse, reuse layout, design reuse, smart design reuse, past layout, copy layout, decoupling capacitors, decaps, crystal, cluster, zuken, replicate layout]
---

Most chips are laid out the same way every time: the same capacitors beside the same power pins, the crystal tight against its pins, the same short tracks and vias. **Reuse Past Layout** finds how you placed a chip on your other boards and places its small parts the same way here.

## Use it

1. Select the chip on the board (a part with more than eight pads) and choose **Tools > Reuse Past Layout...**.
2. Junction searches your other online projects, and this board, for the same footprint and value. Each layout it finds is listed with its board, how many of its parts have a match here, and how many tracks and vias it brings. The picture shows where each part would go, with the tracks in their layer colours.
3. Pick a layout and press **Apply Layout**. The parts move, the tracks and vias are drawn, and the whole change is one undo step.

The options above the list:

- **My other projects** and **This board** choose where to look. In the desktop app, **Add Board Files...** also reads `.kicad_pcb` files from your disk.
- **Cluster radius** is how far from the chip's outline a part may sit and still count as part of its layout (6 mm by default).
- **Bring tracks and vias** copies the copper between the chip and its parts. Turn it off to move only the parts.

## How parts are matched

A layout is the chip plus every small part (eight pads or fewer) that shares a net with it, other than ground, and sits within the cluster radius. Each part there is matched to the part here that is wired to the **same pins of the chip**: the capacitor on pin 7 there goes to the capacitor on pin 7 here, whatever their references are. When two parts fit the same pins, the one with the same footprint and value wins, then the closer one.

The layout is turned and moved to fit your chip's pads. If your chip is on the other side of the board, the layout is mirrored, and inner copper layers are flipped in their order. The list says what it could not do:

- a part there that has no match here, and why;
- parts wired to the chip here that the other layout did not have;
- a part that would land on another part's body;
- new copper that would come closer to another net than the board's clearance. Run the DRC after applying.

Locked parts are never moved. Tracks and vias already on the board at the same place are not drawn twice.

## For the AI

The MCP tool `layout_reuse` does the same: `mode: "find"` lists the layouts with what each would move, and `mode: "apply"` with the chosen `candidate` applies one (or `propose: true` to show it first). The AI assistant has it as the `reuse_layout` edit.

## Where it runs

In the browser and in the desktop app. Both use the same C++ code to read the other boards and plan the moves, so both offer the same layouts. Searching your online projects needs you signed in.
