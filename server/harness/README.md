# kicad_harness

Drive KiCad schematics and boards with plain Python calls. This local example draws an LED indicator,
checks its connections and writes an SVG for visual inspection before any PCB work.

```python
import kicad_harness as kh

project = kh.new("indicator")
sch = project.schematic()
parts = {
    "J1": {"value": "Input", "lib": "Connector:Conn_01x02_Pin", "footprint": "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical"},
    "R1": {"lib": "Device:R", "value": "1k", "footprint": "Resistor_SMD:R_0603_1608Metric"},
    "D1": {"lib": "Device:LED", "value": "LED", "footprint": "LED_SMD:LED_0603_1608Metric"},
}
nets = {"IN": ["J1.1", "R1.1"], "LED_A": ["R1.2", "D1.2"], "GND": ["D1.1", "J1.2"]}
sch.build(parts, nets, groups={"Indicator": list(parts)}, labels=["IN"])
sch.title("Indicator (V1)", rev="V1")
before = sch.nets()
print(sch.tidy())
assert sch.nets() == before
print(sch.check(warnings=True))
project.save()
sch.svg("indicator.svg")
```

Nothing here writes KiCad file text. Every call becomes an edit for the design engine, which is the
web editor's own code (the same symbol placement, connectivity, ERC/DRC, placement engine and
autorouter), so the files stay valid and open in KiCad.

## Three ways to run it

| | Where the design is | How |
|---|---|---|
| Local files | a folder of KiCad files | `kh.open(folder)` / `kh.new(folder)`, then `project.save()`. Needs Node 20+ for the engine. |
| Online project, from your computer | a project on a Junction server | `kh.connect("https://site", token, "project name")`. Edits appear live for everyone, with a cursor. |
| Online project, from an AI assistant | the same | The assistant calls the server's `run_python` MCP tool with a script; `project`, `kh` and `parts` are already defined. |

Install for local use, from the repository:

```bash
pip install -e server/harness            # add [pdf] to read datasheet PDFs locally
```

The engine is `server/static/dist/harness-engine.js` (built by `npm run build:harness`); an editable
install finds it there. Otherwise set `KC_HARNESS_ENGINE` to its path, and `KC_NODE` if `node` is
not on the PATH. KiCad's libraries are read from a KiCad installation when there is one
(`KICAD_SYMBOL_DIR`, `KICAD_FOOTPRINT_DIR`), else from KiCad's library repository, cached in
`~/.cache/kicad-harness`.

With a coding agent (Claude Code, Codex, Gemini CLI, Cursor, Copilot and the like), the cheapest
setup is local: ask it to write and run a script with this package in the project folder. For a
project on the server, add the MCP server `https://<site>/mcp` to the agent (the site's `/connect`
page has the line for each one) and it uses `run_python`. No model is assumed anywhere: the package
is plain Python and the server speaks standard MCP.

## Before starting the PCB

Apply these drawing rules automatically when creating, editing or cleaning up a schematic. Prioritise
electrical correctness, then readability, compactness, visual consistency and efficient use of page space.
Keep schematic edits and PCB work in separate scripts. On every editable sheet, including the root and
sub-sheets, run `sch.tidy()`. The equivalent MCP edit is `format_schematic`, sent alone in its own
`apply_changes` call. Compare every pin, component, value, footprint, unit, intentional no-connect and
net before and after cosmetic work. Undo and fix any unintended difference.

On every sheet, keep each local net label horizontal and just above its wire. Point the text inward
from the left end (0°) or right end (180°). Check that the wire runs beneath the entire name. Extend
a clear end only as far as needed on the grid, or use another horizontal run on the same net.
Resolve every `formatting.local_labels` finding before PCB work.

For AI work through Junction, review every sheet for the affected PCB after editing and before
any PCB sync, placement or routing. Include the root sheet and every unreviewed sibling sheet.

1. Call `check_layout` with the sheet's `document` and `verify: true`, without `inspection`. Request each
   `verification_page` from 1 through the returned `verification_pages` for that sheet. Inspect the
   fresh whole-sheet drawing and every detail image. Zoom into each section and every dense area,
   using `render_view` for additional views. Check rectangular borders, centred circuits and headings,
   margins, compact wiring, power names, passive fields, symbols and annotations.
2. Resolve all errors, overlaps and formatting issues. Review every ERC warning, fixing its cause or
   explaining why it is intentional. Repeat formatting and verification after edits. Render and inspect
   the saved result again. Both electrical and visual verification are mandatory.
3. From the same client, repeat `check_layout` for the same sheet with `verify: true` and an
   `inspection` describing what you saw in the overview and close-ups, which pins or nets you checked,
   what you fixed and how you handled warnings. Wait for `pcb_review.passed` on every current sheet.
   Later schematic edits require a new review. If an image or check fails, stop before the PCB.

For local files, inspect `sch.svg(path)` at full-sheet scale and zoomed in. Check `sch.nets()`,
`sch.overlaps()`, `sch.check(warnings=True)` and `sch.review()` for every sheet. A local report or an
edit preview cannot record the MCP review.

## The calls

Sub-sheets: `project.new_sheet("Power", title="Power supplies")` makes a hierarchical sub-sheet (its file and its
sheet symbol on the root sheet) and returns it to draw on; `build(..., ports=[nets that leave the sheet])` ends
those nets in global labels (`hierarchical=True`: hierarchical labels, brought out by `root.sheet_pins("Power")`);
`project.sheets()` lists the sheet files and `board.sync()` reads the whole hierarchy.

Schematic (`project.schematic()`): `place`, `attach`, `decouple`, `connect`, `net`, `label`, `power`,
`no_connect`, `move`, `rotate`, `remove`, `set`, `text`, `build` (a whole sheet from a netlist), and to
read: `refs`, `parts`, `pins`, `pin`, `nets`, `net_of`, `unconnected`, `check`.

`build(groups={"Title": [refs]}, notes={"Title": "why ..."})` draws functional groups. Use
`section(title, refs, notes)`, `frame(box, title, notes)` and `note(text, near=ref)` on an existing sheet.

- Give each electrical function a complete rectangle with straight edges and square corners. Use
  0.13 mm muted-red (`#9F3A33`) dashed graphics. Adjacent cells can share a border and the sheet frame
  can form an outer edge. Reserve the title block. If an obstacle clips a divider, move the contents
  or resize the cell until all edges are complete. Keep every border clear of circuitry and text.
- Measure the whole circuit including fields, labels, wires and power symbols. Reserve space for a
  heading and centre the visible contents horizontally and vertically. Leave two grid steps (2.54 mm)
  of padding wherever practical. Balance opposite margins, fit each cell to the circuit and align
  related sections in a grid. Keep the circuit compact even on a large sheet.
- Centre one short, bold black heading above its circuit inside the same cell. Use 3.5 mm for headings
  (3 to 4 mm consistently) and about 1.27 mm for fields. Always use “Decoupling” for a section of
  supply capacitors. Reserve “Bypass” for an actual bypass path or operating mode. Put the IC name
  in the IC's own cell. Keep only useful notes, such as impedance,
  placement limits, assembly exceptions, firmware settings, startup order or reference designs.
  Avoid obvious descriptions, manufacturer banners and repeated values.
- Keep standard KiCad symbol and wire colours. Draw signals left to right and power top to bottom.
  Use short horizontal and vertical wires on the 1.27 mm grid, clear junctions and few crossings.
  Move parts closer before extending a wire. Remove unnecessary steps, bends and detours. Use labels
  for distant connections and align short, consistent stubs on common axes. Check `layout()`,
  `sections()` and `overlaps()`.

`tidy()` straightens simple wire runs, arranges power and passive fields and reports remaining overlaps.
`autoplace_fields(*refs)` resets selected symbols, including an explicit `#PWR` reference. Standard 2.54 mm
power marks with 1.27 mm text put the name exactly 3.81 mm above the supply pin or below the ground pin
on the same vertical axis. Other sizes leave about 0.55 mm between visible edges. Keep power marks
above and grounds below their connections, with short wires and matching heights where practical.
Keep series resistors horizontal on the wire with both pins on the same row. Put the reference just
above the wire on the left and the value on the right. Align parallel resistors in a column. Keep
pull-ups and pull-downs vertical. Stack the fields of vertical resistors, capacitors and inductors
close beside their bodies. Keep filters and pulls by their pins and decoupling in evenly spaced banks.
Never bend wires solely to make room for text.

`title("Name (V1)", rev="V1")` fills the title block. Use `page("A3")` to choose a paper size or
`fit_page()` to centre the drawing clear of the title block. `build` measures each block before packing
the page. Always check the finished drawing.

More for the board and for later scripts: `board.fence(path, spacing, net, offset)` is a row of vias along a path you
choose; `board.sync()` after a redrawn sheet keeps the routing (a net the sheet renamed carries its tracks, vias and
zones to the new name, listed under `nets_renamed`); a net wired without a label can still be named in a later script
by the name `build` was given (kept in a hidden "Net names" field of one of its parts); `sch.pin_names("Lib:Name")`
gives a library part's pins as {number: name}. `board.silkscreen(rev="V1")` is the
last pass of a layout: every reference beside its own part and on nothing (made smaller, turned or moved where it
does not fit, hidden only as a last resort), each connector pin's net name beside it, and the board's name, version
and date in free room; `board.rules(min_text_height=0.6)` first lets it print smaller on a crowded board. `board.cleanup()` is KiCad's Cleanup Tracks & Vias
(segments in one line merged, doubled tracks and vias removed); `board.score()` rates the layout from 0 to 100 with
its parts and a `worst` list that names the call fixing each; `with sch.unchanged():` / `with board.unchanged():`
guards a change of looks and raises, saying what differs, if the circuit is not what it was. On the site, `run_python` keeps scripts with the project: `script:
"name"` with `code` stores one, the name alone runs it again, `edits: [{old, new}]` changes it.

3D models: a footprint from KiCad's library or from a vendor names its model, and the web 3D view loads it by
itself (KiCad's 3D library first, the vendor's STEP file for a vendor part). `board.models()` says how many
parts show as their real model, lists under `replaced` the ones shown with the closest model the library has
(their own is not there) and under `without_model` the ones drawn as a stand-in shape, with the reason.
`board.assign_models()` writes those closest models into the footprints, so KiCad on the desktop shows them too.
`board.migrate_wrl_models()` does what Replace on the board-load notice does: every VRML (`.wrl`/`.wrz`) reference whose
file is missing takes the STEP model of the same name, and a reference with none gets one found or converted to STEP
(the project's or KiCad's older library's VRML file through KiCad's engine, else the LCSC model), kept with the project
as `3dshapes/<name>.step`.  Only the model file names change.

When a symbol wastes space, you may optimise its drawing on a project-local copy. Keep shared library
originals intact. Remove excess internal space and group related pins. Position supplies at the top and
grounds at the bottom where practical. Arrange signals to shorten external connections while keeping
lettering legible and pin pitch consistent. Never hide, remove, combine or retype pins to make a symbol smaller.

For a plain upright rectangular IC, `sch.optimize_symbol("U1")` trims excess space on pin-free edges of a
private copy in this sheet. It leaves pins, wires and fields in place and refuses an unsafe trim.
Check field spacing and verify all pins on the saved sheet.

`build` can rearrange pin drawings on some ICs. Inspect `pins_swapped` and use `swap_pins=False` if the
library drawing must be retained. Compare every pin's identity, number, name, function, alternate,
electrical type, visibility, unit and connection before and after any redraw. Preserve component
identity, manufacturer part number, values, footprint, unit assignments and intentional no-connect
markers. Verify all affected units and inspect the saved result.

A supply name KiCad's power library does not have (`VSYS`, `VDD_SPI`) gets a power symbol made for it instead of a
label; `sch.supply("VMOTOR")` declares any name a supply. Pins tied together by a short bus get their rail straight off the end of that bus, an even number of tied signal pins sends its wire or name out from the middle of the tie, and a wire that crosses its own net gets a junction (`sch.crossings()` lists any that are left, and `sch.overlaps()` reports them). A part with one connected pin (an antenna) stands on the
end of the chain that feeds it.

`build` draws each block like a datasheet's application circuit (`kicad_harness/sheet.py`): a wire leaves each
IC pin, capacitors and pull resistors hang from it, series parts sit in line with it, dividers stack under
their node, same-net pins are tied together, decoupling capacitors of one supply stand in a row on shared
rails. Supply symbols point up, ground symbols down, labels are horizontal, and a label appears only where
a net leaves its block. A net wired inside its block has no label (KiCad names it after a pin); pass
`labels=["NAME"]` to keep a name on the sheet.

Board (`project.board()`): `sync`, `outline`, `rules`, `zone`, `autoplace`, `density`, `pack`, `shrink` (how full the
board is, the gaps between clusters closed and the outline pulled in after them, the outline alone; pack.py),
`under_caps` (a ball-grid chip's small capacitors on the back, under its balls), `place`, `move`, `rotate`,
`flip`, `group`, `layers`, `route`, `fill`, `fix_thermals`, `pad_connection`, `connect`, `track`, `via`,
`swap_pins`, `optimize_swaps` (pins in a part's `Swap Groups` field and its same-sized gates trade nets so connections do not
cross; the schematic follows), `flex_stackup`, `flex_region`, `bend`, `stiffener` (rigid-flex: a flex stackup, where it
applies, where it bends and where it is stiffened; the checks and the fabrication files follow),
`embed`, `unembed`, `cavity`, `embedded_checks` (embedded components: parts on an inner copper layer inside a cavity cut
into the stackup, with their depth checks and fabrication outputs),
and to read: `refs`, `parts`, `pads`, `pad`, `nets`, `unrouted`, `info`, `check`. `layers(4, planes=["In1.Cu"])`
makes a four layer board. `courtyards()` gives each part's size as placed and `clashes()` lists the pairs that sit on top of each other (with by how much), so a floorplan is checked in seconds before `route()`, the slow step. `route()` reports `left` (connections still open by net) instead of failing on a
blocked net, lays tracks where the filled pour leaves a pad open, and joins a pad with a starved thermal
relief solidly. `check(kind="clearance")` lists one kind of violation. Net names are the schematic's:
`"SW"` finds the board's `"/SW"`.

Pins are `"U1.3"` or `"U1.VDD"`. Positions are millimetres and are optional almost everywhere: parts
go to free space, wires are routed between the pins you name. Results are short summaries (references,
counts, what went wrong), never file contents.

## Parts from datasheets

```python
from kicad_harness import parts

part = parts.from_datasheet("W25Q64JV.pdf", package="SOIC-8")   # a PDF, its address, or a part number
print(part.report)        # pages used, where the footprint came from, and what is missing
sch.place(part, ref="U3") # the board gets the footprint on board.sync()
part.save("lib/")         # Generated.kicad_sym and Generated.pretty/ for KiCad
```

The pin table gives the symbol (KiCad library conventions: inputs left, outputs right, supplies top,
grounds bottom). The footprint comes, in this order, from KiCad's own library when it has the
package, from the datasheet's dimension table through the IPC-7351B land pattern formulas, or from
the JEDEC standard dimensions of the package with a warning. What could not be read is listed
under `report["missing"]` and supplied with `part.fix(pins=[...], package=..., pitch=..., body=..., ep=...)`.
`parts.make(name, pins, package)` makes a part without a datasheet. Results are cached per datasheet.

Finding parts: `parts.find("3.3V LDO SOT-23-5")` searches LCSC, and Mouser and DigiKey when their
keys are set (`MOUSER_API_KEY`, `DIGIKEY_CLIENT_ID`, `DIGIKEY_CLIENT_SECRET`; on an online project the
server's accounts are used). `parts.lookup("TPS54331DR")` gives one part's maker, package and
datasheet address, including Texas Instruments and Analog Devices product pages.

## Layout by the physics

The rules of RF, signal integrity, power, EMC, heat and manufacture are applied before placement and
routing, then checked on the copper. `board.plan()` works the layout out from the netlist (what sits
beside what, what goes on an edge, widths, order, the stackup to build on); `board.stackup(fab="jlcpcb",
layers=4, finish="enig")` sets the physical stackup, material and finish and writes the fabricator's
limits into the design rules (`material="flex"`, `"aluminium"`, `"rogers"`, `"ptfe"`; `board.bend_area(box)`
on flex); `board.prepare()` puts antenna keep-outs and their ground vias in before routing;
`board.finish()` adds RF fences, thermal vias and stitching after it; `board.review()` checks all of it;
`board.em(quality="normal", wait=120)` checks the antenna or RF feed (a feed at once as transmission lines, a printed
antenna through openEMS in 3D: S11, match, far field; `engine="openems"` puts a feed through 3D too; `job=` asks about
a run again).
`kh.calc` has the sums (impedance, current, clearance, wavelength, via pitch, bend radius) and
`kh.calc.interface("ddr4")` the rules of each bus from I2C to DDR5. `kh.materials.choose(...)` picks a
material and finish for the job. `sch.review()` checks the support circuits from the netlist before any of that, including a decoupling capacitor per
supply pin, I2C pull-ups, crystal load capacitors, USB-C CC resistors, regulator capacitors, set point
and heat, LED current, net names a slip apart. The reference, with sources, is `../docs/pcb-design-rules.md`.

## Examples and tests

`examples/rp2040_devboard.py` builds a complete RP2040 board (37 parts, 51 nets, routed) from one
script. `python -m unittest discover -s tests` runs the package's tests (the engine tests need Node
and KiCad's libraries, and skip themselves otherwise).
