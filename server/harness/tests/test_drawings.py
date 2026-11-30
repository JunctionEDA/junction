"""Fabrication and assembly drawings from Python: Project.new_drawing(), Project.drawing() and the Drawing they give
(mcp/drawings.ts through the design engine), on a small board written out here.  The renderer's own tests are in
server/static/tests/drawings.test.js.  Needs Node and the built engine (server/static/dist/harness-engine.js);
skipped when they are missing.
"""
import os
import unittest

import kicad_harness as kh
from test_physics import Boards, edge, part


class Drawings(Boards):
    def board(self):
        return self.open(edge((100, 100, 140, 125)),
                         part("U1", (110, 110), [("1", 0, 0, 0.6, 0.6, "A"), ("2", 0, 2, 0.6, 0.6, "B")], value="MCU"),
                         part("R1", (125, 115), [("1", -0.8, 0, 0.9, 0.9, "A"), ("2", 0.8, 0, 0.9, 0.9, "B")], value="10k"))

    def test_a_drawing_from_a_template_is_written_beside_the_board_and_reopens(self):
        self.board()
        d = self.project.new_drawing("fabrication_assembly", name="Fab")
        self.assertIsInstance(d, kh.Drawing)
        got = d.get()
        self.assertEqual([s["name"] for s in got["sheets"]][:1], ["Fabrication"])
        dims = sorted(o["from_board"]["value_mm"] for o in d.objects("dimension"))
        self.assertEqual(dims, [25, 40])
        # a dimension of its own, by text anchors, then the title block
        view = d.objects("board_view")[0]
        rv = d.add("dimension", view=view["id"], a="U1.1", b="R1", offset=6)
        added = [o for s in rv["sheets"] for o in s["objects"] if o["id"] == rv["changed"][0]][0]
        self.assertAlmostEqual(added["from_board"]["value_mm"], 15.0, places=3)
        d.update("title_block", revision="B")
        self.assertEqual(d.get()["title_block"]["revision"], "B")
        pdf = d.export(os.path.join(self.dir, "fab.pdf"))
        self.assertGreaterEqual(pdf["pages"], 2)
        with open(pdf["written"], "rb") as f:
            self.assertEqual(f.read(5), b"%PDF-")
        self.assertIn("svg", d.render(1))
        written = self.project.save(force=True)
        self.assertTrue(any(w.endswith("drawings/Fab.jdrw") for w in written), written)
        self.assertTrue(os.path.exists(os.path.join(self.dir, "drawings", "Fab.jdrw")))
        # opened again, the drawing is found by its name
        again = kh.open(self.dir)
        try:
            self.assertEqual(again.drawing("Fab").get()["title_block"]["revision"], "B")
        finally:
            again.close()

    def test_unknown_names_are_refused_in_words(self):
        self.board()
        with self.assertRaises(kh.HarnessError):
            self.project.drawing("Nope")
        d = self.project.new_drawing("blank")
        with self.assertRaises(kh.HarnessError):
            d.add("text", colour="red")


if __name__ == "__main__":
    unittest.main()
