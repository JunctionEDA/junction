---
title: Live BOM pricing and supply risk
summary: Ask every distributor about every part at once, see the best offer per line and a supply-risk score before you order.
section: design
order: 17
new: true
where: The BOM tab of a PCB → Live pricing
keywords: [bom, pricing, price, stock, availability, lead time, supply chain, risk, distributor, octopart, activebom, mouser, digikey, lcsc, farnell, sourcing]
---
The BOM tab already prices each line at the vendor its fields name. **Live pricing** goes further: it looks up each line's manufacturer part number at every distributor you can reach, picks the best offer, and scores how risky the part is to buy.

## Get live prices

1. Open the PCB's **BOM** tab.
2. Set **Boards** to the number you are building.
3. Click **Live pricing**.

Junction asks LCSC, and Mouser, DigiKey and Farnell if you saved API keys for them in **Vendor Parts > API Keys**. Lines are matched by manufacturer part number. A line that names a vendor part (an LCSC, Mouser, DigiKey or Farnell field) also uses that part's MPN.

Answers are kept for half an hour, so changing the board count does not ask again. **Re-quote** asks the distributors again.

## What you see

Each line gets four more columns:

- **Best offer**: the cheapest distributor with stock for the whole quantity, with the unit and line price. If nobody has enough stock, it is the one with the most, marked *(short)*. Click it to see every distributor's offer: part number, stock, lead time, lifecycle, the quantity you would have to buy (a reel's minimum, for example) and the price.
- **Dist.**: how many distributors list the part.
- **Lead**: the shortest factory lead time quoted, in weeks.
- **Risk**: the supply-risk score, 0 to 100. Hover it for the reasons.

The bar above the table shows the **best mix** total, what the order costs at each distributor alone (and how many lines it can fill), and how many lines are low, medium, high or critical risk.

Prices in other currencies, such as Farnell's pounds, are compared in dollars at fixed approximate rates. Totals for one distributor stay in its own currency.

## How the risk score works

The score adds up four things:

| Factor | Points |
| --- | --- |
| Stock across all distributors | none 40, less than you need 30, under five builds 15, under twenty builds 5 |
| Factory lead time | over 26 weeks 20, over 12 weeks 10, over 8 weeks 5; doubled when stock covers under five builds |
| Single source | one distributor can fill the order 15, two can 5; no approved alternate in **Part Choices** 10 |
| Lifecycle | obsolete or discontinued 40, last time buy 30, not for new designs 20, preliminary 5 |

A part no distributor lists scores 60 plus the alternate points. Under 20 is low, under 40 medium, under 70 high, and the rest critical.

To lower a score, add a second source to the symbol's **Part Choices** field (see [Vendor parts](/docs/design/vendor-parts)), or pick a part with more stock and distributors.

## From the AI and Python

`get_bom` with `quote: true` adds `best_offer` and `supply_risk` to every line and a `supply` summary. `offers: true` lists every distributor's offer, and `refresh: true` asks again.

## In the desktop app

**Tools → Bill of Materials with Vendor Prices... → Live Quote** in either desktop editor asks the same distributors and shows the best mix, each distributor's total and how many lines it can fill, and a **Risk** column with each line's level and score. The scoring is the same code as the browser's (see [Vendor parts](/docs/design/vendor-parts#in-the-desktop-app)).
