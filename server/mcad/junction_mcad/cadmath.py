"""How the add-ins lay the board out in a CAD model, and read it back, in plain numbers (mm).

CAD frame: X right, Y up, Z up; the board's Y (down, as in the .kicad_pcb) is turned round, so a board point
(x, y) sits at (x, -y).  The board is the slab z = 0 .. thickness.  A top part stands on z = thickness; a bottom part
hangs from z = 0, turned over (half a turn about its own X axis), so a part's Z axis tells its side.

A part's outline is drawn in its own frame so that, once placed, it covers on the board what the footprint covers:
top parts draw (u, -v) of the footprint's (u, v); bottom parts, which the half turn mirrors back, draw (u, v).
"""

import math

from . import idx as I
from .idx import same_shape, segments  # noqa: F401  (an outline as lines, arcs and circles: see there)


def cad_xy(p):
    return (p[0], -p[1])


def board_xy(p):
    return [I.r4(p[0]), I.r4(-p[1])]


def placement(item, thickness):
    """A part's place as (origin, x_axis, y_axis, z_axis), all in mm, for the CAD tool's transformation."""
    a = math.radians(item.get("rot") or 0)
    c, s = math.cos(a), math.sin(a)
    if item.get("side") == "bottom":
        return (item["x"], -item["y"], 0.0), (c, s, 0.0), (s, -c, 0.0), (0.0, 0.0, -1.0)
    return (item["x"], -item["y"], thickness), (c, s, 0.0), (-s, c, 0.0), (0.0, 0.0, 1.0)


def from_placement(origin, x_axis, z_axis):
    """A part's x, y, rot and side from its CAD placement (mm)."""
    rot = math.degrees(math.atan2(x_axis[1], x_axis[0]))
    return {"x": I.r4(origin[0]), "y": I.r4(-origin[1]), "rot": I.r4(I.norm180(rot)), "side": "bottom" if z_axis[2] < 0 else "top"}


def part_outline(item):
    """The outline to draw in the part's own CAD frame (see the module note)."""
    poly = item.get("poly") or [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]
    if item.get("side") == "bottom":
        return [(p[0], p[1]) for p in poly]
    return [(p[0], -p[1]) for p in poly]


def part_height(item):
    h = item.get("height") or 0
    return h if h > 0.01 else 0.1


def chain(strokes, tol=1e-4):
    """Points along a closed loop from the strokes of its curves, each turned round as needed to follow on."""
    out = []
    for pts in strokes:
        pts = [tuple(p) for p in pts]
        if not pts:
            continue
        if out:
            last = out[-1]
            if math.hypot(pts[-1][0] - last[0], pts[-1][1] - last[1]) < math.hypot(pts[0][0] - last[0], pts[0][1] - last[1]):
                pts.reverse()
        elif len(strokes) > 1:
            nxt = strokes[1]
            if nxt:
                d0 = min(math.hypot(pts[0][0] - q[0], pts[0][1] - q[1]) for q in (nxt[0], nxt[-1]))
                d1 = min(math.hypot(pts[-1][0] - q[0], pts[-1][1] - q[1]) for q in (nxt[0], nxt[-1]))
                if d0 < d1:
                    pts.reverse()
        for p in pts:
            if not out or math.hypot(p[0] - out[-1][0], p[1] - out[-1][1]) > tol:
                out.append(p)
    while len(out) > 1 and math.hypot(out[0][0] - out[-1][0], out[0][1] - out[-1][1]) <= tol:
        out.pop()
    return out


def circle_points(cx, cy, d):
    """A circle of the CAD model (CAD frame) as board points, fine enough to be found again as that circle."""
    n = max(48, int(math.ceil(2 * math.pi / (2 * math.acos(1 - min(1.0, 0.004 / d))))))
    return [[cx + d / 2 * math.cos(i * 2 * math.pi / n), -cy + d / 2 * math.sin(i * 2 * math.pi / n)] for i in range(n)]


def round_of(item):
    """(x, y, diameter) of a cutout or board outline that is one circle (board frame); None when it is not."""
    s = segments(item.get("poly") or [])
    return (s[0][1][0], s[0][1][1], 2 * s[0][2]) if len(s) == 1 and s[0][0] == "circle" else None


def loop_poly(loop):
    """A closed loop of the CAD model as an outline on the board: {"circle": (cx, cy, d)}, {"pts": [...]} or just points."""
    if isinstance(loop, dict):
        if loop.get("circle"):
            return I.simplify(I.ccw(circle_points(*loop["circle"])))
        loop = loop["pts"]
    return I.simplify(I.ccw([board_xy(p) for p in loop]))


def _was(poly, items, tol=0.05):
    """The agreed item with this outline, or None."""
    return next((i for i in items if same_shape(i["poly"], poly, tol)), None)


def _nearest(poly, items):
    """The agreed item this outline was before it moved or was reshaped: the nearest one it touches or is as large as."""
    def box(P):
        return min(p[0] for p in P), min(p[1] for p in P), max(p[0] for p in P), max(p[1] for p in P)
    a, c, best = box(poly), I.centroid(poly), None
    for i in items:
        b, q, size = box(i["poly"]), I.centroid(i["poly"]), abs(I.area(i["poly"]))
        touch = a[0] <= b[2] and b[0] <= a[2] and a[1] <= b[3] and b[1] <= a[3]
        d = math.hypot(q[0] - c[0], q[1] - c[1])
        if (touch or abs(abs(I.area(poly)) - size) <= 0.01 * size) and (best is None or d < best[0]):
            best = (d, i)
    return best[1] if best else None


def board_items(outline, inner, thickness, synced):
    """The board, its cutouts and its holes as items, from the CAD outline and the loops inside it (CAD frame, mm).

    outline: points, or {"circle": (cx, cy, d)} for a round board.
    inner: [{"circle": (cx, cy, d), "key": key or None}] or [{"pts": [...], "key": key or None}].
    Keys come from what the CAD tool kept on each loop, else from the agreed item at the same place (or with the same
    outline); a loop that is no agreed item gets a new MCAD_ key.  A circle is a hole, unless it is a round cutout of the
    board.  Whatever still looks like the agreed item comes back exactly as agreed, however its arcs were cut."""
    old = {i["key"]: i for i in synced}
    board = next((i for i in synced if i["kind"] == "board"), None)
    poly = loop_poly(outline)
    out = [{"key": board["key"] if board else "BOARD", "kind": "board", "name": "Board",
            "poly": board["poly"] if board and same_shape(board["poly"], poly) else poly, "thickness": I.r4(thickness)}]
    used = set()
    counts = {"HOLE": 0, "CUTOUT": 0}

    def new_key(word):
        while True:
            counts[word] += 1
            key = "MCAD_%s_%d" % (word, counts[word])
            if key not in old and key not in used:
                return key

    def free(kind):
        return [i for i in synced if i["kind"] == kind and i["key"] not in used]

    def hole(loop, was):
        cx, cy, d = loop["circle"]
        key = was["key"] if was else new_key("HOLE")
        if not was and loop.get("key") and loop["key"] not in used and loop["key"] not in old:
            key = loop["key"]
        used.add(key)
        h = {"key": key, "kind": "hole", "name": was["name"] if was else "MCAD hole %d" % counts["HOLE"],
             "x": I.r4(cx), "y": I.r4(-cy), "d": I.r4(d), "plated": bool(was and was.get("plated"))}
        if was and was.get("owner"):
            h["owner"] = was["owner"]
        out.append(h)

    def cutout(poly, was, exact=False):
        key = was["key"] if was else new_key("CUTOUT")
        used.add(key)
        c = {"key": key, "kind": "cutout", "name": was["name"] if was else "MCAD cutout %d" % counts["CUTOUT"], "poly": was["poly"] if exact else poly}
        if was and was.get("owner"):
            c["owner"] = was["owner"]
        out.append(c)

    def by_key(loop, kind):
        was = old.get(loop.get("key"))
        return was if was and was["kind"] == kind and was["key"] not in used else None

    def at(loop, i):
        cx, cy, d = loop["circle"]
        return math.hypot(i["x"] - cx, i["y"] + cy) < 0.01 and abs(i["d"] - d) < 0.01
    # first what is where it was (a copy of it carries the same key), then what the CAD tool knows by its key, then what
    # moved or was reshaped, then what is new
    circles, shapes = [l for l in inner if l.get("circle")], [(l, loop_poly(l)) for l in inner if not l.get("circle")]
    for test in (lambda l: next((i for i in [by_key(l, "hole")] if i and at(l, i)), None), lambda l: by_key(l, "hole"), lambda l: next((i for i in free("hole") if at(l, i)), None)):
        left = []
        for loop in circles:
            was = test(loop)
            if was:
                hole(loop, was)
            else:
                left.append(loop)
        circles = left
    rest = []
    for loop, poly in shapes + [(l, loop_poly(l)) for l in circles]:
        was = _was(poly, free("cutout"))
        if was:
            cutout(poly, was, exact=same_shape(was["poly"], poly))
        else:
            rest.append((loop, poly))
    later = []
    for loop, poly in rest:
        was = by_key(loop, "cutout")
        if was:
            cutout(poly, was)
        else:
            later.append((loop, poly))
    for loop, poly in later:
        if loop.get("circle"):
            # a round cutout that moved or changed its size, else a hole made here
            was = _nearest(poly, [i for i in free("cutout") if round_of(i)])
            if was:
                cutout(poly, was)
            else:
                hole(loop, None)
        else:
            cutout(poly, _nearest(poly, free("cutout")))
    return out


KEEPOUT_WORDS = {"component": "component", "components": "component", "place": "component", "placement": "component",
                 "route": "route", "routing": "route", "track": "route", "tracks": "route", "via": "via", "vias": "via", "other": "other"}


def keepout_name(item):
    return "Keep-out: %s [%s]" % (item["name"], item.get("keepout") or "other")


def parse_keepout_name(label):
    """("Name", kind) from a sketch called "Keep-out: Name [route]"; None when it is not a keep-out sketch."""
    t = (label or "").strip()
    low = t.lower()
    for pre in ("keep-out:", "keepout:", "keep out:"):
        if low.startswith(pre):
            t = t[len(pre):].strip()
            break
    else:
        return None
    kind = "component"
    if t.endswith("]") and "[" in t:
        word = t[t.rindex("[") + 1:-1].strip().lower()
        kind = KEEPOUT_WORDS.get(word, "other")
        t = t[:t.rindex("[")].strip()
    return (t or "Keep-out", kind)


def keepout_item(label, pts, key, synced, thickness, used=()):
    """A keep-out item from a CAD sketch: its label, its outline (CAD points, or {"circle": (cx, cy, d)}) and the key the
    CAD tool kept on it.  A sketch without a key that is an agreed keep-out (the same outline and kind: one drawn here and
    taken in Junction since) is that one, unless its key is in used."""
    parsed = parse_keepout_name(label) or ("Keep-out", "component")
    poly = loop_poly(pts)
    was = next((i for i in synced if i["key"] == key), None) if key else None
    if not key:
        was = _was(poly, [i for i in synced if i["kind"] == "keepout" and i.get("keepout") == parsed[1] and i["key"] not in used])
        key = was["key"] if was else None
    it = {"key": key or "MCAD_KEEPOUT_" + "".join(ch for ch in parsed[0].upper() if ch.isalnum())[:24],
          "kind": "keepout", "name": parsed[0], "poly": was["poly"] if was and same_shape(was["poly"], poly) else poly, "keepout": parsed[1]}
    if was:
        it["z0"], it["z1"] = was.get("z0"), was.get("z1")
    else:
        it["z0"], it["z1"] = I.r4(-thickness - 25), 25.0
    return it
