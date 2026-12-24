---
title: Multi-board systems
summary: Place several boards of a project in one system, connect their connectors pin to pin, and check every net across them in 2D and 3D.
section: design
order: 60
new: true
where: + → System
keywords: [multi-board, system, stack, mezzanine, board to board, connector, cross-board, netlist, 3D assembly, interference]
---

A **system** (a `.jsys` document) holds boards of the project where they sit in the product, and the connections
between their connectors. Its checks follow each net from board to board, so a swapped pin, a supply that meets
ground, or a board that hits another is found before anything is ordered.

## Make a system

1. In the project, use **+ → System** on the tab bar. The System Editor opens in its own tab.
2. **Place → Add Board...** puts a board of the project into the system. Do it once per board.
3. **Place → Connect Boards...** joins two connectors: pick each board's connector, the pin mapping, and leave
   **Move it to mate** ticked to stack the second board onto the first.

The boards are read live. Edit a board in its own tab and the system's checks, nets and views follow.

## Place boards

- Drag a board in the **Layout** view to move it. [[R]] turns it by 90°, [[Shift+R]] the other way, [[F]] flips it
  (its back up).
- The properties on the right take exact X, Y, Z and rotation in millimetres.
- **Mate** on a connection moves the second board so its connector meets the first one's, facing it, at the
  stack gap (by default both connectors' heights).
- The **3D** tab shows the stack; drag to orbit.

> [!tip]
> Pin mapping **Reversed** is for a cable or a connector turned end for end (pin 1 to pin N). **Rows swapped** is for
> a two-row header mated face to face. **Custom** takes your own pin pairs.

## Checks

**Inspect → Check System** lists, in the Messages panel:

| Check | What it means |
|---|---|
| Net mismatch | Mated pins carry nets with different names on the two boards |
| Power short | A supply meets ground, or two different supply voltages meet |
| One-sided net | A pin has a net on one board and nothing on the other |
| Pin count | The two connectors do not have the same pins |
| Not mated | The boards are not placed so the connectors meet |
| Collision | Two boards, or parts on them, take the same space |
| Harness | A harness wire joins different nets, or plugs into a connector that is not there |

Select a message to select what it is about. **Waive** keeps a message listed without counting it.

**Inspect → System Nets** shows each system net with the board nets it joins and the harness wires it runs through.

## Outputs

- **File → Export System Netlist...** writes the system nets as CSV.
- **File → Export Layout (PDF)...** writes the layout and the 3D view.
- **File → Update 3D Assembly** makes (or updates) an assembly document with every board where the system puts it,
  for the full 3D model, mates and interference in the assembly editor.

> [!kicad]
> KiCad has no system level: each board is its own project, and nothing checks that the nets of two boards agree at
> the connector between them.

## From the assistant and Python

The `systems` MCP tool does everything above (`create`, `edit`, `check`, `nets`, `render`, `export`), and
`run_checks` with `scope: "system"` runs the system checks. In a script:

```python
s = project.new_system("Stack", boards=["main", "sensor"])
s.connect("main.J1", "sensor.J1", mapping="straight", mate=True)
print(s.check()["messages"])
```

See also [Harness design](/docs/design/harness-design).
