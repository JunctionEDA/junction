"""Junction for FreeCAD: bring a Junction board into the document, and send mechanical changes back.

Commands (the Junction workbench's toolbar and menu):
  Pull from Junction   the board outline and thickness, cutouts, holes, parts (placed, with height) and keep-outs;
                       after the first pull, only what changed on the board, each change taken or rejected
  Push to Junction     what changed here (parts moved, turned or flipped, outline, holes, cutouts, keep-outs) as a
                       proposal; someone in Junction takes or rejects each change (or take it at once)
  Junction Settings    the server, signing in and out

The board is an App::Part "Junction PCB": a sketch of the outline and cutouts (edit it to change the outline; a
circle drawn in it is a new hole), the holes as cylinders, the board solid, one sketch per keep-out (a sketch
labelled "Keep-out: Name [route]" anywhere in the document is a new one), and one solid per part.  Move, turn or
flip the parts with their Placement.

A pull changes these objects where they are: the same objects stay, and what the person built on them (a sketch on
the board's top face, a shape binder of a part, a joint of an assembly) keeps its face, also when the outline gets
more corners and FreeCAD numbers the faces anew (see Holds).  One pull is one undo step.
"""

import calendar
import io
import json
import math
import os
import re
import threading
import time
import traceback
import webbrowser
import zipfile
from xml.etree import ElementTree
from xml.sax.saxutils import quoteattr

import FreeCAD
import Part

from junction_mcad import cadmath as M
from junction_mcad import client as C
from junction_mcad import idx as I
from junction_mcad import sync as S

SYSTEM = "FreeCAD"
HERE = os.path.dirname(os.path.abspath(__file__))
V = FreeCAD.Vector
CLOSE = 1e-3      # mm: two points of a sketch that are one
NOT_TAKEN = "Not on the board: "


def icon(name):
    return os.path.join(HERE, "Resources", "icons", "%s.png" % name)


def gui():
    return FreeCAD.GuiUp


def tag(obj, role, key=None):
    if "JunctionRole" not in obj.PropertiesList:
        obj.addProperty("App::PropertyString", "JunctionRole", "Junction", "What this is in the Junction exchange")
        obj.setEditorMode("JunctionRole", 1)
    if obj.JunctionRole != role:
        obj.JunctionRole = role
    if key is not None:
        if "JunctionKey" not in obj.PropertiesList:
            obj.addProperty("App::PropertyString", "JunctionKey", "Junction", "The item's key in Junction")
            obj.setEditorMode("JunctionKey", 1)
        if obj.JunctionKey != key:
            obj.JunctionKey = key


def role(obj):
    return getattr(obj, "JunctionRole", None)


def key(obj):
    return getattr(obj, "JunctionKey", None)


def plural(n, word):
    return "%d %s%s" % (n, word, "" if n == 1 else "s")


# ---------------------------------------------------------------- outlines: pieces and sketch curves
#
# A loop is a list of pieces, as cadmath.segments gives them: ("line", a, b), ("arc", a, m, b), ("circle", c, r); a
# curve of another kind (an ellipse, a spline) is ("curve", a, points, b), or ("round", points) when it is closed.

def dist(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def inside(p, poly):
    """Whether a point lies in a polygon."""
    odd = False
    for a, b in zip(poly, poly[1:] + poly[:1]):
        if (a[1] > p[1]) != (b[1] > p[1]) and p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]:
            odd = not odd
    return odd


def flip(s):
    if s[0] == "line":
        return ("line", s[2], s[1])
    if s[0] == "arc":
        return ("arc", s[3], s[2], s[1])
    if s[0] == "curve":
        return ("curve", s[3], s[2][::-1], s[1])
    return s


def ends(s):
    return (s[1], s[-1]) if s[0] in ("line", "arc", "curve") else (None, None)


def same_piece(s, t, tol):
    if s[0] != t[0]:
        return False
    if s[0] == "circle":
        return dist(s[1], t[1]) <= tol and abs(s[2] - t[2]) <= tol
    if s[0] in ("curve", "round"):
        return False
    return dist(s[1], t[1]) <= tol and dist(s[-1], t[-1]) <= tol and (s[0] == "line" or dist(s[2], t[2]) <= 5 * tol)


def same_loop(A, B, tol=0.002):
    """The same pieces in the same order, wherever each list starts and whichever way it runs."""
    n = len(A)
    if n != len(B) or not n:
        return False
    for L in (B, [flip(s) for s in reversed(B)]):
        for k in range(n):
            if same_piece(A[0], L[k], tol) and all(same_piece(A[i], L[(k + i) % n], tol) for i in range(1, n)):
                return True
    return False


def chords(s):
    """The points of a piece without its last one, close enough that Junction finds the arc again."""
    if s[0] == "line":
        return [s[1]]
    if s[0] == "curve":
        return [s[1]] + list(s[2])
    if s[0] == "round":
        return list(s[1])
    if s[0] == "circle":
        return [tuple(p) for p in I.circle_pts(s[1], 2 * s[2])]
    c = I.arc_from3(s[1], s[2], s[3])
    if not c:
        return [s[1]]
    a0, am, a1 = (math.atan2(p[1] - c[1], p[0] - c[0]) for p in (s[1], s[2], s[3]))
    turn = (a1 - a0) % (2 * math.pi)
    if (am - a0) % (2 * math.pi) > turn:
        turn -= 2 * math.pi
    step = min(math.pi / 24, 2 * math.acos(max(0.0, 1 - 0.002 / c[2])) or 1)
    n = max(4, int(math.ceil(abs(turn) / step)))
    return [s[1]] + [(c[0] + c[2] * math.cos(a0 + turn * i / n), c[1] + c[2] * math.sin(a0 + turn * i / n)) for i in range(1, n)]


def piece_of(g):
    """A sketch curve as a piece (sketch coordinates), or None for a point."""
    if isinstance(g, Part.LineSegment):
        return ("line", (g.StartPoint.x, g.StartPoint.y), (g.EndPoint.x, g.EndPoint.y))
    if isinstance(g, Part.Circle):
        return ("circle", (g.Center.x, g.Center.y), g.Radius)
    if isinstance(g, Part.ArcOfCircle):
        m = g.value((g.FirstParameter + g.LastParameter) / 2)
        return ("arc", (g.StartPoint.x, g.StartPoint.y), (m.x, m.y), (g.EndPoint.x, g.EndPoint.y))
    if isinstance(g, Part.Point):
        return None
    pts = [(p.x, p.y) for p in g.toShape().discretize(Deflection=0.002)]
    if dist(pts[0], pts[-1]) <= CLOSE:
        return ("round", pts[:-1])
    return ("curve", pts[0], pts[1:-1], pts[-1])


def curve_of(s):
    """A piece as a sketch curve, and whether it runs the other way (a sketch's arcs run counter-clockwise)."""
    if s[0] == "line":
        return Part.LineSegment(V(s[1][0], s[1][1], 0), V(s[2][0], s[2][1], 0)), False
    if s[0] == "circle":
        return Part.Circle(V(s[1][0], s[1][1], 0), V(0, 0, 1), s[2]), False
    a, m, b = s[1:]
    c = I.arc_from3(a, m, b)
    if not c:
        return curve_of(("line", a, b))
    back = (m[0] - a[0]) * (b[1] - a[1]) - (m[1] - a[1]) * (b[0] - a[0]) < 0
    p, q = (b, a) if back else (a, b)
    a0, a1 = math.atan2(p[1] - c[1], p[0] - c[0]), math.atan2(q[1] - c[1], q[0] - c[0])
    return Part.ArcOfCircle(Part.Circle(V(c[0], c[1], 0), V(0, 0, 1), c[2]), a0, a1 if a1 > a0 else a1 + 2 * math.pi), back


def edge_of(s):
    if s[0] == "line":
        return Part.LineSegment(V(s[1][0], s[1][1], 0), V(s[2][0], s[2][1], 0)).toShape()
    if s[0] == "circle":
        return Part.Circle(V(s[1][0], s[1][1], 0), V(0, 0, 1), s[2]).toShape()
    return Part.Arc(*[V(p[0], p[1], 0) for p in s[1:]]).toShape()


class Loop(object):
    """A closed run of a sketch's curves: at (which curves), pieces, pts, area."""

    def __init__(self, at, pieces, closed=True):
        self.at, self.pieces, self.closed = at, pieces, closed
        self.circle = pieces[0][1:] if pieces[0][0] == "circle" else None
        self.pts = [p for s in pieces for p in chords(s)]
        self.area = math.pi * self.circle[1] ** 2 if self.circle else abs(I.area(self.pts))
        self.key = None

    def moved(self, f):
        """The same loop with its points through f."""
        def g(s):
            if s[0] == "circle":
                return ("circle", f(s[1]), s[2])
            if s[0] == "round":
                return ("round", [f(p) for p in s[1]])
            if s[0] == "curve":
                return ("curve", f(s[1]), [f(p) for p in s[2]], f(s[3]))
            return (s[0],) + tuple(f(p) for p in s[1:])
        return Loop(self.at, [g(s) for s in self.pieces], self.closed)


def sketch_loops(sk):
    """The loops of a sketch's real (not construction) curves, in sketch coordinates."""
    todo, out = [], []
    for i, g in enumerate(sk.Geometry):
        s = None if sk.getConstruction(i) else piece_of(g)
        if s is None:
            continue
        if ends(s)[0] is None:
            out.append(Loop([i], [s]))
        else:
            todo.append((i, s))
    while todo:
        i, s = todo.pop(0)
        at, run = [i], [s]
        while dist(ends(run[-1])[1], ends(run[0])[0]) > CLOSE or len(run) == 1 and s[0] == "line":
            tip = ends(run[-1])[1]
            n = next((k for k, (_, t) in enumerate(todo) if dist(ends(t)[0], tip) <= CLOSE or dist(ends(t)[1], tip) <= CLOSE), None)
            if n is None:
                break
            j, t = todo.pop(n)
            at.append(j)
            run.append(t if dist(ends(t)[0], tip) <= CLOSE else flip(t))
        out.append(Loop(at, run, closed=dist(ends(run[-1])[1], ends(run[0])[0]) <= CLOSE and (len(run) > 1 or s[0] != "line")))
    return out


def constrain(sk, first, pieces, backs):
    """The joints of a loop just drawn (curves first, first + 1, ...), so that it stays closed, its round corners stay
    round and its straight sides stay level while someone drags it."""
    n = len(pieces)
    if n < 2 or n > 300:
        return
    import Sketcher
    out = []

    def way(s, at_end):
        """The direction of a piece at one of its ends."""
        if s[0] == "line":
            return s[2][0] - s[1][0], s[2][1] - s[1][1]
        c = I.arc_from3(s[1], s[2], s[3])
        p = s[3] if at_end else s[1]
        x, y = p[0] - c[0], p[1] - c[1]
        ccw = (s[2][0] - s[1][0]) * (s[3][1] - s[1][1]) - (s[2][1] - s[1][1]) * (s[3][0] - s[1][0]) > 0
        return (-y, x) if ccw else (y, -x)
    for i, s in enumerate(pieces):
        k = (i + 1) % n
        t = pieces[k]
        u, v = way(s, True), way(t, False)
        smooth = (s[0] == "arc" or t[0] == "arc") and u[0] * v[0] + u[1] * v[1] > 0 and abs(u[0] * v[1] - u[1] * v[0]) < 2e-3 * math.hypot(*u) * math.hypot(*v)
        out.append(Sketcher.Constraint("Tangent" if smooth else "Coincident", first + i, 1 if backs[i] else 2, first + k, 2 if backs[k] else 1))
        if s[0] == "line":
            if abs(s[1][1] - s[2][1]) < 1e-6:
                out.append(Sketcher.Constraint("Horizontal", first + i))
            elif abs(s[1][0] - s[2][0]) < 1e-6:
                out.append(Sketcher.Constraint("Vertical", first + i))
    was, held = list(sk.Geometry), sk.ConstraintCount
    sk.addConstraint(out)
    if sk.solve() != 0 and hasattr(sk, "autoRemoveRedundants"):
        sk.autoRemoveRedundants()
    moved = [s for s, g in zip(pieces, sk.Geometry[first:first + n]) if not (same_piece(s, piece_of(g), CLOSE) or same_piece(flip(s), piece_of(g), CLOSE))]
    if moved or sk.solve() != 0:
        # the joints would bend this outline: it is right as drawn, so it stays without them
        for i in reversed(range(held, sk.ConstraintCount)):
            sk.delConstraint(i)
        sk.Geometry = was


def draw(sk, loops):
    """Make the sketch hold these loops (lists of pieces, in sketch coordinates).  Loops it already has stay with
    everything on them; the others make way, and their curves hand their ids on, which FreeCAD names faces by."""
    import Sketcher
    have, new = sketch_loops(sk), []
    for want in loops:
        same = next((h for h in have if h.closed and same_loop(want, h.pieces)), None)
        if same:
            have.remove(same)
        else:
            new.append(want)
    if not have and not new:
        return False
    ids = [Sketcher.GeometryFacade(g).Id for g in sk.Geometry]
    left = [(ids[i], piece_of(sk.Geometry[i])) for h in sorted(have, key=lambda h: -h.area) for i in h.at]
    gone = sorted((i for h in have for i in h.at), reverse=True)
    if gone and hasattr(sk, "delGeometries"):
        sk.delGeometries(gone)
    else:
        for i in gone:
            sk.delGeometry(i)
    top = max(ids + [0])

    def middle(s):
        return s[1] if s[0] == "circle" else ((s[1][0] + s[-1][0]) / 2, (s[1][1] + s[-1][1]) / 2) if s[0] in ("line", "arc") else s[1][0]

    def heading(s):
        return math.atan2(s[-1][1] - s[1][1], s[-1][0] - s[1][0]) % math.pi if s[0] in ("line", "arc") else 0
    given = {}
    flat = [(n, i, s) for n, want in enumerate(new) for i, s in enumerate(want)]
    pairs = []
    for n, i, s in flat:
        for m, (_, t) in enumerate(left):
            if s[0] == t[0]:
                turn = abs(heading(s) - heading(t))
                pairs.append((min(turn, math.pi - turn) * 1000 + dist(middle(s), middle(t)), n, i, m))
    used = set()
    for _, n, i, m in sorted(pairs) if len(pairs) < 40000 else []:
        if (n, i) not in given and m not in used:
            given[(n, i)] = left[m][0]
            used.add(m)
    for want_n, want in enumerate(new):
        first, curves, backs = len(sk.Geometry), [], []
        for i, s in enumerate(want):
            g, back = curve_of(s)
            f = Sketcher.GeometryFacade(g)
            if (want_n, i) in given:
                f.Id = given[(want_n, i)]
            else:
                top += 1
                f.Id = top
            curves.append(f.Geometry)
            backs.append(back)
        sk.Geometry = list(sk.Geometry) + curves
        constrain(sk, first, want, backs)
    return True


# ---------------------------------------------------------------- what the person's own features hold on to

def look(shape, name, rims):
    """What tells one face, edge or corner of a solid from the others: (kind, direction, place, extra)."""
    e = shape.getElement(name)
    bb = shape.BoundBox

    def at(p):
        return (p.x, p.y, p.z)
    kind, way, extra, p = name.rstrip("0123456789"), None, None, None
    if kind == "Face":
        s = e.Surface
        p = e.CenterOfMass
        u0, u1, v0, v1 = e.ParameterRange
        n = e.normalAt((u0 + u1) / 2, (v0 + v1) / 2)
        if isinstance(s, Part.Plane):
            kind, way = "flat", at(n)
            extra = "in" if rims is not None and abs(n.z) < 0.5 and not any(x.isSame(r) for x in e.Edges for r in rims) else "out"
        elif isinstance(s, Part.Cylinder):
            c = V(s.Center.x, s.Center.y, p.z)
            m = e.valueAt((u0 + u1) / 2, (v0 + v1) / 2) - c
            kind, p, extra = ("wall" if m.dot(n) < 0 else "round"), c, s.Radius
    elif kind == "Edge":
        c = e.Curve
        p = e.valueAt((e.FirstParameter + e.LastParameter) / 2)
        if isinstance(c, (Part.Line, Part.LineSegment)):
            kind, way = "straight", at(c.Direction if hasattr(c, "Direction") else (e.Vertexes[-1].Point - e.Vertexes[0].Point).normalize())
            if rims is not None and abs(way[2]) < 0.5:
                extra = "out" if any(abs(q.x - r.x) < 1e-6 and abs(q.y - r.y) < 1e-6 for x in rims for r in [x.valueAt((x.FirstParameter + x.LastParameter) / 2)] for q in [p]) else "in"
        elif isinstance(c, Part.Circle):
            kind, p, extra = "rim", c.Center, c.Radius
    else:
        p = e.Point
    size = [max(v, 1e-6) for v in (bb.XLength, bb.YLength, bb.ZLength)]
    rel = ((p.x - bb.XMin) / size[0], (p.y - bb.YMin) / size[1], (p.z - bb.ZMin) / size[2])
    return kind, way, at(p), rel, extra


def outer_rims(shape):
    """The edges round a slab's top face: they tell its outer sides from the sides of its cutouts."""
    tops = [f for f in shape.Faces if isinstance(f.Surface, Part.Plane) and f.normalAt(0, 0).z > 0.999]
    return max(tops, key=lambda f: f.Area).OuterWire.Edges if tops else None


def same_element(old, name, new, moves=(), cache=None):
    """The face, edge or corner of the new solid that has the place `name` had in the old one, or None.

    moves: holes that went from one place to another, as ((x, y), (x, y) or None when the hole is gone)."""
    cache = {} if cache is None else cache
    for s in (old, new):
        if id(s) not in cache:
            cache[id(s)] = (outer_rims(s), {})
    try:
        kind, way, p, rel, extra = look(old, name, cache[id(old)][0])
    except Exception:
        return None
    prefix = name.rstrip("0123456789")
    span = max(new.BoundBox.DiagonalLength, 1e-6)
    if kind in ("wall", "rim"):
        to = next((m for m in moves if dist(m[0], p) < 0.01), None)
        if to:
            if to[1] is None:
                return None
            p = (to[1][0], to[1][1], p[2])
    best = None
    seen = cache[id(new)][1]
    for i in range(1, len({"Face": new.Faces, "Edge": new.Edges, "Vertex": new.Vertexes}[prefix]) + 1):
        n = "%s%d" % (prefix, i)
        if n not in seen:
            try:
                seen[n] = look(new, n, cache[id(new)][0])
            except Exception:
                seen[n] = None
        if not seen[n]:
            continue
        kind2, way2, p2, rel2, extra2 = seen[n]
        if kind2 != kind:
            continue
        cost = 0.0
        if way:
            dot = sum(a * b for a, b in zip(way, way2))
            if kind == "straight":
                dot = abs(dot)
            if dot < 0.85:
                continue
            cost += (1 - dot) * 50 if dot < 0.99999 else 0
        if kind != "flat" and abs(rel[2] - rel2[2]) > 0.02:
            cost += 5             # an edge of the top stays an edge of the top
        if extra != extra2:
            cost += 1 if isinstance(extra, str) else min(1.0, abs((extra or 0) - (extra2 or 0)))
        here = dist(p, p2) / span
        if kind in ("wall", "rim"):
            cost += here
        elif kind == "flat":      # how far out the face is counts most, where on it its middle is counts little
            out, out2 = sum(a * b for a, b in zip(way, rel)), sum(a * b for a, b in zip(way, rel2))
            cost += min(here, abs(out - out2) + 0.05 * dist(rel, rel2))
        else:
            cost += min(here, dist(rel, rel2))
        if best is None or cost < best[0] - 1e-9:
            best = (cost, n)
    return best[1] if best and best[0] < 5 else None


def external_rows(sk):
    """A sketch's external geometry: [(object name, element, the reference its lines carry)] in its order."""
    data = zipfile.ZipFile(io.BytesIO(bytes(sk.dumpPropertyContent("ExternalGeometry"))))
    out = []
    for e in ElementTree.fromstring(data.read(data.namelist()[0])).iter("Link"):
        full = e.get("shadow") or e.get("sub") or ""
        out.append((e.get("obj"), e.get("sub") or "", "%s.%s" % (e.get("obj"), re.sub(r"\.\??(Face|Edge|Vertex)\d+$", "", full) if e.get("shadow") else full)))
    return out


def set_external(sk, was, rows):
    """Point a sketch's external geometry at other elements and keep its lines, so that every dimension on them stays.
    Python may not set this property, and removing and adding a line again would take its dimensions away: so it is
    restored from the form a file has.  was: external_rows from before; rows: [(object name, element)]."""
    body = "".join("<Link obj=%s sub=%s/>" % (quoteattr(o), quoteattr(e)) for o, e in rows)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("Persistence.xml", '<Content>\n<LinkSubList count="%d">%s</LinkSubList>\n</Content>\n' % (len(rows), body))
    sk.restorePropertyContent("ExternalGeometry", bytearray(out.getvalue()))
    if "ExternalGeo" not in sk.PropertiesList:      # before FreeCAD 1.1 the lines simply follow the list
        return
    import Sketcher
    to = {a[2]: b[2] for a, b in zip(was, external_rows(sk))}
    lines = sk.ExternalGeo
    for i, g in enumerate(lines):
        f = Sketcher.ExternalGeometryFacade(g)
        if to.get(f.Ref):
            f.Ref = to[f.Ref]
            f.setFlag("Missing", False)
            lines[i] = f.Geometry
    sk.ExternalGeo = lines


def in_document(o):
    """The object has not been deleted."""
    try:
        return o.Document.getObject(o.Name) is not None
    except Exception:
        return False


class Holds(object):
    """The faces, edges and corners of our solids that other features use (attached sketches, shape binders, external
    geometry, joints).  Taken before a pull changes the solids and put back on the matching element afterwards:
    FreeCAD's own names follow a face only while the outline keeps its number of edges."""

    def __init__(self, ours):
        self.ours = {(o.Document.Name, o.Name): o for o in ours}
        self.shapes, self.uses, self.external = {}, [], {}
        for doc in FreeCAD.listDocuments().values():
            for o in doc.Objects:
                if (doc.Name, o.Name) in self.ours:
                    continue
                for p in o.PropertiesList:
                    try:
                        t = o.getTypeIdOfProperty(p)
                        if "LinkSub" not in t and "XLink" not in t:
                            continue
                        value = getattr(o, p)
                    except Exception:
                        continue
                    links = self.links(value)
                    if any(self.end(a, s) for a, subs in links for s in subs):
                        self.uses.append((o, p, value, links))
                        if p == "ExternalGeometry":
                            self.external[(o.Document.Name, o.Name)] = external_rows(o)

    def binders(self):
        """The shape binders among the users: copies of our faces that sketches of a body hold on to in turn."""
        return [o for n, o in {o.Name: o for o, _, _, _ in self.uses if o.TypeId in ("PartDesign::ShapeBinder", "PartDesign::SubShapeBinder")}.items()]

    @staticmethod
    def links(value):
        """A link property's value as [(object, [sub names])]."""
        if not value:
            return []
        rows = value if isinstance(value, list) else [value]
        return [(r[0], [r[1]] if isinstance(r[1], str) else list(r[1])) for r in rows if isinstance(r, (tuple, list)) and len(r) == 2 and r[0] is not None]

    def end(self, obj, sub):
        """(our object, element) a link ends at, through any groups and assemblies on the way; None for other links."""
        element = sub.split(".")[-1]
        if not element.rstrip("0123456789") in ("Face", "Edge", "Vertex"):
            return None
        try:
            last = obj.getSubObjectList(sub)[-1].getLinkedObject(True) if "." in sub else obj.getLinkedObject(True)
            k = (last.Document.Name, last.Name)
        except Exception:               # also a part that is gone: before 1.0 that shows only when its name is asked
            return None
        if k not in self.ours:
            return None
        if k not in self.shapes:
            self.shapes[k] = self.own(last)
        return k, element

    @staticmethod
    def own(o):
        """An object's shape in its own frame (moving a part does not make it another part)."""
        s = Part.Shape(o.Shape)
        s.Placement = FreeCAD.Placement()
        return s

    def put_back(self, moves=()):
        """Point every use at the matching element.  Returns the labels of the features whose element is gone."""
        lost, now, cache = [], {}, {}
        for o, p, value, links in self.uses:
            out, here = [], [(a, subs) for a, subs in links if in_document(a)]
            if len(here) < len(links):      # it stood on a part that is gone: FreeCAD has let go of that already
                lost.append(o.Label)
                if not here:
                    continue
            for a, subs in here:
                names = []
                for s in subs:
                    e = self.end(a, s)
                    if e:
                        k, element = e
                        if k not in now:
                            now[k] = self.own(self.ours[k])
                        n = same_element(self.shapes[k], element, now[k], moves, cache)
                        if not n:
                            lost.append(o.Label)
                        else:
                            s = s[:len(s) - len(element)] + n
                    names.append(s)
                out.append((a, names))
            try:
                if p == "ExternalGeometry":
                    set_external(o, [r for r in self.external[(o.Document.Name, o.Name)] if o.Document.getObject(r[0])], [(a.Name, s) for a, names in out for s in names])
                elif isinstance(value, list):
                    setattr(o, p, [(a, tuple(n)) for a, n in out])
                else:
                    setattr(o, p, (out[0][0], out[0][1]))
            except Exception:
                FreeCAD.Console.PrintWarning("Junction: %s.%s: %s\n" % (o.Label, p, traceback.format_exc()))
                lost.append(o.Label)
        return sorted(set(lost))

    def heal(self, broken):
        """What was broken before the pull and still is gets its old reference back where that makes it whole: before 1.0
        FreeCAD numbers the faces anew when the last hole is deleted by hand, and as before when a pull brings it back.
        It may not turn by that: the old number can be another face by now.  Returns the labels of the healed."""
        def way(x):
            return x.Placement.Rotation.multVec(V(0, 0, 1)) if "Placement" in x.PropertiesList else V(0, 0, 1)
        healed = []
        for o, p, value, _ in self.uses:
            ill = [(x, way(x)) for x in [o] + o.InListRecursive if x.Name in broken and not x.isValid()]
            if not ill or p == "ExternalGeometry":
                continue
            now = getattr(o, p)
            for v in (value, now):
                try:
                    setattr(o, p, v)
                    o.Document.recompute()
                except Exception:       # it stood on a part that the pull took away
                    continue
                well = [(x, w) for x, w in ill if x.isValid()]
                if well and all((way(x) - w).Length < 1e-4 for x, w in well):
                    healed += [x.Label for x, _ in well]
                    break
        return healed


# ---------------------------------------------------------------- the model

def part_shape(it):
    """A part as a solid in its own frame, its top face first and its bottom face second, so that a sketch on them
    stays there whatever the part's outline becomes."""
    solid = Part.Face(Part.Wire([edge_of(s) for s in M.segments(M.part_outline(it))])).extrude(V(0, 0, M.part_height(it)))
    h = M.part_height(it)

    def rank(f):
        z = f.BoundBox
        return 0 if z.ZMin > h - 1e-6 else 1 if z.ZMax < 1e-6 else 2
    try:
        s = Part.makeSolid(Part.makeShell(sorted(solid.Faces, key=rank)))
        return s if s.isValid() and abs(s.Volume - solid.Volume) < 1e-6 * max(1, solid.Volume) else solid
    except Part.OCCError:
        return solid


def same_prism(o, it):
    """The solid already has this outline and height."""
    s = o.Shape
    if s.isNull():
        return False
    s = Part.Shape(s)
    s.Placement = FreeCAD.Placement()
    bb, h = s.BoundBox, M.part_height(it)
    if abs(bb.ZMin) > 1e-3 or abs(bb.ZMax - h) > 5e-3:
        return False
    want = M.segments(M.part_outline(it))
    foot = [f for f in s.Faces if f.BoundBox.ZMax < 1e-3]
    if len(foot) != 1:
        return False
    have = [piece_of_edge(e) for e in foot[0].OuterWire.OrderedEdges]
    if None in have:
        return False
    run = [have[0]]
    for i, t in enumerate(have[1:]):          # an edge may run against the wire
        a = ends(run[-1])[1]
        if i == 0 and min(dist(a, ends(t)[0]), dist(a, ends(t)[1])) > CLOSE:
            run[0] = flip(run[0])
            a = ends(run[0])[1]
        run.append(t if dist(ends(t)[0], a) <= CLOSE else flip(t))
    return same_loop(want, run, 0.005)


def piece_of_edge(e):
    a, m, b = (e.valueAt(e.FirstParameter + (e.LastParameter - e.FirstParameter) * k) for k in (0, 0.5, 1))
    if isinstance(e.Curve, (Part.Line, Part.LineSegment)):
        return ("line", (a.x, a.y), (b.x, b.y))
    if isinstance(e.Curve, Part.Circle):
        c = e.Curve
        return ("circle", (c.Center.x, c.Center.y), c.Radius) if e.isClosed() else ("arc", (a.x, a.y), (m.x, m.y), (b.x, b.y))
    return None


class FreeCadCad(object):
    """The adapter sync.py drives."""

    def __init__(self, doc):
        self.doc = doc
        self.notes = []          # what the person should know about the last read or build
        self.keep = set()        # keys changed here that a pull leaves as they are here
        self.only = None         # when set: the keys a push sends; other changes are read as not made
        self.waiting = False     # a pull while our last push still waits for review
        self.path = None         # the board's path, for a project that has several
        self._open = False

    def pcb(self, create=False):
        for o in self.doc.Objects:
            if role(o) == "pcb":
                return o
        if not create:
            return None
        p = self.doc.addObject("App::Part", "JunctionPCB")
        p.Label = "Junction PCB"
        tag(p, "pcb")
        p.addProperty("App::PropertyString", "JunctionState", "Junction", "The board as last agreed with Junction")
        p.setEditorMode("JunctionState", 2)
        return p

    def ours(self, r):
        """Our objects with this role, those of our board first; none from a copy of the board."""
        found = [o for o in self.doc.Objects if role(o) == r]
        if len(found) < 2:
            return found
        boards = [o for o in self.doc.Objects if role(o) == "pcb"]
        mine = set(o.Name for o in boards[0].OutListRecursive) if boards else set()
        copies = set(o.Name for b in boards[1:] for o in b.OutListRecursive) - mine
        return sorted((o for o in found if o.Name not in copies), key=lambda o: o.Name not in mine)

    def one(self, r):
        return next(iter(self.ours(r)), None)

    def place(self, o):
        """An object's placement in the board's frame, wherever in the document it stands."""
        pcb = self.pcb()
        try:
            return pcb.getGlobalPlacement().inverse().multiply(o.getGlobalPlacement())
        except Exception:
            return o.Placement

    # -- undo: one command, one step
    def begin(self, name):
        if not self._open:
            self.doc.openTransaction(name)
            self._open = True

    def end(self, undo=False):
        if self._open:
            self._open = False
            (self.doc.abortTransaction if undo else self.doc.commitTransaction)()

    # -- state
    def load_state(self):
        p = self.pcb()
        try:
            return json.loads(p.JunctionState) if p and p.JunctionState else None
        except ValueError:
            return None

    def save_state(self, st):
        p = self.pcb(create=True)
        old = self.load_state() or {}
        if old.get("project") == st.get("project"):
            for k in ["pushes"] + (["pushed", "pushed_items", "pushed_id", "sending"] if self.waiting else []):
                if k in old and k not in st:
                    st = dict(st, **{k: old[k]})
            if old.get("path") and not self.path:
                st = dict(st, path=old["path"])
        if self.path:
            st = dict(st, path=self.path)
        p.JunctionState = json.dumps(st, separators=(",", ":"))
        p.purgeTouched()         # the board itself has not changed with it
        self.end()

    # -- reading
    def flat_loops(self, sk):
        """A sketch's loops in the board's frame (points on the board plane); [] when the sketch stands upright."""
        pl = self.place(sk)
        if abs(pl.Rotation.multVec(V(0, 0, 1)).z) < 0.999:
            return []

        def f(p):
            q = pl.multVec(V(p[0], p[1], 0))
            return (q.x, q.y)
        loops = sketch_loops(sk)
        same = pl.Base.Length < 1e-9 and pl.Rotation.Angle < 1e-9
        return sorted(loops if same else [l.moved(f) for l in loops], key=lambda l: -l.area)

    @staticmethod
    def as_agreed(loop, items):
        """The agreed item this loop still is, if any: its own points are used then, not ours."""
        for it in items:
            if same_loop(M.segments([M.cad_xy(p) for p in it["poly"]]), loop.pieces):
                return it
        return None

    @staticmethod
    def points(loop, items):
        """A loop as points; arcs that are still as agreed keep their agreed points."""
        known = [(s, [M.cad_xy(p) for p in it["poly"]]) for it in items for s in M.segments([M.cad_xy(p) for p in it["poly"]]) if s[0] == "arc"]
        out = []
        for s in loop.pieces:
            pts = None
            for t, poly in known if s[0] == "arc" else []:
                back = same_piece(flip(s), t, 0.002)
                if back or same_piece(s, t, 0.002):
                    i, j = poly.index(t[1]), poly.index(t[3])
                    run = [poly[(i + k) % len(poly)] for k in range((j - i) % len(poly) + 1)]
                    pts = (run[::-1] if back else run)[:-1]
                    break
            out += pts if pts else chords(s)
        return out

    def read_outline(self, sk, synced, thickness):
        boards, cuts = ([i for i in synced if i["kind"] == k] for k in ("board", "cutout"))
        loops = self.flat_loops(sk)
        if not loops:
            raise C.JunctionError("The board outline sketch is empty. Draw the outline in it, or undo.")
        if any(not l.closed for l in loops):
            raise C.JunctionError("The board outline is not closed: %s in the sketch \"%s\" ends in the open. Close it, then try again." % ("a line" if len(loops[-1].pieces) == 1 else "a run of lines", sk.Label))
        outer, inner = loops[0], []
        was = self.as_agreed(outer, boards)
        outline = [M.cad_xy(p) for p in was["poly"]] if was else self.points(outer, boards)
        left = list(cuts)
        rest = []
        for l in loops[1:]:
            it = self.as_agreed(l, left)
            if it:
                left.remove(it)
                inner.append({"pts": [M.cad_xy(p) for p in it["poly"]], "key": it["key"]})
            elif not inside(l.pts[0], outline):
                self.notes.append("A closed shape outside the board outline is left out.")
            else:
                rest.append(l)
        # a changed cutout: the agreed one nearest to it that is no longer there (a circle that was none is a new hole)
        for l in rest:
            near = [c for c in left if (len(M.segments(c["poly"])) == 1) == bool(l.circle)] if l.circle else left
            it = min(near, key=lambda c: dist(M.cad_xy(I.centroid(c["poly"])), l.circle[0] if l.circle else I.centroid(l.pts))) if near else None
            if it:
                left.remove(it)
                inner.append({"pts": self.points(l, cuts), "key": it["key"]})
            elif l.circle:
                inner.append({"circle": (l.circle[0][0], l.circle[0][1], 2 * l.circle[1])})
            else:
                inner.append({"pts": self.points(l, cuts)})
        return M.board_items(outline, inner + self.holes_here(), thickness, synced)

    def holes_here(self):
        seen, out = set(), []
        for h in self.ours("hole"):
            p = self.place(h).Base
            out.append({"circle": (p.x, p.y, 2 * float(h.Radius)), "key": key(h) if key(h) not in seen else None})   # a copied hole is a new one
            seen.add(key(h))
        return out

    def read_items(self, synced):
        self.notes = []
        pcb = self.pcb()
        if not pcb:
            return []
        thickness = next((i.get("thickness") for i in synced if i["kind"] == "board"), 1.6) or 1.6
        ext = self.one("board-blank")
        if ext is not None:
            thickness = I.r4(float(ext.LengthFwd))
        out = []
        sk = self.one("board-sketch")
        if sk is not None:
            out += self.read_outline(sk, synced, thickness)
        else:                    # a board without an outline can have holes all the same
            out += M.board_items([(0, 0), (1, 0), (1, 1)], self.holes_here(), thickness, synced)[1:]
        by_key, seen = {i["key"]: i for i in synced}, set()
        for o in self.ours("part"):
            if key(o) not in by_key or key(o) in seen:
                if key(o) in seen:
                    self.notes.append("%s is a copy: parts are added in the schematic, so it is left out." % o.Label)
                continue
            seen.add(key(o))
            pl = self.place(o)
            x, z = pl.Rotation.multVec(V(1, 0, 0)), pl.Rotation.multVec(V(0, 0, 1))
            if abs(z.z) < 0.999:
                self.notes.append("%s is tilted: a part lies flat on the board, so only its place and turn are sent." % o.Label)
            it = dict(by_key[key(o)])
            it.update(M.from_placement((pl.Base.x, pl.Base.y, pl.Base.z), (x.x, x.y, x.z), (z.x, z.y, z.z)))
            out.append(it)
        out += self.read_keepouts(synced, thickness, set(i["key"] for i in out))
        if self.only is not None:
            now = {i["key"]: i for i in out}
            d = I.diff_items(synced, out)
            skip = set(i["key"] for i in d["added"] + d["removed"] + [c["now"] for c in d["changed"]]) - self.only
            out = [by_key[i["key"]] if i["key"] in skip else i for i in out if i["key"] not in skip or i["key"] in by_key] + [i for i in d["removed"] if i["key"] in skip and i["key"] not in now]
        return out

    def keepout_sketches(self):
        """(sketch, its key or None) of every keep-out, ours and the ones the person made."""
        seen = set()
        for o in self.ours("keepout") + [o for o in self.doc.Objects if o.TypeId == "Sketcher::SketchObject" and not role(o) and M.parse_keepout_name(o.Label)]:
            k = key(o) if role(o) == "keepout" and key(o) not in seen else None
            seen.add(k)
            yield o, k

    def read_keepouts(self, synced, thickness, taken):
        out = []
        agreed = {i["key"]: i for i in synced if i["kind"] == "keepout"}
        sketches = list(self.keepout_sketches())
        free = [i for k, i in agreed.items() if k not in [q for _, q in sketches]]
        for o, k in sketches:
            if not k:                   # drawn here and taken by Junction since: it is that keep-out
                it = next((i for i in free if self.keepout_like(o, i, M.segments([M.cad_xy(p) for p in i["poly"]]))), None)
                if it:
                    free.remove(it)
                    k = it["key"]
            loops = [l for l in self.flat_loops(o) if l.closed]
            if not loops:
                self.notes.append("The keep-out sketch \"%s\" %s, so it is left out." % (o.Label, "is not parallel to the board" if o.Geometry and not self.flat_loops(o) else "has no closed shape"))
                continue
            if len(loops) > 1:
                self.notes.append("Of the keep-out sketch \"%s\" only the largest shape is used." % o.Label)
            was = agreed.get(k)
            same = self.as_agreed(loops[0], [was]) if was else None
            it = M.keepout_item(o.Label, [M.cad_xy(p) for p in same["poly"]] if same else self.points(loops[0], [was] if was else []), k, synced, thickness)
            if same:
                it["poly"] = same["poly"]
            if not k:
                base, n = it["key"], 1
                while it["key"] in taken or it["key"] in agreed:
                    n += 1
                    it["key"] = "%s_%d" % (base, n)
            taken.add(it["key"])
            out.append(it)
        return out

    # -- building
    def build(self, items):
        """Make the document match the items, in one undo step that save_state closes: what is there already is
        changed where it is, so that whatever the person built on it stays."""
        self.notes = []
        self.begin("Pull from Junction")
        try:
            pcb = self.pcb(create=True)
            st = self.load_state() or {}
            built = {i["key"]: i for i in st.get("synced") or []}
            shape = [i for i in items if i["kind"] in ("board", "cutout", "hole")]
            board = next((i for i in items if i["kind"] == "board"), None)
            thickness = (board or {}).get("thickness") or 1.6
            solids = [o for r in ("board", "board-blank", "board-sketch", "hole", "part") for o in self.ours(r)]
            holds = Holds(solids)
            binders = holds.binders()
            further = Holds(binders)
            broken = set(o.Name for o in self.doc.Objects if not o.isValid())
            moves = self.build_board(pcb, shape, thickness, built)
            if self.one("board-blank"):
                thickness = float(self.one("board-blank").LengthFwd)     # the one set here, when that stays
            self.build_keepouts(pcb, [i for i in items if i["kind"] == "keepout"])
            self.build_parts(pcb, [i for i in items if i["kind"] == "component"], built, thickness)
            self.doc.recompute([o for r in ("board-sketch", "board-blank", "hole", "no-hole", "holes", "board") for o in self.ours(r)])
            lost = holds.put_back(moves)
            if further.uses:
                self.doc.recompute(binders)
                lost += further.put_back(moves)
            self.doc.recompute()
            healed = holds.heal(broken) if broken else []
            bad = sorted(set(lost) - set(healed) | set(o.Label for o in self.doc.Objects if not o.isValid() and o.Name not in broken))
            if bad:
                self.notes.append("Look at %s: what %s stood on is no longer on the board." % (", ".join(bad[:6]) + (" and %d more" % (len(bad) - 6) if len(bad) > 6 else ""), "it" if len(bad) == 1 else "they"))
        except Exception:
            self.end(undo=True)
            raise

    def remove(self, objs):
        for o in objs:
            try:
                self.doc.removeObject(o.Name)
            except Exception:
                pass

    def add(self, pcb, kind, name, label, r, k=None):
        o = self.doc.addObject(kind, name)
        o.Label = label
        tag(o, r, k)
        pcb.addObject(o)
        return o

    def build_board(self, pcb, shape, thickness, built):
        """The outline sketch, the slab, the holes and the board.  Returns the holes that moved or went."""
        outline_here = "BOARD" in self.keep or any(i["key"] in self.keep for i in shape if i["kind"] in ("board", "cutout")) or any(k.startswith("MCAD_CUTOUT") for k in self.keep)
        sk = self.one("board-sketch")
        slab = outline_here or any(i["kind"] == "board" for i in shape)
        fresh = sk is None
        if not slab:                    # no closed outline on the board: there is nothing to draw
            self.remove([o for r in ("board", "holes", "no-hole", "board-blank", "board-sketch") for o in self.ours(r)])
            return self.build_holes(pcb, shape, thickness)[1]
        if fresh:
            sk = self.add(pcb, "Sketcher::SketchObject", "JunctionBoardOutline", "Board outline", "board-sketch")
        if not outline_here:
            pl = self.place(sk)
            if not fresh and (pl.Base.Length > 1e-6 or pl.Rotation.Angle > 1e-6):
                if hasattr(sk, "MapMode"):
                    sk.MapMode = "Deactivated"
                sk.Placement = FreeCAD.Placement()
            loops = [M.segments([M.cad_xy(p) for p in it["poly"]]) for it in shape if it["kind"] in ("board", "cutout")]
            mine = []
            if not fresh and any(k.startswith("MCAD_HOLE") for k in self.keep):     # circles drawn here for new holes, which stay
                known = loops + [M.segments([M.cad_xy(p) for p in i["poly"]]) for i in built.values() if i["kind"] in ("board", "cutout")]
                mine = [l.pieces for l in sketch_loops(sk) if l.circle and not any(same_loop(w, l.pieces, 0.01) for w in known)]
            draw(sk, loops + mine)
        ext = self.one("board-blank")
        if ext is None:
            ext = self.add(pcb, "Part::Extrusion", "JunctionBoardBlank", "Board without holes", "board-blank")
            ext.DirMode = "Custom"
            ext.Dir = V(0, 0, 1)
            ext.Solid = True
            ext.LengthFwd = thickness
        if ext.Base is not sk:
            ext.Base = sk
        if "BOARD" not in self.keep and abs(float(ext.LengthFwd) - thickness) > 1e-6:
            ext.LengthFwd = thickness
        thickness = float(ext.LengthFwd)   # what the person set here, when that stays
        have, moves = self.build_holes(pcb, shape, thickness)
        none = self.one("no-hole")
        if none is None:                # far from the board and hidden: with it the cut works also when the last hole is deleted
            none = self.add(pcb, "Part::Cylinder", "JunctionNoHole", "No hole", "no-hole")
            none.Radius = 0.5
            none.Height = 1
            none.Placement.Base = V(0, 0, -1000)
            if gui() and "ShowInTree" in none.ViewObject.PropertiesList:
                none.ViewObject.ShowInTree = False
        comp = self.one("holes")
        if comp is None:
            comp = self.add(pcb, "Part::Compound", "JunctionHoles", "Holes", "holes")
        links = [none] + list(have.values())
        if [o.Name for o in comp.Links] != [o.Name for o in links]:
            comp.Links = links
        cut = self.one("board")
        if cut is None:
            cut = self.add(pcb, "Part::Cut", "JunctionBoard", "Board", "board")
            if ext.Label == "Board":
                ext.Label = "Board without holes"
                cut.Label = "Board"
            if gui():
                cut.ViewObject.ShapeColor = (0.18, 0.49, 0.2)
        if cut.Base is not ext:
            cut.Base = ext
        if cut.Tool is not comp:
            cut.Tool = comp
        if gui():
            for o in [sk, ext, comp] + links:
                if o.ViewObject.Visibility:
                    o.ViewObject.Visibility = False
                # before 1.0 FreeCAD gives a cut, at every recompute, the colours of what it is made of
                if o is not sk and o.ViewObject.ShapeColor != cut.ViewObject.ShapeColor:
                    o.ViewObject.ShapeColor = cut.ViewObject.ShapeColor
        return moves

    def build_holes(self, pcb, shape, thickness):
        """The holes as cylinders: ({key: cylinder}, the holes that moved or went)."""
        want = {i["key"]: i for i in shape if i["kind"] == "hole"}
        have, loose, moves = {}, [], []
        for h in self.ours("hole"):
            k = key(h)
            if k in have or k not in want:
                loose.append(h)
            else:
                have[k] = h
        for k, it in want.items():
            h = have.get(k)
            if h is None and k in self.keep:
                continue                # deleted here, and that stays
            at = V(it["x"], -it["y"], -0.1)
            if h is None:               # a hole the person made here may be this one: it stays the object it is
                h = next((x for x in loose if dist(self.place(x).Base, at) < 0.01 and abs(2 * float(x.Radius) - it["d"]) < 0.01), None)
                if h:
                    loose.remove(h)
                    tag(h, "hole", k)
                    if h not in pcb.Group:
                        pcb.addObject(h)
                        h.Placement = FreeCAD.Placement(at, FreeCAD.Rotation())
                else:
                    h = self.add(pcb, "Part::Cylinder", "JunctionHole", it["name"], "hole", k)
                    h.Radius = it["d"] / 2
                    h.Placement = FreeCAD.Placement(at, FreeCAD.Rotation())
                have[k] = h
            if h.Label != it["name"]:
                h.Label = it["name"]
            if k not in self.keep:
                was = self.place(h).Base
                if (was - at).Length > 1e-6 or self.place(h).Rotation.Angle > 1e-6:
                    h.Placement = FreeCAD.Placement(at, FreeCAD.Rotation())
                    moves.append(((was.x, was.y), (at.x, at.y)))
                if abs(float(h.Radius) - it["d"] / 2) > 1e-6:
                    h.Radius = it["d"] / 2
            if abs(float(h.Height) - thickness - 0.2) > 1e-6:
                h.Height = thickness + 0.2
        for h in list(loose):
            if any(k.startswith("MCAD_HOLE") for k in self.keep):
                have["new " + h.Name] = h
            else:
                p = self.place(h).Base
                moves.append(((p.x, p.y), None))
                self.remove([h])
        if gui():
            for h in have.values():
                if h.ViewObject.Visibility:
                    h.ViewObject.Visibility = False
        return have, moves

    def build_keepouts(self, pcb, kos):
        want = {i["key"]: i for i in kos}
        have, new = {}, []
        for o, k in list(self.keepout_sketches()):
            if k in want:
                have[k] = o
            elif k:
                if k not in self.keep:
                    self.remove([o])
            else:
                new.append(o)
        for k, it in want.items():
            o = have.get(k)
            if o is None and k in self.keep:
                continue
            pieces = M.segments([M.cad_xy(p) for p in it["poly"]])
            if o is None:               # the sketch the person made for it, now that Junction has taken it
                o = next((x for x in new if self.keepout_like(x, it, pieces)), None)
                if o:
                    new.remove(o)
                    tag(o, "keepout", k)
                else:
                    o = self.add(pcb, "Sketcher::SketchObject", "JunctionKeepout", M.keepout_name(it), "keepout", k)
            if k in self.keep:
                continue
            if M.parse_keepout_name(o.Label) != M.parse_keepout_name(M.keepout_name(it)):
                o.Label = M.keepout_name(it)
            pl = self.place(o)
            if abs(pl.Rotation.multVec(V(0, 0, 1)).z) < 0.999:
                o.Placement = pl = FreeCAD.Placement()
            back = pl.inverse()

            def f(p):
                q = back.multVec(V(p[0], p[1], pl.Base.z))
                return (q.x, q.y)
            draw(o, [Loop([], pieces).moved(f).pieces])
        for o in new:
            if not any(i.startswith("MCAD_KEEPOUT") for i in self.keep):
                self.notes.append("The keep-out \"%s\" is not on the board. Its sketch stays here under the name \"%s\"." % (M.parse_keepout_name(o.Label)[0], NOT_TAKEN + o.Label.split(":", 1)[1].strip()))
                o.Label = NOT_TAKEN + o.Label.split(":", 1)[1].strip()

    def keepout_like(self, o, it, pieces):
        loops = [l for l in self.flat_loops(o) if l.closed]
        name, kind = M.parse_keepout_name(o.Label)
        return bool(loops) and name == it["name"] and (same_loop(pieces, loops[0].pieces, 0.05) or I.same_poly([list(p) for p in loops[0].pts], [list(M.cad_xy(p)) for p in it["poly"]], 0.05))

    def build_parts(self, pcb, parts, built, thickness):
        want, have = {i["key"]: i for i in parts}, {}
        for o in self.ours("part"):
            k = key(o)
            if k in want and k not in have:
                have[k] = o
            elif k not in have:         # gone from the board (a copy the person made stays theirs)
                self.remove([o])
        for k, it in want.items():
            o = have.get(k)
            if o is None:
                if k in self.keep:
                    continue
                o = self.add(pcb, "Part::Feature", "JunctionPart", it["name"], "part", k)
                o.Shape = part_shape(it)
                if gui():
                    o.ViewObject.ShapeColor = (0.25, 0.25, 0.27)
            else:
                if o.Label == (built.get(k) or {}).get("name") and o.Label != it["name"]:
                    o.Label = it["name"]
                if not same_prism(o, it):
                    at = o.Placement
                    o.Shape = part_shape(it)
                    o.Placement = at
            if k in self.keep:
                continue
            org, x, y, z = M.placement(it, thickness)
            m = FreeCAD.Placement(FreeCAD.Matrix(x[0], y[0], z[0], org[0],
                                                 x[1], y[1], z[1], org[1],
                                                 x[2], y[2], z[2], org[2],
                                                 0, 0, 0, 1))
            now = self.place(o)
            if (now.Base - m.Base).Length > 1e-6 or not now.Rotation.isSame(m.Rotation, 1e-9):
                o.Placement = m


# ---------------------------------------------------------------- the GUI

def _qt():
    try:
        from PySide import QtCore, QtGui
        QtWidgets = QtGui
        if not hasattr(QtGui, "QDialog"):
            from PySide import QtWidgets
    except ImportError:
        from PySide2 import QtCore, QtWidgets
    return QtCore, QtWidgets


class Cancelled(Exception):
    """The person pressed Cancel: there is nothing to say."""


def main_window():
    import FreeCADGui
    return FreeCADGui.getMainWindow()


def show(dlg):
    """Run a dialog; True when it was accepted."""
    return bool((getattr(dlg, "exec", None) or dlg.exec_)())


def message(text, warn=False):
    QtCore, Qw = _qt()
    (Qw.QMessageBox.warning if warn else Qw.QMessageBox.information)(main_window(), "Junction", text)


def ask(text, yes="Yes", no="No"):
    QtCore, Qw = _qt()
    box = Qw.QMessageBox(Qw.QMessageBox.Question, "Junction", text, Qw.QMessageBox.NoButton, main_window())
    b = box.addButton(yes, Qw.QMessageBox.AcceptRole)
    box.addButton(no, Qw.QMessageBox.RejectRole)
    box.setDefaultButton(b)
    show(box)
    return box.clickedButton() is b or box.clickedButton() == b


def words(e):
    """An error in words the person can do something with."""
    t = str(e)
    if isinstance(e, C.JunctionError):
        view = re.match(r'This person can only view "(.*?)"', t)
        if view:
            return "You can only view \"%s\". To exchange its board with FreeCAD you need the editor role: ask the project's owner." % view.group(1)
        if "could not be reached" in t or "broke off" in t:
            return "Junction could not be reached. Check the internet connection, and the server in Junction Settings.\n\n%s" % t
        return t
    return "Something went wrong: %s\n\nThe details are in the Report view (View > Panels > Report view)." % t


def report(e):
    if isinstance(e, Cancelled):
        return
    FreeCAD.Console.PrintError("Junction: %s\n" % traceback.format_exc())
    message(words(e), warn=True)


def when(iso):
    """A time from Junction as the person reads it (local time)."""
    try:
        t = time.localtime(calendar.timegm(time.strptime(iso[:19], "%Y-%m-%dT%H:%M:%S")))
        day = time.strftime("%Y-%m-%d", t)
        return "today at " + time.strftime("%H:%M", t) if day == time.strftime("%Y-%m-%d") else time.strftime("%d %b %Y at %H:%M", t).lstrip("0")
    except (ValueError, TypeError, OverflowError):
        return iso or ""


# -- waiting without a frozen window

def background(work, text):
    """Run work() on a thread and return what it returns.  When it takes more than a moment, a small window says what
    FreeCAD waits for, with Cancel (the work then ends unheard)."""
    QtCore, Qw = _qt()
    box = {}

    def run():
        try:
            box["value"] = work()
        except BaseException as e:
            box["error"] = e
    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(0.4)
    if t.is_alive():
        d = Qw.QDialog(main_window())
        d.setWindowTitle("Junction")
        d.setModal(True)
        lay = Qw.QVBoxLayout(d)
        lay.addWidget(Qw.QLabel(text))
        bar = Qw.QProgressBar()
        bar.setRange(0, 0)
        bar.setTextVisible(False)
        lay.addWidget(bar)
        bb = Qw.QDialogButtonBox(Qw.QDialogButtonBox.Cancel)
        bb.rejected.connect(d.reject)
        lay.addWidget(bb)
        d.setMinimumWidth(320)
        stop = []
        d.rejected.connect(lambda: stop.append(1))
        d.show()
        try:
            while t.is_alive() and not stop:
                Qw.QApplication.processEvents(QtCore.QEventLoop.AllEvents, 50)
                t.join(0.02)
        finally:
            d.hide()
            d.deleteLater()
        if t.is_alive():
            raise Cancelled()
    if "error" in box:
        raise box["error"]
    return box["value"]


class Client(C.Client):
    """Junction's tools, called on a thread so that FreeCAD stays alive; remembers the last answer to each action."""

    text = "Talking to Junction..."

    def __init__(self, *a, **k):
        super(Client, self).__init__(*a, **k)
        self.last = {}

    def call(self, tool, **args):
        plain = C.Client(self.server, self.token)
        return background(lambda: plain.call(tool, **args), self.text)

    def mcad(self, project, action, **args):
        r = super(Client, self).mcad(project, action, **args)
        self.last[action] = r
        return r


# -- signing in

_signing_in = []


def sign_in(server):
    """The browser asks, a small window here waits for the answer.  Returns the login; Cancelled when the person gives up."""
    QtCore, Qw = _qt()
    if _signing_in:
        _signing_in[0].raise_()
        _signing_in[0].activateWindow()
        raise Cancelled()
    d = Qw.QDialog(main_window())
    d.setWindowTitle("Sign In to Junction")
    d.setModal(True)
    lay = Qw.QVBoxLayout(d)
    text = Qw.QLabel("Junction's sign-in page is open in your browser.\nPress Allow there: FreeCAD then signs in by itself.")
    lay.addWidget(text)
    address = Qw.QLineEdit()
    address.setReadOnly(True)
    address.setToolTip("The address of the sign-in page, for another browser on this computer")
    lay.addWidget(address)
    bb = Qw.QDialogButtonBox(Qw.QDialogButtonBox.Cancel)
    again = bb.addButton("Open the Page Again", Qw.QDialogButtonBox.ActionRole)
    lay.addWidget(bb)
    d.setMinimumWidth(460)
    stop = []

    def open_page(url=None):
        if url:
            address.setText(url + "&app=FreeCAD")
            address.setCursorPosition(0)
        if not webbrowser.open(address.text()):
            text.setText("Your browser could not be opened.\nOpen this address in it yourself, and press Allow there:")

    def pump():
        Qw.QApplication.processEvents()
        if stop:
            raise Cancelled()
    again.clicked.connect(lambda *_: open_page())
    bb.rejected.connect(d.reject)
    d.rejected.connect(lambda: stop.append(1))
    _signing_in.append(d)
    d.show()
    try:
        return C.login(server, open_browser=open_page, pump=pump)
    finally:
        del _signing_in[:]
        d.hide()
        d.deleteLater()


def signed_out(e):
    return isinstance(e, getattr(C, "SignedOut", ())) or isinstance(e, C.JunctionError) and ("sign in again" in str(e) or "Sign in to Junction first" in str(e))


def client(again=False):
    s = C.settings()
    if again:
        C.logout(s["server"])
    if again or not s["signed_in"]:
        if not ask(("Your sign-in to Junction has ended. Sign in again?" if again else "Sign in to Junction (%s)?" % s["server"].split("//")[-1]) + "\nYour browser opens to confirm.", "Sign In", "Cancel"):
            raise Cancelled()
        sign_in(s["server"])
    return Client()


def with_client(work):
    """work(client), signed in; once more after signing in again when Junction no longer knows the sign-in."""
    try:
        return work(client())
    except C.JunctionError as e:
        if not signed_out(e):
            raise
    return work(client(again=True))


def leave_edit():
    """A sketch that is open for editing is closed first: a pull may change it, a push reads it."""
    try:
        import FreeCADGui
        if FreeCADGui.ActiveDocument and FreeCADGui.ActiveDocument.getInEdit():
            FreeCADGui.ActiveDocument.resetEdit()
    except Exception:
        pass


def described(d):
    """A diff's changes as [(key, words)]."""
    rows = [(c["now"]["key"], I.describe({"kind": "changed", "item": c["now"], "was": c["was"]})) for c in d["changed"]]
    rows += [(i["key"], I.describe({"kind": "added", "item": i})) for i in d["added"]]
    return rows + [(i["key"], I.describe({"kind": "removed", "was": i})) for i in d["removed"]]


def some(lines, n=8):
    """A list for a message box, cut when it is long."""
    return "\n".join("  - " + t for t in lines[:n]) + ("\n  and %d more" % (len(lines) - n) if len(lines) > n else "")


def count_of(items):
    n = {}
    for i in items:
        n[i["kind"]] = n.get(i["kind"], 0) + 1
    words_ = [plural(n[k], w) for k, w in (("component", "part"), ("hole", "hole"), ("cutout", "cutout"), ("keepout", "keep-out")) if n.get(k)]
    return ", ".join(words_) or "an empty board"


def like(i, items):
    """An item of this kind and place is among these (Junction gives a new one a key of its own)."""
    if i["kind"] == "hole":
        return any(b["kind"] == "hole" and dist((b["x"], b["y"]), (i["x"], i["y"])) < 0.01 for b in items)
    return any(b["kind"] == i["kind"] and I.same_poly(b.get("poly"), i.get("poly"), 0.05) for b in items)


def own_waits(j, st, inbox):
    """The changes waiting for review in Junction are the ones this document sent last."""
    S._settle(j, st, inbox, SYSTEM)       # when the answer to a push was lost: whether it arrived
    return bool(inbox and S._mine(j, st, inbox, SYSTEM))


def answered(sent, was, base, answer):
    """What Junction made of the changes sent last: (taken, [words of the ones not taken]), sent, was and base being
    the items as sent, as agreed before, and as agreed now."""
    new = {i["key"]: i for i in base}
    d = I.diff_items(was, sent)
    why = {}
    for a in (answer or {}).get("decided") or []:
        if not a.get("accepted"):
            why[(a.get("key"), a.get("name"))] = why[(None, a.get("name"))] = a.get("comment")
    taken, no = 0, []
    for k, text in described(d):
        c = next((c["now"] for c in d["changed"] if c["now"]["key"] == k), None)
        a = next((i for i in d["added"] if i["key"] == k), None)
        ok = k in new and not I.item_diff(c, new[k]) if c else like(a, base) if a else k not in new
        if ok:
            taken += 1
        else:
            it = c or a or next(i for i in d["removed"] if i["key"] == k)
            reason = why.get((k, it["name"])) or why.get((None, it["name"]))
            no.append(text + (" (\"%s\")" % reason if reason and reason != "Rejected in ECAD" else ""))
    return taken, no


class PullDialog(object):
    def __init__(self, j, doc):
        QtCore, Qw = _qt()
        self.j, self.doc = j, doc
        self.projects = j.projects()
        if not self.projects:
            raise C.JunctionError("You have no Junction projects yet. Make one in Junction, then pull its board here.")
        self.cad = FreeCadCad(doc) if doc else None
        self.state = (self.cad.load_state() if doc else None) or {}
        linked = self.state.get("project")
        d = self.dlg = Qw.QDialog(main_window())
        d.setWindowTitle("Pull from Junction")
        lay = Qw.QVBoxLayout(d)
        row = Qw.QHBoxLayout()
        row.addWidget(Qw.QLabel("Project"))
        self.combo = Qw.QComboBox()
        for p in self.projects:
            self.combo.addItem(p["name"], p["id"])
        idx = next((n for n, p in enumerate(self.projects) if p["id"] == linked), 0)
        self.combo.setCurrentIndex(idx)
        row.addWidget(self.combo, 1)
        self.board_word = Qw.QLabel("Board")
        self.board = Qw.QComboBox()
        row.addWidget(self.board_word)
        row.addWidget(self.board, 1)
        lay.addLayout(row)
        self.info = Qw.QLabel()
        self.info.setWordWrap(True)
        self.info.setMinimumWidth(560)
        lay.addWidget(self.info)
        self.table = Qw.QTableWidget(0, 3)
        self.table.setHorizontalHeaderLabels(["Take", "Item", "Change on the board"])
        self.table.horizontalHeader().setStretchLastSection(True)
        self.table.verticalHeader().setVisible(False)
        self.table.setSelectionMode(Qw.QAbstractItemView.NoSelection)
        self.table.setMinimumHeight(180)
        lay.addWidget(self.table, 1)
        self.mine = Qw.QGroupBox("Changed here, not in Junction yet")
        ml = Qw.QVBoxLayout(self.mine)
        self.mine_text = Qw.QLabel()
        self.mine_text.setWordWrap(True)
        ml.addWidget(self.mine_text)
        self.keep = Qw.QRadioButton("Keep these as they are here")
        self.drop = Qw.QRadioButton("Replace them with the board")
        self.keep.setChecked(True)
        ml.addWidget(self.keep)
        ml.addWidget(self.drop)
        lay.addWidget(self.mine)
        bb = Qw.QDialogButtonBox(Qw.QDialogButtonBox.Ok | Qw.QDialogButtonBox.Cancel)
        self.ok = bb.button(Qw.QDialogButtonBox.Ok)
        self.ok.setText("Pull")
        bb.accepted.connect(d.accept)
        bb.rejected.connect(d.reject)
        lay.addWidget(bb)
        self.rows, self.changed, self.status = [], [], {}
        self.failed = None
        self.board.currentIndexChanged.connect(lambda *_: self.refresh(False))
        self.combo.currentIndexChanged.connect(lambda *_: self.refresh())
        self.refresh()
        if self.failed:
            raise self.failed

    def pid(self):
        return self.combo.itemData(self.combo.currentIndex())

    def path(self):
        """The board's path when the project has several, else None: the one it has."""
        return self.board.itemData(self.board.currentIndex()) if self.board.count() > 1 else None

    def mcad(self, action, **args):
        if self.path():
            args["document"] = self.path()
        return self.j.mcad(self.pid(), action, **args)

    def boards(self):
        """Fill the list of boards; it shows only for a project with more than one."""
        paths = self.j.boards(self.pid())
        self.board.blockSignals(True)
        self.board.clear()
        for p in paths:
            self.board.addItem(p.rsplit("/", 1)[-1][:-len(".kicad_pcb")], p)
            self.board.setItemData(self.board.count() - 1, p, 3)       # the whole path as the tip
        here = [n for n, p in enumerate(paths) if self.state.get("project") == self.pid() and p == self.state.get("path")]
        self.board.setCurrentIndex(here[0] if here else 0)
        self.board.blockSignals(False)
        for w in (self.board, self.board_word):
            w.setVisible(len(paths) > 1)

    def is_linked(self):
        """The board picked is the one this document holds (known by its id, which a new name does not change)."""
        board, mine = (self.status or {}).get("board") or {}, self.state.get("document")
        return self.state.get("project") == self.pid() and (not board or not mine or mine in (board.get("id"), board.get("path")))

    def refresh(self, project=True):
        """What this project's board and this document have for each other."""
        QtCore, Qw = _qt()
        self.rows, self.changed, self.status = [], [], None
        self.table.setRowCount(0)
        self.table.hide()
        self.mine.hide()
        self.ok.setEnabled(False)
        try:
            if project:
                self.boards()
            if not self.board.count():
                raise C.JunctionError("%s has no board %s." % (self.combo.currentText(), "any more" if self.state.get("project") == self.pid() else "yet. Draw one in Junction, then pull it here"))
            s = self.status = self.mcad("status")
            linked = self.is_linked()
            lines, rows = self.facts(s, linked)
        except Cancelled:
            self.info.setText("Stopped. Pick the project again to look once more.")
            return
        except C.JunctionError as e:
            if signed_out(e):           # with_client signs in again and opens this window once more
                self.failed = e
                self.dlg.reject()
            self.info.setText(words(e))
            self.dlg.adjustSize()
            return
        self.info.setText("\n".join(lines))
        self.table.setRowCount(len(rows))
        for n, (change, kind, name, what) in enumerate(rows):
            cb = Qw.QTableWidgetItem()
            cb.setFlags(QtCore.Qt.ItemIsUserCheckable | QtCore.Qt.ItemIsEnabled)
            cb.setCheckState(QtCore.Qt.Checked)
            self.table.setItem(n, 0, cb)
            for col, t in ((1, I.KIND_WORD.get(kind, kind) + ("" if kind == "board" else " " + name)), (2, what)):
                item = Qw.QTableWidgetItem(t)
                item.setFlags(QtCore.Qt.ItemIsEnabled)
                item.setToolTip(t)
                self.table.setItem(n, col, item)
            self.rows.append((change, kind, name, cb))
        self.table.resizeColumnToContents(0)
        self.table.resizeColumnToContents(1)
        self.table.setVisible(bool(rows))
        if self.changed:
            self.mine_text.setText(some([t for _, t in self.changed], 5))
            self.mine.show()
        self.ok.setEnabled(True)
        self.dlg.adjustSize()

    def facts(self, s, linked):
        base, inbox, since = s.get("baseline"), s.get("inbox"), s.get("since_baseline") or {}
        rows = [("changed", c["kind"], c["name"], ", ".join(c.get("what") or [])) for c in since.get("changed") or []]
        rows += [("added", c["kind"], c["name"], "new") for c in since.get("added") or []]
        rows += [("removed", c["kind"], c["name"], "removed") for c in since.get("removed") or []]
        lines = []
        if self.state.get("project") and not linked:
            lines.append("This document holds %s. A pull replaces it with %s." % (self.held(), self.picked()))
        if not base:
            lines.append("Pull brings the whole board: outline, cutouts, holes, parts and keep-outs." if s.get("board_items", 1) else "This board is still empty.")
        elif rows:
            lines.append("%s on the board since it was last agreed (%s). Untick what you do not want: Junction is told." % (plural(len(rows), "change"), when(base.get("agreed"))))
        elif linked:
            lines.append("Nothing has changed on the board since it was last agreed (%s)." % when(base.get("agreed")))
        else:
            lines.append("Pull brings the board as it was last agreed (%s)." % when(base.get("agreed")))
        self.waiting = linked and own_waits(self.j, self.state, inbox)
        ours = linked and self.state.get("pushed")
        others = self.others(self.agreed_now()) if linked and base and base.get("agreed") != self.state.get("agreed") else []
        if others:
            lines.append("Agreed since this document was last pulled, from another document or CAD program:\n" + some(others, 5))
        if self.waiting:
            lines.append("%s you sent %s wait%s for review in Junction." % (plural(inbox.get("changes") or 0, "change"), when(self.state["pushed"]), "s" if inbox.get("changes") == 1 else ""))
        elif inbox:
            lines.append("%s from %s wait%s for review in Junction." % (plural(inbox.get("changes") or 0, "change"), " ".join(x for x in (inbox.get("from"), "(%s)" % inbox["by"] if inbox.get("by") else "") if x), "s" if inbox.get("changes") == 1 else ""))
        elif ours:
            lines.append("Junction has answered the changes you sent %s: pull to see the answer." % when(self.state["pushed"]))
        if linked and self.cad:
            st, _, d = S.local_changes(self.cad, since_push=not self.waiting)
            self.changed = described(d)
        return lines, rows

    def agreed_now(self):
        return I.read_idx(self.mcad("get_baseline", inline=True)["idx"])["items"]

    def others(self, base):
        """The agreed board's changes since this document was last pulled that did not come from here, in words."""
        sent = {i["key"]: i for i in self.state.get("pushed_items") or []}
        gone = set(i["key"] for i in self.state.get("synced") or []) - set(sent) if sent else set()
        out = []
        for k, t in described(I.diff_items(self.state.get("synced") or [], base)):
            it = next((i for i in base if i["key"] == k), None)
            if not (k in gone if it is None else k in sent and not I.item_diff(sent[k], it)) and not (sent and it and like(it, sent.values())):
                out.append(t)
        return out

    def name_of(self, pid):
        return next((p["name"] for p in self.projects if p["id"] == pid), "another project")

    def held(self):
        """The board this document holds, in words."""
        path = self.state.get("path")
        return "the board %s of %s" % (path.rsplit("/", 1)[-1][:-len(".kicad_pcb")], self.name_of(self.state["project"])) if path else "the board of %s" % self.name_of(self.state["project"])

    def picked(self):
        return "the board %s of %s" % (self.board.currentText(), self.combo.currentText()) if self.path() else "the board of %s" % self.combo.currentText()

    def run(self):
        QtCore, Qw = _qt()
        if not show(self.dlg):
            if self.failed:
                raise self.failed
            return
        pid, st = self.pid(), self.state
        doc = self.doc
        if st.get("project") and not self.is_linked():
            box = Qw.QMessageBox(Qw.QMessageBox.Question, "Junction", "This document already holds %s." % self.held(), Qw.QMessageBox.NoButton, main_window())
            new = box.addButton("Pull into a New Document", Qw.QMessageBox.AcceptRole)
            over = box.addButton("Replace the Board", Qw.QMessageBox.DestructiveRole)
            box.addButton(Qw.QMessageBox.Cancel)
            box.setDefaultButton(new)
            show(box)
            if box.clickedButton() == new:
                doc = None
            elif box.clickedButton() != over:
                return
        fresh = doc is None
        if fresh:
            doc = FreeCAD.newDocument("Board")
            doc.Label = self.board.currentText() if self.path() else self.combo.currentText()
        cad = FreeCadCad(doc)
        picks = {}
        for change, kind, name, cb in self.rows:
            picks.setdefault((change, kind, name), []).append(cb.checkState() == QtCore.Qt.Checked)

        def choose(rows):
            out = []
            for r in rows:
                it = r.get("item") or r.get("was") or {}
                q = picks.get((r["kind"], it.get("kind"), it.get("name")))
                out.append(q.pop(0) if q else True)
            return out
        same = self.is_linked() and not fresh
        cad.waiting = same and self.waiting
        if same and self.changed and self.keep.isChecked():
            cad.keep = set(k for k, _ in self.changed)
        leave_edit()
        first = cad.pcb() is None
        Qw.QApplication.setOverrideCursor(QtCore.Qt.BusyCursor)
        try:
            cad.path = self.path()
            r = S.pull(self.j, cad, pid, choose=choose, confirm=lambda text: True, system=SYSTEM, document=None if same else self.path())
        except BaseException:
            cad.end(undo=True)
            if fresh and not cad.pcb():
                FreeCAD.closeDocument(doc.Name)
            raise
        finally:
            Qw.QApplication.restoreOverrideCursor()
        if r.get("cancelled"):
            return
        if first:
            try:
                import FreeCADGui
                FreeCADGui.activeDocument().activeView().viewIsometric()
                FreeCADGui.SendMsgToActiveView("ViewFit")
            except Exception:
                pass
        message(self.outcome(cad, r, st if same else {}))

    def outcome(self, cad, r, st):
        items = (cad.load_state() or {}).get("synced") or []
        out = ["Pulled the board: %s." % count_of(items)]
        if not any(i["kind"] == "board" for i in items):
            out.append("The board has no closed outline in Junction yet, so only what is on it is here.")
        base = self.j.last.get("get_baseline")
        if st.get("pushed") and not self.waiting and base:
            answer = (self.status or {}).get("answer") or {}
            if answer.get("sent") != st.get("pushed_id"):      # the review of other changes than ours
                answer = {}
            taken, no = answered(st.get("pushed_items") or [], st.get("synced") or [], I.read_idx(base["idx"])["items"], answer)
            if taken or no:
                out.append("Junction took %s you sent.%s" % ("the %s" % plural(taken, "change") if not no and taken > 1 else "the change" if not no else "%d of the %s" % (taken, plural(taken + len(no), "change")) if taken else "none of the %s" % plural(len(no), "change") if len(no) > 1 else "no", "\nNot taken, back as on the board:\n" + some(no) if no else ""))
        came = (self.others(I.read_idx(base["idx"])["items"]) if st and base else []) + r["took"]
        if came and st:
            out.append("From the board:\n" + some(came))
        if r["rejected"]:
            out.append("Not taken here (Junction was told):\n" + some(r["rejected"]))
        if cad.keep:
            out.append("%s not in Junction yet stay%s as here." % (plural(len(cad.keep), "change"), "s" if len(cad.keep) == 1 else ""))
        return "\n\n".join(out + ([r["note"]] if r.get("note") else []) + cad.notes)


class Pull(object):
    def GetResources(self):
        return {"Pixmap": icon("junction-pull"), "MenuText": "Pull from Junction", "ToolTip": "Bring the Junction board into this document, or update it with the board's changes."}

    def IsActive(self):
        return True

    def Activated(self):
        try:
            with_client(lambda j: PullDialog(j, FreeCAD.ActiveDocument).run())
        except Exception as e:
            report(e)


class PushDialog(object):
    def __init__(self, j, cad, st, d):
        QtCore, Qw = _qt()
        rows = described(d)
        self.dlg = dlg = Qw.QDialog(main_window())
        dlg.setWindowTitle("Push to Junction")
        dlg.resize(600, 380)
        lay = Qw.QVBoxLayout(dlg)
        lay.addWidget(self.wrapped("%s since the last pull. Untick what you do not want to send." % plural(len(rows), "change")))
        self.list = Qw.QListWidget()
        for k, t in rows:
            it = Qw.QListWidgetItem(t)
            it.setFlags(QtCore.Qt.ItemIsUserCheckable | QtCore.Qt.ItemIsEnabled)
            it.setCheckState(QtCore.Qt.Checked)
            it.setToolTip(t)
            it.setData(QtCore.Qt.UserRole, k)
            self.list.addItem(it)
        lay.addWidget(self.list, 1)
        status = j.mcad(st["project"], "status", document=st.get("document"))
        inbox = status.get("inbox")
        if own_waits(j, st, inbox):
            lay.addWidget(self.wrapped("The changes you sent %s still wait for review. Sending again replaces them." % when(st["pushed"])))
        elif inbox:
            lay.addWidget(self.wrapped("%s from %s wait for review in Junction. Sending yours replaces them: ask first." % (plural(inbox.get("changes") or 0, "change"), " ".join(x for x in (inbox.get("from"), "(%s)" % inbox["by"] if inbox.get("by") else "") if x))))
        elif st.get("pushed"):
            lay.addWidget(self.wrapped("Junction has answered the changes you sent %s. Pull first to see the answer: what was turned down is in this list again." % when(st["pushed"])))
        for t in cad.notes:
            lay.addWidget(self.wrapped(t))
        self.now = Qw.QCheckBox("Take them in Junction now, without a review (needs edit rights in the project)")
        lay.addWidget(self.now)
        bb = Qw.QDialogButtonBox(Qw.QDialogButtonBox.Ok | Qw.QDialogButtonBox.Cancel)
        self.ok = bb.button(Qw.QDialogButtonBox.Ok)
        self.ok.setText("Push")
        bb.accepted.connect(dlg.accept)
        bb.rejected.connect(dlg.reject)
        lay.addWidget(bb)
        self.list.itemChanged.connect(lambda *_: self.ok.setEnabled(bool(self.ticked())))

    @staticmethod
    def wrapped(text):
        QtCore, Qw = _qt()
        w = Qw.QLabel(text)
        w.setWordWrap(True)
        return w

    def ticked(self):
        QtCore, Qw = _qt()
        rows = [self.list.item(i) for i in range(self.list.count())]
        return set(r.data(QtCore.Qt.UserRole) for r in rows if r.checkState() == QtCore.Qt.Checked)


class Push(object):
    def GetResources(self):
        return {"Pixmap": icon("junction-push"), "MenuText": "Push to Junction", "ToolTip": "Send what changed here to Junction as a proposal: parts moved or turned, outline, holes, keep-outs."}

    def IsActive(self):
        return FreeCAD.ActiveDocument is not None

    def Activated(self):
        try:
            doc = FreeCAD.ActiveDocument
            leave_edit()
            doc.recompute()
            cad = FreeCadCad(doc)
            if not (cad.load_state() or {}).get("project"):
                message("Pull a board from Junction first: a push sends what changed since the last pull.")
                return
            with_client(lambda j: self.run(j, cad))
        except Exception as e:
            report(e)

    def run(self, j, cad):
        QtCore, Qw = _qt()
        st, now, d = S.local_changes(cad)
        if not described(d):
            message("\n\n".join(["Nothing has changed here since the last pull."] + cad.notes))
            return
        dlg = PushDialog(j, cad, st, d)
        if not show(dlg.dlg):
            return
        take = dlg.now.isChecked()
        cad.only = dlg.ticked()
        j.text = "Sending to Junction..."
        try:
            # the window has said whose changes a push replaces
            r = S.push(j, cad, apply_now=take, system=SYSTEM, confirm=lambda text: True)
        finally:
            cad.only = None
        if r.get("cancelled"):
            return
        ps = r.get("proposals") or []
        cannot = ["%s: %s" % (p.get("change"), p.get("why_not")) for p in ps if not p.get("applicable")]
        if take:
            out = "Junction took %s." % (("the change" if len(ps) == 1 else "all %d changes" % len(ps)) if r.get("took") == len(ps) and ps else "%s of %s" % (r.get("took", 0), plural(len(ps), "change")))
            failed = (r.get("failed") or []) + cannot
        elif not ps:
            out, failed = "The board already has all of this: there was nothing to send.", []
        else:
            out = "Sent %s to Junction for review.\nSomeone in the project takes or turns down each one in File > Export > MCAD Exchange. Pull again after that to see the answer." % plural(len(ps), "change")
            failed = cannot
        if failed:
            out += "\n\n%s\n%s" % ("Junction could not take:" if take else "Junction will not be able to take:", some(failed))
        message(out)


class Settings(object):
    def GetResources(self):
        return {"Pixmap": icon("junction-settings"), "MenuText": "Junction Settings", "ToolTip": "The Junction server, and signing in or out."}

    def IsActive(self):
        return True

    def Activated(self):
        QtCore, Qw = _qt()
        try:
            s = C.settings()
            dlg = Qw.QDialog(main_window())
            dlg.setWindowTitle("Junction Settings")
            lay = Qw.QFormLayout(dlg)
            server = Qw.QLineEdit(s["server"])
            server.setMinimumWidth(320)
            lay.addRow("Server", server)
            who = Qw.QLabel()
            lay.addRow("Account", who)
            bb = Qw.QDialogButtonBox()
            in_ = bb.addButton("Sign In", Qw.QDialogButtonBox.ActionRole)
            out = bb.addButton("Sign Out", Qw.QDialogButtonBox.ActionRole)
            bb.addButton(Qw.QDialogButtonBox.Close)
            chosen = {}

            def account(*_):
                """Who is signed in at the server typed in."""
                t = self.address(server.text())
                login = self.login_at(t) if t else None
                who.setText("Signed in as %s" % login if login else "Not signed in" if t else "This is not a server address")
                in_.setText("Sign In Again" if login else "Sign In")
                in_.setEnabled(bool(t))
                out.setEnabled(bool(login))
            server.textChanged.connect(account)
            account()
            in_.clicked.connect(lambda *_: (chosen.setdefault("a", "in"), dlg.accept()))
            out.clicked.connect(lambda *_: (chosen.setdefault("a", "out"), dlg.accept()))
            bb.rejected.connect(dlg.reject)
            lay.addRow(bb)
            show(dlg)
            url = self.address(server.text())
            if not url:
                return
            if url != s["server"]:
                C.set_server(url)
            host = url.split("//")[-1]
            if chosen.get("a") == "out":
                C.logout(url)
                message("Signed out of %s." % host)
            elif chosen.get("a") == "in":
                login = sign_in(url)
                message("Signed in to %s as %s." % (host, login))
        except Exception as e:
            report(e)

    @staticmethod
    def address(text):
        """The server typed in as an address, or None when it cannot be one."""
        t = text.strip().rstrip("/") or C.DEFAULT_SERVER
        if "://" not in t:
            t = "https://" + t
        scheme, _, host = t.partition("://")
        return t if scheme in ("http", "https") and host and " " not in host and "." in host.split(":")[0] + ("." if host.split(":")[0] == "localhost" else "") else None

    @staticmethod
    def login_at(url):
        tok = (C._load().get("tokens") or {}).get(url) or {}
        return tok.get("login") if tok.get("token") and tok.get("expires", 0) > time.time() else None


COMMANDS = ["Junction_Pull", "Junction_Push", "Junction_Settings"]


def register():
    import FreeCADGui
    FreeCADGui.addCommand("Junction_Pull", Pull())
    FreeCADGui.addCommand("Junction_Push", Push())
    FreeCADGui.addCommand("Junction_Settings", Settings())
