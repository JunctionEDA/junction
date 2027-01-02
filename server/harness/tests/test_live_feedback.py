"""Regressions from live MCP use (2026-12-18), on synthetic fixtures only.

- sch.build with one pin parts (Connector_Generic:Conn_01x01 terminals) beside a controller with two FETs: it raised
  StopIteration with several groups and failed with one group.
- parts.make guessed LM5146-style pins wrong: COMP (error amplifier output) as a ground because it starts with COM,
  SW as a logic output.  Explicit types must win and bad ones be refused.
- build's automatic PWR_FLAG must not hide a supply that nothing drives.

Needs Node, the built engine and KiCad's libraries for the drawing tests; those are skipped when one is missing.
"""
import shutil
import tempfile
import unittest

import kicad_harness as kh
from kicad_harness import parts as P
from kicad_harness.parts import symbol as symgen

R = "Resistor_SMD:R_0603_1608Metric"
C = "Capacitor_SMD:C_0805_2012Metric"
Q = "Package_TO_SOT_SMD:TO-252-2"
J = "Connector_PinHeader_2.54mm:PinHeader_1x01_P2.54mm_Vertical"

# a synthetic two-FET buck controller with LM5146-like pin names (not a vendor symbol)
CTRL_PINS = [(1, "PGOOD"), (2, "EN"), (3, "RT"), (4, "COMP"), (5, "FB"), (6, "AGND"), (7, "SS/TRK"), (8, "EXTCOMP"), (9, "VCC"),
             (10, "PGND"), (11, "LO"), (12, "SW"), (13, "HO"), (14, "BST"), (15, "VIN"), (16, "VIN"), (17, "SYNCOUT"),
             (18, "SYNCIN"), (19, "PAD")]


class PinTypes(unittest.TestCase):
    """No engine needed: the symbol is made in Python."""

    def types(self, part):
        out = {}
        for _, (name, t) in sorted(part.pin_types().items(), key=lambda kv: int(kv[0]) if kv[0].isdigit() else 999):
            out.setdefault(name, t)      # a name on several pins: inspect the first one
        return out

    def test_comp_is_an_output_not_a_ground(self):
        for name in ("COMP", "EXTCOMP"):
            self.assertEqual(symgen.guess_type(name), "output", name)
        for name in ("COM", "PCOM", "AGND", "PGND", "SGND", "GND2", "VSS", "VEE", "PAD"):
            self.assertEqual(symgen.guess_type(name), "power_in", name)
        for name in ("COMMON_MODE", "COMPARATOR_IN"):
            self.assertNotEqual(symgen.guess_type(name), "power_in", name)

    def test_power_stage_pins_are_passive_and_gate_drives_outputs(self):
        for name in ("SW", "LX", "BST", "BOOT", "CB"):
            self.assertEqual(symgen.guess_type(name), "passive", name)
        for name in ("HO", "LO", "DRVH", "DRVL"):
            self.assertEqual(symgen.guess_type(name), "output", name)
        self.assertEqual(symgen.guess_type("BOOT0"), "input")      # a microcontroller's boot strap is not a bootstrap pin
        self.assertEqual(symgen.guess_type("VIN"), "power_in")

    def test_the_controller_symbol_gets_these_types(self):
        t = self.types(P.make("BUCKCTRL", CTRL_PINS, "VQFN-20 6x6"))
        self.assertEqual(t["COMP"], "output")
        self.assertEqual(t["SW"], "passive")
        self.assertEqual(t["VIN"], "power_in")
        self.assertEqual(t["AGND"], "power_in")

    def test_explicit_types_win_by_name_number_or_tuple(self):
        pins = [p if p[1] != "SW" else (12, "SW", "output") for p in CTRL_PINS]
        part = P.make("BUCKCTRL", pins, "VQFN-20 6x6", types={"VCC": "power_out", "4": "open_collector"})
        t = self.types(part)
        self.assertEqual(t["VCC"], "power_out")
        self.assertEqual(t["COMP"], "open_collector")
        self.assertEqual(t["SW"], "output")
        part.fix(types={"COMP": "output"})
        self.assertEqual(self.types(part)["COMP"], "output")
        self.assertEqual(self.types(part)["VCC"], "power_out")      # earlier overrides stay

    def test_bad_types_are_refused(self):
        with self.assertRaises(ValueError):
            P.make("X", [(1, "A", "outptu")], "SOT-23-3")
        with self.assertRaises(ValueError):
            P.make("X", [(1, "A")], "SOT-23-3", types={"A": "power"})
        with self.assertRaises(ValueError):
            P.make("X", [(1, "A")], "SOT-23-3", types={"B": "output"})      # no such pin


class BuildWithTerminals(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="kh-live-")
        try:
            self.project = kh.new(self.dir, "buck")
            self.project.schematic().lib("Connector_Generic:Conn_01x01")
        except (kh.HarnessError, OSError) as e:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.skipTest(f"the design engine or KiCad's libraries are not available: {e}")

    def tearDown(self):
        self.project.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def design(self, ctrl_types=None):
        ctrl = P.make("BUCKCTRL", CTRL_PINS, "VQFN-20 6x6", types=ctrl_types)
        parts = {"U1": ctrl,
                 "Q1": {"lib": "Device:Q_NMOS", "value": "NMOS 100V", "footprint": Q},
                 "Q2": {"lib": "Device:Q_NMOS", "value": "NMOS 100V", "footprint": Q},
                 "L1": {"lib": "Device:L", "value": "10uH"},
                 "C1": {"lib": "Device:C", "value": "4.7uF", "footprint": C}, "C2": {"lib": "Device:C", "value": "47uF", "footprint": C},
                 "C3": {"lib": "Device:C", "value": "100nF", "footprint": C}, "C4": {"lib": "Device:C", "value": "1uF", "footprint": C},
                 "R1": {"lib": "Device:R", "value": "100k", "footprint": R}, "R2": {"lib": "Device:R", "value": "10k", "footprint": R},
                 "J1": {"lib": "Connector_Generic:Conn_01x01", "value": "HV", "footprint": J},
                 "J2": {"lib": "Connector_Generic:Conn_01x01", "value": "GND", "footprint": J},
                 "J3": {"lib": "Connector_Generic:Conn_01x01", "value": "12V", "footprint": J},
                 "J4": {"lib": "Connector_Generic:Conn_01x01", "value": "GND", "footprint": J}}
        nets = {"VIN": ["U1.15", "U1.16", "Q1.D", "C1.1", "J1.1"],
                "GND": ["U1.6", "U1.10", "U1.19", "Q2.S", "C1.2", "C2.2", "C4.2", "R2.2", "J2.1", "J4.1"],
                "SW": ["U1.12", "Q1.S", "Q2.D", "L1.1", "C3.2"], "HO": ["U1.13", "Q1.G"], "LO": ["U1.11", "Q2.G"], "BST": ["U1.14", "C3.1"],
                "+12V": ["L1.2", "C2.1", "R1.1", "J3.1"], "FB": ["U1.5", "R1.2", "R2.1"], "VCC": ["U1.9", "C4.1"]}
        return parts, nets

    def check_built(self, r, parts):
        self.assertEqual(r["placed"], len(parts))
        refs = set(self.project.schematic().refs())
        self.assertTrue(set(parts) <= refs, set(parts) - refs)
        for j in ("J1", "J2", "J3", "J4"):
            self.assertFalse([u for u in r["unconnected"] if u.startswith(j + ".")], r["unconnected"])
        self.assertEqual(r["overlaps"], 0)

    def test_three_groups_with_one_pin_terminals(self):
        parts, nets = self.design({"VCC": "power_out"})
        r = self.project.schematic().build(parts, nets, {"Controller": ["U1", "C3", "C4", "R1", "R2"], "Power stage": ["Q1", "Q2", "L1", "C1", "C2"],
                                                         "Terminals": ["J1", "J2", "J3", "J4"]}, review=False)
        self.check_built(r, parts)

    def test_one_group_with_one_pin_terminals(self):
        parts, nets = self.design({"VCC": "power_out"})
        r = self.project.schematic().build(parts, nets, {"Buck": list(parts)}, review=False)
        self.check_built(r, parts)

    def test_terminals_in_a_group_of_their_own_and_multi_pin_connector(self):
        sch = self.project.schematic()
        parts = {"J1": {"lib": "Connector_Generic:Conn_01x01", "value": "IN", "footprint": J},
                 "J2": {"lib": "Connector_Generic:Conn_01x02", "value": "OUT", "footprint": "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical"},
                 "R1": {"lib": "Device:R", "value": "1k", "footprint": R}}
        r = sch.build(parts, {"A": ["J1.1", "R1.1"], "B": ["R1.2", "J2.1"], "GND": ["J2.2"]}, {"In": ["J1"], "Out": ["J2", "R1"]}, review=False)
        self.assertEqual(r["placed"], 3)
        self.assertFalse(r["unconnected"], r["unconnected"])

    def test_a_supply_nothing_drives_is_reported_not_flagged(self):
        parts, nets = self.design()           # VCC stays power_in: an LDO output the part does not say it drives
        sch = self.project.schematic()
        r = sch.build(parts, nets, {"Buck": list(parts)}, review=False)
        self.assertIn("VCC", sch.unsourced)
        self.assertTrue(any("supply VCC" in p for p in r["problems"]), r["problems"])
        flags = {p["ref"] for p in sch.parts(include_power=True) if p["lib_id"] == "power:PWR_FLAG"}
        nets = sch.nets()
        vcc = nets.get("VCC") or nets.get("/VCC") or []
        self.assertTrue(vcc)
        self.assertFalse([q for q in vcc if q.partition(".")[0] in flags], vcc)      # VIN and GND come in on terminals; VCC gets no flag


if __name__ == "__main__":
    unittest.main()


class HeaderPowerPins(unittest.TestCase):
    """A programming header whose first two pins are GND and 3V3, beside a SPI flash: build joined the two nets."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="kh-hdr-")
        try:
            self.project = kh.new(self.dir, "prog")
            self.project.schematic().lib("Connector_Generic:Conn_01x08")
        except (kh.HarnessError, OSError) as e:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.skipTest(f"the design engine or KiCad's libraries are not available: {e}")

    def tearDown(self):
        self.project.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def design(self, order=("GND", "+3V3", "CRESET", "CDONE", "FCS", "FCLK", "MOSI", "MISO")):
        flash = P.make("SPIFLASH8", [(1, "/CS"), (2, "DO"), (3, "/WP"), (4, "GND"), (5, "DI"), (6, "CLK"), (7, "/HOLD"), (8, "VCC")], "SOIC-8")
        parts = {"U3": flash, "C9": {"lib": "Device:C", "value": "100nF", "footprint": C},
                 "R7": {"lib": "Device:R", "value": "10k", "footprint": R},
                 "J4": {"lib": "Connector_Generic:Conn_01x08", "value": "PROG", "footprint": "Connector_PinHeader_2.54mm:PinHeader_1x08_P2.54mm_Vertical"}}
        nets = {"GND": ["U3.4", "C9.2"], "+3V3": ["U3.8", "C9.1", "R7.1", "U3.3", "U3.7"], "CRESET": [], "CDONE": [], "FCS": ["U3.1", "R7.2"],
                "FCLK": ["U3.6"], "MOSI": ["U3.5"], "MISO": ["U3.2"]}
        for i, n in enumerate(order, 1):
            nets[n].append(f"J4.{i}")
        return parts, nets

    def exact(self, sch, nets):
        """Every requested net is one net on the sheet holding exactly its pins."""
        got = [set(v) for v in sch.nets().values()]
        for name, pins in nets.items():
            homes = [g for g in got if set(pins) & g]
            self.assertEqual(len(homes), 1, f"{name} is split: {homes}")
            self.assertEqual(homes[0], set(pins), f"{name}: {sorted(homes[0] ^ set(pins))} differ")

    def test_adjacent_ground_and_supply_pins_stay_apart(self):
        for swap in (True, False):
            with self.subTest(swap_pins=swap):
                parts, nets = self.design()
                sch = self.project.schematic()
                r = sch.build(parts, nets, {"Flash": list(parts)}, review=False, swap_pins=swap)
                self.assertNotIn("miswired", r)
                self.exact(sch, nets)
                self.assertEqual(r["overlaps"], 0, r.get("overlap_list"))
                sch.tidy()
                self.exact(sch, nets)          # moving names never moves a connection
                sch.clear()

    def test_interleaved_rails_stay_upright_and_clear_of_neighbouring_labels(self):
        sch = self.project.schematic()
        for names in (("AGND", "SIG_D", "VCC", "SIG_E", "+5V", "+3V3", "GND", "SIG_C"),
                      ("SIG_C", "SIG_E", "SIG_D", "+3V3", "AGND", "+5V", "VCC", "GND")):
            nets = {net: [f"J1.{i}"] for i, net in enumerate(names, 1)}
            r = sch.build({"J1": {"lib": "Connector_Generic:Conn_01x08", "value": "PROG"}}, nets,
                          {"Connector": ["J1"]}, review=False, labels=[n for n in names if n.startswith("SIG")])
            self.assertEqual(r["overlaps"], 0, r.get("overlap_list"))
            self.assertTrue(all(p["rotation"] == 0 for p in sch.parts(include_power=True) if p["ref"].startswith("#PWR")))
            self.exact(sch, nets)

    def test_supply_then_ground_and_both_sides(self):
        parts, nets = self.design(("+3V3", "GND", "CRESET", "CDONE", "FCS", "FCLK", "MOSI", "MISO"))
        sch = self.project.schematic()
        r = sch.build(parts, nets, {"Flash": list(parts)}, review=False)
        self.exact(sch, nets)
        self.assertEqual(r["overlaps"], 0, r.get("overlap_list"))
        self.assertTrue(all(p["rotation"] == 0 for p in sch.parts(include_power=True) if p["ref"].startswith("#PWR")))

    def test_a_mismatch_fails_with_a_diff_or_is_refused_in_a_dry_run(self):
        parts, nets = self.design()
        sch = self.project.schematic()
        real = type(sch)._miswired
        type(sch)._miswired = lambda self, n: ["GND: also joined to J4.2, U3.8"]      # as if the drawing had joined them
        try:
            with self.assertRaises(kh.HarnessError) as e:
                sch.build(parts, nets, {"Flash": list(parts)}, review=False)
            self.assertIn("GND: also joined to J4.2", str(e.exception))
            self.assertIn("not kept", str(e.exception))
            self.assertTrue(any("also joined" in x for x in self.project.refused))
            with self.assertRaises(kh.HarnessError):
                self.project.save()           # a refused sheet is never written
            self.project.refused = []
            self.project.dry_run = True
            r = sch.build(parts, nets, {"Flash": list(parts)}, review=False)
            self.assertEqual(r["miswired"], ["GND: also joined to J4.2, U3.8"])
        finally:
            type(sch)._miswired = real
            self.project.dry_run = False
            self.project.refused = []
