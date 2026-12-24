"""Signal harnesses through the harness (Schematic.harness / Schematic.harness_connector), on a sheet written by hand.
Needs Node and the built engine (server/static/dist/harness-engine.js); skipped when they are missing."""
import json
import os
import shutil
import tempfile
import unittest

import kicad_harness as kh

SCH = """(kicad_sch (version 20250114) (generator "eeschema") (uuid "11111111-1111-1111-1111-111111111111") (paper "A4") (lib_symbols)
)
"""


class Harnesses(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="kh-harness-")
        with open(os.path.join(self.dir, "h.kicad_sch"), "w", encoding="utf-8") as f:
            f.write(SCH)
        with open(os.path.join(self.dir, "h.kicad_pro"), "w", encoding="utf-8") as f:
            json.dump({"meta": {"filename": "h.kicad_pro", "version": 3}, "schematic": {}}, f)
        try:
            self.project = kh.open(self.dir)
        except (kh.HarnessError, OSError) as e:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.skipTest(f"the design engine is not available: {e}")

    def tearDown(self):
        self.project.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_define_nest_and_break_out(self):
        s = self.project.schematic()
        s.harness("SWD", ["SWDIO", "SWCLK"])
        s.harness("DEBUG", ["{SWD}", "UART{TX RX}"])
        r = s.harness_connector("DEBUG", (50.8, 50.8))
        self.assertEqual(r["label"], "{DEBUG}")
        self.assertEqual(r["nets"], ["SWDIO", "SWCLK", "UART.TX", "UART.RX"])
        self.assertEqual(len(r["ends"]), 4)
        with self.assertRaises(kh.HarnessError):
            s.harness("SWD", ["{DEBUG}"])     # would contain itself
        self.project.save()
        with open(os.path.join(self.dir, "h.kicad_pro"), encoding="utf-8") as f:
            pro = json.load(f)
        self.assertEqual(pro["schematic"]["bus_aliases"]["DEBUG"], ["{SWD}", "UART{TX RX}"])
        with open(os.path.join(self.dir, "h.kicad_sch"), encoding="utf-8") as f:
            text = f.read()
        self.assertIn('(label "{DEBUG}"', text)
        self.assertEqual(text.count("(bus_entry"), 4)


if __name__ == "__main__":
    unittest.main()
