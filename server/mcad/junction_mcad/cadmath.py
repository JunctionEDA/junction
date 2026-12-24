"""How the add-ins lay the board out in a CAD model, and read it back, in plain numbers (mm).

CAD frame: X right, Y up, Z up; the board's Y (down, as in the .kicad_pcb) is turned round, so a board point
(x, y) sits at (x, -y).  The board is the slab z = 0 .. thickness.  A top part stands on z = thickness; a bottom part
hangs from z = 0, turned over (half a turn about its own X axis), so a part's Z axis tells its side.

A part's outline is drawn in its own frame so that, once placed, it covers on the board what the footprint covers:
top parts draw (u, -v) of the footprint's (u, v); bottom parts, which the half turn mirrors back, draw (u, v).
"""

import math

from . import idx as I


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


def board_items(outline, inner, thickness, synced):
    """The board, its cutouts and its holes as items, from the CAD outline (CAD points, mm) and the loops inside it.

    inner: [{"circle": (cx, cy, d), "key": key or None}] or [{"pts": [...], "key": key or None}] in CAD points.
    Keys come from what the CAD tool kept on each hole; cutouts match the agreed ones by shape; new ones get MCAD_ keys."""
    old = {i["key"]: i for i in synced}
    board = next((i for i in synced if i["kind"] == "board"), None)
    out = [{"key": board["key"] if board else "BOARD", "kind": "board", "name": "Board",
            "poly": I.simplify(I.ccw([board_xy(p) for p in outline])), "thickness": I.r4(thickness)}]
    used = set()
    n_cut = n_hole = 0
    for loop in inner:
        if loop.get("circle"):
            cx, cy, d = loop["circle"]
            key = loop.get("key")
            was = old.get(key) if key else None
            if not was:
                was = next((i for i in synced if i["kind"] == "hole" and i["key"] not in used and math.hypot(i["x"] - cx, i["y"] + cy) < 0.01 and abs(i["d"] - d) < 0.01), None)
            if was:
                key = was["key"]
            else:
                n_hole += 1
                key = key or "MCAD_HOLE_%d" % n_hole
                while key in old or key in used:
                    n_hole += 1
                    key = "MCAD_HOLE_%d" % n_hole
            used.add(key)
            h = {"key": key, "kind": "hole", "name": was["name"] if was else "MCAD hole %d" % n_hole, "x": I.r4(cx), "y": I.r4(-cy), "d": I.r4(d), "plated": bool(was and was.get("plated"))}
            if was and was.get("owner"):
                h["owner"] = was["owner"]
            out.append(h)
        else:
            poly = I.simplify(I.ccw([board_xy(p) for p in loop["pts"]]))
            was = next((i for i in synced if i["kind"] == "cutout" and i["key"] not in used and I.same_poly(i["poly"], poly, 0.05)), None)
            if not was and loop.get("key") in old:
                was = old[loop["key"]]
            if was:
                key, name = was["key"], was["name"]
            else:
                n_cut += 1
                key, name = "MCAD_CUTOUT_%d" % n_cut, "MCAD cutout %d" % n_cut
                while key in old or key in used:
                    n_cut += 1
                    key, name = "MCAD_CUTOUT_%d" % n_cut, "MCAD cutout %d" % n_cut
            used.add(key)
            out.append({"key": key, "kind": "cutout", "name": name, "poly": poly})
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


def keepout_item(label, pts, key, synced, thickness):
    """A keep-out item from a CAD sketch (its label and its outline in CAD points)."""
    parsed = parse_keepout_name(label) or ("Keep-out", "component")
    was = next((i for i in synced if i["key"] == key), None) if key else None
    it = {"key": key or "MCAD_KEEPOUT_" + "".join(ch for ch in parsed[0].upper() if ch.isalnum())[:24],
          "kind": "keepout", "name": parsed[0], "poly": I.simplify(I.ccw([board_xy(p) for p in pts])), "keepout": parsed[1]}
    if was:
        it["z0"], it["z1"] = was.get("z0"), was.get("z1")
    else:
        it["z0"], it["z1"] = I.r4(-thickness - 25), 25.0
    return it
