---
title: Hidden net labels
summary: Name a wire's net with a label that is not drawn, so a busy sheet stays clean while the connection stays.
section: design
order: 67
new: true
where: Label Properties > Hide label, or the Properties panel's Visible (schematic editor)
keywords: [hidden label, invisible label, hide net label, net name, unlabelled wire, name a wire, clean schematic]
---

Sometimes a wire needs a net name, for the netlist, the board or a simulation, but the label would only clutter the sheet. A **hidden net label** names the net exactly like a normal label and simply isn't drawn.

1. Place a label as usual (**Place → Add Label**, global and hierarchical labels too) or double-click an existing one.
2. Tick **Hide label (name the net without drawing it)** and click **OK**. In the Properties panel the same switch is **Visible**.

The label still connects, names the net, follows it to the board and takes part in the electrical rules check. It is left out of PDF, SVG and printed plots.

To see and edit hidden labels, turn on **View → Show Hidden Fields**: they appear in the hidden-item grey and can be selected. Turn the option off and they disappear again, and can no longer be picked by accident.

The label is stored the way KiCad stores invisible text, `(hide yes)` in the label's text effects, so no new file format is needed and the desktop app shows and saves it the same way.

> [!tip]
> The assistant can do it too: `apply_changes` with `{op: "hide_labels", names: ["SDA", "SCL"]}` hides every label with those names on the sheet, `hidden: false` shows them again, and `add_label` takes `hidden: true`.
