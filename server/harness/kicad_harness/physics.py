"""The physics of a layout as calls: what the copper must do for the board to work.

`board.review()` (rules.py) also runs the layout physics checks of the design engine (web/domains/pcb/ai/review-physics.ts):
antennas, RF feeds, return paths, differential pairs and memory buses, crystals, switching converters, thermal pads,
amplifier inputs, isolation and spacing for the voltage.  The calls here put in the copper those checks ask for:

    board.plan()                    BEFORE placing: what sits beside what, what goes on an edge, widths and order for routing
    board.prepare()                 after placing, before routing: antenna keep-outs and their ground vias
    board.finish()                  after routing: RF fences, thermal vias, stitching
    board.antenna("AE1")            keep-out under and around an antenna on every layer, ground vias along its edge
    board.fence_net("RF_ANT")       ground vias down both sides of a routed net (board.fence(path) does a free path)
    board.thermal_vias("U1")        the via array of an exposed pad
    board.stackup(fab="jlcpcb", layers=4)   the physical stackup of a fabricator's standard build (stackups.py)

`kh.calc` has the sums a layout needs before it is drawn: wavelength and via pitch, the length at which a track is a
transmission line, track width and via count for a current (IPC-2221), conductor spacing for a voltage (IPC-2221
table 6-1), microstrip and stripline impedance, I2C pull-ups, and the routing rules of the common interfaces.
The reference for all of it is server/docs/pcb-design-rules.md (get_design_guide topic "layout").

The methods are attached to Board when the package is imported.
"""
from __future__ import annotations

import contextlib
import os
import math
import re

from . import rules as _rules
from .transport import HarnessError


def _r(v: float) -> float:
    return round(v, 4)


def _plan(self, **plan) -> dict:
    r = self._call("review_design", plan={k: v for k, v in plan.items() if v is not None})
    if r.get("error"):
        raise HarnessError(r["error"])
    return r


def _has_zones(self) -> bool:
    try:
        return bool(self.fill().get("zones"))
    except HarnessError:
        return False


# ---------------------------------------------------------------- review

def _board_review(self, level: str | None = None, rule: str | None = None, limit: int = 40) -> dict:
    """Check the board against the layout checklist and the layout physics (antenna keep-out and ground stitching,
    RF feed, return paths under fast nets, pairs and memory buses, crystal, converter loops, thermal pads, amplifier
    inputs, isolation gaps, spacing for the voltage).  The zones are filled first, because the ground checks read the
    real copper.  Returns what Schematic.review returns."""
    try:
        self.fill()
    except HarnessError:
        pass
    return _rules._review(self, level=level, rule=rule, limit=limit)


# ---------------------------------------------------------------- copper the checks ask for

def _antenna(self, ref: str | None = None, clearance: float | None = None, pitch: float = 1.0, kind: str | None = None,
             size: float | None = None, drill: float | None = None) -> dict:
    """Give an antenna what it needs from the board: a keep-out over its clear area on every copper layer (no pour, no
    track, no via under or beside it) and a row of ground vias, `pitch` mm apart, along the edge of the ground that
    faces it, so the pours of all layers act as one ground instead of radiating against each other.

    ref: the antenna (every part with reference AE.. or ANT.., or an antenna footprint, when left out).
    clearance: how far the clear area reaches beyond the part's courtyard (2 mm by default; take the figure from the
    antenna's datasheet, which is binding).  Where the board edge is within 3 mm the area runs out to the edge.
    kind="patch": a patch antenna (GPS) is the opposite case: it needs unbroken ground under it, so no keep-out is
    added and only the ground around it is stitched.
    Call it after the ground zones exist and before routing, or after routing to add what is missing; it refills
    the zones.  Ground vias already standing in the clear area are taken out; tracks and vias of other nets there are
    listed under "in_the_way" for you to move (board.unroute, then route again: the router keeps vias out of the area).
    Returns {ref: {"keepout": box or None, "vias": n, "no_room": n, "removed": n, "in_the_way": [...], "edge_distance": mm}}."""
    self.flush()
    filled = _has_zones(self)
    plan = _plan(self, what="antenna", ref=ref, clearance=clearance, pitch=pitch, size=size, kind=kind)
    out = {}
    for a in plan["antennas"]:
        box = None
        if not a.get("patch") and not a["has_keepout"]:
            box = a["box"]
            self.keepout(box, tracks=False, name=f"{a['ref']} antenna keep-out")      # the feed itself must get in
            self.flush()
        for vid in a.get("remove") or []:      # ground vias that stood where the clear area now is
            self._edit({"op": "remove", "id": vid})
        self.flush()
        got = _rules._vias_checked(self, plan["net"], [tuple(p) for p in a["vias"]], size, drill) if a["vias"] else {"vias": 0, "removed": 0}
        out[a["ref"]] = {"keepout": box, "vias": got["vias"], "no_room": a["no_room"] + got.get("removed", 0), "edge_distance": a["edge_distance"], "frequency_ghz": a.get("frequency_ghz"),
                         "removed": len(a.get("remove") or []), "in_the_way": a.get("blocked") or []}
        self.project.note(f"board: antenna {a['ref']}: {'keep-out added, ' if box else ''}{got['vias']} ground vias along its edge")
    if filled:
        try:
            self.fill()
        except HarnessError:
            pass
    self._geom = None
    return out


def _fence_net(self, net: str, spacing: float = 2.0, offset: float | None = None, size: float | None = None, drill: float | None = None) -> dict:
    """Ground vias down both sides of a routed net, `spacing` mm apart: the fence of an RF feed or a clock.  Each via
    stands `offset` mm from the track's centre line (by default just clear of it), only where ground is poured on two
    layers and nothing is in the way.  board.fence(path, ...) fences a path you choose instead of a net.
    Returns {"vias", "no_room", "spacing"}."""
    self.flush()
    _has_zones(self)
    plan = _plan(self, what="fence", net=self._net(net), spacing=spacing, offset=offset, size=size)
    got = _rules._vias_checked(self, plan["net"], [tuple(p) for p in plan["vias"]], size, drill) if plan["vias"] else {"vias": 0, "removed": 0}
    out = {"vias": got["vias"], "no_room": plan["no_room"] + got.get("removed", 0), "spacing": plan["spacing"]}
    self.project.note(f"board: fence of {out['vias']} ground vias along {net}")
    return out


def _thermal_vias(self, ref: str | None = None, pitch: float = 1.2, size: float = 0.6, drill: float = 0.3) -> dict:
    """An array of vias in a part's exposed pad (every exposed pad on the board when no part is named), on the pad's
    own net, `pitch` mm apart: the heat path into the planes and, on most parts, the main ground.  The drill stays at
    0.3 mm so the vias do not wick the solder away (TI SLMA002).  Returns {ref: {"pad", "net", "vias", "had"}}."""
    self.flush()
    plan = _plan(self, what="thermal", ref=ref, pitch=pitch, size=size)
    out = {}
    for p in plan["pads"]:
        if not p["net"]:
            out[p["ref"]] = {"pad": p["pad"], "net": "", "vias": 0, "had": p["had"], "note": "the pad is on no net"}
            continue
        got = _rules._vias_checked(self, p["net"], [tuple(q) for q in p["vias"]], size, drill) if p["vias"] else {"vias": 0}
        out[p["ref"]] = {"pad": p["pad"], "net": p["net"], "vias": got["vias"], "had": p["had"]}
    if out:
        self.project.note("board: thermal vias " + ", ".join(f"{k} +{v['vias']}" for k, v in out.items()))
    return out


# ---------------------------------------------------------------- before and after: plan, prepare, finish

def _layout_plan(self, edge: str = "top") -> dict:
    """Work the layout out from the netlist BEFORE anything is placed or routed.  Returns
    {"place": {"near": {ref: ref}, "edges": {ref: side}}, "why": {ref: reason}, "apart": [[ref, ref]],
     "route": {"widths": {net: mm}, "kinds": {net: kind}, "order": [nets]}, "pairs": [...], "notes": [...], "steps": [...]}.

    place: what must sit beside what (each decoupling capacitor at its IC, the crystal and its capacitors at the
    oscillator pins, a converter's inductor and capacitors round the converter, the matching network at the antenna,
    ESD parts at their connector, feedback parts at the amplifier) and what goes on an edge (the antenna, on `edge`).
    Hand it to autoplace: board.autoplace(near=plan["place"]["near"], edges={**plan["place"]["edges"], "J1": "left"}).
    apart: pairs to keep far from each other (the converter's inductor and the antenna or the crystal).
    route: hand it to board.route(**plan["route"]): RF nets at their 50 ohm width, supplies wide, pairs and crystal first.
    notes say what the plan cannot do for you (a stackup that cannot give 50 ohm, a barrier to keep clear); steps is
    the order of the calls.  Call it after board.sync()."""
    self.flush()
    plan = _plan(self, what="layout", edge=edge)
    # the board to build it on, chosen before anything is placed: material, layer count and finish for what is on it
    try:
        from . import stackups as _st
        kinds = set((plan.get("route") or {}).get("kinds", {}).values())
        want = _st.choose(ghz=plan.get("radio_ghz") or None, radio=bool(plan.get("radio_ghz")) or "rf" in kinds, fast=bool(plan.get("pairs")) or "fast" in kinds, fine_pitch=plan.get("fine_pitch"), bga=bool(plan.get("bga")))
        have = _plan(self, what="stackup")
        plan["stackup"] = {"recommended": want["stackup"], "why": want["why"], "now": {"copper_layers": len(have.get("copper_layers") or []), "thickness": have.get("thickness"), "assumed": have.get("assumed"), "flex": have.get("flex")}}
        if not have.get("flex") and want["layers"] > len(have.get("copper_layers") or []):
            plan.setdefault("notes", []).insert(0, f"The board has {len(have.get('copper_layers') or [])} copper layers; this design wants {want['layers']}. " + " ".join(want["why"][:1]) + f" Set it first: board.stackup(fab=\"jlcpcb\", layers={want['layers']}).")
        elif have.get("assumed"):
            plan.setdefault("notes", []).insert(0, "The board has no physical stackup yet, so impedance widths are estimates. Set the fabricator's: board.stackup(fab=\"jlcpcb\", layers=...).")
    except HarnessError:
        pass
    self._layout = plan
    self.project.note(f"board: layout plan: {len(plan['place']['near'])} parts tied to their neighbours, {len(plan['place']['edges'])} on an edge, {len(plan['notes'])} notes")
    return plan


def _prepare(self) -> dict:
    """After placement and the ground zones, before routing: give every antenna its keep-out and the ground vias along
    its edge, so the router never lays copper there.  Returns {"antennas": {...}}."""
    out = {"antennas": {}}
    try:
        out["antennas"] = self.antenna()
    except HarnessError as e:
        if "no antenna" not in str(e):
            raise
    return out


def _finish(self, stitch: float | None = 2.0) -> dict:
    """After routing: what the copper still owes the physics.  Antenna edges get the vias the routing left room for,
    every routed RF net gets its fence, exposed pads get their via arrays, ground is poured on both outer layers where
    it is not yet (two-layer boards too: what the tracks leave free becomes ground), the ground pours are stitched (every
    `stitch` mm; None leaves that out) and the zones are filled again.  Returns what each step added; follow it with
    board.review()."""
    out: dict = {"antennas": {}, "fences": {}, "thermal": {}}
    try:
        out["antennas"] = self.antenna()
    except HarnessError as e:
        if "no antenna" not in str(e):
            raise
    plan = getattr(self, "_layout", None) or _plan(self, what="layout")
    for net, kind in (plan.get("route", {}).get("kinds") or {}).items():
        if kind != "rf":
            continue
        try:
            out["fences"][net] = self.fence_net(net, spacing=max(1.0, min(2.0, (plan.get("radio_ghz") and calc.via_pitch(plan["radio_ghz"] * 1e9)) or 2.0)))["vias"]
        except HarnessError:
            out["fences"][net] = 0      # not routed
    try:
        out["thermal"] = {k: v["vias"] for k, v in self.thermal_vias().items()}
    except HarnessError:
        pass
    # ground on both outer layers: what the tracks leave free becomes ground, and the two pours are stitched into one
    # (stitching vias are wanted; they are not layer changes of a signal)
    try:
        gnd = next((n for n in self.nets() if re.fullmatch(r"/?(GND|AGND|DGND|PGND|VSS)", n, re.I)), None)
        if gnd and self.geometry().get("outline"):
            have = set()
            for z in self._call("get_items", kinds=["zone"]).get("items", []):
                sx = z.get("sexpr", "")
                if "keepout" not in sx and re.search(r'\(net(_name)? "?/?(GND|AGND|DGND|PGND|VSS)"?\)', sx, re.I):
                    have.update(re.findall(r'"([FB]\.Cu)"', sx))
            poured = [l for l in ("F.Cu", "B.Cu") if l not in have]
            for l in poured:
                self.zone(gnd, l)
            if poured:
                self.flush()
                out["ground_poured"] = poured
    except HarnessError:
        pass
    try:      # ground pads that hang on a piece of pour alone get a via to the plane (pads on one piece share it)
        out["ground_pads"] = self.ground_pads()["vias"]
    except HarnessError:
        out["ground_pads"] = 0
    try:      # a supply pad cut off from its pour (a track laid through it) drops into the net's inner plane the same way
        planes = {z["net"] for z in self._zones_of() if any(l.startswith("In") for l in z["layers"]) and not re.fullmatch(r"/?(GND|AGND|DGND|PGND|VSS)", z["net"], re.I)}
        open_now = self.unrouted() or {}
        for n in sorted(planes):
            if open_now.get(n):
                got = self.ground_pads(net=n)["vias"]
                if got:
                    out.setdefault("supply_pads", {})[n] = got
    except HarnessError:
        pass
    if stitch:
        try:
            out["stitching"] = self.stitch(spacing=stitch)["vias"]
        except HarnessError:
            out["stitching"] = 0
    try:      # a supply pour over the net's own plane gets its via array: the current's way down
        pv = self.power_stitch()
        if pv:
            out["power_vias"] = pv
    except HarnessError:
        pass
    try:
        self.fill()
    except HarnessError:
        pass
    return out


# ---------------------------------------------------------------- the sums

C_MM_PER_NS = 299.792458


class calc:      # noqa: N801  (a namespace: kh.calc.wavelength(...))
    """The sums of board design.  Lengths in mm, frequencies in Hz, currents in A, voltages in V, temperatures in K."""

    @staticmethod
    def wavelength(freq_hz: float, er: float = 4.4) -> float:
        """The wavelength in mm of a signal inside a dielectric (FR-4 by default; er=1 for air)."""
        return C_MM_PER_NS * 1e9 / freq_hz / math.sqrt(er)

    @staticmethod
    def via_pitch(freq_hz: float, er: float = 4.4, fraction: float = 20) -> float:
        """The largest gap in mm between stitching or fence vias that still looks like a wall at this frequency:
        a twentieth of a wavelength (a tenth is the outer limit)."""
        return calc.wavelength(freq_hz, er) / fraction

    @staticmethod
    def quarter_wave(freq_hz: float, er_eff: float = 1.0) -> float:
        """The length in mm of a quarter-wave monopole (in air by default; a trace antenna on FR-4 is shorter by
        about the square root of its effective permittivity, 1.5 to 2)."""
        return C_MM_PER_NS * 1e9 / freq_hz / math.sqrt(er_eff) / 4

    @staticmethod
    def critical_length(rise_ns: float, er_eff: float = 3.3, fraction: float = 6) -> float:
        """The track length in mm above which a signal with this rise time must be treated as a transmission line
        (terminated, impedance controlled): a sixth of the edge's length on the board (Johnson and Graham)."""
        return rise_ns * C_MM_PER_NS / math.sqrt(er_eff) / fraction

    @staticmethod
    def knee_frequency(rise_ns: float) -> float:
        """The frequency in Hz below which most of a digital edge's energy lies: 0.5 / rise time."""
        return 0.5 / (rise_ns * 1e-9)

    @staticmethod
    def track_width(amps: float, rise: float = 10.0, oz: float = 1.0, internal: bool = False) -> float:
        """IPC-2221: the track width in mm that carries `amps` with a temperature rise of `rise` kelvin in copper of
        `oz` ounces (35 um per ounce).  Inner layers need about 2.6 times the width of outer ones."""
        k = 0.024 if internal else 0.048
        area_mil2 = (amps / (k * rise ** 0.44)) ** (1 / 0.725)
        return area_mil2 / (oz * 1.378) * 0.0254

    @staticmethod
    def track_current(width: float, rise: float = 10.0, oz: float = 1.0, internal: bool = False) -> float:
        """IPC-2221: the current in A a track of this width carries for the temperature rise."""
        k = 0.024 if internal else 0.048
        return k * rise ** 0.44 * (width / 0.0254 * oz * 1.378) ** 0.725

    @staticmethod
    def via_current(drill: float = 0.3, plating: float = 0.025, rise: float = 10.0) -> float:
        """The current in A one plated via carries (IPC-2221 on the barrel's copper cross section).  A 0.3 mm via with
        25 um plating is good for about 1 A at 10 K; use several for a supply."""
        area_mil2 = math.pi * (drill + plating) * plating / (0.0254 ** 2)
        return 0.048 * rise ** 0.44 * area_mil2 ** 0.725

    @staticmethod
    def vias_for(amps: float, drill: float = 0.3, plating: float = 0.025, rise: float = 10.0) -> int:
        """How many vias a current needs, with one to spare."""
        return int(math.ceil(amps / calc.via_current(drill, plating, rise))) + 1

    @staticmethod
    def spacing(volts: float, where: str = "outer") -> float:
        """IPC-2221 table 6-1: the least spacing in mm between conductors with `volts` (DC or AC peak) between them.
        where: "outer" (under solder mask, column B4), "bare" (no mask, B2), "inner" (B1), "leads" (component leads
        under coating, A6) or "bare leads" (A7).  Mains needs the larger distances of the product's safety standard."""
        col = {"outer": "B4", "bare": "B2", "inner": "B1", "leads": "A6", "bare leads": "A7"}.get(where, where)
        bands = [15, 30, 50, 100, 150, 170, 250, 300, 500]
        table = {"B1": [0.05, 0.05, 0.1, 0.1, 0.2, 0.2, 0.2, 0.2, 0.25], "B2": [0.1, 0.1, 0.64, 0.64, 0.64, 1.25, 1.25, 1.25, 2.5],
                 "B4": [0.075, 0.075, 0.3, 0.3, 0.8, 0.8, 0.8, 0.8, 1.6], "A6": [0.13, 0.13, 0.13, 0.13, 0.4, 0.4, 0.4, 0.4, 0.8],
                 "A7": [0.13, 0.25, 0.4, 0.5, 0.8, 0.8, 0.8, 0.8, 1.5]}
        slope = {"B1": 0.0025, "B2": 0.005, "B4": 0.00305, "A6": 0.00305, "A7": 0.00305}
        if col not in table:
            raise HarnessError('where is "outer", "bare", "inner", "leads" or "bare leads".')
        v = abs(volts)
        for b, s in zip(bands, table[col]):
            if v <= b:
                return s
        return round(table[col][-1] + (v - 500) * slope[col], 3)

    @staticmethod
    def microstrip(width: float, height: float, er: float = 4.4, copper: float = 0.035) -> float:
        """Impedance in ohm of a track on an outer layer, `height` mm above its plane (Hammerstad, with Wheeler's
        thickness correction; within a few percent for 0.1 < w/h < 3)."""
        w, h, t = width, height, copper
        we = w + t / math.pi * (1 + math.log(2 * h / t if w / h > 1 / (2 * math.pi) else 4 * math.pi * w / t)) if t > 0 else w
        u = we / h
        ee = (er + 1) / 2 + (er - 1) / 2 * (1 / math.sqrt(1 + 12 / u) + (0.04 * (1 - u) ** 2 if u < 1 else 0))
        return 60 / math.sqrt(ee) * math.log(8 / u + u / 4) if u <= 1 else 120 * math.pi / (math.sqrt(ee) * (u + 1.393 + 0.667 * math.log(u + 1.444)))

    @staticmethod
    def stripline(width: float, spacing: float, er: float = 4.4, copper: float = 0.035) -> float:
        """Impedance in ohm of a track on an inner layer centred between two planes `spacing` mm apart (IPC-2141)."""
        return 60 / math.sqrt(er) * math.log(4 * spacing / (0.67 * math.pi * (0.8 * width + copper)))

    @staticmethod
    def width_for(ohms: float, height: float, er: float = 4.4, copper: float = 0.035, inner_spacing: float | None = None) -> float | None:
        """The track width in mm that gives an impedance: a microstrip `height` above its plane, or with
        inner_spacing a stripline between planes that far apart.  None when no width from 0.05 to 8 mm does."""
        f = (lambda w: calc.stripline(w, inner_spacing, er, copper)) if inner_spacing else (lambda w: calc.microstrip(w, height, er, copper))
        lo, hi = 0.05, 8.0
        if f(lo) < ohms or f(hi) > ohms:
            return None
        for _ in range(60):
            m = (lo + hi) / 2
            lo, hi = (m, hi) if f(m) > ohms else (lo, m)
        return round((lo + hi) / 2, 3)

    @staticmethod
    def pair(width: float, gap: float, height: float, er: float = 4.4, copper: float = 0.035) -> float:
        """Differential impedance in ohm of an edge-coupled pair on an outer layer (IPC-2141 coupling factor)."""
        return 2 * calc.microstrip(width, height, er, copper) * (1 - 0.48 * math.exp(-0.96 * gap / height))

    @staticmethod
    def i2c_pullup(volts: float = 3.3, bus_pf: float = 100, speed_khz: int = 400) -> dict:
        """The range of I2C pull-up resistors in ohm for a supply, a bus capacitance and a speed: the least keeps the
        sink current at 3 mA (20 mA above 400 kHz), the most meets the rise time (1000, 300, 120 ns)."""
        rise = 1000e-9 if speed_khz <= 100 else 300e-9 if speed_khz <= 400 else 120e-9
        sink = 0.003 if speed_khz <= 400 else 0.02
        lo, hi = (volts - 0.4) / sink, rise / (0.8473 * bus_pf * 1e-12)
        return {"min": round(lo), "max": round(hi), "use": round(min(hi, max(lo * 1.5, hi / 2)), -2)}

    @staticmethod
    def decoupling_resonance(farads: float, nh: float = 1.0) -> float:
        """The frequency in Hz at which a capacitor and its mounting inductance (in nH: about 0.5 for an 0402 with
        vias in the pads' shadow, 1 to 2 for tracks to vias) resonate; above it the capacitor is an inductor."""
        return 1 / (2 * math.pi * math.sqrt(nh * 1e-9 * farads))

    @staticmethod
    def thermal_rise(watts: float, theta_ja: float) -> float:
        """Temperature rise in K of a part that dissipates `watts` with a junction-to-ambient resistance in K/W."""
        return watts * theta_ja

    @staticmethod
    def bend_radius(thickness: float, layers: int = 2, dynamic: bool = False) -> float:
        """The tightest radius in mm for a flex board: 6 x thickness for one layer, 10 x for more, bent once;
        15 x when it flexes in use."""
        from .stackups import bend_radius as _b
        return _b(thickness, layers, dynamic)

    @staticmethod
    def interface(name: str | None = None):
        """The routing rules of an interface: {"impedance", "pair_impedance", "skew_mm", "bus_skew_mm", "max_mm",
        "max_vias", "notes"}.  Names: usb2, usb3, hdmi, displayport, ethernet, pcie, sata, mipi, lvds, can, rs485,
        sdram, ddr1, ddr2, ddr3, ddr4, ddr5, lpddr4, emmc, sd, qspi, spi, i2c, i2s, jtag, rf.  Without a name: the list of names."""
        if name is None:
            return sorted(INTERFACES)
        key = name.lower().replace("-", "").replace("_", "").replace(" ", "").replace(".", "")
        key = _ALIAS.get(key, key)
        if key not in INTERFACES:
            raise HarnessError(f"No rules for {name}. Known: {', '.join(sorted(INTERFACES))}.")
        return dict(INTERFACES[key])


def _i(z=None, zd=None, skew=None, bus=None, mx=None, vias=None, notes=""):
    return {"impedance": z, "pair_impedance": zd, "skew_mm": skew, "bus_skew_mm": bus, "max_mm": mx, "max_vias": vias, "notes": notes}


#: The routing rules of the common interfaces.  The engine's table (review-physics.ts INTERFACES) has the same
#: figures and tests/test_physics.py holds the two together.
INTERFACES = {
    "usb2": _i(45, 90, 1.27, None, 300, 4, "D+ and D- side by side on one layer over unbroken ground; no stubs, no test points; ESD part at the connector; 90 ohm matters above about 50 mm, so on a small board keep the pair short and coupled."),
    "usb3": _i(45, 90, 0.13, None, 140, 2, "SuperSpeed pairs: 100 nF (220 nF for 10 Gbit) AC coupling on each TX track, placed together near the connector; ground vias beside every signal via; clear the plane under the capacitor and connector pads; keep away from the 2.4 GHz antenna (its noise sits at 2.5 GHz)."),
    "hdmi": _i(50, 100, 0.13, 2.5, 100, 2, "Four TMDS pairs, pairs matched to each other within the bus skew; ESD at the connector with flow-through routing; DDC pulled up to 5 V; no stubs."),
    "displayport": _i(50, 100, 0.13, 2.5, 150, 2, "100 nF AC coupling on the main link lanes at the source; AUX pair with its bias resistors."),
    "ethernet": _i(50, 100, 1.27, 2.5, 100, 2, "PHY to magnetics pairs short and symmetric; no copper on any layer under the magnetics between the PHY side and the cable side (the 1.5 kV isolation barrier); Bob Smith termination (75 ohm and 1 nF 2 kV) to chassis; 49.9 ohm terminations at the PHY where its datasheet asks; 25 MHz crystal rules apply."),
    "pcie": _i(42.5, 85, 0.13, None, 250, 2, "85 ohm pairs (100 ohm for Gen1 and Gen2); 100 nF or 220 nF AC coupling on TX; REFCLK is a 100 ohm pair; lanes need not match each other; back-drill or avoid via stubs above 5 Gbit."),
    "sata": _i(50, 100, 0.13, None, 140, 2, "10 nF AC coupling on all four tracks near the connector."),
    "mipi": _i(50, 100, 0.13, 1.0, 250, 2, "CSI-2 and DSI D-PHY: each lane a 100 ohm pair, data lanes matched to the clock lane; no stubs, no test points; keep the flex connector's ground pins beside each pair."),
    "lvds": _i(50, 100, 0.25, 2.5, 300, 2, "100 ohm termination across the pair at the receiver, right at its pins."),
    "can": _i(None, 120, None, None, None, None, "120 ohm across CANH and CANL at each end of the bus only (two 60 ohm with 4.7 nF from the middle to ground is better); common mode choke and TVS at the connector; stubs under 0.3 m at 1 Mbit."),
    "rs485": _i(None, 120, None, None, None, None, "120 ohm at each end of the cable, bias resistors at one place, TVS and series resistance at the connector; isolate the ground on long runs."),
    "sdram": _i(50, None, None, 10.0, 150, 2, "Single data rate SDRAM: every signal matched loosely to the clock, a series resistor (22 to 33 ohm) on the clock and on long lines at the driver, the clock longest or equal, over unbroken ground."),
    "ddr1": _i(50, 100, 0.65, 1.27, 150, 2, "SSTL-2: series (22 ohm) and parallel (50 ohm to VTT) termination on address, command and data unless point to point and short; data matched to its DQS per byte lane; address in a balanced tree (T) to the chips; VREF at half VDDQ, wide and decoupled; the differential clock a 100 ohm pair."),
    "ddr2": _i(50, 100, 0.25, 0.65, 125, 2, "SSTL-18: data uses on-die termination; address, command and control in a balanced tree (T) matched to the clock, with VTT termination for more than two chips; each byte lane on one layer matched to its DQS pair; VREF wide and decoupled."),
    "ddr3": _i(40, 80, 0.13, 0.5, 100, 2, "Data: each byte lane (8 DQ, DM) on one layer matched to its DQS pair; address, command and control routed fly-by from chip to chip in the clock's order, matched to the clock, ended in resistors to VTT; VREF wide, decoupled and quiet; data over ground, never over a split; the processor vendor's DDR layout guide is binding."),
    "ddr4": _i(40, 80, 0.13, 0.25, 100, 2, "As DDR3 with tighter matching; data referenced to ground on both sides where possible; address may reference VDD; point to point data, fly-by address with VTT termination; follow the processor vendor's guide and simulate anything unusual."),
    "ddr5": _i(40, 75, 0.13, 0.13, 75, 2, "Address and command are terminated on the die (no VTT resistors) and trained per pin; data per byte lane matched to its DQS within about a picosecond, with the package's own delays counted in; via stubs back-drilled or avoided, ground vias at every signal via; eight layers or more with data as stripline between grounds, low-loss laminate for long runs; the layout must follow the processor vendor's guide and be simulated."),
    "lpddr4": _i(40, 80, 0.13, 0.25, 50, 2, "Point to point, package under or beside the processor; HDI (via in pad) boards are normal; follow the vendor's reference layout exactly."),
    "emmc": _i(50, None, None, 2.5, 100, 2, "Clock, command and eight data lines matched to the clock; a series resistor (22 to 33 ohm) on the clock at the host; HS400 adds the data strobe and wants about 1 mm matching."),
    "sd": _i(50, None, None, 2.5, 100, 2, "Clock, command and data matched to the clock; pull-ups (10 k to 47 k) on command and data where the host has none; ESD part at the socket; a series resistor on the clock at the host; card detect debounced."),
    "qspi": _i(50, None, None, 2.5, 50, 2, "Flash right beside the processor; clock and data matched; a series resistor on the clock (and 0 ohm places on data) at the driving end; ground on both sides of the clock; nothing fast beside the crystal."),
    "spi": _i(None, None, None, None, 150, None, "Short, with ground beside or under the clock; a series resistor (22 to 47 ohm) at the driver of a clock longer than about 50 mm; one chip select per device, pulled up."),
    "i2c": _i(None, None, None, None, None, None, "Two pull-ups per bus, sized for its capacitance (kh.calc.i2c_pullup); at most 400 pF; keep SDA and SCL away from switch nodes; a buffer or lower speed for cables."),
    "i2s": _i(None, None, None, 5.0, 150, None, "The master clock is a clock: over ground, away from analog audio and the antenna, series resistor at its source; keep digital audio out of the analog section."),
    "jtag": _i(None, None, None, None, 150, None, "A series resistor on the clock at its driver; pull-ups or pull-downs as the chip asks; connector pads the probe can reach; reset on the connector."),
    "rf": _i(50, None, None, None, None, 0, "One width, an outer layer, no via, no stub, bends in arcs or at 135 degrees, unbroken ground on the next layer, ground vias down both sides no more than a twentieth of a wavelength apart, a pi matching network at the antenna or connector."),
}
_ALIAS = {"usb": "usb2", "usb20": "usb2", "usbhs": "usb2", "usb30": "usb3", "usb31": "usb3", "usbss": "usb3", "superspeed": "usb3", "tmds": "hdmi", "dp": "displayport", "edp": "displayport",
          "eth": "ethernet", "rgmii": "ethernet", "mdi": "ethernet", "sgmii": "pcie", "pciexpress": "pcie", "m2": "pcie", "nvme": "pcie", "csi": "mipi", "dsi": "mipi", "mipicsi": "mipi", "mipidsi": "mipi",
          "canfd": "can", "rs422": "rs485", "ddr": "ddr3", "ddr3l": "ddr3", "sdr": "sdram", "ddrsdram": "ddr1", "lpddr2": "ddr2", "lpddr3": "lpddr4", "lpddr5": "lpddr4", "mmc": "emmc", "sdio": "sd", "sdcard": "sd", "microsd": "sd", "ospi": "qspi", "flash": "qspi",
          "spiflash": "qspi", "octospi": "qspi", "iic": "i2c", "twi": "i2c", "swd": "jtag", "audio": "i2s", "antenna": "rf", "rf50": "rf", "lora": "rf", "gps": "rf", "gnss": "rf", "wifi": "rf", "ble": "rf", "bluetooth": "rf"}


def _em(self, antenna: str | None = None, net: str | None = None, source: str | None = None, load: str | None = None, mode: str = "auto",
        band_ghz: tuple | list | None = None, quality: str = "normal", margin: float | None = None, whole_board: bool | None = None,
        farfield: bool = True, wait: float = 120, job: str | None = None, stop: bool = False, model_only: bool = False,
        engine: str = "auto", touchstone: str | None = None) -> dict:
    """The finished board's antenna or RF feed through openEMS (a full-wave FDTD solver): the copper, vias and
    stackup round the antenna and its feed, a 50 ohm port at the chip pin that drives it and the matching parts as
    lumped elements.  Returns {"ok", "verdict": [sentences], "summary": {best_db, best_hz, worst_in_band_db,
    minus10_hz, zin_centre, farfield: {gain_dbi, radiation_efficiency}}, "matching_network", "sweep"}; a feed check
    (no antenna, a chip antenna, or load="J1.1") adds S21 and is solved at once as transmission lines (each track's
    cross-section by the field solver); engine="openems" solves a feed in 3D too.  A 3D run takes minutes: when it is not done within `wait`
    seconds the answer is {"job", "state", "progress"}; board.em(job=...) later gives the answer (wait=0 only starts
    it).  model_only=True says what would be simulated without running it.  Run it last, on the routed and poured
    board; act on the verdict (trim the arm, retune the network, fix the feed width) and run it again.
    touchstone="feed.s2p" also writes the S-parameters as a Touchstone 1.1 file (.s1p for an antenna, .s2p for a
    feed; the 3D solver drives each port in turn for S12 and S22) and returns its path under "touchstone"."""
    args = dict(antenna=antenna, net=net, source=source, load=load, mode=mode, band_ghz=list(band_ghz) if band_ghz else None, quality=quality,
                margin_mm=margin, whole_board=whole_board, farfield=farfield, wait_s=wait, job=job, stop=stop or None, model_only=model_only or None,
                engine=None if engine == "auto" else engine, output="touchstone" if touchstone else None)
    res = self._call("simulate_em", **{k: v for k, v in args.items() if v is not None})
    ts = res.pop("touchstone", None) if isinstance(res, dict) else None
    if touchstone and isinstance(ts, dict) and ts.get("text"):
        with open(touchstone, "w", encoding="utf-8") as f:
            f.write(ts["text"])
        res["touchstone"] = touchstone
    return res


def _write_svgs(res, svg):
    """Write a result's plots: svg="w.svg" writes the first to w.svg and the next ones to w-2.svg, w-3.svg ..."""
    pics = (res.pop("svgs", None) or []) if isinstance(res, dict) else []
    one = res.pop("svg", None) if isinstance(res, dict) else None
    if one and not pics:
        pics = [one]
    if svg and pics:
        stem, ext = os.path.splitext(svg)
        paths = []
        for i, pic in enumerate(pics):
            path = svg if i == 0 else f"{stem}-{i + 1}{ext or '.svg'}"
            with open(path, "w", encoding="utf-8") as f:
                f.write(pic)
            paths.append(path)
        res["svg"] = paths[0]
        if len(paths) > 1:
            res["svgs"] = paths
    return res


def _si_waveform(self, net: str, driver: str | None = None, receivers: list | None = None, models: dict | None = None, corner: str = "typ",
                 freq_mhz: float | None = None, crosstalk: bool = True, aggressors: list | None = None, svg: str | None = None) -> dict:
    """Reflections and crosstalk on a routed net in time (sim/si-wave.ts; Inspect > Signal Integrity, Waveform): the
    net's tracks, vias and series parts as lossless lines from the real stackup, the driver and receivers as IBIS
    models (models={"U1": {"ibis": "part.ibs", "component": "...", "model": "..."}, "*": {"vdd": 1.8, "ron": 30,
    "rise_ns": 0.8}}; a footprint's Sim.Library .ibs field is used when it is in the project folder; otherwise
    interface defaults), and every same-layer neighbour within 0.8 mm as an aggressor (Kb, Kf from a 2D field solve).
    Returns {"ok", "summary", "net", "driver", "receivers": [{pin, delay_rise_ns, delay_fall_ns, overshoot_v, undershoot_v, ringback_margin_v, settle_ns,
    monotonic}], "crosstalk", "findings": [{code, severity, message}], "notes"}; svg="w.svg" writes the waveform plot
    (and w-2.svg the crosstalk).  Act on overshoot and ringback with a series resistor at the driver, on crosstalk
    with more spacing or a ground track."""
    args = dict(mode="waveform", net=net, driver=driver, receivers=receivers, models=models, corner=corner, freq_mhz=freq_mhz,
                crosstalk=None if crosstalk else False, aggressors=aggressors, plot=None if svg else False)
    return _write_svgs(self._call("check_signal_integrity", **{k: v for k, v in args.items() if v is not None}), svg)


def _eye(self, net: str | None = None, rate_gbps: float | None = None, diff: bool | None = None, touchstone: str | None = None, ffe: list | None = None,
         ctle_db: float | None = None, dfe_taps: int | None = None, tx_ami: str | None = None, rx_ami: str | None = None, mask: str | None = None,
         ber: float | None = None, bits: int | None = None, svg: str | None = None, **extra) -> dict:
    """Channel compliance of a fast link (sim/si-channel.ts; Inspect > Signal Integrity, Eye / Channel): the routed
    net (or pair, diff=True) as lossy lines from the stackup (or a measured channel, touchstone="ch.s4p" in the
    project folder), a PRBS through it with Tx FFE taps, a CTLE (ctle_db) and DFE taps, or the settings of an
    IBIS-AMI .ami file (tx_ami / rx_ami), and the eye at the BER (default 1e-12) against the interface's mask
    (usb2, usb3, pcie3, ddr4 ...; mask=).  Returns {"ok", "eye": {height_mv, width_ui, height_at_ber_mv,
    width_at_ber_ui}, "mask", "pass", "margin", "loss_db_nyquist", "equalisation", "findings", "notes"}; svg="eye.svg" writes the eye diagram."""
    args = dict(mode="channel", net=net, rate_gbps=rate_gbps, diff=diff, touchstone=touchstone, ffe=ffe, ctle_db=ctle_db, dfe_taps=dfe_taps,
                tx_ami=tx_ami, rx_ami=rx_ami, mask=mask, ber=ber, bits=bits, plot=None if svg else False, **extra)
    return _write_svgs(self._call("check_signal_integrity", **{k: v for k, v in args.items() if v is not None}), svg)


def _ddr_timing(self, svg: str | None = None, **opts) -> dict:
    """DDR timing of the memory bus (sim/si-ddr.ts; Inspect > Signal Integrity, DDR Timing): the byte lanes, strobes,
    clock and address / command nets found by name, each net's flight time to the memory by the IBIS reference-load
    method, and DQ to DQS skew, setup and hold (tDS / tDH, DDR4's TdIVW mask), address and command to clock (tIS /
    tIH) and pair skew against the JEDEC budget of the speed grade (opts: family="ddr4", rate_mts=2400, controller="U1", memories=["U2"], ...).
    Returns {"ok", "summary", "family", "rate_mts", "timing", "checks" (worst margin first), "nets", "findings"}."""
    args = dict(mode="ddr", plot=None if svg else False, **opts)
    return _write_svgs(self._call("check_signal_integrity", **{k: v for k, v in args.items() if v is not None}), svg)


def _si_check(self, nets: list | None = None, scope: str | None = None, rate_gbps: float | None = None, rates: dict | None = None,
              max_stub: float | None = None, margin: float | None = None, return_via: float | None = None, fill: bool = True) -> dict:
    """The fast nets' signal integrity against the stackup (sim/si-check.ts): every track walked over the copper of
    the layers above and below it for gaps, slots, plane edges, a reference a layer further away and split crossings
    (with or without a stitching capacitor), an antenna's clear area skipped (antenna_mm), a plane voided on purpose
    by a keep-out under an RF feed taking the deeper plane as its reference, and RF feeds checked for a ground via
    fence (rf.fence); a return via (or a capacitor) where a fast net changes layer; every via's
    stub against 300 mil per Gb/s of the net's line rate, with a backdrill planned for each that is too long.
    Returns {"ok", "summary", "nets": [{net, solid_pct, gap_mm, edge_mm, far_mm, splits, worst_stub_mm, ...}],
    "findings": [{rule, level, net, text, at, layer}], "stubs_too_long", "backdrill", "backdrill_edits"}.  The zones
    are filled first (fill=False reads the fills as they are).  board.backdrill() carries the plan out."""
    if fill:
        try:
            self.fill()
        except HarnessError:
            pass
    args = dict(nets=list(nets) if nets else None, scope=scope, rate_gbps=rate_gbps, rates=rates, max_stub_mm=max_stub, margin=margin, return_via_mm=return_via)
    return self._call("check_signal_integrity", **{k: v for k, v in args.items() if v is not None})


def _backdrill(self, nets: list | None = None, rate_gbps: float | None = None, max_stub: float | None = None) -> dict:
    """Backdrill every fast-net via whose stub is too long for its line rate, as board.si_check() plans it: from the
    stub's side through the layer before the one the signal uses, the drill 0.2 mm over the hole.  The drill files
    (board.fab()) then carry a backdrill file for each span (the set_backdrill edit with clear: true
    takes one off).  Returns {"backdrilled": n, "plans": [...], "warnings": [...], "after": board.si_check() summary}."""
    res = self.si_check(nets=nets, rate_gbps=rate_gbps, max_stub=max_stub)
    edits = res.get("backdrill_edits") or []
    for e in edits:
        self._edit(dict(e, if_needed=True), key=f"{e.get('id') or (e.get('x'), e.get('y'))}:{e.get('start')}")
    self.flush()
    after = self.si_check(nets=nets, rate_gbps=rate_gbps, max_stub=max_stub, fill=False) if edits else res
    return {"backdrilled": len(edits), "plans": res.get("backdrill") or [], "warnings": [p["warning"] for p in (res.get("backdrill") or []) if p.get("warning")],
            "after": after.get("summary"), "stubs_left": after.get("stubs_too_long") or []}


def _ir_drop(self, net: str | None = None, source=None, loads: dict | None = None, current: float | None = None, volts: float | None = None,
             max_drop_pct: float | None = None, rise_c: float | None = None, cell: float | None = None, map: str = "drop", layer: str | None = None,
             svg: str | None = None, fill: bool = True, summary: bool = False, limit: int | None = None) -> dict:
    """DC power integrity of a supply net (sim/ir-drop.ts): the copper of every layer (pours, tracks, pads, via
    barrels) solved as a resistor network from its source (a regulator's output pin, else the connector; or source=
    "U2.5" / "U2") to its loads (loads={"U1": 0.25, "U3.7": 0.05} in A, else `current` shared by the load pins).
    Returns {"ok", "summary", "worst": {pad, volts, drop_mv, drop_pct}, "loads", "peak_density": {a_mm2, a_per_mm, at,
    layer}, "tracks" and "vias" (current against IPC-2221), "findings", "power_mw"}.  With no net every supply net
    is solved and summarised.  svg="path.svg" writes the heat map of the drop (map="density": current density).
    summary=True answers the verdict, the worst load and the findings only (a few hundred words); limit caps every list."""
    if fill:
        try:
            self.fill()
        except HarnessError:
            pass
    args = dict(net=net, source=source, loads=loads, current=current, volts=volts, max_drop_pct=max_drop_pct, rise_c=rise_c, cell=cell, map=map, layer=layer,
                summary=summary or None, limit=limit, plot=True if svg else None)
    res = self._call("simulate_power", **{k: v for k, v in args.items() if v is not None})
    pic = res.pop("svg", None) if isinstance(res, dict) else None
    if svg and pic:
        with open(svg, "w", encoding="utf-8") as f:
            f.write(pic)
        res["svg"] = svg
    return res


def _pdn_ac(self, net: str, target_ohm: float | None = None, ripple_pct: float | None = None, transient_a: float | None = None, load: str | None = None,
            f_max: float | None = None, vrm_r: float | None = None, vrm_l_nh: float | None = None, add: list | None = None, suggest: bool = True,
            svg: str | None = None, fill: bool = True) -> dict:
    """AC power integrity of a supply net (sim/pdn-ac.ts; Inspect > Power Integrity, AC Impedance): |Z| at the load
    from 10 kHz to 1 GHz, built from the regulator (vrm_r ohm, vrm_l_nh), every capacitor from the net to ground (ESR,
    ESL by package or its ESR / ESL field, mounting: pad run and via to the plane, and plane spreading inductance to
    the load) and the plane pair's capacitance, against target_ohm (default volts x ripple_pct / transient_a, 5 % of
    1 A).  Returns {"ok", "target_ohm", "over_target", "anti_resonances", "capacitors", "suggestions" (standard MLCCs
    that meet the target, with count), "meets_target_with_suggestions", "plane", "notes"}.  add=[{"value": "100n",
    "package": "0402", "count": 4}] tries capacitors before placing them; svg="z.svg" writes the impedance plot."""
    if fill:
        try:
            self.fill()
        except HarnessError:
            pass
    args = dict(mode="ac", net=net, target_ohm=target_ohm, ripple_pct=ripple_pct, transient_a=transient_a, load=load, f_max=f_max, vrm_r=vrm_r, vrm_l_nh=vrm_l_nh, add=add,
                suggest=None if suggest else False)
    res = self._call("simulate_power", **{k: v for k, v in args.items() if v is not None})
    pic = res.pop("svg", None) if isinstance(res, dict) else None
    if svg and pic:
        with open(svg, "w", encoding="utf-8") as f:
            f.write(pic)
        res["svg"] = svg
    return res


def _thermal(self, powers: dict | None = None, rails: dict | None = None, ambient_c: float | None = None, airflow_ms: float | None = None,
             limits: dict | None = None, theta_jb: dict | None = None, board_max_c: float | None = None, h_top: float | None = None,
             h_bottom: float | None = None, cell: float | None = None, couple: bool = True, layer: str | None = None,
             svg: str | None = None, fill: bool = True) -> dict:
    """The board's steady temperature (sim/thermal.ts; Inspect > Thermal Map): every copper layer solved through the
    stackup (all nets' pours, pads, tracks and via barrels spreading the heat, the laminate between layers, convection
    and radiation to the air from both faces) for the heat of the parts (powers={"U1": 0.8} W, else a part's Power
    field, else a linear regulator's (Vin - Vout) I) and the rails' copper (rails={"3V3": 0.5} A, or {"3V3": {"loads":
    {...}, "source": "U2"}}: the DC drop solve's I^2 R), coupled both ways with the drop (copper's resistance follows
    its temperature; couple=False solves it once cold).  Returns {"ok", "summary", "max": {c, at, layer}, "parts"
    (temp_c against max_c: limits, else the Max Temp field, else 85 C chips / 125 C passives; junction_c with
    theta_jb), "hotspots", "rails" (drop cold and hot), "heat" (W in and to the air), "findings"}.  svg="t.svg"
    writes the heat map of `layer` (default the hottest)."""
    if fill:
        try:
            self.fill()
        except HarnessError:
            pass
    args = dict(mode="thermal", powers=powers, rails=rails, ambient_c=ambient_c, airflow_ms=airflow_ms, limits=limits, theta_jb=theta_jb,
                board_max_c=board_max_c, h_top=h_top, h_bottom=h_bottom, cell=cell, couple=None if couple else False, layer=layer,
                plot=None if svg else False)
    res = self._call("simulate_power", **{k: v for k, v in args.items() if v is not None})
    pic = res.pop("svg", None) if isinstance(res, dict) else None
    if svg and pic:
        with open(svg, "w", encoding="utf-8") as f:
            f.write(pic)
        res["svg"] = svg
    return res


def _thermal3d(self, powers: dict | None = None, rails: dict | None = None, ambient_c: float | None = None, airflow_ms: float | None = None,
               airflow_dir: str | None = None, orientation: str | None = None, resolution: str | None = None, limits: dict | None = None,
               heights: dict | None = None, packages: dict | None = None, heatsinks: list | None = None, cold_plate: dict | None = None,
               clamps: list | None = None, insulate: list | None = None, sweep: dict | None = None, section: dict | None = None,
               profile: dict | None = None, coupling: bool | None = None, board_max_c: float | None = None, fill: bool = True) -> dict:
    """The board and its parts solved in 3D for their steady temperature (pcbnew/analysis/thermal_3d.cpp; Inspect >
    3D Thermal Simulation): every copper layer a slab of its own thickness, the laminate and via barrels between, each
    part a body (Height field, 3D model or class; heights={"J1": 8.5}) with its package inside (packages={"U1": "bga"}:
    chip, leaded, exposed_pad, bga, bare_die, tht, module), heat into the dies (powers={"U1": 0.8} W, else a Power
    field or a linear regulator's (Vin - Vout) I; rails={"3V3": 0.5} A adds the copper's Joule heat), every free face
    losing heat by convection (airflow_ms along airflow_dir, orientation "flat" or "vertical") and radiation, or to
    heatsinks=[{"ref": "U1", "r_sa": 12}], cold_plate={"side": "bottom", "temp_c": 40}, clamps=[{"x", "y", "r", "temp_c"}],
    insulate=["bottom"].  Returns {"ok", "summary", "parts" (junction_c, case_c, board_c, thermal: theta_ja, psi_jt,
    psi_jb, to_board_pct), "coupling" (refs, k_per_w, offset_c: junction = offset + k_per_w x W), "board_max",
    "heat", "findings", "assumed"}; with sweep={"param": "ambient_c", "values": [...]}, section or profile those too."""
    if fill:
        try:
            self.fill()
        except HarnessError:
            pass
    args = dict(mode="thermal3d", powers=powers, rails=rails, ambient_c=ambient_c, airflow_ms=airflow_ms, airflow_dir=airflow_dir,
                orientation=orientation, resolution=resolution, limits=limits, heights=heights, packages=packages, heatsinks=heatsinks,
                cold_plate=cold_plate, clamps=clamps, insulate=insulate, sweep=sweep, section=section, profile=profile,
                coupling=coupling, board_max_c=board_max_c, plot=False)
    return self._call("simulate_power", **{k: v for k, v in args.items() if v is not None})


def _probe(self, x: float, y: float, layer: str | None = None, item: str | None = None, net: str | None = None,
           current: float | None = None, analyses: list | None = None, ambient_c: float | None = None, profile: bool = True,
           auto: bool = True, summary: bool = False, fill: bool = True) -> dict:
    """One point of the board analysed through the stackup (pcbnew/analysis/point_probe.cpp; Inspect > Analyze Point,
    or right-click > Analyze Point): (x, y) in mm, Y down, on `layer` (default the topmost visible copper with an item
    under the point), or on the track, arc, via, pad or zone `item` (uuid); net= and current= (A) override what the
    board says.  Returns {"ok", "at", "item", "net", "stackup" (copper_um, z_mm, line, ref planes with h_mm, er, tand,
    solid_pct), "line" (z0_ohm, zdiff_ohm, er_eff, delay_ps_mm, r_mohm_mm, l_nh_mm, c_pf_mm), "dc" (volts, drop_mv,
    drop_pct, current_a, density_a_mm2, limit_a, over), "thermal" (temp_c, rise_c), "si" (driver, receivers,
    length_mm, flight_ps, gaps_crossed), "profile" (s_mm, probe_s_mm, series V / I / T / Z0, path), "values" (the
    display rows, each with where it came from and whether it is estimated), "assumed", "notes"}.  Currents and powers
    left out come from the design and its datasheets (auto=False: only what is given).  analyses=["dc", "thermal",
    "si"] limits what is run; summary=True drops the display rows and keeps the profile's ends only."""
    if fill:
        try:
            self.fill()
        except HarnessError:
            pass
    args = dict(mode="point", x=x, y=y, layer=layer, item=item, net=net, current=current, analyses=analyses, ambient_c=ambient_c,
                profile=None if profile else False, auto=None if auto else False, summary=summary or None)
    return self._call("simulate_power", **{k: v for k, v in args.items() if v is not None})


def _power_check(self, max_drop_pct: float = 3.0, heal: bool = True, widths=(1.0, 0.8, 0.6, 0.5), edge_mm: float = 1.0) -> dict:
    """The DC drop of every supply rail (board.ir_drop on each, the copper as it is), and for a rail over
    `max_drop_pct` what feeds it badly: its narrow tracks (the solve's current-carrying pieces, widest first that the
    rules allow: `widths` mm, each checked with board.fits before it is laid again), and its tracks that run along the
    board edge (within `edge_mm`, the long way round a board, the FPGA board's +1V0 fed by a track round the whole edge).
    heal=True widens what fits and solves again.  design() runs it after routing and refuses a board whose rail is
    still over the limit (accept=["power.drop"] waives it).
    Returns {"ok", "rails": [{"net", "drop_pct", "ok", "worst", "widened", "edge_mm", "after_pct"}], "notes"}."""
    try:
        self.fill()
    except HarnessError:
        pass
    try:
        res = self._call("simulate_power", plot=False)
    except HarnessError as e:
        return {"ok": True, "rails": [], "notes": [f"no DC drop solve: {str(e).splitlines()[0][:200]}"]}
    rows = res.get("nets") or ([res] if res.get("net") else [])
    out: dict = {"ok": True, "rails": [], "notes": []}
    if res.get("could_not_solve"):
        out["notes"] += [f"{x['net']}: {x['why'][:160]}" for x in res["could_not_solve"]]
    g = None
    for r in rows:
        worst = r.get("worst") or {}
        pct = float(worst.get("drop_pct") or 0)
        rail = {"net": r.get("net"), "drop_pct": round(pct, 2), "ok": pct <= max_drop_pct}
        if worst:
            rail["worst"] = worst.get("pad")
        if rail["ok"]:
            out["rails"].append(rail)
            continue
        net = self._net(str(r.get("net")))
        g = g or self.geometry()
        box = g.get("outline")
        segs = []
        for it in self._call("get_items", net=net, kinds=["segment"]).get("items", []):
            sx = it.get("sexpr", "")
            a = re.search(r"\(start ([\d.\-]+) ([\d.\-]+)\)\s*\(end ([\d.\-]+) ([\d.\-]+)\)", sx)
            wm = re.search(r"\(width ([\d.]+)\)", sx); lm = re.search(r'\(layer "([^"]+)"\)', sx)
            if a and wm and lm:
                segs.append((it["id"], tuple(map(float, a.groups())), float(wm.group(1)), lm.group(1), sx))
        if box and len(box) == 4:
            x0, y0, x1, y1 = box
            def near_edge(c):
                return all(min(abs(px - x0), abs(px - x1)) <= edge_mm for px in (c[0], c[2])) or all(min(abs(py - y0), abs(py - y1)) <= edge_mm for py in (c[1], c[3]))
            along = sum(math.hypot(c[2] - c[0], c[3] - c[1]) for _, c, _, _, _ in segs if near_edge(c))
            if along > 5:
                rail["edge_mm"] = round(along, 1)
        if heal:
            widened = 0
            for sid, c, w, layer, sx in sorted(segs, key=lambda t: t[2]):
                for nw in widths:
                    if nw <= w + 1e-6:
                        break
                    try:
                        ok = bool(self.fits(net, track=[(c[0], c[1]), (c[2], c[3])], layer=layer, width=nw).get("fits"))
                    except HarnessError:
                        ok = False
                    if ok:
                        self._edit({"op": "remove", "id": sid})
                        self.add_item(re.sub(r'\s*\(uuid "[^"]*"\)', "", re.sub(r"\(width [\d.]+\)", f"(width {nw:g})", sx, count=1)))
                        self.flush()
                        widened += 1
                        break
            if widened:
                rail["widened"] = widened
                with contextlib.suppress(HarnessError):
                    self.fill()
                with contextlib.suppress(HarnessError):
                    again = self._call("simulate_power", net=r.get("net"), plot=False)
                    rail["after_pct"] = round(float((again.get("worst") or {}).get("drop_pct") or 0), 2)
                    rail["ok"] = rail["after_pct"] <= max_drop_pct
        if not rail["ok"]:
            out["ok"] = False
            why = []
            if rail.get("edge_mm"):
                why.append(f"{rail['edge_mm']} mm of its track runs along the board edge")
            why.append("feed it from a plane or a pour under its loads (board.zone with a box, or an inner-layer plane), with a via array at the source")
            rail["fix"] = "; ".join(why)
        out["rails"].append(rail)
    bad = [x for x in out["rails"] if not x["ok"]]
    self.project.note("board: DC drop " + (", ".join(f"{x['net']} {x.get('after_pct', x['drop_pct'])} %" for x in bad) + f" over {max_drop_pct:g} %" if bad
                                           else f"of {len(out['rails'])} rails within {max_drop_pct:g} %"))
    return out


def install(Project, Schematic, Board) -> None:      # noqa: ARG001
    Board.em = _em
    Board.si_check = _si_check
    Board.si_waveform = _si_waveform
    Board.eye = _eye
    Board.ddr_timing = _ddr_timing
    Board.backdrill = _backdrill
    Board.ir_drop = _ir_drop
    Board.power_check = _power_check
    Board.pdn_ac = _pdn_ac
    Board.thermal = _thermal
    Board.thermal3d = _thermal3d
    Board.probe = _probe
    Board.review = _board_review
    Board.plan = _layout_plan
    Board.prepare = _prepare
    Board.finish = _finish
    Board.antenna = _antenna
    Board.fence_net = _fence_net
    Board.rf_feeds = _rf_feeds
    Board.thermal_vias = _thermal_vias


# ---------------------------------------------------------------- RF feeds built to their impedance

def _chain(segs):
    """Order a net's track pieces into runs from end to end: [[(x, y), ...], ...].  A run ends where three or more
    pieces meet (a tee, a short leg into a pad at a bend): rounding that bend would leave the third piece hanging."""
    key = lambda p: (round(p[0], 3), round(p[1], 3))   # noqa: E731
    left = [list(s) for s in segs]; runs = []
    meet: dict = {}
    for s in left:
        for p in s:
            meet[key(p)] = meet.get(key(p), 0) + 1
    through = lambda p: meet.get(key(p), 0) == 2       # noqa: E731
    while left:
        a, b = left.pop(0); run = [a, b]
        grew = True
        while grew:
            grew = False
            for i, (c, d) in enumerate(left):
                if key(c) == key(run[-1]) and through(c): run.append(d)
                elif key(d) == key(run[-1]) and through(d): run.append(c)
                elif key(d) == key(run[0]) and through(d): run.insert(0, c)
                elif key(c) == key(run[0]) and through(c): run.insert(0, d)
                else: continue
                left.pop(i); grew = True; break
        out = [run[0]]
        for p in run[1:]:
            if math.hypot(p[0] - out[-1][0], p[1] - out[-1][1]) > 1e-4:
                out.append(p)
        # drop points on a straight line
        pts = [out[0]]
        for i in range(1, len(out) - 1):
            ax, ay = out[i][0] - pts[-1][0], out[i][1] - pts[-1][1]; bx, by = out[i + 1][0] - out[i][0], out[i + 1][1] - out[i][1]
            if abs(ax * by - ay * bx) > 1e-6 * (math.hypot(ax, ay) * math.hypot(bx, by) + 1e-12):
                pts.append(out[i])
        pts.append(out[-1]); runs.append(pts)
    return runs


def _rounded(pts, w):
    """A run with every bend turned into an arc of radius about three track widths (less where the run is short):
    [("seg", a, b) | ("arc", a, mid, b)].  Stubs shorter than the width (the router's short leg into a pad centre) are
    folded into the leg next to them first, so they do not become slivers and tiny arcs."""
    pts = list(pts)
    while len(pts) > 2:
        legs = [math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) for i in range(len(pts) - 1)]
        k = min(range(len(legs)), key=legs.__getitem__)
        if legs[k] >= w:
            break
        # a stub at an end runs from the pad centre to a point still on the pad: end the track there instead, so
        # the long leg stays straight; a stub inside the run loses its inner corner
        del pts[0 if k == 0 else (len(pts) - 1 if k == len(legs) - 1 else k)]
    out, cur = [], pts[0]
    for i in range(1, len(pts) - 1):
        p0, p1, p2 = pts[i - 1], pts[i], pts[i + 1]
        u = (p0[0] - p1[0], p0[1] - p1[1]); v = (p2[0] - p1[0], p2[1] - p1[1]); lu, lv = math.hypot(*u), math.hypot(*v)
        cosang = max(-1.0, min(1.0, (u[0] * v[0] + u[1] * v[1]) / (lu * lv)))
        theta = math.acos(cosang)                 # the angle inside the corner
        turn = math.pi - theta
        if turn < math.radians(3):
            continue
        want = 3 * w
        d = want / math.tan(theta / 2)            # how far the arc starts from the corner
        d = min(d, (lu if i == 1 else lu / 2) * 0.95, (lv if i == len(pts) - 2 else lv / 2) * 0.95)
        r = d * math.tan(theta / 2)
        a = (p1[0] + u[0] / lu * d, p1[1] + u[1] / lu * d); b = (p1[0] + v[0] / lv * d, p1[1] + v[1] / lv * d)
        bis = (u[0] / lu + v[0] / lv, u[1] / lu + v[1] / lv); lb = math.hypot(*bis)
        c = (p1[0] + bis[0] / lb * r / math.sin(theta / 2), p1[1] + bis[1] / lb * r / math.sin(theta / 2))
        m = (c[0] - bis[0] / lb * r, c[1] - bis[1] / lb * r)
        if math.hypot(a[0] - cur[0], a[1] - cur[1]) > 1e-4:
            out.append(("seg", cur, a))
        out.append(("arc", a, m, b, p1)); cur = b
    out.append(("seg", cur, pts[-1]))
    return out


def _seg_dist(p, a, b):
    ax, ay = b[0] - a[0], b[1] - a[1]; L = ax * ax + ay * ay
    t = 0 if L == 0 else max(0.0, min(1.0, ((p[0] - a[0]) * ax + (p[1] - a[1]) * ay) / L))
    return math.hypot(p[0] - a[0] - t * ax, p[1] - a[1] - t * ay)


def _seg_seg(a, b, c, d):
    """Distance between segments a-b and c-d (0 when they cross)."""
    def cross(o, p, q):
        return (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0])
    d1, d2, d3, d4 = cross(c, d, a), cross(c, d, b), cross(a, b, c), cross(a, b, d)
    if ((d1 > 0) != (d2 > 0)) and ((d3 > 0) != (d4 > 0)) and d1 and d2 and d3 and d4:
        return 0.0
    return min(_seg_dist(a, c, d), _seg_dist(b, c, d), _seg_dist(c, a, b), _seg_dist(d, a, b))


def _in_poly(p, poly):
    inside = False
    for i in range(len(poly)):
        (x0, y0), (x1, y1) = poly[i - 1], poly[i]
        if (y0 > p[1]) != (y1 > p[1]) and p[0] < x0 + (p[1] - y0) * (x1 - x0) / (y1 - y0):
            inside = not inside
    return inside


def _seg_poly(a, b, poly):
    """Distance from segment a-b to a filled polygon (0 when it touches or lies inside)."""
    if _in_poly(a, poly) or _in_poly(b, poly):
        return 0.0
    return min(_seg_seg(a, b, poly[i - 1], poly[i]) for i in range(len(poly)))


def _pad_poly(q):
    """A pad row of get_geometry ([number, x, y, net, w, h, rot]) as its rotated rectangle."""
    x, y, w, h = q[1], q[2], q[4] or 0, q[5] or 0
    t = math.radians(-(q[6] if len(q) > 6 and q[6] else 0)); c, s = math.cos(t), math.sin(t)
    return [(x + dx * c - dy * s, y + dx * s + dy * c) for dx, dy in ((-w / 2, -h / 2), (w / 2, -h / 2), (w / 2, h / 2), (-w / 2, h / 2))]


_TRACK = re.compile(r"\((?:start|mid|end) ([\d.\-]+) ([\d.\-]+)\)")


def _copper_of(self, skip_net: str):
    """Other nets' copper as (layer or None for every layer, kind, geometry, net): pads as rectangles, track pieces as
    (a, b, half width), vias as (centre, radius).  Arcs go as their two chords."""
    out = []
    with contextlib.suppress(HarnessError, KeyError, TypeError):
        for p_ in self.geometry()["parts"]:
            for q in p_["pads"]:
                if len(q) > 5 and q[3] != skip_net and q[4] and q[5]:
                    out.append((None, "poly", _pad_poly(q), q[3]))
    for it in self._all_items(["segment", "arc", "via"]):
        sx = it.get("sexpr") or ""
        nm = re.search(r'\(net "((?:[^"\\]|\\.)*)"\)', sx); net = nm.group(1) if nm else ""
        if net == skip_net:
            continue
        if sx.startswith("(via"):
            at = re.search(r"\(at ([\d.\-]+) ([\d.\-]+)\)", sx); sz = re.search(r"\(size ([\d.]+)", sx)
            if at and sz:
                out.append((None, "via", ((float(at.group(1)), float(at.group(2))), float(sz.group(1)) / 2), net))
            continue
        lay = re.search(r'\(layer "([^"]+)"\)', sx); wd = re.search(r"\(width ([\d.]+)\)", sx)
        pts = [(float(a), float(b)) for a, b in _TRACK.findall(sx)]
        if sx.startswith("(arc") and len(pts) == 3:
            pts = _arc_pts(*pts)
        if lay and wd and len(pts) >= 2:
            for i in range(len(pts) - 1):
                out.append((lay.group(1), "seg", (pts[i], pts[i + 1], float(wd.group(1)) / 2), net, it["id"]))
    return out


def _arc_pts(a, m, b, n=8):
    """Points along the arc through a, m and b (n pieces), so chords follow it within a micron or so."""
    ax, ay, bx, by, cx, cy = a[0], a[1], m[0], m[1], b[0], b[1]
    d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by))
    if abs(d) < 1e-12:
        return [a, b]
    ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d
    uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d
    r = math.hypot(ax - ux, ay - uy); t0, tm, t1 = (math.atan2(p[1] - uy, p[0] - ux) for p in (a, m, b))
    span = (t1 - t0) % (2 * math.pi)
    if (tm - t0) % (2 * math.pi) > span:      # the arc runs the other way round
        span -= 2 * math.pi
    return [(ux + r * math.cos(t0 + span * i / n), uy + r * math.sin(t0 + span * i / n)) for i in range(n + 1)]


def _room(a, b, layer, copper, clr):
    """The widest track along a-b on `layer` that keeps `clr` from all of `copper`."""
    best = math.inf
    for c in copper:
        if c[0] is not None and c[0] != layer:
            continue
        if c[1] == "poly":
            d = _seg_poly(a, b, c[2])
        elif c[1] == "via":
            d = _seg_dist(c[2][0], a, b) - c[2][1]
        else:
            d = _seg_seg(a, b, c[2][0], c[2][1]) - c[2][2]
        best = min(best, 2 * (d - clr))
    return best


def _clear_stitching(self, segs, reach):
    """Take out the free-standing ground vias (stitching, no track ending on them) within `reach` of the feed, so
    the fence can stand at its own pitch instead of in the gaps an earlier stitch grid left.  Returns how many."""
    gnd = self._net("GND")
    ends = set()
    for it in self._all_items(["segment", "arc"], net=gnd):
        for m in re.finditer(r"\((?:start|end) ([\d.\-]+) ([\d.\-]+)\)", it["sexpr"]):
            ends.add((round(float(m.group(1)), 3), round(float(m.group(2)), 3)))
    n = 0
    for v in self._all_items(["via"], net=gnd):
        m = re.search(r"\(at ([\d.\-]+) ([\d.\-]+)\)", v["sexpr"])
        if not m:
            continue
        c = (float(m.group(1)), float(m.group(2)))
        if (round(c[0], 3), round(c[1], 3)) in ends or not any(_seg_dist(c, a, b) < reach for a, b in segs):
            continue
        self._edit({"op": "remove", "id": v["id"]}); n += 1
    self.flush()
    return n


def _rf_feeds(self, net: str | None = None, impedance: float = 50, min_width: float = 0.3, fence: bool = True,
              spacing: float = 0.75, round_bends: bool = True) -> dict:
    """Build every RF / antenna feed (or `net`) to its impedance from the board's own stackup, the way the owner's
    boards do: the width is solved with a 2D field solver as grounded coplanar (the ground pour beside it, at the
    pour's clearance) over the nearest plane; when that is narrower than `min_width`, the planes under the feed are cut
    away (keep-outs on those layers) down to a deeper reference and the width solved again.  The feed is then laid at
    that width with its bends as arcs, and fenced with ground vias down both sides every `spacing` mm.
    Run it after routing, before the final fill.  Returns per feed the width, impedance, reference, voided layers and
    the fence."""
    self.flush()
    try:
        plan = _plan(self, what="rf_feed", net=net, impedance=impedance, min_width=min_width)
    except HarnessError as err:
        if net is None and "No routed RF" in str(err):
            return {"feeds": []}
        raise
    out = []
    for f in plan.get("feeds", []):
        if "width" not in f:
            out.append(f); continue
        full = f.get("full_net") or f["net"]; w = f["width"]; layer = f["layer"]
        # never wider than the narrowest pad it lands on: a wide feed on a small pad (a filter part, a fine-pitch module
        # pad) runs into the pads beside it; a big through-hole antenna pin at the other end does not make room
        with contextlib.suppress(HarnessError, KeyError, IndexError, TypeError):
            sizes = [min(q[4], q[5]) for p_ in self.geometry()["parts"] for q in p_["pads"] if q[3] == full and len(q) > 5 and q[4] and q[5]]
            if sizes and w > min(sizes) + 1e-6:
                f["note"] = (f.get("note", "") + f" width {w:.3f} mm capped to the {min(sizes):.3f} mm pad it lands on").strip()
                w = f["width"] = round(min(sizes), 3)
        for poly in f.get("void_polygons") or []:
            self.keepout([tuple(p) for p in poly], layers=f["voided"], tracks=True, vias=False, copper=True, name=f"RF feed {f['net']}")
        self.flush()
        items = [it for it in self._all_items(["segment", "arc"], net=full)]
        segs = []
        for it in items:
            m = re.search(r"\(start ([\d.\-]+) ([\d.\-]+)\).*?\(end ([\d.\-]+) ([\d.\-]+)\)", it["sexpr"], re.S)
            lay = re.search(r'\(layer "([^"]+)"\)', it["sexpr"])
            if m and lay and lay.group(1) == layer:
                x0, y0, x1, y1 = map(float, m.groups()); segs.append(((x0, y0), (x1, y1)))
                self._edit({"op": "remove", "id": it["id"]})
        nm = self._net(full)
        # the width it was routed at: always clear, so a piece never necks below it
        w0 = min([float(x) for it in items for x in re.findall(r"\(width ([\d.]+)\)", it["sexpr"])] or [w])
        rl0 = self.rules(); clr = max(rl0.get("clearance") or 0.1, ((rl0.get("net_classes") or {}).get("Default") or {}).get("clearance") or 0)
        # the planes cut away under the feed: another net's track there now runs through a keep-out; it is laid again
        voids = [[tuple(p) for p in poly] for poly in f.get("void_polygons") or []]
        copper = _copper_of(self, nm)
        moved = sorted({c[3] for c in copper if c[1] == "seg" and c[0] in (f.get("voided") or []) and c[3]
                        and any(_seg_poly(c[2][0], c[2][1], v) <= c[2][2] for v in voids)})
        if moved:
            gnd = None
            with contextlib.suppress(HarnessError, KeyError):
                gnd = self._net("GND")
            # the ground net keeps its stitching: only its pieces inside the cut-away are taken up
            for c in copper:
                if c[1] == "seg" and c[3] == gnd and c[0] in (f.get("voided") or []) and any(_seg_poly(c[2][0], c[2][1], v) <= c[2][2] for v in voids):
                    self._edit({"op": "remove", "id": c[4]})
            if [n_ for n_ in moved if n_ != gnd]:
                self.unroute(*[n_ for n_ in moved if n_ != gnd])
            self.flush()
            copper = _copper_of(self, nm)
        necked = 0
        def neck_room(p):
            ap = [p[1], p[2]] if p[0] == "seg" else _arc_pts(p[1], p[2], p[3])
            return min(_room(a, b, layer, copper, clr + 0.002) for a, b in zip(ap, ap[1:]))
        for run in _chain(segs):
            parts = _rounded(run, w) if round_bends else [("seg", run[i], run[i + 1]) for i in range(len(run) - 1)]
            # a rounded bend cuts inside the corner the router laid: where that brings it nearer other copper than
            # even the routed width allows, the bend keeps the router's corner
            flat = []
            for p in parts:
                if p[0] == "arc" and neck_room(p) < w0 - 1e-6:
                    flat += [("seg", p[1], p[4]), ("seg", p[4], p[3])]
                else:
                    flat.append(p)
            for p in flat:
                # a piece that passes another net's pad or track closer than the clearance at the full width keeps
                # the widest width that fits there (a neck into the pad), never less than it was routed at
                room = neck_room(p)
                pw = w if room >= w else max(w0, math.floor(room * 1000) / 1000)
                necked += pw < w
                if p[0] == "seg":
                    self.add_item(f'(segment (start {_r(p[1][0])} {_r(p[1][1])}) (end {_r(p[2][0])} {_r(p[2][1])}) (width {_r(pw)}) (layer "{layer}") (net "{nm}"))')
                else:
                    self.add_item(f'(arc (start {_r(p[1][0])} {_r(p[1][1])}) (mid {_r(p[2][0])} {_r(p[2][1])}) (end {_r(p[3][0])} {_r(p[3][1])}) (width {_r(pw)}) (layer "{layer}") (net "{nm}"))')
        self.flush()
        if necked:
            f["note"] = (f.get("note", "") + f" {necked} piece(s) necked beside other copper").strip()
        if moved:
            # the nets taken out of the cut-away planes, laid again round the keep-outs and the finished feed
            r_ = self.route(nets=moved, fill=False)
            f["rerouted"] = {"nets": moved, "left": r_.get("left") or {}}
        row = {k: f[k] for k in ("net", "layer", "width", "gap", "impedance", "model", "reference", "voided", "note", "rerouted") if k in f}
        if fence:
            try:
                rl = self.rules(); dc = (rl.get("net_classes") or {}).get("Default", {})
                vd, dr = dc.get("via_diameter") or 0.45, dc.get("via_drill") or 0.2
                hc = rl.get("hole_clearance") or 0.25          # copper to the via's hole, KiCad's default when unset
                off = w / 2 + max(max(f.get("gap") or 0.1, 0.1) + vd / 2, hc + dr / 2) + 0.05
                row["cleared"] = _clear_stitching(self, segs, off + vd / 2 + hc + dr / 2)
                row["fence"] = self.fence_net(full, spacing=spacing, offset=off, size=vd)
            except HarnessError as err:
                row["fence"] = {"error": str(err)}
        out.append(row)
    self.fill()
    self.project.note("board: RF feeds " + "; ".join(f"{r['net']} {r.get('width')} mm, {r.get('impedance')} ohm" for r in out if r.get("width")))
    return {"feeds": out}
