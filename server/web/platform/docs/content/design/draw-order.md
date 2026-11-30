---
title: Draw order within a layer
summary: Bring a shape, text or image to the front of its layer or send it to the back, so overlapping graphics stack the way you want.
section: design
order: 18
new: true
where: Edit > Draw Order (board editor), or right-click > Draw Order
keywords: [draw order, z-order, bring to front, send to back, bring forward, send backward, stacking, layer order, overlap, logo]
---

KiCad draws the items of a layer in the order they're saved in the file, and it sorts the file each time it saves. So you can't choose which of two overlapping shapes is on top. In Junction you can, the same way as in a drawing app.

Select one or more board items (shapes, text, images, tracks or zones; footprints keep their own order), then use **Edit → Draw Order** or right-click → **Draw Order**:

| Command | Keys (⌘ on a Mac) | Does |
|---|---|---|
| Bring to Front | `Ctrl+Shift+]` | Above everything on its layers |
| Bring Forward | `Ctrl+]` | Past the next item it overlaps on a shared layer |
| Send Backward | `Ctrl+[` | Under the next item it overlaps |
| Send to Back | `Ctrl+Shift+[` | Under everything on its layers |

Selected items keep their stacking among themselves. An item you never moved stays in the file's order, under anything you brought forward and over anything you sent back.

The order is saved in the project file, not the board file, so the board stays in KiCad's format and every collaborator sees the same stacking. Deleting an item drops its place in the order.

> [!note]
> Draw order changes how the board looks in the editor and in screenshots. Gerbers draw each layer as one dark image, so the order doesn't change them.

> [!tip]
> The assistant can restack items too, with the `draw_order` op of `apply_changes`. `get_items` shows each restacked item's `draw_order`.
