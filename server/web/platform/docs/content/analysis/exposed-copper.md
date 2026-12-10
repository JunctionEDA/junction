---
title: Exposed copper area
summary: Board Statistics shows how much copper is left uncovered by solder mask on each side, for plating and finish quotes.
section: analysis
order: 30
new: true
where: Inspect → Board Statistics...
keywords: [exposed copper, board statistics, solder mask, plating, enig, finish, area, copper area, easyeda]
---

ENIG and other finishes are priced, and gold-plated contacts are planned, by the copper area the solder mask leaves open. **Inspect → Board Statistics...** now lists it under the board's areas:

| Row | Means |
|---|---|
| Front / back copper area | All copper on the outer layer |
| Front / back exposed copper area | The part of it inside a solder mask opening (the copper and the mask openings overlapping): pads, and any copper you opened the mask over |

The rows are also in the report that **Generate Report File...** saves.

## From the AI and scripts

The MCP tool `get_board_info` answers `areas_mm2` with the board, copper and exposed copper areas.

## In the desktop app

The desktop Board Statistics dialog has the same two rows, from the same calculation.

> [!note]
> The desktop app has this too, at Inspect → Board Statistics..., running the same code as the browser.
