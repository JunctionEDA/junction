---
title: Public design blocks
summary: Share a design block with everybody, and add blocks other people shared to your own libraries.
section: design
order: 68
new: true
where: Design Blocks pane, right-click a block > Share Publicly..., or right-click a library > Browse Public Design Blocks...
keywords: [public design blocks, share design block, reuse block, community blocks, snippet gallery, design reuse, license]
---

A design block you made once, an LDO with its capacitors or a USB-C sink with its CC resistors, can help other people too. **Public design blocks** are a gallery anyone can search, and you can add a block from it to your project in two clicks.

## Share a block

1. In the **Design Blocks** pane, right-click one of your blocks and choose **Share Publicly...**
2. Write a short description and pick a license (CC BY 4.0 by default; CC BY-SA, CC0, MIT and the three CERN OHL 2.0 licenses are offered).
3. Click **Share**.

The block's schematic, board and fields are copied to the gallery with your GitHub name on it. Sharing a block with the same name again replaces the public copy; your project's block is never changed by the gallery.

## Use a shared block

1. Right-click any library in the **Design Blocks** pane and choose **Browse Public Design Blocks...**
2. Search by name, keywords or description. Each block shows who shared it, its license, whether it has a schematic, a board or both, and how many times it was used.
3. Select one and click **Add to Library...** (or double-click it). It is copied into one of the project's design block libraries, with **License** and **Shared by** fields, and you place it like any other block.

## Take a block down

Select your own block in **Browse Public Design Blocks...** and click **Take Down**. Copies people already added to their libraries stay theirs, under the license you chose.

> [!tip]
> The assistant can do it too: `design_blocks` with `action: "public"` searches the gallery, `add_public` copies a block into a library, and `share` (after you agreed) and `unshare` publish or take down one of yours.
