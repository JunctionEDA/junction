---
title: Reliability analysis
summary: Predict the board's failure rate (FIT) and MTBF from its parts, and see which parts limit it.
section: analysis
order: 22
new: true
where: Inspect > Reliability Analysis... (schematic and board editor)
keywords: [reliability, mtbf, fit, failure rate, mil-hdbk-217, sn 29500, lifetime]
---

Inspect > Reliability Analysis... makes a parts-count reliability prediction. Each part gets a base failure rate for its class, scaled for temperature (Arrhenius) and for the environment, plus its solder joints. The total is the board's failure rate in FIT (failures per 10⁹ hours) and its MTBF.

![Inspect → Reliability Analysis](an-reliability.webp)

## Settings

- **Ambient temperature**: the board's operating temperature.
- **Environment**: from ground benign (office, lab) through ground mobile, naval, airborne and automotive to space.
- **Mission time** and **Required MTBF**: the dialog reports the chance the board survives the mission and warns when the MTBF is under the requirement.

The result lists the failure rate by part class and by part, largest first, so you can see what to improve. A part's `FIT` (or `Failure Rate`) field overrides its base rate, `Reliability Class` sets its class and `Temperature` its own temperature. **Export as CSV...** saves the table.

## From the AI and Python

`review_design` with rule `reliability` reports the same findings. In [Python](/docs/ai/python): `board.reliability(ambient_c=60, environment="ground_mobile")` or `sch.reliability()`.

> [!note]
> The rates are typical values for commercial parts, after MIL-HDBK-217F and Siemens SN 29500. Use the result to compare designs and find weak parts, not as a qualification figure.

## In the desktop app

The desktop board editor has the same **Inspect → Reliability Analysis...**: the conditions on the left, the failure rate, MTBF and findings with the tables by class and by part on the right. It runs the browser's prediction, ported to C++ and checked against it part by part, so both apps give the same FIT. Click a part to select it on the board; **Export as CSV...** writes the same columns as the browser.
