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


BGA_PCB = """(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (net 0 "") (net 1 "GND") (net 2 "S1") (net 3 "S2")
  (footprint "Package_BGA:BGA-16" (layer "F.Cu") (uuid "b0000000-0000-0000-0000-000000000000") (at 20 20)
    (property "Reference" "U1" (at 0 -4) (layer "F.SilkS") (uuid "b0000000-0000-0000-0000-0000000000f1"))
    (property "Value" "FPGA" (at 0 4) (layer "F.Fab") (uuid "b0000000-0000-0000-0000-0000000000f2"))
PADS  )
  (footprint "Capacitor_THT:CP_Radial_D8.0mm" (layer "F.Cu") (uuid "c0000000-0000-0000-0000-000000000000") (at 30 20)
    (property "Reference" "C1" (at 0 -4) (layer "F.SilkS") (uuid "c0000000-0000-0000-0000-0000000000f1"))
    (property "Value" "100u" (at 0 4) (layer "F.Fab") (uuid "c0000000-0000-0000-0000-0000000000f2"))
    (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu") (net 1 "GND") (uuid "c0000000-0000-0000-0000-0000000000a1"))
    (pad "2" thru_hole circle (at 3.5 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu") (net 2 "S1") (uuid "c0000000-0000-0000-0000-0000000000a2")))
)
"""


def _bga_pads():
    out = []
    for j in range(4):
        for i in range(4):
            net = (1, "GND") if (i + j) % 3 == 0 else (2, "S1") if i < 2 else (3, "S2")
            out.append(f'    (pad "{"ABCD"[j]}{i + 1}" smd circle (at {i - 1.5} {j - 1.5}) (size 0.45 0.45) (layers "F.Cu" "F.Paste" "F.Mask") (net {net[0]} "{net[1]}") (uuid "b0000000-0000-0000-0000-0000000001{j}{i}"))\n')
    return "".join(out)


class Gaps3Late(unittest.TestCase):
    """Reliability, BGA fanout and the snapshot / restore that ranked layout candidates are built on."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="kh-gaps3b-")
        with open(os.path.join(self.dir, "b.kicad_pcb"), "w", encoding="utf-8") as f:
            f.write(BGA_PCB.replace("PADS", _bga_pads()))
        with open(os.path.join(self.dir, "b.kicad_pro"), "w", encoding="utf-8") as f:
            json.dump({"meta": {"filename": "b.kicad_pro", "version": 3}, "net_settings": {"classes": [{"name": "Default", "clearance": 0.15, "track_width": 0.15, "via_diameter": 0.4, "via_drill": 0.2}], "meta": {"version": 4}}}, f)
        try:
            self.project = kh.open(self.dir)
        except (kh.HarnessError, OSError) as e:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.skipTest(f"the design engine is not available: {e}")

    def tearDown(self):
        self.project.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_reliability(self):
        r = self.project.board().reliability(ambient_c=60, environment="ground_fixed")
        self.assertEqual(r["parts"], 2)
        self.assertGreater(r["fit"], 0)
        self.assertLess(abs(r["mtbf_h"] - 1e9 / r["fit"]) / r["mtbf_h"], 1e-3)
        self.assertTrue(any("reliability.electrolytic" in f for f in r["findings"]))
        self.assertEqual({t["ref"] for t in r["top"]}, {"U1", "C1"})

    def test_bga_fanout(self):
        b = self.project.board()
        plan = b.fanout("U1", kind="bga", apply=False)
        self.assertEqual(plan["grid"], "4 x 4")
        self.assertEqual(len([i for i in b._all_items(["via"])]), 0, "apply=False leaves the board as it was")
        done = b.fanout("U1")        # the library name says BGA: the grid-array fanout
        self.assertEqual(done["vias"], plan["vias"])
        self.assertGreaterEqual(done["vias"], 4)        # the four inner balls, and the outer ground balls
        self.assertEqual(len(b._all_items(["via"])), done["vias"])

    def test_snapshot_restore_and_candidates(self):
        from kicad_harness import craft
        b = self.project.board()
        snap = b.snapshot()
        b.move("C1", to=(40, 25))
        b.via("GND", (10, 10))
        self.assertGreater(b.restore(snap), 0)
        self.assertEqual(b.snapshot(), snap)
        calls = []

        def fake(self_, *a, **kw):      # one design() run: moves C1 by the edge it was given, scores by how far it went
            x = {"top": 32, "left": 45, "bottom": 36, "right": 50}[kw.get("edge", "top")]
            self_.move("C1", to=(x, 20))
            calls.append(kw.get("edge", "top"))
            return {"routed": {"left": {"S1": (x - 32) // 4}, "vias": 2, "length_mm": 10}, "drc": {"errors": 0}, "review": {"errors": 0, "warnings": 0}, "size_mm": [10, 10]}
        real = craft._design
        craft._design = fake
        try:
            out = b.design(candidates=4)
        finally:
            craft._design = real
        self.assertEqual(calls, ["top", "left", "bottom", "right"])
        self.assertEqual(out["chosen"], "as given")
        self.assertEqual([c["rank"] for c in out["candidates"]], [1, 2, 3, 4])
        self.assertEqual(out["candidates"][0]["open"], 0)
        c1 = next(p for p in b.parts() if p["ref"] == "C1")
        self.assertAlmostEqual(c1["x"], 32, places=3)      # the board is the best candidate's, not the last one's
        self.assertEqual(craft._layout_score({"routed": {"left": {"A": 1}}, "refused": ["x"]}), 74.0)


if __name__ == "__main__":
    unittest.main()
