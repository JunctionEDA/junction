---
title: Signal harnesses
summary: Bundle related nets into a named harness, nest harnesses, and break one out on any sheet with a Harness Connector.
section: design
order: 40
new: true
where: Tools > Signal Harnesses... and Place > Harness Connector
keywords: [harness, signal harness, bus alias, bus group, harness connector, bundle, nested bus]
---

A signal harness is a named bundle of nets, like Altium's Signal Harness. Junction keeps it as a KiCad **bus alias**, so desktop KiCad opens the same project and sees the same nets.

> [!note]
> A signal harness is a bundle of nets inside a schematic. For the physical cables and wires between boards, see [Harness design](/docs/design/harness-design).

## Define a harness

Open **Tools > Signal Harnesses...** in the schematic editor. Pick **New**, give the harness a one-word name and list its members, one per line:

![Tools → Signal Harnesses (schematic)](design-signal-harnesses.webp)

- a net: `SDA`
- a vector bus: `DATA[0..7]`
- another harness, in braces: `{SWD}`. Write `DBG{SWD}` to give its nets a prefix (`DBG.SWDIO`).

The right side shows every net the harness carries, with nested harnesses and vectors flattened, and where the sheet uses it. **Save Harness** writes it to the project. Renaming a harness also renames it inside the harnesses that nest it.

> [!note]
> A harness can't contain itself, directly or through another harness, and can't carry the same net twice. The dialog tells you before it saves.

## Break a harness out

Choose **Place > Harness Connector** (or **Place at Cursor** in the dialog). Junction draws, at the cursor:

- a short bus carrying the harness label `{NAME}`,
- a bus line down from it,
- one bus entry and net label for every net in the harness.

Wire each entry to its pin. In the dialog you can choose which side the entries leave on, a net prefix, and whether the harness label is a plain, global or hierarchical label.

## Carry a harness between sheets

A bus labelled `{NAME}` carries the whole harness. To send it to another sheet, use a global label `{NAME}`, or a hierarchical label and a sheet pin with that text. Every member connects by name at the far end.

> [!kicad]
> This is KiCad's bus group syntax with a bus alias. Junction adds the harness editor, nesting checks and the connector, and doesn't change the file format.

## From the AI assistant and MCP

`apply_changes` takes `{op: "harness", name, members}` to define a harness and `{op: "place_harness", harness, x, y}` to place a connector. The second returns where each entry ends, so a wire can start there. In Python, use `sheet.harness(...)` and `sheet.harness_connector(...)`.
