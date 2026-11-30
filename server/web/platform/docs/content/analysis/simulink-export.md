---
title: Simulink co-simulation
summary: Export the circuit as a MATLAB script that builds it as a Simscape subsystem, with probed nets as outports and chosen sources as inports.
section: analysis
order: 60
new: true
where: Simulator > File > Export to Simulink (.m)...
keywords: [simulink, matlab, simscape, co-simulation, export, m file]
---

Junction can hand the circuit you simulate to MATLAB Simulink, so you can run it inside a larger system model, such as a motor, a controller or a plant.

## Export

In the simulator, choose **File > Export to Simulink (.m)...**. Give the model a name, list the nets you want out of the circuit (the open tab's voltage signals are filled in), and name any sources that Simulink should drive. Junction downloads `<model>.m`.

![Simulator → File → Export to Simulink (.m)](an-sim-file-menu.webp)

Run the script in MATLAB with Simscape installed. It makes a new model with one subsystem, **Circuit**:

- resistors, capacitors, inductors and independent sources become Simscape foundation blocks, joined net by net,
- each listed net gets a voltage sensor and a converter to an **outport**,
- each listed source becomes a controlled source fed from an **inport**,
- ground becomes an Electrical Reference, and a Solver Configuration is added.

> [!note]
> Diodes, transistors, subcircuits and behavioural sources need a Simscape block chosen by hand. The script's header lists every part it left out, and so does the simulator console.

## From the AI assistant and MCP

`simulate` with `export: "simulink"` returns the script instead of running ngspice. It takes `probes` (the outports), `inputs` and `model`. In Python, `project.simulink("circuit.m", probes=["out"])` writes the file.
