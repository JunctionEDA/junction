---
title: Design assertions
summary: Give a requirement a check that is measured on the board, such as a length, an impedance, a decoupling distance or a voltage drop, and see it pass or fail on every save and in CI.
section: collab
order: 22
new: true
where: Inspect > Requirements... (board editor, browser and desktop)
keywords: [assertions, design assertions, unit tests, requirements, checks, length, impedance, decap, decoupling, ir drop, voltage drop, ci, pass, fail, verification, test bench]
---

A requirement such as "USB is 90 ohm" or "every supply pin has a capacitor within 2 mm" is only useful while someone checks it. A **design assertion** is a line of text on a [requirement](/docs/collaboration/requirements) that the board engine measures for you. It works like a unit test for the board: it passes or fails, with the measured figure.

## Write one

Open **Inspect > Requirements...**, add or edit a requirement and fill in **Assertion**. One check per line; a requirement passes when every line passes.

| Check | Example | Passes when |
| --- | --- | --- |
| `length` | `length DDR_D* <= 50 mm` | every named net is routed no longer than the limit (also `>=`) |
| `match` | `match DDR_D* within 0.5 mm` | the longest and shortest of the nets differ by no more than this |
| `impedance` | `impedance USB_DP USB_DM diff 90 ohm +-10%` | every track of the nets is within the tolerance on the real stackup (leave `diff` out for single ended) |
| `decap` | `decap U1 U2 within 2 mm` | every supply pin of the chips has a capacitor to ground within this distance |
| `ir_drop` | `ir_drop +3V3 <= 3 % at 1.5 A from U4` | the DC drop on the rail stays under the limit (percent or mV) |
| `vias` | `vias USB_D* <= 2` | no net uses more vias |
| `width` | `width +5V >= 0.5 mm` | no track of the nets is narrower (or wider, with `<=`) |
| `routed` | `routed class:DDR` | the nets have no open connections |
| `distance` | `distance Y1 U1 <= 5 mm` | the two parts are no further apart, centre to centre |

Nets are names, patterns with `*` and `?`, or `class:Name` for a whole net class. A `#` starts a comment. The dialog reads the line as you type and says what it does not understand.

## Run them

- **Run Assertions** in the dialog measures every assertion now. The **Check** column shows Pass or Fail with the figure, and the list below shows each line. Click a line to select the nets or parts it measured and go to the worst spot.
- **On every save** the assertions run again. In the browser that is a moment after each edit; in the desktop app, when you save the board. If an edit breaks a requirement that was passing, a message names it.
- The result is kept with the requirement, and its status becomes Met or Failed. A requirement you set to Waived keeps that status.

## In CI

Two ways to fail a pipeline when an assertion fails:

- The MCP tool `design_assertions` with `action: "run", strict: true` measures the board and answers with an error when anything fails.
- `GET /api/projects/<id>/requirements/results?strict=1` answers the kept results, with status 409 when any requirement fails. Use it after a run to gate a merge or a [release](/docs/collaboration/releases).

The AI can also try a line without keeping it (`action: "try"`), which is handy while it routes: "does this net still meet its length?"

> [!note]
> Assertions belong to requirements, so they need an online project. They are measured on the board; the schematic editor shows the results but does not run them.
