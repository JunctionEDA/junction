---
title: Point analysis
summary: Right-click any point of the board to see the stackup, line impedance, DC voltage and current, copper temperature and signal path there, with a profile along the net.
section: analysis
order: 5
new: true
where: Right-click the board → Analyze Point; Inspect → Analyze Point
keywords: [probe, point, analyze point, analyse point, stackup, impedance, z0, zdiff, microstrip, stripline, cpwg, reference plane, voltage drop, ir drop, current density, ipc-2152, temperature, flight time, return via, profile, pin, compare]
---
**Right-click any point of the board and choose Analyze Point** to see what is going on there. The point can be on a track, an arc, a via, a pad or a zone fill, or on bare board. The analysis takes the stackup at that point into account.

The **Point Analysis** pane opens at the bottom of the board editor. **Inspect → Analyze Point** opens the same pane in probe mode: click a point on the board to analyse it. Press Esc, or the probe button in the pane, to leave probe mode.

## What the pane shows

Each row has a quantity, its value, its unit and where the number came from. Rows are grouped:

- **Where.** The item, its net and layer, the position, and the track's width and length, or the via's size and drill.
- **Stackup here.** The copper thickness, the depth in the board, each reference plane with its layer, net and height, Er and loss tangent, the line type (microstrip, stripline or coplanar waveguide), and how solid the reference plane is under a short stretch of the track.
- **Line.** Z0, and Zdiff when the net is one of a pair. Also Er_eff, the delay in ps/mm, and the resistance, inductance and capacitance per mm.
- **DC.** On supply and ground nets, and on any net with a known load: the voltage at the point, the drop from the source in mV and %, the current through this copper, the current density, the IPC-2152 limit for a 10 K rise, and the source pin.
- **Possible states.** Every state the net can be in, worked out from the pins and parts on it: a GPIO driven high or low, released and pulled up or down (by a resistor or an internal pull), floating, two outputs fighting, or an analog pin's range. Each state gives the voltage, the current into each pin, and what each input reads. Figures from a datasheet name their page; typical figures are marked with "~". The schematic simulator shows the same states for a wire.
- **Thermal.** The copper's temperature at the point and its rise above ambient, from the 2.5D thermal map heated by the parts and the copper's own I²R loss.
- **Signal.** On signal nets: the driver and receivers, the length and flight time from the driver to the point, the distance to the nearest return via, and how many reference-plane gaps the path crosses on the way.

A value that starts with **~** is an estimate. The Source column says where it came from: `datasheet p.N`, `typical`, `assumed`, `stackup` or `given`. Hover a row to see the note behind it. Currents and powers you did not give are worked out from the design and the parts' datasheets ([Inputs worked out for you](/docs/analysis/design-inputs)). A number the board cannot support is left out.

## The profile

Under the rows, the plot shows voltage, current and temperature, and Z0 on signal nets, against the distance along the net from its source through the point and on to the far end. Each quantity has its own strip and colour on a shared distance axis. The solid line marks the probed point. Move the pointer over the plot to read the values at any distance, and click to go to that place on the board.

On the board, a small crosshair marks the point and a thin outline shows the path from the source.

## Comparing points

**Pin** keeps the probe. Pinned probes are listed side by side, with a crosshair on the board for each. Tick two of them to see the difference between them, for example the voltage drop or the temperature rise from one point to the other. **Clear** removes the probe and the pinned probes. **Refresh** solves the point again after you change the board.

While the pane is open, hover copper of a net you have probed to see its net, voltage, current, temperature and Z0 at the cursor.

## In the desktop app and the MCP tools

The desktop board editor has the same **Analyze Point** in the right-click menu and the Inspect menu, with the pane docked at the bottom. It runs the same C++ code as the browser. In the browser, the pane needs the board engine. If the pane says the engine is older than the editor, reload the page.

In the MCP tools, it is `simulate_power` with mode `point` and the point's `x` and `y` in mm. In a script, it is `board.probe(x, y, layer=None, item=None, net=None, current=None)`.
