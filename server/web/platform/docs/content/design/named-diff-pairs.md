---
title: Differential pairs by name
summary: Make any two nets a differential pair, whatever they are called, so the router, the length tuner and the rules treat them as one.
section: design
order: 62
new: true
where: File > Schematic Setup > Project > Differential Pairs
keywords: [differential pair, diff pair, pairing, net names, _P _N, suffix, usb, lvds, ethernet, coupled, router]
---

KiCad finds a differential pair from its net names: the two nets must end in `_P` and `_N`, or `+` and `-`. A pair named `USB_DP` and `USB_DM`, or `TX_A` and `TX_B`, is not recognised, and renaming nets to please the router is not always possible.

In Junction you can list such pairs in the project. Each one then behaves exactly like a pair found by its suffix.

## Defining a pair

Open **File > Schematic Setup > Project > Differential Pairs** and add a row for each pair.

| Column | What to enter |
| --- | --- |
| Pair Name | A name for the pair. Rules written with `inDiffPair('...')` match it. Left empty, the positive net's name is used. |
| Positive Net | The full name of the positive net, as the board shows it, for example `/USB/USB_DP`. |
| Negative Net | The full name of the negative net. |

The list is saved in the project file, so the schematic, the board and the desktop app all read the same pairs. In the desktop app the same page is in both **Schematic Setup** and **Board Setup**, under Project.

## What uses it

- **Route Differential Pair** starts on either net and routes both.
- **Tune Length of a Differential Pair** and **Tune Skew of a Differential Pair** find the partner net.
- Dragging one track of a pair moves its partner when "Keep coupling between differential pairs" is on.
- The design rules check applies the differential pair gap, uncoupled length and skew rules, and `A.isCoupledDiffPair()` and `A.inDiffPair('name')` in custom rules are true for the pair.
- The Constraint Manager lists the pair with the others.

A net that is listed here is paired with the net you name, even when its own name would pair it with another net by suffix.

## From the MCP and the Python harness

| Where | Call |
| --- | --- |
| MCP `apply_changes` | `{"op": "set_diff_pairs", "pairs": [{"name": "USB", "p": "/USB_DP", "n": "/USB_DM"}]}` |
| Python harness | `board.diff_pairs([("USB", "/USB_DP", "/USB_DM")])` |

The list you give replaces the one in the project. An empty list removes every named pair.
