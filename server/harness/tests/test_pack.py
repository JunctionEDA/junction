"""Packing (pack.py): density measured, the outline pulled in round the parts, the gaps between clusters closed with
connectors kept on their edges, and a ball grid's capacitors put on the back under its balls.  Needs Node and the
built engine; skipped when they are missing."""
import unittest

from test_physics import Boards, edge, part, via

R = lambda ref, at, a, b: part(ref, at, [("1", -0.5, 0, 0.5, 0.6, a), ("2", 0.5, 0, 0.5, 0.6, b)], value="100n", lib="Capacitor_SMD:C_0402_1005Metric")


def chip(ref, at, nets):
    """A 4 x 4 mm QFN-like part, one pad per side."""
    return part(ref, at, [("1", -2, 0, 0.6, 0.3, nets[0]), ("2", 0, -2, 0.3, 0.6, nets[1]), ("3", 2, 0, 0.6, 0.3, nets[2]), ("4", 0, 2, 0.3, 0.6, nets[3])], value="IC", lib="Package_DFN_QFN:QFN")


def header(ref, at):
    """A connector standing on the left edge."""
    return part(ref, at, [("1", 0, -1.27, 1.2, 1.2, "A"), ("2", 0, 1.27, 1.2, 1.2, "B")], value="Conn", lib="Connector:Header")


def bga(ref, at, n=6, pitch=1.0):
    """An n x n ball grid; balls alternate +1V0 and GND on the inner rings, signals outside."""
    pads = []
    for i in range(n):
        for j in range(n):
            ring = min(i, j, n - 1 - i, n - 1 - j)
            net = ("+1V0" if (i + j) % 2 else "GND") if ring >= 1 else f"S{i}{j}"
            pads.append((f"{chr(65 + i)}{j + 1}", (j - (n - 1) / 2) * pitch, (i - (n - 1) / 2) * pitch, 0.4, 0.4, net))
    return part(ref, at, pads, value="FPGA", lib="Package_BGA:BGA-36")


class Pack(Boards):
    def test_density_names_a_loose_board_and_shrink_pulls_the_outline_in(self):
        b = self.open(edge((0, 0, 60, 40)), chip("U1", (8, 8), ["A", "B", "+3V3", "GND"]), R("C1", (12, 8), "+3V3", "GND"))
        d = b.density()
        self.assertFalse(d["tight"])
        self.assertLess(d["fill"], 0.05)
        self.assertGreater(d["slack"]["right"], 40)
        got = b.shrink()
        self.assertLessEqual(got["size_mm"][0], 16)
        self.assertLessEqual(got["size_mm"][1], 14)
        self.assertGreater(got["fill"][1], got["fill"][0])
        again = b.shrink()      # twice changes nothing
        self.assertEqual(again["before"], again["after"])

    def test_pack_closes_the_gap_between_clusters_and_keeps_the_connector_on_its_edge(self):
        b = self.open(edge((0, 0, 70, 40)), header("J1", (1, 20)), chip("U1", (10, 10), ["A", "B", "+3V3", "GND"]), R("C1", (13.5, 10), "+3V3", "GND"),
                      chip("U2", (55, 30), ["A", "B", "+3V3", "GND"]), R("C2", (58.5, 30), "+3V3", "GND"))
        u1 = b.pad("U1.3"); c1 = b.pad("C1.1")
        got = b.pack()
        self.assertLess(got["after"]["size_mm"][0] * got["after"]["size_mm"][1], 0.5 * 70 * 40)
        b._geom = None
        j = b.courtyards()["J1"]
        self.assertLessEqual(j[0], 0.5)                     # the connector still stands on the left edge
        u1b, c1b = b.pad("U1.3"), b.pad("C1.1")              # the cluster moved as one piece
        self.assertAlmostEqual(u1b["x"] - c1b["x"], u1["x"] - c1["x"], places=2)
        self.assertAlmostEqual(u1b["y"] - c1b["y"], u1["y"] - c1["y"], places=2)
        self.assertEqual(b.clashes(), [])
        ol = b.geometry()["outline"]
        for r, bx in b.courtyards().items():
            self.assertGreaterEqual(bx[0], ol[0] - 1.0, r)
            self.assertLessEqual(bx[2], ol[2] + 0.01, r)
            self.assertLessEqual(bx[3], ol[3] + 0.01, r)

    def test_pack_refuses_a_routed_board(self):
        b = self.open(edge((0, 0, 60, 40)), chip("U1", (8, 8), ["A", "B", "+3V3", "GND"]), R("C1", (40, 30), "+3V3", "GND"), via("GND", (20, 20)))
        with self.assertRaises(Exception):
            b.pack()

    def test_ball_grid_capacitors_go_under_the_balls_on_the_back(self):
        b = self.open(edge((0, 0, 40, 40)), bga("U1", (20, 20)), R("C1", (32, 20), "+1V0", "GND"), R("C2", (32, 24), "+1V0", "GND"))
        got = b.under_caps()
        self.assertEqual(set(got["U1"]), {"C1", "C2"})
        b._geom = None
        parts = {p["ref"]: p for p in b.geometry()["parts"]}
        for c in ("C1", "C2"):
            self.assertEqual(parts[c]["side"], "back")
            self.assertLess(abs(parts[c]["x"] - 20), 3.0)
            self.assertLess(abs(parts[c]["y"] - 20), 3.0)
        self.assertEqual(b.clashes(), [])

    def test_with_the_fanout_the_capacitor_pads_land_on_the_supply_and_ground_vias(self):
        # dogbone vias between the balls: a +1V0 via and the GND via one pitch beside it
        b = self.open(edge((0, 0, 40, 40)), bga("U1", (20, 20)), R("C1", (32, 20), "+1V0", "GND"), via("+1V0", (19.0, 19.0)), via("GND", (20.0, 19.0)))
        got = b.under_caps()
        self.assertTrue(got["U1"]["C1"]["on_vias"])
        b._geom = None
        hot = b.pad("C1.1"); cold = b.pad("C1.2")
        self.assertLess(abs(hot["x"] - 19.0) + abs(hot["y"] - 19.0), 0.1)
        self.assertLess(abs(cold["x"] - 20.0) + abs(cold["y"] - 19.0), 0.1)


if __name__ == "__main__":
    unittest.main()
