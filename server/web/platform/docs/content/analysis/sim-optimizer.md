---
title: Simulation optimizer
summary: Let the simulator choose part values that meet your goals, then snap them to values you can buy.
section: analysis
order: 21
new: true
where: Simulator > Simulation > Optimize...
keywords: [optimize, optimizer, spice, goal, tune, e96, e24, values, parameter]
---

The optimizer moves part values inside the bounds you set until the circuit's measurements meet their goals. It is like PSpice's Optimizer.

## Set it up

Open the [simulator](/docs/analysis/spice), set up an analysis, then choose **Simulation > Optimize...**.

![Simulator → Simulation → Optimize](an-sim-menu.webp)

- **Values to move**, one per line: `R2 = 1k .. 100k E96`. A part or a `.param` value, its bounds, and an optional E-series (E6 to E192) to get standard values.
- **Goals**, one per line: `measurement = target`, `min measurement` or `max measurement`, using the simulator's measurements.
- **Simulations at most**: how many runs it may spend (60 by default).

The optimizer runs the circuit many times (Nelder-Mead search). It shows the best values it found, then the same values snapped to the series, and what each set measures.

## From the AI and Python

`simulate` with `optimize` does the same through [MCP](/docs/ai/mcp). In [Python](/docs/ai/python):

```python
project.optimize(params=[{"name": "R2", "min": "1k", "max": "100k", "series": "E96"}],
                 goals=[{"measure": "vout", "target": 3.3}])
```

> [!note]
> The snapped values can miss the goal slightly. Check them in the result before you change the parts.
