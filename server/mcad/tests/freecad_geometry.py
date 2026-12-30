"""The FreeCAD add-in's model side, inside a real FreeCAD without a screen: the board built from items and read back,
updated in place under an enclosure, edited as a person edits it, undone, saved and opened again.

  freecadcmd mcad/tests/freecad_geometry.py        (any FreeCAD the add-in supports; exit code 1 when a check fails)
"""

import math
import os
import sys
import tempfile
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True
sys.path[:0] = [os.path.dirname(HERE), os.path.join(os.path.dirname(HERE), "freecad", "Junction")]

import FreeCAD  # noqa: E402
import Part  # noqa: E402
import Sketcher  # noqa: E402

import junction_freecad as J  # noqa: E402
from junction_mcad import cadmath as M  # noqa: E402
from junction_mcad import idx as I  # noqa: E402

V = FreeCAD.Vector
passed = failed = 0
VERSION = ".".join(FreeCAD.Version()[:3])


def check(name, ok, detail=""):
    global passed, failed
    print("%s  %s%s" % ("PASS" if ok else "FAIL", name, "" if ok else "  -- " + str(detail)[:900]))
    passed += bool(ok)
    failed += not ok
    return ok


# ---------------------------------------------------------------- boards

def box(x0, y0, x1, y1):
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]


def rounded(x0, y0, x1, y1, r):
    """A box with round corners, as Junction flattens it (Y down)."""
    out = []
    for cx, cy, a in ((x1 - r, y0 + r, -90), (x1 - r, y1 - r, 0), (x0 + r, y1 - r, 90), (x0 + r, y0 + r, 180)):
        out += [[I.r4(cx + r * math.cos(math.radians(a + 90 * i / 24.0))), I.r4(cy + r * math.sin(math.radians(a + 90 * i / 24.0)))] for i in range(25)]
    return out


def items(outline=None, cut=True, holes=((4, 4),), thickness=1.6, u1=(10, 10, 90), c1=(20, 10, 0), keepout=True):
    out = [{"key": "BOARD", "kind": "board", "name": "Board", "poly": I.simplify(I.ccw(outline or box(0, 0, 50, 30))), "thickness": thickness}]
    if cut:
        out.append({"key": "CUTOUT_1", "kind": "cutout", "name": "Cutout 1", "poly": I.simplify(I.ccw([[I.r4(p[0]), I.r4(p[1])] for p in I.circle_pts((40, 20), 4)]))})
    out += [{"key": "h%d" % n, "kind": "hole", "name": "H%d" % (n + 1), "x": x, "y": y, "d": 3.2, "plated": False} for n, (x, y) in enumerate(holes)]
    out.append({"key": "u1", "kind": "component", "name": "U1", "x": u1[0], "y": u1[1], "rot": u1[2], "side": "top", "height": 1.75, "pkg": "SOIC-8", "poly": box(-3.7, -2.7, 3.7, 2.7)})
    out.append({"key": "c1", "kind": "component", "name": "C1", "x": c1[0], "y": c1[1], "rot": c1[2], "side": "bottom", "height": 0.6, "heightGuess": True, "poly": box(-0.91, -0.46, 0.91, 0.46)})
    if keepout:
        out.append({"key": "ko", "kind": "keepout", "name": "Antenna", "poly": box(30, 0, 50, 8), "keepout": "component", "z0": -26.6, "z1": 25})
    return out


def pull(cad, its, project="p", keep=()):
    cad.keep = set(keep)
    cad.build(its)
    cad.save_state({"server": "s", "project": project, "synced": its, "agreed": "2026-12-30T01:02:03Z"})


def changes(cad):
    """What the add-in would send, in words."""
    st = cad.load_state()
    d = I.diff_items(st["synced"], cad.read_items(st["synced"]))
    return [t for _, t in J.described(d)]


def new_doc(name="t"):
    doc = FreeCAD.newDocument(name)
    doc.UndoMode = 1
    return doc, J.FreeCadCad(doc)


def bounds(o):
    b = o.Shape.BoundBox
    return [round(v, 3) + 0.0 for v in (b.XMin, b.YMin, b.ZMin, b.XMax, b.YMax, b.ZMax)]


def bad(doc):
    return [(o.Label, list(o.State)) for o in doc.Objects if "Invalid" in o.State or "Touched" in o.State]


# ---------------------------------------------------------------- the enclosure: what a person builds on the board

def face(o, n, at=None):
    """The outermost flat face of an object that looks along n."""
    best = None
    for i, f in enumerate(o.Shape.Faces, 1):
        if isinstance(f.Surface, Part.Plane) and f.normalAt(0, 0).dot(V(*n)) > 0.999:
            d = f.CenterOfMass.dot(V(*n))
            if best is None or d > best[0]:
                best = (d, "Face%d" % i)
    return best[1]


def right_edge(o):
    """The straight edge furthest right on an object's top."""
    top = o.Shape.BoundBox.ZMax
    out = [(e.CenterOfMass.x, "Edge%d" % i) for i, e in enumerate(o.Shape.Edges, 1) if isinstance(e.Curve, (Part.Line, Part.LineSegment)) and abs(e.BoundBox.ZMin - top) < 1e-6 and e.BoundBox.XLength < 1e-6]
    return max(out)[1]


def rim(o, x, y, z):
    for i, e in enumerate(o.Shape.Edges, 1):
        if isinstance(e.Curve, Part.Circle) and (e.Curve.Center - V(x, y, z)).Length < 1e-6:
            return "Edge%d" % i
    raise ValueError("no rim at %s %s" % (x, y))


def support(o):
    return "AttachmentSupport" if "AttachmentSupport" in o.PropertiesList else "Support"


class Enclosure(object):
    """Sketches attached to the board and to a part, binders, a pocket, geometry taken from the board's edge."""

    def __init__(self, doc, cad):
        self.doc = doc
        board = self.board = cad.one("board")
        u1 = next(o for o in cad.ours("part") if o.Label == "U1")
        self.sketch("OnTop", board, face(board, (0, 0, 1)))
        self.sketch("OnBottom", board, face(board, (0, 0, -1)))
        self.sketch("OnRight", board, face(board, (1, 0, 0)))
        self.sketch("OnU1", u1, face(u1, (0, 0, 1)))
        hole = cad.place(cad.ours("hole")[0]).Base
        self.sketch("AtHole", board, rim(board, hole.x, hole.y, board.Shape.BoundBox.ZMax), "Concentric")
        case = doc.addObject("PartDesign::Body", "Case")
        self.binder = doc.addObject("PartDesign::ShapeBinder", "BoardTop")
        case.addObject(self.binder)
        self.binder.Support = [(board, (face(board, (0, 0, 1)),))]
        self.sub = doc.addObject("PartDesign::SubShapeBinder", "BoardTopLinked")
        case.addObject(self.sub)
        self.sub.Support = [(board, (face(board, (0, 0, 1)),))]
        block = doc.addObject("PartDesign::AdditiveBox", "Block")
        case.addObject(block)
        block.Length, block.Width, block.Height = 90, 70, 20
        block.Placement.Base = V(-15, -50, -8)
        pocket = doc.addObject("Sketcher::SketchObject", "PocketSketch")      # a pocket above U1, drawn on U1's top face
        case.addObject(pocket)
        setattr(pocket, support(pocket), [(u1, (face(u1, (0, 0, 1)),))])
        pocket.MapMode = "FlatFace"
        p = [(-5, -4), (5, -4), (5, 4), (-5, 4)]
        pocket.addGeometry([Part.LineSegment(V(a[0], a[1], 0), V(b[0], b[1], 0)) for a, b in zip(p, p[1:] + p[:1])], False)
        self.pocket = doc.addObject("PartDesign::Pocket", "Pocket")
        case.addObject(self.pocket)
        self.pocket.Profile = pocket
        self.pocket.Length = 3
        self.pocket.Reversed = True
        self.ext = self.along(cad.pcb(), "AlongEdge", board)                  # a line held to the board's right edge
        self.via = self.along(case, "AlongBinder", self.sub)                  # and one to the same edge of the binder
        doc.recompute()
        self.volume = round(self.pocket.Shape.Volume, 2)

    def along(self, group, name, on):
        s = self.doc.addObject("Sketcher::SketchObject", name)
        group.addObject(s)
        self.doc.recompute()
        s.addExternal(on.Name, right_edge(on))
        s.addGeometry(Part.LineSegment(V(60, -12, 0), V(70, -12, 0)), False)
        s.addConstraint(Sketcher.Constraint("PointOnObject", 0, 1, -3))
        return s

    def sketch(self, name, on, element, mode="FlatFace"):
        s = self.doc.addObject("Sketcher::SketchObject", name)
        setattr(s, support(s), [(on, (element,))])
        s.MapMode = mode
        s.addGeometry(Part.Circle(V(0, 0, 0), V(0, 0, 1), 1), False)
        return s

    def at(self, name):
        p = self.doc.getObject(name).Placement
        return [round(v, 3) + 0.0 for v in p.Base] + [round(v, 3) + 0.0 for v in p.Rotation.multVec(V(0, 0, 1))]


def test_build():
    doc, cad = new_doc()
    its = items()
    pull(cad, its)
    b = cad.one("board")
    check("the board is 50 x 30 x 1.6 with its hole and its cutout", bounds(b) == [0, -30, 0, 50, 0, 1.6] and abs(b.Shape.Volume - 1.6 * (1500 - math.pi * 4 - math.pi * 2.56)) < 1e-3, (bounds(b), b.Shape.Volume))
    check("a round cutout is one round wall, not 48 flat ones", len(b.Shape.Faces) == 8, len(b.Shape.Faces))
    u1, c1 = cad.ours("part")
    check("U1 stands on the top, turned", bounds(u1) == [7.3, -13.7, 1.6, 12.7, -6.3, 3.35], bounds(u1))
    check("C1 hangs from the bottom", bounds(c1) == [19.09, -10.46, -0.6, 20.91, -9.54, 0], bounds(c1))
    check("a part's top and bottom are its first two faces", face(u1, (0, 0, 1)) == "Face1" and face(u1, (0, 0, -1)) == "Face2")
    check("nothing is marked for another recompute, nothing is in error", not bad(doc), bad(doc))
    check("read back, nothing has changed", changes(cad) == [], changes(cad))
    n = len(doc.Objects)
    was = [(o.Name, o.State) for o in doc.Objects]
    pull(cad, its)
    check("the same board pulled again makes and removes nothing", len(doc.Objects) == n and [o.Name for o in doc.Objects] == [w[0] for w in was])
    FreeCAD.closeDocument(doc.Name)


def test_round():
    doc, cad = new_doc()
    its = items(outline=rounded(0, 0, 50, 30, 3))
    pull(cad, its)
    b, sk = cad.one("board"), cad.one("board-sketch")
    kinds = sorted(type(g).__name__ for g in sk.Geometry)
    check("round corners are arcs in the outline sketch", kinds == ["ArcOfCircle"] * 4 + ["Circle"] + ["LineSegment"] * 4, kinds)
    check("the board has four round faces", len([f for f in b.Shape.Faces if isinstance(f.Surface, Part.Cylinder)]) == 6 and abs(b.Shape.Volume - 1.6 * (1500 - (4 - math.pi) * 9 - math.pi * 6.56)) < 0.01, b.Shape.Volume)
    check("the sketch is held together, without spare constraints", sk.solve() == 0 and sk.ConstraintCount >= 8, (sk.solve(), sk.ConstraintCount))
    check("read back, nothing has changed (round)", changes(cad) == [], changes(cad))
    # the person drags the right side out: the round corners go along
    i = next(i for i, g in enumerate(sk.Geometry) if isinstance(g, Part.LineSegment) and abs(g.StartPoint.x - 50) < 1e-3 and abs(g.EndPoint.x - 50) < 1e-3)
    (sk.moveGeometry if hasattr(sk, "moveGeometry") else sk.movePoint)(i, 0, V(5, 0, 0), 1)
    doc.recompute()
    now = next(i for i in cad.read_items(its) if i["kind"] == "board")
    xs = [p[0] for p in now["poly"]]
    check("a side dragged by 5 mm: the outline follows and stays round", abs(max(xs) - 55) < 0.02 and [s[0] for s in M.segments(now["poly"])].count("arc") == 4, (max(xs), [s[0] for s in M.segments(now["poly"])]))
    check("only the outline has changed", changes(cad) == ["Board outline outline changed"] or len(changes(cad)) == 1, changes(cad))
    FreeCAD.closeDocument(doc.Name)


def test_enclosure():
    shapes = [("wider", box(0, 0, 60, 30), 60, 30), ("an L", [[0, 0], [60, 0], [60, 20], [30, 20], [30, 30], [0, 30]], 60, 30),
              ("round corners", rounded(0, 0, 60, 30, 3), 60, 30), ("a cut corner", [[5, 0], [50, 0], [50, 30], [0, 30], [0, 5]], 50, 30)]
    for start in ("square", "round"):
        for title, outline, right, low in shapes:
            doc, cad = new_doc()
            pull(cad, items(outline=rounded(0, 0, 50, 30, 2) if start == "round" else None))
            e = Enclosure(doc, cad)
            check("the enclosure is right before the pull (%s)" % start, not bad(doc) and e.at("OnRight")[0] == 50, bad(doc)) if title == "wider" else None
            names = sorted(o.Name for o in doc.Objects)
            pull(cad, items(outline=outline, thickness=2.0, holes=((6, 6), (25, 15)), u1=(14, 12, 0)))
            label = "%s board becomes %s: " % (start, title)
            gone = [n for n in names if doc.getObject(n) is None]
            check(label + "every object is still there, only the new hole came", not gone and len(doc.Objects) == len(names) + 1, (gone, len(doc.Objects), len(names)))
            check(label + "nothing of the enclosure is in error", not bad(doc), (bad(doc), cad.notes))
            got = {n: e.at(n) for n in ("OnTop", "OnBottom", "OnRight", "OnU1", "AtHole")}
            want = got["OnTop"][2:] == [2.0, 0, 0, 1] and got["OnBottom"][2:] == [0.0, 0, 0, -1] and got["OnRight"][0] == right and got["OnRight"][3:] == [1, 0, 0] \
                and got["OnU1"][2:] == [3.75, 0, 0, 1] and got["AtHole"][:3] == [6, -6, 2.0]
            check(label + "sketches follow their faces, the hole and U1", want, got)
            b = [bounds(x) for x in (e.binder, e.sub)]
            check(label + "both binders hold the new top face", all(x == [0, -low, 2, right, 0, 2] for x in b), b)
            check(label + "the pocket went with U1", abs(e.pocket.Shape.Volume - e.volume) < 0.05 and e.at("PocketSketch")[:2] != [10, -10], (e.pocket.Shape.Volume, e.volume))
            for s, what in ((e.ext, "the board's"), (e.via, "the binder's")):
                line = s.Geometry[0]
                check(label + "the line still starts at %s right edge" % what, len(s.ExternalGeometry) == 1 and abs(line.StartPoint.x - right) < 1e-4 and "Invalid" not in s.State, (s.ExternalGeometry, line.StartPoint))
            FreeCAD.closeDocument(doc.Name)


def test_undo():
    doc, cad = new_doc()
    pull(cad, items())
    e = Enclosure(doc, cad)
    n, before = doc.UndoCount, (bounds(cad.one("board")), cad.load_state(), e.at("OnTop"), sorted(o.Name for o in doc.Objects))
    pull(cad, items(outline=rounded(0, 0, 60, 30, 3), thickness=2.0, holes=((6, 6), (25, 15)), u1=(14, 12, 0)))
    check("a pull is one undo step", doc.UndoCount == n + 1 and doc.UndoNames[0] == "Pull from Junction", (n, doc.UndoCount, doc.UndoNames[:3]))
    doc.undo()
    doc.recompute()
    after = (bounds(cad.one("board")), cad.load_state(), e.at("OnTop"), sorted(o.Name for o in doc.Objects))
    check("undo brings back the board, the enclosure and what was agreed", before == after and not bad(doc), (after[0], after[2], bad(doc)))
    check("after undo nothing counts as changed here", changes(cad) == [], changes(cad))
    doc.redo()
    doc.recompute()
    check("redo brings the new board again", bounds(cad.one("board")) == [0, -30, 0, 60, 0, 2] and e.at("OnTop")[2] == 2.0 and not bad(doc) and changes(cad) == [], (bounds(cad.one("board")), bad(doc)))
    # a pull that fails half way leaves nothing
    count, st = len(doc.Objects), doc.UndoCount
    keep, J.part_shape = J.part_shape, None
    try:
        cad.build(items(u1=(1, 1, 0)) + [{"key": "x", "kind": "component", "name": "X1", "x": 1, "y": 1, "rot": 0, "side": "top", "height": 1, "poly": box(0, 0, 1, 1)}])
        ok = False
    except TypeError:
        ok = True
    finally:
        J.part_shape = keep
    check("a build that fails half way is taken back whole", ok and len(doc.Objects) == count and doc.UndoCount == st and bounds(cad.one("board")) == [0, -30, 0, 60, 0, 2] and changes(cad) == [], (ok, len(doc.Objects), count, changes(cad)))
    FreeCAD.closeDocument(doc.Name)


def test_edits():
    doc, cad = new_doc()
    its = items()
    pull(cad, its)
    u1, c1 = cad.ours("part")
    sk = cad.one("board-sketch")
    u1.Placement.Base = V(13, -12, 1.6)
    check("a part moved", changes(cad) == ["Component U1 moved from (10, 10) to (13, 12) mm"], changes(cad))
    c1.Placement = FreeCAD.Placement(V(20, -10, 1.6), FreeCAD.Rotation())
    check("a part put on the other side", "Component C1 to the top side" in changes(cad), changes(cad))
    u1.Placement = FreeCAD.Placement(V(10, -10, 1.6), FreeCAD.Rotation(V(0, 0, 1), 45))
    check("a part turned", "Component U1 turned from 90° to 45°" in changes(cad), changes(cad))
    pull(cad, its)
    check("a pull puts them back", changes(cad) == [] and bounds(u1) == [7.3, -13.7, 1.6, 12.7, -6.3, 3.35], changes(cad))
    # a hole drawn as a circle, a hole copied, a hole deleted, the round cutout moved and one drawn new
    sk.addGeometry(Part.Circle(V(46, -4, 0), V(0, 0, 1), 1.6), False)
    h = cad.ours("hole")[0]
    twin = doc.copyObject(h)
    twin.Placement.Base = V(4, -26, -0.1)
    doc.recompute()
    got = changes(cad)
    check("a circle in the outline sketch and a copied hole are two new holes", sorted(got) == ["New hole MCAD hole 1", "New hole MCAD hole 2"], got)
    i = next(i for i, g in enumerate(sk.Geometry) if isinstance(g, Part.Circle) and abs(g.Radius - 2) < 1e-6)
    sk.delGeometry(i)
    sk.addGeometry(Part.Circle(V(38, -20, 0), V(0, 0, 1), 2), False)
    doc.recompute()
    got = changes(cad)
    check("the round cutout moved is a changed cutout, not a hole", "Cutout Cutout 1 outline changed" in got and len(got) == 3, got)
    # Junction takes the holes: they come back with the board's own keys
    took = its + [{"key": "n1", "kind": "hole", "name": "H?", "x": 46, "y": 4, "d": 3.2, "plated": False}, {"key": "n2", "kind": "hole", "name": "H?", "x": 4, "y": 26, "d": 3.2, "plated": False}]
    pull(cad, took)
    check("taken holes are holes of the board, the copied one stays the same object", changes(cad) == [] and twin.JunctionKey == "n2" and len(cad.ours("hole")) == 3 and len([g for g in sk.Geometry if isinstance(g, Part.Circle)]) == 1, (changes(cad), twin.JunctionKey))
    vol = 1.6 * (1500 - math.pi * 4 - 3 * math.pi * 2.56)
    check("the board has all three holes", abs(cad.one("board").Shape.Volume - vol) < 1e-3, (cad.one("board").Shape.Volume, vol))
    # every hole gone and one back: the board stays the same object
    b = cad.one("board")
    s = doc.addObject("Sketcher::SketchObject", "Held")
    setattr(s, support(s), [(b, (face(b, (0, 0, 1)),))])
    s.MapMode = "FlatFace"
    pull(cad, items(holes=()))
    ok = cad.one("board") is not None and cad.one("board").Name == b.Name and abs(cad.one("board").Shape.Volume - 1.6 * (1500 - math.pi * 4)) < 1e-3 and not bad(doc)
    pull(cad, items(holes=((8, 8),)))
    check("a board that loses all its holes and gets one stays the same object", ok and cad.one("board").Name == b.Name and not bad(doc) and round(s.Placement.Base.z, 3) == 1.6, (ok, bad(doc)))
    doc.removeObject(cad.ours("hole")[0].Name)
    doc.recompute()
    # before 1.0 FreeCAD itself numbers a solid's faces anew when its last hole goes, so what stood on one lost it
    ill = [x for x in bad(doc) if x[0] != "Held" or FreeCAD.Version()[0] != "0"]
    check("the person deletes the last hole: the board is whole and in order", not ill and abs(b.Shape.Volume - 1.6 * (1500 - math.pi * 4)) < 1e-3 and changes(cad) == ["Remove hole H1"], (ill, b.Shape.Volume, changes(cad)))
    pull(cad, items(holes=((8, 8),)))
    check("and with the hole back what stood on the board stands there again", not bad(doc) and round(s.Placement.Base.z, 3) == 1.6 and getattr(s, support(s))[0][1][0] == face(b, (0, 0, 1)), (bad(doc), getattr(s, support(s)), face(b, (0, 0, 1))))
    bind = doc.addObject("PartDesign::ShapeBinder", "Bind")
    bind.Support = [(b, (face(b, (0, 0, 1)),))]
    s2 = doc.addObject("Sketcher::SketchObject", "Held2")
    setattr(s2, support(s2), [(bind, ("Face1",))])
    s2.MapMode = "FlatFace"
    doc.recompute()
    for what, outline in (("the same board", None), ("another outline", [[0, 0], [50, 0], [50, 20], [44, 20], [44, 30], [0, 30]])):
        whole = not bad(doc)
        doc.removeObject(cad.ours("hole")[0].Name)
        doc.recompute()
        pull(cad, items(outline, holes=((8, 8),)))
        up = [x.Placement.Rotation.multVec(V(0, 0, 1)).z for x in (s, s2)]
        check("the last hole deleted, then a pull with %s: what stood on the board and on its binder stands there again" % what, whole and min(up) > 0.999 and not bad(doc), (whole, up, bad(doc)))
        pull(cad, items(holes=((8, 8),)))
    for x in (s2, bind):
        doc.removeObject(x.Name)
    # a part goes on which something stands: the pull goes through and names it, broken before or not
    u1 = next(o for o in cad.ours("part") if o.Label == "U1")
    stands = [doc.addObject("Sketcher::SketchObject", n) for n in ("OnPart", "Ill")]
    for s, f in zip(stands, (face(u1, (0, 0, 1)), "Face99")):
        setattr(s, support(s), [(u1, (f,))])
        s.MapMode = "FlatFace"
    doc.recompute()
    was = [s.isValid() for s in stands]
    pull(cad, [i for i in items(holes=((8, 8),)) if i["key"] != "u1"])
    said = list(cad.notes)
    check("a part goes on which something stands: the pull goes through and names it", was == [True, False] and [o.Label for o in cad.ours("part")] == ["C1"] and changes(cad) == [] and any("OnPart" in n for n in said), (was, bad(doc), changes(cad), said))
    for s in stands:
        doc.removeObject(s.Name)
    # outline errors are said, not sent
    sk.delGeometry(next(i for i, g in enumerate(sk.Geometry) if isinstance(g, Part.LineSegment)))
    try:
        changes(cad)
        said = ""
    except J.C.JunctionError as e:
        said = str(e)
    check("an open outline is said", "not closed" in said, said)
    FreeCAD.closeDocument(doc.Name)


def test_keepouts():
    doc, cad = new_doc()
    its = items()
    pull(cad, its)

    def sketch(label, geo, z=0.0):
        s = doc.addObject("Sketcher::SketchObject", "K")
        s.Label = label
        s.Placement.Base = V(0, 0, z)
        s.addGeometry(geo, False)
        doc.recompute()
        return s
    screw = sketch("Keep-out: Screw head [route]", [Part.Circle(V(4, -4, 0), V(0, 0, 1), 4)], 1.6)
    p = [V(20, -20, 0), V(26, -20, 0), V(26, -26, 0), V(20, -26, 0)]
    square = sketch("keepout: Boss", [Part.LineSegment(a, b) for a, b in zip(p, p[1:] + p[:1])])
    got = changes(cad)
    check("a round and a square keep-out drawn here are new keep-outs", sorted(got) == ["New keep-out Boss", "New keep-out Screw head"], got)
    sent = cad.read_items(its)
    new = {i["name"]: i for i in sent if i["key"].startswith("MCAD_KEEPOUT")}
    check("their kinds and shapes", new["Screw head"]["keepout"] == "route" and new["Boss"]["keepout"] == "component" and M.segments(new["Screw head"]["poly"])[0][0] == "circle" and abs(abs(I.area(new["Boss"]["poly"])) - 36) < 1e-6, new)
    # taken at once by a push: the state knows the board's key, the sketch does not yet
    st = cad.load_state()
    cad.save_state(dict(st, synced=its + [dict(new["Screw head"], key="zone-9"), dict(new["Boss"], key="zone-8")]))
    check("keep-outs taken at once are not sent again", changes(cad) == [], changes(cad))
    cad.save_state(st)
    # Junction takes one and turns the other down
    pull(cad, its + [dict(new["Screw head"], key="zone-9")])
    check("the taken one is the same sketch, now the board's", screw.JunctionKey == "zone-9" and len([o for o in doc.Objects if o.Label.startswith("Keep-out")]) == 2, [o.Label for o in doc.Objects])
    check("the one turned down stays as a drawing and is not sent again", square.Label == "Not on the board: Boss" and changes(cad) == [] and any("Boss" in n for n in cad.notes) is False, (square.Label, changes(cad)))
    moved = dict(new["Screw head"], key="zone-9", poly=[[x + 2, y] for x, y in new["Screw head"]["poly"]])
    pull(cad, its + [moved])
    c = screw.Geometry[0]
    check("a keep-out moved on the board moves in its sketch", len(screw.Geometry) == 1 and abs(c.Center.x - 6) < 1e-4 and changes(cad) == [], (c, changes(cad)))
    doc.addObject("Sketcher::SketchObject", "Up").Label = "Keep-out: Wall"
    up = doc.getObject("Up")
    up.Placement = FreeCAD.Placement(V(0, 0, 0), FreeCAD.Rotation(V(1, 0, 0), 90))
    up.addGeometry(Part.Circle(V(5, 5, 0), V(0, 0, 1), 2), False)
    doc.recompute()
    check("a keep-out sketch standing upright is left out and said", changes(cad) == [] and any("not parallel" in n for n in cad.notes), (changes(cad), cad.notes))
    FreeCAD.closeDocument(doc.Name)


def test_keep():
    """The board and this document changed at the same time: what was changed here and not sent stays."""
    doc, cad = new_doc()
    its = items()
    pull(cad, its)
    u1, c1 = cad.ours("part")
    u1.Placement.Base = V(13, -12, 1.6)
    cad.one("board-sketch").addGeometry(Part.Circle(V(46, -4, 0), V(0, 0, 1), 1.6), False)
    doc.recompute()
    st = cad.load_state()
    d = I.diff_items(st["synced"], cad.read_items(st["synced"]))
    pull(cad, items(outline=box(0, 0, 60, 30), c1=(25, 12, 0)), keep=[k for k, _ in J.described(d)])
    check("the board's changes came", bounds(c1)[:2] == [24.09, -12.46] and bounds(cad.one("board"))[3] == 60, bounds(c1))
    check("the changes made here stayed and are still to be sent", sorted(changes(cad)) == ["Component U1 moved from (10, 10) to (13, 12) mm", "New hole MCAD hole 1"], changes(cad))
    pull(cad, items(outline=box(0, 0, 60, 30), c1=(25, 12, 0)))
    check("without keeping them, the board's version is back", changes(cad) == [], changes(cad))
    FreeCAD.closeDocument(doc.Name)


def test_moved_board():
    """The whole board stands somewhere else in the document (an assembly): nothing of it has changed."""
    doc, cad = new_doc()
    its = items(outline=rounded(0, 0, 50, 30, 3))
    pull(cad, its)
    cad.pcb().Placement = FreeCAD.Placement(V(100, 50, 7), FreeCAD.Rotation(V(0, 0, 1), 30))
    doc.recompute()
    check("moving the whole board changes nothing", changes(cad) == [], changes(cad))
    s = doc.addObject("Sketcher::SketchObject", "K")
    s.Label = "Keep-out: Rib"
    s.Placement = cad.pcb().Placement
    s.addGeometry(Part.Circle(V(20, -15, 0), V(0, 0, 1), 3), False)
    doc.recompute()
    it = next(i for i in cad.read_items(its) if i["key"].startswith("MCAD"))
    c = I.centroid(it["poly"])
    check("a keep-out drawn over the moved board lands where it is on the board", abs(c[0] - 20) < 1e-3 and abs(c[1] - 15) < 1e-3, c)
    copy = doc.copyObject(cad.pcb(), True)
    check("a copy of the board is not read", cad.pcb().Name != copy.Name and [t for t in changes(cad) if "Rib" not in t] == [], changes(cad))
    FreeCAD.closeDocument(doc.Name)


def test_file():
    doc, cad = new_doc()
    its = items(outline=rounded(0, 0, 50, 30, 3))
    pull(cad, its)
    e = Enclosure(doc, cad)
    f = os.path.join(tempfile.mkdtemp(), "board.FCStd")
    doc.saveAs(f)
    FreeCAD.closeDocument(doc.Name)
    doc = FreeCAD.openDocument(f)
    cad = J.FreeCadCad(doc)
    check("saved and opened again, nothing has changed", changes(cad) == [], changes(cad))
    pull(cad, items(outline=[[0, 0], [60, 0], [60, 20], [30, 20], [30, 30], [0, 30]], thickness=2.0, u1=(14, 12, 0)))
    e.doc = doc
    check("and a pull still finds the enclosure's faces", not bad(doc) and e.at("OnTop")[2] == 2.0 and e.at("OnRight")[0] == 60 and e.at("OnU1")[2] == 3.75, (bad(doc), e.at("OnTop"), e.at("OnRight"), e.at("OnU1")))
    FreeCAD.closeDocument(doc.Name)


def test_odd():
    doc, cad = new_doc()
    pull(cad, items()[2:])
    check("a board without an outline: its parts are here, nothing is in error", len(cad.ours("part")) == 2 and not bad(doc) and changes(cad) == [], (bad(doc), changes(cad)))
    pull(cad, items())
    check("and the outline comes when the board gets one", bounds(cad.one("board")) == [0, -30, 0, 50, 0, 1.6] and not bad(doc) and changes(cad) == [], (bad(doc), changes(cad)))
    FreeCAD.closeDocument(doc.Name)
    doc, cad = new_doc()
    ring = [[I.r4(p[0]), I.r4(p[1])] for p in I.circle_pts((25, 25), 50)]
    its = [{"key": "BOARD", "kind": "board", "name": "Board", "poly": ring, "thickness": 1}, {"key": "u", "kind": "component", "name": "U", "x": 25, "y": 25, "rot": 0, "side": "bottom", "height": 0, "poly": [[-1, -1], [2, -1], [2, 1]]}]
    pull(cad, its)
    check("a round board", abs(cad.one("board").Shape.Volume - math.pi * 625) < 0.05 and changes(cad) == [], (cad.one("board").Shape.Volume, changes(cad)))
    pull(cad, [dict(its[0], poly=box(0, 0, 50, 50)), its[1]])
    check("a round board becomes square", abs(cad.one("board").Shape.Volume - 2500) < 1e-6 and changes(cad) == [] and not bad(doc), changes(cad))
    FreeCAD.closeDocument(doc.Name)


if __name__ == "__main__" or True:
    only = [a for a in os.environ.get("ONLY", "").split(",") if a]
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and (not only or name[5:] in only):
            try:
                fn()
            except Exception:
                check(name, False, traceback.format_exc()[-1500:])
                for d in list(FreeCAD.listDocuments()):
                    FreeCAD.closeDocument(d)
    print("FreeCAD %s: %d passed, %d failed" % (VERSION, passed, failed))
    sys.stdout.flush()
    os._exit(1 if failed else 0)
