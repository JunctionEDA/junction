"""Query and batch edit, panelization, 3D body clearance and AC PDN impedance from Python: board.query(),
board.set_where(), board.panelize(), board.body_clearance() and board.pdn_ac() through the design engine, on small
boards written out here.  The engines' own tests are in server/static/tests/gaps-batch2.test.js.  Needs Node and the
built engine (server/static/dist/harness-engine.js); skipped when they are missing.
"""
import os
import tempfile

from test_physics import Boards, edge, part, track, via


class GapsBatch2(Boards):
    def small_board(self):
        return self.open(edge((100, 100, 130, 120)),
                         part("U1", (115, 110), [("1", -1, 0, 0.6, 0.6, "+3V3", "VDD"), ("2", 1, 0, 0.6, 0.6, "GND", "GND")], value="MCU"),
                         part("C1", (110, 110), [("1", -0.5, 0, 0.6, 0.6, "+3V3"), ("2", 0.5, 0, 0.6, 0.6, "GND")], value="100n", lib="Capacitor_SMD:C_0402_1005Metric"),
                         part("C2", (120, 110), [("1", -0.5, 0, 0.6, 0.6, "+3V3"), ("2", 0.5, 0, 0.6, 0.6, "GND")], value="10u", lib="Capacitor_SMD:C_0805_2012Metric"),
                         track("+3V3", [(109.5, 110), (109.5, 112)], width=0.2), track("GND", [(110.5, 110), (110.5, 113)], width=0.2),
                         via("+3V3", (109.5, 112)), via("GND", (110.5, 113)))

    def test_query_lists_matches_and_set_where_edits_them(self):
        board = self.small_board()
        rows = board.query("A.Type == 'Track'")
        self.assertEqual(sorted(r["net"] for r in rows), ["+3V3", "GND"])
        self.assertEqual({r["width"] for r in rows}, {0.2})
        pads = board.query("A.Type == 'Pad' && A.NetName == 'GND'")
        self.assertEqual(sorted(f"{r['ref']}.{r['pad']}" for r in pads), ["C1.2", "C2.2", "U1.2"])
        out = board.set_where("A.Type == 'Track' && A.NetName == '+3V3'", width=0.4)
        self.assertEqual(out["edited"], 1)
        self.assertEqual(sorted(r["width"] for r in board.query("A.Type == 'Track'")), [0.2, 0.4])

    def test_panelize_writes_a_panel_board(self):
        board = self.small_board()
        path = os.path.join(tempfile.mkdtemp(prefix="kh-panel-"), "panel.kicad_pcb")
        out = board.panelize(3, 2, separation="mousebites", save=path)
        self.assertEqual(out["boards"], 6)
        self.assertGreater(out["tabs"], 0)
        self.assertGreater(out["holes"], 0)
        with open(path, encoding="utf-8") as f:
            text = f.read()
        self.assertIn('"Board_6-GND"', text)
        self.assertIn("Fiducial", text)

    def test_body_clearance_reports_colliding_bodies(self):
        def body(ref, x):   # a part with a 3 x 3 mm courtyard and a Height field
            p = part(ref, (x, 110), [("1", -0.5, 0, 0.5, 0.5, ""), ("2", 0.5, 0, 0.5, 0.5, "")], value="X")
            return p[:-1] + f' (property "Height" "2" (at 0 0) (layer "F.Fab") (uuid "h-{ref}") (hide yes)) (fp_rect (start -1.5 -1.5) (end 1.5 1.5) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "cy-{ref}")))'
        board = self.open(edge((100, 100, 130, 120)), body("U1", 110), body("U2", 112))
        rows = board.body_clearance()
        self.assertTrue(any(r["code"] == "body_clearance" and r["severity"] == "error" and sorted(r["refs"]) == ["U1", "U2"] for r in rows), rows)

    def test_pdn_ac_finds_the_decaps_and_suggests_more(self):
        board = self.small_board()
        svg = os.path.join(tempfile.mkdtemp(prefix="kh-pdn-"), "z.svg")
        out = board.pdn_ac("+3V3", target_ohm=0.02, f_max=3e7, svg=svg, fill=False)
        self.assertEqual(sorted(c["ref"] for c in out["capacitors"]), ["C1", "C2"])
        self.assertEqual(out["load"], ["U1"])
        self.assertFalse(out["ok"])
        self.assertTrue(out["suggestions"])
        self.assertTrue(os.path.getsize(svg) > 500)
        loose = board.pdn_ac("+3V3", target_ohm=5, f_max=1e7, fill=False)
        self.assertTrue(loose["ok"], loose)
