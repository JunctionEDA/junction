"""Batch 3 of the Altium / Cadence gap features through the harness, on a board written by hand:
Design Rule Sets (Board.check_rule_sets), Timing Vision (Board.timing) and the Board Insight HUD (Board.insight).
Needs Node and the built engine (server/static/dist/harness-engine.js); skipped when they are missing."""
import json
import os
import shutil
import tempfile
import unittest

import kicad_harness as kh

PCB = """(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (net 0 "") (net 1 "CLK") (net 2 "GND")
  (segment (start 0 0) (end 10 0) (width 0.2) (layer "F.Cu") (net 1) (uuid "a0000000-0000-0000-0000-000000000001"))
  (segment (start 0 0.35) (end 10 0.35) (width 0.2) (layer "F.Cu") (net 2) (uuid "a0000000-0000-0000-0000-000000000002"))
)
"""
DRU = """(version 1)
# --- Junction rule set: begin Clocks ---
(rule "clock length" (constraint length (min 12mm) (max 20mm)) (condition "A.NetName == 'CLK'"))
# --- Junction rule set: end Clocks ---
"""


class Gaps3(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="kh-gaps3-")
        with open(os.path.join(self.dir, "g.kicad_pcb"), "w", encoding="utf-8") as f:
            f.write(PCB)
        with open(os.path.join(self.dir, "g.kicad_dru"), "w", encoding="utf-8") as f:
            f.write(DRU)
        with open(os.path.join(self.dir, "g.kicad_pro"), "w", encoding="utf-8") as f:
            json.dump({"meta": {"filename": "g.kicad_pro", "version": 3}, "net_settings": {"classes": [{"name": "Default", "clearance": 0.2, "track_width": 0.2, "via_diameter": 0.6, "via_drill": 0.3}], "meta": {"version": 4}}}, f)
        try:
            self.project = kh.open(self.dir)
        except (kh.HarnessError, OSError) as e:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.skipTest(f"the design engine is not available: {e}")

    def tearDown(self):
        self.project.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_rule_sets_timing_and_insight(self):
        b = self.project.board()
        sets = b.check_rule_sets()
        self.assertIn("Clocks", sets)
        self.assertGreaterEqual(sets["Clocks"]["errors"], 1)
        self.assertTrue(any("length" in line for line in sets["Clocks"]["first"]))
        t = {n["net"]: n for n in b.timing()}
        self.assertEqual(t["CLK"]["state"], "short")
        self.assertEqual(t["CLK"]["value"], 10)
        self.assertNotIn("GND", t)
        i = b.insight((5, 0))
        self.assertEqual(i["net"], "CLK")
        self.assertEqual(i["nearest_net"]["net"], "GND")
        self.assertTrue(i["nearest_net"]["violation"])     # 0.35 - 0.2 = 0.15 mm apart, 0.2 mm required
        self.assertIsNone(b.insight((5, 5)))


if __name__ == "__main__":
    unittest.main()
