"""Multi-board systems and harnesses from Python: Project.new_system() / system() and new_harness() / harness()
(mcp/systems.ts through the design engine) on two small boards written out here.  The checks' own tests are in
server/static/tests/multiboard.test.js.  Needs Node and the built engine; skipped when they are missing.
"""
import os
import shutil
import tempfile
import unittest

import kicad_harness as kh
from test_physics import HEAD2, edge, part


def header(ref, at, nets, lib="Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical"):
    return part(ref, at, [(str(i + 1), 0, i * 2.54, 1.7, 1.7, n) for i, n in enumerate(nets)], value="Conn_01x04", lib=lib)


class Systems(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="kh-systems-")
        boards = {
            "main": [edge((100, 100, 150, 130)), header("J1", (110, 110), ["+3V3", "GND", "SDA", "SCL"]), header("J2", (140, 110), ["+5V", "GND", "TX", "RX"])],
            "sensor": [edge((100, 100, 130, 120)), header("J1", (110, 105), ["+3V3", "GND", "SDA", "SCL"])],
        }
        for name, items in boards.items():
            with open(os.path.join(self.dir, f"{name}.kicad_pcb"), "w", encoding="utf-8") as f:
                f.write(HEAD2 + " ".join(items) + ")\n")
        with open(os.path.join(self.dir, "main.kicad_pro"), "w", encoding="utf-8") as f:
            f.write('{ "meta": { "filename": "main.kicad_pro", "version": 3 }, "board": { "design_settings": { "rules": {} } } }\n')
        try:
            self.project = kh.open(self.dir)
        except (kh.HarnessError, OSError) as e:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.skipTest(f"the design engine is not available: {e}")
        self.addCleanup(lambda: (self.project.close(), shutil.rmtree(self.dir, ignore_errors=True)))

    def test_a_stacked_system_checks_its_nets_and_is_written_beside_the_boards(self):
        s = self.project.new_system("Stack", boards=["main", "sensor"])
        self.assertIsInstance(s, kh.System)
        r = s.connect("main.J1", "sensor.J1")
        self.assertEqual(r["summary"]["errors"], 0, r)
        got = s.get(pins=True)
        sensor = [b for b in got["boards"] if b["name"] == "sensor"][0]
        self.assertGreater(sensor["at_mm"][2], 1.6)
        nets = {n["net"] for n in s.nets()["nets"]}
        self.assertTrue({"SDA", "SCL", "GND"} <= nets, nets)
        csv = s.export("netlist")
        with open(csv["written"], encoding="utf-8") as f:
            self.assertIn("SDA", f.read())
        written = self.project.save(force=True)
        self.assertTrue(any(w.endswith("Stack.jsys") for w in written), written)
        again = kh.open(self.dir)
        try:
            self.assertEqual(len(again.system("Stack").get()["links"]), 1)
        finally:
            again.close()

    def test_a_reversed_mate_is_a_net_mismatch(self):
        s = self.project.new_system(boards=["main", "sensor"])
        s.connect("main.J1", "sensor.J1", mapping="reverse", mate=False)
        codes = {m["code"] for m in s.check()["messages"]}
        self.assertIn("net_mismatch", codes)

    def test_a_harness_from_board_connectors_has_a_cut_list_bom_and_drawing(self):
        h = self.project.new_harness("Cable", title="Main to sensor")
        self.assertIsInstance(h, kh.Harness)
        h.add_connector("X1", mates={"board": "main", "ref": "J2"}, mpn="22-01-3047", terminal={"mpn": "08-50-0114"})
        h.add_connector("X2", pins=4, mpn="22-01-3047", terminal={"mpn": "08-50-0114"})
        h.wire_all("X1", "X2", gauge=24, length=300)
        wires = h.wires()["wires"]
        self.assertEqual(len(wires), 4)
        self.assertEqual(wires[0]["cut"], 310)
        kinds = {l["kind"] for l in h.bom()["lines"]}
        self.assertTrue({"connector", "terminal", "wire"} <= kinds, kinds)
        pdf = h.export("pdf", os.path.join(self.dir, "cable.pdf"))
        with open(pdf["written"], "rb") as f:
            self.assertEqual(f.read(5), b"%PDF-")
        self.assertIn("svg", h.render("diagram"))
        with self.assertRaises(kh.HarnessError):
            h.add_wire("X1.9", "X2.1")
        with self.assertRaises(kh.HarnessError):
            self.project.harness("Nope")


if __name__ == "__main__":
    unittest.main()
