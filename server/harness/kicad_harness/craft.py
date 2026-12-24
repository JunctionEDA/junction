"""The whole board in one call, and a review that costs few tokens.

`board.design(...)` runs a layout in the order a careful designer works (Phil's Lab's board walk-throughs, and the
order of work in server/docs/pcb-design-rules.md): plan from the netlist, stackup, placement by how critical each
part is, ground on every layer that carries it, antenna keep-outs, routing with the critical nets first and the
supplies last, the copper the physics still owes (fences, thermal vias, a via for every ground pad, stitching),
clean-up, silkscreen, and the review.  It only calls what the harness already has, with the defaults a board should
get, and hands back one short result, so a model does not carry the rules or nine results in its context.

`board.brief()` is the review as one line per finding: the rule, the first sentence and the items.
"""
from __future__ import annotations

import contextlib
import time as _time
import math
import re

from .transport import HarnessError

# what a four-layer board's inner layers carry: signal / ground / ground / signal keeps a tight, unbroken reference
# under both routing layers and gives every via a return path one layer away
INNER_GROUND = ("In1.Cu", "In2.Cu")


def _short(row: str, items: int = 6) -> str:
    """A review finding as one line: "level rule: first sentence. [items]"."""
    head, _, rest = row.partition(": ")
    text, _, tail = rest.partition(" [")
    first = text.split(". ")[0].rstrip(".")
    if tail:
        parts = tail.rstrip("]").split("; ")
        tail = " [" + "; ".join(parts[:items]) + (f"; and {len(parts) - items} more" if len(parts) > items else "") + "]"
    return f"{head}: {first}.{tail}"


def _brief(self, level: str | None = "warning", limit: int = 12, rule: str | None = None) -> dict:
    """The review in as few words as it takes: {"errors", "warnings", "notes", "findings": [one line each]}.  The full
    text of one finding, with the call that fixes it, is board.review(rule="vias.slot")."""
    rv = self.review(level=level, rule=rule, limit=limit)
    return {"errors": rv["errors"], "warnings": rv["warnings"], "notes": rv["notes"], "findings": [_short(f) for f in rv["findings"]]}


def _design(self, outline=None, fab: str = "jlcpcb", layers: int | None = None, edge: str = "top", edges: dict | None = None, near: dict | None = None,
            groups: dict | None = None, fixed: dict | None = None, rotations: dict | None = None, swap: dict | None = None, swap_groups: bool = True, fit: bool | None = None,
            order: list | None = None, widths: dict | None = None, kinds: dict | None = None, time_s: float | None = None, max_vias: int = 2,
            stitch: float | None = 2.0, name: str | bool | None = None, rev: str | None = None, silk: bool = True, place: bool = True, route: bool = True,
            accept: list | None = None, reroute: bool = False, explain: bool = False, fanout: bool = False,
            free_pins: bool = True, chip_escapes: bool = False, unbox: bool = False, untangle: bool | float = False, keep_rules: bool = False, gate: bool = True, keepouts: list | None = None, escapes=None, plan=None, ripup: str | None = None, fan=None, refan=True, em: bool = True, repair: bool | float = True, swap_gpio: bool = True,
            dc_drop: float | bool = 3.0) -> dict:
    """Lay the whole board out in one call and say how it came out.

    dc_drop=3.0 (the default): once routed, every supply rail's DC drop is solved (board.power_check); narrow feed
    tracks are widened where the rules allow, and a rail still over that many percent is refused ("power.drop", with
    what feeds it badly: a track round the board edge, a shredded plane).  False skips it.

    em=True (the default): once the board is routed and poured, a board with an antenna or an RF feed is sent to
    openEMS (board.em(wait=0)); the answer carries "em": {"job"}, and board.em(job=...) reads the verdict when the
    solver is done (minutes).  Nothing is started when the server has no openEMS or the board no radio.

    gate=True (the default): every repair stage after the routing (clean-up, ground pads, last route, finish again,
    stitch removal, corners) is kept only if it leaves no more connections open and no more rules errors; a stage taken
    back is listed under "gated".

    keep_rules=True never touches the design rules (no house via either), for a person who said not to change them;
    otherwise any change is listed under "rules_changed".  layers=["F.Cu", "B.Cu", ...] names the routing layers (an
    inner ground plane left whole costs open connections on a dense board: measured 9 to 12 on Cyberboard, 13 to 29
    on Ember); a number is how many copper layers the board should have.

    keepouts=[{"box": [x0, y0, x1, y1], "layers": [...]}] holds the first routing pass out of areas: no via in the box,
    and no track on the named layers (all when none named).  For a fine-pitch chip routed the owner's way: a box round
    it with layers=[every layer but the chip's own], so its escapes leave as buses on its layer and change layer only
    outside; the later passes may go in again to finish what is left.

    explain=True adds "reasoning": a list of plain lines saying where every part stands and why (its cluster, the
    pin it serves, how far from it), which parts belong to no cluster, the order the nets were routed in and why,
    and every connection that changed layer, wandered or stayed open, with the cause.  Use it when the person wants
    to check the thinking behind a layout; read it for the line that is wrong and fix that step.

    free_pins=True (the default): connections still open at the end because earlier tracks boxed a pin in are freed one
    pin at a time (board.free_pins); a try that does not help is taken back.  It stops starting new pins after twice
    time_s (at least two minutes), so the whole call stays within about four times time_s.

    chip_escapes=True (off by default: it pushed the Ember benchmark past two hours for one connection): what is still open on the finished board (after the corners are cut) on a fine-pitch chip's pins gets the AI's hand fan-out
    (board.escape_chips): side by side, a dogbone for each open pin where the fewest tracks are in the way, then a
    dogbone ring with its neighbours, then a bus with staggered vias at the lane ends, the moved nets routed again,
    each try kept only when fewer connections are open (Ember 11 -> 9, Cyberboard 6 -> 5 open on the benchmark routed copies).  It stops
    starting new tries after twice time_s (at least ten minutes).  Better: call board.escape_chips(refs=[...]) yourself on the chip that is still open.

    untangle=True (off by default: tens of seconds a try on a large board), or a budget in seconds: what is still open
    at the end gets board.untangle(), each open end laid again locally, keep-best, before unbox (its first tries add no
    via; the first routes the open net alone, the last moves a differential pair aside: board.move_pair).  Default
    budget max(900, 4 * time_s); the benchmark's Ember: 11 -> 8 open with untangle=1500.

    unbox=True (off by default: minutes per chip): what fine-pitch chips still leave open at the end gets board.unbox(),
    the routing AI's staggered dogbone trios with the copper in their way cleared, keep-best (Cyberboard 6 -> 2 open,
    score 75 -> 90, in nine minutes on the benchmark's routed copy).  Better: call board.unbox(refs=["U4"]) yourself.

    fan=["U9"] (or {"U9": {fan_plan options}}) writes those chips' fan-out first, as the routing AI lays it
    (board.fan_plan: a via per pin in two staggered rows, a corridor from each via straight for the net's nearest pad,
    under the chip for a pad behind it): the first routing pass lays the escapes and holds the corridors, the later
    passes keep the corridors.  With the gate the board is also routed without it and the better run stays.
    refan=True (default; or ["U9"]: those chips only; False: never), every fine-pitch chip still holding an open pin, lays such a chip's fan-out again at the
    end, after untangle and unbox (board.refan, keep-best).
    repair=True (default; or a budget in seconds, default max(3600, 8 * time_s)): what is still open after all that
    gets board.repair(), which needs no board to copy from: untangle, unbox, then a corridor per open two-pad net, then a planned re-fan of a crowded chip, then the corridors again with up to four vias (an open pin is worse than vias)
    (straight, else out from the chip pin to a via and across on another layer), then a straighter pull of nets with
    more than two vias.  Benchmark from the router's own output: Cyberboard 6 -> 1 open (as by hand), Ember 11 -> 6.
    After any of these repairs the escape vias no route went
    on from come up with their stubs (gated: kept when nothing opens and no error is added).

    fanout=True escapes every fine-pitch chip (20 pins or more, 0.65 mm pitch or finer) to a staggered ring of vias
    before routing (board.fanout): for a dense QFN whose pins are left open because neighbouring tracks box them in.
    fanout={"U4": [nets]} drops only those pins to a via straight out (radial, rows staggered), the way the person's
    boards do it: name the pins whose other end lies behind the chip or across the other escapes.

    escapes (on by default, board.route(escapes=...)): each routing pass is routed once without escapes; where that
    leaves pins of a fine-pitch row open, those rows get Copper's analytic escapes (each connected pin leaves on its
    own layer as a stub, a 45-degree leg or a via where its net must change layer, closing no other pin's way out)
    and the pass is routed again from them, kept only when fewer connections are left open (Cyberboard 11 -> 9 open;
    Ledify, whose chips escape anyway, comes out unchanged).  escapes=False routes once without.

    plan=True plans every connection on a coarse tile graph before each routing pass (board.route(plan=...)): congestion
    negotiated over the tiles, forced crossings found, layers assigned along each coarse path; the connections it fought
    over are laid and taken up first, and those it moved off their direct path are steered into their corridors and
    onto the planned layers.  On by default in design() (plan=False turns it off); board.route() leaves it off.

    ripup="mincut" takes up only the cheapest set of routes in an open connection's way when the router repairs what
    its passes left open (a minimum cut, after Copper), and keeps the result only when fewer are open (board.route).
    ripup="ladder" runs Copper's whole repair ladder on what is left open: rescue (one extra via, half pitch, neck
    width, the other escape side; it moves nothing else), the min-cut rip, permutation of the routes fighting for the
    channel, and, with plan=True, feedback into the plan; each rung kept only when fewer are open and nothing routed
    is lost (board.route).  The result's routed.ladder counts what each rung laid.  design() uses the ladder by default.
    With gate=True (the default) and plan or ripup given, the board is routed both plainly and with them and the
    better of the two stays (fewer open, then fewer errors): out["variants"] says which won.  It costs a second route.

    reroute=True lays only the copper again on a board somebody placed: every track and via comes up, and the parts,
    the outline, the zones, the rules, the stackup and the silkscreen stay exactly as they are (no sync from the
    schematic either; only a board still on KiCad's stock 0.6/0.3 mm via gets the house 0.5/0.2 mm via, which the
    result's notes say).  It is how scripts/board-bench.py scores the router against a hand-routed board.

    outline: (x0, y0, x1, y1), the largest the board may be; leave it out to start from the outline the board has.
    fit=True (the default) pulls the outline in round the parts and closes the gaps between the clusters (board.pack),
    so the board comes out as tight as the owner's (37 to 46 % courtyard); fit=False keeps the outline exactly, for a
    size set by a case.  The result's "density" says how tight it came out, and a board under 25 % is refused
    (board.loose).  A ball-grid chip's small capacitors go on the back under its balls (board.under_caps).  edges: {ref: "left"|"right"|"top"|"bottom"} for
    the connectors; near, groups, fixed, rotations go to autoplace on top of what the plan works out; swap: {"U1":
    [nets]} lets those nets trade pins on that chip so they leave side by side (board.swap_pins); swap_groups=True (the
    default) also lets every part with a Swap Groups field or interchangeable gates trade them (board.optimize_swaps).  order, widths and
    kinds add to the plan's routing order, widths and net kinds.  place=False keeps the placement, route=False stops
    before routing.  A step that cannot run is listed under "skipped" with the reason and the rest still runs.

    Returns {"size_mm", "layers", "placed", "routed": {"routed", "connections", "vias", "length_mm", "left"},
    "added": {ground vias, fences, thermal vias, stitching}, "drc": {"errors", "by_kind"}, "review": {"errors",
    "warnings", "findings": [one line each]}, "notes": [what the plan could not do], "skipped": {step: why}}.
    Fix what "review" and "left" name and call the single step again; do not run design() twice on one board.

    The result is judged before anyone sees it.  "refused" lists what makes the layout unacceptable: a part off the
    board or on another part, a pin-serving part or crystal away from its pin, a via on a crystal or CC net, a matching
    network away from the radio pin, an open connection, a DRC error, a review error.  While it is not empty the script
    fails at its end and every edit is taken back (a dry run reports it instead), so work in a dry run until "refused"
    is gone.  accept=["rf.feed"] waives the named rules, only for a fault the person has agreed to live with."""
    out: dict = {"skipped": {}}
    import time as _time
    t_start = _time.time(); secs: dict = {}

    def step(what, fn):
        t0 = _time.time()
        try:
            return fn()
        except HarnessError as e:
            out["skipped"][what] = str(e).split("\n")[0][:200]
            return None
        finally:
            secs[what] = round(secs.get(what, 0) + _time.time() - t0, 1)

    def standing():
        """(open connections, rules errors other than open ones) with the pours filled: what a stage is judged by."""
        with contextlib.suppress(HarnessError):
            self.fill()
        by = (self.check(limit=0, refill=False) or {}).get("by_kind") or {}
        return (int(self.info().get("unrouted_connections") or 0), sum(v for k, v in by.items() if k != "unconnected_items"))

    def gated(what, fn):
        """Keep-best (as Copper's engine gates every stage): the stage's copper stays only when it leaves no more
        connections open and, at the same count, no more rules errors; otherwise every track and via goes back."""
        if not gate:
            return step(what, fn)
        before = standing()
        with self.trial() as t:
            res = step(what, fn)
            after = standing()
            t.keep = after[0] < before[0] or (after[0] == before[0] and after[1] <= before[1])
        if not t.keep:
            out.setdefault("gated", {})[what] = f"taken back: open {before[0]} -> {after[0]}, errors {before[1]} -> {after[1]}"
            return None
        return res

    if reroute:
        place, silk, outline = False, False, None
        step("take up", lambda: self.unroute(keep=()))
        base = step("drc before", lambda: self.check(limit=0))     # what the parts and rules bring with them: not the routing's doing
        before = {k: v for k, v in ((base or {}).get("by_kind") or {}).items() if k != "unconnected_items"}
    else:
        before = {}
        step("sync", self.sync)
    if outline:
        self.outline(*outline, radius=0 if place else 1.0)      # square while the placement may still pull it in; rounded after
    global_plan = plan      # the router's global plan option; `plan` below is the board's layout plan
    if gate and global_plan is None:      # on by default: with the gate the board is also routed without it and the better run stays
        global_plan = True
    if gate and ripup is None:
        ripup = "ladder"
    plan = step("plan", lambda: self.plan(edge=edge)) or {"place": {"near": {}, "edges": {}}, "route": {}, "notes": []}
    out["notes"] = [n.split(". ")[0] for n in plan.get("notes", [])][:6]
    rec = dict((plan.get("stackup") or {}).get("recommended") or {})
    all_layers = layers == "all"
    route_layers = list(layers) if isinstance(layers, (list, tuple)) else None
    if route_layers or all_layers:
        layers = None
    if layers:
        rec["layers"] = layers
    have_layers = len(self.info().get("copper_layers") or [])
    want = int(rec.get("layers") or have_layers or 2)
    if not layers and want < have_layers:       # never take copper layers off a board unless the caller asked for fewer
        want = rec["layers"] = have_layers
    if want > len(self.info().get("copper_layers") or []) and not reroute:
        step("layers", lambda: self.layers(want, planes=list(INNER_GROUND) if want >= 4 else None))
    if not reroute:
        step("stackup", lambda: self.stackup(fab=fab, rules=not keep_rules, **rec))
    if place:
        # a board laid out before is laid out again from its parts: its old copper comes up first, so a second run of
        # the script needs no board.clear() (what comes out the same is left alone when the plan is drawn)
        def take_up():
            n = self.unroute(keep=())
            for z in self._call("get_items", kinds=["zone"]).get("items", []):      # the pours and keep-outs are drawn again for the new placement
                self._edit({"op": "remove", "id": z["id"]}); n += 1
            self.flush()
            return n
        step("take up", take_up)
        kw = {"groups": groups, "near": {**plan["place"].get("near", {}), **(near or {})}, "edges": {**plan["place"].get("edges", {}), **(edges or {})},
              "fixed": fixed, "rotations": rotations, "fit": True if fit is None else fit}
        if outline:
            kw["outline"] = tuple(outline)
        placed = step("place", lambda: self.autoplace(**kw))
        if "place" in out["skipped"]:      # routing an old placement wastes the whole run: stop here and say why
            raise HarnessError("design: placement failed, nothing was routed: " + out["skipped"]["place"])
        if placed:
            sc = placed.get("score") or {}
            out["placed"] = {"parts": placed.get("placed"), "clashes": sc.get("courtyardClashes", len(sc.get("clashes") or [])), "outside": sc.get("outside", 0)}
            dn = placed.get("density") or {}
            if dn:      # how tight it came out: the owner's boards are 37 to 46 % courtyard
                out["density"] = {k: dn.get(k) for k in ("fill", "size_mm", "tight", "findings") if dn.get(k) not in (None, [])}
            if placed.get("under"):
                out["placed"]["under"] = placed["under"]
            if placed.get("motion_sensors"):      # IMUs square to the board, their axes said so the firmware can map them
                out["placed"]["motion_sensors"] = placed["motion_sensors"]
            if isinstance(placed.get("bypass"), dict):
                out["placed"]["bypass"] = placed["bypass"]
            if isinstance(out["placed"].get("bypass"), dict):      # only the capacitors that still stand in a pin's way
                out["placed"]["bypass"] = {c: {n: v for n, v in caps.items() if v.get("blocks")} for c, caps in out["placed"]["bypass"].items()}
                out["placed"]["bypass"] = {c: v for c, v in out["placed"]["bypass"].items() if v} or None
                if not out["placed"]["bypass"]:
                    del out["placed"]["bypass"]
        for ref, nets in (swap or {}).items():
            got = step(f"swap {ref}", lambda ref=ref, nets=nets: self.swap_pins(ref, list(nets)))
            if got:
                out.setdefault("swapped", {})[ref] = len(got.get("pins") or {})
        # the parts that say which of their pins and gates are interchangeable (a Swap Groups field, units of the same
        # pin count) trade nets so their connections leave uncrossed: a crossing costs a via
        if swap_groups:
            got = step("optimize swaps", lambda: self.optimize_swaps(refs=[r for r in _swappable(self) if r not in (swap or {})]) if _swappable(self) else None)
            if got and got.get("parts"):
                for ref, change in got["parts"].items():
                    out.setdefault("swapped", {})[ref] = len(change)
            if got and got.get("kept"):
                out.setdefault("swaps_kept", {}).update(got["kept"])
    # ground on every layer that carries it, before anything is routed: the outer layers, and both inner layers of four
    if not _has_ground(self):
        copper = self.info().get("copper_layers") or ["F.Cu", "B.Cu"]
        names = [c if isinstance(c, str) else c.get("name") for c in copper]
        try:      # a layer that already has a ground pour (one zone on several layers too) gets no second one on top
            zs = [z for z in self.zones() if not z.get("keepout")]
            grounded = {lay for z in zs if _GROUNDISH.match(z.get("net") or "") for lay in z.get("layers") or []}
            # a layer another net already planes (Ember's +3.3V on In2) stays that net's plane: ground laid over it
            # would take the copper and leave the rail to be routed as tracks
            outline = self.geometry().get("outline")
            if outline:
                pts = outline if isinstance(outline[0], (list, tuple)) else [outline[:2], outline[2:4]]
                ob = [min(q[0] for q in pts), min(q[1] for q in pts), max(q[0] for q in pts), max(q[1] for q in pts)]
                full = (ob[2] - ob[0]) * (ob[3] - ob[1])
                for z in zs:
                    b = z.get("box")
                    if z.get("net") and not _GROUNDISH.match(z["net"]) and b and full > 0:
                        w = min(b[2], ob[2]) - max(b[0], ob[0]); h = min(b[3], ob[3]) - max(b[1], ob[1])
                        if w > 0 and h > 0 and w * h >= 0.5 * full:
                            grounded.update(z.get("layers") or [])
        except HarnessError:
            grounded = set()
        for layer in names:
            if layer in grounded:
                continue
            inner = [x for x in names if x.startswith("In")]
            # four layers: both inner layers ground; six and up: the inner layer next to each outer one, the middle ones left for power and signals
            if layer in ("F.Cu", "B.Cu") or (len(names) <= 4 and layer in INNER_GROUND) or (len(names) > 4 and inner and layer in (inner[0], inner[-1])):
                step(f"zone {layer}", lambda layer=layer: self.zone("GND", layer=layer, connect="solid" if layer.startswith("In") else "thermal"))
    if not reroute:
        step("corners", self.round_corners)      # board corners are always rounded
        if place and route:      # pads of one supply or switching net that stand together: a pour joins them, as a wide track would
            pp = step("power pours", self.power_pours)
            if pp:
                out["power_pours"] = pp
    # a microcontroller's plain GPIO (LEDs, chip selects, enables, alerts, buttons) trade pins so each leaves on the
    # side facing its part: a crossing under the chip is what boxes pins in and costs vias.  Peripheral pins (SPI, I2C,
    # UART, USB, SWD, flash, clocks, timers) stay where they are; the schematic labels follow (board.swap_pins).
    if swap_gpio:
        for ref, nets in step("gpio nets", lambda: _gpio_nets(self)) or {}:
            # only a clear gain (5 mm and 3 % shorter in all): a near tie only churns the schematic
            pre = step(f"swap gpio {ref} plan", lambda ref=ref, nets=nets: self.swap_pins(ref, nets, apply=False))
            if not pre or not pre.get("pins") or pre["before_mm"] - pre["after_mm"] < max(5.0, 0.03 * pre["before_mm"]):
                continue
            got = step(f"swap gpio {ref}", lambda ref=ref, nets=nets: self.swap_pins(ref, nets, bypass=not reroute))
            if got and got.get("pins"):
                out.setdefault("swapped", {})[ref] = len(got["pins"])
    step("prepare", self.prepare)
    if route:
        step("twins", self.bridge_twins)      # a USB-C connector's D+ and D- twins, joined at the pads before anything is routed
        r = dict(plan.get("route") or {})
        r["order"] = list(dict.fromkeys(list(order or []) + list(r.get("order") or [])))
        r["widths"] = {**(r.get("widths") or {}), **(widths or {})}
        r["kinds"] = {**(r.get("kinds") or {}), **(kinds or {})}
        # the clusters: each chip with the parts the plan ties to it (and the caller's own groups); the router wires
        # every cluster inside itself before it runs a track between two of them
        clusters: dict = {}
        near = {**(plan.get("place") or {}).get("near", {}), **(near or {})}
        def owner(ref, seen=()):
            o = near.get(ref)
            return ref if not o or o in seen else owner(o, (*seen, ref))
        for ref in near:
            clusters.setdefault(owner(ref), [owner(ref)]).append(ref)
        for gname, refs in (groups or {}).items():
            clusters[str(gname)] = list(refs)
        if fanout:      # fine-pitch chips escaped to a via ring first, the way they are by hand
            for part in self.geometry()["parts"]:
                if (part["ref"] in fanout) if isinstance(fanout, dict) else len([q for q in part["pads"] if q[0]]) >= 20:
                    fo = step(f"fanout {part['ref']}", lambda ref=part["ref"]: self.fanout(ref, nets=fanout.get(ref), style="radial") if isinstance(fanout, dict) else self.fanout(ref))
                    if fo and fo.get("vias"):
                        out.setdefault("fanout", {})[part["ref"]] = {"vias": fo["vias"], "skipped": len(fo.get("skipped") or {})}
        if fan:      # a crowded chip's fan-out written first (board.fan_plan): its escapes laid and its corridors held before anything else is routed
            fp_all: dict = {"escapes": {}, "paths": {}, "order": []}
            for ref in list(fan):
                opts = fan.get(ref) if isinstance(fan, dict) else None
                fp = step(f"fan plan {ref}", lambda ref=ref, opts=opts: self.fan_plan(ref, **{"check": True, **(opts if isinstance(opts, dict) else {})}))
                if fp:
                    fp_all["escapes"].update(fp["escapes"])
                    fp_all["paths"].update(fp["paths"])
                    fp_all["order"] += fp["order"]
                    out.setdefault("fan", {})[ref] = len(fp["escapes"])
            if fp_all["escapes"]:
                global_plan = {**(global_plan if isinstance(global_plan, dict) else {}), **fp_all}
        auto_layers = False
        if route_layers is None and not all_layers:      # six layers and up: the inner planes stay whole, signals keep to the other layers
            route_layers, planes = signal_layers(self)
            if route_layers:
                out.setdefault("notes", []).append(f"routed on {', '.join(route_layers)}: {', '.join(sorted(planes))} kept whole as planes (layers= to route on them)")
        def lay(**over):
            kw = dict(time_s=time_s, max_vias=max_vias, groups=clusters or None, explain=explain, layers=route_layers, keep_rules=keep_rules, keepouts=keepouts, escapes=escapes, plan=global_plan, ripup=ripup)
            kw.update(over)
            return self.route(**{k: v for k, v in r.items() if k in ("order", "widths", "kinds") and v}, **kw)
        if gate and (global_plan or ripup):
            # keep-best between variants (as Copper's engine keeps the better of two opinions): the board is routed with
            # the plan / repair ladder asked for, then again the plain way, and the one leaving fewer connections open
            # (then fewer rules errors) stays; a tie goes to the plain way.  A board those options make worse comes out as without them.
            ids0 = {it["id"] for it in self._all_items(["segment", "arc", "via"])}
            alt = step("route with options", lambda: lay())
            opts_st = standing()
            with self.trial() as t:      # the plain way second, on the same bare board, so a plain win is that run as it came
                for it in self._all_items(["segment", "arc", "via"]):
                    if it["id"] not in ids0:
                        self._edit({"op": "remove", "id": it["id"]})
                self.flush()
                got = step("route", lambda: lay(plan=None, ripup=None))
                plain = standing()
                t.keep = not (opts_st[0] < plain[0] or (opts_st[0] == plain[0] and opts_st[1] < plain[1]))
            out["variants"] = {"plain": {"open": plain[0], "errors": plain[1]}, "options": {"open": opts_st[0], "errors": opts_st[1]}, "kept": "plain" if t.keep else "options"}
            if t.keep:      # the later route calls go the way that won
                global_plan = ripup = None
            else:
                got = alt
        else:
            got = step("route", lambda: lay())
        if fan and isinstance(global_plan, dict) and global_plan.get("escapes"):      # the escapes are laid once; the later passes keep the corridors
            global_plan = {k: v for k, v in global_plan.items() if k != "escapes"}
        if got and got.get("rules_changed"):
            out["rules_changed"] = got["rules_changed"]
        if got:
            out["routed"] = {k: got.get(k) for k in ("routed", "connections", "vias", "length_mm")}
            if got.get("groups"):
                out["routed"]["inside_groups"] = got["groups"]
            if got.get("fanout"):
                out["routed"]["fanout"] = got["fanout"]
            if got.get("plan"):
                out["routed"]["plan"] = got["plan"]
            if got.get("ladder"):
                out["routed"]["ladder"] = got["ladder"]
            if explain:
                try:
                    out["reasoning"] = _reasoning(self, plan, clusters, got)
                except HarnessError as e:
                    out["skipped"]["reasoning"] = str(e)[:120]
            if got.get("unrouted"):
                out["routed"]["why_open"] = [u[:160] for u in got["unrouted"][:8]]
            left = got.get("left") or {}
            if left:      # one more pass at only what is open, as a person goes back over the last few
                more = step("route again", lambda: self.route(nets=list(left), widths=r["widths"], kinds=r["kinds"], time_s=(time_s or 60) / 2, max_vias=max_vias, layers=None if auto_layers else route_layers, keep_rules=True, escapes=escapes, plan=global_plan, ripup=ripup))
                if more:
                    out["routed"]["vias"] = (out["routed"]["vias"] or 0) + (more.get("vias") or 0)
                    left = more.get("left") or {}
            out["routed"]["left"] = left
        rf = step("rf feeds", self.rf_feeds)      # every antenna feed to 50 ohm from the stackup: width, planes cut away under it, arcs, fence
        if rf and any(f.get("width") for f in rf.get("feeds", [])):
            out["rf_feeds"] = [{k: f[k] for k in ("net", "width", "impedance", "reference", "voided") if k in f} | ({"fence_vias": f["fence"].get("vias")} if isinstance(f.get("fence"), dict) else {}) for f in rf["feeds"] if f.get("width")]
        fin = step("finish", lambda: self.finish(stitch=stitch))
        if fin:
            out["added"] = {k: (sum(v.values()) if isinstance(v, dict) and all(isinstance(x, (int, float)) for x in v.values()) else v) for k, v in fin.items() if v not in (None, {}, 0)}
        gated("cleanup", self.cleanup)
        # what the real fill and the clean-up still leave open gets one last pass: a ground pad cut off from its pour
        # takes a via, anything else is routed again on its own
        still = step("unrouted", self.unrouted) or {}
        if still:
            if any(n.split("/")[-1].upper().endswith("GND") for n in still):
                gated("ground pads", self.ground_pads)
            gated("route last", lambda: self.route(nets=list(still), widths=r["widths"], kinds=r["kinds"], time_s=30, max_vias=max_vias, layers=None if auto_layers else route_layers, keep_rules=True, escapes=escapes, plan=global_plan, ripup=ripup))
            out.setdefault("routed", {})["left"] = step("unrouted", self.unrouted) or {}      # (no "routed" yet when the main route failed)
        if (out.get("routed") or {}).get("left") and free_pins:     # pins boxed in by earlier tracks: free each and lay it first, never worse
            fp = step("free pins", lambda: self.free_pins(passes=1, keep_rules=True, layers=None if auto_layers else route_layers, time_s=min(60, max(20, (time_s or 60) / 3)), budget_s=max(120, 2 * (time_s or 60))))
            if fp:
                out["routed"]["freed"] = f"open {fp['before']} -> {fp['after']}"
                if fp["after"] < fp["before"]:
                    gated("finish again", self.finish)
                out["routed"]["left"] = step("unrouted", self.unrouted) or {}
        if (out.get("routed") or {}).get("left"):      # two loose ends of one net on different layers: a via joins them (board.mend)
            md = gated("mend", self.mend)
            if md and md.get("joined"):
                out["routed"]["mended"] = md["joined"]
                out["routed"]["left"] = step("unrouted", self.unrouted) or {}
        if silk:
            s = step("silkscreen", lambda: self.silkscreen(name=name, rev=rev))
            if s and s.get("hidden"):
                out["silk_hidden"] = s["hidden"]
    if route:
        dropped = gated("bad stitches", lambda: _drop_bad_stitches(self))      # a stitching or fence via the later passes routed against
        if dropped:
            out.setdefault("added", {})["stitches_dropped"] = dropped
    step("thermals", self.fix_thermals)      # a relief the last tracks left with too few spokes joins its pour solidly
    fit = None if reroute else step("3d models", self.align_models)   # every model's pins on its pads (pin 1 and the farthest pad), turned when not
    if fit and (fit.get("turned") or fit.get("misaligned")):
        out["models_3d"] = {k: fit[k] for k in ("turned", "misaligned") if fit.get(k)}
    if route:
        cut = gated("corners", self.fix_corners)      # a square corner the router or a repair left: two 45-degree bends
        if cut:
            out.setdefault("added", {})["corners_cut"] = cut
        # a fine-pitch chip's pins still boxed in: the AI's hand fan-out, keep-best.  On the finished copper (bad
        # stitches dropped, corners cut), where the same tries land better than before them (Cyberboard 6 -> 5 here,
        # nothing found when it ran right after free pins)
        if (out.get("routed") or {}).get("left") and chip_escapes:
            def _escape():
                try:
                    return self.escape_chips(time_s=min(60, max(30, (time_s or 60) / 3)), layers=None if auto_layers else route_layers,
                                             keep_rules=True, budget_s=max(600, 2 * (time_s or 60)), cc_vias=reroute)      # on the person's placement a CC via is a note, an open CC line is not
                except HarnessError:
                    raise
                except Exception as e:      # noqa: BLE001  a repair stage never costs the layout: every try is taken back
                    raise HarnessError(f"escape chips: {type(e).__name__}: {e}") from e
            ce = step("escape chips", _escape)
            if ce and ce.get("tried"):
                out["routed"]["chip_escapes"] = {"open": f"{ce['before']} -> {ce['after']}", "kept": ce["kept"]}
                if ce["after"] < ce["before"]:
                    gated("finish again", self.finish)
                    step("thermals again", self.fix_thermals)
                    gated("corners again", self.fix_corners)
                out["routed"]["left"] = step("unrouted", self.unrouted) or {}
        # each open end laid again locally, the least disturbance first (board.untangle), keep-best: before the trios,
        # since its first tries add no via and its escapes add one
        if (out.get("routed") or {}).get("left") and untangle:
            def _untangle():
                try:
                    return self.untangle(budget_s=float(untangle) if not isinstance(untangle, bool) else max(900, 4 * (time_s or 60)),
                                         layers=None if auto_layers else route_layers)
                except HarnessError:
                    raise
                except Exception as e:      # noqa: BLE001  every try is taken back
                    raise HarnessError(f"untangle: {type(e).__name__}: {e}") from e
            ut = step("untangle", _untangle)
            if ut and ut.get("tried"):
                out["routed"]["untangle"] = {"open": f"{ut['before']} -> {ut['after']}", "tries": len(ut["tried"]), "kept": ut["kept"]}
                if ut["after"] < ut["before"]:
                    gated("finish again", self.finish)
                    step("thermals again", self.fix_thermals)
                    gated("corners again", self.fix_corners)
                out["routed"]["left"] = step("unrouted", self.unrouted) or {}
        # the routing AI's dogbone trios on what fine-pitch chips still leave open (board.unbox), keep-best
        if (out.get("routed") or {}).get("left") and unbox:
            def _unbox():
                try:
                    return self.unbox(budget_s=max(600, 2 * (time_s or 60)), layers=None if auto_layers else route_layers)
                except HarnessError:
                    raise
                except Exception as e:      # noqa: BLE001  every try is taken back
                    raise HarnessError(f"unbox: {type(e).__name__}: {e}") from e
            ub = step("unbox", _unbox)
            if ub and ub.get("tried"):
                out["routed"]["unbox"] = {"open": f"{ub['before']} -> {ub['after']}", "tries": len(ub["tried"])}
                if ub["after"] < ub["before"]:
                    gated("finish again", self.finish)
                    step("thermals again", self.fix_thermals)
                    gated("corners again", self.fix_corners)
                out["routed"]["left"] = step("unrouted", self.unrouted) or {}
        # a chip whose pins are still open after the local repairs: its fan-out laid again as one planned unit (board.refan)
        if (out.get("routed") or {}).get("left") and refan:
            left_nets = set(out["routed"]["left"])
            for part in self.geometry()["parts"]:
                if (refan is True or part["ref"] in refan) and _chip_frame(part) and any(q[3] in left_nets for q in part["pads"]):
                    def _relay(ref=part["ref"]):
                        try:
                            return self.refan(ref, layers=None if auto_layers else route_layers, budget_s=max(600, 2 * (time_s or 60)))
                        except HarnessError:
                            raise
                        except Exception as e:      # noqa: BLE001  every try is taken back
                            raise HarnessError(f"refan: {type(e).__name__}: {e}") from e
                    rf = step(f"refan {part['ref']}", _relay)
                    if rf and rf.get("tried"):
                        out["routed"].setdefault("refan", {})[part["ref"]] = {"open": f"{rf['before']} -> {rf['after']}", "tries": len(rf["tried"])}
                        if rf["after"] < rf["before"]:
                            gated("finish again", self.finish)
                            step("thermals again", self.fix_thermals)
                            gated("corners again", self.fix_corners)
            out["routed"]["left"] = step("unrouted", self.unrouted) or {}
        # what is still open, repaired with no board to copy from (board.repair: untangle, unbox, corridors), keep-best
        if (out.get("routed") or {}).get("left") and repair:
            def _rep():
                try:
                    return self.repair(budget_s=float(repair) if not isinstance(repair, bool) else max(3600, 8 * (time_s or 60)),
                                       layers=None if auto_layers else route_layers)
                except HarnessError:
                    raise
                except Exception as e:      # noqa: BLE001  every try is taken back
                    raise HarnessError(f"repair: {type(e).__name__}: {e}") from e
            rp = step("repair", _rep)
            if rp:
                out["routed"]["repair"] = rp
                gated("finish again", self.finish)
                step("thermals again", self.fix_thermals)
                gated("corners again", self.fix_corners)
                out["routed"]["left"] = step("unrouted", self.unrouted) or {}
        # ground tracks a copper error sits on come up (the pour joins those pads), kept when nothing opens
        if out.get("routed"):
            bad = gated("bad ground tracks", lambda: _drop_bad_ground_tracks(self))
            if bad:
                out["routed"]["bad_ground_tracks"] = bad
        # the repairs leave escape vias no route went on from (a try's escape kept with a route that left elsewhere):
        # each comes up with its stub, kept when nothing opens and no error is added (a dangling via is one)
        if out.get("routed") and (untangle or unbox or refan or chip_escapes or repair):
            gone = gated("unused escapes", lambda: _drop_unused_escapes(self))
            if gone:
                out["routed"]["unused_escapes_removed"] = gone
    power = None
    if route and dc_drop:      # every rail's DC drop: a rail fed round the board edge or through a shredded plane is caught here
        power = step("dc drop", lambda: self.power_check(max_drop_pct=3.0 if dc_drop is True else float(dc_drop)))
        if power and power.get("rails"):
            out["dc_drop"] = {x["net"]: x.get("after_pct", x["drop_pct"]) for x in power["rails"]}
    info = self.info()
    out["size_mm"], out["layers"], out["vias"] = info.get("size_mm"), len(info.get("copper_layers") or []), info.get("vias")
    chk = step("drc", lambda: self.check(limit=4))
    if chk:
        out["drc"] = {"errors": chk["errors"], "by_kind": chk["by_kind"], "first": chk["first"]} if chk["errors"] else {"errors": 0}
    rv = step("review", lambda: _brief(self))
    if rv:
        out["review"] = rv
    if route and em:      # the finished board's antenna or feed, through the field solver: started now, read later
        try:
            started = self.em(wait=0)
            if started.get("job"):
                out["em"] = {"job": started["job"], "simulated": started.get("simulated"), "note": "openEMS is solving the antenna and feed: board.em(job=...) gives the verdict in a few minutes."}
        except HarnessError as e:
            if not re.search(r"no antenna|not installed|no board|nothing drives|no signal net", str(e), re.I):
                out["skipped"]["em"] = str(e).split("\n")[0][:200]
    # the gate: what nobody should be shown
    waived = {str(a).lower() for a in (accept or [])}; refused: list = []
    def refuse(rule: str, text: str) -> None:
        if rule.lower() not in waived:
            refused.append(f"{rule}: {text}")
    fixed_place = reroute      # the person's placement: report what is wrong with it, never refuse the routing for it
    _refuse = refuse
    def refuse(rule: str, text: str) -> None:   # noqa: F811
        if fixed_place and (rule.startswith("placement") or rule in ("serve.near", "crystal.near", "usb.cc", "rf.match", "assembly.space")):
            out.setdefault("placement_notes", []).append(f"{rule}: {text}")
        else:
            _refuse(rule, text)
    try:
        for a, b, ox, oy in self.clashes():
            refuse("placement.clash", f"{a} stands on {b} (courtyards overlap by {min(ox, oy)} mm). Move one of them or make the board larger.")
    except HarnessError:
        pass
    try:
        for f in self.seating()["findings"]:
            if f.startswith("error "):
                rule, _, text = f[6:].partition(": ")
                refuse(rule, text)
    except HarnessError:
        pass
    if route:
        left = (out.get("routed") or {}).get("left") or {}
        if left:      # the later steps (ground vias, stitching, pours) close ground connections the router left: count what is open now
            try:
                left = self.unrouted()
            except HarnessError:
                pass
        if left:
            refuse("routing.open", f"{sum(left.values())} connections are not routed ({', '.join(f'{n} {c}' for n, c in list(left.items())[:8])}). An open net is a crossing: move or turn the part it starts at, or give swap= more nets, then route again.")
        if (out.get("drc") or {}).get("errors"):
            kinds = {k: v - before.get(k, 0) for k, v in out["drc"]["by_kind"].items() if (k != "unconnected_items" or not left) and v > before.get(k, 0)}
            if before:
                out["drc"]["already_there"] = before      # errors the board had before routing (inside footprints, at the edge): not counted against it
            if kinds:
                refuse("drc", f"{sum(kinds.values())} DRC errors ({', '.join(f'{k} {v}' for k, v in kinds.items())}). First: {'; '.join(out['drc']['first'][:2])}")
        for f in (out.get("review") or {}).get("findings", []):
            if f.startswith("error ") and not f.startswith("error drc"):
                rule, _, text = f[6:].partition(": ")
                refuse(rule, text)
        for x in (power or {}).get("rails") or []:
            if not x["ok"]:
                refuse("power.drop", f"{x['net']} drops {x.get('after_pct', x['drop_pct'])} % at {x.get('worst') or 'its worst load'} (limit {3.0 if dc_drop is True else float(dc_drop):g} %): {x.get('fix', '')}")
    elif "skipped" in out and out["skipped"].get("place"):
        refuse("placement", out["skipped"]["place"])
    if place and not reroute and fit is not False:      # a board laid out with big empty areas is not finished
        try:
            dn = self.density()
            out["density"] = {k: dn.get(k) for k in ("fill", "size_mm", "tight", "findings") if dn.get(k) not in (None, [])}
            if not dn.get("tight") and dn.get("fill", 1) < 0.25:
                refuse("board.loose", f"the parts cover {round(dn['fill'] * 100)} % of the board (the owner's boards: 37 to 46 %): " + "; ".join(dn.get("findings") or [])
                       + ". Pack it before routing (board.pack(), or a smaller outline), or accept=[\"board.loose\"] when a case sets the size.")
        except HarnessError:
            pass
    out["seconds"] = {"total": round(_time.time() - t_start, 1), **{k: v for k, v in sorted(secs.items(), key=lambda kv: -kv[1]) if v >= 1}}   # where the time went
    if refused:
        out["refused"] = refused
    self.project.refused = [r for r in self.project.refused if not r.startswith("board ")] + ["board " + r for r in refused]
    if not out["skipped"]:
        del out["skipped"]
    # the verdict first, the long explanations last: a printed result that gets cut keeps what matters
    head = ("refused", "rules_changed", "routed", "drc", "seconds")
    out = {**{k: out[k] for k in head if k in out}, **{k: v for k, v in out.items() if k not in head and k != "reasoning"}, **({"reasoning": out["reasoning"]} if "reasoning" in out else {})}
    self.project.note(f"board: design() {out.get('routed', {}).get('routed', 0)} connections routed, {out.get('vias')} vias, DRC {out.get('drc', {}).get('errors', '?')} errors, review {out.get('review', {}).get('errors', '?')} errors")
    return out


def _reasoning(self, plan: dict, clusters: dict, got: dict) -> list:
    """The layout's thinking as plain lines: each cluster with where its parts stand and why, the parts in no
    cluster, then the routing order and every connection that did not come out short and flat."""
    import math
    parts = {p["ref"]: p for p in self.parts()}
    why = plan.get("why") or {}
    ex = got.get("explain") or {}
    found = ex.get("clusters") or {}
    lines = ["PLACEMENT, cluster by cluster (a cluster is one chip and the parts that serve it; each part belongs at the pin it serves, about 2 mm away, far end outward):"]
    seen = set()
    names = dict(clusters)
    for g, refs in found.items():      # the engine's own clusters, for parts the plan did not tie to a chip
        names.setdefault(g, [])
        names[g] = list(dict.fromkeys(list(names[g]) + [g] + list(refs)))
    for head, refs in names.items():
        c = parts.get(head)
        at = f"at ({c['x']}, {c['y']}) turned {c['rotation']}" if c else ""
        lines.append(f"Cluster {head} {at}: {len(refs) - (1 if head in refs else 0)} parts round it.")
        seen.add(head)
        for r in refs:
            p = parts.get(r)
            if r == head or not p or r in seen:
                continue
            seen.add(r)
            d = round(math.hypot(p["x"] - c["x"], p["y"] - c["y"]), 1) if c else None
            note = why.get(r) or "shares a net with it and stands closest to it (no rule of the plan placed it)"
            far = "  <-- FAR: more than 6 mm from its chip, check this one" if d is not None and d > 6 else ""
            lines.append(f"  {r} ({p.get('value', '')}) at ({p['x']}, {p['y']}) turned {p['rotation']}, {d} mm from {head}'s centre: {note}.{far}")
    loose = [r for r in parts if r not in seen]
    if loose:
        lines.append("In no cluster (placed by the floor plan, an edge, or left where they were): " + ", ".join(f"{r} at ({parts[r]['x']}, {parts[r]['y']})" for r in loose[:40]) + ".")
    for ref, side in ((plan.get("place") or {}).get("edges") or {}).items():
        lines.append(f"{ref} goes on the {side} edge: {why.get(ref) or 'it must reach the outside (a connector or an antenna)'}.")
    for a, b in plan.get("apart") or []:
        lines.append(f"{a} and {b} are kept apart: one disturbs the other.")
    r = plan.get("route") or {}
    lines.append("ROUTING ORDER: 1. critical nets, short, on one layer, no via (" + (", ".join(ex.get("critical_first") or r.get("order") or []) or "none found") + "); 2. the connections inside each cluster; 3. power (a pin of a net with an inner plane drops straight into it); 4. fine-pitch escapes; 5. the tracks between clusters.")
    g = got.get("groups") or {}
    if g:
        lines.append(f"Inside clusters: {g.get('routed')} of {g.get('inside')} connections made, with {g.get('vias')} vias. A via here means a part of that cluster faces the wrong way or stands too far out.")
    if r.get("widths"):
        lines.append("Widths: " + ", ".join(f"{n} {w} mm" for n, w in r["widths"].items()) + " (supplies wide, RF at its impedance); plain signals 0.2 mm where they fit.")
    for c in ex.get("layer_changes") or []:
        ratio = f", {c['length_mm']} mm for {c['straight_mm']} mm straight" if c.get("straight_mm") else ""
        lines.append(f"Layer change: {c['net']} {c.get('from')} to {c.get('to')} took {c['vias']} via{'s' if c['vias'] != 1 else ''} over {'/'.join(c.get('layers') or [])}{ratio}: no way on one layer within 1.6 times the straight line, so something crosses it between those pads.")
    for c in ex.get("longest_detours") or []:
        lines.append(f"Detour: {c['net']} {c.get('from')} to {c.get('to')} is {c['length_mm']} mm, {c['detour_ratio']} times the straight line: the direct way was taken by earlier tracks or parts.")
    for u in got.get("unrouted") or []:
        lines.append(f"Open: {u}")
    return lines


def signal_layers(self) -> tuple:
    """On six copper layers and up: the layers signals may use, and the inner layers kept whole as planes (an inner
    layer with a single-layer pour over 60% of the outline).  (None, set()) when every layer may carry signals."""
    with contextlib.suppress(HarnessError):
        names = [c if isinstance(c, str) else c.get("name") for c in (self.info().get("copper_layers") or [])]
        ob = self.geometry().get("outline")
        if len(names) > 4 and ob:
            area = abs((ob[2] - ob[0]) * (ob[3] - ob[1])) or 1
            planes = {l for z in self.zones() if not z.get("keepout") and z.get("box") and (z["box"][2] - z["box"][0]) * (z["box"][3] - z["box"][1]) > 0.6 * area
                      for l in z["layers"] if l.startswith("In") and len(z["layers"]) == 1}
            if planes and len(names) - len(planes) >= 2:
                return [l for l in names if l not in planes], planes
    return None, set()


def _drop_bad_stitches(self) -> int:
    """Ground vias with no track of their own (stitching, fences) that a rules error now sits on: taken out, since the
    router's later passes may have laid tracks past them and a stitch is worth less than a clean board."""
    gone = 0
    for v in self._fresh_checks().get("violations", []):
        if v.get("severity") != "error" or v.get("code") not in ("clearance", "shorting_items", "hole_clearance", "copper_edge_clearance", "tracks_crossing", "hole_to_hole"):
            continue
        items = self.whats_at((v["x"], v["y"]), radius=0.5)
        for it in items:
            if it.get("kind") != "via" or not re.fullmatch(r"/?(A|D|P)?(GND|VSS)\w*", it.get("net") or "", re.I):
                continue
            at = it.get("at") or [v["x"], v["y"]]
            own = [t for t in self.whats_at(at, radius=float((it.get("size")[0] if isinstance(it.get("size"), list) else it.get("size")) or 0.5) / 2) if t.get("kind") in ("track", "segment", "arc") and t.get("net") == it.get("net")]
            if own:
                continue
            with contextlib.suppress(HarnessError):
                self.remove(it["id"]); gone += 1
            break
    if gone:
        self.flush()
    return gone


def _drop_bad_ground_tracks(self) -> int:
    """Ground tracks a copper error sits on (a pad tie run past a mounting hole, a stub against another net's pad):
    each taken up on its own and kept out only when nothing opens and the errors go down (the ground pour joins
    those pads anyway)."""
    cands, seen = [], set()
    for v in self._fresh_checks().get("violations", []):
        if v.get("severity") != "error" or v.get("code") not in ("clearance", "hole_clearance", "copper_edge_clearance", "hole_to_hole"):
            continue
        for it in self.whats_at((v["x"], v["y"]), radius=0.6):
            if it.get("kind") in ("segment", "arc") and _GROUNDISH.match(it.get("net") or "") and it.get("id") and it["id"] not in seen:
                seen.add(it["id"]); cands.append(it["id"])
    if not cands:
        return 0
    gone, start = 0, _standing(self)
    for iid in cands:
        with self.trial() as t:
            try:
                self.remove(iid); self.flush()
            except HarnessError:
                continue
            now = _standing(self)
            t.keep = now[0] <= start[0] and now[1] < start[1]
        if t.keep:
            gone += 1; start = now
    return gone


def _has_ground(self) -> bool:
    from . import physics as _physics
    try:
        return bool(_physics._has_zones(self))
    except HarnessError:
        return False


def _seg_dist(p, a, b) -> float:
    ax, ay = b[0] - a[0], b[1] - a[1]; L = ax * ax + ay * ay
    u = 0.0 if L < 1e-12 else max(0.0, min(1.0, ((p[0] - a[0]) * ax + (p[1] - a[1]) * ay) / L))
    return math.hypot(p[0] - a[0] - u * ax, p[1] - a[1] - u * ay)


def _segs_dist(a, b, c, d) -> float:
    return min(_seg_dist(a, c, d), _seg_dist(b, c, d), _seg_dist(c, a, b), _seg_dist(d, a, b))


def _fanout(self, ref: str, nets: list | None = None, far: float = 4.0, pad_len: float | None = None, apply: bool = True,
            rows: int | None = None, first: float | None = None, style: str = "ring", length: float = 1.5, spacing: float | None = None,
            turn: str | None = None, toward=None, vias: bool = False, via: tuple | None = None, kind: str | None = None,
            skip_rings: int | str = 1, via_in_pad: bool = False, streets: bool = False) -> dict:
    """kind="bga" (or a footprint whose library name says BGA): Route > Fanout BGA instead, a dogbone per ball (a 45
    degree track to a via between four balls, away from the package centre); the outer `skip_rings` rings escape on the
    surface except their supply and ground balls; via_in_pad puts the via in the pad where none fits between the balls;
    via=(size, drill).  Returns {"vias", "skipped", "grid", ...} as apply_changes op "fanout" reports it; streets=True
    adds "streets" and "supplies" (board.streets(ref)): the channels between the via rows and the supply balls a pour reaches.
    skip_rings="auto" leaves as many rings on the surface as tracks fit between two balls (1.0 mm pitch with 0.15 mm
    tracks: three rings).  A ball whose usual corner is taken (a via or track of another net, a pad of a part under
    the package) takes another free corner, and a ball beside its net's own via joins it ("moved" counts the former).
    The result plans the layers: "rings" is [{"ring": 2, "layer": "In1.Cu", "how": "via", "balls": n, "nets": [...]}]
    (ring 1 is the outermost; "surface" rings leave on the pads' layer, the others through their vias), "layers" says
    which copper layers can carry escapes under the package and why not (a supply plane, bypass capacitors on the
    far side), and "note" says how many signal layers are missing when the rings do not all fit.  Route ring by ring:
    for r in out["rings"]: board.route(nets=r["nets"], layers=[r["layer"]]).

    Escape a fine-pitch chip (QFN or QFP, 0.5 mm pitch or finer) the way it is done by hand, before anything else is
    routed: every pin whose net goes far (another pad more than `far` mm away) gets a short stub straight out of its pad
    and a via in a staggered ring of two rows just outside the pin row, the vias in the order of the pins so no two stubs
    cross.  The router then starts those nets from the via, on whichever layer is free, instead of fighting for the
    narrow space in front of the chip, where neighbouring escapes otherwise box pins in.  Supply and ground pins, pins
    whose net stays close (a decoupling capacitor, the crystal) and pins with no free site keep their pads for the router.

    style="ring" (default) assigns pins to staggered via sites in pin order; style="radial" puts each via straight out
    from its own pin, the rows staggered (needs a via, a stub and the clearance to fit in one pin pitch: at 0.4 mm
    pitch with 0.15 mm clearance it does not, and every other pin is skipped); style="bus" is the owner's Ember
    escape: no vias, every far pin straight out `first` mm (0.3) past its pad, then the side's bus turns 45 degrees
    towards where its nets go, lanes `spacing` mm apart (default track + clearance, the tightest the rules allow), and runs on `length` mm (1.5) for the router to carry on
    from (layer changes then happen out there, where the bus has room).

    Bus options: turn="cw"|"ccw" turns the whole side one way round the chip (clockwise as seen on screen, Y down)
    instead of towards the nets, for when that way runs into a capacitor or a supply track; toward=(x, y) turns each
    side towards that point instead of the nets' own pads.  vias=True ends every lane in a via, staggered: the lane on
    the outside of the turn (away from the chip) stops first and each next lane runs on one via pitch further, every
    via stepped outwards just enough to clear the lane beside it, the way the owner's Ember drops its buses.
    via=(0.4, 0.2) sets that via's size and drill (default the net class's; 0.4/0.2 is what fits beside 0.4 mm pitch
    lanes when the rules allow it).  At 0.4 mm pitch two neighbouring pins can never both drop to vias straight out:
    the deeper stub passes the shallower via closer than via/2 + clearance + track/2, so let the bus turn first.

    On a board that already has copper each lane stops short of other nets' tracks and vias on its way (and of other
    parts' pads), a via goes only where it keeps the copper and the hole clearance to everything there, and the
    vias stay staggered (a lane cut too short for its via is carried on by the router).  After drawing, each new rules
    error is blamed on the one escape nearest it: its via goes first, then the lane is cut back to the stub out of
    its pad, and only then is it taken back (the result's "cut_back" lists those pins).

    nets: only these (default: every far-going signal net).  apply=False only plans.  Returns {"vias": n, "pins":
    [pin numbers fanned], "skipped": {pin: why}}.  board.design() calls it for every fine-pitch chip unless fanout=False."""
    parts = {p["ref"]: p for p in self.geometry()["parts"]}
    part = parts.get(ref)
    if not part:
        raise HarnessError(f"fanout: no part {ref} on the board")
    if kind == "bga" or (kind is None and "bga" in str(part.get("footprint") or part.get("lib_id") or "").lower()):
        e = {"op": "fanout", "kind": "bga", "ref": ref, "skip_rings": skip_rings, "via_in_pad": via_in_pad}
        if nets:
            e["nets"] = list(nets)
        if via:
            e["via_size"], e["via_drill"] = float(via[0]), float(via[1])
        with self.trial() as t:      # apply=False only plans: the tracks and vias go back at the end of the block
            self._edit(e)
            r = self.flush() or {}
            t.keep = apply
        det = next((d.get("fanout") for d in (r.get("details") or []) if isinstance(d, dict) and d.get("fanout")), None)
        out = (det or [{}])[0] if det else {}
        self._geom = None
        res = {"vias": out.get("vias", 0), "skipped": out.get("skipped_why", {}), "grid": out.get("grid"), "pitch_mm": out.get("pitch_mm"), "first_skipped": out.get("first_skipped", []),
               "moved": out.get("moved", 0), "rings": out.get("rings", []), "layers": out.get("layers", []), "note": out.get("note")}
        if streets and apply:
            st = self.streets(ref)
            res["streets"], res["supplies"] = st.get("streets", []), st.get("supplies", [])
        return res
    pads = [q for q in part["pads"] if q[0]]
    if len(pads) < 20:
        return {"vias": 0, "pins": [], "skipped": {}, "note": f"{ref} has fewer than 20 pins"}
    cx, cy, rot = float(part["x"]), float(part["y"]), math.radians(-float(part["rotation"] or 0))
    normals = [(math.cos(rot + k * math.pi / 2), math.sin(rot + k * math.pi / 2)) for k in range(4)]
    r = (self.project.transport.call("get_board_info", {}).get("design_rules") or {})
    nc = (r.get("net_classes") or {}).get("Default") or {}
    clr = float(nc.get("clearance") or r.get("clearance") or 0.15); vd = float(nc.get("via_diameter") or 0.5); tw = min(0.2, float(nc.get("track_width") or 0.2))
    if via:
        vd = float(via[0])
    vr = vd / 2
    vdrill = float(via[1]) if via else float(nc.get("via_drill") or 0.2)
    hclr = float(r.get("hole_clearance") or 0.25)      # KiCad's board-setup hole clearance (0.25 mm unless the rules say)
    vreach = max(vr + clr, vdrill / 2 + hclr)          # a via's centre to another net's copper edge
    if style in ("radial", "bus"):
        tw = min(tw, 0.15)      # a stub passes a neighbour's via 0.4 mm away on a 0.4 mm pitch
    sides = {}
    for q in pads:
        dx, dy = q[1] - cx, q[2] - cy
        k = max(range(4), key=lambda i: dx * normals[i][0] + dy * normals[i][1])
        sides.setdefault(k, []).append(q)
    pitch = min((d_ for s in sides.values() for a, b in zip(sorted(s, key=lambda q: (q[1], q[2])), sorted(s, key=lambda q: (q[1], q[2]))[1:])
                 for d_ in [math.hypot(a[1] - b[1], a[2] - b[2])] if d_ > 0.05), default=1)      # pads drawn twice on one spot are one pad
    if pitch > 0.65:
        return {"vias": 0, "pins": [], "skipped": {}, "note": f"{ref} pitch {pitch:.2f} mm is not fine"}
    half = pad_len / 2 if pad_len else 0.4
    # where every net's pads are, to tell a far-going net from a local one
    where = {}
    for p in parts.values():
        for q in p["pads"]:
            if q[3]:
                where.setdefault(q[3], []).append((q[1], q[2], p["ref"]))
    from .rules import _SUPPLY as _sup
    is_supply = lambda nm: bool(_sup.match(nm.lstrip("/")) or _sup.match(nm))   # noqa: E731
    others = [(q[1], q[2], q[3]) for p in parts.values() if p["ref"] != ref for q in p["pads"]]
    placed_v, placed_s, plan, skipped = [], [], [], {}
    cu = None
    for k, side in sides.items():
        n = normals[k]; tng = (-n[1], n[0])
        proj = max((q[1] - cx) * n[0] + (q[2] - cy) * n[1] for q in side)
        row = [q for q in side if (q[1] - cx) * n[0] + (q[2] - cy) * n[1] > proj - 0.2]
        s_of = lambda x, y: (x - cx) * tng[0] + (y - cy) * tng[1]   # noqa: E731
        want = []
        for q in sorted(row, key=lambda q: s_of(q[1], q[2])):
            net = q[3]
            if not net or (nets and net not in nets and net.lstrip("/") not in nets) or (not nets and (is_supply(net) or net.upper().endswith("GND"))):
                continue
            if not any(math.hypot(x - q[1], y - q[2]) > far for x, y, rr in where.get(net, []) if rr != ref):
                skipped[q[0]] = "net stays close"
                continue
            want.append(q)
        if not want:
            continue
        if style == "bus":
            # the person's Ember escape: every far-going pin leaves straight out on the chip's own layer, side by side
            # at the pin pitch, then the bus turns 45 degrees towards where its nets go (the side splits where the
            # destinations do) and runs on `length` mm, with no via near the chip; the bends of each half lie on the
            # line that keeps the lanes one pin pitch apart through the turn (the inside lane turns first, each lane
            # further out (sqrt(2) - 1) x its distance later), and the router carries on from the bus ends
            # lanes `spacing` apart after the turn (default: track width + clearance, the tightest the rules allow)
            sp = max(spacing if spacing else tw + clr, tw + clr)
            T = math.sqrt(2) * sp / pitch - 1
            obst = [(q[1], q[2], q[3], (max(q[4], q[5]) / 2 if len(q) > 5 and q[4] else 0.4)) for pp in parts.values() if pp["ref"] != ref for q in pp["pads"]]
            if cu is None:      # the copper already on the board round the chip: a lane stops short of it, a via keeps clear of it
                cu = {"segs": [], "vias": []}
                reach = max(math.hypot(q[1] - cx, q[2] - cy) for q in pads) + length + 8.0
                with contextlib.suppress(HarnessError):
                    for it in self.whats_at((cx, cy), radius=reach):
                        if it["kind"] in ("segment", "arc") and it.get("start"):
                            cu["segs"].append((tuple(it["start"]), tuple(it["end"]), float(it.get("width") or 0.2) / 2, it["net"], it["layer"]))
                        elif it["kind"] == "via" and it.get("at"):
                            cu["vias"].append((it["at"][0], it["at"][1], float(it.get("size") or 0.5) / 2, it["net"]))
            lay_l = "F.Cu" if part.get("side", "front") == "front" else "B.Cu"
            def blocked_lane(px, py, net):      # a lane's centre line at (px, py) comes too close to other copper on its layer
                return (any(nt != net and _seg_dist((px, py), A, B) < w_ + clr + tw / 2 for A, B, w_, nt, ly in cu["segs"] if ly == lay_l)
                        or any(nt != net and math.hypot(px - vx, py - vy) < vr_ + clr + tw / 2 for vx, vy, vr_, nt in cu["vias"]))
            def via_ok(v, net):      # a through via of `net` at v keeps every rule to what is there and what this fan-out laid
                return not (any(nt != net and math.hypot(v[0] - ox, v[1] - oy) < rr_ + vreach for ox, oy, nt, rr_ in obst)
                            or any(o[3] != net and math.hypot(v[0] - o[1], v[1] - o[2]) < (max(o[4], o[5]) / 2 if len(o) > 5 and o[4] else 0.4) + vreach for o in pads)
                            or any(nt != net and _seg_dist(v, A, B) < w_ + vreach for A, B, w_, nt, ly in cu["segs"])
                            or any(nt != net and math.hypot(v[0] - vx, v[1] - vy) < max(vr_ + vr + clr, vdrill + hclr) for vx, vy, vr_, nt in cu["vias"])
                            or any(math.hypot(v[0] - x_[0], v[1] - x_[1]) < max(vd + clr, vdrill + hclr) - 1e-6 for x_ in placed_v)
                            or any(nt != net and _seg_dist(v, A, B) < vreach + tw / 2 for A, B, nt in placed_s))
            def toward_(q):
                pts = [tuple(toward)] if toward else [(x, y) for x, y, rr in where.get(q[3], []) if rr != ref]
                if not pts:
                    return 0.0
                mx, my = sum(x for x, _ in pts) / len(pts), sum(y for _, y in pts) / len(pts)
                return (mx - q[1]) * tng[0] + (my - q[2]) * tng[1]
            order_ = sorted(want, key=lambda q: s_of(q[1], q[2]))
            # the split: pins before it turn to -t, from it on to +t, with the fewest pins turned against their net
            best_k, best_bad = 0, None
            for k in range(len(order_) + 1):
                bad = sum(1 for q in order_[:k] if toward_(q) > 0) + sum(1 for q in order_[k:] if toward_(q) < 0)
                if best_bad is None or bad < best_bad:
                    best_k, best_bad = k, bad
            groups = [(order_[:best_k], -1), (order_[best_k:], 1)]
            if turn in ("cw", "ccw"):      # tng points clockwise round the chip on screen (Y down)
                groups = [(order_, 1 if turn == "cw" else -1)]
            d0 = proj + half + (first if first is not None else 0.3)
            run = length
            for grp, sg in groups:
                if not grp:
                    continue
                ss = [s_of(q[1], q[2]) for q in grp]; inner = max(ss) if sg > 0 else min(ss)
                vstep = vd + clr + 0.05                            # how much further each next lane runs before its via
                jog = max(0.0, vreach + tw / 2 - sp) + 0.01        # how far a via steps out to clear the lane beside it (copper and hole clearance)
                rank = {si: k for k, si in enumerate(sorted(ss, key=lambda x_: sg * x_))}     # 0: the lane outside the turn
                last_rl = None      # how far after its bend the last lane that took a via ran
                pt = lambda s_, d_: (cx + n[0] * d_ + tng[0] * s_, cy + n[1] * d_ + tng[1] * s_)   # noqa: E731
                far_ = max(abs(inner - x_) for x_ in ss)
                # outside lane first: each next lane runs at least one via pitch further than the last one that took a
                # via, so the vias stagger even where other copper cuts the lanes short (a lane that cannot run that far
                # ends without a via and the router carries it on, on the chip's layer)
                for q, si in sorted(zip(grp, ss), key=lambda qs: rank[qs[1]]):
                    D = d0 + T * abs(inner - si) - min(0.0, T * far_)      # the bend line; never inside the first ring
                    a, bnd = (q[1], q[2]), pt(si, D)
                    rl = max(run, last_rl + vstep) if vias and last_rl is not None else run
                    end = pt(si + sg * rl / math.sqrt(2), D + rl / math.sqrt(2))
                    path = [a, bnd, end] if rl > 0 else [a, bnd]
                    if vias and jog > 0.011:       # a short step straight out from the chip puts the via clear of the next lane
                        path.append(pt(si + sg * rl / math.sqrt(2), D + rl / math.sqrt(2) + math.sqrt(2) * jog))
                    full = len(path)
                    # a lane stops short of another part's pad or other copper in its way (a capacitor, a passing track)
                    cut = []
                    for x0, x1 in zip(path, path[1:]):
                        L_ = math.hypot(x1[0] - x0[0], x1[1] - x0[1]); steps = max(1, int(L_ / 0.05)); stop = None
                        for k in range(steps + 1):
                            t_ = k / steps; px, py = x0[0] + (x1[0] - x0[0]) * t_, x0[1] + (x1[1] - x0[1]) * t_
                            if any(nt != q[3] and math.hypot(px - ox, py - oy) < rr_ + clr + tw / 2 for ox, oy, nt, rr_ in obst) or blocked_lane(px, py, q[3]):
                                stop = max(0.0, t_ - 0.1 / max(L_, 1e-6)); break
                        if not cut:
                            cut.append(x0)
                        if stop is None:
                            cut.append(x1); continue
                        if stop > 0:
                            cut.append((x0[0] + (x1[0] - x0[0]) * stop, x0[1] + (x1[1] - x0[1]) * stop))
                        break
                    whole = len(cut) == full and math.hypot(cut[-1][0] - path[-1][0], cut[-1][1] - path[-1][1]) < 1e-6
                    path = cut
                    if len(path) < 2 or math.hypot(path[-1][0] - a[0], path[-1][1] - a[1]) < half + 0.3:
                        skipped[q[0]] = "no room: another part's pad stands in front of it"; continue
                    # the via: at the lane's end when the lane ran its whole way (cut short, it sits beside the next lane)
                    v_at = path[-1] if vias and whole and via_ok(path[-1], q[3]) else None
                    if vias and not whole and v_at is None and len(path) >= 3:
                        # cut short on its leg after the bend: step back along the leg and jog straight out from the chip
                        # to a via there, still one via pitch past the last lane's via, clear of everything
                        e0, b0 = path[-1], path[1]
                        Lg = math.hypot(e0[0] - b0[0], e0[1] - b0[1])
                        ux, uy = ((e0[0] - b0[0]) / Lg, (e0[1] - b0[1]) / Lg) if Lg > 1e-6 else (0.0, 0.0)
                        back = 0.0
                        while Lg - back > 0.2 and v_at is None:
                            e1 = (e0[0] - ux * back, e0[1] - uy * back); rl_at = Lg - back
                            if last_rl is not None and rl_at < last_rl + vstep - 1e-6:
                                break
                            j = (e1[0] + n[0] * math.sqrt(2) * jog, e1[1] + n[1] * math.sqrt(2) * jog)
                            if via_ok(j, q[3]) and not any(blocked_lane(e1[0] + (j[0] - e1[0]) * t_ / 4, e1[1] + (j[1] - e1[1]) * t_ / 4, q[3]) for t_ in range(5)):
                                path = path[:-1] + [e1, j] if back > 0 else path + [j]
                                v_at = j; rl = rl_at
                            back += 0.15
                    segs = list(zip(path, path[1:]))
                    why = ""
                    for x0, x1 in segs:
                        if any(_seg_dist((o[1], o[2]), x0, x1) < pitch / 4 + tw / 2 + clr - 1e-6 for o in pads if o[0] != q[0] and o[0]):
                            why = why or "stub by a pin"
                        if any(_segs_dist(x0, x1, c, d) < tw + clr - 1e-6 for c, d, _ in placed_s):
                            why = why or "stub by a stub"
                    if why:
                        skipped[q[0]] = "too close: " + why; continue
                    for x0, x1 in segs:
                        placed_s.append((x0, x1, q[3]))
                    if v_at is not None:
                        placed_v.append(v_at); last_rl = rl
                    plan.append((q, path, v_at))
            continue
        span = max(abs(s_of(q[1], q[2])) for q in row) + 0.3
        # rows of via sites, each row in the gaps of the one inside it; as many rows as the pin pitch needs (a 0.4 mm
        # QFN with 0.45 mm vias takes three, as the person's Cyberboard does), the first row 1.3 mm out like theirs
        P = vd + 2 * clr + tw + 0.05
        nrows = rows or max(2, math.ceil(P / max(pitch, 0.1) - 1e-6))
        step_s = P / nrows
        gap = max(vd + clr, math.sqrt(max(0.0, (vd + clr) ** 2 - step_s ** 2)) + vd / 2)
        d1 = max(half + clr + vr + 0.15, first or 0.0)
        sites = []
        j = -int(span / P) - 1
        while j * P <= span + P:
            for k in range(nrows):
                s_, d_ = j * P + k * step_s, d1 + k * gap
                if abs(s_) <= span:
                    sites.append((s_, d_))
            j += 1
        sites.sort()
        # order-keeping assignment of pins to sites, least total sideways travel; a pin may stay unfanned
        m, ns = len(want), len(sites)
        INF = float("inf")
        best = [[INF] * (ns + 1) for _ in range(m + 1)]; how = [[0] * (ns + 1) for _ in range(m + 1)]
        for jj in range(ns + 1):
            best[0][jj] = 0
        for i in range(1, m + 1):
            si = s_of(want[i - 1][1], want[i - 1][2])
            for jj in range(1, ns + 1):
                skip_site = best[i][jj - 1]
                s, d = sites[jj - 1]; dev = abs(s - si)
                use = best[i - 1][jj - 1] + dev if dev <= d - half - 0.1 else INF
                skip_pin = best[i - 1][jj] + 3.0
                best[i][jj], how[i][jj] = min((skip_site, 0), (use, 1), (skip_pin, 2))
        i, jj, pairs = m, ns, []
        while i > 0 and jj > 0:
            h = how[i][jj]
            if h == 1:
                pairs.append((want[i - 1], sites[jj - 1])); i -= 1; jj -= 1
            elif h == 0:
                jj -= 1
            else:
                skipped[want[i - 1][0]] = "no via site"; i -= 1
        while i > 0:
            skipped[want[i - 1][0]] = "no via site"; i -= 1
        if style == "radial":
            # the person's Cyberboard escape: each via straight out from its own pin (no sideways jog), the rows
            # 1.3 mm and further out, a pin next to another diving pin going one row further so the vias stagger
            pairs = []; last = []   # (tangent, row) of the pins placed so far on this side
            rowgap = vd + clr
            for q in want:
                si = s_of(q[1], q[2])
                busy = {k for (t, k) in last if abs(t - si) < vd + clr + 0.05}
                k = next((k for k in range(nrows) if k not in busy), None)
                if k is None:
                    skipped[q[0]] = "no via site"
                    continue
                last.append((si, k))
                pairs.append((q, (si, max(d1, 1.3) + k * rowgap)))
        for q, (s, d) in sorted(pairs, key=lambda pq: pq[1][1]):   # inner row first
            si = s_of(q[1], q[2]); dev = s - si
            base = (q[1] - cx) * n[0] + (q[2] - cy) * n[1]
            pt = lambda s_, d_: (cx + n[0] * (proj + d_) + tng[0] * s_, cy + n[1] * (proj + d_) + tng[1] * s_)   # noqa: E731
            exit_ = pt(si, half + 0.05 + (proj - base))
            v = pt(s, d); bend = pt(si, d - abs(dev)) if abs(dev) > 1e-3 else v
            path = [(q[1], q[2]), exit_, bend, v] if abs(dev) > 1e-3 else [(q[1], q[2]), exit_, v]
            segs = list(zip(path[1:], path[2:]))
            why = ""
            for (x, y) in [v]:
                if any(math.hypot(x - a[0], y - a[1]) < 2 * vr + clr - 1e-6 for a in placed_v):
                    why = why or "via by a via"
                if any(math.hypot(x - o[0], y - o[1]) < vr + clr + 0.3 for o in others):
                    why = why or "via by another part's pad"
                if any(math.hypot(x - o[1], y - o[2]) < vr + clr + 0.15 for o in pads if o[0] != q[0]):
                    why = why or "via by a pin"
                if any(_seg_dist((x, y), a, b) < vr + tw / 2 + clr - 1e-6 for a, b, _ in placed_s):
                    why = why or "via by a stub"
            for a, b in segs:
                if any(_seg_dist(c, a, b) < vr + tw / 2 + clr - 1e-6 for c in placed_v):
                    why = why or "stub by a via"
                if any(_segs_dist(a, b, c, d) < tw + clr - 1e-6 for c, d, _ in placed_s):
                    why = why or "stub by a stub"
                if any(_seg_dist((o[1], o[2]), a, b) < pitch / 4 + tw / 2 + clr - 1e-6 for o in pads if o[0] != q[0] and o[0]):
                    why = why or "stub by a pin"
            if why:
                skipped[q[0]] = "too close: " + why
                continue
            placed_v.append(v)
            for a, b in segs:
                placed_s.append((a, b, q[3]))
            plan.append((q, path, v))
    if apply and plan:
        # on a board that already has copper a stub or via can land on another net's track: each pin's escape is laid,
        # the rules checked, and any escape a new error sits on is taken out again, so fanout never adds a DRC error
        before = {(v["code"], round(v["x"], 2), round(v["y"], 2)) for v in self._call("run_checks").get("violations", []) if v.get("severity") == "error"}
        laid = []
        for q, path, v in plan:
            self.track(q[3], [[round(x, 4), round(y, 4)] for x, y in path], layer="F.Cu" if part.get("side", "front") == "front" else "B.Cu", width=tw)
            if v is not None:
                self.via(q[3], [round(v[0], 4), round(v[1], 4)], size=via[0] if via else None, drill=via[1] if via else None)
            res = self.flush() or {}
            laid.append((q, path, list(res.get("added") or [])))
        # each new error is blamed on the one escape nearest to it (not on every escape within reach: one lane that
        # runs into a track would otherwise take its whole bus back); a blamed escape is first cut back to the
        # straight stub out of its pad, and taken back only when the stub alone still breaks a rule
        lay_layer = "F.Cu" if part.get("side", "front") == "front" else "B.Cu"
        gone, short, cutback = {}, set(), {}
        for _round in range(4):
            with contextlib.suppress(Exception):
                self.fill()          # a pour filled before the escapes were drawn would sit on them: refill, then judge
            blame = {}
            for e in self._call("run_checks").get("violations", []):
                if e.get("severity") != "error" or e.get("code") in ("unconnected_items", "track_right_angle") or (e["code"], round(e["x"], 2), round(e["y"], 2)) in before:
                    continue
                best_i, best_d = None, 0.6
                for i, (q, path, _) in enumerate(laid):
                    if i in gone:
                        continue
                    d = min([_seg_dist((e["x"], e["y"]), a, b) for a, b in zip(path, path[1:])]
                            + ([math.hypot(e["x"] - plan[i][2][0], e["y"] - plan[i][2][1])] if plan[i][2] is not None else []))
                    if d < best_d:
                        best_i, best_d = i, d
                if best_i is not None:
                    blame.setdefault(best_i, (e.get("message") or e.get("code") or "")[:120] + (f" {e.get('refs')}" if e.get("refs") else "") + f" at ({round(e['x'], 2)}, {round(e['y'], 2)})")
            if not blame:
                break
            for i, why in blame.items():
                q, path, items = laid[i]
                for item in items:
                    self._edit({"op": "remove", "id": item})
                stub = path[:2]
                if plan[i][2] is not None:      # first the via alone goes: the lane stays for the router to carry on
                    self.track(q[3], [[round(x, 4), round(y, 4)] for x, y in path], layer=lay_layer, width=tw)
                    res = self.flush() or {}
                    laid[i] = (q, path, list(res.get("added") or []))
                    plan[i] = (q, path, None)
                    cutback[q[0]] = "via dropped: " + why
                elif i not in short and (len(path) > 2 or plan[i][2] is not None) and math.hypot(stub[1][0] - stub[0][0], stub[1][1] - stub[0][1]) >= half + 0.3:
                    self.track(q[3], [[round(x, 4), round(y, 4)] for x, y in stub], layer=lay_layer, width=tw)
                    res = self.flush() or {}
                    laid[i] = (q, stub, list(res.get("added") or []))
                    plan[i] = (q, stub, None)
                    short.add(i); cutback[q[0]] = why
                else:
                    gone[i] = why
                    skipped[q[0]] = "taken back: " + why
            self.flush()
        else:
            for i, (q, path, items) in enumerate(laid):      # still breaking a rule after four rounds: take back every shortened one
                if i in short and i not in gone:
                    for item in items:
                        self._edit({"op": "remove", "id": item})
                    gone[i] = "taken back: still breaks a rule when cut back"; skipped[q[0]] = gone[i]
            self.flush()
        plan = [p for i, p in enumerate(plan) if i not in gone]
        if plan:
            self.project.note(f"board: fanned out {ref}: {len(plan)} pins " + ("as a bus of stubs" if style == "bus" else "to a staggered via ring"))
    return {"vias": sum(1 for p in plan if p[2] is not None), "stubs": len(plan), "pins": sorted((q[0] for q, _, _ in plan), key=lambda x: (len(x), x)), "skipped": skipped,
            **({"cut_back": cutback} if apply and plan and cutback else {})}


_GROUNDISH = re.compile(r"^/?(A|D|P)?(GND|VSS)\w*$", re.I)
_NO_FAN = re.compile(r"(^|[/_(-])(RF\w*|ANT\w*|XIN|XOUT|HXIN|HXOUT|LXIN|LXOUT|OSC\w*|XTAL\w*|XI|XO)\)?$", re.I)      # antenna feeds and crystal lines: no via, no fan-out
_CC = re.compile(r"(^|[-_(/])CC[12]?\b", re.I)      # a USB-C CC line: no via (review usb.cc), unless escape_chips(cc_vias=True)


def _standing(self) -> tuple:
    """(open connections, rules errors other than open ones) with the pours filled: what a keep-best step is judged by."""
    with contextlib.suppress(HarnessError):
        self.fill()
    by = (self.check(limit=0, refill=False) or {}).get("by_kind") or {}
    return (int(self.info().get("unrouted_connections") or 0), sum(v for k, v in by.items() if k != "unconnected_items"))


_SOFT = ("unconnected_items", "track_right_angle", "track_dangling", "via_dangling")


def _standing_hard(self) -> tuple:
    """(open connections, rules errors that are not just open, a square corner or a loose end): board.fix_corners()
    and the clean-up take the others away, so a try that adds only those is not worse."""
    with contextlib.suppress(HarnessError):
        self.fill()
    by = (self.check(limit=0, refill=False) or {}).get("by_kind") or {}
    return (int(self.info().get("unrouted_connections") or 0), sum(v for k, v in by.items() if k not in _SOFT))


def _chip_frame(part: dict):
    """A fine-pitch chip's frame: (centre, the four outward normals, {side: [pads]}, pitch) or None when the part is
    not one (fewer than 20 connected pads, or a pitch coarser than 0.65 mm)."""
    pads = [q for q in part["pads"] if q[0]]
    if len([q for q in pads if q[3]]) < 20:
        return None
    cx, cy, rot = float(part["x"]), float(part["y"]), math.radians(-float(part["rotation"] or 0))
    normals = [(math.cos(rot + k * math.pi / 2), math.sin(rot + k * math.pi / 2)) for k in range(4)]
    sides: dict = {}
    for q in pads:
        dx, dy = q[1] - cx, q[2] - cy
        if math.hypot(dx, dy) < 0.5:
            continue
        k = max(range(4), key=lambda i: dx * normals[i][0] + dy * normals[i][1])
        sides.setdefault(k, []).append(q)
    rows = {}
    for k, side in sides.items():      # the outer pin row of each side (an exposed pad or a middle pad is not in it)
        n = normals[k]
        proj = max((q[1] - cx) * n[0] + (q[2] - cy) * n[1] for q in side)
        rows[k] = [q for q in side if (q[1] - cx) * n[0] + (q[2] - cy) * n[1] > proj - 0.2]
    gaps = []
    for row in rows.values():
        k_ = sorted(row, key=lambda q: (q[1], q[2]))
        gaps += [d_ for a, b in zip(k_, k_[1:]) for d_ in [math.hypot(a[1] - b[1], a[2] - b[2])] if d_ > 0.05]
    pitch = min(gaps, default=1.0)
    if pitch > 0.65 or not rows:
        return None
    return (cx, cy), normals, rows, pitch


def _escape_chips(self, refs: list | None = None, time_s: float = 40, layers: list | None = None, keep_rules: bool = True,
                  budget_s: float | None = None, recipes: list | None = None, band: float = 2.5, log=None, sideways: int = 3, cc_vias: bool = False) -> dict:
    """Escape the pins of a fine-pitch chip that routing left boxed in, the way the AI's hand-routed boards do it (the
    person's Cyberboard U4 dogbone ring, the AI's Ember U9 buses), as a keep-best repair after the routing.

    For each fine-pitch chip (20 connected pins or more, 0.65 mm pitch or finer) that still has a pin open, side by side
    (the side with the most open pins first), the recipes in order, the least disturbance first:
    - "dogbone": each open pin gets a stub straight out (or a 45-degree leg) to a via at the spot within `band` mm of
      its pad where the fewest other tracks stand in the way (board.fits judges each spot); only those come up; with
      several open pins on the side, all at once first, then each pin alone (one pin's via can take another's room);
    - "dogbone ring": the same, and the two far-going neighbours either side of each open pin are dropped to staggered
      vias too (the person's Cyberboard U4);
    - a fan-out dict (board.fanout options): the copper in the band in front of the side (every net but ground: the
      chip's escapes and whatever runs across them) comes up and the side's far-going pins get that fan-out; the
      default is a bus on the chip's layer turned towards where its nets go with a staggered via at each lane end (the
      AI's Ember U9); {"style": "bus", "vias": True, "turn": "cw"} or {"style": "radial"} can be added;
    - None: the same clean band with no fan-out (the router's own escapes, now with room).
    Every net that came up is routed again, the open ones first.  Pins whose net stays close (a crystal, a decoupling
    capacitor) keep their pads, ground copper is never moved, and a lane stops short of other parts' pads and copper,
    so the sides facing a crystal, the USB pair or an RF feed keep those routes.  Each try runs inside board.trial()
    and stays only when fewer connections are open (at the same count, fewer rules errors); the first that helps on a
    side is kept and the next side is tried.  sideways=3 also keeps up to that many tries that leave as many open and
    no more errors but other pins open (never a set of open nets seen before), so the next try can work on the pins
    the blockage moved to; the board never ends worse than it started.

    A USB-C CC line gets no via (the review's usb.cc) unless cc_vias=True; design(reroute=True) passes it, since on
    the person's placement that is only a note and an open connection is worse.
    budget_s stops starting new tries after that many seconds.  Returns {"before": n, "after": n, "tried": [one line
    per try], "kept": [...]}."""
    import time as _t
    t0 = _t.time()
    if recipes is None:
        # measured on the benchmark's routed Cyberboard and Ember: only the dogbones ever closed a connection there; the
        # bus turned towards the nets is kept as the one fan-out try (turned cw / ccw and the radial ring did worse on
        # every side, 6 -> 7 to 14 open), the clean band with no fan-out last
        recipes = ["dogbone", "dogbone ring", {"style": "bus", "vias": True, "length": 0.6}, None]
    rules = (self.project.transport.call("get_board_info", {}).get("design_rules") or {})
    vmin = float(rules.get("min_via_diameter") or 0)
    start = best = _standing(self)
    tried, kept = [], []
    parts = {p["ref"]: p for p in self.geometry()["parts"]}
    chips = {}
    for ref, part in parts.items():
        if refs and ref not in refs:
            continue
        fr = _chip_frame(part)
        if fr:
            chips[ref] = fr
    done = set()
    seen = {frozenset(self.unrouted())}      # the sets of open nets the board has been through
    while chips and (budget_s is None or _t.time() - t0 < budget_s):
        # what is open now, pin by pin, on a chip's outer rows
        left = {}
        for v in self._call("run_checks").get("violations", []):
            if v.get("code") != "unconnected_items":
                continue
            m = re.search(r"net '((?:[^'\\]|\\.)*)'", v.get("message", ""))
            if m:
                left[m.group(1)] = left.get(m.group(1), set()) | set(v.get("refs") or [])
        work = []
        for ref, (c, normals, rows, pitch) in chips.items():
            for k, row in rows.items():
                pins = [q for q in row if q[3] in left and ref in left[q[3]] and not _GROUNDISH.match(q[3]) and not _NO_FAN.search(q[3])
                        and (cc_vias or not _CC.search(q[3]))]
                if pins and (ref, k, frozenset(q[0] for q in pins)) not in done:
                    work.append((len(pins), ref, k, pins))
        if not work:
            break
        work.sort(key=lambda w: -w[0])
        _, ref, k, pins = work[0]
        done.add((ref, k, frozenset(q[0] for q in pins)))
        c, normals, rows, pitch = chips[ref]
        n = normals[k]; tng = (-n[1], n[0]); row = rows[k]
        proj = max((q[1] - c[0]) * n[0] + (q[2] - c[1]) * n[1] for q in row)
        half = max(max(q[4], q[5]) / 2 if len(q) > 5 and q[4] else 0.4 for q in row)
        ss = [(q[1] - c[0]) * tng[0] + (q[2] - c[1]) * tng[1] for q in row]
        lo, hi = min(ss) - 0.6, max(ss) + 0.6
        d_lo, d_hi = proj - half - 0.1, proj + half + band

        def in_band(x, y):
            dx, dy = x - c[0], y - c[1]
            d, s = dx * n[0] + dy * n[1], dx * tng[0] + dy * tng[1]
            return d_lo <= d <= d_hi and lo - (d - proj) <= s <= hi + (d - proj)      # widening outwards at 45 degrees

        side_nets = sorted({q[3] for q in row if q[3] and not _GROUNDISH.match(q[3]) and not _sup_name(q[3]) and not q[3].startswith("unconnected-")
                            and not _NO_FAN.search(q[3]) and (cc_vias or not _CC.search(q[3]))})
        open_nets = [q[3] for q in pins]
        side_step = None      # the first try that left as many open (no more errors) but other pins open
        # a dogbone for all the side's open pins at once, then (when there are several) for each alone: one pin's via
        # can take the room another one needed
        plan_ = []
        for r_ in recipes:
            plan_.append((r_, False, None))
            if r_ == "dogbone" and len(pins) > 1:
                plan_ += [(r_, False, q) for q in pins]
        i_ = 0
        while i_ < len(plan_):
            rec, again, only = plan_[i_]; i_ += 1
            if budget_s is not None and _t.time() - t0 > budget_s:
                tried.append(f"{ref} side {k}: budget spent")
                break
            t1 = _t.time()
            try:
                with self.trial() as tr:
                    taken = set(open_nets)
                    fo = None
                    if rec in ("dogbone", "dogbone ring"):
                        # the least disturbance first: each open pin gets a stub straight out (or a 45-degree leg) to a via at
                        # the nearest spot where moving the fewest other tracks makes it legal; only those come up.  "dogbone
                        # ring" also drops the two far-going neighbours on either side of each open pin to staggered vias
                        # (their escapes near the chip come up first), the person's Cyberboard U4 ring
                        todo = [only] if only is not None else list(pins)
                        if rec == "dogbone ring":
                            srt = sorted(row, key=lambda q: (q[1] - c[0]) * tng[0] + (q[2] - c[1]) * tng[1])
                            idx = {q[0]: i for i, q in enumerate(srt)}
                            for q in pins:
                                for j in (-2, -1, 1, 2):
                                    o = srt[idx[q[0]] + j] if 0 <= idx[q[0]] + j < len(srt) else None
                                    if o and o[3] and o[3] in side_nets and not o[3].startswith("unconnected-") and o not in todo:
                                        todo.append(o)
                            for o in todo[len(pins):]:
                                for it in self.whats_at((o[1], o[2]), radius=half + band):
                                    if it["kind"] in ("segment", "arc", "via") and it.get("net") == o[3]:
                                        with contextlib.suppress(HarnessError):
                                            self._edit({"op": "remove", "id": it["id"]})
                                taken.add(o[3])
                            self.flush()
                        fo = _dogbones(self, chip=parts[ref], c=c, n=n, tng=tng, pins=todo, half=half, band=band, rules=rules, taken=taken, ordered=True)
                        name = rec + (f" {ref}.{only[0]} alone" if only is not None else "")
                    else:
                        for it in self.whats_at(c, radius=proj + half + band + 2.0):
                            if it["kind"] not in ("segment", "arc", "via") or not it.get("net") or _GROUNDISH.match(it["net"]):
                                continue
                            pts = [it["at"]] if it["kind"] == "via" else [it["start"], it["end"]]
                            if it["kind"] != "via":
                                a, b = it["start"], it["end"]; L = math.hypot(b[0] - a[0], b[1] - a[1]); m_ = max(1, int(L / 0.2))
                                pts = [(a[0] + (b[0] - a[0]) * i / m_, a[1] + (b[1] - a[1]) * i / m_) for i in range(m_ + 1)]
                            if any(in_band(x, y) for x, y in pts):
                                with contextlib.suppress(HarnessError):
                                    self._edit({"op": "remove", "id": it["id"]}); taken.add(it["net"])
                        self.flush()
                        if rec is not None:
                            opts = dict(rec)
                            if opts.get("vias") and "via" not in opts and vmin and vmin <= 0.4 + 1e-9:
                                opts["via"] = (0.4, max(0.2, float(rules.get("min_via_drill") or 0.2)))     # what fits beside 0.4 mm pitch lanes
                            with contextlib.suppress(HarnessError):
                                fo = self.fanout(ref, nets=[q[3] for q in row if q[3] in side_nets], **opts)
                        name = "band cleared, no fan-out" if rec is None else "band cleared, " + ",".join(f"{a}={b}" for a, b in rec.items())
                    with contextlib.suppress(HarnessError):
                        self.route(nets=sorted(taken), order=open_nets, fill=False, time_s=time_s, keep_rules=keep_rules, layers=layers, ground_vias=False)
                    now = _standing(self)
                    tr.keep = now[0] < best[0] or (now[0] == best[0] and now[1] < best[1])
                    if not tr.keep and sideways > 0 and now[0] == best[0] and now[1] <= best[1]:
                        # as many open, no more errors, but other pins open now: a sideways step (a few at most, never
                        # back to a set of open nets seen before) lets the next try work on the pins it moved the blockage
                        # to.  Taken only when no recipe on this side does better: the try is laid again after the others
                        shape = frozenset(self.unrouted())
                        if shape not in seen:
                            if again:
                                seen.add(shape); sideways -= 1; tr.keep = True
                            elif side_step is None:
                                side_step = (rec, only)
                    tried.append(f"{ref} side {k} ({len(pins)} open, {len(taken)} nets taken up) {name}: "
                                 f"{(fo or {}).get('stubs', 0)} escapes, {(fo or {}).get('vias', 0)} vias; open {best[0]} -> {now[0]}, errors {best[1]} -> {now[1]} ({round(_t.time() - t1)} s)")
                    if log:
                        log(tried[-1])

            except Exception as e:      # noqa: BLE001  one try that fails is taken back by the trial; the next one still runs
                tried.append(f"{ref} side {k} {rec}: failed, taken back ({type(e).__name__}: {str(e)[:120]})")
                if log:
                    log(tried[-1])
                continue
            if tr.keep:
                kept.append(tried[-1]); best = now
                break
            if i_ == len(plan_) and side_step is not None and not again:
                plan_.append((side_step[0], True, side_step[1]))
    self.project.note(f"board: escaped boxed-in chip pins, open connections {start[0]} -> {best[0]}")
    return {"before": start[0], "after": best[0], "tried": tried, "kept": kept}


def _dogbones(self, chip: dict, c, n, tng, pins: list, half: float, band: float, rules: dict, taken: set, ordered: bool = False) -> dict:
    """A dogbone for each boxed-in pin of one side of a fine-pitch chip, as the person's Cyberboard U4 has them: a stub
    straight out of the pad (or out past the pad tip and on at 45 degrees either way) to a via, at the spot from 0.5 mm
    past the pad to `band` mm out where the fewest other tracks and vias stand in the way (board.fits judges each spot
    by the real rules: copper and hole clearance, by net class).  A spot blocked by a pad or by ground copper is never
    taken.  The copper in the way comes up and its nets are added to `taken`, for the caller to route again."""
    layer = "F.Cu" if chip.get("side", "front") == "front" else "B.Cu"
    nc = (rules.get("net_classes") or {}).get("Default") or {}
    tw = min(0.15, float(nc.get("track_width") or 0.2))
    out = {"vias": 0, "stubs": 0, "removed": 0, "skipped": {}}
    for q in (pins if ordered else sorted(pins, key=lambda q: (q[1] - c[0]) * tng[0] + (q[2] - c[1]) * tng[1])):
        p = (q[1], q[2]); net = q[3]
        tip = half + 0.15
        exit_ = (p[0] + n[0] * tip, p[1] + n[1] * tip)
        best = None
        d = half + 0.5
        while d <= half + band + 1e-9:
            L = d - tip
            shapes = [[p, (p[0] + n[0] * d, p[1] + n[1] * d)]]
            for sg in (1, -1):
                shapes.append([p, exit_, (exit_[0] + (n[0] + sg * tng[0]) * L / math.sqrt(2), exit_[1] + (n[1] + sg * tng[1]) * L / math.sqrt(2))])
            for pts in shapes:
                v = pts[-1]
                try:
                    blk = (self.fits(net, via=v).get("blocked_by") or []) + (self.fits(net, track=list(pts), layer=layer, width=tw).get("blocked_by") or [])
                except HarnessError:
                    continue
                if any(b_.get("kind") not in ("segment", "arc", "via") or _GROUNDISH.match(b_.get("net") or "") or b_.get("net") == net for b_ in blk):
                    continue
                ids = {b_["id"]: b_.get("net") for b_ in blk}
                cost = len(ids) + 0.2 * d + (0.05 if len(pts) > 2 else 0.0)
                if best is None or cost < best[0]:
                    best = (cost, pts, ids)
            if best is not None and best[0] < 1:      # a free spot: nothing nearer can be cheaper by much
                break
            d += 0.15
        if best is None:
            out["skipped"][q[0]] = "no spot without a pad or ground copper in the way"
            continue
        _, pts, ids = best
        for i, nt in ids.items():
            with contextlib.suppress(HarnessError):
                self._edit({"op": "remove", "id": i})
            taken.add(nt)
        out["removed"] += len(ids)
        self.flush()
        self.track(net, [[round(x, 4), round(y, 4)] for x, y in pts], layer=layer, width=tw)
        self.via(net, [round(pts[-1][0], 4), round(pts[-1][1], 4)])
        self.flush()
        out["vias"] += 1; out["stubs"] += 1
    return out


# ---------------------------------------------------------------- the routing AI's own plan for a crowded chip

def _channels(self, ref: str | None = None, box=None, depths=None, plan=None, margin: float = 4.0, layers: list | None = None) -> dict:
    """Read the routing problem round a chip before writing a plan for it (nothing is laid; a few seconds).

    For each pin row (side N, E, S, W, or NE, SE, SW, NW on a chip turned 45 degrees) of `ref`: its pins ("12 GPIO20*": pad, net, * where a connection from it is open,
    - for no net); per routing layer, at each depth past the pads (0.3, 1, 2, 3 mm by default), how many tracks of
    the board's usual width still cross a line parallel to the row ("1mm 4": four fit; the gaps are the router's own
    free cells) and whose copper lies on that line ("GPIO21 2" crosses it twice; "U4 pads" are the chip's own pads);
    and how many vias still fit in front of the row.  Then every open connection with an end within `margin` mm of
    the chip, with the global plan's coarse path for it (corners and layer changes: "F(120.25,40.75) B(...)") and the
    plan's overflow on it, and the tile borders the plan still overflows there ("hot": layer, where, by how many mm,
    the nets on it).  box=[x0, y0, x1, y1] looks at an area instead of a chip.

    plan={"paths": {...}} previews a plan you wrote (as board.route(plan=...) takes it): the plan is negotiated round
    your paths and the open list and "hot" show what is left, so a plan can be tried in seconds before the route
    that takes minutes.  Use it to find the side whose channel is full (0 tracks at 1 mm while pins there are open)
    and the nets in it, then write paths that send the crowded nets out where there is room."""
    self.flush()
    view: dict = {}
    if ref:
        view["ref"] = ref
    if box:
        view["box"] = [float(v) for v in box]
    if depths:
        view["depths"] = [float(d) for d in depths]
    if margin is not None:
        view["margin"] = float(margin)
    e: dict = {"op": "autoroute", "view": view, "time_s": 5}
    if layers:
        e["layers"] = list(layers)
    p = _plan_for_engine(self, plan if isinstance(plan, dict) else {}) if plan is not False else None
    e["plan"] = p if p else True
    self._edit(e)
    try:
        res = self.flush() or {}
    except HarnessError as err:
        raise HarnessError(f"channels: {str(err).split('(autoroute): ')[-1][:300]}") from err
    d = next((x["autoroute"] for x in res.get("details") or [] if "autoroute" in x), {})
    v = d.get("view") or {}
    out: dict = {}
    if ref:
        out["chip"] = ref
    out["box"] = v.get("box")
    sides = {}
    for sd in v.get("sides") or []:
        pins = " ".join(f"{p[0]} {p[1] or '-'}{'*' if p[2] else ''}" for p in sd.get("pins") or [])
        free = {}
        for layer, rows in (sd.get("channels") or {}).items():
            parts = []
            for dep, tracks, _mm, nets in rows:
                who = ", ".join(f"{n} {c}" if c > 1 else n for n, c in sorted(nets.items(), key=lambda kv: -kv[1])[:6])
                parts.append(f"{dep:g}mm {tracks}" + (f" ({who})" if who else ""))
            free[layer] = "; ".join(parts)
        key = sd["side"] if sd["side"] not in sides else sd["side"] + "2"
        sides[key] = {"layer": sd.get("layer"), "pitch": sd.get("pitch"), "pins": pins, "free_tracks": free, "via_sites": sd.get("viaSites")}
    if sides:
        out["sides"] = sides
    short = lambda l: (l or "")[:1] if l in ("F.Cu", "B.Cu") else (l or "").replace(".Cu", "")      # noqa: E731
    out["open"] = [f"{o['net']}: {o['from']} -> {o['to']} {o['mm']}mm" + (" plan " + " ".join(f"{short(q[2])}({q[0]:g},{q[1]:g})" for q in o["plan"]) if o.get("plan") else "")
                   + (f" over {o['over']}mm" if o.get("over") else "") for o in v.get("open") or []]
    if v.get("hot"):      # the overflowing borders, one line per layer and set of nets (a run of tiles is one line)
        groups: dict = {}
        for h in v["hot"]:
            g = groups.setdefault((h["layer"], ",".join(h["nets"][:5])), [0.0, []])
            g[0] = max(g[0], h["over"])
            g[1].append(h["at"])
        out["hot"] = [f"{layer} {nets or '(vias)'} +{over}mm at " + (f"({pts[0][0]:g},{pts[0][1]:g})" if len(pts) == 1 else
                      f"({min(q[0] for q in pts):g}..{max(q[0] for q in pts):g}, {min(q[1] for q in pts):g}..{max(q[1] for q in pts):g})")
                      for (layer, nets), (over, pts) in groups.items()]
    out["plan_overflow_mm"] = v.get("overflow")
    pl = d.get("plan") or {}
    if pl.get("given") or pl.get("given_missed"):
        out["your_paths"] = {"used": pl.get("given") or 0, **({"not_used": pl["given_missed"]} if pl.get("given_missed") else {})}
    return out


def _plan_for_engine(self, plan: dict) -> dict:
    """board.route()'s plan dict as the engine takes it: net names fixed, points as [x, y, layer]; "order" and
    "escapes" are the harness's and are taken out by the caller."""
    p = {k: v for k, v in plan.items() if k not in ("order", "escapes")}
    if p.get("paths"):
        paths = {}
        for net, lists in p["paths"].items():
            if lists and isinstance(lists[0], (list, tuple)) and lists[0] and not isinstance(lists[0][0], (list, tuple)):
                lists = [lists]      # one path given bare
            paths[self._net(net)] = [[[float(q[0]), float(q[1]), str(q[2]) if len(q) > 2 else "F.Cu"] for q in pts] for pts in lists]
        p["paths"] = paths
    return p


_D = math.sqrt(0.5)
_COMPASS = {"N": (0.0, -1.0), "S": (0.0, 1.0), "E": (1.0, 0.0), "W": (-1.0, 0.0), "NE": (_D, -_D), "SE": (_D, _D), "SW": (-_D, _D), "NW": (-_D, -_D)}


def _side_of(n) -> str:
    """The way a pin row faces (y down), one of eight as board.channels names it: a chip turned 45 degrees has NE,
    SE, SW and NW sides."""
    return ["E", "SE", "S", "SW", "W", "NW", "N", "NE"][round(math.atan2(n[1], n[0]) / (math.pi / 4)) % 8]


def _escape(self, spec: dict, width: float | None = None) -> dict:
    """Lay the escapes you chose for a chip's pins before routing: which way each pin leaves.

    spec: {"U4.12": "via 1.2", "U4.13": "via 0.6", "U4.14": "out 0.8", "U4.15": "via 1.0 E", "U4:S": "via stagger"}
    - "via D": a stub straight out of the pad to a via D mm past the pad's end (default 0.6), or where that is blocked a
      45-degree leg either way to the via (a dogbone); the net then goes on from the via on any layer;
    - "thin" after either: straight out only, on a 0.1 mm stub (what passes beside a neighbour's via at 0.4 mm pitch),
      as a side rule lays each pin;
    - "clear" after either: where no spot is free, the one with the fewest tracks and vias of other nets in the way is
      taken and those come up (their nets are listed in "moved" and board.route(plan=...) lays them again);
    - "out D": a stub straight out on the chip's layer, D mm past the pad (default 0.5), no via;
    - a compass direction (N, E, S, W, NE, SE, SW, NW) across the pad after either bends the stub 45 degrees that way after the pad (a dogbone leg);
    - {"to": [x, y], "via": true}: a stub from the pad to that point (a via there with "via"); "to" may be a list
      of points the stub runs through, "thin": true lays it 0.1 mm wide and "small": true takes the small via;
    - "U4:S" (a whole side, named as board.channels names it): "via stagger" gives every pin of that side whose net leaves the chip area and is
      still open a via, in two staggered rows (0.5 and 1.1 mm past the pads; "via stagger3" adds a row at 1.7), the
      person's dogbone ring; "out" a stub each.
    - "small" after any of them: the via is 0.4 on 0.2 mm where the rules allow it (what fits beside a 0.4 mm pitch
      row: the AI's Ember U9 ring), not the net class's.
    Each escape is checked against the rules first (board.fits); a spot that does not fit is moved out 0.15 mm at a
    time (up to 1 mm), then a single pin's via is tried nearer the pad (down to 0.05 mm past it); where the net
    class's via fits nowhere, the smallest via the rules allow (0.4 / 0.2 mm) is tried at the same spots, so "small"
    is only needed to force it.  A pin with no legal spot is skipped and named with what is in the way.  Ground and supply
    pins are never escaped by a side rule.  Returns {"laid": n, "skipped": {pin: why}, "moved": [nets taken up],
    "small": [pins that took the small via without asking]}.  Lay them after taking up the
    copper round the chip (board.unroute(near="U4", attached=True)) and before board.route; board.route(plan=
    {"escapes": spec, ...}) does both in one call."""
    rules = (self.project.transport.call("get_board_info", {}).get("design_rules") or {})
    nc = (rules.get("net_classes") or {}).get("Default") or {}
    tw = width or min(0.15, float(nc.get("track_width") or 0.2))
    parts = {p["ref"]: p for p in self.geometry()["parts"]}
    open_nets = set(self.unrouted())
    jobs = []      # (ref, pad, n, kind, depth, turn, to)
    clear = set()      # pins whose escape may take up the tracks and vias in its way (their nets go in out["moved"])
    small = set()      # pins whose via is the smallest that fits a 0.4 mm pitch row (0.4 / 0.2 mm) where the rules allow it
    vmin, dmin = float(rules.get("min_via_diameter") or 0), float(rules.get("min_via_drill") or 0)
    small_via = (max(0.4, vmin), max(0.2, dmin)) if vmin <= 0.4 + 1e-9 and float(nc.get("via_diameter") or 0) > 0.4 + 1e-9 else None
    for key, val in spec.items():
        if ":" in key:
            ref, side = key.split(":", 1)
            part = parts.get(ref)
            fr = _chip_frame(part) if part else None
            if not fr:
                raise HarnessError(f"escape: {ref} is not a fine-pitch chip (20 pins or more, 0.65 mm pitch or finer)")
            c, normals, rows, pitch = fr
            words = str(val).split()
            for k, row in rows.items():
                if _side_of(normals[k]) != side.upper():
                    continue
                srt = sorted(row, key=lambda q: (q[1] - c[0]) * -normals[k][1] + (q[2] - c[1]) * normals[k][0])
                deps = [0.5, 1.1, 1.7] if "stagger3" in words else [0.5, 1.1]
                j = 0
                for q in srt:
                    net = q[3]
                    if not net or net.startswith("unconnected-") or _GROUNDISH.match(net) or _sup_name(net) or _NO_FAN.search(net) or net not in open_nets:
                        j += 1
                        continue
                    kind = "out" if words and words[0] == "out" else "via"
                    if "small" in words:
                        small.add(f"{ref}.{q[0]}")
                    dep = deps[j % len(deps)] if "stagger" in str(val) else (float(words[1]) if len(words) > 1 and _isnum(words[1]) else (0.6 if kind == "via" else 0.5))
                    jobs.append((ref, q, normals[k], kind, dep, "thin", None))
                    j += 1
            continue
        ref, _, num = key.partition(".")
        part = parts.get(ref)
        if not part:
            raise HarnessError(f"escape: there is no part {ref}")
        q = next((q for q in part["pads"] if str(q[0]) == num), None)
        if not q:
            raise HarnessError(f"escape: {ref} has no pad {num}")
        fr = _chip_frame(part)
        if fr:
            c, normals, rows, _ = fr
            n = next((normals[k] for k, row in rows.items() if any(r[0] == q[0] for r in row)), None)
        else:
            n = None
        if n is None:      # not a fine-pitch chip: out along the pad's long side, away from the part's middle
            dx, dy = q[1] - float(part["x"]), q[2] - float(part["y"])
            if len(q) > 5 and q[4] and abs(q[4] - q[5]) > 1e-6:
                a = math.radians(-(float(q[6]) if len(q) > 6 and q[6] else 0.0)) + (0.0 if q[4] > q[5] else math.pi / 2)
                ax = (math.cos(a), math.sin(a))
                sg = 1.0 if dx * ax[0] + dy * ax[1] >= 0 else -1.0
                n = (sg * ax[0], sg * ax[1])
            else:
                L = math.hypot(dx, dy) or 1.0
                n = (dx / L, dy / L)
        if isinstance(val, dict):
            if val.get("small"):
                small.add(f"{ref}.{q[0]}")
            jobs.append((ref, q, n, "via" if val.get("via") else "out", 0.0, "thin" if val.get("thin") else None, val.get("to")))
            continue
        words = str(val).split()
        kind = words[0] if words and words[0] in ("via", "out") else "via"
        dep = next((float(w) for w in words[1:] if _isnum(w)), 0.6 if kind == "via" else 0.5)
        turn = next((w.upper() for w in words[1:] if w.upper() in _COMPASS), "thin" if "thin" in words else None)
        if "clear" in words:
            clear.add(f"{ref}.{q[0]}")
        if "small" in words:
            small.add(f"{ref}.{q[0]}")
        jobs.append((ref, q, n, kind, dep, turn, None))
    out = {"laid": 0, "skipped": {}, "moved": []}
    thin = max(0.1, float(rules.get("min_track_width") or 0))
    before = {it["id"] for it in self._all_items(["segment", "arc", "via"])} if clear else set()      # "clear" never takes up an escape of this call
    for ref, q, n, kind, dep, turn, to in jobs:
        w_ = min(tw, thin) if turn == "thin" else tw      # a stub that runs beside a staggered via at 0.4 mm pitch: 0.1 mm where the rules allow (0.12 falls 0.01 mm short of a 0.2 mm drill hole clearance)
        side_job = turn == "thin"
        turn = None if side_job else turn
        layer = "F.Cu" if parts[ref].get("side", "front") == "front" else "B.Cu"
        p = (q[1], q[2]); net = q[3]
        half = (max(q[4], q[5]) / 2) if len(q) > 5 and q[4] else 0.4
        pin = f"{ref}.{q[0]}"
        if not net:
            out["skipped"][pin] = "no net"
            continue
        tries = []
        if to is not None:
            pts_ = [to] if not isinstance(to[0], (list, tuple)) else list(to)      # one point, or the stub's corners
            tries.append([p] + [(float(t_[0]), float(t_[1])) for t_ in pts_])
        else:
            for extra in (0.0, 0.15, 0.3, 0.45, 0.6, 0.8, 1.0):
                d = dep + extra
                if turn:
                    u = _COMPASS[turn]
                    exit_ = (p[0] + n[0] * (half + 0.15), p[1] + n[1] * (half + 0.15))
                    L = max(0.1, d - 0.15)
                    tries.append([p, exit_, (exit_[0] + (n[0] + u[0]) * L, exit_[1] + (n[1] + u[1]) * L)] if abs(n[0] * u[0] + n[1] * u[1]) < 0.5 else [p, (p[0] + n[0] * (half + d), p[1] + n[1] * (half + d))])
                else:      # straight out first; where that is blocked, a 45-degree leg either way (a dogbone), one depth at a time
                    tries.append([p, (p[0] + n[0] * (half + d), p[1] + n[1] * (half + d))])
                    if kind == "via" and not side_job:      # a side rule keeps every pin on its own lane: no leg across a neighbour
                        exit_ = (p[0] + n[0] * (half + 0.15), p[1] + n[1] * (half + 0.15)); L = max(0.1, d - 0.15)
                        for sg in (1, -1):
                            tries.append([p, exit_, (exit_[0] + (n[0] - sg * n[1]) * L, exit_[1] + (n[1] + sg * n[0]) * L)])
            if kind == "via" and not side_job and not turn:      # then nearer the pad than asked, down to a via whose stub is 0.05 mm (Ember's U3.7: blocked 0.6 mm out by C17, free 0.2 mm out)
                for d in sorted({round(max(0.05, dep - k * 0.15), 4) for k in range(1, 8)}, reverse=True):
                    if d < dep - 1e-6:
                        tries.append([p, (p[0] + n[0] * (half + d), p[1] + n[1] * (half + d))])
        why = None; cheapest = None
        # the via: the small one when asked; otherwise the net class's, and where no spot takes it, the smallest the
        # rules allow (0.4 / 0.2 mm beside a 0.4 mm pitch row, as the AI's hand-routed Ember has it at U9 and U3)
        sizes = [small_via] if pin in small and small_via else [(None, None)] + ([small_via] if small_via and kind == "via" else [])
        laid = False
        for vs in sizes:
            for i_, pts in enumerate(tries):
                pts = [(round(x, 4), round(y, 4)) for x, y in pts]
                try:
                    ft = self.fits(net, track=list(pts), layer=layer, width=w_)
                    fv = self.fits(net, via=pts[-1], size=vs[0], drill=vs[1]) if kind == "via" else {"fits": True}
                except HarnessError as e:
                    why = str(e)[:120]
                    continue
                if ft.get("fits") and fv.get("fits"):
                    self.track(net, [list(x) for x in pts], layer=layer, width=w_)
                    if kind == "via":
                        self.via(net, list(pts[-1]), size=vs[0], drill=vs[1])
                    self.flush()
                    out["laid"] += 1
                    if vs[0] and pin not in small:
                        out.setdefault("small", []).append(pin)
                    why = None; laid = True
                    break
                blk = (ft.get("blocked_by") or []) + (fv.get("blocked_by") or [])
                why = "blocked by " + ", ".join(sorted({(b.get("ref") or b.get("net") or b.get("kind") or "?") for b in blk})[:4])
                if pin in clear and blk and all(b.get("kind") in ("segment", "arc", "via") and b.get("net") != net and b.get("id") in before and not _kept_net(b.get("net") or "") for b in blk):
                    ids = {b["id"]: b.get("net") for b in blk}
                    cost = len(ids) + 0.1 * i_
                    if cheapest is None or cost < cheapest[0]:
                        cheapest = (cost, pts, ids, vs)
            if laid:
                break
        if why and cheapest is not None:      # "clear": the spot with the fewest tracks and vias in the way; those come up
            _, pts, ids, vs = cheapest
            for i_, nt in ids.items():
                with contextlib.suppress(HarnessError):
                    self._edit({"op": "remove", "id": i_})
                if nt and nt not in out["moved"]:
                    out["moved"].append(nt)
            self.flush()
            self.track(net, [list(x) for x in pts], layer=layer, width=w_)
            if kind == "via":
                self.via(net, list(pts[-1]), size=vs[0], drill=vs[1])
            self.flush()
            out["laid"] += 1
            why = None
        if why:
            out["skipped"][pin] = why
    self._geom = None
    return out


_PAIR = re.compile(r"(^|[/_(-])(D[PN]|D[+-]|USB_?D[PN+-]|[A-Z0-9]+_[PN])\)?$", re.I)


def _kept_net(net: str) -> bool:
    """Copper an escape never takes up: ground, supplies (they join on their own layer before dropping to a plane),
    differential pairs, crystal and antenna lines."""
    return not net or bool(_GROUNDISH.match(net)) or _sup_name(net) or bool(_PAIR.search(net)) or bool(_NO_FAN.search(net))


def _isnum(w: str) -> bool:
    try:
        float(w)
        return True
    except ValueError:
        return False


def _unbox(self, refs: list | None = None, budget_s: float = 900, time_s: float = 40, sideways: int = 0, layers: list | None = None,
           keep_rules: bool = True, fewer_vias: bool = False, best_of: int = 1, log=None) -> dict:
    """Free the pins of fine-pitch chips that routing left boxed in, with dogbones the way the routing AI lays them
    by hand (keep-best).  For each open pin of a chip (20 connected pins or more, 0.65 mm pitch or finer), in turn:
    - a dogbone trio: the pin to a via 0.5 mm past its pad and its two neighbours to vias 1.1 mm out, staggered, on
      0.1 mm stubs straight out (what passes beside a via at 0.4 mm pitch), the tracks and vias in the way taken up;
    - the same the other way round (the pin out at 1.1, its neighbours at 0.5);
    - the pin alone, to a via 0.6 then 1.0 mm out (straight, or a 45-degree leg), clearing its way;
    - when the open gap lies away from the pin (between two pieces of the net's copper), the net taken up whole and
      laid again from a trio;
    then only the try's own nets are routed again, the pin's first: the trio's nets, what an escape took up and what
    the try left open (board.route(nets=..., plan={"escapes": ..., "order": [...]}, ripup="ladder")); the other open
    nets stay as they are, so a try on a large board costs seconds of routing, not a whole-board pass.  A try stays when fewer connections are open (at the same count, fewer
    rules errors).  A net the try opened that was routed before gets its loose ends joined by a via where one fits
    (board.mend) before the try is judged.  sideways=N also keeps up to N tries that leave as many open, no more than
    two errors more, and a set of open nets never seen before; off by default, since such a try trades one open net for
    another and costs vias (Cyberboard from the router: 6 -> 2 open either way, 55 signal vias and 977 mm without, 65
    and 1024 mm with three).  best_of=N looks at the first N tries that close something and lays the one leaving the
    fewest vias (Cyberboard: the same 55 vias, 968 mm, in twice the time).  fewer_vias=True tries every open pin's single
    via before any trio.  Neighbours on ground, a supply, a differential pair, a crystal or an antenna line are left
    alone, and so is their copper.  Measured on the benchmark's routed Cyberboard (U4, STM32WB QFN-68 at 0.4 mm, turned
    45 degrees): 6 -> 2 open in 4.5 minutes.  Returns {"before", "after", "tried": [one line per try], "kept": [...]}."""
    import time as _t
    t0 = _t.time()
    start = best = _standing(self)
    seen = {frozenset(self.unrouted())}
    tried, kept, done = [], [], set()
    vias0 = int(self.info().get("vias") or 0)
    parts = {p["ref"]: p for p in self.geometry()["parts"]}
    chips = {}
    for ref, part in parts.items():
        if refs and ref not in refs:
            continue
        fr = _chip_frame(part)
        if not fr:
            continue
        c, normals, rows, _ = fr
        for k, row in rows.items():
            srt = sorted(row, key=lambda q: (q[1] - c[0]) * -normals[k][1] + (q[2] - c[1]) * normals[k][0])
            for i, q in enumerate(srt):
                chips.setdefault(ref, {})[q[0]] = (i, srt)
    say = log or (lambda s: None)
    while chips and _t.time() - t0 < budget_s:
        left = set(self.unrouted())
        cands = []
        for v in self._call("run_checks").get("violations", []):
            if v.get("code") != "unconnected_items":
                continue
            m = re.search(r"net '((?:[^'\\]|\\.)*)'", v.get("message", ""))
            if not m or _kept_net(m.group(1)):
                continue
            # the chip pins of the open net, whether the gap is at the pin or between two pieces of its copper
            for r in chips:
                for num, (i, srt) in chips[r].items():
                    if srt[i][3] != m.group(1):
                        continue
                    net = srt[i][3]
                    nb = [srt[j] for j in (i - 1, i + 1) if 0 <= j < len(srt) and srt[j][3] and not _kept_net(srt[j][3]) and not srt[j][3].startswith("unconnected-")]
                    for mid, side in ((0.5, 1.1), (1.1, 0.5)):
                        if nb:
                            cands.append(({f"{r}.{num}": f"via {mid} thin clear", **{f"{r}.{q[0]}": f"via {side} thin clear" for q in nb}}, [net] + [q[3] for q in nb]))
                    for d in (0.6, 1.0):
                        cands.append(({f"{r}.{num}": f"via {d} clear"}, [net]))
                    if not (set(v.get("refs") or []) & {r}) and nb:      # the gap is away from the pin: the net comes up whole and leaves by a trio
                        cands.append(({f"{r}.{num}": "via 0.5 thin clear", **{f"{r}.{q[0]}": "via 1.1 thin clear" for q in nb}, "take up": net}, [net] + [q[3] for q in nb]))
        shape0 = frozenset(left)
        cands = [cd for cd in cands if (shape0, tuple(sorted(cd[0].items()))) not in done]
        if fewer_vias:      # a pin's own via before a trio (one via against three), over every open pin
            cands.sort(key=lambda cd: len([k for k in cd[0] if k != "take up"]))
        if not cands:
            break
        moved = False
        found = []      # with best_of: the tries that closed something, ((open, vias, errors), n, esc, order), all taken back until the best is laid again

        def attempt(esc, order):
            esc_ = {k: v for k, v in esc.items() if k != "take up"}
            if esc.get("take up"):
                self.unroute(esc["take up"])
            with contextlib.suppress(HarnessError):
                self.route(nets=sorted(set(order) | (set(self.unrouted()) - left)), fill=False, keep_rules=keep_rules, layers=layers, ground_vias=False, time_s=time_s,
                           ripup="ladder", plan={"escapes": esc_, "order": order})
            fresh = set(self.unrouted()) - left
            if fresh:      # a via of another net the try took up and could not lay again: joined where it fits
                _mend(self, nets=sorted(fresh))
            return _standing(self), frozenset(self.unrouted())
        for esc, order in cands:
            if _t.time() - t0 > budget_s:
                tried.append("budget spent")
                break
            done.add((shape0, tuple(sorted(esc.items()))))
            t1 = _t.time()
            try:
                with self.trial() as tr:
                    now, shape = attempt(esc, order)
                    better = now[0] < best[0] or (now[0] == best[0] and now[1] < best[1])
                    tr.keep = better
                    side = not tr.keep and sideways > 0 and now[0] == best[0] and now[1] <= best[1] + 2 and shape not in seen
                    if side:
                        tr.keep = True; sideways -= 1
                    vias = int(self.info().get("vias") or 0)
                    tried.append(f"{', '.join(f'{k} {v}' for k, v in esc.items())}: open {best[0]} -> {now[0]}, errors {best[1]} -> {now[1]}, vias {vias0} -> {vias}"
                                 + (" (sideways)" if side else "") + f" ({round(_t.time() - t1)} s)")
                    say(tried[-1])
                    if better and best_of > 1:      # look at the next tries too: the one adding the fewest vias stays
                        found.append(((now[0], vias, now[1]), len(found), esc, order, tried[-1]))
                        tr.keep = False
            except Exception as e:      # noqa: BLE001  a try that fails is taken back by the trial
                tried.append(f"{esc}: failed, taken back ({type(e).__name__}: {str(e)[:120]})")
                say(tried[-1])
                continue
            if tr.keep:
                kept.append(tried[-1]); best = now; seen.add(shape); moved = True; vias0 = vias
                break
            if found and len(found) >= best_of:
                break
        if found and not moved:      # the best of the tries that closed something, laid again (the router is deterministic)
            _, _, esc, order, line = min(found)
            with self.trial() as tr:
                now, shape = attempt(esc, order)
                tr.keep = now[0] < best[0] or (now[0] == best[0] and now[1] < best[1])
            if tr.keep:
                kept.append(line); best = now; seen.add(shape); moved = True; vias0 = int(self.info().get("vias") or 0)
        if not moved:
            break
    self.project.note(f"board: unboxed fine-pitch chip pins, open connections {start[0]} -> {best[0]}")
    return {"before": start[0], "after": best[0], "tried": tried, "kept": kept}


def _small_via(self) -> tuple | None:
    """The smallest via the rules allow, (size, drill), when it is smaller than the net class's: (0.4, 0.2) on Ember."""
    rules = (self.project.transport.call("get_board_info", {}).get("design_rules") or {})
    nc = (rules.get("net_classes") or {}).get("Default") or {}
    vmin, dmin = float(rules.get("min_via_diameter") or 0), float(rules.get("min_via_drill") or 0)
    return (max(0.4, vmin), max(0.2, dmin)) if vmin <= 0.4 + 1e-9 and float(nc.get("via_diameter") or 0) > 0.4 + 1e-9 else None


def _mend(self, nets=None, reach: float = 1.5, log=None) -> dict:
    """Join two loose track ends of one net on different layers with a via, where a clean-up or a keep-best repair took
    the via up and left the connection open (Ember's BUZZER: an In1.Cu end and an F.Cu end 0.2 mm apart, the via's
    spot taken by I2C_SCL on B.Cu since).  For each pair of dangling ends of a net (the rules check's track_dangling,
    `nets=` narrows it) no more than `reach` mm apart, the via goes on the nearest spot round them where it fits, the
    net class's via first and then the smallest the rules allow, and each end is drawn on to it on its own layer; a
    pair with no legal spot is left as it was.  Returns {"joined": [net at (x, y)], "left": [net: why]}."""
    say = log or (lambda s: None)
    want = {self._net(n) for n in nets} if nets else None
    ends = []
    for v in self._call("run_checks").get("violations", []):
        if v.get("code") != "track_dangling" or v.get("x") is None:
            continue
        x, y = float(v["x"]), float(v["y"])
        for it in self.whats_at((x, y), radius=0.02):
            if it["kind"] != "segment" or not it.get("net") or _GROUNDISH.match(it["net"]) or (want and it["net"] not in want):
                continue
            for e in (it.get("start"), it.get("end")):
                if e and math.hypot(e[0] - x, e[1] - y) < 0.02:
                    ends.append((it["net"], it["layer"], float(e[0]), float(e[1]), float(it.get("width") or 0.2)))
                    break
            break
    out = {"joined": [], "left": []}
    small = _small_via(self)
    used = set()
    pairs = sorted(((math.hypot(a[2] - b[2], a[3] - b[3]), i, j) for i, a in enumerate(ends) for j, b in enumerate(ends)
                    if i < j and a[0] == b[0] and a[1] != b[1] and math.hypot(a[2] - b[2], a[3] - b[3]) <= reach))
    for _, i, j in pairs:
        if i in used or j in used:
            continue
        a, b = ends[i], ends[j]
        net = a[0]; mx, my = (a[2] + b[2]) / 2, (a[3] + b[3]) / 2
        spots = sorted({(round(mx + r * math.cos(k * math.pi / 8), 3), round(my + r * math.sin(k * math.pi / 8), 3))
                        for r in (0.0, 0.1, 0.2, 0.3, 0.45, 0.6, 0.8) for k in range(16)}, key=lambda s: math.hypot(s[0] - mx, s[1] - my))
        done = None
        for size in [(None, None)] + ([small] if small else []):
            for s in spots:
                try:
                    if not self.fits(net, via=s, size=size[0], drill=size[1]).get("fits"):
                        continue
                    if any(math.hypot(e[2] - s[0], e[3] - s[1]) > 1e-3 and not self.fits(net, track=[(e[2], e[3]), s], layer=e[1], width=e[4]).get("fits") for e in (a, b)):
                        continue
                except HarnessError:
                    continue
                done = (s, size)
                break
            if done:
                break
        if not done:
            out["left"].append(f"{net} at ({mx:.3f}, {my:.3f}): no spot within 0.8 mm takes a via")
            continue
        (sx, sy), size = done
        for e in (a, b):
            if math.hypot(e[2] - sx, e[3] - sy) > 1e-3:
                self.track(net, [(e[2], e[3]), (sx, sy)], layer=e[1], width=e[4])
        self.via(net, (sx, sy), size=size[0], drill=size[1])
        self.flush()
        used |= {i, j}
        out["joined"].append(f"{net} at ({sx:g}, {sy:g}){' small via' if size[0] else ''}")
        say(out["joined"][-1])
    self._geom = None
    return out


def _sup_name(net: str) -> bool:
    from .rules import _SUPPLY
    return bool(_SUPPLY.match(net) or _SUPPLY.match(net.lstrip("/")))


def _partner(net: str, nets) -> str | None:
    """The other line of a differential pair (DP / DN, D+ / D-, X_P / X_N), when the board has it."""
    for a, c in (("DP", "DN"), ("D+", "D-"), ("_P", "_N"), ("P", "N")):
        for x, y in ((a, c), (c, a)):
            if net.endswith(x) and net[: -len(x)] + y in nets:
                return net[: -len(x)] + y
    return None


# the tries board.untangle() makes round one open end, the least disturbance first: (radius mm, what may come up
# besides signals within the radius: "supplies" (their copper there too), "pairs" (a differential pair in reach, whole,
# laid again coupled), "net" (the open net whole: a piece left dangling elsewhere comes up too); the escape laid for
# the open pin or None)
UNTANGLE_TIERS = (
    (0.0, "", None),      # nothing taken up: the open net routed alone, at most 2 vias a connection (Ember's C_CC1, which design() ran out of budget for)
    (1.0, "", None),
    (1.5, "supplies", None),
    (1.5, "supplies net", None),
    (1.5, "supplies pairs", None),
    (1.5, "supplies net", "via 0.6 clear small"),
    (1.5, "supplies net", "via 1.1 clear small"),
    (2.5, "supplies pairs net", None),
    (2.5, "supplies net", "via 0.8 clear small"),
    (2.0, "move pair", None),      # a pin a differential pair boxes in: the pair moved aside as one unit (board.move_pair)
)


def _open_ends(self) -> list:
    """Every open connection as the rules check reports it: (net, x, y, refs)."""
    out = []
    for v in self._call("run_checks").get("violations", []):
        if v.get("code") != "unconnected_items":
            continue
        m = re.search(r"net '((?:[^'\\]|\\.)*)'", v.get("message", ""))
        if m and v.get("x") is not None:
            out.append((m.group(1), float(v["x"]), float(v["y"]), list(v.get("refs") or [])))
    return out


def _untangle(self, nets: list | None = None, refs: list | None = None, budget_s: float = 600, time_s: float = 8, tiers=None,
              sideways: int = 0, follow: int = 2, keep_rules: bool = True, layers: list | None = None, ripup: str | None = None, protect=(), log=None) -> dict:
    """Close the connections a finished board still leaves open by laying the copper round each open end again,
    locally: a try takes up only the copper within a few mm of the open end and routes only the nets it took up (and
    the open one, first), so it costs seconds, not a whole-board route (Ember: 15 to 40 s a try against 100 s).

    For each open connection (the rules check's spot; refs= or nets= narrow it), the tries in UNTANGLE_TIERS, the least
    disturbance first, each at the spot and then at the net's other pins nearby before the next tier: the net routed
    alone with nothing taken up (max_vias=2, ripup="ladder"); the signal copper within 1 mm; within 1.5 mm with the supplies' escapes too (a supply's stub
    and via between two signal pins is what boxes them in on a 0.4 mm QFN: Cyberboard's SWDIO between +3.3V and the
    USB pair); the same with a differential pair in reach taken up whole and laid again coupled; the open pin's own
    escape to a via 0.6 or 1.1 mm out, clearing what is in the way (board.escape "via D clear"); then 2.5 mm; last,
    where a differential pair runs within 2 mm of the pin, the pair moved aside as one unit (board.move_pair: the pin
    first, the pair laid again coupled, kept only if the pair keeps its vias and skew).  Ground
    copper never comes up.  Each try runs in board.trial() and stays only when fewer connections are open (at the same
    count, fewer rules errors); a net the try opened that was routed before gets one local follow-up, then its loose
    ends joined by a via where one fits (board.mend).  sideways=N (off by default) also keeps up to N tries that leave
    as many open but a set of open nets not seen before: such a try trades one open net for another (an Ember run lost
    BUZZER's via that way).  Rules errors are counted (a DRC, ~10 s) only for a
    try that is not already worse.  It loops until a pass keeps nothing or budget_s is spent.

    protect=[nets] are never taken up (board.cross keeps the nets it just laid along their paths that way).
    tiers=[(radius, "" | "supplies" | "pairs", escape or None), ...] replaces the default tries.  time_s is the
    router's budget per try (work done, not the clock).  Returns {"before", "after", "tried": [one line per try],
    "kept": [...]}; call board.fix_corners() and board.finish() after it, as after any routing."""
    import time as _t
    t0 = _t.time()
    tiers = list(tiers or UNTANGLE_TIERS)
    say = log or (lambda s: None)
    all_nets = set(self.nets())
    want_nets = {self._net(n) for n in nets} if nets else None

    def count():
        with contextlib.suppress(HarnessError):
            self.fill()
        return int(self.info().get("unrouted_connections") or 0)

    def errors():
        by = (self.check(limit=0, refill=False) or {}).get("by_kind") or {}
        return sum(v for k, v in by.items() if k != "unconnected_items")

    def ends_of(net, x, y, rs):
        """The open end the check names, then the net's other pads on the parts it names within 4 mm (a connection
        between two pins of one chip is open at both): [(x, y, pin or None)], the spot first."""
        pads = []
        for r in rs:
            with contextlib.suppress(HarnessError):
                pads += [(math.hypot(q["x"] - x, q["y"] - y), q["x"], q["y"], f"{r}.{q['number']}") for q in self.pads(r) if q.get("net") == net]
        pads.sort()
        out = [(x, y, pads[0][3] if pads and pads[0][0] < 0.5 else None)]
        out += [(px, py, pin) for d, px, py, pin in pads if 0.5 <= d <= 4.0][:2]
        return out

    def lay_round(net, x, y, pin, radius, extra, esc, protect=()):
        """One local try: take up the copper round (x, y) (what `extra` allows), lay `esc` for the pin, route the nets
        taken up with `net` first.  Returns (nets routed, nets taken up whole, ids removed)."""
        taken, whole, ids = {net}, set(), []
        if radius <= 0:      # the net alone, nothing else moved
            with contextlib.suppress(HarnessError):
                self.route(nets=[net], fill=False, keep_rules=keep_rules, layers=layers, ground_vias=False, time_s=time_s, ripup="ladder", max_vias=2)
            return taken, whole, ids
        for it in self.whats_at((x, y), radius=radius):
            n = it.get("net")
            if it["kind"] not in ("segment", "arc", "via") or not n or _GROUNDISH.match(n) or n in protect:
                continue
            if _PAIR.search(n):
                if "pairs" in extra:
                    whole.add(n)
                    if _partner(n, all_nets):
                        whole.add(_partner(n, all_nets))
                continue
            if _kept_net(n) and not ("supplies" in extra and _sup_name(n)):
                continue
            ids.append(it["id"]); taken.add(n)
        for i in ids:
            with contextlib.suppress(HarnessError):
                self._edit({"op": "remove", "id": i})
        self.flush()
        if "net" in extra and not _kept_net(net):
            whole.add(net)
        if whole:
            self.unroute(*sorted(whole), keep=())
            taken |= whole
        if esc and pin:
            with contextlib.suppress(HarnessError):
                taken |= set(_escape(self, {pin: esc}).get("moved") or [])
        with contextlib.suppress(HarnessError):
            self.route(nets=sorted(taken), order=sorted(whole - {net}) + [net], fill=False, keep_rules=keep_rules, layers=layers,
                       ground_vias=False, time_s=time_s, ripup=ripup)
        return taken, whole, ids

    start = best = (count(), errors())
    seen = {frozenset(self.unrouted())}
    tried, kept, done = [], [], set()
    while _t.time() - t0 < budget_s:
        moved = False
        for net, x, y, rs in _open_ends(self):
            if _GROUNDISH.match(net) or (want_nets and net not in want_nets) or (refs and not set(rs) & set(refs)):
                continue
            shape0 = frozenset(self.unrouted())
            # tier by tier over the ends (the least disturbance at every end before more at any): Ember's C_CC1 is
            # closed by a via beside its second pin (U3.7), which used to wait for every try at the first
            ends = ends_of(net, x, y, rs)
            for (radius, extra, esc), (x, y, pin) in [(t, e) for t in tiers for e in ends]:
                if _t.time() - t0 > budget_s:
                    break
                if (esc and not pin) or (radius <= 0 and (x, y) != ends[0][:2]):      # the net alone: once, not at every end
                    continue
                if extra == "move pair" and not (pin and any(it.get("net") and it["net"] != net and _PAIR.search(it["net"]) and _partner(it["net"], all_nets)
                                                             for it in self.whats_at((x, y), radius=radius))):
                    continue
                key = (shape0, net, round(x, 2), round(y, 2), radius, extra, esc)
                if key in done:
                    continue
                done.add(key)
                t1 = _t.time()
                try:
                    with self.trial() as tr:
                        if extra == "move pair":      # the pair within reach comes up whole, the pin goes first, the pair is laid again coupled
                            mp = _move_pair(self, pin, time_s=max(time_s, 15), layers=layers, keep_rules=keep_rules, budget_s=300, log=say)
                            taken, whole, ids = {net}, set(mp["pair"]), []
                        else:
                            taken, whole, ids = lay_round(net, x, y, pin, radius, extra, esc, protect=protect)
                        # what the try left open that was routed before gets one follow-up of its own (its end, 1 mm,
                        # signals and supplies, the net this try freed left alone): a depth-two search, still local
                        for _ in range(follow):
                            fresh = set(self.unrouted()) - shape0
                            if not fresh:
                                break
                            for n2, x2, y2, rs2 in _open_ends(self):
                                if n2 in fresh:
                                    t2, w2, i2 = lay_round(n2, x2, y2, None, 1.0, "supplies", None, protect={net, *protect})
                                    ids += i2; taken |= t2
                                    break
                        fresh = set(self.unrouted()) - shape0
                        if fresh:      # a via of another net the try took up and could not lay again: joined where it fits
                            _mend(self, nets=sorted(fresh))
                        n_open = count()
                        shape = frozenset(self.unrouted())
                        now = (n_open, errors() if n_open <= best[0] else None)
                        better = now[1] is not None and (now[0] < best[0] or (now[0] == best[0] and now[1] < best[1]))
                        side = (not better and sideways > 0 and now[1] is not None and now[0] == best[0] and now[1] <= best[1] + 1 and shape not in seen)
                        tr.keep = better or side
                        line = (f"{net} at ({x:g}, {y:g}){' ' + pin if pin else ''}: {radius:g} mm{' + ' + extra if extra else ''}{', ' + esc if esc else ''}, "
                                f"{len(ids)} items{' + ' + ','.join(sorted(whole)) if whole else ''} up, {len(taken)} nets routed: open {best[0]} -> {now[0]}"
                                f"{' (' + ','.join(sorted(shape)) + ')' if shape and len(shape) <= 4 else ''}"
                                f", errors {best[1]} -> {now[1] if now[1] is not None else '-'}{' (sideways)' if side else ''} ({round(_t.time() - t1)} s)")
                        tried.append(line); say(line)
                except Exception as e:      # noqa: BLE001  a try that fails is taken back by the trial
                    tried.append(f"{net} {radius} {extra} {esc}: failed, taken back ({type(e).__name__}: {str(e)[:120]})")
                    say(tried[-1])
                    continue
                if tr.keep:
                    if side:
                        sideways -= 1
                    kept.append(line); best = (now[0], now[1]); seen.add(shape); moved = True
                    break
            if moved:
                break      # the open list changed: read it again
        if not moved:
            break
    self.project.note(f"board: untangled open ends locally, open connections {start[0]} -> {best[0]}")
    return {"before": start[0], "after": best[0], "tried": tried, "kept": kept}

# ---------------------------------------------------------------- a differential pair moved aside as one unit

def _pair_state(self, nets) -> dict:
    """Per net: {"vias", "mm"} of its copper (tracks and arcs end to end), to judge a pair laid again."""
    names = _net_names(self)
    st = {n: {"vias": 0, "mm": 0.0} for n in nets}
    for it in self._all_items(["segment", "arc", "via"]):
        x = _parse_item(it, names)
        if not x or x["net"] not in st:
            continue
        if x["kind"] == "via":
            st[x["net"]]["vias"] += 1
        else:
            (ax, ay), (bx, by) = x["pts"]
            st[x["net"]]["mm"] += math.hypot(bx - ax, by - ay)
    return st


def _pair_ok(before: dict, after: dict, open_nets) -> str:
    """'' when a pair laid again keeps the person's rules, else why not: both lines routed, the two lines with the
    same number of vias (one each, side by side, where a via cannot be avoided; or each as many as before) and no more
    than before, and the length difference no worse than before by more than 0.5 mm."""
    p, n = list(after)
    if p in open_nets or n in open_nets:
        return "a line of the pair is open"
    if after[p]["vias"] != after[n]["vias"] and (after[p]["vias"], after[n]["vias"]) != (before[p]["vias"], before[n]["vias"]):
        return f"the lines took {after[p]['vias']} and {after[n]['vias']} vias"
    if after[p]["vias"] + after[n]["vias"] > before[p]["vias"] + before[n]["vias"]:
        return f"more vias than before ({before[p]['vias'] + before[n]['vias']} -> {after[p]['vias'] + after[n]['vias']})"
    if abs(after[p]["mm"] - after[n]["mm"]) > abs(before[p]["mm"] - before[n]["mm"]) + 0.5:
        return f"skew {abs(before[p]['mm'] - before[n]['mm']):.2f} -> {abs(after[p]['mm'] - after[n]['mm']):.2f} mm"
    return ""


def _move_pair(self, pin: str, pair: list | None = None, escapes=("via 1.0 clear small", "via 1.3 clear small", "via 0.6 clear small", None),
               radius: float = 1.0, time_s: float = 20, layers: list | None = None, keep_rules: bool = True, budget_s: float = 900, log=None) -> dict:
    """Free a pin that a protected differential pair boxes in (Cyberboard's SWDIO at U4.54 beside /DP), by moving the pair
    aside as one unit, keep-best.  Each try (in board.trial()): both lines of the pair come up whole, with the signal
    copper within `radius` mm of the pin and the pin's own net; the pin's escape is laid (`escapes`, one try each, as
    board.escape takes them; None lets the router leave the pad) and its net routed first; then the pair is laid again
    as one coupled run, with no via first and then with as many vias per line as it had (the router puts a via pair
    side by side), and last whatever else came up.  A try stays only when fewer connections are open (at the same
    count, fewer rules errors) and the pair keeps the person's rules: both lines routed, the same number of vias on
    each (or exactly the counts it had) and no more than before, the length difference no worse than before by more than 0.5 mm.  pair=["/DP", "/DN"]
    names it; by default the pair nearest the pin.  Returns {"before", "after", "pair", "tried", "kept"}."""
    import time as _t
    t0 = _t.time()
    say = log or (lambda s: None)
    pad = self.pad(pin)
    net = pad["net"]
    at = (float(pad["x"]), float(pad["y"]))
    all_nets = set(self.nets())
    if pair is None:
        for it in self.whats_at(at, radius=2.0):
            n_ = it.get("net") or ""
            if it["kind"] in ("segment", "arc", "via", "pad") and n_ != net and _PAIR.search(n_) and _partner(n_, all_nets):
                pair = [n_, _partner(n_, all_nets)]
                break
    if not pair:
        raise HarnessError(f"move_pair: no differential pair within 2 mm of {pin}")
    pair = [self._net(n) for n in pair]
    before = _pair_state(self, pair)
    start = best = _standing(self)
    tried, kept = [], []
    vias0 = max(before[pair[0]]["vias"], before[pair[1]]["vias"])
    for esc in escapes:
        for pv in sorted({0, vias0}):
            if _t.time() - t0 > budget_s:
                tried.append("budget spent")
                break
            t1 = _t.time()
            with self.trial() as tr:
                taken = {net}
                for it in self.whats_at(at, radius=radius):
                    n_ = it.get("net")
                    if it["kind"] in ("segment", "arc", "via") and n_ and n_ not in pair and not _kept_net(n_):
                        with contextlib.suppress(HarnessError):
                            self._edit({"op": "remove", "id": it["id"]})
                        taken.add(n_)
                self.flush()
                self.unroute(*pair, keep=())
                if not _kept_net(net):
                    self.unroute(net, keep=())
                why = ""
                if esc:
                    with contextlib.suppress(HarnessError):
                        e_ = _escape(self, {pin: esc})
                        taken |= set(e_.get("moved") or [])
                        if e_.get("skipped"):
                            why = f" (escape skipped: {e_['skipped'].get(pin, '')[:60]})"
                kw = dict(fill=False, keep_rules=keep_rules, layers=layers, ground_vias=False, time_s=time_s)
                with contextlib.suppress(HarnessError):
                    self.route(nets=[net], ripup="ladder", **kw)
                with contextlib.suppress(HarnessError):
                    self.route(nets=pair, net_options={n: {"max_vias": pv} for n in pair}, **kw)
                rest = sorted((taken - {net}) & set(self.unrouted()))
                if rest:
                    with contextlib.suppress(HarnessError):
                        self.route(nets=rest, ripup="ladder", **kw)
                fresh = set(self.unrouted()) - set(pair) - {net}
                if fresh:
                    with contextlib.suppress(HarnessError):
                        _mend(self, nets=sorted(fresh))
                now = _standing(self)
                after = _pair_state(self, pair)
                bad = _pair_ok(before, after, set(self.unrouted()))
                tr.keep = not bad and (now[0] < best[0] or (now[0] == best[0] and now[1] < best[1]))
                line = (f"{pin} {esc or 'router escape'}, pair with at most {pv} via{'s' if pv != 1 else ''} a line: open {best[0]} -> {now[0]}, errors {best[1]} -> {now[1]}"
                        f", pair vias {before[pair[0]]['vias']}+{before[pair[1]]['vias']} -> {after[pair[0]]['vias']}+{after[pair[1]]['vias']}"
                        f"{'; ' + bad if bad else ''}{why} ({round(_t.time() - t1)} s)")
                tried.append(line)
                say(line)
            if tr.keep:
                kept.append(line)
                best = now
                break
        if kept:
            break
    self._geom = None
    self.project.note(f"board: moved the pair {'/'.join(pair)} aside for {pin}, open connections {start[0]} -> {best[0]}")
    return {"before": start[0], "after": best[0], "pair": pair, "tried": tried, "kept": kept}


def _run_paths(pads: list, items: list, layers: list, widths: bool = False) -> list:
    """The pad-to-pad runs of one net's copper: pads [(name, x, y, [layers])], items parsed by _parse_item; returns
    [(pad a, pad b, [[x, y, layer], ...])], each run along the copper from a pad to the next pad it reaches without
    passing another, a via between two points on different layers."""
    pts: list = []      # merged points (x, y)

    def pid(x, y):
        for i, (px, py) in enumerate(pts):
            if abs(px - x) < 0.03 and abs(py - y) < 0.03:
                return i
        pts.append((x, y))
        return len(pts) - 1

    segs = [(x["layer"], pid(*x["pts"][0]), pid(*x["pts"][1])) for x in items if x["kind"] == "segment"]
    wseg = [x.get("width") or 0.2 for x in items if x["kind"] == "segment"]      # each track's own width (a neck beside a pad differs from its neighbours)
    vias = {pid(*x["pts"][0]) for x in items if x["kind"] == "via"}
    changed = True
    while changed:      # a track ending part way along another (or a via on it): split the other there
        changed = False
        for k, (lay, a, c) in enumerate(segs):
            ends = {i for s in segs if s[0] == lay for i in s[1:]} | vias
            hit = next((i for i in ends if i not in (a, c) and _seg_dist(pts[i], pts[a], pts[c]) < 0.012), None)
            if hit is not None:
                segs[k:k + 1] = [(lay, a, hit), (lay, hit, c)]
                wseg[k:k + 1] = [wseg[k], wseg[k]]
                changed = True
                break
    wid = {}
    for (lay, a, c), w in zip(segs, wseg):
        wid[(lay, frozenset((a, c)))] = w
    adj: dict = {}

    def link(u, v, w):
        adj.setdefault(u, []).append((v, w))
        adj.setdefault(v, []).append((u, w))
    for lay, a, c in segs:
        link((a, lay), (c, lay), math.dist(pts[a], pts[c]))
    for v in vias:
        for la in layers:
            for lb in layers:
                if la < lb:
                    link((v, la), (v, lb), 0.3)
    ends = {}
    for (lay, a, c), w in zip(segs, wseg):
        for i in (a, c):
            ends[(i, lay)] = min(w, ends.get((i, lay), w))
    keys = list(ends) if len(ends) <= 2500 else []      # (a pour net's thousands of ends: skipped, too slow)
    for k1, (i, lay) in enumerate(keys):      # two track ends on one layer whose copper overlaps (closer than half a width) join
        for (j, lay2) in keys[k1 + 1:]:
            if lay2 == lay and i != j and math.dist(pts[i], pts[j]) <= min(ends[(i, lay)], ends[(j, lay2)]) / 2 + 0.01:
                link((i, lay), (j, lay), math.dist(pts[i], pts[j]))
    for x in items:      # a track that ends inside a via's copper but off its centre is joined to it
        if x["kind"] != "via":
            continue
        v = pid(*x["pts"][0])
        for lay, a, c in segs:
            for i in (a, c):
                if i != v and math.dist(pts[i], pts[v]) <= float(x.get("size") or 0.45) / 2:
                    link((i, lay), (v, lay), math.dist(pts[i], pts[v]))
    pad_at: dict = {}
    for name, x, y, pls, reach in pads:
        node = ("pad", name)
        pad_at[node] = (x, y, pls[0])
        for (i, lay) in list(adj):
            if isinstance(i, int) and lay in pls and math.dist(pts[i], (x, y)) <= reach:
                link(node, (i, lay), math.dist(pts[i], (x, y)))
    import heapq
    runs, seen = [], set()
    for start in pad_at:
        dist, prev, heap = {start: 0.0}, {}, [(0.0, 0, start)]
        tick = 0
        while heap:
            d, _, u = heapq.heappop(heap)
            if d > dist.get(u, 1e18):
                continue
            if u != start and u in pad_at:
                continue      # a run ends at the first pad it reaches
            for v, w in adj.get(u, ()):
                if d + w < dist.get(v, 1e18):
                    dist[v] = d + w
                    prev[v] = u
                    tick += 1
                    heapq.heappush(heap, (d + w, tick, v))
        for end in pad_at:
            if end == start or end not in dist or frozenset((start, end)) in seen:
                continue
            chain, u = [end], end
            while u != start:
                u = prev[u]
                chain.append(u)
            if any(c in pad_at for c in chain[1:-1]):
                continue
            seen.add(frozenset((start, end)))
            chain.reverse()
            out = []
            for k_, node in enumerate(chain):
                x, y, lay = pad_at[node] if node in pad_at else (pts[node[0]][0], pts[node[0]][1], node[1])
                if node in pad_at and out:
                    lay = out[-1][2]
                if node in pad_at and len(chain) > 1 and not out:
                    nxt = chain[1]
                    lay = nxt[1] if nxt not in pad_at else lay
                q = [round(x, 4), round(y, 4), lay]
                if widths and k_ + 1 < len(chain):      # the width of the track leaving the point
                    nxt = chain[k_ + 1]
                    if nxt in pad_at and node not in pad_at:      # the last track, into a pad
                        px_, py_ = pad_at[nxt][0], pad_at[nxt][1]
                        near_ = sorted((_seg_dist((px_, py_), pts[min(e_)], pts[max(e_)]), w_) for (l_, e_), w_ in wid.items()
                                       if l_ == lay and node[0] in e_ and len(e_) == 2)
                        if near_ and near_[0][0] < 0.3:
                            q.append(near_[0][1])
                    elif nxt not in pad_at and nxt[1] == lay:
                        here = node[0] if node not in pad_at else None
                        w = wid.get((lay, frozenset((here, nxt[0])))) if here is not None else None
                        if w is None:      # from a pad: the track that leaves the pad toward the next point
                            near_ = sorted((_seg_dist((x, y), pts[min(e_)], pts[max(e_)]), w_) for (l_, e_), w_ in wid.items()
                                           if l_ == lay and nxt[0] in e_ and len(e_) == 2)
                            w = near_[0][1] if near_ and near_[0][0] < 0.3 else 0.2
                        q.append(w)
                if not out or q[:3] != out[-1][:3]:
                    out.append(q)
                elif len(q) > 3 and len(out[-1]) == 3:      # a track starting on the pad's own point: its width goes on the pad
                    out[-1] = q
            runs.append((start[1], end[1], out))
    return runs


def _clip_run(pts: list, near) -> list:
    """A path cut where it first leaves the circle near=(x, y, r), the cut point on the leg that crosses it."""
    cx, cy, r = (float(v) for v in near)
    out = []
    for i, q in enumerate(pts):
        if math.hypot(q[0] - cx, q[1] - cy) <= r:
            out.append(list(q))
            continue
        if out and out[-1][2] == q[2]:
            p = out[-1]
            lo, hi = 0.0, 1.0
            for _ in range(30):
                m = (lo + hi) / 2
                if math.hypot(p[0] + (q[0] - p[0]) * m - cx, p[1] + (q[1] - p[1]) * m - cy) <= r:
                    lo = m
                else:
                    hi = m
            out.append([round(p[0] + (q[0] - p[0]) * lo, 4), round(p[1] + (q[1] - p[1]) * lo, 4)] + list(q[2:3]))
        break
    return out


def _paths_of(self, nets, refs: list | None = None, near=None, widths: bool = False) -> dict:
    """A net's copper as written paths, the way board.cross() and board.route(plan={"paths"}) take them: {net: [path,
    ...]}, one path per pad-to-pad run of copper ([[x, y, layer], ...], two points on different layers being a via).
    refs=["U9"] keeps only the runs with an end on those parts.  Read a board you trust (an earlier revision, a person's
    routing of the same chip) to hand its paths to board.cross(); or read a net here, edit the points, and lay it again.
    near=(x, y, r) cuts each run where it first leaves r mm of (x, y) from its pin end (`refs` part's pin, else the
    run's first pad): the fan-out piece, for board.cross(draw=...).  widths=True adds each track's width as a 4th
    value of the point it leaves."""
    names = _net_names(self)
    lays = [c if isinstance(c, str) else c.get("name") for c in (self.info().get("copper_layers") or ["F.Cu", "B.Cu"])]
    want = [self._net(n) for n in ([nets] if isinstance(nets, str) else nets)]
    items: dict = {n: [] for n in want}
    for it in self._all_items(["segment", "arc", "via"]):
        x = _parse_item(it, names)
        if x and x["net"] in items:
            items[x["net"]].append(x)
    sizes = {}
    out = {}
    for n in want:
        pads = []
        for q in self.trace(n).get("pads") or []:
            ref = q["pad"].split(".")[0]
            if ref not in sizes:
                with contextlib.suppress(HarnessError):
                    sizes.update({f"{ref}.{p['number']}": p.get("size") or [0.5, 0.5] for p in self.pads(ref)})
            sz = sizes.get(q["pad"]) or [0.5, 0.5]
            pls = ["F.Cu"] if q.get("side") == "front" else ["B.Cu"] if q.get("side") == "back" else list(lays)
            pads.append((q["pad"], float(q["x"]), float(q["y"]), pls, max(sz) / 2 + 0.01))
        runs = [r for r in _run_paths(pads, items[n], lays, widths=widths) if not refs or any(e.split(".")[0] in refs for e in r[:2])]
        got = []
        for a, c, pts in runs:
            if refs and a.split(".")[0] not in refs:
                pts = pts[::-1]
                if widths:      # a reversed run: each width moves to the point the track now leaves
                    ws = [q[3] if len(q) > 3 else None for q in pts[1:]] + [None]
                    pts = [q[:3] + ([w] if w else []) for q, w in zip(pts, ws)]
            if near:
                pts = _clip_run(pts, near)
            if pts and pts not in got:
                got.append(pts)
        if got:
            out[n] = got
    return out


def _pin_normal(self, pin: str, pad: dict) -> tuple:
    """The way a chip's pin faces out (its side's normal), or from the part's centre to the pin for any other part."""
    ref = pin.split(".")[0]
    part = next((p for p in self.geometry()["parts"] if p["ref"] == ref), None)
    if part:
        fr = _chip_frame(part)
        if fr:
            c, normals, rows, _ = fr
            for k, row in rows.items():
                if any(abs(q[1] - pad["x"]) < 1e-3 and abs(q[2] - pad["y"]) < 1e-3 for q in row):
                    return normals[k]
        dx, dy = pad["x"] - float(part["x"]), pad["y"] - float(part["y"])
        d = math.hypot(dx, dy)
        if d > 1e-6:
            return dx / d, dy / d
    return 1.0, 0.0


def _nudge(self, pin: str, depths=(0.15, 0.3, 0.45, 0.6, 0.8, 1.0), tries: int = 8, time_s: float = 20, layers: list | None = None,
           keep_rules: bool = True, max_vias: int = 2, follow_s: float = 0, neighbours: bool = False, log=None) -> dict:
    """Make room for an open pin's escape via by moving the vias in its way, keep-best (each try in board.trial()):
    the way the AI-routed Ember frees SWCLK at U9.56, whose via spot a +3.3V via 0.4 mm off takes (the supply's via
    moved 0.4 mm aside, its stub and plane track dragged with it, then SWCLK's via laid where it was), or by taking
    up whatever is in the via's way, a supply's stub and via included, and laying it again after the pin.

    The spots tried are on the pin's stub straight out and on 45-degree legs either way, `depths` mm past the pad
    (the smallest via the rules allow).  At each spot board.fits() names what blocks it: each via in the way (any net
    but ground; a supply's too) is moved to the nearest spot round it (up to 0.65 mm) that clears the pin's via and
    keeps every rule, farther ones in turn until the pin's via and stub fit, its tracks dragged along (board.move_via), and each signal track in the way comes up; a spot that a pad,
    ground, a pair or a crystal or antenna line blocks is passed over; a supply track not tied to a moved via ends
    that way.  The second way at each spot: every track and via in its way comes up, supplies included.  Then the pin's stub and via
    are laid, its net routed (at most `max_vias` a connection, the escape's counted) and what came up laid again.
    follow_s=N (off by default) gives what came up and stays open N seconds of board.untangle that never takes up
    the pin's net, when the pin's net was laid; neighbours=True first writes each of them a fan-out of its own (as
    board.cross(neighbours=True)).  A try stays only when fewer connections are open (at the same count, fewer rules errors; square corners and
    loose ends, which the clean-up takes away, not counted) and adds no clearance error, the least moved first,
    at most `tries` tries.  Returns {"before", "after", "tried", "kept"}."""
    import time as _t
    say = log or (lambda s: None)
    pad = self.pad(pin)
    net = pad["net"]
    if _kept_net(net):
        raise HarnessError(f"nudge: {pin} is not a signal pin")
    nx, ny = _pin_normal(self, pin, pad)
    half = max(pad.get("size") or [0.5, 0.5]) / 2
    tip = (pad["x"] + nx * half, pad["y"] + ny * half)
    small = _small_via(self)
    vd, vdr = small if small else (None, None)
    rules = (self.project.transport.call("get_board_info", {}).get("design_rules") or {})
    nc = (rules.get("net_classes") or {}).get("Default") or {}
    clr = float(nc.get("clearance") or 0.15)
    my_r = (vd or float(nc.get("via_diameter") or 0.6)) / 2
    thin = float(rules.get("min_track_width") or 0) <= 0.1 + 1e-9      # a 0.1 mm stub where the rules allow one
    rot = lambda v, a: (v[0] * math.cos(a) - v[1] * math.sin(a), v[0] * math.sin(a) + v[1] * math.cos(a))      # noqa: E731
    plans = []
    for d in depths:
        for a, side in [(0.0, sd) for sd in (0.0, -0.06, 0.06, -0.12, 0.12)] + [(math.pi / 4, 0.0), (-math.pi / 4, 0.0)]:
            u = rot((nx, ny), a)
            first = (tip[0] + nx * 0.1, tip[1] + ny * 0.1)
            # straight out (or a little aside, the stub bent past the pad tip), or on a 45-degree leg
            s = (round(first[0] + u[0] * d, 4), round(first[1] + u[1] * d, 4)) if a else (round(tip[0] + nx * d - ny * side, 4), round(tip[1] + ny * d + nx * side, 4))
            to = [list(first), list(s)] if a else [list(s)]
            f = self.fits(net, via=s, size=vd, drill=vdr)
            if f.get("fits"):
                plans.append((0.0, s, to, [], []))
                continue
            blk = f.get("blocked_by") or []
            vias = [x for x in blk if x["kind"] == "via"]
            if any(x["kind"] == "pad" for x in blk) or any(_GROUNDISH.match(x.get("net") or "") or _PAIR.search(x.get("net") or "") or _NO_FAN.search(x.get("net") or "") for x in blk):
                continue
            # the other way: everything in the spot's way comes up (a supply's stub and via too) and is laid again after the pin
            plans.append((2.0 + 0.5 * len(blk), s, to, [], [(x["id"], x["net"]) for x in blk]))
            moves, cost, ok = [], 0.0, True
            for v in vias:
                it = next((i for i in self.whats_at(s, radius=1.2) if i.get("id") == v["id"]), None)
                if not it or not it.get("at"):
                    ok = False
                    break
                vx, vy = it["at"]
                need = my_r + float(it.get("size") or 0.45) / 2 + clr + 0.01
                # the nearest spots round the via, clear of the pin's via by `need`, where it keeps every rule (the
                # AI-routed Ember's +3.3V via stands 0.4 mm east of where the router put it, beside SWCLK's)
                ring = sorted({(round(vx + r * math.cos(k * math.pi / 8), 4), round(vy + r * math.sin(k * math.pi / 8), 4))
                               for r in (0.1, 0.2, 0.3, 0.4, 0.5, 0.65) for k in range(16)}, key=lambda q: math.hypot(q[0] - vx, q[1] - vy))
                # the via's own tracks, dragged with it: each must keep the rules from its far end to the new spot
                legs = []
                for sg in self.whats_at((vx, vy), radius=0.05):
                    if sg["kind"] == "segment" and sg.get("net") == v["net"]:
                        e0, e1 = sg.get("start"), sg.get("end")
                        far = e1 if e0 and math.hypot(e0[0] - vx, e0[1] - vy) < 0.01 else e0 if e1 and math.hypot(e1[0] - vx, e1[1] - vy) < 0.01 else None
                        if far:
                            legs.append((tuple(far), sg["layer"], sg.get("width")))
                # a spot that one signal net blocks is taken too: that net comes up whole and is laid again after
                # (Ember's +3.3V via can only move where SWDIO's via stands)
                cands = []
                for cand in ring:
                    if math.hypot(cand[0] - s[0], cand[1] - s[1]) < need:
                        continue
                    who = set()
                    for fx in [self.fits(v["net"], via=cand, size=it.get("size"))] + [self.fits(v["net"], track=[far, cand], layer=lay, width=w) for far, lay, w in legs]:
                        for x in fx.get("blocked_by") or []:
                            who.add("" if x["kind"] == "pad" else x.get("net") or "")
                    if len(who) > 1 or any(_kept_net(w_) or w_ == net for w_ in who):
                        continue
                    cands.append((len(who), math.hypot(cand[0] - vx, cand[1] - vy), cand, sorted(who)))
                cands = [(c_[2], c_[3]) for c_ in sorted(cands)[:5]]
                if not cands:
                    ok = False
                    break
                moves.append((v["id"], v["net"], (vx, vy), cands))
                cost += math.hypot(cands[0][0][0] - vx, cands[0][0][1] - vy) + 0.5 * len(cands[0][1])
            if not ok:
                continue
            moved_at = [m[2] for m in moves]
            lift = []
            for x in blk:
                if x["kind"] != "segment":
                    continue
                seg = next((i for i in self.whats_at(s, radius=1.5) if i.get("id") == x["id"]), None)
                tied = seg and any(e and math.hypot(e[0] - m[0], e[1] - m[1]) < 0.01 for m in moved_at for e in (seg.get("start"), seg.get("end")))
                if tied:
                    continue
                if _kept_net(x.get("net") or ""):
                    ok = False
                    break
                lift.append((x["id"], x["net"]))
            if ok and not moves:
                continue      # nothing moved: the lift-all plan above is the same try
            if ok:
                plans.append((cost + 0.5 * len(lift), s, to, moves, lift))
    plans.sort(key=lambda p: p[0])
    start = best = _standing_hard(self)
    tried, kept = [], []
    seen = set()
    for cost, s, to, moves, lift in plans:
        if len(tried) >= tries or best[0] == 0:
            break
        key = (tuple(m[0] for m in moves), tuple(m[3][0][0] for m in moves), tuple(i for i, _ in lift), s)
        if key in seen:
            continue
        seen.add(key)
        t1 = _t.time()
        with self.trial() as tr:
            for i, _n in lift:
                with contextlib.suppress(HarnessError):
                    self._edit({"op": "remove", "id": i})
            self.flush()
            self.unroute(net, keep=())
            at = {}      # each moved via: where it stands now; moved to its next spot until the pin's via and stub fit
            whole = set()      # signal nets taken up whole to make room for a moved via
            for k in range(5):
                for vid, vn, old, cands in moves:
                    if k >= len(cands):
                        continue
                    for n_ in cands[k][1]:
                        if n_ not in whole:
                            self.unroute(n_, keep=())
                            whole.add(n_)
                    cur = at.get(vid, old)
                    via_now = next((i for i in self.whats_at(cur, radius=0.02) if i["kind"] == "via" and i.get("net") == vn), None)
                    if via_now:
                        with contextlib.suppress(HarnessError):
                            self.move_via(via_now["id"], cands[k][0])
                            at[vid] = cands[k][0]
                if not moves:
                    break
                with contextlib.suppress(HarnessError):
                    if self.fits(net, via=s, size=vd, drill=vdr).get("fits") and self.fits(net, track=[pin, tuple(to[0])], layer=pad.get("layer") or "F.Cu", width=0.1 if thin else None).get("fits"):
                        break
            e_ = {}
            with contextlib.suppress(HarnessError):
                e_ = _escape(self, {pin: {"to": to, "via": True, "thin": thin, "small": True}})
            kw = dict(fill=False, keep_rules=keep_rules, layers=layers, ground_vias=False, time_s=time_s, ripup="ladder")
            with contextlib.suppress(HarnessError):
                self.route(nets=[net], max_vias=max(0, max_vias - 1), **kw)
            rest = sorted(({n for _, n in lift} | {n for _, n, _, _ in moves} | whole) & set(self.unrouted()))
            if rest:
                with contextlib.suppress(HarnessError):
                    self.route(nets=rest, max_vias=max_vias, **kw)
            fresh = sorted(set(self.unrouted()) & ({n for _, n in lift} | {n for _, n, _, _ in moves} | whole))
            if fresh and neighbours and net not in self.unrouted():      # each a fan-out of its own, as board.cross(neighbours=True)
                _replan_neighbours(self, fresh, layers=layers, keep_rules=keep_rules, time_s=time_s, max_vias=max_vias, log=say)
                fresh = sorted(set(self.unrouted()) & set(fresh))
            if fresh and follow_s > 0 and net not in self.unrouted():      # what made room is laid again locally (board.untangle), the pin's net kept
                with contextlib.suppress(HarnessError):
                    _untangle(self, nets=fresh, budget_s=follow_s, layers=layers, keep_rules=keep_rules, protect=(net,))
            now = _standing_hard(self)
            tr.keep = (now[0] < best[0] and now[1] <= best[1]) or (now[0] == best[0] and now[1] < best[1])
            line = (f"{pin} via at ({s[0]:g}, {s[1]:g}): " + (", ".join(f"{n} via moved {math.hypot(at[i_][0] - a_[0], at[i_][1] - a_[1]):.2f} mm" for i_, n, a_, _c in moves if i_ in at) or "nothing moved")
                    + (f", {', '.join(sorted({n for _, n in lift} | whole))} taken up" if lift or whole else "") + (f", escape skipped ({str(list(e_['skipped'].values())[0])[:60]})" if (e_.get("skipped") or {}) else "")
                    + f": open {best[0]} -> {now[0]}" + (f" ({', '.join(sorted(self.unrouted()))})" if 0 < now[0] <= 8 else "")
                    + f", errors {best[1]} -> {now[1]} ({round(_t.time() - t1)} s)")
            tried.append(line)
            say(line)
        if tr.keep:
            kept.append(line)
            best = now
            break
    self._geom = None
    self.project.note(f"board: nudged the vias round {pin}, open connections {start[0]} -> {best[0]}")
    return {"before": start[0], "after": best[0], "tried": tried, "kept": kept}


def _seg_hits(x: dict, a, c, reach: float) -> bool:
    """A parsed item (segment or via) comes within `reach` mm of the line a-c."""
    if x["kind"] == "via":
        return _seg_dist(x["pts"][0], a, c) <= reach + x.get("size", 0.5) / 2
    d = 0.0 if _cross(x["pts"][0], x["pts"][1], a, c) else _segs_dist(x["pts"][0], x["pts"][1], a, c)
    return d <= reach + x.get("width", 0.2) / 2


def _claim(self, path: list, width: float = 0.2, keep=(), protect=(), via: float = 0.45) -> tuple:
    """Take up the copper of other nets that lies in a written path's way: tracks on the path's layer and vias within
    a track's room of each leg, and everything within a via's room (`via` mm) of each point where the path changes
    layer (never ground, supplies, pairs, crystal or antenna lines, nor `protect`).  Returns (ids removed, their nets)."""
    rules = (self.project.transport.call("get_board_info", {}).get("design_rules") or {})
    nc = (rules.get("net_classes") or {}).get("Default") or {}
    clr = float(nc.get("clearance") or 0.15)
    reach = width / 2 + clr
    names = _net_names(self)
    xs = [float(q[0]) for q in path]
    ys = [float(q[1]) for q in path]
    near = {"x": (min(xs) + max(xs)) / 2, "y": (min(ys) + max(ys)) / 2, "radius": math.hypot(max(xs) - min(xs), max(ys) - min(ys)) / 2 + 1.0}
    items = [x for x in (_parse_item(it, names) for it in self._all_items(["segment", "arc", "via"], near=near)) if x]
    ids, nets = [], set()
    turns = [(float(q1[0]), float(q1[1])) for q0, q1 in zip(path, path[1:]) if (str(q0[2]) if len(q0) > 2 else "F.Cu") != (str(q1[2]) if len(q1) > 2 else "F.Cu")]
    for x in items:
        n = x["net"]
        if not n or n in keep or n in protect or _kept_net(n):
            continue
        if any(_seg_hits(x, t_, t_, via / 2 + clr) for t_ in turns):
            ids.append(x["id"]); nets.add(n)
            continue
        for q0, q1 in zip(path, path[1:]):
            lay = str(q0[2]) if len(q0) > 2 else "F.Cu"
            if x["kind"] != "via" and x["layer"] != lay:
                continue
            if _seg_hits(x, (float(q0[0]), float(q0[1])), (float(q1[0]), float(q1[1])), reach):
                ids.append(x["id"]); nets.add(n)
                break
    for i in ids:
        with contextlib.suppress(HarnessError):
            self._edit({"op": "remove", "id": i})
    self.flush()
    self._geom = None
    return ids, nets


def _path_lists(pts) -> list:
    """One net's written path(s) as a list of paths: a bare path [[x, y, layer], ...] or a list of them (one per
    connection, as board.paths_of() gives them)."""
    if pts and isinstance(pts[0], (list, tuple)) and pts[0] and isinstance(pts[0][0], (list, tuple)):
        return [[list(q) for q in path] for path in pts]
    return [[list(q) for q in pts]]


def _lay(q) -> str:
    return str(q[2]) if len(q) > 2 else "F.Cu"


def _clear_blockers(self, got: dict, keep=()) -> set:
    """Take up what board.fits named as blocking a piece (blocked_by), but never pads, zones, differential pairs,
    crystal or antenna lines, nor `keep`; supplies and ground do come up (their stub and via: a chip's supply escape is
    the usual blocker of a signal's).  Returns the nets taken up, or None when a blocker may not move."""
    ids, nets = [], set()
    for x in got.get("blocked_by") or []:
        n = x.get("net") or ""
        if x.get("kind") not in ("segment", "arc", "via") or n in keep or bool(_PAIR.search(n)) or bool(_NO_FAN.search(n)):
            return None
        ids.append(x["id"]); nets.add(n)
    for i in ids:
        with contextlib.suppress(HarnessError):
            self._edit({"op": "remove", "id": i})
    if ids:
        self.flush()
        self._geom = None
    return nets


def _draw_path(self, net: str, pts: list, width: float | None = None, clear: bool = False, keep=(), cleared: set | None = None) -> str:
    """Draw a net's copper exactly along written points ([x, y, layer(, width)], two points on different layers put a
    via at the second: the net class's via, else the rules' smallest).  Each piece is checked with board.fits first
    and a piece that does not fit is left out; returns '' or what did not fit.  clear=True first takes up the
    tracks and vias board.fits names in a piece's way (signals, supplies and ground, never pairs, crystal or antenna
    lines nor `keep`), adding their nets to `cleared`, so the caller lays them again."""
    small = _small_via(self)
    bad = []

    def fit(**kw):
        got = {}
        with contextlib.suppress(HarnessError):
            got = self.fits(net, **kw)
        if got.get("fits") or not clear:
            return bool(got.get("fits"))
        ns = _clear_blockers(self, got, keep=tuple(keep) + (net,))
        if not ns:
            return False
        if cleared is not None:
            cleared.update(ns)
        with contextlib.suppress(HarnessError):
            return bool(self.fits(net, **kw).get("fits"))
        return False

    for a, c in zip(pts, pts[1:]):
        p, q = (float(a[0]), float(a[1])), (float(c[0]), float(c[1]))
        if _lay(a) != _lay(c):
            size = False
            for sz in [(None, None)] + ([small] if small else []):
                if fit(via=q, size=sz[0], drill=sz[1]):
                    size = sz
                    break
            if size is False:
                bad.append(f"via at ({q[0]:g}, {q[1]:g})")
                continue
            self.via(net, q, size=size[0], drill=size[1])
            continue
        if math.hypot(q[0] - p[0], q[1] - p[1]) < 1e-4:
            continue
        w = float(a[3]) if len(a) > 3 and a[3] else width
        ok = fit(track=[p, q], layer=_lay(a), width=w)
        if not ok:
            bad.append(f"{_lay(a)} track ({p[0]:g}, {p[1]:g})-({q[0]:g}, {q[1]:g})")
            continue
        self.track(net, [p, q], layer=_lay(a), width=w)
    self.flush()
    self._geom = None
    return "; ".join(bad[:4])


def _replan_neighbours(self, nets: list, layers=None, keep_rules: bool = True, time_s: float = 30, max_vias: int | None = 2, log=None) -> dict:
    """Lay each of `nets` (left open by a crossing that took up its copper) again from a fan-out written for it alone
    on the fine-pitch chip it has a pin on (board.fan_plan(chip, nets=[net], check=True)): its escape (or a fallback
    spot) and its corridor, routed at most `max_vias` a connection with the escape via counted.  Returns {net: "laid" |
    "open" | why not}."""
    say = log or (lambda s: None)
    out = {}
    chips = [p["ref"] for p in self.geometry()["parts"] if _chip_frame(p)]
    for n in nets:
        refs = {q["pad"].split(".")[0] for q in (self.trace(n).get("pads") or [])}
        chip = next((r for r in chips if r in refs), None)
        if not chip or n not in self.unrouted():
            out[n] = "no fine-pitch chip" if not chip else "laid"
            continue
        try:
            self.unroute(n, keep=())      # what the take-up left of it: the fan-out is written from its pin
            fp = _fan_plan(self, chip, nets=[n], layers=layers, check=True)
            esc = _escape(self, fp["escapes"]) if fp["escapes"] else {"skipped": {}}
            for lv in range(max((len(v_) for v_ in fp["fallback"].values()), default=0)):
                again = {pin: fp["fallback"][pin][lv] for pin in esc.get("skipped") or {} if lv < len(fp["fallback"].get(pin) or [])}
                if not again:
                    break
                esc = _escape(self, again)
            kw = dict(fill=False, keep_rules=keep_rules, layers=layers, ground_vias=False, time_s=time_s, ripup="ladder")
            if max_vias is not None:
                kw["max_vias"] = max(0, max_vias - (1 if fp["escapes"] else 0))
            self.route(nets=[n], plan={"paths": fp["paths"]} if fp["paths"] else None, **kw)
            out[n] = "open" if n in self.unrouted() else "laid"
        except HarnessError as e:
            out[n] = str(e)[:80]
        say(f"  neighbour {n} on {chip}: {out[n]}")
    with contextlib.suppress(HarnessError):
        _drop_unused_escapes(self)
    return out


def _cross_path(self, paths: dict | None = None, escapes: dict | None = None, order: list | None = None, ring: float = 0.5, claim: bool = True, time_s: float = 30,
                layers: list | None = None, keep_rules: bool = True, max_vias: int | None = 2, follow_s: float = 180, refan: str | None = None,
                draw: dict | None = None, neighbours: bool = False, supply_reach: float = 0.3, clear: bool = True, judge: str = "open", strict: bool = True, via_mm: float = 3.0, log=None) -> dict:
    """Lay connections along paths you wrote, keep-best: the way the routing AI crosses under a crowded chip on an
    inner or the back layer (Ember's ENC_A under U9 on B.Cu, FAULT_IN and TEMP_ALERT round its corners on In1 / In2).

    paths: {net: [[x, y, layer], ...]} as board.route(plan={"paths"}) takes them, each from the pin's escape via (or
    the pin) to the far end; two points on different layers put a via at the second.  Name the nets whose route
    holds the room you want too (Ember's BUTTON, on B.Cu under U9 where ENC_A goes: a path for it up on In2).
    escapes: {pin: spec} as board.escape takes them ({"to": [x, y], "via": True, "thin": True, "small": True} for the
    stub and via you chose), laid first.  With claim=True the copper of other signal nets in the paths' way (tracks
    on each leg's layer, vias anywhere along it, and round each escape's stub and via) comes up first (never ground,
    supplies, pairs, crystal or antenna lines).  The nets are routed in `order` (default: as given) with the paths
    strict (plan.strict: inside the corridor, `ring` mm round the path, and on its layers, or not at all; the
    ladder's rescue keeps it too) and at most `max_vias` vias a connection, the escape via counted; then the nets
    taken up are laid again (ripup="ladder"); a net the take-up left open gets its loose ends joined (board.mend), then
    up to `follow_s` seconds of board.untangle on it that never takes up the nets just laid; refan="U9" then lays that
    chip's sides still holding a pin the take-up left open again (board.refan with the paths' nets protected: about
    5 minutes a side; the escapes beside a crossing's own are what it boxes in).  Kept only when fewer connections are open (at the same count, fewer rules errors).  Returns {"before", "after",
    "kept", "laid": {net: "inside" | "outside" | "open"}, "moved": [nets taken up], "line"}.

    draw={net: [[x, y, layer(, width)], ...]} is copper drawn exactly as written, from the pin out (two points on
    different layers put a via, the net class's or the rules' smallest where that does not fit): a chip's fan-out
    written point by point, as a person draws it, and the router lays the rest of the connection on from its end
    (its vias counted against max_vias).  Write only the part near the chip there: a whole route written as a path
    fights everything else on the board along its way (Ember: 5 of the 6 open nets laid inside the AI-routed board's
    paths, which opened 9 others).  Kept only as a whole, like the paths.

    neighbours=True (opt-in, about a minute a net) treats the open pin and the neighbour its crossing opens as one
    unit: each net the take-up left open that has a pin on a fine-pitch chip gets a fan-out of its own written for it
    as the board now stands (board.fan_plan(chip, nets=[net], check=True): a via on the next free spot of its lane,
    the corridor towards its end), laid in the same try before the untangle follow-up; the whole is kept only when
    fewer stay open.

    A supply or ground net in draw= (U9's +3.3V escapes from a board you trust) is the chip's supply fan-out laid
    anew with the signals: the copper that net has now within `supply_reach` mm of each drawn piece (its old stubs and
    vias in the way, and the old stubs off the same pins) comes up first, the drawn pieces go down, the pours are
    refilled and whatever of the supply is still open is routed.  Every other supply copper stays.

    clear=True (default): a drawn piece that does not fit takes up what board.fits names in its way first (signal,
    supply or ground tracks and vias: never pads, pairs, crystal or antenna lines), and those nets are laid again
    after; a supply or ground net taken up joins its pour again (refill, then routed).  Cyberboard's SWDIO, drawn as
    the AI-routed board lays it, was blocked only by a +3.3V and a GND via beside U4.

    strict=False lets the router leave a path where it must (a corridor as a hint: the copper in it still comes up first).

    judge="copper" keeps a try for less copper instead of fewer open: nothing opened, no rules error added, and fewer
    copper on the board, each via counted as `via_mm` mm of track (3 by default; fewer vias bought with much longer
    track is not less): a long or via-heavy net re-laid along a path you wrote or read
    from a board you trust (board.shorten does it net by net)."""
    import time as _t
    t0 = _t.time()
    say = log or (lambda s: None)
    paths = {self._net(n): _path_lists(pts) for n, pts in (paths or {}).items()}
    draw = {self._net(n): _path_lists(pts) for n, pts in (draw or {}).items()}
    escapes = dict(escapes or {})
    order = [self._net(n) for n in (order or list(paths))]
    stand = _standing_hard if judge == "copper" else _standing      # a re-lay for copper: a loose end or square corner the clean-up takes away is not worse
    start = stand(self)
    open0 = set(self.unrouted())
    res: dict = {"laid": {}}
    if judge == "copper":
        inf0 = self.info()
        cu0 = (int(inf0.get("signal_and_supply_vias") or 0), float(inf0.get("track_length_mm") or 0))
    pin_net = {}
    for pin in escapes:
        with contextlib.suppress(HarnessError):
            pin_net[pin] = self.pad(pin)["net"]
    with self.trial() as tr:
        moved: set = set()
        ours = set(paths) | set(draw) | set(pin_net.values())
        if claim:
            for pin, spec in escapes.items():
                if isinstance(spec, dict) and spec.get("to"):
                    to = spec["to"] if isinstance(spec["to"][0], (list, tuple)) else [spec["to"]]
                    pp = self.pad(pin)
                    stub = [[pp["x"], pp["y"], "F.Cu"]] + [[t_[0], t_[1], "F.Cu"] for t_ in to]
                    if spec.get("via"):
                        stub.append([to[-1][0], to[-1][1], "B.Cu"])      # the via at the stub's end: every layer
                    _ids, ns = _claim(self, stub, width=0.2, keep=ours, via=0.45)      # room for the stub and its via
                    moved |= ns
            for pts in (q for lists in list(paths.values()) + list(draw.values()) for q in lists):
                _ids, ns = _claim(self, pts, keep=ours)
                moved |= ns
        for n in ours:
            if not _kept_net(n):
                self.unroute(n, keep=())
        relaid = _take_up_supplies(self, draw, supply_reach)      # supply escapes drawn anew: their old ones come up first
        moved |= relaid
        if escapes:
            with contextlib.suppress(HarnessError):
                e_ = _escape(self, escapes)
                res["escapes"] = e_
                moved |= set(e_.get("moved") or [])
        esc_net = {pin_net.get(p) for p in escapes if not str(escapes[p]).startswith("out")}
        drawn: dict = {}      # net: the most vias one drawn piece of it has
        sig_ours = tuple(x for x in ours if not (_GROUNDISH.match(x) or _sup_name(x)))
        for n, lists in sorted(draw.items(), key=lambda kv: bool(_GROUNDISH.match(kv[0]) or _sup_name(kv[0]))):
            # signals first, and they may take up any supply copper in their way (old or of the unit: the supplies
            # are drawn after them); a supply's piece then gives way to every net of the unit
            sup_n = bool(_GROUNDISH.match(n) or _sup_name(n))
            for pts in lists:
                cl: set = set()
                why = _draw_path(self, n, pts, clear=clear, keep=tuple(ours) if sup_n else sig_ours, cleared=cl)
                moved |= cl - ours
                if why:
                    res.setdefault("draw_failed", {})[n] = why
                drawn[n] = max(drawn.get(n, 0), sum(1 for a, c in zip(pts, pts[1:]) if _lay(a) != _lay(c)))
        for n in order + [x for x in ours if x not in order]:
            if n not in self.unrouted():
                res["laid"][n] = "inside" if n in paths else "drawn" if n in drawn else "laid"
                continue
            kw = dict(fill=False, keep_rules=keep_rules, layers=layers, ground_vias=False, time_s=time_s, ripup="ladder")
            if max_vias is not None:
                kw["max_vias"] = max(0, max_vias - (1 if n in esc_net else 0) - drawn.get(n, 0))
            try:
                r = self.route(nets=[n], plan={"paths": {n: paths[n]}, "strict": strict, "ring": ring} if n in paths else None, **kw)
                pl = r.get("plan") or {}
                if n in self.unrouted():
                    res["laid"][n] = "open"
                elif n in paths:
                    res["laid"][n] = "outside" if n.lstrip("/") in (pl.get("given_outside") or []) else "inside"
                else:
                    res["laid"][n] = "drawn, laid" if n in drawn else "laid"
            except HarnessError as e:
                res["laid"][n] = "open (" + str(e).split("(autoroute): ")[-1][:80] + ")"
        sup = sorted(n for n in set(draw) | moved if (_GROUNDISH.match(n) or _sup_name(n)) and n in self.unrouted())
        if sup:      # a supply drawn anew joins its plane again (the pours refilled) and lays what is still open on it
            with contextlib.suppress(HarnessError):
                self.fill()
            sup = [n for n in sup if n in self.unrouted()]
            if sup:
                with contextlib.suppress(HarnessError):
                    self.route(nets=sup, fill=False, keep_rules=keep_rules, layers=layers, time_s=time_s, ripup="ladder")
                with contextlib.suppress(HarnessError):
                    self.fill()
            sup = [n for n in sup if n in self.unrouted()]
            if sup:      # a pad whose stub and via came up: a new via down to the pour
                _drop_supplies(self, sup, log=say, moved=moved)
        rest = sorted((moved - ours) & set(self.unrouted()))
        if rest:
            with contextlib.suppress(HarnessError):
                self.route(nets=rest, fill=False, keep_rules=keep_rules, layers=layers, ground_vias=False, time_s=time_s, ripup="ladder")
        fresh = set(self.unrouted()) & moved
        if fresh:
            with contextlib.suppress(HarnessError):
                _mend(self, nets=sorted(fresh))
        fresh = set(self.unrouted()) & moved
        if fresh and neighbours and all(v in ("inside", "laid", "drawn", "drawn, laid") for v in res["laid"].values()):
            res["neighbours"] = _replan_neighbours(self, sorted(fresh), layers=layers, keep_rules=keep_rules, time_s=time_s, max_vias=max_vias, log=say)
        fresh = set(self.unrouted()) & moved
        if fresh and follow_s > 0 and all(v in ("inside", "laid", "drawn", "drawn, laid") for v in res["laid"].values()):
            with contextlib.suppress(HarnessError):
                _untangle(self, nets=sorted(fresh), budget_s=follow_s, layers=layers, keep_rules=keep_rules, protect=tuple(ours))
        fresh = set(self.unrouted()) & moved
        if fresh and refan and all(v in ("inside", "laid", "drawn", "drawn, laid") for v in res["laid"].values()):
            with contextlib.suppress(HarnessError):
                _refan(self, refan, nets=sorted(fresh | moved), layers=layers, protect=tuple(ours), budget_s=900)
        now = stand(self)
        if judge == "copper":      # a re-lay for less copper: nothing opened, no error added, fewer vias or as many and shorter
            inf = self.info()
            cu1 = (int(inf.get("signal_and_supply_vias") or 0), float(inf.get("track_length_mm") or 0))
            # a via counts as via_mm of track: fewer vias bought with much longer track is not less copper
            tr.keep = now[0] <= start[0] and now[1] <= start[1] and cu1[1] + via_mm * cu1[0] < cu0[1] + via_mm * cu0[0] - 0.5
            res["copper"] = {"vias": f"{cu0[0]} -> {cu1[0]}", "mm": f"{cu0[1]:.1f} -> {cu1[1]:.1f}"}
        else:
            tr.keep = now[0] < start[0] or (now[0] == start[0] and now[1] < start[1])
        opened = sorted(set(self.unrouted()) - open0)
        sk = (res.get("escapes") or {}).get("skipped")
        line = (", ".join(f"{n.lstrip('/')} {v}" for n, v in res["laid"].items()) + f"; {len(moved)} nets taken up"
                + (f" ({', '.join(sorted(moved))})" if moved and len(moved) <= 6 else "")
                + (f", escapes skipped: {sk}" if sk else "") + (f", opened {', '.join(opened)}" if opened else "")
                + (f", not drawn: {res['draw_failed']}" if res.get("draw_failed") else "")
                + f": open {start[0]} -> {now[0]}, errors {start[1]} -> {now[1]}"
                + (f", vias {res['copper']['vias']}, {res['copper']['mm']} mm" if res.get("copper") else "") + f" ({round(_t.time() - t0)} s)")
        say(line)
    if not tr.keep:      # the copper is back as it was: the pours too
        with contextlib.suppress(HarnessError):
            self.fill()
    self._geom = None
    return {"before": start[0], "after": now[0] if tr.keep else start[0], "kept": tr.keep, "laid": res["laid"], "moved": sorted(moved), "line": line,
            "opened": opened,
            **({"draw_failed": res["draw_failed"]} if res.get("draw_failed") else {})}


# ---------------------------------------------------------------- a chip's fan-out laid again as one planned unit

def _drop_supplies(self, nets, log=None, moved: set | None = None) -> int:
    """A supply or ground pad left open after its escape came up (cross(clear=True), a fan-out laid again): give it a
    new stub and via down to its pour, the way a person drops a decoupling pad or a chip's supply pin to the plane.
    For each open end of these nets the nearest pad of the net gets board.escape tries (straight out, then each
    45-degree way, then the small via), each kept only when that net has fewer open connections with the pours
    refilled and no rules error is added.  With a `moved` set, last tries take up the signal copper in the via's way
    ("clear") and add those nets to it, for the caller to lay again.  Returns how many were closed."""
    say = log or (lambda s: None)
    want = {self._net(n) for n in nets}
    pads = [(q[3], f"{p_['ref']}.{q[0]}" if q[0] else None, float(q[1]), float(q[2]))      # pads are (number, x, y, net, ...)
            for p_ in (self.geometry().get("parts") or []) for q in (p_.get("pads") or []) if len(q) > 3 and q[3] in want]
    closed = 0
    for net, x, y, _refs in [e for e in _open_ends(self) if e[0] in want]:
        near = sorted((math.hypot(px - x, py - y), pin) for n, pin, px, py in pads if n == net and pin)[:2]
        done = False
        for _d, pin in near:
            for spec in ("via 0.5", "via 0.8", "via 0.5 small", *(f"via 0.6 {c}" for c in ("N", "E", "S", "W", "NE", "SE", "SW", "NW")), "via 1.0 small",
                         *((("via 0.5 small clear", "via 0.8 small clear")) if moved is not None else ())):
                before = _standing(self)
                n0 = int((self.unrouted() or {}).get(net) or 0)
                with self.trial() as tr:
                    got = {}
                    with contextlib.suppress(HarnessError):
                        got = _escape(self, {pin: spec})
                    if got.get("laid"):
                        now = _standing(self)
                        n1 = int((self.unrouted() or {}).get(net) or 0)
                        tr.keep = n1 < n0 and now[1] <= before[1]
                if tr.keep:
                    if got.get("moved") and moved is not None:
                        moved.update(got["moved"])
                    say(f"{net} {pin} {spec}: open {n0} -> {n1}" + (f", took up {', '.join(got['moved'])}" if got.get("moved") else ""))
                    closed += 1
                    done = True
                    break
            if done:
                break
        if not done:
            with contextlib.suppress(HarnessError):
                self.fill()
    self._geom = None
    return closed


def _shorten(self, source: dict, nets: list | None = None, log=None, **kw) -> dict:
    """Re-lay finished nets along whole paths from `source` ({net: [path, ...]}, board.paths_of of a board you trust)
    where that saves copper: each net is drawn on its own with board.cross(draw=, judge="copper"), the copper in its
    way taken up and laid again, and kept only when nothing opens, no error is added and the board has fewer vias or
    as many and shorter track.  nets: which (default every net in source, the ones whose own route is longest
    against the source first).  Returns {"kept": [nets], "tried": n, "lines": [...]}."""
    say = log or (lambda s: None)
    src = {self._net(n): v for n, v in source.items()}
    names = [self._net(n) for n in (nets or list(src))]

    def excess(n):
        t = self.trace(n)
        mine = float(t.get("routed_length_mm") or 0) + 1.5 * int(t.get("vias") or 0)
        theirs = sum(math.dist(a[:2], c[:2]) for pth in src.get(n, []) for a, c in zip(pth, pth[1:])) + \
            1.5 * sum(1 for pth in src.get(n, []) for a, c in zip(pth, pth[1:]) if _lay(a) != _lay(c))
        return mine - theirs
    order = sorted((n for n in names if n in src and n not in self.unrouted()), key=lambda n: -excess(n))
    order = [n for n in order if excess(n) > 0.5]
    kept, lines = [], []
    for n in order:
        r = _cross_path(self, draw={n: src[n]}, judge="copper", log=say, **kw)
        lines.append(r["line"])
        if r.get("kept"):
            kept.append(n)
    return {"kept": kept, "tried": len(order), "lines": lines}


def _straight_paths(self, nets) -> dict:
    """{net: path} straight from pad to pad on the pads' outer layer, for each two-pad net (the corridor a short net
    wants: board.cross(paths=..., judge="copper") or cross_grow(..., as_paths=True))."""
    out = {}
    for n in nets:
        with contextlib.suppress(HarnessError):
            pads = self.trace(n).get("pads") or []
            if len(pads) == 2:
                lay = "B.Cu" if any(q.get("side") == "back" for q in pads) and not any(q.get("side") == "front" for q in pads) else "F.Cu"
                out[self._net(n)] = [[pads[0]["x"], pads[0]["y"], lay], [pads[1]["x"], pads[1]["y"], lay]]
    return out


def _dogleg_paths(self, net: str, stub: float = 0.9, layer: str = "B.Cu", parts: dict | None = None) -> dict:
    """{net: [path]} for a two-pad net whose pin sits on a fine-pitch chip: out from the pin `stub` mm away from the
    chip's centre, a via there, across on `layer`, and up by a via beside the other pad (a through-hole pad is met on
    `layer`).  The escape corridor a boxed-in pin wants when no board to copy from is at hand; board.repair() tries it
    on B.Cu and the inner layers with stubs of 0.9 and 1.4 mm."""
    pads = self.trace(net).get("pads") or []
    parts = parts if parts is not None else {q["ref"]: q for q in self.geometry()["parts"]}
    if len(pads) > 2:      # a net of several pads: the chip's pin and the pad nearest it (the run that is usually the open one)
        chip = [q for q in pads if len((parts.get(q["pad"].split(".")[0]) or {}).get("pads") or []) >= 16]
        if not chip:
            return {}
        rest = [q for q in pads if q is not chip[0] and q["pad"].split(".")[0] != chip[0]["pad"].split(".")[0]]
        if not rest:
            return {}
        pads = [chip[0], min(rest, key=lambda q: math.dist((q["x"], q["y"]), (chip[0]["x"], chip[0]["y"])))]
    if len(pads) != 2:
        return {}
    ends = []
    for q in pads:
        pt = parts.get(q["pad"].split(".")[0])
        top = "B.Cu" if q.get("side") == "back" else "F.Cu"
        if q.get("side") == "through":
            seg = [[q["x"], q["y"], layer]]
        elif pt and len(pt.get("pads") or []) >= 16:
            dx, dy = q["x"] - pt["x"], q["y"] - pt["y"]
            d = math.hypot(dx, dy) or 1.0
            sx, sy = round(q["x"] + dx / d * stub, 3), round(q["y"] + dy / d * stub, 3)
            seg = [[q["x"], q["y"], top], [sx, sy, top]] + ([[sx, sy, layer]] if layer != top else [])
        else:
            seg = [[q["x"], q["y"], top]] + ([[q["x"], q["y"], layer]] if layer != top else [])
        ends.append(seg)
    return {self._net(net): [ends[0] + list(reversed(ends[1]))]}


def _repair(self, budget_s: float = 2400, layers: list | None = None, vias_over: int = 2, log=None) -> dict:
    """What one design() call does about pins left open, with no board to copy from: board.untangle(), then
    board.unbox() on fine-pitch chips, then each open two-pad net pulled along a corridor with board.cross_grow(as_paths=True):
    straight, then out from the chip pin to a via and across on B.Cu or an inner layer (board.dogleg_paths), each
    neighbour a try opens joining the unit along its own copper from before; then the
    finished two-pad nets with more than `vias_over` vias pulled straight with judge="copper".  Every step is
    keep-best, the whole within budget_s.  Returns {"open": "a -> b", "steps": {...}}."""
    say = log or (lambda s: None)
    t0 = t_begin = _time.time()
    left = lambda: budget_s - (_time.time() - t0)
    start = len(self.unrouted() or {})
    steps: dict = {}
    if self.unrouted() and left() > 60:
        with contextlib.suppress(HarnessError):
            r = self.untangle(budget_s=min(left(), max(600, budget_s * 0.3)), layers=layers)
            steps["untangle"] = f"{r['before']} -> {r['after']}"
    if self.unrouted() and left() > 60:
        with contextlib.suppress(HarnessError):
            r = self.unbox(budget_s=min(left(), max(600, budget_s * 0.25)), layers=layers)
            steps["unbox"] = f"{r['before']} -> {r['after']}"
    kept = []
    own: dict = {}
    if self.unrouted():      # a neighbour a try opens is laid again along its own copper from before the try
        with contextlib.suppress(HarnessError):
            nets = [n for n, v in self.nets().items() if not _kept_net(n) and not v.get("unrouted")]
            own = _paths_of(self, nets) if nets else {}
            own.update({k: v for k, v in _straight_paths(self, [n for n in nets if not own.get(n)]).items()})
    lays = [c if isinstance(c, str) else c.get("name") for c in (self.info().get("copper_layers") or ["F.Cu", "B.Cu"])]
    lays = [x for x in (layers or lays) if x != "F.Cu"]
    lays = (["B.Cu"] if "B.Cu" in lays else []) + [x for x in reversed(lays) if x != "B.Cu"]
    parts = {q["ref"]: q for q in self.geometry()["parts"]}
    # the corridors keep a share of the budget even when untangle and unbox ran over theirs
    t0 = min(t0, _time.time() - budget_s + max(budget_s * 0.35, 900)) if left() < max(budget_s * 0.35, 900) else t0
    def corridors(vias):
        # a kept try may trade its pin for a neighbour's (as many open, fewer errors): the neighbour is tried next, each
        # net at most once per set of open nets so the trades cannot cycle
        seen: set = set()
        while left() >= 60:
            state = frozenset(self.unrouted() or {})
            todo = [n for n in sorted(state) if not _kept_net(n) and (n, state) not in seen]
            if not todo:
                break
            n = todo[0]
            seen.add((n, state))
            tries = [_straight_paths(self, [n])] + [_dogleg_paths(self, n, st, ly, parts) for ly in lays for st in (0.9, 1.4)]
            for sp in tries:
                if left() < 60:
                    break
                if not sp:
                    continue
                r = {}
                with contextlib.suppress(HarnessError):
                    r = _cross_grow(self, sp, own or None, grow=3, as_paths=True, strict=False, log=say, layers=layers, max_vias=vias)
                if r.get("kept"):
                    kept.append(n)
                    with contextlib.suppress(HarnessError):      # the copper just laid is what the next try's neighbours return to
                        own.update(_paths_of(self, [x for x in r.get("unit") or [n] if x not in (self.unrouted() or {})]))
                    break

    corridors(2)
    if kept:
        steps["pulled"] = kept
    # a fine-pitch chip still holding an open pin: its fan-out laid again as one planned bus (board.refan), keep-best
    if self.unrouted() and left() > 300:
        open_nets = set(self.unrouted() or {})
        for part in self.geometry()["parts"]:
            if left() < 300 or not self.unrouted():
                break
            if _chip_frame(part) and any(q[3] in open_nets for q in part.get("pads") or []):
                with contextlib.suppress(HarnessError):
                    r = self.refan(part["ref"], layers=layers, budget_s=min(left() - 120, max(600, budget_s * 0.3)))
                    steps.setdefault("refan", {})[part["ref"]] = f"{r['before']} -> {r['after']}"
    # an open pin is worse than any number of vias: what is still open gets the corridors again with up to four vias
    # a connection (the person's two-via rule gives way to a finished board)
    if self.unrouted() and left() > 120:
        n0 = len(kept)
        corridors(4)
        if len(kept) > n0:
            steps["pulled_extra_vias"] = kept[n0:]
    trimmed = []
    if not self.unrouted() and left() > 120:
        heavy = sorted((-int(v.get("vias") or 0), n) for n, v in self.nets().items()
                       if not _kept_net(n) and len(v.get("pads") or []) == 2 and int(v.get("vias") or 0) > vias_over)
        for _, n in sorted(heavy):
            if left() < 120:
                break
            with contextlib.suppress(HarnessError):
                r = _cross_grow(self, _straight_paths(self, [n]), None, grow=2, as_paths=True, judge="copper", log=say, layers=layers)
                if r.get("kept"):
                    trimmed.append(n)
    if trimmed:
        steps["trimmed"] = trimmed
    return {"open": f"{start} -> {len(self.unrouted() or {})}", "steps": steps, "seconds": round(_time.time() - t_begin)}


def _cross_grow(self, draw: dict, source: dict | None = None, grow: int = 3, log=None, as_paths: bool = False, **kw) -> dict:
    """board.cross(draw=...) that grows its unit: when a try is not kept and opened nets that `source` holds copper
    for (board.paths_of of a board you trust, near the chip), those nets' pieces join the drawn unit and it is tried
    again, up to `grow` more times: the open pin and each neighbour its fan-out opens drawn as one, as the AI-routed
    board lays them (Cyberboard's SWDIO needs U4.55's +3.3V escape and SWCLK beside it).  Returns the last cross()
    result with "unit": the nets drawn.  as_paths=True puts the unit in cross(paths=) (corridors the router keeps to)
    instead of draw=; with no source each net a try opened joins with its straight pad-to-pad corridor
    (board.straight_paths), the way a long two-pad net is pulled straight with judge="copper"."""
    say = log or (lambda s: None)
    src = {self._net(n): v for n, v in (source or {}).items()}
    unit = {self._net(n): v for n, v in draw.items()}
    r: dict = {}
    for _ in range(grow + 1):
        r = _cross_path(self, **({"paths": unit} if as_paths else {"draw": unit}), log=say, **kw)
        r["unit"] = sorted(unit)
        if r.get("kept"):
            return r
        if as_paths and source is None:      # a short net's straight corridor, for each net the try opened
            src.update({k: v for k, v in _straight_paths(self, [n for n in (r.get("opened") or []) if n not in unit]).items()})
        more = [n for n in (r.get("opened") or []) if n in src and n not in unit]
        if not more and kw.get("judge") == "copper" and not r.get("opened"):
            # nothing opened but the copper is no better: the nets the try took up came back longer or with more
            # vias, so they join the unit as the source lays them
            more = [n for n in (r.get("moved") or []) if n in src and n not in unit and not _kept_net(n)]
        if not more:
            return r
        say(f"unit grows by {', '.join(more)}")
        unit.update({n: src[n] for n in more})
    return r


def _take_up_supplies(self, draw: dict, reach: float) -> set:
    """For the supply and ground nets in a cross(draw=) call: take up that net's tracks and vias that come within
    `reach` mm of a drawn piece, or that touch a pin a drawn piece starts at (the old escape of the same pin).
    Returns the nets touched."""
    sup = {n: lists for n, lists in draw.items() if _kept_net(n) and n}
    if not sup:
        return set()
    names = _net_names(self)
    got = set()
    for n, lists in sup.items():
        pts = [q for lst in lists for q in lst]
        if not pts:
            continue
        xs = [float(q[0]) for q in pts]
        ys = [float(q[1]) for q in pts]
        near = {"x": (min(xs) + max(xs)) / 2, "y": (min(ys) + max(ys)) / 2, "radius": math.hypot(max(xs) - min(xs), max(ys) - min(ys)) / 2 + 1.5}
        items = [x for x in (_parse_item(it, names) for it in self._all_items(["segment", "arc", "via"], near=near)) if x and x["net"] == n]
        starts = [(float(lst[0][0]), float(lst[0][1])) for lst in lists if lst]
        ids = []
        for x in items:
            hit = False
            for lst in lists:
                for q0, q1 in zip(lst, lst[1:] or lst):
                    if (x["kind"] == "via" or _lay(q0) == x.get("layer") or _lay(q0) != _lay(q1)) and \
                            _seg_hits(x, (float(q0[0]), float(q0[1])), (float(q1[0]), float(q1[1])), reach):
                        hit = True
                        break
                if hit:
                    break
            if not hit and x["kind"] != "via":
                hit = any(_seg_hits(x, s_, s_, 0.05) for s_ in starts)
            if hit:
                ids.append(x["id"])
        for i in ids:
            with contextlib.suppress(HarnessError):
                self._edit({"op": "remove", "id": i})
        if ids:
            got.add(n)
    self.flush()
    self._geom = None
    return got


def _chip_box(part: dict, fr) -> tuple:
    """A fine-pitch chip's frame for the fan-out: (centre, normals, rows, pitch, reach), reach being how far from the
    centre the outer pad ends lie along each normal (the band starts there)."""
    c, normals, rows, pitch = fr
    reach = 0.0
    for k, row in rows.items():
        n = normals[k]
        for q in row:
            half = (max(q[4], q[5]) / 2) if len(q) > 5 and q[4] else 0.4
            reach = max(reach, (q[1] - c[0]) * n[0] + (q[2] - c[1]) * n[1] + half)
    return c, normals, rows, pitch, reach


def _in_box(pt, c, normals, half: float) -> bool:
    """A point inside the chip's square (turned with the chip) of half-side `half`."""
    dx, dy = pt[0] - c[0], pt[1] - c[1]
    return abs(dx * normals[0][0] + dy * normals[0][1]) <= half and abs(dx * normals[1][0] + dy * normals[1][1]) <= half


def _parse_item(it: dict, names: dict) -> dict | None:
    """A segment or via from get_items as {"id", "kind", "net", "layer", "pts", "width" | "size"}."""
    sx = it.get("sexpr", "")
    nm = re.search(r'\(net (?:"((?:[^"\\]|\\.)*)"|(\d+))\)', sx)
    net = (nm.group(1) or names.get(nm.group(2), nm.group(2))) if nm else ""
    if it.get("kind") in ("segment", "arc"):
        a = re.search(r"\(start ([\d.\-]+) ([\d.\-]+)\)", sx)
        e = re.search(r"\(end ([\d.\-]+) ([\d.\-]+)\)", sx)
        if not (a and e):
            return None
        lay = re.search(r'\(layer "([^"]+)"', sx)
        w = re.search(r"\(width ([\d.]+)\)", sx)
        return {"id": it["id"], "kind": "segment", "net": net, "layer": lay.group(1) if lay else "",
                "pts": [(float(a.group(1)), float(a.group(2))), (float(e.group(1)), float(e.group(2)))], "width": float(w.group(1)) if w else 0.2}
    v = re.search(r"\(at ([\d.\-]+) ([\d.\-]+)", sx)
    if not v:
        return None
    z = re.search(r"\(size ([\d.]+)", sx)
    return {"id": it["id"], "kind": "via", "net": net, "layer": "via", "pts": [(float(v.group(1)), float(v.group(2)))], "size": float(z.group(1)) if z else 0.5}


def _cross(a, b, c, d) -> bool:
    """Two segments a-b and c-d cross (touching ends do not count)."""
    def o(p, q, r):
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
    return o(a, b, c) * o(a, b, d) < -1e-9 and o(c, d, a) * o(c, d, b) < -1e-9


def _fan_plan(self, ref: str, targets: dict | None = None, nets: list | None = None, layers: list | None = None,
              depths=(0.5, 1.1), near_mm: float = 4.0, reach_mm: float | None = None, small: bool = True, supplies: bool = False, sides=None, check: bool = False,
              bus: bool = True, step: float = 0.4, runs: int = 6) -> dict:
    """A fine-pitch chip's fan-out the way the routing AI lays it by hand (Ember's U9, an STM32WB QFN-68 at 0.4 mm
    turned 45 degrees), written as one board.route() plan; nothing is laid here.

    Each signal pin (not ground, a supply, a pair, a crystal or antenna line, nor unconnected) heads for its target:
    targets={net: (x, y) or (x, y, layer)} (board.refan() passes the loose end its take-up left), else the net's
    nearest pad on another part.  A pin whose target is within `near_mm` and in front of its side keeps the chip's
    layer (the router's own stub).  Every other pin drops to a via on a 0.1 mm stub straight out, neighbours in two
    staggered rows (`depths`, mm past the pad) on the row's fitted pitch line (pad centres are rounded to 1 um, and a
    0.1 mm stub passes a 0.4 mm via at 0.4 mm pitch with no clearance to spare), the rules' smallest via with
    small=True (0.4 / 0.2 mm on Ember); "fallback" lists the spots to try where that one is taken; from the via its
    corridor runs straight for the target, so the pins of a side heading one way leave as a bus, and a pin whose net
    goes on behind the chip crosses under its body on an inner or the back layer (the AI's ENC_A, PT_DRDY) or round
    its corner (FAULT_IN, TEMP_ALERT).  The corridor's layer is the target's when that is a loose end on another layer
    than the chip's; otherwise, of the routing layers but the chip's own, the one where it crosses the fewest
    corridors given so far (behind-the-chip pins first), the least used on a tie.  A corridor stops at the target or
    `reach_mm` past the via (default: across the chip and 2.5 mm beyond).  supplies=True also gives each supply pin
    (not ground) a via in the same rows, down to its plane, as the AI does where a supply's stub boxes in a signal pin.

    sides=["NE"] plans only those pin rows.  check=True reads the board first (board.fits on each lane at 0.3 to 2 mm)
    and picks each pin's depth so that it keeps every rule against the copper already there and two neighbours'
    vias stand 0.4 mm apart in depth, the usual two rows first (a dynamic programme along the row).

    Returns {"escapes": {pin: spec}, "fallback": {pin: [spec, ...]}, "paths": {net: [[x, y, layer], ...]}, "order": [nets],
    "pins": {pin: one line}};
    the first three are a board.route(plan=...) (board.refan() and design(fan=[refs]) pass them)."""
    parts = self.geometry()["parts"]
    part = next((p for p in parts if p["ref"] == ref), None)
    if not part:
        raise HarnessError(f"fan plan: there is no part {ref}")
    fr = _chip_frame(part)
    if not fr:
        raise HarnessError(f"fan plan: {ref} is not a fine-pitch chip (20 pins or more, 0.65 mm pitch or finer)")
    c, normals, rows, _, reach = _chip_box(part, fr)
    own = "F.Cu" if part.get("side", "front") == "front" else "B.Cu"
    names = [x if isinstance(x, str) else x.get("name") for x in (self.info().get("copper_layers") or ["F.Cu", "B.Cu"])]
    cand = [l for l in (layers or names) if l != own] or [l for l in names if l != own]
    want = {self._net(n) for n in nets} if nets else None
    pads_of: dict = {}
    for p in parts:
        if p["ref"] == ref:
            continue
        for q in p["pads"]:
            if q[3]:
                pads_of.setdefault(q[3], []).append((q[1], q[2]))
    reach_mm = reach_mm if reach_mm is not None else 2 * reach + 2.5
    jobs = []      # (behind, pin, pad, via point, target (x, y), target layer or None, depth)
    out: dict = {"escapes": {}, "fallback": {}, "paths": {}, "order": [], "pins": {}}
    for k, row in rows.items():
        n = normals[k]
        if sides and _side_of(n) not in {str(x).upper() for x in sides}:
            continue
        tng = (-n[1], n[0])
        srt = sorted(row, key=lambda q: (q[1] - c[0]) * tng[0] + (q[2] - c[1]) * tng[1])
        # the row on its ideal grid (pad centres are rounded to 1 um, and a 0.1 mm stub passes a 0.4 mm via at 0.4 mm
        # pitch with no clearance to spare): the stubs and vias go on the fitted pitch line
        ts = [(q[1] - c[0]) * tng[0] + (q[2] - c[1]) * tng[1] for q in srt]
        m = len(ts)
        mi, mt = (m - 1) / 2, sum(ts) / m
        step_ = sum((i - mi) * (t - mt) for i, t in enumerate(ts)) / (sum((i - mi) ** 2 for i in range(m)) or 1)
        a0 = sum((q[1] - c[0]) * n[0] + (q[2] - c[1]) * n[1] for q in srt) / m

        def at(i, depth, n=n, tng=tng, mt=mt, mi=mi, step_=step_, a0=a0):
            t = mt + (i - mi) * step_
            return [round(c[0] + n[0] * (a0 + depth) + tng[0] * t, 4), round(c[1] + n[1] * (a0 + depth) + tng[1] * t, 4)]
        chosen = []      # (i, q, sup, target info) of the pins that take a via, in row order
        for i, q in enumerate(srt):
            net = q[3]
            sup = bool(supplies and net and _sup_name(net) and not _GROUNDISH.match(net))
            if not net or net.startswith("unconnected-") or (_kept_net(net) and not sup) or (want is not None and net not in want and not sup):
                continue
            if sup:
                if not _held_supply(srt, i):
                    chosen.append((i, q, True, None))
                continue
            t = (targets or {}).get(net)
            if t is None:
                others = pads_of.get(net)
                if not others:
                    continue
                t = min(others, key=lambda o: math.hypot(o[0] - q[1], o[1] - q[2]))
            tl = t[2] if len(t) > 2 else None
            dx, dy = t[0] - q[1], t[1] - q[2]
            dist = math.hypot(dx, dy) or 1e-9
            front = (dx * n[0] + dy * n[1]) / dist
            if dist <= near_mm and front > 0.3 and tl in (None, own):
                continue
            chosen.append((i, q, False, (t, tl, front)))
        hl_ = lambda q: (max(q[4], q[5]) / 2) if len(q) > 5 and q[4] else 0.4      # noqa: E731
        # where each via goes: as a bus, the way the routing AI lays a side.  Neighbouring pins whose nets go on the
        # same way along the row form a run; the pin at the run's leading end takes the shallowest via and each pin
        # behind it one `step` deeper (a staircase), so every route leaves its via on a 45-degree line that passes
        # outside the vias ahead of it instead of between two of them (two staggered rows trap the inner row on the
        # inner layers: 0.8 mm between the outer vias leaves no room for a 0.2 mm track).  A pin whose net goes on
        # behind the chip (its route turns in, under it) and a supply pin take the shallow row.
        heading = {}
        for i, q, sup, info in chosen:
            if sup or info is None or info[2] < -0.2:
                heading[i] = 0
                continue
            t = info[0]
            lat = (t[0] - q[1]) * tng[0] + (t[1] - q[2]) * tng[1]
            heading[i] = 1 if lat > 0 else -1
        pref = {}
        ids_ = [i for i, *_ in chosen]
        k_ = 0
        while k_ < len(ids_):
            j_ = k_
            while j_ + 1 < len(ids_) and ids_[j_ + 1] == ids_[j_] + 1 and heading[ids_[j_ + 1]] == heading[ids_[k_]]:
                j_ += 1
            run = ids_[k_:j_ + 1]
            h_ = heading[ids_[k_]]
            for r_, i in enumerate(run):
                if not bus or h_ == 0:
                    pref[i] = depths[i % len(depths)] if not bus else depths[0] + (step if r_ % 2 else 0.0)
                else:
                    pos = (len(run) - 1 - r_) if h_ > 0 else r_      # 0 at the leading end
                    pref[i] = depths[0] + step * (pos % runs)
            k_ = j_ + 1
        depth_of = dict(pref)
        if check and chosen:
            # the depths on each lane that keep every rule against the copper already there (board.fits), then one
            # depth per pin, as near its bus depth as the board allows, so that two neighbours' vias stand apart
            # (0.38 mm or more in depth: two 0.4 mm vias 0.4 mm apart sideways need 0.55 mm between centres)
            sv = _small_via(self) if small else None
            ok: dict = {}
            for i, q, _s, _t in chosen:
                hl = hl_(q)
                ok[i] = []
                for dd in sorted({*depths, pref[i], *[round(0.3 + 0.2 * k, 2) for k in range(int((depths[0] + step * runs) / 0.2) + 1)]}):
                    pts = [(q[1], q[2]), tuple(at(i, hl)), tuple(at(i, hl + dd))]
                    try:
                        if self.fits(q[3], track=pts, layer=own, width=0.1).get("fits") and self.fits(q[3], via=pts[-1], size=sv[0] if sv else None, drill=sv[1] if sv else None).get("fits"):
                            ok[i].append(dd)
                    except HarnessError:
                        continue
            cost = {i: (lambda dd, i=i: abs(dd - pref[i]) + 0.05 * dd) for i in pref}
            best_: dict = {}      # dynamic programme along the row: i -> {depth: (total cost, the previous pin's depth)}
            prev = None
            for i, *_ in chosen:
                cur = {}
                for dd in ok[i] or [None]:
                    c_ = 0.0 if dd is None else cost[i](dd)
                    if prev is None:
                        cur[dd] = (c_, None)
                        continue
                    linked = prev == i - 1
                    cur[dd] = min(((tot + c_ + (10.0 if linked and dd is not None and pd is not None and abs(dd - pd) < 0.38 else 0.0), pd)
                                   for pd, (tot, _) in best_[prev].items()), key=lambda x: x[0])
                best_[i] = cur
                prev = i
            ids = [i for i, *_ in chosen]
            dd = min(best_[ids[-1]], key=lambda k: best_[ids[-1]][k][0])
            for i in reversed(ids):
                if dd is not None:
                    depth_of[i] = dd
                dd = best_[i][dd][1]
        for i, q, sup, info in chosen:
            d = depth_of[i]
            hl = hl_(q)
            spec = {"to": [at(i, hl), at(i, hl + d)], "via": True, "thin": True, "small": bool(small)}
            # where that spot is taken (a capacitor's pad, a ground via): further out or nearer on the same lane, then
            # a single escape's own tries (a 45-degree leg either way, a via nearer the pad)
            alt = [dict(spec, to=[at(i, hl), at(i, hl + dd)]) for dd in (d + 0.3, d + 0.6, d - 0.2, d + 1.2) if dd >= 0.25] + [f"via {d:g}" + (" small" if small else "")]
            pin = f"{ref}.{q[0]}"
            out["escapes"][pin] = spec
            out["fallback"][pin] = alt
            if sup:      # a supply pin drops to its plane through a via in the same rows: no corridor
                out["pins"][pin] = f"{q[3]}: supply, via {d:g} mm out to its plane"
                continue
            t, tl, front = info
            jobs.append((front < -0.2, pin, q, tuple(spec["to"][-1]), (t[0], t[1]), tl if tl and tl != own else None, d))
    jobs.sort(key=lambda j_: (not j_[0], j_[1]))
    given: dict = {l: [] for l in cand}
    # a chip's corners: past them a route that goes on behind the chip leaves without crossing the far side's escapes
    corners = [(c[0] + (normals[k][0] + normals[(k + 1) % 4][0]) * (reach + 0.6), c[1] + (normals[k][1] + normals[(k + 1) % 4][1]) * (reach + 0.6))
               for k in range(4)]
    for behind, pin, q, v, t, tl, d in jobs:
        pts = [v]
        if behind and corners:      # under the chip to the corner on the way, then on (the AI's ENC_A, PT_DRDY, FAULT_IN)
            pts.append(min(corners, key=lambda k_: math.hypot(k_[0] - v[0], k_[1] - v[1]) + math.hypot(t[0] - k_[0], t[1] - k_[1])))
        a_ = pts[-1]
        L = math.hypot(t[0] - a_[0], t[1] - a_[1]) or 1e-9
        f = min(1.0, max(0.0, reach_mm - (math.hypot(a_[0] - v[0], a_[1] - v[1]) if behind else 0.0)) / L) if not behind else min(1.0, (reach + 2.5) / L)
        pts.append((a_[0] + (t[0] - a_[0]) * f, a_[1] + (t[1] - a_[1]) * f))
        segs = list(zip(pts, pts[1:]))
        layer = tl if tl else min(cand, key=lambda l: (sum(_cross(a, b, x, y) for a, b in segs for x, y in given[l]), len(given[l]), cand.index(l)))
        given.setdefault(layer, []).extend(segs)
        net = q[3]
        out["paths"][net] = [[round(p_[0], 3), round(p_[1], 3), layer] for p_ in pts]
        out["order"].append(net)
        out["pins"][pin] = f"{net}: {'behind the chip, under it to the corner at ({:.1f}, {:.1f}), '.format(*pts[1]) if behind and len(pts) > 2 else ''}via {d:g} mm out, {layer} toward ({t[0]:.1f}, {t[1]:.1f})"
    return out


def _held_supply(srt: list, i: int) -> bool:
    """A supply pin next to an antenna, crystal or differential pair line keeps its own copper: its via would crowd a
    line nothing else may come near (Ember's U9.30 +3.3V beside /RF)."""
    return any(0 <= j < len(srt) and srt[j][3] and (_NO_FAN.search(srt[j][3]) or _PAIR.search(srt[j][3])) for j in (i - 1, i + 1))


def _drop_unused_escapes(self) -> int:
    """Take up each via the rules check finds connected on one layer only (an escape no route went on from), with the
    stub that leads to it, back to the pad or the next junction.  Where the via sat on the corner of a route that went
    on along the same layer, that corner is laid again without the hairpin (board._smooth_corner, checked with
    board.fits).  Returns how many items came up or were relaid.""" 
    gone = 0
    for v in self._call("run_checks").get("violations", []):
        if v.get("code") != "via_dangling" or v.get("x") is None:
            continue
        at = (float(v["x"]), float(v["y"]))
        here = self.whats_at(at, radius=0.05)
        via = next((it for it in here if it["kind"] == "via" and it.get("at") and math.hypot(it["at"][0] - at[0], it["at"][1] - at[1]) < 0.02), None)
        if not via or _GROUNDISH.match(via.get("net") or ""):
            continue
        net, end = via["net"], tuple(via["at"])
        self._edit({"op": "remove", "id": via["id"]})
        gone += 1
        for _ in range(3):      # the stub back from the via, while nothing else of the net meets it there
            near = [it for it in self.whats_at(end, radius=0.03) if it["kind"] in ("segment", "arc") and it.get("net") == net
                    and any(e and math.hypot(e[0] - end[0], e[1] - end[1]) < 0.01 for e in (it.get("start"), it.get("end")))]
            if len(near) == 2:
                # the via sat on the corner of a route that went on along the same layer: without it the escape stub
                # and the route make a hairpin (track_right_angle), so the corner is laid again as fix_corners lays it
                self.flush()
                if self._smooth_corner(end, net, sharper_than=91):
                    gone += 1
                break
            if len(near) != 1:
                break
            seg = near[0]
            self._edit({"op": "remove", "id": seg["id"]})
            self.flush()
            gone += 1
            s, e = tuple(seg["start"]), tuple(seg["end"])
            end = e if math.hypot(s[0] - end[0], s[1] - end[1]) < 0.01 else s
            if any(it["kind"] == "pad" and it.get("gap_mm", 1) <= 0.01 for it in self.whats_at(end, radius=0.01)):
                break      # back at the pad: what leaves it from there is a route
        self.flush()
    self._geom = None
    return gone


def _net_names(self) -> dict:
    """Net numbers to names, from the board file (items read with get_items name their net by number)."""
    import os
    with contextlib.suppress(OSError):
        folder = getattr(self.project, "folder", None)
        if folder:
            with open(os.path.join(folder, self.path)) as fh:
                return dict(re.findall(r'\(net (\d+) "((?:[^"\\]|\\.)*)"\)', fh.read()))
    return {}


def _refan(self, ref: str, band: float = 2.0, tries=None, nets: list | None = None, layers: list | None = None, time_s: float = 60, near_mm: float = 1.5,
           budget_s: float = 900, depths=(0.5, 1.1), small: bool = True, protect=(), log=None) -> dict:
    """Lay a crowded fine-pitch chip's fan-out again as one planned unit, keep-best (each try in board.trial()), for
    when single escapes, trios and local re-routes round its open pins only move the blockage (Ember's U9).

    Each try (tries=[(band mm past the outer pad ends, supplies, side or None, bus), ...]; by default each side
    holding an open pin, most open first, with its supplies, as two staggered rows and then as buses (board.fan_plan
    bus=)), each kept or taken back on its own, until budget_s is spent.  The whole chip at once (side None) is
    there to ask for, but on Ember it opened three or four nets for every one it closed:
    1. every track and via of a signal net (never ground, pairs, crystal or antenna lines; supplies only with
       supplies; nets= narrows it) in the side's strip (its pad row out past the band, the corners included) or the
       chip's square grown by the band comes up: the escapes, what runs under it, the routes just outside;
    2. the escapes are laid in the routing AI's pattern (board.fan_plan): a 0.1 mm stub per pin to the rules'
       smallest via, two staggered rows on the row's fitted pitch line (a 0.1 mm stub passes a 0.4 mm via at 0.4 mm
       pitch with no clearance to spare), the supply pins too with supplies; where a spot is taken (a capacitor's pad,
       a ground via, a pair) further out or nearer on the same lane, then a 45-degree leg;
    3. the nets taken up are routed (twice at most) with a written corridor from each via straight for where the net
       goes on: the loose end the take-up left (on its layer), else the net's nearest pad, so a side's escapes leave
       as buses and a pin whose net goes on behind the chip crosses under it (board.route(plan={paths, order},
       ripup="ladder")); a net the try opened elsewhere gets its loose ends joined (board.mend), the escape vias no
       route used come up with their stubs, and the square bends are cut (board.fix_corners).
    A try stays only when fewer connections are open (at the same count, fewer rules errors).  protect=[nets] are
    never taken up nor laid again (board.cross keeps its paths that way).  Returns {"before",
    "after", "tried": [one line per try], "kept": [...], "plan": {pin: line} of the kept tries}."""
    import time as _t
    t0 = _t.time()
    say = log or (lambda s: None)
    part = next((p for p in self.geometry()["parts"] if p["ref"] == ref), None)
    fr = _chip_frame(part) if part else None
    if not fr:
        raise HarnessError(f"refan: {ref} is not a fine-pitch chip on this board")
    c, normals, rows, _, reach = _chip_box(part, fr)
    start = best = _standing(self)
    tried, kept, plan_kept = [], [], {}
    want = {self._net(n) for n in nets} if nets else None
    names = _net_names(self)
    pins = {q[3]: (q[1], q[2]) for row in rows.values() for q in row if q[3]}
    held = []      # the supply pins that keep their copper (board.fan_plan gives them no via)
    for k, row in rows.items():
        srt = sorted(row, key=lambda q: (q[1] - c[0]) * -normals[k][1] + (q[2] - c[1]) * normals[k][0])
        held += [(q[1], q[2]) for i, q in enumerate(srt) if q[3] and _sup_name(q[3]) and _held_supply(srt, i)]
    side_of = {q[3]: _side_of(normals[k]) for k, row in rows.items() for q in row if q[3]}
    if tries is None:      # each side holding an open pin on its own (most open first), then the whole chip
        open_sides: dict = {}
        for net in self.unrouted():
            if net in side_of and not _kept_net(net):
                open_sides[side_of[net]] = open_sides.get(side_of[net], 0) + 1
        tries = [(band, True, sd, bus) for sd, _n in sorted(open_sides.items(), key=lambda kv: -kv[1]) for bus in (False, True)]
    for tr_ in tries:
        b, sup, side, bus = (list(tr_) + [False, None, False][len(tr_) - 1:])[:4]
        if _t.time() - t0 > budget_s:
            tried.append("budget spent")
            break
        half = reach + b
        t1 = _t.time()
        items = [x for x in (_parse_item(it, names) for it in self._all_items(["segment", "arc", "via"], near={"x": c[0], "y": c[1], "radius": half * math.sqrt(2) + 0.5})) if x]
        sn = next((normals[k] for k in rows if _side_of(normals[k]) == str(side).upper()), None) if side else None
        if side and not sn:
            tried.append(f"{ref} has no side {side}")
            continue

        def inside(pt, half=half, sn=sn):
            if sn is None:
                return _in_box(pt, c, normals, half)
            dx, dy = pt[0] - c[0], pt[1] - c[1]      # one side: the strip from its pad row out past the band
            a, t = dx * sn[0] + dy * sn[1], -dx * sn[1] + dy * sn[0]
            return reach - 1.0 <= a <= half and abs(t) <= half

        def hits(x):
            if x["kind"] == "via":
                return inside(x["pts"][0])
            (ax, ay), (bx, by) = x["pts"]
            k = max(1, int(math.hypot(bx - ax, by - ay) / 0.2))
            return any(inside((ax + (bx - ax) * i / k, ay + (by - ay) * i / k)) for i in range(k + 1))

        def movable(n, sup=sup):
            if not n or n.startswith("unconnected-") or n in protect or (want is not None and n not in want and not (sup and _sup_name(n))):
                return False
            return not _kept_net(n) or bool(sup and _sup_name(n) and not _GROUNDISH.match(n))

        def at_held(x):      # a supply's copper at a pin that keeps it (beside an antenna, crystal or pair line)
            return _kept_net(x["net"]) and any(math.hypot(p[0] - h[0], p[1] - h[1]) < 1.2 for p in x["pts"] for h in held)
        gone = [x for x in items if movable(x["net"]) and hits(x) and not at_held(x)]
        if not gone:
            tried.append(f"{side or 'whole chip'}, band {b:g}: nothing to take up")
            continue
        gone_ids = {x["id"] for x in gone}
        ends_gone: dict = {}
        for x in gone:
            for p in x["pts"]:
                ends_gone.setdefault(x["net"], set()).add((round(p[0], 3), round(p[1], 3)))
        targets: dict = {}
        for x in items:      # the loose ends the take-up leaves: where the copper that stays met the copper that comes up
            if x["id"] in gone_ids or x["kind"] != "segment" or x["net"] not in ends_gone:
                continue
            for p in x["pts"]:
                if (round(p[0], 3), round(p[1], 3)) in ends_gone[x["net"]]:
                    targets.setdefault(x["net"], []).append((p[0], p[1], x["layer"]))
        tg = {}
        for net, ends in targets.items():      # a chip net heads for the loose end nearest its pin
            at = pins.get(net)
            tg[net] = min(ends, key=lambda e: math.hypot(e[0] - at[0], e[1] - at[1])) if at else ends[0]
        moved = sorted({x["net"] for x in gone})
        fp = {"escapes": {}, "pins": {}}
        res: dict = {}
        with self.trial() as tr:
            for x in gone:
                with contextlib.suppress(HarnessError):
                    self._edit({"op": "remove", "id": x["id"]})
            self.flush()
            self._geom = None
            left0 = set(self.unrouted())
            try:
                fp = _fan_plan(self, ref, targets=tg, nets=[n for n in moved if n in pins and n not in protect] + [n for n in left0 if n in pins and n not in protect], layers=layers, depths=depths,
                               small=small, near_mm=near_mm, supplies=sup, sides=[side] if side else None, check=True, bus=bus)
                esc = _escape(self, fp["escapes"])
                # a pin whose straight 0.1 mm stub is blocked (a supply's via, a capacitor's pad): a 45-degree leg either
                # way or a via nearer the pad, as a single escape lays it; a pin left without a via is boxed in by its
                # neighbours' vias
                for lv in range(max((len(v_) for v_ in fp["fallback"].values()), default=0)):
                    again = {pin: fp["fallback"][pin][lv] for pin in esc.get("skipped") or {} if lv < len(fp["fallback"].get(pin) or [])}
                    if not again:
                        break
                    esc2 = _escape(self, again)
                    esc["laid"] += esc2["laid"]
                    esc["skipped"] = {**{p_: w_ for p_, w_ in esc["skipped"].items() if p_ not in again}, **(esc2.get("skipped") or {})}
                res["escapes"] = esc
                mine = {n for n, s_ in side_of.items() if not side or s_ == str(side).upper()}
                asked = sorted(set(moved) | (left0 & mine))
                for _k in range(2):      # the nets in the plan's order inside their corridors; what is left gets a second pass
                    with contextlib.suppress(HarnessError):
                        self.fill()      # a supply pin's via joins its plane through the pour, not a track
                    left = [n for n in asked if n in set(self.unrouted())]
                    if not left:
                        break
                    self.route(nets=left, fill=False, keep_rules=True, layers=layers, ground_vias=False, time_s=time_s, ripup="ladder",
                               plan={"paths": {n: v for n, v in fp["paths"].items() if n in left}, "order": [n for n in fp["order"] if n in left]})
            except HarnessError as e:
                res["error"] = str(e)[:160]
            fresh = set(self.unrouted()) - left0
            if fresh:
                with contextlib.suppress(HarnessError):
                    _mend(self, nets=sorted(fresh))
            with contextlib.suppress(HarnessError):
                _drop_unused_escapes(self)      # the escape vias no route used, with their stubs
            with contextlib.suppress(HarnessError):
                self.fix_corners()      # the square bends where the new routes meet the old
            now = _standing(self)
            tr.keep = now[0] < best[0] or (now[0] == best[0] and now[1] < best[1])
            esc = res.get("escapes") or {}
            tried.append(f"{'side ' + str(side).upper() if side else 'whole chip'}, band {b:g}{' with supplies' if sup else ''}{' as buses' if bus else ''}: took up {len(gone)} items of {len(moved)} nets, {len(fp['escapes'])} escapes"
                         + (f" ({len(esc['skipped'])} skipped: {'; '.join(f'{k_} {v_}' for k_, v_ in sorted(esc['skipped'].items()))})" if esc.get("skipped") else "")
                         + (f" ({res['error']})" if res.get("error") else "")
                         + f": open {best[0]} -> {now[0]}, errors {best[1]} -> {now[1]} ({round(_t.time() - t1)} s)")
            say(tried[-1])
        if tr.keep:
            kept.append(tried[-1])
            best = now
            plan_kept.update(fp["pins"])
    self._geom = None
    self.project.note(f"board: laid {ref}'s fan-out again, open connections {start[0]} -> {best[0]}")
    return {"before": start[0], "after": best[0], "tried": tried, "kept": kept, "plan": plan_kept}


def install(Board) -> None:
    Board.design = _design_ranked
    Board.snapshot = _snapshot
    Board.restore = _restore
    Board.score_layout = staticmethod(_layout_score)
    Board.brief = _brief
    Board.fanout = _fanout
    Board.drop_unused_escapes = _drop_unused_escapes
    Board.escape_chips = _escape_chips
    Board.channels = _channels
    Board.escape = _escape
    Board.unbox = _unbox
    Board.untangle = _untangle
    Board.mend = _mend
    Board.fan_plan = _fan_plan
    Board.refan = _refan
    Board.move_pair = _move_pair
    Board.cross = _cross_path
    Board.paths_of = _paths_of
    Board.nudge = _nudge
    Board.drop_supplies = _drop_supplies
    Board.cross_grow = _cross_grow
    Board.repair = _repair
    Board.dogleg_paths = _dogleg_paths
    Board.shorten = _shorten
    Board.straight_paths = _straight_paths


_MCU = re.compile(r"^(STM32|RP2040|RP235|ESP32|ATMEGA|ATTINY|ATSAM|ATXMEGA|AVR\d|NRF5|CH5\d|CH32|GD32|PIC\d|DSPIC|MSP430|EFM32|EFR32|LPC\d|MIMXRT|SAM[DE]\d|R7FA|CC13|CC26|CY8C|PY32|APM32|AT32|HC32|MSPM0)", re.I)
_GPIO_NET = re.compile(r"(^|_)(LED|CS|NCS|EN|ENABLE|ALERT|DRDY|RDY|READY|INT\d*|IRQ|DETECT|DET|FAULT|BUTTON|BTN|KEY|STATUS|BUSY|WAKE|SEL|PG|PGOOD|GOOD|SHDN|STBY|MODE)(_|$|\d)|^(GPIO|IO|P[A-K])\d+$", re.I)
_PERIPH_NET = re.compile(r"SPI|I2C|IIC|UART|USART|USB|SWD|SWC|SWO|JTAG|TCK|TMS|TDI|TDO|FLASH|QSPI|SD_|SDIO|SCL|SDA|SCK|SCLK|MISO|MOSI|CIPO|COPI|TX|RX|CLK|XTAL|OSC|RESET|NRST|BOOT|PWM|ENC|ADC|DAC|CAN|I2S|DP$|DN$|D\+|D-", re.I)


def _gpio_nets(self) -> list:
    """[(ref, [nets])]: for each microcontroller, the nets on its plain GPIO that may trade pins (LEDs, chip selects,
    enables, alerts, buttons), at least two; never a peripheral's signal (SPI, I2C, UART, USB, SWD, flash, clocks,
    timers, ADC) nor a supply."""
    out = []
    for p in self.geometry()["parts"]:
        if not _MCU.match(str(p.get("value") or "")):
            continue
        seen: dict = {}
        for q in p.get("pads") or []:
            n = (q[3] or "")
            if n:
                seen[n] = seen.get(n, 0) + 1
        nets = sorted(n for n, c in seen.items() if c == 1 and not _kept_net(n) and not n.lower().startswith(("unconnected", "net-("))
                      and _GPIO_NET.search(n.lstrip("/")) and not _PERIPH_NET.search(n.lstrip("/")))
        if len(nets) >= 2:
            out.append((p["ref"], nets))
    return out


def _swappable(board) -> list:
    """The refs of the parts that declare interchangeable pins (Swap Groups) or gates (two units of one pin count)."""
    out = []
    for p in board.geometry()["parts"]:
        sizes: dict = {}
        for u in p.get("units") or []:
            sizes[len(u["pins"])] = sizes.get(len(u["pins"]), 0) + 1
        if p.get("swap_groups") or any(n and c > 1 for n, c in sizes.items()):
            out.append(p["ref"])
    return out


# ---------------------------------------------------------------- ranked layout candidates

def _snapshot(self) -> dict:
    """Every item of the board as its full s-expression, by id: what board.restore() puts back."""
    self.flush()
    return dict(self.project.transport.call("snapshot", {}).get("items") or {})


def _restore(self, snap: dict) -> int:
    """Put the board back to a snapshot: items added since are removed, items removed or changed come back as they
    were (parts, tracks, vias, zones, graphics).  The design rules, the layer set-up and the project file stay as they
    are.  Returns how many items changed."""
    now = _snapshot(self)
    changed = {i for i in set(now) & set(snap) if now[i] != snap[i]}
    gone = (set(now) - set(snap)) | changed
    back = (set(snap) - set(now)) | changed
    for i in gone:
        self._edit({"op": "remove", "id": i})
    self.flush()
    for i in back:
        self.add_item(snap[i])
    self.flush()
    self._geom = None
    return len(gone | back)


def _layout_score(out: dict) -> float:
    """One number for a design() result, 100 at best: open connections cost most, then rules errors and review errors,
    then review warnings, vias, track length, board area and a board looser than the owner's (fill under 37 %); a
    refused layout loses 20 more."""
    routed = out.get("routed") or {}
    left = routed.get("left") or {}
    open_n = sum(left.values()) if isinstance(left, dict) else int(left or 0)
    drc = (out.get("drc") or {}).get("errors", 0) or 0
    rv = out.get("review") or {}
    vias = routed.get("vias", out.get("vias", 0)) or 0
    length = routed.get("length_mm", 0) or 0
    size = out.get("size_mm") or [0, 0]
    area = float(size[0]) * float(size[1]) if isinstance(size, (list, tuple)) and len(size) == 2 else 0.0
    fill = (out.get("density") or {}).get("fill")
    loose = 40 * max(0.0, 0.37 - float(fill)) if isinstance(fill, (int, float)) else 0.0      # the owner's boards: 37 to 46 % courtyard
    sc = 100 - 6 * open_n - 2 * drc - 3 * (rv.get("errors", 0) or 0) - 0.5 * (rv.get("warnings", 0) or 0) - 0.02 * vias - 0.002 * length - 0.01 * area - loose
    if out.get("refused"):
        sc -= 20
    return round(max(0.0, sc), 2)


_VARIANTS = [{}, {"edge": "left"}, {"edge": "bottom"}, {"edge": "right"}, {"max_vias": 3}, {"swap_groups": False}, {"untangle": True}, {"edge": "left", "max_vias": 3}]


def _design_ranked(self, *args, candidates=None, **kw) -> dict:
    """board.design(...) with candidates=N (2 to 8) lays the board out N ways and keeps the best (Cadence's and
    Altium's ranked placement / route candidates): each candidate starts from the board as it was, changes one choice
    (the edge the connectors face, the via budget, pin and gate swaps, untangling), runs design() and is scored
    (board.score_layout: open connections, rules and review errors, vias, length, area).  candidates may also be a
    list of argument dicts, one per candidate.  The board ends as the best one; the result is that design() result
    with "candidates": [{rank, choice, score, open, drc, review_errors, vias, length_mm, size_mm, refused}] best first
    and "chosen".  Each candidate costs a whole design() run, so give time_s with it."""
    if not candidates:
        return _design(self, *args, **kw)
    if isinstance(candidates, int):
        n = max(2, min(8, candidates))
        base_edge = kw.get("edge", "top")
        choices = []
        for v in _VARIANTS:
            v = dict(v)
            if v.get("edge") == base_edge:
                v["edge"] = "top"
            if v not in choices:
                choices.append(v)
        choices = choices[:n]
    elif isinstance(candidates, (list, tuple)):
        choices = [dict(c) for c in candidates][:8]
    else:
        raise HarnessError("candidates is a number (2 to 8) or a list of argument dicts")
    start = _snapshot(self)
    refused0 = list(self.project.refused)
    runs = []
    for i, choice in enumerate(choices):
        if i:
            _restore(self, start)
        self.project.refused = list(refused0)
        try:
            out = _design(self, *args, **{**kw, **choice})
        except HarnessError as e:
            runs.append({"choice": choice, "score": 0.0, "error": str(e).split("\n")[0][:200], "out": None, "snap": None, "refused": None})
            continue
        runs.append({"choice": choice, "score": _layout_score(out), "out": out, "snap": _snapshot(self), "refused": list(self.project.refused)})
    ok = [r for r in runs if r["out"] is not None]
    if not ok:
        _restore(self, start)
        self.project.refused = refused0
        raise HarnessError("no candidate finished: " + "; ".join(r.get("error", "") for r in runs))
    ranked = sorted(runs, key=lambda r: -r["score"])
    best = ranked[0]
    if best is not runs[-1] or runs[-1]["out"] is None:
        _restore(self, best["snap"])
    self.project.refused = best["refused"]

    def row(rank, r):
        o = r["out"] or {}
        routed = o.get("routed") or {}
        left = routed.get("left") or {}
        return {"rank": rank, "choice": r["choice"] or "as given", "score": r["score"], "open": sum(left.values()) if isinstance(left, dict) else left,
                "drc": (o.get("drc") or {}).get("errors"), "review_errors": (o.get("review") or {}).get("errors"), "vias": routed.get("vias", o.get("vias")),
                "length_mm": routed.get("length_mm"), "size_mm": o.get("size_mm"), "refused": [x.split(":")[0] for x in (o.get("refused") or [])] or None, "error": r.get("error")}
    out = dict(best["out"])
    out["candidates"] = [{k: v for k, v in row(i + 1, r).items() if v is not None} for i, r in enumerate(ranked)]
    out["chosen"] = best["choice"] or "as given"
    self.project.note(f"board: design(candidates={len(choices)}) kept {out['chosen']} (score {best['score']})")
    return out
