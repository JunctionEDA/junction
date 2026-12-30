"""ProStep IDX (EDMD) reader and writer for the Junction MCAD add-ins.

A line-for-line port of the file parts of server/web/domains/pcb/tools/pcb-tools/mcad-idx.ts, so that a file
written here reads in Junction exactly like one Junction writes, and the other way round.

The model is the one Junction keeps: a list of items, each a dict with the same fields as the TypeScript IdxItem,
in board coordinates (mm, Y down, as the .kicad_pcb):

    key, kind ("board" | "cutout" | "component" | "hole" | "keepout"), name,
    poly        board, cutout, keepout: points on the board; component: its outline in its own frame
    x, y, rot, side ("top" | "bottom")       component and hole place
    height, heightGuess, pkg                 component
    d, plated, owner                         hole
    keepout ("component" | "route" | "via" | "other"), z0, z1     keep-out and its height band (board top = 0)
    thickness                                board

Only the Python standard library is used: Fusion 360 and FreeCAD both bring their own Python.
"""

import math
import re
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

KINDS = ("board", "cutout", "component", "hole", "keepout")
KIND_WORD = {"board": "Board outline", "cutout": "Cutout", "component": "Component", "hole": "Hole", "keepout": "Keep-out"}


# ---------------------------------------------------------------- small geometry

def jround(v):
    """Math.round of JavaScript: halves go up (Python's round takes them to the even side: 23812.5 is 1/16 inch)."""
    x = math.ceil(v)
    return x - 1 if x - 0.5 > v else x


def r4(v):
    x = jround(float(v) * 1e4) / 1e4
    return 0.0 if x == 0 else x


def rp(p):
    return [r4(p[0]), r4(p[1])]


def area(P):
    a = 0.0
    n = len(P)
    for i in range(n):
        p, q = P[i], P[(i + 1) % n]
        a += p[0] * q[1] - q[0] * p[1]
    return a / 2


def centroid(P):
    if not P:
        return [0.0, 0.0]
    return [sum(p[0] for p in P) / len(P), sum(p[1] for p in P) / len(P)]


def norm180(a):
    a = math.fmod(a, 360.0)
    if a > 180:
        a -= 360
    elif a <= -180:
        a += 360
    return a


def seg_d(p, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    l = dx * dx + dy * dy
    t = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) if l else 0.0
    return math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy)


def simplify(P0):
    """Drop repeated points, the closing point, edges shorter than 0.001 mm, and points on the straight line between the
    points kept beside them.  Measured from the last point kept, so a curve given as very many points keeps its shape."""
    P = []
    for p in P0:
        if not P or math.hypot(P[-1][0] - p[0], P[-1][1] - p[1]) > 1e-3:
            P.append(p)
    while len(P) > 1 and math.hypot(P[0][0] - P[-1][0], P[0][1] - P[-1][1]) <= 1e-3:
        P.pop()
    n = len(P)
    if n < 4:
        return [rp(p) for p in P]

    def off(a, b, c):
        cr = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        l = math.hypot(c[0] - a[0], c[1] - a[1]) or 1
        return abs(cr) / l > 1e-4
    first = next((i for i in range(n) if off(P[(i + n - 1) % n], P[i], P[(i + 1) % n])), 0)
    out = [rp(P[first])]
    last = first
    for i in range(first + 1, first + n):
        if i - last > 1000 or any(off(P[last % n], P[k % n], P[(i + 1) % n]) for k in range(last + 1, i + 1)):
            out.append(rp(P[i % n]))
            last = i
    return out if len(out) >= 3 else [rp(p) for p in P]


def ccw(P):
    """Y down: a negative area is clockwise on screen; outlines are kept counter-clockwise."""
    return list(reversed(P)) if area(P) < 0 else list(P)


def same_poly(A, B, tol=0.01):
    """Two outlines the same within tol mm, whatever point they start at and whichever way they run."""
    if not A or not B:
        return not A and not B
    if A == B:
        return True

    def along(P, Q):
        # every point of P near an edge of Q; the search goes on from the edge found last, as both run along the same line
        n, at = len(Q), 0
        for p in P:
            for k in range(n // 2 + 1):
                i = (at + k) % n
                if seg_d(p, Q[i], Q[(i + 1) % n]) <= tol:
                    at = i
                    break
                i = (at + n - k) % n
                if k and seg_d(p, Q[i], Q[(i + 1) % n]) <= tol:
                    at = i
                    break
            else:
                return False
        return True
    return along(A, B) and along(B, A)


def arc_from3(a, b, c):
    """The circle through three points: (cx, cy, r), or None when they are on one line."""
    ax, ay = a
    bx, by = b
    cx, cy = c
    d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by))
    if abs(d) < 1e-12:
        return None
    ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d
    uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d
    return ux, uy, math.hypot(ax - ux, ay - uy)


def arc_pts(c, s, e, m):
    r = math.hypot(s[0] - c[0], s[1] - c[1])
    a0 = math.atan2(s[1] - c[1], s[0] - c[0])
    a1 = math.atan2(e[1] - c[1], e[0] - c[0])
    am = math.atan2(m[1] - c[1], m[0] - c[0])

    def norm(a):
        return ((a % (2 * math.pi)) + 2 * math.pi) % (2 * math.pi)
    sweep = norm(a1 - a0)
    if norm(am - a0) > sweep:
        sweep -= 2 * math.pi
    n = max(2, int(math.ceil(abs(sweep) / (math.pi / 24))))
    return [[c[0] + r * math.cos(a0 + sweep * i / n), c[1] + r * math.sin(a0 + sweep * i / n)] for i in range(n + 1)]


def circle_pts(c, d, n=48):
    return [[c[0] + d / 2 * math.cos(i * 2 * math.pi / n), c[1] + d / 2 * math.sin(i * 2 * math.pi / n)] for i in range(n)]


# ---------------------------------------------------------------- arcs, found again from their chords
#
# Outlines travel as points: an arc of the board is there as short chords (0.0001 mm off the arc at most), a circle
# as 48 chords, a round courtyard as 24.  A CAD model wants the arc back: one round face instead of a hundred flat
# ones.  mcad-idx.ts has the same function, step for step, so both sides find the same arcs.

ROUNDING = 1e-4      # the points were rounded to this
MIN_CHORDS = 4       # fewer chords say too little to call them an arc


def _dist(a, b):
    dx, dy = a[0] - b[0], a[1] - b[1]
    return math.sqrt(dx * dx + dy * dy)


def segments(poly, tol=0.005):
    """A closed outline as lines, arcs and circles, in the outline's own direction:

    [("line", a, b) | ("arc", a, m, b) | ("circle", centre, radius)], m being a point in the middle of the arc.

    Four or more chords that turn by the same small angle, with their points on one circle (within tol), are an arc.
    A polygon stays a polygon: a hexagon turns by 60 degrees at each corner, a flattened arc by 7.5 at most (by 15 in
    a full circle of 24 points, and by up to 24 where the chords are less than 0.02 mm off the arc)."""
    P = []
    for p in poly:
        q = (float(p[0]), float(p[1]))
        if not P or _dist(P[-1], q) > 1e-6:
            P.append(q)
    while len(P) > 1 and _dist(P[0], P[-1]) <= 1e-6:
        P.pop()
    n = len(P)
    if n < 2:
        return []
    ln = [_dist(P[i], P[(i + 1) % n]) for i in range(n)]   # chord i runs from point i to point i + 1
    turn = []                                              # the sine of the turn at point i; 0 where no arc goes on
    for i in range(n):
        a, b, c = P[(i + n - 1) % n], P[i], P[(i + 1) % n]
        ux, uy, vx, vy = b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]
        la, lb = ln[(i + n - 1) % n], ln[i]
        s = (ux * vy - uy * vx) / (la * lb)
        flat = abs(s) * min(la, lb) < ROUNDING / 2
        turn.append(0.0 if flat or ux * vx + uy * vy <= 0 or abs(s) > 0.42 else s)

    def goes_on(i):
        """Chord i goes on from chord i - 1 as the next chord of the same arc would."""
        la, lb, t = ln[(i + n - 1) % n], ln[i % n], turn[i % n]
        return t != 0 and abs(la - lb) <= 0.03 * max(la, lb) + 3 * ROUNDING

    def alike(i):
        """The turns at points i - 1 and i are the same, as far as rounded points can tell."""
        s, t = turn[(i + n - 1) % n], turn[i % n]
        return s * t > 0 and abs(s - t) <= 0.25 * max(abs(s), abs(t)) + 6 * ROUNDING / ln[(i + n - 1) % n]

    def fit(a, b, near):
        """The circle that chords a .. b - 1 are cut from (centre x, centre y, radius), or None."""
        count = b - a if b - a == n else b - a + 1
        mx = my = 0.0
        for k in range(count):
            q = P[(a + k) % n]
            mx += q[0]
            my += q[1]
        mx /= count
        my /= count
        suu = svv = suv = su3 = sv3 = 0.0
        for k in range(count):
            q = P[(a + k) % n]
            u, v = q[0] - mx, q[1] - my
            w = u * u + v * v
            suu += u * u
            svv += v * v
            suv += u * v
            su3 += u * w
            sv3 += v * w
        det = suu * svv - suv * suv
        if det <= 1e-12 * (suu + svv) * (suu + svv):
            return None
        uc = (su3 * svv - sv3 * suv) / (2 * det)
        vc = (sv3 * suu - su3 * suv) / (2 * det)
        c = (mx + uc, my + vc)
        r = math.sqrt(uc * uc + vc * vc + (suu + svv) / count)
        for k in range(count):
            if abs(_dist(P[(a + k) % n], c) - r) > near:
                return None
        for k in range(a, b):
            x = ln[k % n] / r
            if not (x <= 0.135 or (x <= 0.42 and ln[k % n] * x / 8 <= 0.02) or (b - a == n and x <= 0.265)):
                return None
        for k in range(a if b - a == n else a + 1, b):
            la, lb = ln[(k + n - 1) % n], ln[k % n]
            want = (la + lb) / (2 * r)
            if abs(abs(turn[k % n]) - want) > 0.15 * want + 3 * ROUNDING / min(la, lb):
                return None
        return (c[0], c[1], r)

    # where the outline certainly does not go on as one arc; nowhere: a circle, or one smooth curve
    start = next((i for i in range(n) if not goes_on(i) or not alike(i)), None)
    if start is None:
        ring = fit(0, n, tol)
        if ring:
            return [("circle", (r4(ring[0]), r4(ring[1])), r4(ring[2]))]
        start = 0
    pieces = []                                            # [first chord, chord after the last, circle or None]
    i, end = start, start + n
    while i < end:
        j = i + 1
        while j < end and goes_on(j) and (j == i + 1 or alike(j)):
            j += 1
        ring = fit(i, j, tol) if j - i >= MIN_CHORDS else None
        if ring:
            pieces.append([i, j, ring])
        else:
            # not one arc: the longest exact arcs in it (two arcs that run into each other), the rest as it is
            a = i
            while a < j:
                b = a + 2 * MIN_CHORDS
                ring = fit(a, b, 3 * ROUNDING) if b <= j else None
                if not ring:
                    pieces.append([a, a + 1, None])
                    a += 1
                    continue
                step, bad = 2 * MIN_CHORDS, j + 1
                while b < j:
                    to = min(j, b + step)
                    more = fit(a, to, 3 * ROUNDING)
                    if not more:
                        bad = to
                        break
                    b, ring, step = to, more, step * 2
                while bad - b > 1:
                    to = (b + bad) // 2
                    more = fit(a, to, 3 * ROUNDING) if to <= j else None
                    if more:
                        b, ring = to, more
                    else:
                        bad = to
                pieces.append([a, b, ring])
                a = b
        i = j
    # arcs of one circle that follow each other are one arc (a circle drawn as two halves)
    i = 0
    while len(pieces) > 1 and i < len(pieces):
        one, two = pieces[i], pieces[(i + 1) % len(pieces)]
        ring = None
        if one[2] and two[2]:
            to = one[1] + two[1] - two[0]
            ring = fit(one[0], to, 3 * ROUNDING)
        if ring:
            at = (i + 1) % len(pieces)
            one[1], one[2] = to, ring
            pieces.pop(at)
            if at == 0:
                i -= 1
        else:
            i += 1
    if len(pieces) == 1 and pieces[0][2] and pieces[0][1] - pieces[0][0] == n:
        ring = pieces[0][2]
        return [("circle", (r4(ring[0]), r4(ring[1])), r4(ring[2]))]
    # start with the piece that holds the first chord
    first = next(k for k, p in enumerate(pieces) if p[0] % n == 0 or p[0] % n + p[1] - p[0] > n)
    out = []
    for a, b, ring in pieces[first:] + pieces[:first]:
        if not ring:
            out.append(("line", P[a % n], P[b % n]))
            continue
        # three points hold an arc badly when its ends nearly touch: two halves then
        cuts = [a, (a + b) // 2, b] if _dist(P[a % n], P[b % n]) < ring[2] / 4 else [a, b]
        for g, h in zip(cuts, cuts[1:]):
            q, s = P[(g + h) // 2 % n], P[(g + h + 1) // 2 % n]
            x, y = (q[0] + s[0]) / 2 - ring[0], (q[1] + s[1]) / 2 - ring[1]
            f = ring[2] / math.sqrt(x * x + y * y)
            out.append(("arc", P[g % n], (_r6(ring[0] + x * f), _r6(ring[1] + y * f)), P[h % n]))
    return out


def _r6(v):
    x = math.floor(v * 1e6 + 0.5) / 1e6
    return 0.0 if x == 0 else x


def _fine_arcs(P):
    """An outline with its arcs cut anew, 0.001 mm off at most; None when it has none."""
    segs = segments(P)
    if all(s[0] == "line" for s in segs):
        return None
    out = []

    def cut(c, r, a0, sweep, end):
        n = max(2, int(math.ceil(abs(sweep) / (2 * math.acos(max(0.0, 1 - 1e-3 / r))))))
        for i in range(n + 1 if end else n):
            out.append([c[0] + r * math.cos(a0 + sweep * i / n), c[1] + r * math.sin(a0 + sweep * i / n)])
    for s in segs:
        if s[0] == "circle":
            cut(s[1], s[2], 0.0, 2 * math.pi, False)
            continue
        g = arc_from3(*s[1:]) if s[0] == "arc" else None
        if not g:
            out += [s[1], s[-1]]
            continue
        a0, am, a1 = (math.atan2(q[1] - g[1], q[0] - g[0]) for q in s[1:])
        t = 2 * math.pi
        sweep = (a1 - a0) % t
        cut(g, g[2], a0, sweep if (am - a0) % t <= sweep else sweep - t, True)
    return out


def same_shape(A, B, tol=0.01):
    """Two outlines the same within tol, however their arcs are cut into chords: a CAD tool gives a true arc back, or cuts
    it its own way, and 48 chords of a 100 mm circle are 0.1 mm off it."""
    if not A or not B or same_poly(A, B, tol):
        return same_poly(A, B, tol)
    a, b = _fine_arcs(A), _fine_arcs(B)
    return bool(a or b) and same_poly(a or A, b or B, tol)


# ---------------------------------------------------------------- comparing

def _near(a, b, t):
    return (a is None and b is None) or (a is not None and b is not None and abs(a - b) <= t)


def _f(v):
    x = r4(v or 0)
    return str(int(x)) if x == int(x) else repr(x)


def item_diff(a, b):
    """What changed between two versions of one item, in words; [] when they are the same."""
    out = []
    k = a["kind"]
    if k in ("component", "hole"):
        if not _near(a.get("x"), b.get("x"), 0.001) or not _near(a.get("y"), b.get("y"), 0.001):
            out.append("moved from (%s, %s) to (%s, %s) mm" % (_f(a.get("x")), _f(a.get("y")), _f(b.get("x")), _f(b.get("y"))))
        if k == "component" and abs(norm180((a.get("rot") or 0) - (b.get("rot") or 0))) > 0.01:
            out.append("turned from %s° to %s°" % (_f(a.get("rot")), _f(b.get("rot"))))
        if k == "component" and (a.get("side") or "top") != (b.get("side") or "top"):
            out.append("to the %s side" % b.get("side"))
        if k == "component" and not _near(a.get("height"), b.get("height"), 0.01) and not b.get("heightGuess"):       # an estimate says nothing about the height
            out.append("height %s → %s mm" % (_f(a.get("height")), _f(b.get("height"))))
        if k == "hole" and not _near(a.get("d"), b.get("d"), 0.001):
            out.append("diameter %s → %s mm" % (_f(a.get("d")), _f(b.get("d"))))
    else:
        if not same_shape(a.get("poly"), b.get("poly")):
            out.append("outline changed")
        if k == "board" and not _near(a.get("thickness"), b.get("thickness"), 0.001):
            out.append("thickness %s → %s mm" % (_f(a.get("thickness")), _f(b.get("thickness"))))
        if k == "keepout" and (a.get("keepout") != b.get("keepout") or not _near(a.get("z0"), b.get("z0"), 0.01) or not _near(a.get("z1"), b.get("z1"), 0.01)):
            out.append("keep-out kind or height changed")
    return out


def one_key_each(items):
    """Every key once: in a list made before two pads of one number were told apart, the later hole gets the key it has now."""
    seen, out, twice = {}, [], False
    for i in items:
        c = seen[i["key"]] = seen.get(i["key"], 0) + 1
        twice = twice or c > 1
        out.append(i if c == 1 else dict(i, key="%s~%d" % (i["key"], c)))
    return out if twice else items


def diff_items(was, now):
    """The changes from one model to another, by key: {added, removed, changed: [{was, now, what}]}."""
    was, now = one_key_each(was), one_key_each(now)
    W = {i["key"]: i for i in was}
    N = {i["key"]: i for i in now}
    out = {"added": [], "removed": [], "changed": []}
    for n in now:
        w = W.get(n["key"])
        if w is None:
            out["added"].append(n)
        else:
            what = item_diff(w, n)
            if what:
                out["changed"].append({"was": w, "now": n, "what": what})
    for w in was:
        if w["key"] not in N:
            out["removed"].append(w)
    return out


def merge_items(base, items, removed):
    """Items merged into a model by key; removed keys dropped."""
    m = {i["key"]: i for i in one_key_each(base)}
    for k in removed:
        m.pop(k, None)
    for i in items:
        m[i["key"]] = i
    return list(m.values())


def describe(change):
    """A change ({kind, item, was}) in words, as Junction words it."""
    it = change.get("item") or change.get("was") or {}
    word = KIND_WORD.get(it.get("kind"), "Item")
    if change["kind"] == "removed":
        return "Remove %s %s" % (word.lower(), it.get("name", ""))
    if change["kind"] == "added" or not change.get("was"):
        return "New %s %s" % (word.lower(), it.get("name", ""))
    what = item_diff(change["was"], change["item"])
    return "%s %s%s" % (word, "" if it.get("kind") == "board" else it.get("name", "") + " ", ", ".join(what) or "unchanged")


# ---------------------------------------------------------------- writing IDX

NS = [
    ("foundation", "http://www.prostep.org/EDMD/Foundation"),
    ("pdm", "http://www.prostep.org/EDMD/PDM"),
    ("d2", "http://www.prostep.org/EDMD/2D"),
    ("property", "http://www.prostep.org/EDMD/Property"),
    ("computational", "http://www.prostep.org/EDMD/Computational"),
    ("administration", "http://www.prostep.org/EDMD/Administration"),
    ("xsi", "http://www.w3.org/2001/XMLSchema-instance"),
]


def _esc(s):
    return str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def _num(v):
    x = r4(v)
    if x == int(x) and abs(x) < 1e15:
        return str(int(x))
    s = repr(x)
    return s


def _dir(v):
    """A number of the placement matrix: 9 decimals (4, as files had before, turn 30 degrees into 30.0007)."""
    s = ("%.9f" % v).rstrip("0").rstrip(".")
    return "0" if s == "-0" else s


def _geom_type(it):
    k = it["kind"]
    if k == "board":
        return "BOARD_OUTLINE"
    if k == "cutout":
        return "BOARD_AREA_CUTOUT"
    if k == "component":
        return "COMPONENT"
    if k == "hole":
        return "HOLE_PLATED" if it.get("plated") else "HOLE_NON_PLATED"
    return {"component": "KEEPOUT_AREA_COMPONENT", "route": "KEEPOUT_AREA_ROUTE", "via": "KEEPOUT_AREA_VIA"}.get(it.get("keepout"), "KEEPOUT_AREA_OTHER")


def write_idx(kind, items, changes=None, creator="", system="Junction MCAD add-in", description=None, date=None):
    """An IDX data set.  kind: "baseline" (SendInformation), "changes" (a proposal) or "response" (an answer).

    changes: dicts with any of item (the new version), was (the version it replaces), deleted (an item removed),
    accepted (True / False, for an answer), comment, id, and refs {newItem, predecessor, deleted} naming items of
    the other side's file by their ids (for an answer)."""
    counter = [0]

    def nid(p):
        counter[0] += 1
        return "%s_%d" % (p, counter[0])
    when = (date or datetime.now(timezone.utc)).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    sys_ = system
    seq = 0 if kind == "baseline" else 1

    def val(tag, v):
        return "<%s><property:Value>%s</property:Value></%s>" % (tag, _num(v), tag)

    def ident(number, ver=1):
        return ('<foundation:Identifier xsi:type="foundation:EDMDIdentifier"><foundation:SystemScope>%s</foundation:SystemScope>'
                '<foundation:Number>%s</foundation:Number><foundation:Version>%d</foundation:Version><foundation:Revision>0</foundation:Revision>'
                '<foundation:Sequence>%d</foundation:Sequence></foundation:Identifier>') % (_esc(sys_), _esc(number), ver, seq)
    body = []

    def point(p):
        i = nid("CARTESIAN_POINT")
        body.append('    <foundation:CartesianPoint id="%s" xsi:type="d2:EDMDCartesianPoint">%s%s</foundation:CartesianPoint>' % (i, val("d2:X", p[0]), val("d2:Y", -p[1])))
        return i

    def polyline(P):
        pts = [point(p) for p in list(P) + [P[0]]]
        i = nid("POLYLINE")
        body.append('    <foundation:PolyLine id="%s" xsi:type="d2:EDMDPolyLine">%s</foundation:PolyLine>' % (i, "".join("<d2:Point>%s</d2:Point>" % p for p in pts)))
        return i

    def circle(c, d):
        cp = point(c)
        i = nid("CIRCLE")
        body.append('    <foundation:CircleCenter id="%s" xsi:type="d2:EDMDCircleCenter"><d2:CenterPoint>%s</d2:CenterPoint>%s</foundation:CircleCenter>' % (i, cp, val("d2:Diameter", d)))
        return i

    def curve_set(curve, z0, z1):
        i = nid("CURVE_SET")
        body.append('    <foundation:CurveSet2d id="%s" xsi:type="d2:EDMDCurveSet2d"><pdm:ShapeDescriptionType>GeometricModel</pdm:ShapeDescriptionType>%s%s'
                    '<d2:DetailedGeometricModelElement>%s</d2:DetailedGeometricModelElement></foundation:CurveSet2d>' % (i, val("d2:LowerBound", z0), val("d2:UpperBound", z1), curve))
        return i

    def shape(cs, inverted=False):
        i = nid("SHAPE_ELEMENT")
        body.append('    <foundation:ShapeElement id="%s" xsi:type="pdm:EDMDShapeElement"><pdm:ShapeElementType>FeatureShapeElement</pdm:ShapeElementType>'
                    '<pdm:Inverted>%s</pdm:Inverted><pdm:DefiningShape>%s</pdm:DefiningShape></foundation:ShapeElement>' % (i, "true" if inverted else "false", cs))
        return i

    def prop(k, v):
        return ('<foundation:UserProperty xsi:type="property:EDMDUserSimpleProperty"><property:Key><foundation:SystemScope>%s</foundation:SystemScope>'
                '<foundation:ObjectName>%s</foundation:ObjectName></property:Key><property:Value>%s</property:Value></foundation:UserProperty>') % (_esc(sys_), _esc(k), _esc(v))
    board = next((i for i in items if i["kind"] == "board"), None)
    thickness = (board or {}).get("thickness") or 1.6
    item_ids = {}

    def item(it):
        tx = ty = rot = z_off = 0.0
        side = ""
        k = it["kind"]
        if k == "board":
            shapes = [shape(curve_set(polyline(it["poly"]), 0, it.get("thickness") or thickness))]
        elif k == "cutout":
            shapes = [shape(curve_set(polyline(it["poly"]), 0, thickness), True)]
        elif k == "keepout":
            z0 = it.get("z0")
            z1 = it.get("z1")
            shapes = [shape(curve_set(polyline(it["poly"]), -thickness if z0 is None else z0, 25 if z1 is None else z1))]
        elif k == "hole":
            shapes = [shape(curve_set(circle([it["x"], it["y"]], it["d"]), 0, thickness), True)]
        else:
            shapes = [shape(curve_set(polyline(it["poly"]), 0, it.get("height") or 0))]
            tx, ty, rot = it["x"], -it["y"], it.get("rot") or 0
            side = "BOTTOM" if it.get("side") == "bottom" else "TOP"
            z_off = 0 if it.get("side") == "bottom" else thickness
        d, inst, asm = nid("ITEM_DEF"), nid("ITEM_INSTANCE"), nid("ITEM")
        pkg = it.get("pkg")
        body.append('    <foundation:Item id="%s" geometryType="%s" xsi:type="pdm:EDMDItem"><foundation:Name>%s</foundation:Name>%s<pdm:ItemType>single</pdm:ItemType>%s%s</foundation:Item>' % (
            d, _geom_type(it), _esc(it["name"]), ident(it["key"] + "_DEF"), "".join("<pdm:Shape>%s</pdm:Shape>" % s for s in shapes),
            ('<pdm:PackageName><foundation:SystemScope>%s</foundation:SystemScope><foundation:ObjectName>%s</foundation:ObjectName></pdm:PackageName>' % (_esc(sys_), _esc(pkg))) if pkg else ""))
        c, s = math.cos(math.radians(rot)), math.sin(math.radians(rot))
        props = "".join([prop("REFDES", it["name"]) if k == "component" else "", prop("PACKAGE", pkg) if pkg else "",
                         prop("HEIGHT_ESTIMATED", "true") if it.get("heightGuess") else "", prop("OWNER", it["owner"]) if it.get("owner") else ""])
        body.append(('    <foundation:Item id="%s" geometryType="%s" xsi:type="pdm:EDMDItem"><foundation:Name>%s</foundation:Name>%s<pdm:ItemType>assembly</pdm:ItemType>'
                     '<pdm:ItemInstance id="%s" xsi:type="pdm:EDMDItemInstance"><pdm:Item>%s</pdm:Item><foundation:InstanceName><foundation:SystemScope>%s</foundation:SystemScope><foundation:ObjectName>%s</foundation:ObjectName></foundation:InstanceName>'
                     '<pdm:Transformation><pdm:TransformationType>d2</pdm:TransformationType><pdm:xx>%s</pdm:xx><pdm:xy>%s</pdm:xy><pdm:yx>%s</pdm:yx><pdm:yy>%s</pdm:yy>%s%s%s</pdm:Transformation>%s</pdm:ItemInstance>'
                     '%s<pdm:ReferenceName>%s</pdm:ReferenceName>%s</foundation:Item>') % (
            asm, _geom_type(it), _esc(it["name"]), ident(it["key"]), inst, d, _esc(sys_), _esc(it["name"]),
            _dir(c), _dir(-s), _dir(s), _dir(c), val("pdm:tx", tx), val("pdm:ty", ty), val("pdm:zOffset", z_off) if k == "component" else "", props,
            ("<pdm:AssembleToName>%s</pdm:AssembleToName>" % side) if side else "", _esc(it["key"]), "<pdm:BaseLine>true</pdm:BaseLine>" if kind == "baseline" else ""))
        item_ids[it["key"]] = asm
        return asm

    for it in items:
        item(it)
    out_changes = []
    for ch in changes or []:
        cid = ch.get("id") or nid("CHANGE")
        refs = ch.get("refs") or {}
        nw = refs.get("newItem") or ((item_ids.get(ch["item"]["key"]) or item(ch["item"])) if ch.get("item") else "")
        old = refs.get("predecessor") or (item(ch["was"]) if ch.get("was") else "")
        dl = refs.get("deleted") or (item(ch["deleted"]) if ch.get("deleted") else "")
        acc = ch.get("accepted")
        out_changes.append('      <computational:Change id="%s" xsi:type="computational:EDMDChange">%s%s%s%s%s</computational:Change>' % (
            _esc(cid), ("<computational:NewItem>%s</computational:NewItem>" % nw) if nw else "",
            ("<computational:PredecessorItem>%s</computational:PredecessorItem>" % old) if old else "",
            ("<computational:DeletedItem>%s</computational:DeletedItem>" % dl) if dl else "",
            ("<computational:Accepted>%s</computational:Accepted>" % ("true" if acc else "false")) if acc is not None else "",
            ("<foundation:Description>%s</foundation:Description>" % _esc(ch["comment"])) if ch.get("comment") else ""))
    desc = description or {"baseline": "MCAD baseline", "response": "MCAD response"}.get(kind, "MCAD changes")
    L = ['<?xml version="1.0" encoding="UTF-8"?>',
         "<foundation:EDMDDataSet %s>" % " ".join('xmlns:%s="%s"' % kv for kv in NS),
         ('  <foundation:Header xsi:type="foundation:EDMDHeader"><foundation:Description>%s</foundation:Description><foundation:CreatorName>%s</foundation:CreatorName>'
          '<foundation:CreatorCompany></foundation:CreatorCompany><foundation:CreatorSystem>%s</foundation:CreatorSystem><foundation:PostProcessor>Junction</foundation:PostProcessor>'
          '<foundation:PostProcessorVersion>1</foundation:PostProcessorVersion><foundation:Creator></foundation:Creator><foundation:GlobalUnitLength>UNIT_MM</foundation:GlobalUnitLength>'
          '<foundation:CreationDateTime>%s</foundation:CreationDateTime><foundation:ModifiedDateTime>%s</foundation:ModifiedDateTime></foundation:Header>') % (_esc(desc), _esc(creator), _esc(sys_), when, when),
         '  <foundation:Body xsi:type="foundation:EDMDDataSetBody">'] + body + ["  </foundation:Body>"]
    if kind == "baseline":
        L.append('  <foundation:ProcessInstruction xsi:type="computational:EDMDProcessInstructionSendInformation"/>')
    else:
        L += ['  <foundation:ProcessInstruction xsi:type="computational:EDMDProcessInstructionSendChanges">', "    <computational:Changes>"] + out_changes + ["    </computational:Changes>", "  </foundation:ProcessInstruction>"]
    L += ["</foundation:EDMDDataSet>", ""]
    return "\n".join(L)


def changes_file(was_items, now_items, creator="", system="Junction MCAD add-in", sequence=1, date=None):
    """A proposal of everything that changed from was_items to now_items; None when nothing did."""
    d = diff_items(was_items, now_items)
    if not (d["added"] or d["removed"] or d["changed"]):
        return None, d
    ch = []
    for it in d["added"]:
        ch.append({"item": it, "comment": "New %s %s" % (KIND_WORD[it["kind"]].lower(), it["name"])})
    for c in d["changed"]:
        ch.append({"item": c["now"], "was": c["was"], "comment": "%s: %s" % (c["now"]["name"], ", ".join(c["what"]))})
    for it in d["removed"]:
        ch.append({"deleted": it, "comment": "Removed %s %s" % (KIND_WORD[it["kind"]].lower(), it["name"])})
    return write_idx("changes", [], ch, creator=creator, system=system, description="MCAD changes %d" % sequence, date=date), d


def response_file(f, decided, creator="", system="Junction MCAD add-in", date=None):
    """Our answer to the other side's proposal: decided is [(change from read_idx, accepted, comment)]."""
    # each change carries its item (not only the ids of the other side's file), so the other side can tell what
    # was taken by the item's key even when it no longer has the file it sent (Junction keeps only the items)
    ch = []
    for c, ok, comment in decided:
        removed = c["kind"] == "removed"
        ch.append({"id": c["id"], "accepted": bool(ok), "comment": comment,
                   "item": None if removed else c.get("item"), "deleted": c.get("was") if removed else None})
    return write_idx("response", [], ch, creator=creator, system=system, description="MCAD response to %s" % (f.get("system") or "ECAD"), date=date)


# ---------------------------------------------------------------- reading IDX

class _El(object):
    __slots__ = ("name", "attrs", "kids", "text")

    def __init__(self, name, attrs, kids, text):
        self.name, self.attrs, self.kids, self.text = name, attrs, kids, text


def _local(n):
    if n.startswith("{"):
        n = n[n.index("}") + 1:]
    return n[n.index(":") + 1:] if ":" in n else n


def _conv(e):
    return _El(_local(e.tag), {_local(k): v for k, v in e.attrib.items()}, [_conv(k) for k in e], (e.text or "") + "".join(k.tail or "" for k in e))


def _kid(e, n):
    if e is None:
        return None
    for k in e.kids:
        if k.name == n:
            return k
    return None


def _kids(e, n):
    return [k for k in e.kids if k.name == n] if e is not None else []


def _text(e):
    if e is None:
        return ""
    t = e.text.strip()
    return t if t else "".join(_text(k) for k in e.kids).strip()


def _numof(e):
    try:
        v = float(_text(e))
        return v if math.isfinite(v) else float("nan")
    except ValueError:
        return float("nan")


def _walk(e, fn):
    fn(e)
    for k in e.kids:
        _walk(k, fn)


def _fin(v):
    return v is not None and isinstance(v, float) and math.isfinite(v) or isinstance(v, int)


def read_idx(src):
    """Read an IDX file: {kind: "baseline" | "changes", system, creator, date, description, items, changes, warnings}.

    Each change is {id, kind: "added" | "changed" | "removed", item, was, refs, accepted, comment}."""
    if isinstance(src, bytes):
        src = src.decode("utf-8", "replace")
    try:
        root = _conv(ET.fromstring(src.lstrip("﻿").strip()))
    except ET.ParseError as e:
        raise ValueError("The file is not complete XML (%s)." % e)
    ds = root
    if not re.search(r"EDMD|DataSet", ds.name, re.I):
        raise ValueError("This is not an IDX (EDMD) file: its root element is not an EDMDDataSet.")
    warnings = []
    header = _kid(ds, "Header")
    body = _kid(ds, "Body") or ds
    pis = _kids(ds, "ProcessInstruction")
    pi = pis[0] if pis else None
    unit = _text(_kid(header, "GlobalUnitLength")).upper()
    if "INCH" in unit:
        scale = 25.4
    elif re.search(r"MIL|THOU", unit):
        scale = 0.0254
    elif re.search(r"MICRO|UM\b", unit):
        scale = 0.001
    elif "CM" in unit:
        scale = 10.0
    elif re.search(r"\bM$|METER|METRE", unit) and "MILLI" not in unit:
        scale = 1000.0
    else:
        scale = 1.0
    by_id = {}

    def reg(e):
        if e.attrs.get("id"):
            by_id[e.attrs["id"]] = e
    _walk(ds, reg)

    def ref(e):
        t = _text(e)
        return by_id.get(t) if t else None

    def L(e):
        return _numof(e) * scale

    def pt(e):
        if e is None:
            return None
        x, y = L(_kid(e, "X")), L(_kid(e, "Y"))
        return [x, -y] if math.isfinite(x) and math.isfinite(y) else None

    def curve(e, depth=0):
        if e is None or depth > 8:
            return {"pts": []}
        t = re.sub(r"^EDMD", "", e.name)
        if t == "PolyLine":
            return {"pts": [p for p in (pt(ref(q)) for q in _kids(e, "Point")) if p]}
        if t in ("CircleCenter", "Circle"):
            c = pt(ref(_kid(e, "CenterPoint")))
            d = L(_kid(e, "Diameter"))
            if not (d > 0):
                d = 2 * L(_kid(e, "Radius"))
            if not c or not (d > 0):
                return {"pts": []}
            return {"pts": circle_pts(c, d), "circle": {"c": c, "d": d}}
        if t == "Circle3Point":
            P = [pt(ref(_kid(e, k))) for k in ("Point1", "Point2", "Point3")]
            if any(p is None for p in P):
                return {"pts": []}
            a = arc_from3(*P)
            if not a:
                return {"pts": []}
            return {"pts": circle_pts([a[0], a[1]], 2 * a[2]), "circle": {"c": [a[0], a[1]], "d": 2 * a[2]}}
        if t == "Arc":
            s, m, en, c = (pt(ref(_kid(e, k))) for k in ("StartPoint", "MidPoint", "EndPoint", "CenterPoint"))
            if s and en and m:
                a = arc_from3(s, m, en)
                return {"pts": arc_pts([a[0], a[1]], s, en, m) if a else [s, en]}
            ang = _numof(_kid(e, "Angle"))
            if s and c and math.isfinite(ang):
                r = math.hypot(s[0] - c[0], s[1] - c[1])
                a0 = math.atan2(s[1] - c[1], s[0] - c[0])
                n = max(2, int(math.ceil(abs(ang) / 7.5)))
                return {"pts": [[c[0] + r * math.cos(a0 - math.radians(ang) * i / n), c[1] + r * math.sin(a0 - math.radians(ang) * i / n)] for i in range(n + 1)]}
            return {"pts": [p for p in (s, en) if p]}
        if t == "CompositeCurve":
            pts = []
            for k in _kids(e, "Curve"):
                for p in curve(ref(k), depth + 1)["pts"]:
                    if not pts or math.hypot(pts[-1][0] - p[0], pts[-1][1] - p[1]) > 1e-6:
                        pts.append(p)
            return {"pts": pts}
        return {"pts": []}

    def shapes_of(e, depth=0, inverted=False):
        out = []
        if depth > 6:
            return out
        t = re.sub(r"^EDMD", "", e.name)
        if t == "CurveSet2d":
            z0, z1 = L(_kid(e, "LowerBound")), L(_kid(e, "UpperBound"))
            for g in _kids(e, "DetailedGeometricModelElement"):
                c = curve(ref(g))
                if c["pts"]:
                    c.update({"z0": z0 if math.isfinite(z0) else 0.0, "z1": z1 if math.isfinite(z1) else 0.0, "inverted": inverted})
                    out.append(c)
            return out
        inv = (not inverted) if _text(_kid(e, "Inverted")).lower() == "true" else inverted
        for k in e.kids:
            r = by_id.get(_text(k))
            if r is not None and r is not e and not k.kids:
                out += shapes_of(r, depth + 1, inv)
            elif k.kids and re.search(r"Shape|Stratum|Element", k.name):
                out += shapes_of(k, depth + 1, inv)
        return out

    def user_props(e):
        o = {}

        def f(x):
            if x.name == "UserProperty":
                k = _text(_kid(_kid(x, "Key"), "ObjectName")) or _text(_kid(x, "Key"))
                if k:
                    o[k.upper()] = _text(_kid(x, "Value"))
        _walk(e, f)
        return o

    items = []
    xml_id_of = {}
    top = _kids(body, "Item")
    def_only = set()
    for it in top:
        for inst in _kids(it, "ItemInstance"):
            d = ref(_kid(inst, "Item"))
            if d is not None:
                def_only.add(id(d))
    for it in top:
        if id(it) in def_only and not _kids(it, "ItemInstance"):
            continue
        insts = _kids(it, "ItemInstance") or [None]
        for inst in insts:
            d = (ref(_kid(inst, "Item")) or it) if inst is not None else it
            gt = (d.attrs.get("geometryType") or it.attrs.get("geometryType") or _text(_kid(d, "GeometryType")) or _text(_kid(it, "GeometryType")) or "").upper()
            idn = _kid(it, "Identifier")
            key = _text(_kid(it, "ReferenceName")) or _text(_kid(idn, "Number")) or _text(_kid(_kid(inst if inst is not None else it, "InstanceName"), "ObjectName")) or it.attrs.get("id", "")
            props = user_props(d)
            props.update(user_props(it))
            name = props.get("REFDES") or _text(_kid(_kid(inst if inst is not None else it, "InstanceName"), "ObjectName")) or _text(_kid(it, "Name")) or _text(_kid(d, "Name")) or key
            shapes = []
            for s in _kids(d, "Shape"):
                r = ref(s)
                shapes += shapes_of(r) if r is not None else (shapes_of(s) if s.kids else [])
            tf = _kid(inst, "Transformation") if inst is not None else None

            def g(k, dflt):
                if tf is None:
                    return dflt
                v = _numof(_kid(tf, k))
                return v if math.isfinite(v) else dflt
            xx, xy, yx, yy = g("xx", 1.0), g("xy", 0.0), g("yx", 0.0), g("yy", 1.0)
            tx = (L(_kid(tf, "tx")) if tf is not None else 0.0)
            ty = (L(_kid(tf, "ty")) if tf is not None else 0.0)
            tx = tx if math.isfinite(tx) else 0.0
            ty = ty if math.isfinite(ty) else 0.0

            def place(p, xx=xx, xy=xy, yx=yx, yy=yy, tx=tx, ty=ty):
                X, Y = p[0], -p[1]
                return [xx * X + xy * Y + tx, -(yx * X + yy * Y + ty)]
            asm = _text(_kid(it, "AssembleToName")).upper()
            if re.search(r"BOARD_OUTLINE|^BOARD$|PCB", gt):
                kind = "board"
            elif re.search(r"CUTOUT|MILL", gt):
                kind = "cutout"
            elif re.search(r"COMPONENT|PART", gt) and not re.search(r"KEEPOUT|KEEPIN", gt):
                kind = "component"
            elif re.search(r"HOLE|VIA$", gt) and "KEEPOUT" not in gt:
                kind = "hole"
            elif "KEEPOUT" in gt:
                kind = "keepout"
            else:
                kind = None
            if not kind and key == "BOARD":
                kind = "board"
            if not kind:
                if gt:
                    warnings.append("%s: %s items are not exchanged (left out)" % (name, gt))
                continue
            item = None
            if kind == "board":
                outer = sorted([s for s in shapes if not s["inverted"]], key=lambda s: -abs(area(s["pts"])))
                if not outer:
                    warnings.append("The board item has no outline.")
                    continue
                o = outer[0]
                item = {"key": key or "BOARD", "kind": kind, "name": "Board", "poly": simplify(ccw([rp(place(p)) for p in o["pts"]])), "thickness": r4(abs(o["z1"] - o["z0"]) or 1.6)}
                for i, s in enumerate([s for s in shapes if s["inverted"]]):
                    items.append({"key": "%s_CUTOUT_%d" % (key or "BOARD", i + 1), "kind": "cutout", "name": "Cutout %d" % (i + 1), "poly": simplify(ccw([rp(place(p)) for p in s["pts"]]))})
            elif kind in ("cutout", "keepout"):
                if not shapes:
                    continue
                s = shapes[0]
                item = {"key": key, "kind": kind, "name": name, "poly": simplify(ccw([rp(place(p)) for p in s["pts"]]))}
                if kind == "cutout" and props.get("OWNER"):
                    item["owner"] = props["OWNER"]
                if kind == "keepout":
                    item["keepout"] = "component" if re.search(r"COMPONENT|PLACE", gt) else "route" if re.search(r"ROUTE|TRACE", gt) else "via" if "VIA" in gt else "other"
                    item["z0"], item["z1"] = r4(s["z0"]), r4(s["z1"])
            elif kind == "hole":
                if not shapes:
                    continue
                s = shapes[0]
                c = place(s["circle"]["c"]) if s.get("circle") else place(centroid(s["pts"]))
                dd = s["circle"]["d"] if s.get("circle") else math.sqrt(abs(area(s["pts"])) * 4 / math.pi)
                item = {"key": key, "kind": kind, "name": name, "x": r4(c[0]), "y": r4(c[1]), "d": r4(dd),
                        "plated": False if re.search(r"NON|NPTH|UNPLATED", gt) else bool(re.search(r"PLATED", gt))}
                if props.get("OWNER"):
                    item["owner"] = props["OWNER"]
            else:
                ss = [x for x in shapes if not x["inverted"]]
                s = ss[0] if ss else None
                rot = norm180(math.atan2(yx, xx) * 180 / math.pi)
                if tf is not None and all(re.match(r"^-?\d*(\.\d{0,4})?$", _text(_kid(tf, k))) for k in ("xx", "xy", "yx", "yy")):
                    # a matrix with 4 decimals or fewer knows the turn to 0.004 degrees: the nearest hundredth is the angle meant
                    rot = norm180(jround(rot * 100) / 100)
                bottom = "BOT" in asm or (tf is not None and xx * yy - xy * yx < 0)
                item = {"key": key, "kind": kind, "name": name, "x": r4(tx), "y": r4(-ty), "rot": r4(rot if math.isfinite(rot) else 0),
                        "side": "bottom" if bottom else "top"}
                if s:
                    item["height"] = r4(abs(s["z1"] - s["z0"]))
                    item["poly"] = simplify(ccw([rp(p) for p in s["pts"]]))
                if props.get("HEIGHT_ESTIMATED") == "true":
                    item["heightGuess"] = True
                pkg = props.get("PACKAGE") or _text(_kid(_kid(d, "PackageName"), "ObjectName"))
                if pkg:
                    item["pkg"] = pkg
            if item:
                items.append(item)
                for x in (it, inst, d):
                    if x is not None and x.attrs.get("id"):
                        xml_id_of.setdefault(x.attrs["id"], item)
                if it.attrs.get("id"):
                    xml_id_of[it.attrs["id"]] = item
    changes = []
    is_changes = pi is not None and re.search(r"SendChanges", pi.attrs.get("type", ""), re.I) is not None

    def chg(e):
        if not re.search(r"Change$", e.name) or e.name == "Changes":
            return

        def one(names):
            for n in names:
                k = _kid(e, n)
                if k is not None and _text(k):
                    return _text(k)
            return None
        refs = {"newItem": one(["NewItem", "Item", "ChangedItem"]), "predecessor": one(["PredecessorItem", "OldItem", "BaselineItem", "Predecessor"]),
                "deleted": one(["DeletedItem", "RemovedItem"])}
        nw = xml_id_of.get(refs["newItem"]) if refs["newItem"] else None
        was = xml_id_of.get(refs["predecessor"]) if refs["predecessor"] else None
        dl = xml_id_of.get(refs["deleted"]) if refs["deleted"] else None
        acc = one(["Accepted", "Accept", "IsAccepted"])
        changes.append({"id": e.attrs.get("id") or "CHANGE_%d" % (len(changes) + 1), "kind": "removed" if dl and not nw else "changed" if was else "added",
                        "item": nw, "was": was or dl, "refs": {k: v for k, v in refs.items() if v},
                        "accepted": None if acc is None else bool(re.match(r"^(true|1|yes)$", acc, re.I)), "comment": one(["Description", "Comment"])})
    if pi is not None:
        _walk(pi, chg)
    olds = [c["was"] for c in changes if c["was"] is not None]
    shown = [i for i in items if not any(i is o for o in olds)]
    return {"kind": "changes" if is_changes else "baseline", "system": _text(_kid(header, "CreatorSystem")), "creator": _text(_kid(header, "CreatorName")),
            "date": _text(_kid(header, "ModifiedDateTime")) or _text(_kid(header, "CreationDateTime")), "description": _text(_kid(header, "Description")),
            "items": shown, "changes": changes, "warnings": warnings}
