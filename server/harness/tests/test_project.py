"""A small design made from nothing on local files: schematic, board, placement, routing, checks.

Needs Node, the built engine (server/static/dist/harness-engine.js) and KiCad's libraries (an
installation, or network access to KiCad's library repository); skipped when one is missing.
"""
import os
import re
import shutil
import tempfile
import unittest

import kicad_harness as kh


class Blinker(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="kh-test-")
        try:
            self.project = kh.new(self.dir, "blinky")
            self.project.schematic().lib("Device:R")
        except (kh.HarnessError, OSError) as e:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.skipTest(f"the design engine or KiCad's libraries are not available: {e}")

    def tearDown(self):
        self.project.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_schematic_to_routed_board(self):
        p = self.project
        sch = p.schematic()
        sch.place("Timer:NE555D", ref="U1", footprint="Package_SO:SOIC-8_3.9x4.9mm_P1.27mm")
        self.assertEqual(len(sch.pins("U1")), 8)
        self.assertEqual(sch.pin("U1.VCC")["number"], "8")
        sch.net("GND", "U1.GND")
        sch.net("+5V", "U1.VCC", "U1.RST")
        r1 = sch.attach("U1.DISCH", "Device:R", value="10k", footprint="Resistor_SMD:R_0402_1005Metric", to="+5V")
        r2 = sch.place("Device:R", value="47k", footprint="Resistor_SMD:R_0402_1005Metric")
        c1 = sch.place("Device:C", value="10uF", footprint="Capacitor_SMD:C_0603_1608Metric")
        sch.connect("U1.DISCH", f"{r2}.1")
        sch.connect(f"{r2}.2", "U1.THRES")
        sch.connect("U1.THRES", "U1.TRIG")
        sch.connect("U1.THRES", f"{c1}.1")
        sch.net("GND", f"{c1}.2")
        d1 = sch.attach("U1.OUT", "Device:LED", footprint="LED_SMD:LED_0603_1608Metric", part_pin="2")
        sch.attach(f"{d1}.1", "Device:R", value="330", footprint="Resistor_SMD:R_0402_1005Metric", to="GND")
        sch.no_connect("U1.CONT")
        sch.power_flags()      # +5V and GND come from off the sheet: the ERC wants a PWR_FLAG on a supply nothing drives
        self.assertEqual(sorted(sch.refs()), ["C1", "D1", "R1", "R2", "R3", "U1"])
        self.assertEqual(sch.unconnected(), [])
        self.assertEqual(sch.check()["errors"], 0)
        self.assertEqual(sch.net_of("U1.TRIG"), sch.net_of(f"{c1}.1"))
        self.assertEqual(sch.net_of(f"{r1}.2"), "+5V")

        board = p.board()
        self.assertEqual(board.sync()["added"], 6)
        board.outline(100, 100, 125, 120)
        placed = board.autoplace(outline=(100, 100, 125, 120))
        self.assertEqual(placed["score"]["courtyardClashes"], 0)
        routed = board.route(time_s=20)
        self.assertEqual(routed["routed"], routed["connections"])
        self.assertEqual(board.unrouted(), {})
        self.assertEqual(board.check()["errors"], 0)

        written = p.save()
        self.assertTrue(any(f.endswith(".kicad_pcb") for f in written))
        again = kh.open(self.dir)
        try:
            self.assertEqual(len(again.board().refs()), 6)
            self.assertEqual(sorted(again.schematic().refs()), ["C1", "D1", "R1", "R2", "R3", "U1"])
        finally:
            again.close()

    def test_local_names_on_vertical_pins_get_a_horizontal_run_and_reuse_existing_wires(self):
        sch = self.project.schematic()
        sch.place("Device:R", ref="R1", at=(76.2, 76.2))
        sch.label("R1.1", "COIL_12", kind="label")
        pin = sch.pin("R1.2")
        sch.wire(pin.at, (pin["x"] - 15.24, pin["y"]))
        sch.flush()
        before = sch.geometry()["wires"]
        sch.label("R1.2", "SEAL_IN", kind="label")
        sch.flush()
        geo = sch.geometry()
        self.assertEqual(geo["wires"], before)
        for name, x, y, *_ in geo["labels"]:
            self.assertTrue(any(w[1] == w[3] == y and x in (w[0], w[2])
                                and abs(w[2] - w[0]) >= sch._width(name) for w in geo["wires"]), name)
        self.assertEqual(sch.pin("R1.1")["net"], "COIL_12")
        self.assertEqual(sch.pin("R1.2")["net"], "SEAL_IN")

    def test_a_pour_connects_only_once_it_is_filled(self):
        p = self.project
        sch = p.schematic()
        sch.build({"R1": {"lib": "Device:R", "value": "1k", "footprint": "Resistor_SMD:R_0603_1608Metric"},
                   "R2": {"lib": "Device:R", "value": "1k", "footprint": "Resistor_SMD:R_0603_1608Metric"},
                   "C1": {"lib": "Device:C", "value": "1uF", "footprint": "Capacitor_SMD:C_0603_1608Metric"}},
                  {"GND": ["R1.2", "R2.2", "C1.2"], "SIG": ["R1.1", "R2.1", "C1.1"]}, labels=["SIG"])   # keep the name on the sheet for the board
        board = p.board()
        board.sync()
        board.outline(100, 100, 120, 112)
        board.autoplace(outline=(100, 100, 120, 112))
        board.zone("GND", layer="F.Cu", connect="solid")
        self.assertEqual(board.unrouted().get("GND"), 2)          # an unfilled zone joins nothing, as in KiCad
        filled = board.fill()
        self.assertEqual(filled["zones"], 1)
        self.assertNotIn("GND", filled.get("unconnected_by_net") or {})
        self.assertEqual(board.fill()["refilled"], 0)             # nothing moved: nothing to refill
        routed = board.route(widths={"SIG": 0.3}, time_s=10)      # the schematic's name for the board net "/SIG"
        self.assertEqual(routed["left"], {})
        self.assertEqual(routed["zones_filled"], 1)
        self.assertEqual(board.unrouted(), {})
        self.assertEqual(board.check()["errors"], 0)
        self.assertGreater(board.unroute("SIG"), 0)               # taken up again, and only that net
        self.assertEqual(board.unrouted(), {"/SIG": 2})
        self.assertEqual(board.route(nets=["SIG"], time_s=10, max_vias=2)["left"], {})

    def test_a_netlist_becomes_a_sheet_and_a_generated_part_reaches_the_board(self):
        p = self.project
        reg = kh.parts.make("MYREG", package="SOT-23-5", pins=[(1, "VIN"), (2, "GND"), (3, "EN"), (4, "NC"), (5, "VOUT")])
        sch = p.schematic()
        built = sch.build(
            parts={"U1": {"lib": reg}, "C1": {"lib": "Device:C", "value": "1uF", "footprint": "Capacitor_SMD:C_0402_1005Metric"},
                   "C2": {"lib": "Device:C", "value": "1uF", "footprint": "Capacitor_SMD:C_0402_1005Metric"}},
            nets={"VBUS": ["U1.VIN", "U1.EN", "C1.1"], "+3V3": ["U1.VOUT", "C2.1"], "GND": ["U1.GND", "C1.2", "C2.2"]},
            no_connect=["U1.NC"], power_flags="all")      # VBUS comes from another sheet: flag it on purpose
        self.assertEqual(built["placed"], 3)
        self.assertEqual(built["problems"], [])
        self.assertEqual(sch.unconnected(), [])
        nets = sch.nets()
        self.assertEqual(sorted(nets["GND"]), ["C1.2", "C2.2", "U1.2"])
        board = p.board()
        self.assertEqual(board.sync()["problems"], [])
        self.assertEqual(len(board.pads("U1")), 5)

    def _sheet(self, **more):
        R, C = "Resistor_SMD:R_0402_1005Metric", "Capacitor_SMD:C_0402_1005Metric"
        parts = {"U1": {"lib": "Timer:NE555D", "footprint": "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm"},
                 "R1": {"lib": "Device:R", "value": "10k", "footprint": R}, "R2": {"lib": "Device:R", "value": "47k", "footprint": R},
                 "C1": {"lib": "Device:C", "value": "10uF", "footprint": C}, "C2": {"lib": "Device:C", "value": "100nF", "footprint": C},
                 "D1": {"lib": "Device:LED", "footprint": "LED_SMD:LED_0603_1608Metric"}, "R3": {"lib": "Device:R", "value": "330", "footprint": R},
                 "J1": {"lib": "Connector_Generic:Conn_01x02", "footprint": "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical"}}
        nets = {"+5V": ["U1.VCC", "U1.RST", "R1.1", "C2.1", "J1.1"], "GND": ["U1.GND", "C1.2", "C2.2", "R3.2", "J1.2"],
                "DISCH": ["U1.DISCH", "R1.2", "R2.1"], "THRES": ["U1.THRES", "U1.TRIG", "R2.2", "C1.1"], "OUT": ["U1.OUT", "D1.2"], "LED_K": ["D1.1", "R3.1"]}
        groups = {"Power input": ["J1", "C2"], "Timer": ["U1", "R1", "R2", "C1"], "Indicator": ["D1", "R3"]}
        sch = self.project.schematic()
        return sch, sch.build(parts, nets, groups, no_connect=["U1.CONT"], **more)

    def _wired(self, sch):
        """A net of the fixture that build() drew as a wire inside its block, so no label carries its name: (name, a pin, another pin)."""
        have = sch.nets()
        for name, pin, other in (("DISCH", "U1.7", "R1.2"), ("THRES", "U1.6", "R2.2"), ("LED_K", "D1.1", "R3.1")):
            if name not in have:
                return name, pin, other
        self.fail("no net of the fixture was wired inside its block")

    def _check_grid(self, sch):
        layout = sch.layout()
        self.assertTrue(layout["section_checks"]["ready"], layout["section_checks"])
        self.assertEqual(layout["section_checks"]["warnings"], [])
        sections = layout["sections"]
        boxes = [s["box"] for s in sections]
        left, top = min(b[0] for b in boxes), min(b[1] for b in boxes)
        right, bottom = max(b[2] for b in boxes), max(b[3] for b in boxes)
        self.assertAlmostEqual(sum((r - x) * (b - y) for x, y, r, b in boxes), (right - left) * (bottom - top))
        for section in sections:
            x0, y0, x1, y1 = section["box"]
            a, b, c, d = section["content"]
            self.assertAlmostEqual((a + c) / 2, (x0 + x1) / 2, delta=0.65, msg=section)
            self.assertAlmostEqual((b + d) / 2, (y0 + 10.16 + y1) / 2, delta=0.65, msg=section)
            self.assertGreaterEqual(min(a - x0, b - y0 - 10.16, x1 - c, y1 - d), 2.54)

    def test_symbol_trim_keeps_pin_alternates_assignments_and_the_other_instance_after_reload(self):
        self.project.close()
        path = os.path.join(self.dir, "blinky.kicad_sch")
        drawing = '''(symbol "Test:IC" (pin_names (offset 1.016))
            (symbol "IC_0_1" (rectangle (start -7.62 12.7) (end 7.62 -12.7)
                (stroke (width 0.254) (type default)) (fill (type background))))
            (symbol "IC_1_1"
                (pin input line (at -10.16 1.27 0) (length 2.54) (name "IN") (number "1") (alternate "ALT" output line))
                (pin output line (at 10.16 -1.27 180) (length 2.54) (name "OUT") (number "2"))))'''
        def instance(ref, x):
            return f'''(symbol (lib_id "Test:IC") (at {x} 50.8 0) (unit 1) (uuid "{ref}")
                (property "Reference" "{ref}" (at {x} 34.29 0) (effects (font (size 1.27 1.27))))
                (property "Value" "IC" (at {x} 36.83 0) (effects (font (size 1.27 1.27))))
                (property "Footprint" "Library:Package" (at {x} 50.8 0) (hide yes))
                (property "MPN" "Part-01" (at {x} 50.8 0) (hide yes))
                (pin "1" (uuid "{ref}-pin-1") (alternate "ALT")) (pin "2" (uuid "{ref}-pin-2")))'''
        with open(path, "w", encoding="utf-8") as f:
            f.write(f'''(kicad_sch (version 20250114) (generator "eeschema") (uuid "root") (paper "A4")
                (lib_symbols {drawing}) {instance("U1", 50.8)} {instance("U2", 101.6)}
                (wire (pts (xy 40.64 49.53) (xy 30.48 49.53)) (uuid "wire"))
                (label "DATA" (at 30.48 49.53 0) (uuid "net"))
                (no_connect (at 60.96 52.07) (uuid "nc")))''')
        self.project = kh.open(self.dir)
        sch = self.project.schematic()
        pins, nets = sch.pins("U1"), sch.nets()
        self.assertIn("U1", sch.optimize_symbol("U1"))
        self.project.save()
        self.project.close()
        self.project = kh.open(self.dir)
        sch = self.project.schematic()
        self.assertEqual(sch.pins("U1"), pins)
        self.assertEqual(sch.nets(), nets)
        with open(path, encoding="utf-8") as f:
            text = " ".join(f.read().split())
        self.assertIn(" ".join(drawing.split()), text)
        self.assertIn(" ".join(instance("U2", 101.6).split()), text)
        self.assertIn('(lib_name "IC_1") (lib_id "Test:IC")', text)
        self.assertEqual(text.count('(alternate "ALT" output line)'), 2)
        self.assertIn('(pin "1" (uuid "U1-pin-1") (alternate "ALT"))', text)
        self.assertIn('(no_connect (at 60.96 52.07)', text)
        self.assertEqual(text.count('(property "MPN" "Part-01"'), 2)
        self.assertEqual(text.count('(property "Footprint" "Library:Package"'), 2)
        with self.assertRaisesRegex(kh.HarnessError, "No safe trim"):
            sch.optimize_symbol("U1")

    def test_groups_are_framed_sections_with_titles_and_notes_and_nothing_overlaps(self):
        sch, built = self._sheet(notes={"Indicator": "R3 is 330 ohm for 10 mA: the LED is read in daylight.", "Timer": ["C1 is 10 uF, not the usual 1 uF, for a 1 Hz blink."]})
        self.assertEqual(built["problems"], [])
        self.assertEqual(built["sections"], 3)
        self.assertTrue(all(p["rotation"] == 0 for p in sch.parts(include_power=True) if p["ref"].startswith("#PWR")))
        self.assertEqual(built["overlaps"], 0, built.get("overlap_list"))
        self.assertEqual(sch.overlaps(), [])
        self.assertEqual(sch.unconnected(), [])
        self.assertEqual(sch.check()["errors"], 0)
        self.project.save()
        with open(os.path.join(self.dir, "blinky.kicad_sch"), encoding="utf-8") as f:
            text = f.read()
        secs = {s["title"]: s["parts"] for s in sch.sections()}
        self.assertEqual(secs, {"Power input": ["C2", "J1"], "Timer": ["C1", "R1", "R2", "U1"], "Indicator": ["D1", "R3"]})
        for title in ("Power input", "Timer", "Indicator"):
            self.assertIn(f'(text "{title}"', text)
        # The preceding LED has a visible library value even though no value was passed to build().
        # Both fields of the resistor still fit above the wire on opposite sides of its body.
        row = text.split('(property "Reference" "R3" ', 1)[1]
        rx, ry = map(float, re.search(r"\(at ([\d.]+) ([\d.]+)", row).groups())
        vx, vy = map(float, re.search(r'\(property "Value" "330" \(at ([\d.]+) ([\d.]+)', row).groups())
        left, right = sch.pin("R3.1").at, sch.pin("R3.2").at
        self.assertLess(rx, left[0])
        self.assertGreater(vx, right[0])
        self.assertAlmostEqual(ry, vy)
        self.assertLess(ry, left[1])
        self.assertIn([*sch.pin("D1.1").at, *left], sch.geometry()["wires"])
        self.assertIn("Note: R3 is 330 ohm", text)
        self.assertIn("for a 1 Hz blink", text)
        lay = sch.layout()
        area = lay["drawing_area"]
        self.assertTrue(area[0] <= lay["extent"][0] and lay["extent"][2] <= area[2] and lay["extent"][3] <= area[3], lay)

    def test_build_groups_signal_passives_and_keeps_short_label_stubs(self):
        sch = self.project.schematic()
        parts = {"U1": {"lib": "Sensor_Temperature:TMP102xxDRL", "value": "TMP102"},
                 "C1": {"lib": "Device:C", "value": "100nF"}, "J1": {"lib": "Connector_Generic:Conn_01x02", "value": "I2C"},
                 "R1": {"lib": "Device:R", "value": "4k7"}, "R2": {"lib": "Device:R", "value": "4k7"}}
        nets = {"+3V3": ["U1.V+", "R1.1", "R2.1", "C1.1"], "GND": ["U1.GND", "U1.ADD0", "C1.2"],
                "SDA": ["U1.SDA", "R1.2", "J1.1"], "SCL": ["U1.SCL", "R2.2", "J1.2"]}
        built = sch.build(parts, nets, no_connect=["U1.ALERT"], power_flags="all", review=False)
        self.assertEqual(built["problems"], [])
        self.assertEqual(sch.overlaps(), [])
        self._check_grid(sch)
        self.assertEqual({s["title"]: s["parts"] for s in sch.sections()},
                         {"Sensor": ["C1", "R1", "R2", "U1"], "Connectors": ["J1"]})
        for signal, pull in (("SDA", "R1"), ("SCL", "R2")):
            self.assertAlmostEqual(sch.pin(pull + ".2")["y"], sch.pin("U1." + signal)["y"])
            self.assertLess(sch.pin(pull + ".1")["y"], sch.pin(pull + ".2")["y"])
        geom = sch.geometry()
        labels = [l for l in geom["labels"] if l[0] in ("SDA", "SCL")]
        self.assertEqual(len(labels), 4)
        for name, x, y, kind in labels:
            self.assertEqual(kind, "global_label")
            wires = [w for w in geom["wires"] if [x, y] in (w[:2], w[2:4])]
            self.assertEqual(len(wires), 1, name)
            x0, y0, x1, y1 = wires[0][:4]
            self.assertAlmostEqual(abs(x1 - x0) + abs(y1 - y0), 1.27)
        unframed = sch.build(parts, nets, frames=False, no_connect=["U1.ALERT"], power_flags="all", review=False)
        self.assertEqual(unframed["sections"], 0)
        self.assertEqual(sch.sections(), [])

    def test_decoupling_heading_depends_on_capacitor_connections_and_keeps_group_notes(self):
        sch = self.project.schematic()
        parts = {f"C{i}": {"lib": "Device:C", "value": "100nF"} for i in range(1, 6)}
        parts["C4"]["value"] = "Bypass target"
        nets = {"+3V3": ["C1.1", "C2.1", "C3.1"], "GND": [f"C{i}.2" for i in range(1, 6)],
                "BYPASS_CTRL": ["C4.1"], "XTAL_IN": ["C5.1"]}
        groups = {"Bypass": ["C1"], "GPS capacitors": ["C2"], "Bypass mode": ["C3"],
                  "Bypass path": ["C4"], "Crystal load": ["C5"]}
        notes = {"Bypass": "Bypass mode requires JP1.", "GPS capacitors": "Fit near U2."}
        sch.build(parts, nets, groups, notes=notes, labels=["BYPASS_CTRL", "XTAL_IN"], review=False, power_flags="all")
        self.assertEqual({s["parts"][0]: s["title"] for s in sch.sections()},
                         {"C1": "Decoupling", "C2": "Decoupling", "C3": "Bypass mode",
                          "C4": "Bypass path", "C5": "Crystal load"})
        self.assertIn("BYPASS_CTRL", sch.nets())
        self.assertEqual(next(p["value"] for p in sch.parts() if p["ref"] == "C4"), "Bypass target")
        text = " ".join(i["sexpr"] for i in sch._call("get_items", kinds=["text"])["items"])
        for note in notes.values():
            self.assertIn(note, text)
        caps, rails = {"C1": "Device:C"}, {"+5V": ["C1.1"], "GND": ["C1.2"]}
        sch.build(caps, rails, review=False, power_flags="all")
        self.assertEqual([s["title"] for s in sch.sections()], ["Decoupling"])
        sch.build(caps, rails, frames=False, review=False, power_flags=False)
        sch.section("Bypass", ["C1"])
        self.assertEqual([s["title"] for s in sch.sections()], ["Decoupling"])

    def test_only_clear_supply_and_return_pairs_identify_decoupling(self):
        from kicad_harness.sheet import supply_capacitor, section_title
        for supply in ("+3V3", "+3.3V", "5V", "-12V", "AVDD", "VCC", "VDDA", "DVDD", "VBUS", "VUSB", "VBAT", "VSYS", "VIN"):
            self.assertTrue(supply_capacitor("C1", "Device:C_Polarized", ["AGND", supply]), supply)
        for net in ("VREF", "VOUT", "VDD_EN", "VCC_SENSE", "VIN_FB", "VDD_PG", "VDD_OK", "FILTER", "BYPASS", "DGND"):
            self.assertFalse(supply_capacitor("C1", "Device:C", ["GND", net]), net)
        self.assertFalse(supply_capacitor("C1", "Device:R", ["GND", "+5V"]))
        self.assertFalse(supply_capacitor("C1", "Device:C", ["+3V3", "+5V"]))
        self.assertFalse(supply_capacitor("C1", "Device:C", ["GND_SENSE", "+5V"]))
        self.assertEqual(section_title("Input filter", ["C1"], {"C1"}), "Input filter")
        self.assertEqual(section_title("Bypass enable", ["C1"], {"C1"}), "Bypass enable")
        self.assertEqual(section_title("Bypass", ["C1", "R1"], {"C1"}), "Bypass")

    def test_four_adjacent_sections_share_six_clear_strokes_and_centered_headings(self):
        sch = self.project.schematic()
        parts = {f"C{i}": {"lib": "Device:C", "value": "100nF"} for i in range(1, 13)}
        groups = {f"Bank {i + 1}": list(parts)[3*i:3*i + 3] for i in range(4)}
        nets = {"+3V3": [r + ".1" for r in parts], "GND": [r + ".2" for r in parts]}
        built = sch.build(parts, nets, groups, review=False, power_flags="all")  # supplied by the parent sheet
        self.assertEqual(sch.check()["errors"], 0)
        self.assertEqual(built["overlaps"], 0, built.get("overlap_list"))
        sections = sch.sections()
        self._check_grid(sch)
        self.assertEqual([s["title"] for s in sections], ["Decoupling"] * 4)
        self.assertCountEqual([s["parts"] for s in sections], list(groups.values()))
        items = sch._call("get_items", kinds=["polyline", "text"])["items"]
        lines = [it["sexpr"] for it in items if it["kind"] == "polyline"]
        self.assertEqual(len(lines), 6)
        for sx in lines:
            self.assertIn("(stroke (width 0.13) (type dash) (color 159 58 51 1))", sx)
            self.assertIn("(fill (type none))", sx)
        headings = [it["sexpr"] for it in items if it["kind"] == "text"]
        self.assertEqual(len(headings), len(sections))
        for sx in headings:
            self.assertTrue(sx.startswith('(text "Decoupling"'))
            x, y = map(float, re.search(r"\(at ([\d.]+) ([\d.]+)", sx).groups())
            section = next(s for s in sections if s["box"][0] < x < s["box"][2] and s["box"][1] < y < s["box"][3])
            x0, y0, x1, y1 = section["box"]
            self.assertAlmostEqual(x, (x0 + x1) / 2)
            self.assertAlmostEqual(y - y0, 5.08)
            self.assertIn("(size 3.5 3.5)", sx)
            self.assertIn("(bold yes)", sx)
            self.assertIn("(color 0 0 0 1)", sx)
            self.assertNotIn("(justify", sx)
        for x0, y0, x1, y1 in sch.geometry()["wires"]:
            if x0 == x1:
                self.assertAlmostEqual(abs(y1 - y0), 1.27)

    def test_blocked_dividers_refuse_the_whole_rectangle_without_leaving_a_title(self):
        sch = self.project.schematic()
        sch.place("Device:R", ref="R1", at=(76.2, 76.2))
        before = sch.nets()
        # Right edge at 76.2 mm crosses R1, so the entire proposal must fail together.
        with self.assertRaisesRegex(kh.HarnessError, "intersects"):
            sch.frame([30, 65, 72.39, 85], title="Blocked")
        self.assertEqual(sch._call("get_items", kinds=["polyline", "text"])["items"], [])
        self.assertEqual(sch.overlaps(), [])
        self.assertEqual(sch.nets(), before)

    def test_every_unit_of_a_multi_unit_symbol_is_drawn_and_wired(self):
        sch = self.project.schematic()
        R = lambda v: {"lib": "Device:R", "value": v, "footprint": "Resistor_SMD:R_0402_1005Metric"}
        parts = {"U1": {"lib": "Amplifier_Operational:LM358", "value": "LM358", "footprint": "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm"},
                 "R1": R("10k"), "R2": R("10k"), "R3": R("1k"), "C1": {"lib": "Device:C", "value": "100n", "footprint": "Capacitor_SMD:C_0402_1005Metric"}}
        nets = {"+5V": ["U1.8", "R1.1", "C1.1"], "GND": ["U1.4", "R2.2", "C1.2", "R3.2"], "MID": ["R1.2", "R2.1", "U1.3", "U1.5"],
                "OUTA": ["U1.1", "U1.2", "R3.1"], "OUTB": ["U1.7", "U1.6"]}
        built = sch.build(parts, nets, groups={"Buffer": list(parts)}, power_flags="all")      # +5V comes from another sheet
        self.assertEqual(built["problems"], [])
        self.assertEqual(built["overlaps"], 0, built.get("overlap_list"))
        self.assertEqual(sum(1 for p in sch.parts() if p["ref"] == "U1"), 3)      # units A, B and the power unit C
        got = sch.nets()
        for pins in nets.values():
            self.assertTrue(any(set(pins) <= set(v) for v in got.values()), (pins, got))
        self.assertEqual(sch.check()["errors"], 0)

    def test_tidy_keeps_a_built_sheet_and_clear_empties_sheet_and_board(self):
        sch, built = self._sheet()
        self._check_grid(sch)
        self.project.save()
        path = os.path.join(self.dir, "blinky.kicad_sch")
        with open(path, encoding="utf-8") as f:
            before = f.read()
        sch.title("Blinker (V1)", rev="V1")
        self.project.save()
        with open(path, encoding="utf-8") as f:
            before = f.read()
        self.assertIn('(title "Blinker (V1)")', before)
        self.assertIn('(rev "V1")', before)
        self.assertEqual(sch.overlaps(), [])
        self.assertEqual(sch.tidy()["overlaps"], 0)      # nothing is drawn over anything, so tidy moves nothing
        self._check_grid(sch)
        self.project.save()
        with open(path, encoding="utf-8") as f:
            self.assertEqual(f.read(), before)
        board = self.project.board()
        board.outline(0, 0, 50, 40)
        board.sync()
        board.flush()
        self.assertGreater(len(board.parts()), 0)
        self.assertEqual(board.sync()["added"], 0)       # nothing to bring over is a result, not an error
        sch.page("A2")
        self.assertEqual(board.clear(), len(built and sch.parts()))
        self.assertEqual(board.parts(), [])
        self.assertEqual(board._call("get_items", kinds=["gr_rect", "gr_line", "gr_poly"])["count"] > 0, True)   # the outline stays
        self.assertGreater(sch.clear(), 0)
        self.assertEqual(sch.parts(), [])
        self.assertIsNone(sch.layout(limit=1).get("extent"))
        again = self._sheet()[1]                          # a cleared sheet is built on the smallest page again
        self.assertEqual(again["page"], built["page"])
        self.assertEqual(again["overlaps"], 0)

    def test_a_later_script_finds_an_unlabelled_net_by_the_name_the_sheet_was_built_with(self):
        sch, built = self._sheet()
        self.assertEqual(built["problems"], [])
        name, pin, other = self._wired(sch)                         # wired inside its block: no label carries the name
        board = self.project.board()
        board.outline(100, 100, 130, 125)
        board.sync()
        self.project.save()
        self.project.close()
        self.project = kh.open(self.dir)                             # another script, another day
        board = self.project.board()
        self.assertEqual(self.project.net_pins, {})
        real = board._net(name)
        self.assertNotEqual(real, name)
        self.assertEqual(real, board.pad(pin)["net"])
        self.assertEqual(sorted(p for p in board.nets()[real]["pads"]), sorted(board.nets()[board.pad(other)["net"]]["pads"]))
        self.assertEqual(self.project.schematic().pin_names("Timer:NE555D")["7"].split(" ")[0], "DISCH")

    def test_a_redrawn_sheet_keeps_a_routed_board_routed(self):
        sch, built = self._sheet()
        board = self.project.board()
        board.outline(100, 100, 135, 130)
        board.sync()
        board.autoplace(outline=(100, 100, 135, 130))
        routed = board.route(time_s=20)
        self.assertEqual(routed["routed"], routed["connections"])
        before = board.check()["errors"]
        tracks = board.info()["track_length_mm"]
        pin = self._wired(sch)[1]
        old = board.pad(pin)["net"]
        sch.clear()
        self._sheet(labels=["DISCH", "THRES", "LED_K"])                 # the same circuit drawn again, with other net names
        res = board.sync()
        self.assertEqual(res["added"], 0)
        self.assertIn(old, res.get("nets_renamed", {}))
        self.assertNotEqual(board.pad(pin)["net"], old)
        self.assertEqual(board.unrouted(), {})
        self.assertEqual(board.check()["errors"], before)
        self.assertEqual(board.info()["track_length_mm"], tracks)

    def test_the_silkscreen_pass_leaves_every_reference_readable_and_on_nothing(self):
        sch, built = self._sheet()
        board = self.project.board()
        board.outline(100, 100, 130, 124)
        board.sync()
        board.autoplace(outline=(100, 100, 130, 124))
        board.route(time_s=15)
        silk = lambda: {k: v for k, v in board.check(warnings=True)["warnings_by_kind"].items() if k.startswith("silk") or k.startswith("text")}
        self.assertGreater(sum(silk().values()), 0)                 # as placed, references lie on pads and on each other
        done = board.silkscreen(rev="v1")
        self.assertEqual(done["references"], 8)
        self.assertEqual(done["hidden"], [])
        self.assertEqual(done["pin_labels"], {"J1": 2})
        self.assertIn("v1", done["mark"]["text"])
        self.assertEqual(silk(), {})
        self.assertEqual(board.check()["errors"], 0)
        again = board.silkscreen()                                   # a second pass finds nothing to do, and prints no second name
        self.assertEqual(again.get("moved", 0), 0)
        self.assertNotIn("mark", again)
        self.assertEqual(again["pin_labels"], done["pin_labels"])
        self.assertEqual(len([it for it in board._call("get_items", kinds=["gr_text"])["items"] if "SilkS" in it["sexpr"]]), 1)
        self.project.save()
        with open(os.path.join(self.dir, "blinky.kicad_pcb"), encoding="utf-8") as f:
            text = f.read()
        self.assertEqual(text.count('(fp_text user "+5V"'), 1)       # the pin names are part of the connector, printed once
        # on a board with no room the references shrink to the board's own minimum before any is hidden
        board.rules(min_text_height=0.6)
        small = board.silkscreen(size=3.0, pin_labels=False, name=False)
        self.assertEqual(small["min_size"], 0.6)
        self.assertTrue(small.get("resized"), small)
        self.assertEqual(silk(), {})

    def test_a_guarded_block_passes_when_only_looks_change_and_says_what_changed_when_the_circuit_does(self):
        sch, built = self._sheet()
        with sch.unchanged():                                        # looks only: the page and where the drawing sits on it
            sch.fit_page()
            sch.tidy()
        with self.assertRaises(kh.HarnessError) as bad:
            with sch.unchanged():
                sch.net("OUT", "R3.1")                               # joins LED_K to OUT: R3 now bypasses the LED
        self.assertIn("OUT", str(bad.exception))
        board = self.project.board()
        board.outline(100, 100, 130, 124)
        board.sync()
        board.autoplace(outline=(100, 100, 130, 124))
        board.route(time_s=15)
        with board.unchanged():
            tidy = board.cleanup()
            board.silkscreen(name=False)
        self.assertEqual(tidy["reopened"], {})
        self.assertEqual(board.cleanup()["removed"], 0)              # clean already: a result, not an error
        score = board.score()                                        # a routed, clean board is not capped; each part of the score is 0 to 100
        self.assertEqual(score["gates"], [])
        self.assertGreater(score["score"], 49)
        self.assertTrue(all(0 <= v <= 100 for v in score["parts"].values()), score)
        self.assertTrue({"space", "rotation", "tracks", "silkscreen"} <= set(score["parts"]), score)
        track = next(it for it in board._call("get_items", kinds=["segment"])["items"])
        with self.assertRaises(kh.HarnessError) as cut:
            with board.unchanged():
                board._edit({"op": "remove", "id": track["id"]})
        self.assertIn("open", str(cut.exception))
        capped = board.score()                                       # an open connection caps the score and says how to fix it
        self.assertLessEqual(capped["score"], 49)
        self.assertIn("board.route()", capped["gates"][0])

    def test_fit_page_picks_the_smallest_paper_and_moves_the_drawing_onto_it(self):
        sch, built = self._sheet()
        nets = sch.nets()
        sch.page("A1")
        sch._edit({"op": "move_region", "x0": 0, "y0": 0, "x1": 841, "y1": 594, "dx": 300 * 1.27, "dy": 200 * 1.27})   # far corner of a big page
        sch.flush()
        fit = sch.fit_page()
        self.assertEqual((fit["paper"], fit["was"], fit["fits"]), (built["page"], "A1", True))
        lay = sch.layout(limit=1)
        self.assertEqual((lay["paper"], lay["count"]), (built["page"], 0))
        area, ext = lay["drawing_area"], lay["extent"]
        self.assertLess(abs((ext[0] - area[0]) - (area[2] - ext[2])), 2.6)      # in the middle, left to right
        self.assertEqual(sch.nets(), nets)                                       # moved as one piece: nothing came apart
        self.assertEqual(sch.fit_page()["moved"], [0.0, 0.0])                    # already fitted: nothing moves
        # a drawing a little too wide for A3 gets a page of its own size instead of a half empty A2
        ext = sch.layout(limit=1)["extent"]
        sch.text("Far out", (ext[0] + 400, ext[1] + 5))
        sch.flush()
        wide = sch.fit_page()
        self.assertEqual((wide["paper"], wide["fits"]), ("User", True))
        lay = sch.layout(limit=1)
        self.assertEqual((lay["paper"], lay["count"], lay["page"]), ("User", 0, wide["size"]))
        self.assertTrue(420 < wide["size"][0] < 594 and wide["size"][1] == 297, wide)
        self.assertEqual(sch.nets(), nets)
        self.assertEqual(sch.fit_page(custom=False)["paper"], "A2")              # standard sizes only, when asked
        self.project.save()
        with open(os.path.join(self.dir, "blinky.kicad_sch"), encoding="utf-8") as f:
            self.assertIn('(paper "A2")', f.read())
        sch.clear()
        self.assertEqual(sch.fit_page()["paper"], "A3")                         # an empty sheet is the smallest page

    def test_the_layout_check_finds_what_is_drawn_over_something_else(self):
        sch, built = self._sheet()
        self.assertEqual(built["overlaps"], 0, built.get("overlap_list"))
        x, y = [(p["x"], p["y"]) for p in sch.parts() if p["ref"] == "U1"][0]
        sch.text("In the way", (x - 4, y))                      # text across the IC
        sch.place("Device:R", at=(x, y), ref="R9")               # a part on top of it
        sch.flush()
        found = sch.overlaps()
        self.assertTrue(any(o.startswith("text over a symbol") and "In the way" in o for o in found), found)
        self.assertTrue(any(o.startswith("symbols overlap") and "R9" in o and "U1" in o for o in found), found)
        sch.remove("R9")
        sch.flush()
        self.assertFalse(any("R9" in o for o in sch.overlaps()))

    def test_a_section_and_a_note_can_be_added_to_a_sheet_that_exists(self):
        sch = self.project.schematic()
        sch.place("Device:R", at=(60.96, 60.96), ref="R1", value="4k7")
        sch.place("Device:R", at=(76.2, 60.96), ref="R2", value="4k7")
        sch.net("+3V3", "R1.1", "R2.1")
        sch.net("SDA", "R1.2")
        sch.net("SCL", "R2.2")
        box = sch.section("I2C pull-ups", ["R1", "R2"], notes="4k7 because the bus is 400 kHz with three devices on it.")
        self.assertEqual(sch.overlaps(), [])
        ext = sch.layout(of=["R1", "R2"])["extent"]
        self.assertTrue(box[0] < ext[0] and box[1] < ext[1] and box[2] > ext[2] and box[3] > ext[3], (box, ext))
        at = sch.note("R2 is fitted only on the board with the display.", near="R2")
        self.assertEqual(sch.overlaps(), [])
        self.assertTrue(abs(at[0] - 76.2) < 60 and abs(at[1] - 60.96) < 60, at)

    def test_a_design_too_large_for_the_page_gets_a_larger_page(self):
        sch = self.project.schematic()
        parts, nets, groups = {}, {}, {}
        for b in range(6):
            refs = []
            for i in range(10):
                r = f"R{b * 10 + i + 1}"
                parts[r] = {"lib": "Device:R", "value": "1k", "footprint": "Resistor_SMD:R_0402_1005Metric"}
                nets.setdefault(f"BUS{b}_{i}", []).append(r + ".1")
                nets.setdefault("GND", []).append(r + ".2")
                refs.append(r)
            groups[f"Bank {b + 1}"] = refs
        built = sch.build(parts, nets, groups)
        self.assertEqual(built["overlaps"], 0, built.get("overlap_list"))
        self.assertIn(built["page"], ("A3", "A2"))
        self.project.save()
        with open(os.path.join(self.dir, "blinky.kicad_sch"), encoding="utf-8") as f:
            self.assertIn(f'(paper "{built["page"]}")', f.read())

    def test_signal_domains_ground_vias_and_keepouts(self):
        p = self.project
        sch = p.schematic()
        r = {"lib": "Device:R", "value": "1k", "footprint": "Resistor_SMD:R_0603_1608Metric"}
        sch.build({"R1": r, "R2": r, "R3": r, "R4": r},
                  {"GND": ["R1.2", "R2.2", "R3.2", "R4.2"], "ANT": ["R1.1", "R2.1"], "TEMP_OUT": ["R3.1", "R4.1"]},
                  labels=["TEMP_OUT"])     # ANT is wired inside its block and has no label: the router still learns its name
        board = p.board()
        board.sync()
        board.outline(100, 100, 130, 120)
        for ref, at in {"R1": (105, 105), "R2": (125, 105), "R3": (105, 112), "R4": (125, 112)}.items():
            board.move(ref, at)
        board.zone("GND", layer="F.Cu", connect="solid")
        board.zone("GND", layer="B.Cu", connect="solid")
        board.keepout([112, 114, 118, 119], name="no copper here")
        routed = board.route(kinds={"TEMP_OUT": "analog"}, fence={"spacing": 2.5}, time_s=15)
        self.assertEqual(routed["left"], {}, routed)
        ant = board.pad("R1.1")["net"]
        self.assertTrue(ant.startswith("Net-("), ant)
        self.assertEqual(routed["domains"]["kept_apart"], {ant: "rf", "/TEMP_OUT": "analog"})
        fence = next(f for f in routed["ground_vias"] if f["net"] == ant)
        self.assertGreaterEqual(fence["fence"], 8, routed)          # a 20 mm run, both sides, every 2.5 mm
        self.assertEqual(fence["ground"], "GND")
        self.assertEqual(board.check()["errors"], 0)
        board.zone("GND", layer="F.Cu", box=[100, 100, 112, 110])     # a second pour of a net on a layer: its own outline, not the first one's points as a Python list
        sx = [z.get("sexpr", "") for z in board._call("get_items", kinds=["zone"]).get("items", [])]
        self.assertFalse([x for x in sx if '(pts "[' in x], sx)
        self.assertTrue(any(re.search(r"\(xy 112(\.0)? 110(\.0)?\)", x) for x in sx), sx)
        off = board.route(nets=["ANT"], separate=False, fence=False)   # both can be turned off; nothing left to route here
        self.assertEqual(off["routed"], 0)
        p.save()
        with open(os.path.join(self.dir, "blinky.kicad_pcb"), encoding="utf-8") as f:
            text = f.read()
        self.assertIn("(keepout", text)
        self.assertIn("(copperpour not_allowed)", text)
        with self.assertRaises(Exception):
            board.route(kinds={"TEMP_OUT": "loud"})

    def test_zone_priority_and_a_second_net_on_a_poured_layer(self):
        self._sheet()
        board = self.project.board()
        board.sync()
        board.outline(100, 100, 130, 125)
        self.assertEqual(board.zone("GND", layer="F.Cu")["priority"], 0)
        island = board.zone("+5V", layer="F.Cu", box=[105, 105, 115, 115])     # inside the GND plane: one above it, cut out of it
        self.assertEqual(island["priority"], 1)
        with self.assertRaises(kh.HarnessError):
            board.zone("+5V", layer="F.Cu", box=[100, 100, 130, 125])         # the whole layer again at GND's priority: refused
        with self.assertRaises(kh.HarnessError):      # a plane a little larger than the board is not an island round a whole-board pour
            board.zone("+5V", layer="F.Cu", box=[99.8, 99.9, 130.1, 125.2])
        board.zone("+5V", layer="B.Cu", box=[99.8, 99.9, 130.1, 125.2])      # a person's supply plane over the whole layer
        with self.assertRaises(kh.HarnessError):      # ground over all of it would take the plane: refused, not raised above it
            board.zone("GND", layer="B.Cu")
        self.assertEqual(board.zone("+5V", layer="F.Cu", box=[(100, 100), (130, 100), (130, 125)], priority=2)["priority"], 2)   # a polygon, priority given
        zs = sorted((z["net"], z["priority"]) for z in board.zones())
        self.assertEqual(zs, [("+5V", 0), ("+5V", 1), ("+5V", 2), ("GND", 0)])
        board.add_item('(zone (net "GND") (layer "B.Cu") (priority 3) (hatch edge 0.5) (connect_pads (clearance 0.3)) (min_thickness 0.25) '
                       '(fill (thermal_gap 0.3) (thermal_bridge_width 0.4)) (polygon (pts (xy 100 100) (xy 130 100) (xy 130 125) (xy 100 125))))')
        self.assertIn(("GND", 3), [(z["net"], z["priority"]) for z in board.zones()])     # a zone written by hand is on its net, not netless

    def test_swap_footprint_keeps_place_and_nets(self):
        self._sheet()
        board = self.project.board()
        board.sync()
        board.outline(100, 100, 130, 125)
        board.move("R1", (110, 110))
        r = board.swap_footprint("R1", "Resistor_SMD:R_0603_1608Metric")
        self.assertEqual(r["netless_pads"], [], r)
        part = next(p for p in board.parts() if p["ref"] == "R1")
        self.assertIn("R_0603", part["footprint"])
        self.assertAlmostEqual(part["x"], 110, places=2); self.assertAlmostEqual(part["y"], 110, places=2)
        self.assertEqual(board.pad("R1.1")["net"].lstrip("/"), "+5V")

    def test_four_layers_plain_net_names_and_a_blocked_net_is_a_result(self):
        sch, built = self._sheet()
        board = self.project.board()
        board.sync()
        board.outline(100, 100, 130, 125)
        board.layers(4, planes=["In1.Cu"])
        self.assertEqual(board.info()["copper_layers"], ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"])
        board.zone("GND", layer="In1.Cu")
        board.autoplace(outline=(100, 100, 130, 125))
        self.assertTrue(any("THRES" in n for n in board.nets()))     # TRIG and THRES are tied at the chip now, so KiCad names the net after a pin
        routed = board.route(order=["THRES"], widths={"+5V": 0.4}, time_s=20)   # the schematic's names, without the slash
        self.assertEqual(routed["left"], {}, routed)
        self.assertEqual(board.check(kind="unconnected_items")["first"], [])
        again = board.route(nets=["THRES"])                                     # nothing left: a result, not an exception
        self.assertEqual(again["routed"], 0)
        self.project.save()
        with open(os.path.join(self.dir, "blinky.kicad_pcb"), encoding="utf-8") as f:
            self.assertIn('"In2.Cu"', f.read())

    def test_a_wrong_call_says_what_is_wrong(self):
        sch = self.project.schematic()
        with self.assertRaises(kh.HarnessError) as e:
            sch.pin("U9.1")
        self.assertIn("U9", str(e.exception))


if __name__ == "__main__":
    unittest.main()
