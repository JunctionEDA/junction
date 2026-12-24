---
title: Choosing footprints
summary: Give every symbol the footprint of the real part you will solder.
section: basics
order: 4
track: basics
keywords: [footprint, assign footprints, cvpcb, package, 0603, 0805, soic, qfn, smd, through hole]
---
A symbol says what a part does; its **footprint** says how big it is and where its pads go. A 10k resistor can be a tiny `0402` chip, a `0805`, or a through-hole part with legs. Pick the package you will actually buy.

## One at a time

Press [[E]] on a symbol and fill in **Footprint**, using the library browser button next to it. For example `Resistor_SMD:R_0805_2012Metric`.

## All at once

**Tools → Assign Footprints** opens the footprint assignment window: symbols on the left, footprint libraries and footprints on the right, filtered to ones that fit. Pick a footprint for each and press **OK**.

![Tools → Assign Footprints](sch-assign-footprints.webp)

## Check against the datasheet

For chips, check the package name and pin numbering against the part's datasheet (the **Datasheet** field links it). Junction can also open and read datasheets for you, see [Vendor parts](/docs/design/vendor-parts).

> [!tip]
> Parts picked from [Vendor parts](/docs/design/vendor-parts) come with a matching footprint and 3D model already set.
