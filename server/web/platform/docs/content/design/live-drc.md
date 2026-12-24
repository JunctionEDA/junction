---
title: Live DRC
summary: Design rules are checked around each edit as you make it, and violations are marked on the board at once, without running the full DRC.
section: design
order: 16
new: true
where: Inspect > Live DRC (board editor, off by default)
keywords: [live drc, online drc, continuous drc, design rule check, clearance, violations, markers]
---

With Live DRC on, every edit you make on the board is checked against the design rules a moment later. A violation it causes is marked on the canvas straight away, next to any markers from the last full DRC, and a short note names it.

## How it works

- Only the area around the change is checked: the items you moved or drew, everything near them, the board outline and the zones there. That keeps it fast on a large board.
- A marker goes away when the edit that fixes it is made. **Inspect > Clear DRC Markers** clears the live markers too.
- Checks that need the whole board are left to the full DRC: unconnected items, dangling tracks and vias, the outline's closure, net lengths and skew, and schematic parity.
- Live DRC is off until you turn it on. Choose **Inspect > Live DRC** to turn it on or off. The setting is kept for you in this browser.

> [!tip]
> Run **Inspect > Design Rules Checker** before you send the board out. Live DRC catches mistakes while you work; the full DRC is the final check.

> [!note]
> Coming from Altium? This is the online DRC.

## From the AI

The MCP tool `apply_changes` checks the area it changed the same way and returns the violations in a `live_drc` field, so the AI sees a clearance error it caused in the same step. Pass `check: false` to skip it. `run_checks` runs the full DRC.

## In the desktop app

The desktop board editor has **Inspect → Live DRC** too, a tick in the menu that stays on between sessions. After each edit it runs the local checks (clearances, edge clearance, hole spacing, courtyards, widths, sizes, keep-outs, silkscreen) and marks the violations that involve what you changed or lie round it, next to the full DRC's markers, with a short note at the top of the canvas. A mark goes when the edit that fixes it is made. Unconnected items, net lengths and parity are left to **Inspect → Design Rules Checker**.
