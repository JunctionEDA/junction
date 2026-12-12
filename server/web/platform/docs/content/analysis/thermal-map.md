---
title: Thermal map
summary: The board's temperature from the power in each part and the current in the copper, with limits per part.
section: analysis
order: 3
new: true
where: Inspect → Thermal Map...
keywords: [thermal, temperature, heat, hot spot, power dissipation, ldo, regulator, cooling, airflow, theta jb, junction temperature, celsius]
---
**Inspect → Thermal Map...** shows how hot the board gets.

![Inspect → Thermal Map](an-thermal-map.webp)

## Where the heat comes from

- Each part's power is filled in for you from its `Power` field, its datasheet or what the part is, and regulators' losses from their input, output and efficiency ([Inputs worked out for you](/docs/analysis/design-inputs)). Type over any number in **Heat sources**.
- Current in the copper: each rail's current is worked out from its loads, and its I²R heating is included (the copper's resistance rises as it heats).

## How it spreads

The board is solved as copper and FR-4 layers joined by vias, losing heat from both faces by natural convection (or the airflow you set) and radiation. Copper pours spread heat well; that is why big ground pours and thermal vias under hot parts help.

## Reading the result

The map colours the board by temperature, and the table lists each part with its board temperature, its junction temperature (from its `Theta JB` field, if set) and its limit. Chips default to an 85 °C limit, passives to 125 °C; set a part's `Max Temp` field to change it. Parts over their limit are flagged.

## In the desktop app

**Inspect → Thermal Map...** in the desktop board editor solves the same model as the browser, ported to C++, with the same settings: the parts' power, the rails' current, the air and the limits. The map is drawn over the board on the layer you choose, and the parts, the hot spots and the rails are listed with their temperatures. Click a part or a hot spot to go to it. The dialog stays open while you edit; run it again after a change.
