---
title: Current-carrying capacity check
summary: Give a net class, net, pair or chain the current it carries, and the rules check flags every track too narrow and every via too small for it.
section: design
order: 19
new: true
where: Inspect > Constraint Manager > Electrical > Current
keywords: [current, amps, ampacity, track width, ipc-2221, temperature rise, power, via current, current capacity, drc]
---

A power track that's too narrow runs hot. You can set the current a net carries, and the rules check makes sure every track and via on it can carry that current.

1. Open **Inspect → Constraint Manager** and go to the **Electrical** sheet.
2. In the **Current** columns, type the current in amps (**A**) on a net class, a net, a differential pair or a net chain. **Rise (K)** is how much warmer the copper may get, 10 K when you leave it empty.
3. Run the rules check (or keep **Live DRC** on). **Actual** shows **OK**, or how many tracks and vias are too small.

Each track is held to IPC-2221 at its layer's copper thickness from the stackup (35 µm when the board has no stackup), with inner layers derated as IPC-2221 does. A track that's too narrow gets a **Track width** error that gives the width it needs, for example:

`Track width (rule 'CM net class Power current 2 A', 10 K rise, 35 µm copper: min width 0.781 mm; actual 0.25 mm, carries 0.875 A)`

A via that's too small gets a warning that says how many vias side by side carry the current. The check assumes 25 µm of plating in the barrel.

When more than one object sets a current for a net, the most specific wins: the net, then its pair, then its chain, then its net class. A net in several classes takes the largest current.

> [!note]
> The check is per conductor: every track and via of the net must carry the whole current. That's right for a supply run from a regulator to its load. On a net that splits into branches, set the current on the branch nets instead, or check the real current in each branch with **Inspect → Power Integrity** (IR drop).

The currents are saved with the Constraint Manager in the project's rules file. The desktop app keeps them but doesn't check them yet.

> [!tip]
> The assistant sets currents with `set_constraints` (`objects: [{kind: "class", name: "Power", current: 2}]`), reads them with `get_constraints`, and `run_checks` reports what's too small.
