---
title: Fabrication package
summary: Gerbers, drill, placement and BOM for your factory in one zip, made in the browser, with a quote and a share link.
section: fab
order: 1
new: true
where: File → Fabrication Package...
keywords: [fabrication, gerber, drill, zip, jlcpcb, pcbway, dkred, oshpark, quote, order, share with manufacturer, cpl, bom, package]
---
**File → Fabrication Package...** makes every file a factory needs in one step, in the browser, and downloads them as one `.zip`.

![File → Fabrication Package](pcb-fab-package.webp)

## Pick your manufacturer

Choose **JLCPCB**, **PCBWay**, **DKRed** or plain **KiCad** defaults. The preset sets the Gerber options, the drill format, the column names in the BOM and placement file, and the part rotations the factory expects (JLCPCB's CPL rotations, for example). You can still change each option:

- tent all vias; subtract solder mask from silkscreen;
- PTH and NPTH in one drill file or two;
- plot references and values;
- leave out parts marked **Do not populate**.

The files are plotted the way KiCad's own plotter does, layer by layer.

## Order

- **Send to PCBWay** uploads the files and opens PCBWay's quote page with your board filled in.
- For other factories, upload the zip on their site.

## Share with Manufacturer

**Share with Manufacturer...** stores the package behind a link your factory or assembler opens without an account, with the board's summary (size, layers, finish) and your note. You see each link's expiry and download count, and can revoke it.

## The single files

The usual KiCad entries under **File → Fabrication Outputs** (Gerbers, Drill Files, Component Placement, Bill of Materials) are there too, for one file at a time.

![File → Fabrication Outputs → Gerbers](pcb-gerbers.webp)
