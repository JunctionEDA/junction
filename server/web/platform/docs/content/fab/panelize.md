---
title: Panelization
summary: Repeat the board into a panel with rails, tabs, mouse bites or V-scores, fiducials and tooling holes.
section: fab
order: 3
new: true
where: File → Fabrication Outputs → Panelize (Board Array)...
keywords: [panel, panelize, panelization, array, mouse bites, v-score, tabs, rails, fiducials, tooling holes, kikit]
---
**File → Fabrication Outputs → Panelize (Board Array)...** makes a panel of your board for assembly.

![File → Fabrication Outputs → Panelize](fab-panelize.webp)

| Option | Choices |
|---|---|
| Copies | Columns × rows, and the spacing between them |
| Separation | Milled channels with tabs, tabs with **mouse bites**, or **V-score** lines with copies butted together |
| Rails | Width on the top/bottom or left/right |
| On the rails | Fiducials and tooling holes |

The preview shows the panel's outline. Then **download** it as a `.kicad_pcb`, or **add it to the project** as a new board that the fabrication package uses as it is. Each copy's nets are renamed `Board_<n>-<net>`, so DRC treats the copies as separate boards.
