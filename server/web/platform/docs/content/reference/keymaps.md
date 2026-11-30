---
title: Altium keymap and chained hotkeys
summary: Switch the editors to Altium Designer's keys, chains such as P then T for Place Track included, or give any command a chain of your own.
section: reference
order: 2
new: true
where: Preferences > Hotkeys > Keymap
keywords: [altium, keymap, preset, chained hotkeys, key sequence, menu letters, P T, shortcuts, hotkeys, switcher]
---

Coming from Altium Designer? You don't have to relearn your fingers. Junction can use Altium's keys in the schematic and board editors, including its **chained hotkeys**: keys pressed one after another, like **P** then **T** to place a track.

## Switch to the Altium keymap

1. Open **Preferences → Hotkeys**.
2. Pick **Altium Designer** in **Keymap** at the top.
3. Click **OK**.

The keymap is kept in your browser, so it's yours alone and your collaborators keep their own keys. Pick **KiCad** to go back.

## How a chain works

Press the first key of a chain (say **P**). A small list appears in the lower-left corner of the canvas. It shows each key that can follow and what it does, the way Altium's menu letters work. Press the next key to run the command. A ▸ means another key follows (**P**, **D**, **L** draws an aligned dimension).

- **Esc**, a click or any key that isn't on the list cancels the chain.
- A chain doesn't start while a tool is in the middle of something, so the keys a tool uses while you draw, like **V** for a via while routing, still work.

## The Altium chains

| Board editor | Does | Schematic editor | Does |
|---|---|---|---|
| P T | Route a track | P W | Draw wires |
| P I | Route a differential pair | P B | Draw buses |
| P V | Place a via | P N | Place a net label |
| P C | Place a footprint | P O | Place a power port |
| P S | Text | P P | Place a part |
| P L / P A | Line / arc | P J | Junction |
| P B / P U / P R | Rectangle / circle / polygon | P T | Text |
| P G | Polygon pour (filled zone) | P S | Sheet symbol |
| P P | Pad | P R / P A | Port (global label) / sheet entry (hierarchical label) |
| P K | Keep-out (rule area) | P V N | No ERC (no-connect flag) |
| P D L / P D C | Linear / centre dimension | P D L, R, E, A, Y, G | Line, rectangle, ellipse, arc, polygon, picture |
| T D | Design rule check | C C | Compile (ERC) |
| T G A | Repour all polygons | T A A | Annotate |
| D R / D K | Rules and layer stack (Board Setup) | R I | Bill of materials |
| V B | Flip board | E G | Drag |

Both editors: **V F** fit, **V D** fit all objects, **V 3** 3D view, **E M** move, **E D** delete, **E C / E T / E P** copy, cut and paste, **S A** select all, **J C** jump to a component (Find), **R M** measure, **G G** grid, **D U** update the PCB from the schematic, **E O S** set the relative origin.

Single keys that change: [[Space]] rotates, [[Q]] switches units, [[Ctrl+M]] measures, [[L]] opens the Appearance panel, [[Shift+S]] cycles the inactive-layer view and [[*]] moves to the next layer. The KiCad commands those keys had keep their menu entries.

## Make your own chains

Right-click any command in **Preferences → Hotkeys** and pick **Add Chained Hotkey...**. Press the keys one after another, then **Enter**. A command can have several chains, and they're listed in the **Chain** column. If a new chain clashes with another command's chain (the same keys, or one starts the other), Junction asks before it moves it.

> [!tip]
> Ask the assistant "how do I place a via?" and it answers with the keys of your keymap. It reads them from the MCP design guide's `shortcuts` topic.
