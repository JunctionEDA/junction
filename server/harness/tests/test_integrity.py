"""Signal and power integrity from Python: board.si_check(), board.backdrill() and board.ir_drop() (sim/si-check.ts,
sim/ir-drop.ts through the design engine), on small boards written out here, against hand calculations.  The engines'
own tests against hand calculations are in server/static/tests/integrity.test.js.  Needs Node and the built engine
(server/static/dist/harness-engine.js); skipped when they are missing.
"""
import os
import tempfile
import unittest

from test_physics import Boards, edge, part, track, zone


def rho(tc=25.0):
    return 1.7241e-8 * (1 + 0.00393 * (tc - 20))


class PowerIntegrity(Boards):
    def regulator_board(self, width=0.5, length=20.0):
        box = (100, 100, 140, 120)
        x1 = 110 + length
        return self.open(edge(box),
                         part("U1", (110, 110), [("1", 0, 0, 0.3, 0.3, "+3V3", "VOUT"), ("2", 0, 2, 0.3, 0.3, "GND", "GND")], value="AP2112K-3.3"),
                         part("U2", (x1, 110), [("1", 0, 0, 0.3, 0.3, "+3V3", "VDD"), ("2", 0, 2, 0.3, 0.3, "GND", "GND")], value="MCU"),
                         track("+3V3", [(110, 110), (x1, 110)], width=width))

    def test_the_drop_along_a_track_is_rho_l_over_w_t(self):
        board = self.regulator_board()
        svg = os.path.join(tempfile.mkdtemp(prefix="kh-ir-"), "map.svg")
        rv = board.ir_drop(net="+3V3", current=1.0, svg=svg, fill=False)
        self.assertEqual(rv["source"], ["U1.1"])                       # the regulator's VOUT pin
        expect_mv = rho() * 0.020 / (0.5e-3 * 0.035e-3) * 1000          # 20 mm of 0.5 mm, 35 um copper, 1 A
        self.assertAlmostEqual(rv["worst"]["drop_mv"], expect_mv, delta=expect_mv * 0.03)
        self.assertEqual(rv["worst"]["pad"], "U2.1")
        self.assertTrue(os.path.getsize(svg) > 200)
        with open(svg, encoding="utf-8") as f:
            self.assertIn("mV", f.read())

    def test_a_thin_track_over_its_ipc_2221_current_is_an_error(self):
        board = self.regulator_board(width=0.15)
        rv = board.ir_drop(net="+3V3", current=2.0, fill=False)
        self.assertFalse(rv["ok"])
        self.assertTrue(any(f["rule"] == "ir.track" for f in rv["findings"]))

    def test_every_supply_net_without_a_name(self):
        board = self.regulator_board()
        rv = board.ir_drop(fill=False)                 # the one supply net: its full answer
        self.assertEqual(rv["net"], "+3V3")
        self.assertIn("loads", rv)


    def test_power_check_widens_a_thin_feed_and_names_a_feed_round_the_edge(self):
        # 25 mm of 0.15 mm track: 2.5 % at 1 A; widened where the rules allow, the drop falls under the limit
        board = self.open(edge((100, 100, 140, 120)),
                          part("U1", (110, 110), [("1", 0, 0, 0.3, 0.3, "+3V3", "VOUT"), ("2", 0, 2, 0.3, 0.3, "GND", "GND")], value="AP2112K-3.3"),
                          part("U2", (135, 110), [("1", 0, 0, 0.3, 0.3, "+3V3", "VDD"), ("2", 0, 2, 0.3, 0.3, "GND", "GND")], value="MCU"),
                          track("+3V3", [(110, 110), (135, 110)], width=0.15))
        rv = board.power_check(max_drop_pct=1.0)
        rail = rv["rails"][0]
        self.assertGreater(rail["drop_pct"], 1.0)
        self.assertGreaterEqual(rail["widened"], 1)
        self.assertLess(rail["after_pct"], 1.0)
        self.assertTrue(rv["ok"])
        # the same rail fed the long way, along the board edge, and not healed: refused with the edge run named
        board = self.open(edge((100, 100, 140, 120)),
                          part("U1", (110, 110), [("1", 0, 0, 0.3, 0.3, "+3V3", "VOUT"), ("2", 0, 2, 0.3, 0.3, "GND", "GND")], value="AP2112K-3.3"),
                          part("U2", (135, 110), [("1", 0, 0, 0.3, 0.3, "+3V3", "VDD"), ("2", 0, 2, 0.3, 0.3, "GND", "GND")], value="MCU"),
                          track("+3V3", [(110, 110), (110, 100.6), (135, 100.6), (135, 110)], width=0.15))
        rv = board.power_check(max_drop_pct=1.0, heal=False)
        self.assertFalse(rv["ok"])
        self.assertGreater(rv["rails"][0]["edge_mm"], 20)
        self.assertIn("board edge", rv["rails"][0]["fix"])


class Thermal(Boards):
    def test_a_regulator_and_its_rail_heat_the_board(self):
        board = PowerIntegrity.regulator_board(self, width=0.2)
        svg = os.path.join(tempfile.mkdtemp(prefix="kh-th-"), "t.svg")
        rv = board.thermal(powers={"U1": 0.5}, rails={"+3V3": 1.0}, svg=svg, fill=False)
        self.assertGreater(rv["max"]["c"], 30)
        u1 = next(p for p in rv["parts"] if p["ref"] == "U1")
        self.assertEqual(u1["power_from"], "given")
        self.assertAlmostEqual(rv["heat"]["to_air_top_w"] + rv["heat"]["to_air_bottom_w"], rv["heat"]["total_w"], delta=rv["heat"]["total_w"] * 0.02)
        rail = rv["rails"][0]
        self.assertEqual(rail["net"], "+3V3")
        self.assertGreater(rail["drop_mv"], rail["drop_mv_cold"])     # the copper is warmer than the air
        with open(svg, encoding="utf-8") as f:
            self.assertIn("°C", f.read())

    def test_a_part_over_its_limit_is_an_error(self):
        board = PowerIntegrity.regulator_board(self)
        rv = board.thermal(powers={"U2": 2.0}, limits={"U2": 40}, fill=False)
        self.assertFalse(rv["ok"])
        self.assertTrue(any(f["rule"] == "thermal.part" and f["level"] == "error" for f in rv["findings"]))


class SignalIntegrity(Boards):
    def pair_board(self, plane_box):
        box = (100, 100, 150, 120)
        return self.open(edge(box), zone("GND", "B.Cu", plane_box),
                         part("J1", (105, 110), [("1", 0, 0, 0.4, 0.4, "USB_DP"), ("2", 0, 0.6, 0.4, 0.4, "USB_DN"), ("3", 0, 2, 0.6, 0.6, "GND")]),
                         part("U1", (145, 110), [("1", 0, 0, 0.4, 0.4, "USB_DP"), ("2", 0, 0.6, 0.4, 0.4, "USB_DN"), ("3", 0, 2, 0.6, 0.6, "GND")]),
                         track("USB_DP", [(105, 110), (145, 110)], width=0.3), track("USB_DN", [(105, 110.6), (145, 110.6)], width=0.3))

    def test_a_pair_over_unbroken_ground_is_clean(self):
        rv = self.pair_board((100, 100, 150, 120)).si_check()
        nets = {n["net"]: n for n in rv["nets"]}
        self.assertEqual(set(nets), {"USB_DP", "USB_DN"})
        self.assertEqual(nets["USB_DP"]["interface"], "usb2")
        self.assertFalse([f for f in rv["findings"] if f["rule"].startswith("plane.")])

    def test_a_pair_running_off_its_plane_is_found(self):
        rv = self.pair_board((100, 100, 125, 120)).si_check()     # the ground stops halfway along
        gaps = [f for f in rv["findings"] if f["rule"] == "plane.gap"]
        self.assertTrue(gaps)
        self.assertFalse(rv["ok"])
        self.assertTrue(all(f["at"][0] >= 124 for f in gaps))

    def test_backdrill_on_a_two_layer_board_has_nothing_to_do(self):
        rv = self.pair_board((100, 100, 150, 120)).backdrill()
        self.assertEqual(rv["backdrilled"], 0)


if __name__ == "__main__":
    unittest.main()
