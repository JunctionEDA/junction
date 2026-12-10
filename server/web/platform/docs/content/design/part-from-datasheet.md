---
title: Symbol and footprint from a datasheet
summary: Read a datasheet PDF's pin table and package drawing and get the part's symbol and footprint, ready to check and save.
section: design
order: 7
new: true
where: Symbol Editor → File → New Symbol from Datasheet... / Footprint Editor → File → New Footprint from Datasheet...
keywords: [datasheet, pdf, pin table, pinout, package drawing, dimensions, symbol wizard, footprint wizard, ipc-7351, qfn, qfp, soic, bga, import part, new part]
---
When a part is in no library, its datasheet already holds everything a symbol and footprint need: the pin table (number, name, type) and the package drawing with its dimension table. This wizard reads both from the PDF and builds the two for you to check.

## Make a symbol (and its footprint)

1. In the **Symbol Editor**, select the library the symbol should go in and choose **File → New Symbol from Datasheet...**
2. Paste the datasheet's web address and press **Read**, or press **Browse...** and pick the PDF on your computer.
3. The line under it says what was found: the part number, the packages with a dimension table, and the pin lists.
4. Choose the **Package** you are using. The footprint wizard and its values are filled in from that package's dimension table, and the pin list that belongs to it is picked.
5. Check the three tabs, then press **Create Symbol**.

![New Symbol from Datasheet, with the symbol and footprint previews](design-datasheet-wizard.webp)

To save the footprint too, tick **Also save the footprint in library** and choose one of the project's footprint libraries. The symbol's Footprint field then points at it.

## Make a footprint (and its symbol)

In the **Footprint Editor**, **File → New Footprint from Datasheet...** opens the same window. **Create Footprint** adds the footprint to the selected library (it asks for one if none is selected), and **Also download the symbol** saves the symbol as a `.kicad_sym` file you can add to a symbol library.

## What to check

| Tab | What it holds | What to look at |
|---|---|---|
| Pins | Number, name, electrical type, and the type the datasheet gave | Types the table left out (they are guessed from the name); add or remove rows for pins the table missed |
| Footprint | The IPC-7351B wizard's parameters | Rows marked **estimated** in orange: the datasheet did not give them, so a JEDEC typical value is used. Compare them with the drawing |
| Datasheet Dimensions | The min / nom / max table read from the drawing | That the letters match the drawing (D, E, e, b, L, D2, E2...) |

Every change rebuilds both previews at once, and the messages under them list pins without a pad and pads without a pin.

> [!warn]
> A datasheet is read as text. A pin table or dimension table that is only a picture in the PDF cannot be read: the wizard then says it found no pins or no dimensions, and you can type them into the tabs yourself.

## How the parts are drawn

- **Symbol:** laid out the KiCad way, like the symbol tidy-up: supplies on top, ground at the bottom, control and clock pins on the left, ports and buses together in pin order, outputs and RF on the right. Supply and ground pins that share a name are stacked, with the extra ones hidden. Reference and value sit above and below the body.
- **Footprint:** the IPC-7351B wizards of the [Footprint Wizard](/docs/basics/libraries): chip, gull wing (SOIC, SOP, TSSOP, QFP), no-lead (QFN, DFN, LGA, with an exposed pad and its paste grid), SOT, BGA (missing balls taken from the ball map) and DIP. It is named the way KiCad's library names packages, for example `QFN-28-1EP_4x4mm_P0.4mm_EP2.6x2.6mm`.

## In the desktop app

The desktop Symbol Editor and Footprint Editor have the same menu items and the same window. Both run one C++ reader and builder, shared with the browser's engine, so a datasheet gives the same symbol and footprint in either.

## For AI assistants

The `part_from_datasheet` tool does the same from a datasheet address: it lists the packages and pin lists it found, builds the chosen package, and says which values were estimated. See [AI assistant tools](/docs/ai/mcp).

> [!note]
> The desktop app has this too, at File in the symbol and footprint editors, running the same code as the browser.
