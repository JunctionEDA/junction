---
title: Vendor parts and part libraries
summary: Search LCSC, DigiKey, Mouser and Farnell, place real parts with symbol, footprint and 3D model, and keep saved part libraries.
section: design
order: 1
new: true
where: Tools → Vendor Parts...
keywords: [parts, show in search, hide vendors, only digikey, filter vendors, recent, recently used, lcsc, jlcpcb, digikey, mouser, farnell, distributor, stock, price, mpn, library, symbol, footprint, 3d model, bom, lifecycle, obsolete, nrnd, alternates]
---
Junction can put real, buyable parts straight into your design.

## Find and place a part

**Tools → Vendor Parts...** (or **File → Vendor Parts...**) opens the parts window. Search by part number, value or description ("100nF 0402", "TPS62840", "USB-C receptacle"). Each result shows the manufacturer part number, package, stock and price breaks from the distributors. Press **Place** and the part comes with:

![Tools → Vendor Parts](design-vendor-parts.webp)

- a KiCad symbol, tidied into KiCad library style;
- a footprint, the vendor's own or the matching KiCad standard one;
- a 3D model when the vendor has one;
- fields for the manufacturer, MPN and distributor part numbers.

Vendor parts also show up while you search in KiCad's own **Place Symbols** and **Place Footprints** choosers, in the browser and the desktop app. They are listed in a **Vendors (LCSC, Mouser, DigiKey, Farnell)** group above your libraries (named for the vendors you keep, see below), which says "Searching…" while the vendors answer and how many parts they found. Pick a vendor part like any other row: its symbol and footprint are shown, and the part is kept in the project's vendor library when you place it.

Each row in the chooser carries a colored tag that says where the part comes from: **LCSC** (blue, also JLCPCB), **Mouser** (navy), **DigiKey** (red) or **Farnell** (orange). Parts from KiCad's own libraries are tagged **KiCad**, parts from the project's libraries **Project**, and parts from a database library **Database**. The desktop app shows the same tags.

## Choose which vendors and libraries show

If you only buy from one distributor, turn the others off. Right-click the **Vendors** group or any library in **Place Symbols** or **Place Footprints** and open **Show in Search**: tick or untick **KiCad Libraries**, **LCSC**, **Mouser**, **DigiKey** and **Farnell**. In the **Vendor Parts** window the same list is under **Show in Search…** next to the vendor menu.

- A vendor you turn off is not asked at all, so searches come back sooner. The group is renamed for the vendors that are left, for example **Vendors (DigiKey)**.
- **KiCad Libraries** hides the libraries of your global library table from the choosers. Your project's libraries, **Recently Used** and **Already Placed** stay. The power symbol tool always lists them.
- The choice is kept on your account, so the browser and the desktop app follow it, and the assistant's `find_parts` searches only those vendors. At least one vendor stays on.
- In the Vendor Parts window, **All vendors** means the vendors you kept; pick one vendor from the menu to search it anyway.

## Recently used parts

The vendor parts you place are remembered, newest first, on your account. They are listed:

- in the **Search** tab of **Vendor Parts...** until you search, with **Clear** to empty the list;
- in the **Vendors** group of **Place Symbols** and **Place Footprints** while the search box is empty, in the browser and in the desktop app.

A part placed in the desktop app shows up in the browser's list and the other way round, so the parts of the board you are working on stay one click away. The list keeps your last 50 parts. The assistant reads it with `find_parts` and `recent: true`.

## Thermal vias in an exposed pad

LCSC footprints often draw the thermal vias of an exposed pad as plain vias with no pad number. Junction now gives each one the number of the exposed pad it sits in, the way KiCad's own footprints do, so the vias join the pad's net (usually ground) instead of being left as copper on no net. This applies to parts imported from now on: a part imported earlier keeps its old footprint until you place it again or change its footprint.

## Change a part's footprint

Set the symbol's **Footprint** field, then run **Tools → Update PCB from Schematic** with **Replace footprints with those specified in the schematic** ticked. The new footprint goes where the old one was, keeps its rotation and side, and its pads take the schematic's nets by pin number, so the tracks stay connected. From Python: `board.swap_footprint("U7", "Package_SON:Texas_DRC0010J_ThermalVias")` does both steps and lists any pad of the new footprint left on no net.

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

## In the desktop app

Both desktop editors have **Tools → Part Libraries...** and **Tools → Bill of Materials with Vendor Prices...**, native dialogs that use the same account and server as the browser.

- **Part Libraries...** lists your libraries and the project's, with each library's parts. **New...**, **Rename...**, **Delete**, **Share with Project**, **Refresh All** and **Export for KiCad...** (a zip with the symbol library, the footprints and the 3D models) do what the browser's buttons do. **Add Part...** searches the vendors and saves a part, **Edit Note...** keeps a note with it, and **Place** (or a double click) puts the part on the cursor: its footprint on the board, or its symbol on the sheet, with the vendor fields filled in.
- **Bill of Materials with Vendor Prices...** lists every part of the board (or of every sheet) as order lines, asks each line's vendor for stock, price breaks and lifecycle, and runs the same BOM checks. **Alternates...** offers parts in the same package, cheapest in stock first, and writes the one you pick onto the line's parts (the old part stays in **Part Choices**), **Find a Part...** gives a line without a vendor part one, **Live Quote** prices every line at every distributor with its supply risk, and **JLCPCB BOM...** and **Full BOM...** save the two CSV files.

The lines, prices, checks and risk scores come from one C++ core shared with the browser's engine, compared with the browser's on thousands of BOMs, so both apps show the same numbers.

## From the AI

The MCP tool `part_libraries` lists your part libraries and the project's, shows a library's parts, gives the export link, and creates, renames, shares, adds to, notes, refreshes and deletes them, the same as the dialogs.
