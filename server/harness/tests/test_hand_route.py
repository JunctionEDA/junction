"""Hand routing by decision (pcbnew/analysis/hand_route.cpp, hand_tune.cpp): the streets of a grid array, a bus put
in planar order with pin swaps, ordered lanes laid exactly with every clash in one answer, a group tuned to one flight
time, pour islands, and a second tune on one stretch replacing the first.  The board is a small memory bus between two
grid arrays with their dogbone vias laid and nothing routed.  Needs Node and the built engine; skipped without them."""
import json
import os
import shutil
import tempfile
import unittest

import kicad_harness as kh

LAYERS = ('(layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (8 "In3.Cu" signal) (10 "In4.Cu" signal) (2 "B.Cu" signal) '
          '(5 "F.SilkS" user) (1 "F.Mask" user) (25 "Edge.Cuts" user))')
PRO = {"board": {"design_settings": {"rules": {"min_clearance": 0.09, "min_track_width": 0.09, "min_via_diameter": 0.4, "min_via_annular_width": 0.05,
                                               "min_through_hole_diameter": 0.2, "min_hole_clearance": 0.2, "min_hole_to_hole": 0.25,
                                               "min_copper_edge_clearance": 0.3}}},
       "net_settings": {"classes": [{"name": "Default", "clearance": 0.1, "track_width": 0.1, "via_diameter": 0.4, "via_drill": 0.2, "diff_pair_width": 0.1,
                                     "diff_pair_gap": 0.1, "diff_pair_via_gap": 0.25, "microvia_diameter": 0.3, "microvia_drill": 0.1, "wire_width": 6,
                                     "bus_width": 12, "line_style": 0, "priority": 2147483647}], "meta": {"version": 4}},
       "meta": {"filename": "p.kicad_pro", "version": 3}}
ROWS = "ABCDEFGH"
DATA = [f"DQ{i}" for i in range(6)] + ["DQS0_P", "DQS0_N"]
MEM_AT, FPGA_AT = (20.0, 20.0), (40.0, 20.0)


def array(ref, at, pitch, pad, assign):
    out = (f'(footprint "Package_BGA:{ref}" (layer "F.Cu") (uuid "fp-{ref}") (at {at[0]} {at[1]}) (property "Reference" "{ref}" (at 0 -6) (layer "F.SilkS") '
           f'(uuid "r-{ref}")) (property "Value" "BGA" (at 0 6) (layer "F.SilkS") (uuid "v-{ref}") (hide yes)) (attr smd)')
    for name, net in assign.items():
        r, c = ROWS.index(name[0]), int(name[1:])
        x, y = (c - 3.5) * pitch, (r - 3.5) * pitch
        out += f' (pad "{name}" smd circle (at {x:.4f} {y:.4f}) (size {pad} {pad}) (layers "F.Cu" "F.Mask") (net "{net}") (uuid "p-{ref}-{name}"))'
    return out + ")"


def dogbones(ref, at, pitch, assign):
    out = []
    for name, net in assign.items():
        if net in ("GND", "+1V35"):
            continue
        r, c = ROWS.index(name[0]), int(name[1:])
        px, py = at[0] + (c - 3.5) * pitch, at[1] + (r - 3.5) * pitch
        out.append(f'(segment (start {px:.4f} {py:.4f}) (end {px + pitch / 2:.4f} {py + pitch / 2:.4f}) (width 0.1) (layer "F.Cu") (net "{net}") (uuid "d-{ref}-{name}"))')
        out.append(f'(via (at {px + pitch / 2:.4f} {py + pitch / 2:.4f}) (size 0.4) (drill 0.2) (layers "F.Cu" "B.Cu") (net "{net}") (uuid "dv-{ref}-{name}"))')
    return out


def bus_board(fpga_order):
    """Memory U2 (0.8 mm) west, FPGA U1 (1.0 mm) east; one data net a row on the facing columns, supplies elsewhere."""
    mem, fpga = {}, {}
    for r in range(8):
        for c in range(1, 7):
            supply = "GND" if (r + c) % 2 else "+1V35"
            mem[f"{ROWS[r]}{c}"] = DATA[r] if c == 6 else supply
            fpga[f"{ROWS[r]}{c}"] = fpga_order[r] if c == 1 else supply
    items = [array("U2", MEM_AT, 0.8, 0.4, mem), array("U1", FPGA_AT, 1.0, 0.45, fpga)] + dogbones("U2", MEM_AT, 0.8, mem) + dogbones("U1", FPGA_AT, 1.0, fpga)
    items.append('(gr_rect (start 5 5) (end 55 35) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))')
    items.append('(zone (net "GND") (net_name "GND") (layer "In1.Cu") (uuid "z-gnd") (hatch edge 0.5) (connect_pads (clearance 0.15)) (min_thickness 0.15) '
                 '(fill yes (thermal_gap 0.2) (thermal_bridge_width 0.25)) (polygon (pts (xy 5.5 5.5) (xy 54.5 5.5) (xy 54.5 34.5) (xy 5.5 34.5))))')
    nets = ["GND", "+1V35"] + DATA
    return ('(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) ' + LAYERS + ' (setup (pad_to_mask_clearance 0)) '
            + " ".join(f'(net {i + 1} "{n}")' for i, n in enumerate(nets)) + " " + " ".join(items) + ")\n")


class HandRoute(unittest.TestCase):
    def open(self, fpga_order=None, extra=""):
        self.dir = tempfile.mkdtemp(prefix="kh-hand-")
        text = bus_board(fpga_order or DATA)
        if extra:
            text = text.rstrip()[:-1] + extra + ")\n"
        with open(os.path.join(self.dir, "p.kicad_pcb"), "w", encoding="utf-8") as f:
            f.write(text)
        with open(os.path.join(self.dir, "p.kicad_pro"), "w", encoding="utf-8") as f:
            json.dump(PRO, f)
        try:
            self.project = kh.open(self.dir)
        except (kh.HarnessError, OSError) as e:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.skipTest(f"the design engine is not available: {e}")
        self.addCleanup(lambda: (self.project.close(), shutil.rmtree(self.dir, ignore_errors=True)))
        b = self.project.board()
        try:
            b.streets("U2")
        except kh.HarnessError as e:
            if "unknown" in str(e).lower() or "kind" in str(e).lower():
                self.skipTest(f"the engine build has no hand routing yet: {e}")
            raise
        return b

    def errors(self, b):
        c = b.check(limit=20)
        return {k: v for k, v in (c.get("kinds") or c.get("errors_by_kind") or {}).items() if k in ("clearance", "shorting_items", "tracks_crossing", "hole_clearance", "copper_edge_clearance")}

    def test_streets_between_the_via_rows(self):
        b = self.open()
        s = b.streets("U2")
        self.assertEqual(s["grid"]["cols"], 6)
        inner = [st for st in s["streets"] if st["along"] == "x" and st["between"] == "vias" and "In2.Cu" in st["layers"]]
        self.assertTrue(inner)
        self.assertTrue(all(st["layers"]["In2.Cu"]["tracks"] == 1 for st in inner), [st["layers"]["In2.Cu"] for st in inner][:3])
        self.assertTrue(any(sp["net"] == "GND" for sp in s["supplies"]))

    def test_planar_order_swaps_the_pins_into_line(self):
        scrambled = [DATA[i] for i in (3, 0, 5, 1, 4, 2, 6, 7)]
        b = self.open(scrambled)
        r = b.planar_order("U1", "U2", layers=["In2.Cu", "In3.Cu"], swap={"U1": [DATA[:6]]})
        self.assertGreater(r["crossings_before"], 0)
        self.assertEqual(r["crossings_after"], 0)
        self.assertEqual(sorted(sw["net"] for sw in r["swaps"]), sorted(n for i, n in enumerate(scrambled[:6]) if n != DATA[i]))
        self.assertEqual({p: n for p, n in r["assign"]["U1"].items()}, {f"{ROWS[i]}1": DATA[i] for i in range(6) if scrambled[i] != DATA[i]})
        by = {n["net"]: n["layer"] for n in r["nets"]}
        self.assertEqual(by["DQS0_P"], by["DQS0_N"])           # a pair shares its layer
        seated = sum(len(l["nets"]) for l in r["layers"])
        self.assertEqual(seated + len(r["unplaced"]), 8)

    def test_lanes_leave_the_arrays_by_their_streets_and_fit(self):
        b = self.open()
        r = b.planar_order("U1", "U2", layers=["In2.Cu", "In3.Cu"])
        self.assertEqual(r["unplaced"], [])
        drawn = 0
        for l in r["layers"]:
            if not l["nets"]:
                continue
            a = b.lanes(l["nets"], l["layer"], through=[[36.0, 20.0], [24.5, 20.0]], pitch=0.8)
            self.assertTrue(a["fits"], json.dumps(a.get("clashes"))[:600])
            self.assertTrue(a["drawn"])
            drawn += len(a["lanes"])
        self.assertEqual(drawn, 8)
        self.assertEqual(self.errors(b), {})
        for n in DATA:
            self.assertEqual(b.trace(n).get("open_connections", 0), 0, n)

    def test_a_bent_lane_is_checked_with_the_corner_cut_it_is_drawn_with(self):
        import math
        b = self.open()
        r = b.planar_order("U1", "U2", layers=["In2.Cu", "In3.Cu"])
        l = next(x for x in r["layers"] if x["nets"])
        a = b.lanes(l["nets"], l["layer"], through=[[36.0, 20.0], [31.0, 20.0], [31.0, 21.0], [24.5, 21.0]], pitch=0.8, check=True)
        rows = [x for x in a["lanes"] if x.get("points")]
        self.assertTrue(rows, json.dumps(a.get("clashes"))[:600])
        for x in rows:
            p = x["points"]
            for j in range(1, len(p) - 1):
                u = (p[j - 1][0] - p[j][0], p[j - 1][1] - p[j][1]); v = (p[j + 1][0] - p[j][0], p[j + 1][1] - p[j][1])
                cos = (u[0] * v[0] + u[1] * v[1]) / (math.hypot(*u) * math.hypot(*v))
                self.assertLess(cos, math.cos(math.radians(91)), (x["net"], p[j - 1:j + 2]))

    def test_everything_in_the_way_comes_back_in_one_answer_and_nothing_is_drawn(self):
        block = '(segment (start 30 12) (end 30 28) (width 0.3) (layer "In2.Cu") (net "GND") (uuid "wall"))'
        b = self.open(extra=block)
        a = b.lanes(DATA[3::-1], "In2.Cu", through=[[36.0, 18.0], [24.5, 18.0]], pitch=0.8)   # walking west, the first lane is the southern one
        self.assertFalse(a["fits"])
        self.assertFalse(a["drawn"])
        self.assertEqual({c["net"] for c in a["clashes"]}, set(DATA[:4]))
        self.assertTrue(all(c["with"]["net"] == "GND" and c["short_mm"] > 0 for c in a["clashes"]))

    def test_a_group_is_tuned_to_one_delay_and_tuning_again_replaces(self):
        b = self.open()
        self.assertTrue(b.lanes(DATA[3::-1], "In2.Cu", through=[[36.0, 18.4], [24.5, 18.4]], pitch=0.9)["fits"])
        look = b.tune_flight(DATA[:4], area=[25, 10, 36, 30], measure="route", check=True)     # equal lanes: nothing to do yet
        self.assertTrue(look["ok"])
        self.assertEqual(look["would_change"], 0)
        target = look["target_ps"] + 15
        first = b.tune_flight(DATA[:4], target_ps=target, area=[25, 10, 36, 30], measure="route")
        self.assertTrue(first["ok"], json.dumps(first)[:900])
        self.assertTrue(all(abs(n["after_ps"] - target) <= 2 for n in first["nets"]))
        again = b.tune_flight(DATA[:4], target_ps=target + 12, area=[25, 10, 36, 30], measure="route")
        self.assertTrue(again["ok"], json.dumps(again)[:900])
        self.assertTrue(all(abs(n["after_ps"] - (target + 12)) <= 2 for n in again["nets"]))   # not the two patterns' sum
        self.assertEqual(self.errors(b), {})

    def test_a_second_tune_on_a_wider_stretch_replaces_the_first(self):
        b = self.open()
        a = b.lanes(DATA[1::-1], "In2.Cu", through=[[36.0, 17.6], [24.5, 17.6]], pitch=1.2)
        self.assertTrue(a["fits"])
        lane = next(l for l in a["lanes"] if l["net"] == DATA[0])
        y, length = lane["longest_run"]["from"][1], lane["length_mm"]
        one = b.tune((34.0, y), (27.0, y), target=length + 6, net=DATA[0], layer="In2.Cu")
        two = b.tune((35.0, y), (26.0, y), target=length + 8, net=DATA[0], layer="In2.Cu")   # starts before the first pattern
        self.assertFalse(one.get("replaced"))
        self.assertTrue(two.get("replaced"), two)
        self.assertAlmostEqual(two["length_mm"] - one["length_mm"], 2, delta=0.25)             # not laid round the old one

    def test_pour_islands_say_what_they_need(self):
        b = self.open()
        b.fill()
        r = b.islands()
        self.assertTrue(r["filled"])
        self.assertGreater(r["islands"], 0)                     # the supply balls were never fanned out
        gnd = next(n for n in r["nets"] if n["net"] == "GND")
        self.assertIn("a via", gnd["islands"][0]["needs"])


if __name__ == "__main__":
    unittest.main()
