"""Packing a board tight: how full it is, pulling the outline in round the parts, closing the gaps between clusters,
and the decoupling capacitors of a ball grid on the back, under its balls.

The owner's boards (measured from their own designs, /mnt/project-files/layout-style/notaroomba-board-habits.md):
courtyards cover 37 to 46 % of the board, the outline is shrunk to fit the parts (non-connector parts 0.6 to 2 mm
from the edge), connectors stand on the edge.  A board laid out with big empty areas between its clusters is not
finished, however clean its DRC is: board.density() measures it, board.pack() closes the gaps, board.shrink() pulls
the outline in, and board.design() runs them and refuses a loose board.

Everything here reads the board through geometry() and changes it through ordinary moves and the outline, so it is
the same on every transport.
"""
from __future__ import annotations

import math
import re

from .transport import HarnessError

# the numbers the checks use (mm, or a share of the board)
LIMITS = {
    "fill_low": 0.30,      # courtyards (both sides) over less than this share of the board: loose
    "fill_target": (0.37, 0.46),   # the owner's dense boards
    "slack": 2.0,          # more empty board than this between the outline and the nearest part, on a side no part holds
    "empty": 8.0,          # an empty square this wide (or a fifth of the board's short side, whichever is larger) is a hole in the layout
    "edge_touch": 0.5,     # a part whose courtyard comes this close to a side (or crosses it) holds that side
    "margin": 1.0,         # what shrink() leaves between the parts and the edge
    "gap": 2.0,            # what pack() leaves between two clusters: room for the tracks between them (1 mm cost the RP2040 test board 5 open connections)
    "join": 1.0,           # parts this close (courtyard to courtyard) move as one cluster
}
SIDES = ("left", "top", "right", "bottom")
_GND = re.compile(r"^/?(?:[ADP]?GND\w*|GNDREF|VSS\w*|EARTH|0V)$", re.I)


def _box(p: dict) -> list:
    b = p.get("courtyard")
    if b:
        return [float(v) for v in b[:4]]
    xs = [q[1] for q in p["pads"]] or [p["x"]]; ys = [q[2] for q in p["pads"]] or [p["y"]]
    return [min(xs) - 0.5, min(ys) - 0.5, max(xs) + 0.5, max(ys) + 0.5]


def _wired(p: dict) -> bool:
    """A part something connects to: fiducials, mounting holes and logos are not (they follow the board's corners)."""
    return any(q[3] and not str(q[3]).startswith("unconnected-") for q in p.get("pads") or [])


def _survey(self) -> tuple:
    """(outline, {ref: part}, {ref: box}) for the wired parts, and the unwired ones apart."""
    self.flush(); self._geom = None
    g = self.geometry() or {}
    ol = g.get("outline")
    if not ol:
        raise HarnessError("The board has no outline yet: draw one first (board.outline(x0, y0, x1, y1)).")
    parts = {p["ref"]: p for p in g.get("parts") or []}
    boxes = {r: _box(p) for r, p in parts.items()}
    wired = {r for r, p in parts.items() if _wired(p)}
    return [float(v) for v in ol[:4]], parts, boxes, wired


def _held(ol: list, boxes: dict, refs) -> dict:
    """{side: [refs]} of the parts standing on each side of the board (a connector on its edge, a part overhanging it)."""
    t = LIMITS["edge_touch"]; out: dict = {s: [] for s in SIDES}
    for r in refs:
        b = boxes[r]
        if b[0] <= ol[0] + t:
            out["left"].append(r)
        if b[1] <= ol[1] + t:
            out["top"].append(r)
        if b[2] >= ol[2] - t:
            out["right"].append(r)
        if b[3] >= ol[3] - t:
            out["bottom"].append(r)
    return out


def _largest_empty(ol: list, rects: list, step: float = 0.5) -> dict | None:
    """The largest empty square on the board (no courtyard on either side in it), on a `step` grid: {"size", "at"}."""
    nx, ny = int((ol[2] - ol[0]) / step), int((ol[3] - ol[1]) / step)
    if nx <= 0 or ny <= 0 or nx * ny > 4_000_000:
        return None
    full = [bytearray(nx) for _ in range(ny)]
    for b in rects:
        i0, i1 = max(0, int((b[0] - ol[0]) / step)), min(nx, int(math.ceil((b[2] - ol[0]) / step)))
        j0, j1 = max(0, int((b[1] - ol[1]) / step)), min(ny, int(math.ceil((b[3] - ol[1]) / step)))
        for j in range(j0, j1):
            row = full[j]
            for i in range(i0, i1):
                row[i] = 1
    best = (0, 0, 0); prev = [0] * (nx + 1)
    for j in range(ny):
        cur = [0] * (nx + 1); row = full[j]
        for i in range(nx):
            if not row[i]:
                cur[i + 1] = 1 + min(prev[i + 1], cur[i], prev[i])
                if cur[i + 1] > best[0]:
                    best = (cur[i + 1], i, j)
        prev = cur
    if not best[0]:
        return None
    s = best[0] * step
    return {"size": round(s, 1), "at": [round(ol[0] + (best[1] + 1) * step - s / 2, 1), round(ol[1] + (best[2] + 1) * step - s / 2, 1)]}


def _density(self, explain: bool = True) -> dict:
    """How tightly the board is packed, measured the way the owner's boards were: {"fill": share of the board the
    courtyards cover (front and back added), "front", "back", "size_mm", "parts_box": the box round every wired part,
    "slack": {side: mm of empty board between that side and the nearest part}, "held": {side: [parts standing on that
    edge]}, "empty": {"size", "at"} the largest empty square, "tight": bool, "findings": [lines]}.

    Tight means: fill at least 30 % (the owner's dense boards are 37 to 46 %), no side with more than 2 mm of empty
    board beyond its parts unless a connector holds that side, and no empty square wider than 8 mm (or a fifth of the
    board's short side).  A loose board gets board.pack() (closes the gaps between clusters and pulls the outline in)
    or board.shrink() (the outline only)."""
    ol, parts, boxes, wired = _survey(self)
    W, H = ol[2] - ol[0], ol[3] - ol[1]; area = W * H
    clip = lambda b: max(0.0, min(b[2], ol[2]) - max(b[0], ol[0])) * max(0.0, min(b[3], ol[3]) - max(b[1], ol[1]))
    front = sum(clip(boxes[r]) for r in wired if parts[r].get("side", "front") != "back") / area
    back = sum(clip(boxes[r]) for r in wired if parts[r].get("side") == "back") / area
    fill = front + back
    held = _held(ol, boxes, wired)
    if wired:
        pb = [min(boxes[r][0] for r in wired), min(boxes[r][1] for r in wired), max(boxes[r][2] for r in wired), max(boxes[r][3] for r in wired)]
    else:
        pb = list(ol)
    slack = {"left": pb[0] - ol[0], "top": pb[1] - ol[1], "right": ol[2] - pb[2], "bottom": ol[3] - pb[3]}
    slack = {k: round(max(0.0, v), 1) for k, v in slack.items()}
    empty = _largest_empty(ol, [boxes[r] for r in wired])
    lim_empty = max(LIMITS["empty"], 0.2 * min(W, H))
    findings = []
    if wired and fill < LIMITS["fill_low"]:
        lo, hi = LIMITS["fill_target"]
        findings.append(f"fill {round(fill * 100)} % of the {round(W, 1)} x {round(H, 1)} mm board (the owner's boards: {round(lo * 100)} to {round(hi * 100)} %): board.pack() closes the gaps between clusters and pulls the outline in")
    loose = [s for s in SIDES if slack[s] > LIMITS["slack"] and not held[s]]
    if wired and loose:
        findings.append("empty board beyond the parts: " + ", ".join(f"{s} {slack[s]} mm" for s in loose) + " (board.shrink() pulls the outline in; parts sit 0.6 to 2 mm from an edge)")
    if wired and empty and empty["size"] > lim_empty:
        findings.append(f"an empty {empty['size']} x {empty['size']} mm area centred at ({empty['at'][0]}, {empty['at'][1]}): the clusters round it can close up (board.pack())")
    out = {"fill": round(fill, 3), "front": round(front, 3), "back": round(back, 3), "size_mm": [round(W, 2), round(H, 2)],
           "parts_box": [round(v, 2) for v in pb], "slack": slack, "held": {s: v for s, v in held.items() if v}, "empty": empty,
           "tight": not findings, "findings": findings}
    if not explain:
        out.pop("findings")
    return out


def _corner_moves(ol: list, new: list, parts: dict, boxes: dict, wired: set) -> dict:
    """The unwired parts (fiducials, mounting holes) keep their place relative to the corner they are nearest."""
    moves = {}
    for r, p in parts.items():
        if r in wired:
            continue
        cx, cy = p["x"], p["y"]
        dx = (new[0] - ol[0]) if abs(cx - ol[0]) <= abs(cx - ol[2]) else (new[2] - ol[2])
        dy = (new[1] - ol[1]) if abs(cy - ol[1]) <= abs(cy - ol[3]) else (new[3] - ol[3])
        if abs(dx) > 1e-6 or abs(dy) > 1e-6:
            moves[r] = (dx, dy)
    return moves


def _radius(self) -> float:
    """The corner radius the outline has now (1 mm when it is square or unknown: board corners are always rounded)."""
    try:
        for it, kind, pts in self._edge():
            if kind == "gr_arc" and len(pts) >= 2:
                (x0, y0), (x1, y1) = pts[0], pts[-1]
                r = max(abs(x1 - x0), abs(y1 - y0))
                if 0.05 < r < 20:
                    return round(r, 3)
    except HarnessError:
        pass
    return 1.0


def _shrink(self, margin: float | None = None, apply: bool = True, radius: float | None = None, round_to: float = 1.0) -> dict:
    """Pull the board outline in round the parts: each side moves in to `margin` mm (1 mm by default) from the nearest
    courtyard, in whole millimetres (`round_to`), never out.  A side a part stands on (a connector on its edge, a part
    over it) stays where it is.  Fiducials and mounting holes keep their place in their corner.  The corners keep
    their radius.  Returns {"before", "after", "size_mm", "held": {side: [refs]}, "fill": [before, after]}."""
    m = LIMITS["margin"] if margin is None else float(margin)
    ol, parts, boxes, wired = _survey(self)
    if not wired:
        raise HarnessError("shrink: there are no parts on the board to shrink round.")
    held = _held(ol, boxes, wired)
    pb = [min(boxes[r][0] for r in wired), min(boxes[r][1] for r in wired), max(boxes[r][2] for r in wired), max(boxes[r][3] for r in wired)]
    q = float(round_to) if round_to and round_to > 0 else 0.0
    down = (lambda v: math.floor(v / q + 1e-9) * q) if q else (lambda v: v)
    up = (lambda v: math.ceil(v / q - 1e-9) * q) if q else (lambda v: v)
    new = list(ol)
    if not held["left"]:
        new[0] = max(ol[0], down(pb[0] - m))
    if not held["top"]:
        new[1] = max(ol[1], down(pb[1] - m))
    if not held["right"]:
        new[2] = min(ol[2], up(pb[2] + m))
    if not held["bottom"]:
        new[3] = min(ol[3], up(pb[3] + m))
    new = [round(v, 3) for v in new]
    before = _density(self, explain=False)["fill"]
    out = {"before": [round(v, 3) for v in ol], "after": new, "size_mm": [round(new[2] - new[0], 2), round(new[3] - new[1], 2)],
           "held": {s: v for s, v in held.items() if v}}
    if new == [round(v, 3) for v in ol]:
        out["fill"] = [before, before]
        return out
    if apply:
        r = _radius(self) if radius is None else radius
        for ref, (dx, dy) in _corner_moves(ol, new, parts, boxes, wired).items():
            p = parts[ref]
            self.place(ref, (p["x"] + dx, p["y"] + dy))
        self.outline(new[0], new[1], new[2], new[3], radius=r)
        self.flush(); self._geom = None
        out["fill"] = [before, _density(self, explain=False)["fill"]]
        self.project.note(f"board: outline pulled in to {out['size_mm'][0]} x {out['size_mm'][1]} mm")
    else:
        out["fill"] = [before, None]
    return out


def _clusters(refs, boxes: dict, join: float) -> list:
    """Parts whose courtyards come within `join` mm of each other (either side of the board), as lists of refs."""
    refs = sorted(refs); up = {r: r for r in refs}

    def find(r):
        while up[r] != r:
            up[r] = up[up[r]]; r = up[r]
        return r
    order = sorted(refs, key=lambda r: boxes[r][0])
    for i, a in enumerate(order):
        A = boxes[a]
        for b in order[i + 1:]:
            B = boxes[b]
            if B[0] > A[2] + join:
                break
            if B[1] <= A[3] + join and A[1] <= B[3] + join:
                ra, rb = find(a), find(b)
                if ra != rb:
                    up[ra] = rb
    out: dict = {}
    for r in refs:
        out.setdefault(find(r), []).append(r)
    return list(out.values())


def _compact(blobs: list, boxes: dict, lo_wall: float, hi_wall: float, axis: int, gap: float, margin: float,
             lo_held: set, hi_held: set, fixed: set = frozenset()) -> tuple:
    """One-dimensional compaction of rigid clusters towards the low wall along `axis` (0 = x, 1 = y): each cluster
    slides as far as the clusters already down and the wall let it, keeping `gap` between clusters and `margin` from
    the wall; clusters on the low wall stay, clusters on the high wall move together and the high wall comes with them.
    Clusters holding a `fixed` part (fiducials, mounting holes: they follow their corner afterwards) stay and are only
    in the way.  Returns ({blob index: shift}, new high wall)."""
    a0, a1, b0, b1 = (0, 2, 1, 3) if axis == 0 else (1, 3, 0, 2)
    start = lambda i: min(boxes[r][a0] for r in blobs[i])
    order = sorted(range(len(blobs)), key=start)
    shift: dict = {}; done: list = []      # (box after the move, blob index)
    for i in order:
        refs = blobs[i]
        if any(r in lo_held or r in fixed for r in refs):
            s = 0.0
        else:
            bound = -math.inf
            for r in refs:
                b = boxes[r]
                bound = max(bound, lo_wall + margin - b[a0])
                for q, _ in done:
                    if q[a1] <= b[a0] + 1e-6 and q[b0] < b[b1] + gap and b[b0] < q[b1] + gap:
                        bound = max(bound, q[a1] + gap - b[a0])
            s = min(0.0, bound)
        shift[i] = s
        for r in refs:
            b = list(boxes[r]); b[a0] += s; b[a1] += s
            done.append((b, i))
    # the clusters on the high wall move as one, and the wall with them, as far as the furthest of the rest allows
    pinned = {i for i in range(len(blobs)) if any(r in fixed for r in blobs[i])}
    high = [i for i in range(len(blobs)) if i not in pinned and any(r in hi_held for r in blobs[i]) and not any(r in lo_held for r in blobs[i])]
    rest_end = max((boxes[r][a1] + shift[i] for i in range(len(blobs)) if i not in high and i not in pinned for r in blobs[i]), default=lo_wall)
    if high:
        s = max(shift[i] for i in high)
        # nothing else may stand past the wall: the wall stays at least margin beyond every other cluster
        s = max(s, rest_end + margin - hi_wall)
        s = min(0.0, s)
        for i in high:
            shift[i] = s
        new_hi = hi_wall + s
    elif any(any(r in hi_held for r in blobs[i]) for i in range(len(blobs)) if i not in pinned):
        new_hi = hi_wall      # a cluster that stands on both walls keeps the board's size
    else:
        new_hi = min(hi_wall, rest_end + margin)
    return shift, new_hi


def _pack(self, gap: float | None = None, margin: float | None = None, join: float | None = None, rounds: int = 2,
          apply: bool = True, unroute: bool = False, round_to: float = 1.0, max_fill: float | None = 0.46) -> dict:
    """Close the empty space between the board's clusters and pull the outline in after them: what a person does after
    a first placement leaves gaps.  Parts within `join` mm of each other (1 mm, either side of the board) are one
    cluster and move as one, so a chip keeps its ring of capacitors and a BGA its capacitors underneath; each cluster
    slides left then up (`rounds` times) until it is `gap` mm (2 mm: room for the tracks between them) from the next
    cluster or `margin` mm from the edge.  A connector on an edge stays on that edge: on the left or top edge it holds
    its place, on the right or bottom the edge comes in with it.  Fiducials and mounting holes keep their corner.
    Then board.shrink() takes what is left.  The arrangement, the turns and the sides of the parts stay as they were,
    so a hand floor plan keeps its shape, only tighter.

    It never packs past `max_fill` (0.46, the owner's densest boards; fuller leaves no room to route): when the
    clusters would come out fuller than that, the gap between them grows (3, 4 mm) until it fits, and a board
    already that full is left alone.  max_fill=None packs to `gap` whatever comes out.

    Parts move, so copper already laid would be left behind: on a board with tracks or vias, unroute=True takes them up
    first (the pours stay); without it the call refuses.  Returns {"before": density, "after": density, "moved":
    {cluster anchor: [dx, dy]}, "size_mm": [before, after]}."""
    gap = LIMITS["gap"] if gap is None else float(gap)
    m = LIMITS["margin"] if margin is None else float(margin)
    join = LIMITS["join"] if join is None else float(join)
    before = _density(self, explain=False)
    if max_fill:
        if before["fill"] >= max_fill:
            return {"before": before, "after": before, "moved": {}, "size_mm": [before["size_mm"], before["size_mm"]],
                    "note": f"already {round(before['fill'] * 100)} % full: packing tighter leaves no room to route"}
        ol0, parts0, boxes0, wired0 = _survey(self)
        used = sum((boxes0[r][2] - boxes0[r][0]) * (boxes0[r][3] - boxes0[r][1]) for r in wired0)
        for g in [gap] + [v for v in (1.5, 2.0, 3.0, 4.0) if v > gap]:
            plan = _pack(self, gap=g, margin=m, join=join, rounds=rounds, apply=False, round_to=round_to, max_fill=None)
            O = plan["outline"]
            if used / max(1e-6, (O[2] - O[0]) * (O[3] - O[1])) <= max_fill + 1e-6:
                gap = g
                break
        else:
            return {"before": before, "after": before, "moved": {}, "size_mm": [before["size_mm"], before["size_mm"]],
                    "note": "packing with up to 4 mm between clusters would still be fuller than max_fill: left as it is"}
    copper = [it for it in (self._call("get_items", kinds=["segment", "arc", "via"]) or {}).get("items") or []] if apply else []
    if copper and apply:
        if not unroute:
            raise HarnessError(f"pack: the board has {len(copper)} tracks and vias, and moving the parts would leave them behind. "
                               "Pack before routing, or pass unroute=True to take the copper up first (the pours stay).")
        self.unroute(keep=())
    ol, parts, boxes, wired = _survey(self)
    loose = [r for r in parts if r not in wired]
    blobs = _clusters(wired, boxes, join) + [[r] for r in loose]
    total = {i: [0.0, 0.0] for i in range(len(blobs))}
    cur = {r: list(boxes[r]) for r in parts}; O = list(ol)
    for _ in range(max(1, int(rounds))):
        for axis in (0, 1):
            held = _held(O, cur, wired)
            lo, hi = (held["left"], held["right"]) if axis == 0 else (held["top"], held["bottom"])
            sh, new_hi = _compact(blobs, cur, O[axis], O[axis + 2], axis, gap, m, set(lo), set(hi), set(loose))
            for i, s in sh.items():
                if abs(s) < 1e-9:
                    continue
                total[i][axis] += s
                for r in blobs[i]:
                    cur[r][axis] += s; cur[r][axis + 2] += s
            O[axis + 2] = new_hi
    q = float(round_to) if round_to and round_to > 0 else 0.0
    if q:      # whole millimetres: the high walls go out to the next one, and the clusters on them with them
        for axis in (0, 1):
            w = min(ol[axis + 2], math.ceil((O[axis + 2] - O[axis]) / q - 1e-9) * q + O[axis])
            d = w - O[axis + 2]
            if d > 1e-9:
                held = _held(O, cur, wired)["right" if axis == 0 else "bottom"]
                for i, refs in enumerate(blobs):
                    if any(r in held for r in refs) and abs(total[i][axis]) > 1e-9:
                        total[i][axis] += d
                O[axis + 2] = w
    moved = {}
    for i, refs in enumerate(blobs):
        if any(r in loose for r in refs):
            continue
        dx, dy = total[i]
        if abs(dx) < 1e-6 and abs(dy) < 1e-6:
            continue
        anchor = max(refs, key=lambda r: (len(parts[r]["pads"]), r))
        moved[anchor] = [round(dx, 2), round(dy, 2)]
        if apply:
            for r in refs:
                p = parts[r]
                self.place(r, (round(p["x"] + dx, 3), round(p["y"] + dy, 3)))
    out = {"before": before, "moved": moved, "clusters": len(blobs) - len(loose), "gap": gap}
    if not apply:
        out["outline"] = [round(v, 3) for v in O]
        return out
    if O != ol:
        r = _radius(self)
        for ref, (dx, dy) in _corner_moves(ol, O, parts, boxes, wired).items():
            p = parts[ref]
            self.place(ref, (p["x"] + dx, p["y"] + dy))
        self.outline(O[0], O[1], O[2], O[3], radius=r)
    self.flush(); self._geom = None
    out["shrink"] = _shrink(self, margin=m, round_to=round_to)
    out["after"] = _density(self)
    out["size_mm"] = [before["size_mm"], out["after"]["size_mm"]]
    self.project.note(f"board: packed {len(moved)} clusters, {before['size_mm'][0]} x {before['size_mm'][1]} -> "
                      f"{out['after']['size_mm'][0]} x {out['after']['size_mm'][1]} mm, fill {round(before['fill'] * 100)} -> {round(out['after']['fill'] * 100)} %")
    return out


# ---------------------------------------------------------------- capacitors under a ball grid

def _is_grid(p: dict) -> bool:
    """An area-array package (BGA, CSP): balls of one size filling most of a grid, not a ring of pins round an exposed
    pad (a QFN or QFP, whatever its pad count)."""
    pads = [q for q in p.get("pads") or [] if q[0]]
    if len(pads) < 9:
        return False
    size = lambda q: max(q[4], q[5]) if len(q) > 5 else 0.5
    med = sorted(size(q) for q in pads)[len(pads) // 2]
    balls = [q for q in pads if 0.6 * med <= size(q) <= 1.6 * med]
    xs = sorted({round(q[1], 2) for q in balls}); ys = sorted({round(q[2], 2) for q in balls})
    if len(xs) < 3 or len(ys) < 3:
        return False
    inner = sum(1 for q in balls if xs[0] + 0.01 < round(q[1], 2) < xs[-1] - 0.01 and ys[0] + 0.01 < round(q[2], 2) < ys[-1] - 0.01)
    return len(balls) >= 0.4 * len(xs) * len(ys) and inner >= len(balls) / 4


def _pitch(p: dict) -> float:
    pts = [(q[1], q[2]) for q in p["pads"]]
    best = math.inf
    for i, a in enumerate(pts[:200]):
        for b in pts:
            d = math.hypot(a[0] - b[0], a[1] - b[1])
            if 0.2 < d < best:
                best = d
    return best if math.isfinite(best) else 1.0


def _under_caps(self, ref: str | None = None, caps: list | None = None, max_area: float = 2.5, apply: bool = True) -> dict:
    """Put the decoupling capacitors of a ball-grid chip (BGA, CSP: pads on a grid, balls inside the ring) on the back
    of the board, directly under its ball field, the way such boards are built: the supply reaches the ball through the
    capacitor with almost no inductance in between.  This is the one exception to "every part on the top side".

    Which capacitors: the small ones (courtyard up to `max_area` mm², so 0201 and 0402) between one of the chip's
    supply nets and ground whose nearest chip on that net is this one; `caps` names them instead.  The bulk capacitors
    stay on top beside the chip.

    Where: each capacitor sits with its pads on a supply via and the ground via next to it (one ball pitch apart, in
    line), so it needs no track at all.  When the chip is fanned out (board.fanout(ref, kind="bga")) those are its
    vias; before that, the spots the BGA fan-out will put them on (half a pitch diagonally out from each ball), so the
    fan-out's vias land in the capacitor's pads.  Where no such pair is free it goes under the ball it serves, between
    the rows.  Every supply ball gets one capacitor before any gets a second.  Returns {chip: {cap: {"pin",
    "at", "rotation", "on_vias": bool} or {"left": why}}}."""
    self.flush(); self._geom = None
    g = self.geometry() or {}
    parts = {p["ref"]: p for p in g.get("parts") or []}
    boxes = {r: _box(p) for r, p in parts.items()}
    chips = [p for p in parts.values() if p["ref"][:1] in ("U", "I") and _is_grid(p)]
    if ref is not None:
        chips = [p for p in chips if p["ref"].lower() == ref.lower()]
        if not chips:
            if not any(r.lower() == ref.lower() for r in parts):
                raise HarnessError(f"There is no footprint {ref} on the board.")
            raise HarnessError(f"{ref} is not a ball-grid package (its pads are not on a grid with balls inside the ring); its capacitors stay on top (board.place_bypass).")
    gnd = lambda n: bool(_GND.match(str(n or "")))
    two = {r: p for r, p in parts.items() if r[:1] == "C" and len(p["pads"]) == 2}

    def supply_of(c):
        a, b = c["pads"][0][3], c["pads"][1][3]
        return a if gnd(b) and a and not gnd(a) else b if gnd(a) and b and not gnd(b) else None
    vias = []
    names = self._net_names() if hasattr(self, "_net_names") else {}
    from .craft import _parse_item
    for it in (self._call("get_items", kinds=["via"]) or {}).get("items") or []:
        v = _parse_item(it, names)
        if v:
            vias.append((v["pts"][0][0], v["pts"][0][1], v["net"].lstrip("/") if v["net"] else ""))
    out: dict = {}
    back_taken = [boxes[r] for r, p in parts.items() if p.get("side") == "back"]
    for chip in chips:
        sup_pads = [q for q in chip["pads"] if q[3] and not gnd(q[3]) and any(supply_of(c) == q[3] for c in two.values())]
        if not sup_pads:
            continue
        nets = {q[3] for q in sup_pads}
        mine = []
        for r, c in two.items():
            n = supply_of(c)
            if caps is not None:
                if r.lower() in {str(x).lower() for x in caps}:
                    mine.append(r)
                continue
            if n not in nets:
                continue
            b = boxes[r]
            if (b[2] - b[0]) * (b[3] - b[1]) > max_area:
                continue
            near = min(((math.hypot(c["x"] - q[1], c["y"] - q[2]), o["ref"]) for o in parts.values() if len(o["pads"]) >= 3 and o["ref"][:1] in ("U", "I", "Q", "X", "Y") for q in o["pads"] if q[3] == n), default=(0, ""))
            if near[1] == chip["ref"]:
                mine.append(r)
        if not mine:
            continue
        pitch = _pitch(chip); cb = boxes[chip["ref"]]
        inside = lambda x, y: cb[0] - 0.3 <= x <= cb[2] + 0.3 and cb[1] - 0.3 <= y <= cb[3] + 0.3
        bare = lambda n: str(n or "").lstrip("/")
        vs = [v for v in vias if inside(v[0], v[1])]
        fanned = any(bare(v[2]) in {bare(n) for n in nets} for v in vs)
        if not fanned:
            # not fanned out yet: where the BGA fan-out will put the supply and ground vias (a dogbone per ball, the via
            # half a pitch diagonally away from the package centre), so the capacitor already stands on them
            cx0, cy0 = chip["x"], chip["y"]; h = pitch / 2
            sg = lambda v: 1 if v >= 0 else -1
            vs = [(round(q[1] + sg(q[1] - cx0 + 1e-6) * h, 4), round(q[2] + sg(q[2] - cy0 + 1e-6) * h, 4), q[3]) for q in chip["pads"]
                  if q[3] and (gnd(q[3]) or q[3] in nets)]
        load = {q[0]: 0 for q in sup_pads}; res: dict = {}
        mine.sort(key=lambda r: ((boxes[r][2] - boxes[r][0]) * (boxes[r][3] - boxes[r][1]), r))
        taken = list(back_taken); used_vias: set = set()
        for r in mine:
            c = two[r]; n = supply_of(c)
            span = math.hypot(c["pads"][0][1] - c["pads"][1][1], c["pads"][0][2] - c["pads"][1][2])
            w = boxes[r][2] - boxes[r][0]; h = boxes[r][3] - boxes[r][1]
            long_, short = max(w, h), min(w, h)
            own = sorted([q for q in sup_pads if q[3] == n], key=lambda q: (load[q[0]], q[0]))
            best = None
            # 1. on a supply via and the ground via beside it
            for sv in vs:
                if bare(sv[2]) != bare(n) or (sv[0], sv[1]) in used_vias:
                    continue
                for gv in vs:
                    if not gnd(gv[2]) or (gv[0], gv[1]) in used_vias:
                        continue
                    dx, dy = gv[0] - sv[0], gv[1] - sv[1]; d = math.hypot(dx, dy)
                    if abs(d - span) > 0.35 or min(abs(dx), abs(dy)) > 0.05:
                        continue
                    cx, cy = (sv[0] + gv[0]) / 2, (sv[1] + gv[1]) / 2
                    horiz = abs(dx) > abs(dy)
                    bw, bh = (long_, short) if horiz else (short, long_)
                    box = (cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2)
                    if any(min(box[2], t[2]) - max(box[0], t[0]) > 0.01 and min(box[3], t[3]) - max(box[1], t[1]) > 0.01 for t in taken):
                        continue
                    pin = min(own, key=lambda q: math.hypot(q[1] - sv[0], q[2] - sv[1])) if own else None
                    cost = (load[pin[0]] if pin else 0) * 10 + (math.hypot(pin[1] - sv[0], pin[2] - sv[1]) if pin else 0)
                    if best is None or cost < best[0]:
                        best = (cost, cx, cy, horiz, box, pin, sv, gv)
            on_vias = best is not None and fanned
            # 2. no fan-out yet: under the supply ball it serves, between the ball rows
            if best is None:
                for pin in own:
                    for ox, oy, horiz in ((0, pitch / 2, True), (0, -pitch / 2, True), (pitch / 2, 0, False), (-pitch / 2, 0, False)):
                        cx, cy = pin[1] + ox, pin[2] + oy
                        bw, bh = (long_, short) if horiz else (short, long_)
                        box = (cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2)
                        if not inside(cx, cy):
                            continue
                        if any(min(box[2], t[2]) - max(box[0], t[0]) > 0.01 and min(box[3], t[3]) - max(box[1], t[1]) > 0.01 for t in taken):
                            continue
                        cost = load[pin[0]] * 10 + math.hypot(ox, oy)
                        if best is None or cost < best[0]:
                            best = (cost, cx, cy, horiz, box, pin, None, None)
            if best is None:
                res[r] = {"left": "no free spot under the ball field (it stays where it is)"}
                continue
            _, cx, cy, horiz, box, pin, sv, gv = best
            taken.append(box)
            if pin:
                load[pin[0]] += 1
            if best[6]:
                used_vias.add((best[6][0], best[6][1])); used_vias.add((best[7][0], best[7][1]))
            pad_horiz = abs(c["pads"][0][1] - c["pads"][1][1]) >= abs(c["pads"][0][2] - c["pads"][1][2])
            rot0 = (c.get("rotation") or 0) % 360
            rot = rot0 if pad_horiz == horiz else (rot0 + 90) % 360
            res[r] = {"pin": pin[0] if pin else None, "at": [round(cx, 3), round(cy, 3)], "rotation": rot, "on_vias": on_vias, "_sv": sv}
            if apply:
                self.place(r, (round(cx, 4), round(cy, 4)), rotation=rot, side="back")
        if apply and any(v.get("_sv") for v in res.values()):
            # the supply pad on the supply via: a capacitor that came out the wrong way round turns half a turn
            self.flush(); self._geom = None
            now = {p["ref"]: p for p in self.geometry()["parts"]}
            for r, v in res.items():
                sv = v.get("_sv")
                if not sv or r not in now:
                    continue
                n = supply_of(now[r]); hot = next((q for q in now[r]["pads"] if q[3] == n), None)
                if hot and math.hypot(hot[1] - sv[0], hot[2] - sv[1]) > 0.3:
                    v["rotation"] = (v["rotation"] + 180) % 360
                    self.place(r, tuple(v["at"]), rotation=v["rotation"], side="back")
        for v in res.values():
            v.pop("_sv", None)
        out[chip["ref"]] = res
    if apply and out:
        self.flush(); self._geom = None
        self.project.note("board: capacitors under " + ", ".join(f"{k} {sum(1 for v in d.values() if 'at' in v)}" for k, d in out.items()))
    return out


def install(Board) -> None:
    Board.density = _density
    Board.shrink = _shrink
    Board.pack = _pack
    Board.under_caps = _under_caps
