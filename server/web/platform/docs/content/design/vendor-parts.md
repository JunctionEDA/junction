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

Vendor parts also show up while you search in **Place Symbols** and **Place Footprints**. In the browser, press **A** in the schematic and start typing. Library results stay in place as the vendors answer. Use **Vendor results** at the bottom to jump to their group. Pick a row to preview its symbol and footprint. Placing it keeps the part in the project's vendor library.

In the browser chooser or **Vendor Parts**, click **Filters** to choose suppliers for this search. For only DigiKey and LCSC, clear **KiCad libraries** in the chooser, clear **All vendors**, check **DigiKey** and **LCSC**, then click **Apply**. The **Basic**, **Preferred** and **Extended** checkboxes affect only LCSC. **Reset** restores the sources enabled in your settings.

Each row in the chooser carries a colored tag that says where the part comes from: **LCSC** (blue, also JLCPCB), **Mouser** (navy), **DigiKey** (red) or **Farnell** (orange). Parts from KiCad's own libraries are tagged **KiCad**, parts from the project's libraries **Project**, and parts from a database library **Database**. The desktop app shows the same tags.

## Choose which vendors and libraries show

In the browser or desktop app, sign in and open **Choose Symbol** or **Choose Footprint**. Just below the search bar, above **Item** and **Description**, use **Filters** to show or hide **KiCad**, **LCSC**, **DigiKey**, **Mouser** and **Farnell**. The **LCSC** row lets you narrow results to **Basic**, **Preferred** or **Extended** parts for this chooser. Leave all three checked to include parts without an assembly class.

Click **Filters** to collapse the checkboxes into a one-line summary. The filters stay active. Click again to expand them. Each app remembers whether you left the rows open or closed.

You can also right-click the **Vendors** group or a library and open **Show in Search**. In **Vendor Parts**, open **Show in Search…** beside **Filters** to change your saved choices.

- Turning off a vendor hides its rows immediately. Turn it back on during the same search to restore its results. New searches skip hidden vendors.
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

### Match unassigned lines to LCSC

In **Vendor Parts → BOM**, set the number of boards and click **Auto Match LCSC**. Junction looks for in-stock chip resistors, capacitors and inductors by value and footprint. It compares equivalent values such as 100 nF and 0.1 µF and prefers Basic parts. For a specific manufacturer part number it requires the same code and package. It looks for an ordering code in the MPN, part name, symbol name or value. If the part also specifies a passive value, the listing must agree with it.

Review the suggestions, check the voltage, power, tolerance and pinout, and clear any rows you want to leave alone. Use the part selector to change a suggestion. **Apply** writes the checked assignments to the open sheet or board in one undo step. Other sheets and parts that already have a supplier stay unchanged.

### Lifecycle and stock warnings

The **Status** column flags parts that are obsolete, not recommended for new designs (NRND) or short of stock. **View → Show Part Lifecycle Warnings** puts a "!" badge on those symbols in the schematic.

### Part choices and alternates

Add second sources in a symbol's **Part Choices** field. BOM checks then tell you about parts with no second source, alternates in a different package, and lines that cannot be bought in your quantity.

## In the desktop app

In either desktop editor, **Tools → Bill of Materials with Vendor Prices...** opens the **BOM** tab of Vendor Parts. **Tools → Part Libraries...** opens **My Libraries** in the same window. Pick a part to see its photo, symbol, footprint, price breaks and stock when available.

- **Search** lets you choose a vendor and filter LCSC parts by assembly class. Use **Place Symbol** in a schematic or **Place Footprint** on a board.
- **My Libraries** lets you keep, share and export parts for a project.
- **BOM** includes the sheet or board checks, **Find a part**, **Alternates**, **Auto Match LCSC**, **Get Prices**, **Live Quote** and both CSV exports. Review the proposed matches before applying them. Check voltage, tolerance, power rating and any other requirements that the value and footprint alone cannot specify.

The BOM is available offline. Sign in to look up vendor data or use online libraries. On systems without a supported embedded browser, the desktop editors use their separate native dialogs.

## From the AI

The MCP tool `part_libraries` lists your part libraries and the project's, shows a library's parts, gives the export link, and creates, renames, shares, adds to, notes, refreshes and deletes them, the same as the dialogs.
