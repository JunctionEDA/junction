---
title: Hand routing for the AI
summary: Five exact tools that let an AI route a memory bus the way a layout engineer does, by deciding the order, the layers and the lanes instead of letting an autorouter search.
section: design
order: 3
new: true
where: AI assistant and MCP → hand_route; Python → board.streets, board.planar_order, board.lanes, board.tune_flight, board.islands
keywords: [hand routing, ddr, ddr3, memory bus, bga, fanout, streets, escape, planar order, pin swap, lanes, bus routing, length matching, flight time, tuning, serpentine, pour islands, no autorouter, mcp, high speed]
---
An autorouter searches. On a memory bus that is the wrong tool: the result depends on luck, and a person has to tidy it afterwards. A layout engineer does it differently. They decide which nets go on which layer and in what order, draw them as parallel lanes, and tune the lengths at the end. These tools let the AI work the same way. Each one reads the board and answers exactly. None of them picks a route for you.

They are in the AI assistant, in the [MCP server](/docs/ai/mcp) as `hand_route`, and in Python scripts as methods of `board`. The logic is part of the shared engine, so the web editor, the desktop app and the MCP server give the same answers.

## The order to use them in

1. **Fan out and read the streets.** `board.fanout("U2", streets=True)` lays the dogbone vias on a regular grid and returns the streets: the channels between the via rows, with how many tracks fit on each layer, which nets already use them, and which ones a supply ball's pour needs kept free. `board.streets("U2")` reads them again later.
2. **Put the bus in order.** `board.planar_order("U1", "U2", layers=["In2.Cu", "In5.Cu"], swap={"U1": [byte0, byte1]})` reads both ball maps. It answers where each net leaves each part, how many nets cross, which pin swaps inside the groups you allowed bring both ends into the same order, and a layer for each net so that no two nets on a layer cross and no layer holds more nets than can leave the BGA side by side. The two halves of a differential pair always share a layer. It is a proposal: accept it, change it, or pass `fixed` and `together` and ask again. Apply the swaps with `sch.assign_pins` and `board.sync`.
3. **Draw the lanes.** `board.lanes(nets, layer, through=[[x, y], ...], pitch=0.8)` draws the nets as parallel tracks along the centre line you give, in exactly the order you list them. Out of a BGA each net takes, in that order, the first free street beside its via row, runs straight out and jogs once onto its lane; a differential pair in neighbouring lanes runs coupled. If anything is in the way, nothing is drawn and one answer lists every clash: which lane, which segment, what it hits, and by how much. Fix the plan and call again.
4. **Tune the group.** `board.tune_flight(byte0, match=["DQS0_P", "DQS0_N"], area=[x0, y0, x1, y1])` brings every net to the flight time of its strobe, measured the way the DDR timing check measures it, vias included. It lays one pattern per net on the straight run inside the area, measures again, and corrects until every net is inside the tolerance (2 ps unless you say otherwise). A pair listed with both halves is levelled first and then tuned as a coupled pair. Calling it again replaces the patterns instead of adding to them.
5. **Fill and mend the pours.** After `board.fill()`, `board.islands()` lists every pad and via a pour no longer reaches, with the shortest straight links that keep all clearances. `board.islands(link=True)` lays the first link that fits for each one.
6. **Check.** `board.ddr_timing()` and `board.check()`.

## What each answer holds

| Call | Answer |
| --- | --- |
| `streets` | The grid, the box of the ball field, and for every street on every layer the free width, the tracks that fit, the nets using it and the supply balls that need it. |
| `planar_order` | Each net's escape point on both parts, the crossings before and after, the swaps, the new pin assignment and the nets per layer. |
| `lanes` | `fits`, each lane's points and length, every clash, and the room left beside the bundle. |
| `tune_flight` | The target, and for each net the delay before and after, the error and the length added. |
| `islands` | Each island's pads and vias and up to three links per layer, the ones that fit first. |

## The rest of the board

Buses, memory and other high-speed nets are laid this way first. The [autorouter](/docs/design/autorouter) is then left with the slow signals, where a search does no harm. See also [BGA fanout](/docs/design/bga-fanout).
