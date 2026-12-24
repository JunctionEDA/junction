---
title: How KiCad thinks
summary: Projects, schematics, symbols, footprints, nets and boards, and how they fit together.
section: basics
order: 1
track: basics
keywords: [beginner, concepts, symbol, footprint, net, netlist, schematic, pcb, layer, workflow, basics]
---
Making a circuit board in KiCad (and in Junction) is two drawings joined by one list.

## The two drawings

1. The **schematic** says *what is connected to what*. It is a diagram: parts are drawn as **symbols** (a resistor is a zigzag or a box, a chip is a rectangle with pins), and **wires** join their pins. Positions on the schematic mean nothing electrically; it is laid out to be easy to read.
2. The **board** (PCB) says *where everything physically goes*. Each part is a **footprint**: the copper pads its real pins are soldered to, its outline and its 3D body. Copper **tracks** join the pads, on one or more copper **layers**.

![The board (PCB) of the same project](basics-board.webp)

## The list between them

Every set of pins joined together in the schematic is a **net** (for example `GND`, `+3V3`, `SDA`). The list of all nets is the **netlist**. When you bring the schematic over to the board (**Tools → Update PCB from Schematic**), each net becomes thin lines on the board called the **ratsnest**: pads that must be joined but are not yet. Routing is replacing the ratsnest with real copper.

## The steps

::learning-path

## Words you will meet

| Word | Meaning |
|---|---|
| Reference | A part's name on the drawing: R1, C3, U2. Given by **annotation**. |
| Value | What the part is: `10k`, `100nF`, `STM32F042`. |
| Library | A collection of symbols (`.kicad_sym`) or footprints (`.pretty` folder). |
| Layer | A sheet of the board: copper (F.Cu, B.Cu, inner layers), silkscreen, solder mask, Edge.Cuts (the outline). |
| Via | A plated hole that joins tracks on different copper layers. |
| Zone | A filled copper area, usually a ground plane. |
| ERC / DRC | Electrical Rules Check (schematic) and Design Rules Check (board). |
| Gerbers | The files a board factory makes your board from. |
