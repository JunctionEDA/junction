---
title: Design blocks and multi-channel layouts
summary: Reuse schematic and layout blocks, and repeat the layout of identical channels.
section: design
order: 8
keywords: [design blocks, reuse, snippet, multi-channel, repeat layout, channels, rooms, copy layout]
---
## Design blocks

The **Design Blocks** pane (View → Panels) holds reusable pieces of schematic and layout: a USB-C input, a buck converter, an LED driver. Drag one into a sheet to place it; on the board, **Apply Design Block Layout** places its footprints and tracks as they were laid out.

![The Design Blocks pane](design-blocks.webp)

## Multi-channel layouts

For designs with identical channels (eight amplifiers, sixteen LED drivers), lay out one channel and repeat it:

1. **Tools → Multi-Channel → Generate Placement Rule Areas...** makes one area per sheet instance.
2. Lay out one channel.
3. **Repeat Layout...** copies its placement and routing to the others. **Update Linked Layouts** keeps them in step later.

> [!note]
> These are KiCad 10 features. They work the same way in the browser.
