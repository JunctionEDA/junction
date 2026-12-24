---
title: "Block walkthrough 3: On the board, routed"
summary: Step 3 of 4. Update PCB brings the block's parts already placed and routed.
section: design
order: 71
new: true
where: Board editor > Tools > Update PCB from Schematic... (F8)
keywords: [design block walkthrough, update pcb, layout reuse, routed block, tutorial]
---

**Previous:** [2. Place it](/docs/design/blocks-tour-place)

## 5. Update the board

Open the board and run **Tools → Update PCB from Schematic...** ([[F8]]). **Group footprints based on symbol group** and **Apply design block layouts to new groups** are on. Click **Update PCB**.

![Update PCB from Schematic](lib-update-pcb.webp)

## 6. Drop it in place

The block's parts arrive as one group, already placed and routed as in the Library, following your cursor. Click to put it down. Tracks between the block's parts are there; connections to the rest of your board show as ratsnest lines, ready to route.

![The routed block on the cursor](lib-board-on-cursor.webp)

![The block on the board](lib-board-placed.webp)

The group stays linked to the block. To lay it out again later, select it and choose **Apply Design Block Layout** from the right-click menu.

**Next:** [4. Save a block of your own](/docs/design/blocks-tour-save)
