---
title: Price and stock when adding parts
summary: Choose Symbol and Choose Footprint show each vendor part's unit price, price breaks and stock while you search.
section: design
order: 18
where: Place > Add Symbol, Place > Add Footprint
keywords: [price, pricing, stock, availability, live price, part price, supply risk, distributor, lcsc, mouser, digikey, farnell, add symbol, add component]
---

While you search, each vendor row under **Vendors** starts its description with the unit price and the stock, for example `$1.234 · 1,200 in stock`. A price that needs a minimum order says so (`$0.0021 at 100+`). Select the row and the details pane lists the **Price** at that vendor, every **Price break**, the **Currency**, the **Stock** and the lead time when the vendor gives one, with a link to the vendor's page.

A library symbol or an **-- Already Placed --** symbol whose fields name a part shows its price and stock in the details pane too, asked of the distributors when you select it and kept for the session.

## For the AI

`get_component` with `price: true` answers the same line for a part: the unit price, distributor, stock, risk and why, for `qty` pieces or for `boards` boards. `find_parts` and `get_library_part` give every vendor part its `stock`, `unit_price`, `currency`, `price_breaks` and the `price_text` the chooser row shows.

## Where it runs

In the browser and in the desktop app, in Choose Symbol (Add Symbol) and Choose Footprint. Both build the price line with the same code. It needs you signed in, since the prices come through Junction's server.
