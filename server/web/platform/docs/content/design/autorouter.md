---
title: Autorouter and autoplacer
summary: Place and route a whole board, or just what is left, with rules for USB, RF, power and differential pairs built in.
section: design
order: 2
new: true
where: Tools → External Plugins → Autoroute... / Auto Place...
keywords: [autorouter, autoroute, auto route, autoplace, auto place, placement, routing, ai routing, fanout, differential pairs, length matching, impedance, vias]
---
## Autoroute

**Tools → External Plugins → Autoroute...** routes the connections that are still open. In the dialog choose:

![The Autoroute dialog](design-autoroute.webp)

| Option | Means |
|---|---|
| Route | All unrouted nets, or only the nets of the selection |
| Layers | Which copper layers it may use (plane layers are off by default) |
| Place vias | Whether it may change layers |
| Rip up and retry | Whether it may take its own routes up again to make room |
| Connect to zones | Whether a pad may be joined by reaching its net's pour |
| Effort | How long it keeps trying |

Track width, clearance and via size come from each net's class in Board Setup, and your existing tracks are never moved. Text on a copper layer (board text, text boxes and footprint texts that are shown) counts as copper: tracks and vias keep the board clearance from its box (for multi-line text, the box of the whole block, turned with the text). Graphic shapes drawn on a copper layer (lines, arcs, curves, rectangles, circles and polygons, on the board or in footprints other than net ties) count as copper too: their stroke, and their inside when filled. A shape with no net that touches copper of one net belongs to that net, as KiCad gives it; any other shape with no net is kept clear of at the board clearance. Where a pour connects pads with thermal reliefs, the autorouter counts a pad as joined only where its four spokes reach the fill, and lays a track to the pads the spokes cannot reach, or that fewer spokes reach than the board's minimum (Board Setup > Constraints, minimum thermal relief spoke count). Teardrops are not pours: KiCad lays them again for the new tracks, so a route never ends in one, and pads that seem joined only through old teardrops are routed. No via is placed closer to a drilled pad hole, or to another via, than the board's minimum hole-to-hole distance. Around each pad with thermal reliefs, the paths of the minimum number of spokes are kept free of tracks, so the refilled pour still reaches the pad. Where tracks still fence the fill round such a pad into an island that joins nothing else, or leave it fewer live spokes than the minimum, the pad gets a short track out along a spoke into the fill, which KiCad counts as a spoke. Two tracks of one net that cross are cut where they cross, so they meet end to end. Press **Route** and you watch the tracks appear. **Stop and keep** keeps what is routed so far; **Cancel** changes nothing. Undo takes the whole run back in one step. If some connections rely on a pour, refill the zones ([[B]]) afterwards.

What it does beyond plain routing:

- **Fewer vias:** vias cost more than track, and a last pass re-lays routes without vias where it can.
- **Supplies wider:** power nets get wider tracks where the clearances allow.
- **Differential pairs** (found by name, `USB_D+`/`USB_D-`, `_P`/`_N`) are routed as coupled pairs.
- **Pairs out of a BGA:** between two balls there is room for one track, not two. Each line of the pair leaves its ball as a single track, the two meet at the nearest open place and run coupled from there. The single part is kept short (10 mm at most at each end) and the report gives its length. On a full grid, where every ball's dog-bone takes the top layer between the balls, the pair leaves from its own fan-out vias on an inner layer instead.
- **Impedance:** the width and gap come from your board's real stackup: 90 Ω for USB, 100 Ω for HDMI, Ethernet and LVDS, 50 Ω for RF.
- **Length matching** of buses and pairs, with meanders. A meander is never laid over another track of its own net, and a net that already has one is not given a second on the same stretch.
- **Keeps signal kinds apart:** analog and RF tracks are kept further from switching and fast digital ones.
- **Pours:** pads cut off from a ground pour are stitched back to it.

Every connection it cannot make is listed with the reason (no room, a rule that leaves no way out of a pad), so you know what to fix in the placement.

### In the desktop app

The desktop board editor has the same **Tools → External Plugins → Autoroute...**, with the same options. It runs the same router: the browser's, ported line by line to C++ and compared with it on the demo boards, so both apps lay the same tracks and vias on the same board. While it runs, a progress window counts the connections routed; **Stop and Keep** keeps what is routed so far and **Cancel** changes nothing. The tracks and vias are added as one undo step, and in a live session your collaborators see them appear like any other edit. When something is left, a report lists each connection that could not be routed, with its ends, and how many rely on a pour that needs refilling.

## Auto place

**Tools → External Plugins → Auto Place...** places all unlocked footprints, or only the selected ones, inside the board outline. Small parts are gathered around the larger part they connect to (decoupling capacitors around their chip), each group is laid out as a tight block with the spacing you set, and the blocks are then placed and turned where their connections are shortest. Locked footprints and parts nothing connects to, such as mounting holes, stay where they are and are kept clear of.

![The Auto Place Footprints dialog](design-autoplace.webp)

When it finishes it tells you how many footprints moved and how much connection length is left to route.

In the desktop app, **Tools → External Plugins → Auto Place Footprints...** is the same placer, ported to C++ and compared with the browser part by part: the same scope, spacing and ranked **Candidates**, and the moves are one undo step.

## Placing and routing with the AI

The [AI assistant](/docs/ai/assistant) uses the same engine: it plans which connections to route first (USB, RF, crystal, power), lays out each chip's cluster and judges the result. You can ask it to "place and route this board" and watch.

> [!tip]
> Route the critical nets by hand first (RF feeds, USB, crystals), lock them, then let the autorouter do the rest.

## Watching, stopping and cancelling a run

A run tells you what it is doing while it works, in the browser, the desktop app and the AI tools alike:

- **Before it routes** it looks for pads that no track can leave on the board as it stands: a pad outside the outline, under a keep-out, or closed in by its neighbours at the narrowest width its net may use. Those are named at once (`U4.20 ... no 0.2 mm track can leave`), the passes spend no time on them, and the report lists them first. Move or turn the part, or relax the rule, and route again.
- **While it routes** the progress window shows the pass, how many connections are made and the net in hand, the line under the bar is the router's own log (each pass with its cost, the repair of the last open connections, the final check), and the board shows what the last pass laid.
- **Stop and keep** ends the run and lays down the best state it reached, checked against the rules exactly like a full run. **Cancel** changes nothing.
- **When the time allowance runs out** the run does not fail: it keeps the best state so far and says so.
- **A pass that would only repeat the one before is not run.** Its time goes to the repair of the last open connections.
- **When connections stay open it tries again**, and keeps a new run only when it leaves fewer open. First with copper layers the stackup types as power open to tracks (a one-sided board drawn with a power front layer, a plane that is mostly free), then with the nets that stayed open routed first (unless the run was given an order of its own). A differential pair with no room for a coupled run still stays open: it is never laid as two lone tracks. The log says which of these was kept. A board that routes fully the first time comes out exactly as before, and each extra run can take as long as the first. A run that was stopped or ran out of its time allowance is not followed by another. For AI tools `retry_open: false` gives a single run.
- **At the end** every route is checked exactly against the real shapes and clearances. Anything that fails is taken off again and listed, so what is laid down is clean.

The same board with the same options always gives the same route. The router uses no random numbers, and its time allowance is counted in search steps, not seconds, so a slow machine routes the same tracks as a fast one.

For AI assistants (MCP), a long `autoroute` or `auto_place` answers with a `run_id`. `get_run` returns the progress and the last log lines while it works, and `cancel_run` stops it (`keep: true` keeps what is routed). An edit with a field the router does not know is refused before anything runs, naming the field and the nearest known one, and every failed call carries a stable error code.

## If routing stops half way

A route that fails or runs out of time changes nothing: every track it had already added is taken back, and the message tells you so. If something could not be taken back (the connection to the server was lost), the message says how many items are left on the board, so you never have to guess.

## Tracks that cross their own net

**Inspect → Design Rules Checker** reports **Track crosses another track of its own net** (`track_self_crossing`) where two tracks of one net cross away from their ends on one layer, for example a tuning pattern laid over itself or a route laid twice. No clearance rule sees this, because the copper is one net. Tracks that join end to end or at a tee are not reported. It is a warning by default, because the copper is still one net. Set its severity in **Board Setup → Design Rules → Violation Severity**.

Tuning a track that already has a tuning pattern replaces the old pattern, so patterns never stack.

The autorouter also tidies its own work. When a new track meets copper its net already has, it joins there: the part that would run on beside that copper, or back across it, to reach the pad is taken off once everything is routed. Differential pairs, antenna feeds and nets with a pour are left as laid.
