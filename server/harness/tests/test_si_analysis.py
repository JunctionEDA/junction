"""Signal integrity in time and in frequency from Python: board.si_waveform(), board.eye(), board.ddr_timing() and
board.em(touchstone=...) (sim/si-wave.ts, si-channel.ts, si-ddr.ts, em-line.ts through the design engine), on small
boards written out here.  The engines' own tests are in server/static/tests/si-analysis.test.js.  Needs Node and the
built engine (server/static/dist/harness-engine.js); skipped when they are missing.
"""
import os
import unittest

from test_physics import Boards, edge, part, track, zone


class Waveform(Boards):
    def clock_board(self, length=60.0):
        box = (100, 100, 110 + length, 120)
        x1 = 105 + length
        return self.open(edge(box), zone("GND", "B.Cu", box),
                         part("U1", (105, 110), [("1", 0, 0, 0.4, 0.4, "CLK", "CLK"), ("2", 0, 2, 0.6, 0.6, "GND", "GND")], value="MCU"),
                         part("U2", (x1, 110), [("1", 0, 0, 0.4, 0.4, "CLK", "CLK"), ("2", 0, 2, 0.6, 0.6, "GND", "GND")], value="FLASH"),
                         part("U3", (x1, 111), [("1", 0, 0, 0.4, 0.4, "DAT", "D0"), ("2", 0, 2, 0.6, 0.6, "GND", "GND")], value="X"),
                         part("U4", (105, 111), [("1", 0, 0, 0.4, 0.4, "DAT", "D0")], value="Y"),
                         track("CLK", [(105, 110), (x1, 110)], width=0.3), track("DAT", [(105, 110.5), (x1, 110.5)], width=0.3))

    def test_an_unterminated_line_rings_and_the_plots_are_written(self):
        board = self.clock_board()
        svg = os.path.join(self.dir, "clk.svg")
        rv = board.si_waveform("CLK", driver="U1.1", models={"*": {"vdd": 3.3, "ron": 10, "rise_ns": 0.3}}, svg=svg)
        self.assertEqual(rv["net"], "CLK")
        self.assertEqual(rv["receivers"][0]["pin"], "U2.1")
        self.assertGreater(rv["receivers"][0]["overshoot_v"], 0.3)          # 10 ohm into ~50 ohm and an open end
        self.assertTrue(any(f.get("code") == "overshoot" or "overshoot" in str(f) for f in rv["findings"]))
        self.assertTrue(rv.get("crosstalk"))                                 # DAT runs 0.2 mm beside it
        self.assertEqual(rv["svg"], svg)
        self.assertTrue(os.path.getsize(svg) > 500)
        self.assertTrue(os.path.exists(os.path.join(self.dir, "clk-2.svg")))

    def test_the_eye_of_a_short_link_opens(self):
        board = self.clock_board(length=30.0)
        svg = os.path.join(self.dir, "eye.svg")
        rv = board.eye("CLK", rate_gbps=0.48, svg=svg)
        self.assertGreater(rv["eye"]["height_mv"], 100)
        self.assertIn("pass", rv)
        self.assertTrue(os.path.getsize(svg) > 500)


class Touchstone(Boards):
    def test_a_feed_writes_an_s2p(self):
        box = (100, 100, 140, 120)
        board = self.open(edge(box), zone("GND", "B.Cu", box),
                          part("U1", (105, 110), [("1", 0, 0, 0.4, 0.4, "RF", "RF_OUT"), ("2", 0, 2, 0.6, 0.6, "GND", "GND")], value="RADIO"),
                          part("J1", (135, 110), [("1", 0, 0, 0.6, 0.6, "RF", "SIG"), ("2", 0, 2, 0.8, 0.8, "GND", "GND")], value="U.FL"),
                          track("RF", [(105, 110), (135, 110)], width=2.9))
        board.fill()
        path = os.path.join(self.dir, "feed.s2p")
        rv = board.em(net="RF", source="U1.1", load="J1.1", band_ghz=(2.4, 2.5), touchstone=path)
        self.assertEqual(rv.get("touchstone"), path)
        with open(path, encoding="utf-8") as f:
            text = f.read()
        self.assertIn("# HZ S RI R 50", text.upper().replace("GHZ", "HZ"))
        rows = [ln.split() for ln in text.splitlines() if ln.strip() and not ln.startswith(("!", "#"))]
        self.assertTrue(rows and all(len(r) == 9 for r in rows))


if __name__ == "__main__":
    unittest.main()
