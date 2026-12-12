---
title: Price and stock on the canvas
summary: Select a part and a small chip beside it shows its price at the quantity you will build and how many the distributors have in stock, coloured by supply risk.
section: design
order: 18
new: true
where: View > Show Part Prices
keywords: [price, pricing, stock, availability, live price, part price, supply risk, distributor, lcsc, mouser, digikey, farnell, flux, chip]
---

Select one part, a footprint on the board or a symbol on a sheet, and a small chip appears above it:

**$0.012 · 1,240,000 in stock**

- The price is the unit price at the quantity you build: how many of that part the board or sheet uses, at the distributor that has stock for all of them for the least, with that distributor's price break.
- The stock is what LCSC, Mouser, DigiKey and Farnell have together.
- The dot is the part's supply risk, the same score as the [BOM pricing](/docs/design/bom-pricing): green is low, amber medium, red high or critical. Grey means it is still asking, or has no price.

Hover the chip to see the part number, the distributor, and what makes it a risk (short stock, long lead time, one distributor, end of life).

The chip reads the part from its fields: an **MPN** (best with **Manufacturer**), or an **LCSC**, **Mouser**, **DigiKey** or **Farnell** part number. A part with none says **No part number**; give it one in [Vendor Parts](/docs/design/vendor-parts). A part no distributor lists says **Not listed**. Approved alternates in the **Part Choices** field count against single sourcing.

Prices are asked once the selection settles and kept for the session, so clicking around costs nothing. Turn the chip off with **View > Show Part Prices**.

## In Choose Symbol and Choose Footprint

While you search, each vendor row under **Vendors** starts its description with the unit price and the stock, for example `$1.234 · 1,200 in stock`. A price that needs a minimum order says so (`$0.0021 at 100+`). Select the row and the details pane lists the **Price** at that vendor, every **Price break**, the **Currency**, the **Stock** and the lead time when the vendor gives one, with a link to the vendor's page.

A library symbol or an **-- Already Placed --** symbol whose fields name a part shows its price and stock in the details pane too, asked of the distributors the same way the chip is.

## For the AI

`get_component` with `price: true` answers the same line for a part: the unit price, distributor, stock, risk and why, for `qty` pieces or for `boards` boards. `find_parts` and `get_library_part` give every vendor part its `stock`, `unit_price`, `currency`, `price_breaks` and the `price_text` the chooser row shows.

## Where it runs

In the browser and in the desktop app, in the schematic and the board editors. Both build the chip with the same code. It needs you signed in, since the prices come through Junction's server.
