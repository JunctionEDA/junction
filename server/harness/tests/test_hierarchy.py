"""Hierarchical sub-sheets made through the harness: the file, its sheet symbol, nets across sheets, the board.

Needs Node, the built engine and KiCad's libraries, like test_project; skipped when one is missing.
"""
import os
import re
import shutil
import tempfile
import unittest

import kicad_harness as kh

R = "Resistor_SMD:R_0402_1005Metric"
C = "Capacitor_SMD:C_0402_1005Metric"


class SubSheets(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="kh-hier-")
        try:
            self.project = kh.new(self.dir, "split")
            self.project.schematic().lib("Device:R")
        except (kh.HarnessError, OSError) as e:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.skipTest(f"the design engine or KiCad's libraries are not available: {e}")

    def tearDown(self):
        self.project.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    @staticmethod
    def _read(path):
        with open(path, encoding="utf-8") as f:
            return f.read()

    def _two_sheets(self, hierarchical=False):
        p = self.project
        power = p.new_sheet("Power", title="Power supply")
        logic = p.new_sheet("Logic", title="Timer")
        power.build({"R1": {"lib": "Device:R", "value": "10k", "footprint": R}, "C1": {"lib": "Device:C", "value": "100nF", "footprint": C}},
                    {"VIN": ["R1.1"], "EN": ["R1.2", "C1.1"], "GND": ["C1.2"]}, ports=["EN"], hierarchical=hierarchical, review=False)
        logic.build({"R2": {"lib": "Device:R", "value": "1k", "footprint": R}, "R3": {"lib": "Device:R", "value": "2k", "footprint": R}},
                    {"EN": ["R2.1"], "MID": ["R2.2", "R3.1"], "GND": ["R3.2"]}, ports=["EN"], hierarchical=hierarchical, review=False)
        return power, logic

    def test_a_new_sheet_is_a_file_with_its_symbol_on_the_root(self):
        p = self.project
        power = p.new_sheet("Power", title="Power supply")
        self.assertEqual(power.path, "power.kicad_sch")
        self.assertIs(p.sheet("power"), power)
        self.assertEqual(p.sheets(), ["split.kicad_sch", "power.kicad_sch"])
        self.assertIs(p.schematic(), p.sheet("split"))
        p.new_sheet("Logic")
        with self.assertRaises(kh.HarnessError):
            p.new_sheet("Power")                       # one name, one sheet
        written = p.save()
        self.assertIn("power.kicad_sch", written)
        root = self._read(os.path.join(self.dir, "split.kicad_sch"))
        self.assertEqual(len(re.findall(r'\(property "Sheetfile" "(?:power|logic)\.kicad_sch"', root)), 2)
        pages = sorted(re.findall(r'\(page "(\d+)"\)', root.split("(sheet_instances")[0]))
        self.assertEqual(pages, ["2", "3"])
        sub = self._read(os.path.join(self.dir, "power.kicad_sch"))
        self.assertIn('(title "Power supply")', sub)

    def test_parts_on_sub_sheets_are_tied_to_their_sheet_and_numbered_over_the_project(self):
        p = self.project
        power, logic = self._two_sheets()
        with self.assertRaises(kh.HarnessError):
            logic.place("Device:R", ref="R1")          # R1 is on the Power sheet
            logic.flush()
        logic._q.clear()
        self.assertEqual(logic.place("Device:C", value="1uF", footprint=C), "C2")
        p.save()
        root = self._read(os.path.join(self.dir, "split.kicad_sch"))
        root_uuid = re.search(r'\(uuid "([0-9a-f-]+)"\)', root)[1]
        sheet_uuid = re.search(r'\(uuid "([0-9a-f-]+)"\)\s*\(property "Sheetname" "Power"', root)[1]
        sub = self._read(os.path.join(self.dir, "power.kicad_sch"))
        paths = set(re.findall(r'\(path "([^"]+)"\s*\(reference "[RC]\d', sub))
        self.assertEqual(paths, {f"/{root_uuid}/{sheet_uuid}"})

    def test_global_ports_join_across_sheets_and_the_board_reads_every_sheet(self):
        p = self.project
        self._two_sheets()
        board = p.board()
        res = board.sync()
        self.assertEqual(res["added"], 5 - 1)          # R1 C1 R2 R3
        nets = board.nets()
        en = next(v for n, v in nets.items() if n.strip("/") == "EN")
        self.assertEqual(sorted(en["pads"]), ["C1.1", "R1.2", "R2.1"])
        gnd = next(v for n, v in nets.items() if n.strip("/") == "GND")
        self.assertEqual(sorted(gnd["pads"]), ["C1.2", "R3.2"])
        self.assertTrue(any(sorted(v["pads"]) == ["R2.2", "R3.1"] for v in nets.values()))

    def test_hierarchical_ports_come_out_as_sheet_pins_and_join_on_the_root(self):
        p = self.project
        self._two_sheets(hierarchical=True)
        root = p.schematic()
        a = root.sheet_pins("Power")
        b = root.sheet_pins("Logic")
        self.assertEqual([q["name"] for q in a], ["EN"])
        self.assertEqual([q["name"] for q in b], ["EN"])
        with self.assertRaises(kh.HarnessError):
            root.sheet_pins("Power")                   # nothing new to add
        board = p.board()
        board.sync()
        nets = board.nets()
        en = [v for n, v in nets.items() if n.endswith("EN")]
        self.assertEqual(len(en), 1)
        self.assertEqual(sorted(en[0]["pads"]), ["C1.1", "R1.2", "R2.1"])

    def test_moving_a_part_to_a_sub_sheet_keeps_its_footprint_and_routing(self):
        p = self.project
        root = p.schematic()
        root.build({"R1": {"lib": "Device:R", "value": "10k", "footprint": R}, "R2": {"lib": "Device:R", "value": "1k", "footprint": R}},
                   {"A": ["R1.1"], "B": ["R1.2", "R2.1"], "GND": ["R2.2"]}, review=False)
        board = p.board()
        self.assertEqual(board.sync(placements={"R1": {"x": 110, "y": 110}, "R2": {"x": 114, "y": 110}})["added"], 2)
        board.outline(100, 100, 125, 120)
        board.route(time_s=10)
        before = board.nets()
        tracks = board.info()["track_length_mm"]
        self.assertGreater(tracks, 0)
        self.assertEqual(board.unrouted(), {})
        root.clear()
        sub = p.new_sheet("Divider")
        sub.build({"R1": {"lib": "Device:R", "value": "10k", "footprint": R}, "R2": {"lib": "Device:R", "value": "1k", "footprint": R}},
                  {"A": ["R1.1"], "B": ["R1.2", "R2.1"], "GND": ["R2.2"]}, review=False)
        res = board.sync()
        self.assertEqual(res["added"], 0)
        self.assertEqual(board.info()["track_length_mm"], tracks)
        self.assertEqual(board.unrouted(), {})
        after = board.nets()
        pads = lambda nets: sorted(sorted(v["pads"]) for v in nets.values() if len(v["pads"]) > 1)
        self.assertEqual(pads(before), pads(after))
        at = {q["ref"]: (q["x"], q["y"]) for q in board.geometry()["parts"]}
        self.assertEqual(at["R1"], (110, 110))


if __name__ == "__main__":
    unittest.main()
