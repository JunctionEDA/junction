"""The add-ins' IDX reader and writer against Junction's own (pcb-tools/mcad-idx.ts, through ts_bridge.js).

Run from server/: python3 -m unittest discover -s mcad/tests
"""

import json
import math
import os
import shutil
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from junction_mcad import idx as I  # noqa: E402
from junction_mcad import sync as S  # noqa: E402

NODE = shutil.which("node")
BUILT = os.path.exists(os.path.join(HERE, "..", "..", "static", "pcb-tools.js"))


def ts(op, **kw):
    kw["op"] = op
    r = subprocess.run([NODE, os.path.join(HERE, "ts_bridge.js")], input=json.dumps(kw), capture_output=True, text=True, timeout=60)
    if r.returncode:
        raise AssertionError(r.stderr)
    return json.loads(r.stdout)


def norm(items):
    """Items as comparable dicts (JSON drops undefined; Python keeps None)."""
    return sorted(({k: v for k, v in i.items() if v is not None} for i in items), key=lambda i: i["key"])


SQUARE = [[-1, -1], [1, -1], [1, 1], [-1, 1]]


class PythonOnly(unittest.TestCase):
    def test_round_trip(self):
        items = [
            {"key": "BOARD", "kind": "board", "name": "Board", "poly": [[0, 0], [40, 0], [40, 20], [0, 20]], "thickness": 1.2},
            {"key": "CUTOUT_1", "kind": "cutout", "name": "Cutout 1", "poly": [[30, 5], [35, 5], [35, 10], [30, 10]]},
            {"key": "u1", "kind": "component", "name": "U1", "x": 10, "y": 5, "rot": 90, "side": "top", "height": 1.8, "pkg": "SOIC-8", "poly": SQUARE},
            {"key": "c1", "kind": "component", "name": "C1", "x": 12.5, "y": 7.25, "rot": -45, "side": "bottom", "height": 0.6, "heightGuess": True, "poly": SQUARE},
            {"key": "h1", "kind": "hole", "name": "H1", "x": 3, "y": 3, "d": 3.2, "plated": False},
            {"key": "k1", "kind": "keepout", "name": "Antenna", "poly": [[20, 0], [40, 0], [40, 4], [20, 4]], "keepout": "route", "z0": -26.2, "z1": 25},
        ]
        f = I.read_idx(I.write_idx("baseline", items))
        self.assertEqual(f["kind"], "baseline")
        self.assertEqual(f["warnings"], [])
        d = I.diff_items(items, f["items"])
        self.assertEqual((d["added"], d["removed"], d["changed"]), ([], [], []))
        c1 = next(i for i in f["items"] if i["key"] == "c1")
        self.assertEqual((c1["side"], c1["rot"], c1.get("heightGuess")), ("bottom", -45, True))

    def test_numbers_as_javascript_writes_them(self):
        # halves go up, as Math.round takes them (1/16 inch = 1.5875 mm, 3/32 = 2.38125), and a turn keeps its angle
        self.assertEqual([I.r4(2.38125), I.r4(-2.38125), I.r4(0.00005), I.r4(-0.00005)], [2.3813, -2.3812, 0.0001, 0])
        for rot in (30, 12.5, -112.25, 0, 90, 180, 33.3333):
            it = {"key": "u", "kind": "component", "name": "U", "x": 1, "y": 2, "rot": rot, "side": "top", "height": 1, "poly": SQUARE}
            text = I.write_idx("baseline", [it])
            self.assertEqual(I.read_idx(text)["items"][0]["rot"], rot)
            old = __import__("re").sub(r"<pdm:(xx|xy|yx|yy)>([^<]*)<", lambda m: "<pdm:%s>%s<" % (m.group(1), I._num(float(m.group(2)))), text)
            self.assertAlmostEqual(I.read_idx(old)["items"][0]["rot"], rot, delta=0.005 if rot == 33.3333 else 0)

    def test_two_holes_of_one_pad_number(self):
        a = {"key": "f#SH", "kind": "hole", "name": "J1-SH", "x": 1, "y": 1, "d": 2, "plated": False, "owner": "f"}
        b = dict(a, x=9)
        self.assertEqual(I.diff_items([a, b], [a, dict(b, key="f#SH~2")]), {"added": [], "removed": [], "changed": []})
        self.assertEqual([i["key"] for i in I.merge_items([a, b], [], [])], ["f#SH", "f#SH~2"])

    def test_changes_and_answer(self):
        was = [{"key": "u1", "kind": "component", "name": "U1", "x": 10, "y": 5, "rot": 0, "side": "top", "height": 1, "poly": SQUARE}]
        now = [dict(was[0], x=11, rot=180), {"key": "MCAD_HOLE_1", "kind": "hole", "name": "Boss", "x": 1, "y": 1, "d": 2.5, "plated": False}]
        text, d = I.changes_file(was, now, system="Fusion 360")
        f = I.read_idx(text)
        self.assertEqual(f["kind"], "changes")
        self.assertEqual(sorted(c["kind"] for c in f["changes"]), ["added", "changed"])
        moved = next(c for c in f["changes"] if c["kind"] == "changed")
        self.assertEqual(I.describe(moved), "Component U1 moved from (10, 5) to (11, 5) mm, turned from 0° to 180°")
        ans = I.read_idx(I.response_file(f, [(c, c["kind"] == "added", None if c["kind"] == "added" else "No") for c in f["changes"]]))
        self.assertEqual(sorted((c["accepted"], c.get("comment")) for c in ans["changes"]), [(False, "No"), (True, None)])
        self.assertIsNone(I.changes_file(was, was)[0])

    def test_other_tools_files(self):
        """A plain IDX 3 style file in inches, without namespaces, with an arc and a 3-point circle."""
        xml = """<?xml version="1.0"?><EDMDDataSet><Header><CreatorSystem>Creo</CreatorSystem><GlobalUnitLength>UNIT_INCH</GlobalUnitLength></Header><Body>
 <CartesianPoint id="p1"><X>0</X><Y>0</Y></CartesianPoint><CartesianPoint id="p2"><X>2</X><Y>0</Y></CartesianPoint>
 <CartesianPoint id="p3"><X>2</X><Y>-1</Y></CartesianPoint><CartesianPoint id="p4"><X>0</X><Y>-1</Y></CartesianPoint>
 <PolyLine id="pl"><Point>p1</Point><Point>p2</Point><Point>p3</Point><Point>p4</Point><Point>p1</Point></PolyLine>
 <CurveSet2d id="cs"><LowerBound><Value>0</Value></LowerBound><UpperBound><Value>0.062</Value></UpperBound><DetailedGeometricModelElement>pl</DetailedGeometricModelElement></CurveSet2d>
 <ShapeElement id="se"><Inverted>false</Inverted><DefiningShape>cs</DefiningShape></ShapeElement>
 <CartesianPoint id="a"><X>1.9</X><Y>-0.2</Y></CartesianPoint><CartesianPoint id="b"><X>1.8</X><Y>-0.1</Y></CartesianPoint><CartesianPoint id="c"><X>1.7</X><Y>-0.2</Y></CartesianPoint>
 <Circle3Point id="c3"><Point1>a</Point1><Point2>b</Point2><Point3>c</Point3></Circle3Point>
 <CurveSet2d id="cs2"><LowerBound><Value>0</Value></LowerBound><UpperBound><Value>0.062</Value></UpperBound><DetailedGeometricModelElement>c3</DetailedGeometricModelElement></CurveSet2d>
 <ShapeElement id="se2"><Inverted>true</Inverted><DefiningShape>cs2</DefiningShape></ShapeElement>
 <Item id="i1" geometryType="BOARD_OUTLINE"><Name>PCB</Name><Identifier><Number>BOARD</Number></Identifier><Shape>se</Shape></Item>
 <Item id="i2" geometryType="HOLE_NON_PLATED"><Name>H9</Name><Identifier><Number>H9</Number></Identifier><Shape>se2</Shape></Item>
 <Item id="i3" geometryType="OTHER_OUTLINE"><Name>Label</Name><Shape>se</Shape></Item>
</Body><ProcessInstruction type="SendInformation"/></EDMDDataSet>"""
        f = I.read_idx(xml)
        b = next(i for i in f["items"] if i["kind"] == "board")
        self.assertAlmostEqual(b["thickness"], 1.5748, places=3)
        self.assertTrue(I.same_poly(b["poly"], [[0, 0], [50.8, 0], [50.8, 25.4], [0, 25.4]]))
        h = next(i for i in f["items"] if i["kind"] == "hole")
        self.assertAlmostEqual(h["x"], 45.72, places=3)
        self.assertAlmostEqual(h["y"], 5.08, places=3)
        self.assertAlmostEqual(h["d"], 5.08, places=3)
        self.assertEqual(len(f["warnings"]), 1)
        with self.assertRaises(ValueError):
            I.read_idx("<foo/>")


def flat_arc(c, r, a0, a1, step=None):
    """An arc cut into chords as Junction's outlines are (0.0001 mm off the arc), or by a fixed angle (degrees)."""
    step = math.radians(step) if step else 2 * math.acos(1 - 1e-4 / r)
    a0, a1 = math.radians(a0), math.radians(a1)
    n = max(4, int(math.ceil(abs(a1 - a0) / step)))
    return [[c[0] + r * math.cos(a0 + (a1 - a0) * i / n), c[1] + r * math.sin(a0 + (a1 - a0) * i / n)] for i in range(n + 1)]


def rounded(w, h, r, step=None, x=0, y=0):
    """A rectangle with round corners, as points rounded the way the exchange rounds them."""
    p = (flat_arc((x + w - r, y + r), r, -90, 0, step) + flat_arc((x + w - r, y + h - r), r, 0, 90, step)
         + flat_arc((x + r, y + h - r), r, 90, 180, step) + flat_arc((x + r, y + r), r, 180, 270, step))
    return [I.rp(q) for q in p]


def ngon(n, r, turn=0.0, c=(50, 40)):
    return [I.rp((c[0] + r * math.cos(2 * math.pi * i / n + turn), c[1] + r * math.sin(2 * math.pi * i / n + turn))) for i in range(n)]


class Segments(unittest.TestCase):
    """Arcs found again from the chords an outline travels as."""

    def kinds(self, poly):
        from junction_mcad import cadmath as M
        k = [s[0] for s in M.segments(poly)]
        return {x: k.count(x) for x in sorted(set(k))}

    def test_round_corners_are_arcs(self):
        from junction_mcad import cadmath as M
        for r in (0.1, 0.5, 1, 3, 14):
            for step in (None, 7.5):
                got = M.segments(rounded(60, 30, r, step))
                self.assertEqual(sorted(s[0] for s in got), ["arc"] * 4 + ["line"] * 4, (r, step))
                for s in got:
                    if s[0] == "arc":
                        self.assertAlmostEqual(I.arc_from3(*s[1:])[2], r, delta=0.001 * max(1, r))
                # one closed loop: each piece starts where the one before it ended
                self.assertTrue(all(a[-1] == b[1] for a, b in zip(got, got[1:] + got[:1])))

    def test_the_start_of_the_list_does_not_matter(self):
        p = rounded(60, 30, 3)
        for k in (1, 40, 97, 98, 200, len(p) - 1):
            self.assertEqual(self.kinds(p[k:] + p[:k]), {"arc": 4, "line": 4}, k)
            self.assertEqual(self.kinds(list(reversed(p[k:] + p[:k]))), {"arc": 4, "line": 4}, k)

    def test_circles(self):
        from junction_mcad import cadmath as M
        for n in (24, 48, 360):
            self.assertEqual(M.segments(ngon(n, 7.5, 0.1)), [("circle", (50, 40), 7.5)], n)
        # drawn as two halves, and as four quarters of different fineness
        self.assertEqual(M.segments([I.rp(p) for p in flat_arc((5, 5), 2, 0, 180) + flat_arc((5, 5), 2, 180, 360)]), [("circle", (5, 5), 2)])
        self.assertEqual(M.segments([I.rp(p) for p in flat_arc((5, 5), 2, 0, 100, 7.5) + flat_arc((5, 5), 2, 100, 360, 7.5)]), [("circle", (5, 5), 2)])

    def test_polygons_stay_polygons(self):
        for n in (3, 4, 5, 6, 8, 10, 12, 16):
            self.assertEqual(self.kinds(ngon(n, 20, 0.2)), {"line": n})
        zigzag = [[i, (i % 2) * 0.1] for i in range(40)] + [[39, 5], [0, 5]]
        self.assertEqual(self.kinds(zigzag), {"line": 42})
        self.assertEqual(self.kinds([[0, 0], [40, 0], [40, 20], [0, 20]]), {"line": 4})
        # a curve that is not round stays as it is
        bez = [[(1 - t) ** 3 * 0 + 3 * (1 - t) ** 2 * t * 4 + 3 * (1 - t) * t * t * 6 + t ** 3 * 20, 3 * (1 - t) ** 2 * t * 12] for t in [i / 16 for i in range(17)]]
        self.assertEqual(self.kinds(bez + [[20, -5], [0, -5]]), {"line": 19})

    def test_arcs_that_touch_stay_apart(self):
        from junction_mcad import cadmath as M
        # an egg: a wide end and a narrow one, joined by lines; a slot; two arcs of different radius that run into each other; an S
        slot = flat_arc((10, 0), 2, -90, 90) + flat_arc((0, 0), 2, 90, 270)
        self.assertEqual(self.kinds([I.rp(p) for p in slot]), {"arc": 2, "line": 2})
        spiral = flat_arc((0, 0), 5, 0, 90) + flat_arc((0, 1), 4, 90, 180)[1:] + [[-4, -5], [5, -5]]
        got = M.segments([I.rp(p) for p in spiral])
        self.assertEqual([s[0] for s in got], ["arc", "arc", "line", "line", "line"])
        self.assertEqual([round(I.arc_from3(*s[1:])[2], 3) for s in got[:2]], [5, 4])
        s_curve = flat_arc((0, 5), 5, -90, 0) + flat_arc((10, 5), 5, 180, 90)[1:] + [[10, 20], [0, 20]]
        self.assertEqual(self.kinds([I.rp(p) for p in s_curve]), {"arc": 2, "line": 3})


@unittest.skipUnless(NODE and BUILT, "needs node and the built static/pcb-tools.js")
class AgainstJunction(unittest.TestCase):
    def test_the_same_arcs_on_both_sides(self):
        """cadmath.segments and mcadIdx.segments give the same pieces, number for number."""
        import random
        from junction_mcad import cadmath as M
        rnd = random.Random(5)
        polys = [rounded(60, 30, r, step, 100, 80) for r in (0.1, 0.33, 2, 9.7) for step in (None, 7.5)] + [ngon(n, r, 0.3) for n in (3, 6, 12, 24, 48, 100) for r in (0.4, 3, 45)]
        for _ in range(60):   # chains of lines and arcs that run into each other
            x, y, a, p = 100.0, 80.0, 0.0, [[100.0, 80.0]]
            for _ in range(rnd.randint(2, 8)):
                if rnd.random() < 0.4:
                    d = 10 ** rnd.uniform(-1.3, 1.5)
                    x, y = x + d * math.cos(a), y + d * math.sin(a)
                    p.append([x, y])
                else:
                    r, sweep, side = 10 ** rnd.uniform(-1, 1.6), rnd.uniform(10, 200), rnd.choice((-1, 1))
                    c = (x - side * r * math.sin(a), y + side * r * math.cos(a))
                    b = math.degrees(math.atan2(y - c[1], x - c[0]))
                    p += flat_arc(c, r, b, b + side * sweep, rnd.choice((None, 7.5, 3)))[1:]
                    x, y = p[-1]
                    a += math.radians(side * sweep)
            polys.append([I.rp(q) for q in p + [[60, 60]]])
        theirs = ts("segments", polys=polys)
        for poly, t in zip(polys, theirs):
            mine = [dict(zip({"line": ("k", "a", "b"), "arc": ("k", "a", "m", "b"), "circle": ("k", "c", "r")}[s[0]], s)) for s in M.segments(poly)]
            self.assertEqual(json.loads(json.dumps(mine)), t)

    def test_junction_baseline_reads_the_same_here(self):
        b = ts("baseline")
        mine = I.read_idx(b["xml"])
        d = I.diff_items(b["items"], mine["items"])
        self.assertEqual((d["added"], d["removed"], [c["what"] for c in d["changed"]]), ([], [], []))
        self.assertEqual(mine["warnings"], [])

    def test_files_written_here_read_the_same_in_junction(self):
        b = ts("baseline")
        mine = I.write_idx("baseline", b["items"], system="Fusion 360")
        theirs = ts("read", xml=mine)
        self.assertEqual(norm(theirs["items"]), norm(I.read_idx(mine)["items"]))
        d = I.diff_items(b["items"], theirs["items"])
        self.assertEqual((d["added"], d["removed"], d["changed"]), ([], [], []))
        # byte for byte the same file as Junction writes, but for the system names and the date
        self.assertEqual(I.write_idx("baseline", b["items"], system="Junction (KiCad 10)", description="ECAD baseline",
                                     date=__import__("datetime").datetime(2026, 11, 29, 12, 0, 0, tzinfo=__import__("datetime").timezone.utc)), b["xml"])

    def test_a_proposal_from_here_is_taken_onto_the_board(self):
        items = ts("baseline")["items"]
        u1 = next(i for i in items if i["name"] == "U1")
        board = next(i for i in items if i["kind"] == "board")
        ko = next(i for i in items if i["kind"] == "keepout")
        now = [i for i in items if i is not ko]
        now = [dict(i, x=12, y=14, rot=0) if i is u1 else dict(i, poly=[[0, 0], [55, 0], [55, 30], [0, 30]]) if i is board else i for i in now]
        now.append({"key": "MCAD_HOLE_1", "kind": "hole", "name": "M3 boss", "x": 46, "y": 4, "d": 3.2, "plated": False})
        text, _ = I.changes_file(items, now, system="Fusion 360")
        r = ts("apply", xml=text)
        texts = [p["text"] for p in r["proposals"]]
        self.assertEqual(len(texts), 4, texts)
        self.assertTrue(any(t.startswith("Component U1 moved from (10, 10) to (12, 14) mm, turned from 90° to 0°") for t in texts), texts)
        self.assertTrue(any(t.startswith("New hole M3 boss (3.2 mm at 46, 4)") for t in texts), texts)
        self.assertTrue(any(t.startswith("Board outline changed") for t in texts), texts)
        self.assertTrue(any(t.startswith("Remove keep-out Antenna") for t in texts), texts)
        self.assertEqual(r["skipped"], [])
        got = {i["name"]: i for i in r["items"]}
        self.assertEqual((got["U1"]["x"], got["U1"]["y"], got["U1"]["rot"]), (12, 14, 0))
        self.assertFalse(any(i["kind"] == "keepout" for i in r["items"]))
        self.assertTrue(any(i["kind"] == "hole" and i["x"] == 46 for i in r["items"]))


class FakeClient(object):
    """Junction's mcad_exchange as the add-ins see it, with the board as a list of items."""
    server = "http://test"

    def __init__(self, board):
        self.board, self.baseline, self.pending, self.inbox, self.calls = board, None, None, None, []

    def mcad(self, project, action, **a):
        self.calls.append(action)
        if action == "status":
            d = I.diff_items(self.baseline, self.board) if self.baseline is not None else None
            return {"baseline": {"agreed": "t", "items": len(self.baseline)} if self.baseline is not None else None, "inbox": self.inbox,
                    "since_baseline": {"changed": d["changed"], "added": d["added"], "removed": d["removed"]} if d else None}
        if action == "send_baseline":
            self.baseline = list(self.board)
            return {"idx": I.write_idx("baseline", self.board)}
        if action == "get_baseline":
            return {"idx": I.write_idx("baseline", self.baseline)}
        if action == "send_changes":
            text, d = I.changes_file(self.baseline, self.board)
            self.pending = {c["id"]: c for c in I.read_idx(text)["changes"]}
            return {"idx": text}
        if action == "import":
            f = I.read_idx(a["idx"])
            if self.pending and all(c["accepted"] is not None for c in f["changes"]):
                mine = [self.pending[c["id"]] for c in f["changes"] if c["accepted"]]
                ok = {c["item"]["key"] if c.get("item") else c["was"]["key"] for c in mine}
                take = [i for i in self.board if i["key"] in ok]
                self.baseline = I.merge_items(self.baseline, take, [k for k in ok if not any(i["key"] == k for i in self.board)])
                self.pending = None
                return {"accepted": sorted(ok)}
            if a.get("hold"):
                self.inbox = {"sent": "t", "changes": len(f["changes"])}
                return {"held": True, "proposals": [{"id": c["id"], "applicable": True} for c in f["changes"]]}
            raise AssertionError("unexpected import")
        raise AssertionError(action)


class FakeCad(object):
    def __init__(self):
        self.items, self.state = [], None

    def read_items(self, synced):
        return [dict(i) for i in self.items]

    def build(self, items):
        self.items = [dict(i) for i in items]

    def load_state(self):
        return dict(self.state) if self.state else None

    def save_state(self, s):
        self.state = dict(s)


class CadMath(unittest.TestCase):
    def test_placement_round_trip(self):
        from junction_mcad import cadmath as M
        for side in ("top", "bottom"):
            for rot in (0, 90, -45, 180, 12.5):
                it = {"x": 12.5, "y": 7.25, "rot": rot, "side": side}
                o, x, y, z = M.placement(it, 1.6)
                back = M.from_placement(o, x, z)
                self.assertEqual((back["x"], back["y"], back["side"]), (12.5, 7.25, side))
                self.assertAlmostEqual(I.norm180(back["rot"] - rot), 0, places=6)
                # a right-handed frame
                cross = (x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0])
                self.assertTrue(all(abs(a - b) < 1e-9 for a, b in zip(cross, z)))

    def test_part_outline_lands_where_the_footprint_is(self):
        from junction_mcad import cadmath as M
        poly = [[-1, -2], [3, -2], [3, 1], [-1, 1]]   # footprint frame, Y down
        for side in ("top", "bottom"):
            it = {"x": 10, "y": 5, "rot": 30, "side": side, "poly": poly}
            o, x, y, z = M.placement(it, 1.6)
            world = [(o[0] + u * x[0] + v * y[0], o[1] + u * x[1] + v * y[1]) for u, v in M.part_outline(it)]
            # Junction's own placing (the IDX writer): rotate the Y-up outline (u, -v) by rot, then move
            a = math.radians(30)
            want = [(10 + p[0] * math.cos(a) + p[1] * math.sin(a), -5 + p[0] * math.sin(a) - p[1] * math.cos(a)) for p in poly]
            for w, g in zip(want, world):
                self.assertAlmostEqual(w[0], g[0], places=9)
                self.assertAlmostEqual(w[1], g[1], places=9)

    def test_board_items_keep_their_keys(self):
        from junction_mcad import cadmath as M
        synced = [{"key": "BOARD", "kind": "board", "name": "Board", "poly": [[0, 0], [40, 0], [40, 20], [0, 20]], "thickness": 1.6},
                  {"key": "CUTOUT_1", "kind": "cutout", "name": "Cutout 1", "poly": [[30, 5], [35, 5], [35, 10], [30, 10]]},
                  {"key": "fp#1", "kind": "hole", "name": "H1-1", "x": 3, "y": 3, "d": 3.2, "plated": False, "owner": "fp"}]
        outline = [(0, 0), (40, 0), (40, -20), (0, -20)]
        inner = [{"pts": [(30, -5), (35, -5), (35, -10), (30, -10)]}, {"circle": (4, -3, 3.2), "key": "fp#1"}, {"circle": (20, -10, 2.5)}]
        got = M.board_items(outline, inner, 1.6, synced)
        d = I.diff_items(synced, got)
        self.assertEqual([c["what"] for c in d["changed"]], [["moved from (3, 3) to (4, 3) mm"]])
        self.assertEqual([(a["key"], a["d"]) for a in d["added"]], [("MCAD_HOLE_1", 2.5)])
        self.assertEqual(M.parse_keepout_name("Keep-out: Antenna [route]"), ("Antenna", "route"))
        self.assertIsNone(M.parse_keepout_name("Sketch3"))

    def cad(self, items):
        """What a CAD tool gives back for a board drawn with true arcs: the outline and the loops inside it."""
        from junction_mcad import cadmath as M

        def loop(it):
            segs = M.segments([M.cad_xy(p) for p in it["poly"]])
            if segs[0][0] == "circle":
                return {"circle": (segs[0][1][0], segs[0][1][1], 2 * segs[0][2])}
            strokes = []
            for s in segs:
                if s[0] == "line":
                    strokes.append([s[1], s[2]])
                else:   # the CAD tool cuts arcs its own way: 0.001 mm off, not where Junction cut them
                    cx, cy, r = I.arc_from3(*s[1:])
                    fine = I.arc_pts((cx, cy), s[1], s[3], s[2])
                    n = len(fine) * 3
                    a0, a1 = math.atan2(s[1][1] - cy, s[1][0] - cx), math.atan2(s[3][1] - cy, s[3][0] - cx)
                    am = math.atan2(s[2][1] - cy, s[2][0] - cx)
                    sweep = (a1 - a0) % (2 * math.pi)
                    sweep = sweep if (am - a0) % (2 * math.pi) <= sweep else sweep - 2 * math.pi
                    strokes.append([(cx + r * math.cos(a0 + sweep * k / n), cy + r * math.sin(a0 + sweep * k / n)) for k in range(n + 1)])
            return {"pts": M.chain(strokes)}
        board = next(i for i in items if i["kind"] == "board")
        inner = [loop(i) for i in items if i["kind"] == "cutout"] + [{"circle": (i["x"], -i["y"], i["d"]), "key": i["key"]} for i in items if i["kind"] == "hole"]
        return loop(board), inner

    def test_nothing_changed_reads_as_nothing_changed(self):
        """Round corners, a large round board, round cutouts and slots: drawn as arcs, cut anew by the CAD tool."""
        from junction_mcad import cadmath as M
        slot = [I.rp(p) for p in I.arc_pts((33, 20), (33, 18.5), (33, 21.5), (34.5, 20)) + I.arc_pts((28, 20), (28, 21.5), (28, 18.5), (26.5, 20))]
        hole = {"key": "fp#1", "kind": "hole", "name": "H1", "x": 6, "y": 6, "d": 3.2, "plated": False, "owner": "fp"}
        for board in (rounded(60, 30, 5), rounded(60, 30, 5, 7.5), [I.rp((30 + 50 * math.cos(i * math.pi / 24), 15 + 50 * math.sin(i * math.pi / 24))) for i in range(48)]):
            items = [{"key": "BOARD", "kind": "board", "name": "Board", "poly": I.simplify(I.ccw(board)), "thickness": 1.6},
                     {"key": "CUTOUT_1", "kind": "cutout", "name": "Cutout 1", "poly": I.simplify(I.ccw([I.rp((15 + 6 * math.cos(i * math.pi / 24), 15 + 6 * math.sin(i * math.pi / 24))) for i in range(48)]))},
                     {"key": "fp2#1~slot", "kind": "cutout", "name": "J1 slot", "poly": I.simplify(I.ccw(slot)), "owner": "fp2"}, hole]
            outer, inner = self.cad(items)
            self.assertEqual(sorted(M.board_items(outer, inner, 1.6, items), key=lambda i: i["key"]), sorted(items, key=lambda i: i["key"]))

    def test_round_cutouts_stay_cutouts(self):
        from junction_mcad import cadmath as M
        circle = lambda x, y, r: I.simplify(I.ccw([I.rp((x + r * math.cos(i * math.pi / 24), y + r * math.sin(i * math.pi / 24))) for i in range(48)]))  # noqa: E731
        items = [{"key": "BOARD", "kind": "board", "name": "Board", "poly": [[0, 0], [60, 0], [60, 30], [0, 30]], "thickness": 1.6},
                 {"key": "CUTOUT_1", "kind": "cutout", "name": "Cutout 1", "poly": circle(15, 15, 6)},
                 {"key": "CUTOUT_2", "kind": "cutout", "name": "Cutout 2", "poly": [[30, 10], [40, 10], [40, 20], [30, 20]]},
                 {"key": "fp#1", "kind": "hole", "name": "H1", "x": 5, "y": 5, "d": 3.2, "plated": False, "owner": "fp"}]
        outer, _ = self.cad(items)
        # the round cutout moved and grew, the square one was stretched, a copy of the hole was made, and a hole drawn
        got = M.board_items(outer, [{"circle": (20, -15, 13)}, {"pts": [(30, -10), (44, -10), (44, -20), (30, -20)]},
                                    {"circle": (50, -5, 3.2), "key": "fp#1"}, {"circle": (5, -5, 3.2), "key": "fp#1"}, {"circle": (50, -25, 2)}], 1.6, items)
        d = I.diff_items(items, got)
        self.assertEqual(sorted((c["now"]["key"], c["what"]) for c in d["changed"]), [("CUTOUT_1", ["outline changed"]), ("CUTOUT_2", ["outline changed"])])
        self.assertEqual([(a["kind"], a["x"], a["y"], a["d"]) for a in d["added"]], [("hole", 50, 5, 3.2), ("hole", 50, 25, 2)])
        self.assertEqual(d["removed"], [])
        self.assertEqual([round(v, 3) for v in M.round_of(next(i for i in got if i["key"] == "CUTOUT_1"))], [20, 15, 13])
        # a round board
        r = M.board_items({"circle": (0, 0, 80)}, [], 1.6, [])
        self.assertEqual((len(r), M.round_of(r[0])), (1, (0, 0, 80)))

    def test_a_keepout_drawn_here_is_known_again_after_junction_took_it(self):
        from junction_mcad import cadmath as M
        pts = [(1, -1), (9, -1), (9, -5), (1, -5)]
        new = M.keepout_item("Keep-out: Boss [route]", pts, None, [], 1.6)
        self.assertEqual((new["key"], new["keepout"], new["name"]), ("MCAD_KEEPOUT_BOSS", "route", "Boss"))
        taken = [dict(new, key="uuid-1", z0=-1.6, z1=0.0), dict(new, key="uuid-2")]
        self.assertEqual(I.diff_items(taken[:1], [M.keepout_item("Keep-out: Boss [route]", pts, None, taken[:1], 1.6)]), {"added": [], "removed": [], "changed": []})
        self.assertEqual(M.keepout_item("Keep-out: Boss [route]", pts, None, taken, 1.6, used=("uuid-1",))["key"], "uuid-2")
        self.assertEqual(M.keepout_item("Keep-out: Boss [via]", pts, None, taken, 1.6)["key"], "MCAD_KEEPOUT_BOSS")

    def test_chain(self):
        from junction_mcad import cadmath as M
        pts = M.chain([[(1, 0), (0, 0)], [(1, 0), (1, 1)], [(0, 1), (1, 1)], [(0, 1), (0, 0)]])
        self.assertEqual(pts, [(0, 0), (1, 0), (1, 1), (0, 1)])


class PushPull(unittest.TestCase):
    def test_pull_push_pull(self):
        board = [{"key": "BOARD", "kind": "board", "name": "Board", "poly": [[0, 0], [40, 0], [40, 20], [0, 20]], "thickness": 1.6},
                 {"key": "u1", "kind": "component", "name": "U1", "x": 10, "y": 5, "rot": 0, "side": "top", "height": 1, "poly": SQUARE},
                 {"key": "u2", "kind": "component", "name": "U2", "x": 20, "y": 5, "rot": 0, "side": "top", "height": 1, "poly": SQUARE}]
        j, cad = FakeClient(board), FakeCad()
        r = S.pull(j, cad, "p")
        self.assertEqual(r["built"], 3)
        self.assertEqual(j.calls, ["status", "send_baseline", "status", "get_baseline"])
        # the board moves U1 and U2; the person takes U1's move only
        j.board = [dict(i, x=15) if i["key"] in ("u1", "u2") else i for i in board]
        r = S.pull(j, cad, "p", choose=lambda rows: [row["item"]["key"] == "u1" for row in rows])
        self.assertEqual(len(r["took"]), 1)
        self.assertEqual(len(r["rejected"]), 1)
        self.assertEqual({i["key"]: i["x"] for i in cad.items if i["kind"] == "component"}, {"u1": 15, "u2": 20})
        self.assertEqual(next(i for i in j.baseline if i["key"] == "u1")["x"], 15)
        self.assertEqual(next(i for i in j.baseline if i["key"] == "u2")["x"], 20)
        # the CAD side moves U2 and pushes: kept for review
        cad.items = [dict(i, y=9) if i["key"] == "u2" else i for i in cad.items]
        r = S.push(j, cad, "p", system="Fusion 360")
        self.assertTrue(r["held"])
        self.assertEqual(j.inbox["changes"], 1)
        # a pull now asks before it replaces the unpushed... nothing is unpushed, but the push is waiting
        asked = []
        r = S.pull(j, cad, "p", confirm=lambda t: asked.append(t) or False, system="Fusion 360")
        self.assertTrue(r["cancelled"])
        self.assertIn("waiting for review", asked[0])

    def test_push_needs_a_pull(self):
        from junction_mcad.client import JunctionError
        with self.assertRaises(JunctionError):
            S.push(FakeClient([]), FakeCad(), "p")


if __name__ == "__main__":
    unittest.main()
