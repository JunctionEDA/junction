---
title: Tabs for open sheets and boards
summary: Every schematic sheet and board you open gets a tab over the canvas, so you can move between them in one click.
section: design
order: 16
new: true
where: View > Show Open Tabs (schematic and board editors)
keywords: [tabs, open sheets, multiple documents, sheet tabs, board tabs, switch sheet, hierarchy, pin tab]
---

KiCad shows one sheet at a time, and going back to the sheet you just left means a trip through the hierarchy. Junction gives each sheet and board you open a tab along the top of the canvas, like a browser.

- **Click** a tab to go back to that sheet or board. It opens where you left it, at the same zoom.
- **×** or a **middle click** closes a tab. Closing the tab you're on opens the one beside it.
- **Drag** a tab to move it along the bar.
- **Right-click** a tab for **Pin Tab**, **Close**, **Close Others** and **Close Tabs to the Right**. Pinned tabs stay at the front and don't close with the others.
- [[Alt+Shift+PageDown]] and [[Alt+Shift+PageUp]] step to the next and previous tab.

The bar appears once you have two or more sheets or boards open. A sheet's tab shows its sheet name and a board's shows its file name. **View → Show Open Tabs** hides the bar.

Your tabs are your own: they're kept in your browser for each project, and your collaborators have their own. A tab whose sheet was deleted goes away by itself.

> [!note]
> These tabs are inside one PCB. The bar at the bottom of the window switches between the PCBs, part studios and assemblies of the project.

> [!tip]
> The assistant can see your open tabs (`get_selection` lists them as `open_tabs`), so you can ask about "the power sheet tab" or "the other board" and it knows which one you mean.
