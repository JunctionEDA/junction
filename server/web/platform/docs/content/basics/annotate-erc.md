---
title: Annotation and ERC
summary: Give every part a reference and check the schematic for electrical mistakes.
section: basics
order: 3
track: basics
keywords: [annotate, annotation, erc, electrical rules, references, R?, errors, warnings, pwr_flag]
---
## Annotate

A freshly placed part is called `R?` or `U?`. **Tools → Annotate Schematic** numbers them all (R1, R2, …). Run it whenever you have added parts; it keeps the numbers you already have.

![Tools → Annotate Schematic](sch-annotate.webp)

## Electrical Rules Check

**Inspect → Electrical Rules Checker** checks the schematic: pins left unconnected, two outputs driving each other, power inputs with nothing driving them, labels that go nowhere. Each problem is listed and marked with an arrow on the sheet; click one to jump to it.

![The Electrical Rules Checker after a run](sch-erc.webp)

- **Errors** need fixing. **Warnings** are worth reading.
- "Input Power pin not driven" on a supply that comes from a connector or a regulator usually means KiCad cannot tell it is powered: place a `PWR_FLAG` symbol on that net.
- You can **exclude** a marker you have checked and accept.

In Junction the ERC runs the same checker as desktop KiCad (on the server), so the results match.

> [!tip]
> Fix ERC before you go to the board. A missed connection is free to fix in the schematic and expensive on a board that has been made.
