---
title: Panelization
summary: Put copies of this board, and of other boards, into one panel with rails, tabs, mouse bites or V-scores, then check the panel and dimension it.
section: fab
order: 3
new: true
where: File → Fabrication Outputs → Panelize (Board Array)...
keywords: [panel, panelize, panelization, array, mouse bites, v-score, tabs, rails, fiducials, tooling holes, kikit, mixed panel, board combining, yin-yang, panel drc, panel checks, dimensions]
---
**File → Fabrication Outputs → Panelize (Board Array)...** makes a panel for assembly: copies of this board, and of other boards of the project or from a file, laid out together.

![File → Fabrication Outputs → Panelize](fab-panelize.webp)

## Boards and copies

The list starts with this board. **Add Board...** adds another board of the project (or a `.kicad_pcb` file), so one panel can carry several different boards, as a fab's "board combining" does. For each board in the list set:

| Setting | What it does |
|---|---|
| Columns × Rows | How many copies of that board |
| Yin-yang | Every other copy is turned 180°, so a board with parts on one edge packs tighter and both sides of the panel weigh the same |

**Blocks** puts the boards' blocks of copies in a row or in a column.

## Panel options

| Option | Choices |
|---|---|
| Separation | Milled channels with tabs, tabs with **mouse bites**, or **V-score** lines with copies butted together |
| Spacing | The gap between copies (the router channel) |
| Rails | Width on the top/bottom or left/right |
| Tabs | Width and how many per edge (0 places them by edge length) |
| On the rails | Fiducials, tooling holes, and the panel's name |
| Dimensions | Adds the panel's width and height, the first board's size and the pitch between copies on **User.Drawings** |

## Panel checks

Every change re-runs the panel checks, listed under the preview with a marker on the copy they are about:

| Check | Means |
|---|---|
| Stackup mismatch | The boards have different copper layer counts or thickness and cannot be made as one panel |
| V-score cuts a board | A V-score line runs through a board that is not aligned with the others |
| Copper near V-score / mouse bites | Copper closer to the cut than the clearance, where the break will tear it |
| Copy not held / held on one side | A copy has no tab, or tabs on one side only |
| Channel too narrow | The gap is narrower than the router bit |
| Part off its board | A part sits outside its board's outline (an unplaced part parked beside it), so on the panel it lands on the next board or a rail |
| Part overhangs the edge | A part's body sticks out past its board, into the channel or the next copy |
| Rail too narrow | Rails too thin for fiducials and tooling holes |
| No fiducials | Assembly needs fiducials on the rails |
| Panel too large / too small | Outside the fab's limits (**Largest panel**, and 50 mm) |

**Save** still works when a check fails, after asking.

## Saving

**Download** the panel as a `.kicad_pcb`, or **add it to the project** as a new board that the fabrication package uses as it is. Each copy's nets are renamed `Board_<n>-<net>`, so DRC treats the copies as separate boards.

## From the AI and scripts

The MCP tool `export_fab` with `panel` takes the same options: `nx`, `ny`, `yinyang`, `boards: [{document, nx, ny, yinyang}]` for a mixed panel, `arrange`, `dimensions` and `checks` (the router bit, the clearances and the size limits). The answer lists the checks with the warnings.

## In the desktop app

The desktop board editor has the same dialog under **File → Fabrication Outputs → Panelize (Board Array)...**, built on the same C++ panelizer: the list of boards (**Add Board...** opens a `.kicad_pcb`), the options, a preview with the copies numbered, and the checks. **Save Panel As...** writes the panel board.

> [!note]
> The desktop app has this too, at File → Fabrication Outputs → Panelize, running the same code as the browser.
