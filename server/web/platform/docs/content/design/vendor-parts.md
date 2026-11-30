---
title: Vendor parts and part libraries
summary: Search LCSC, DigiKey, Mouser and Farnell, place real parts with symbol, footprint and 3D model, and keep saved part libraries.
section: design
order: 1
new: true
where: Tools → Vendor Parts...
keywords: [parts, lcsc, jlcpcb, digikey, mouser, farnell, distributor, stock, price, mpn, library, symbol, footprint, 3d model, bom, lifecycle, obsolete, nrnd, alternates]
---
Junction can put real, buyable parts straight into your design.

## Find and place a part

**Tools → Vendor Parts...** (or **File → Vendor Parts...**) opens the parts window. Search by part number, value or description ("100nF 0402", "TPS62840", "USB-C receptacle"). Each result shows the manufacturer part number, package, stock and price breaks from the distributors. Press **Place** and the part comes with:

![Tools → Vendor Parts](design-vendor-parts.webp)

- a KiCad symbol, tidied into KiCad library style;
- a footprint, the vendor's own or the matching KiCad standard one;
- a 3D model when the vendor has one;
- fields for the manufacturer, MPN and distributor part numbers.

Vendor parts also show up while you search in KiCad's own **Place Symbols** chooser, in the browser and the desktop app.

## Saved libraries

Keep the parts you use in **saved libraries** (the Libraries tab): share them with your team, use them across projects, or export them as a KiCad library `.zip`.

## Your own API keys

LCSC works out of the box. DigiKey, Mouser and Farnell are available on junctioneda.com; you can also add your own keys in the **API Keys** tab.

## The BOM tab

The **BOM** tab lists every part on the schematic or board with its vendor match, stock and price at your quantity. From there you can assign a vendor part to existing symbols and export a JLCPCB-ready BOM. **Live pricing** compares every distributor and scores each part's supply risk (see [Live BOM pricing and supply risk](/docs/design/bom-pricing)), and **ERP / PLM…** exports or pushes the BOM to your business systems (see [BOM to ERP and PLM](/docs/fab/erp-plm-export)).

### Lifecycle and stock warnings

The **Status** column flags parts that are obsolete, not recommended for new designs (NRND) or short of stock. **View → Show Part Lifecycle Warnings** puts a "!" badge on those symbols in the schematic.

### Part choices and alternates

Add second sources in a symbol's **Part Choices** field. BOM checks then tell you about parts with no second source, alternates in a different package, and lines that cannot be bought in your quantity.
