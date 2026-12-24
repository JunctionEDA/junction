---
title: The Library
summary: One place for your design blocks and part libraries, and for the ones other people share.
section: design
order: 7
new: true
where: Home > Library, or the Library tab of the Design Blocks pane
keywords: [library, design blocks, community, part libraries, reuse, starter blocks, share, schematic blocks, snippets, layout reuse]
---

The **Library** holds the pieces you reuse: **design blocks** (a USB-C input, a 3.3 V buck, an ESP32-C3 with its decoupling) and **part libraries** (lists of vendor parts). It replaces the old Part libraries page and the Browse Public Design Blocks window.

A design block in Junction is more than a piece of schematic. When it has a board layout, placing the block in a sheet also brings its parts **placed and routed** to the board the next time you run Update PCB. See the [walkthrough](/docs/design/blocks-tour-find) for the whole path, step by step.

![The Library page](lib-page.webp)

## Find a block or a library

Open **Library** from the home page. One search box looks through everything:

- **Mine** is what you saved or added. **Community** is what other people shared with everybody, plus Junction's starter blocks.
- **All**, **Blocks** and **Parts** narrow the list to one kind.
- Each block shows its schematic, and its board layout when it has one, how many parts it holds, who made it and its license.

![A block, with its schematic and board layout](lib-block-layout.webp)

## Use a block

- **Use in project** opens the project you pick with the block on your cursor. Click to place it.
- **Add to my library** keeps a copy under Mine, to use later from the Design Blocks pane.

Inside the editor, the **Design Blocks** pane has two tabs: **This Project** (the project's own block libraries, as in KiCad) and **Library**. Search the Library tab, select a block to see it, and click **Use in This Project**.

![The Library tab of the Design Blocks pane](lib-pane.webp)

## Save your own

Select parts in a sheet (or on the board), right-click and choose **Save as Block...** Give it a name and a short description, and pick **Who can see it**:

| Choice | Who sees it |
|---|---|
| Only me | You, under Mine |
| My team | Everyone in a team you pick |
| Everyone (Community) | Everybody, under Community |

When the parts are already on the board, **Include its board layout** is ticked: the block keeps their positions, tracks, vias and zones. You can change who sees a block later from its card on the Library page.

![Save as Block](lib-save-dialog.webp)

## Part libraries

Your saved [vendor part](/docs/design/vendor-parts) libraries are listed under **Parts**. They get the same **Who can see it** choice, and a library someone shared can be copied into your own with **Add to my library**.

## Starter blocks

Junction ships a set of blocks by **Junction**, each with a routed layout made with 0.2 mm rules: USB-C 5 V input, USB-C USB 2.0 with ESD, 3.3 V LDO and buck (TI), LiPo charger, USB-UART CH340C, ESP32-C3, RP2040, STM32 minimum system, SWD header, buttons, status LED, I2C pull-ups and a crystal.

## In the desktop app

The Design Blocks pane has a **Junction Library** group next to your libraries. Select a block to see it, and double-click it to keep a copy in the project's **Blocks** library and place it. Saving a block from the schematic also saves its board layout when the board editor is open.

> [!tip]
> AI tools can do all of this: `design_blocks` with `action: "library"` searches, `add_from_library` adds a block, `save` keeps the layout, and `set_visibility` shares. `part_libraries` has `community` and `copy`. See [MCP connector](/docs/ai/mcp).
