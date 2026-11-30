#!/usr/bin/env python3
"""Junction's openEMS runner: one board region as an FDTD model, run, and its ports read back.

    python3 junction_em.py <model.json> <work dir>

The model is what web/domains/pcb/sim/em-model.ts reads out of a board (millimetres, the board's frame with Y down):
the copper of every layer inside a region as polygons, the vias, the dielectrics of the stackup, one or two lumped
ports, the board's lumped parts (a matching network's capacitors and inductors, a 0 ohm link) and the boxes that need
a fine mesh (the feed and the antenna).  openEMS (https://github.com/thliebig/openEMS, GPLv3) solves it in the time
domain; the result, written to <work dir>/result.json, is S11 over the sweep with the input impedance, the resonance
and the -10 dB band, S21 when there is a second port, and for an antenna the radiated efficiency and peak gain at the
best frequency (near field to far field).

Lines on stdout that start with "JEM " are this runner's own progress; openEMS's own lines ("Timestep: ... Energy:
... dB") are left as they are, and the server reads both (src/em_sim.rs).
"""
from __future__ import annotations

import json
import math
import os
import sys
import time

C0 = 299792458.0
EPS0 = 8.854187817e-12

QUALITY = {
    #           finest cell in the feed and antenna, air cell (fraction of the shortest wavelength), end energy, cell budget
    "draft":  {"fine": 0.40, "air": 15, "end": 10 ** (-30 / 10), "cells": 1.2e6, "boundary": "MUR", "z_cells": 1},
    "normal": {"fine": 0.25, "air": 20, "end": 10 ** (-40 / 10), "cells": 3.0e6, "boundary": "MUR", "z_cells": 3},
    "fine":   {"fine": 0.15, "air": 25, "end": 10 ** (-50 / 10), "cells": 8.0e6, "boundary": "PML_8", "z_cells": 4},
}


def say(*parts) -> None:
    print("JEM", *parts, flush=True)


def fail(msg: str, code: int = 2) -> None:
    say("error", json.dumps(msg))
    sys.exit(code)


# ---------------------------------------------------------------- the mesh

def smooth(lines: list[float], fine_boxes: list[tuple], fine: float, coarse: float, ratio: float = 1.4,
           hard: list[float] | None = None) -> list[float]:
    """Mesh lines along one axis: every given line kept, cells no wider than `fine` inside the fine spans and no wider
    than `coarse` elsewhere, and no cell more than `ratio` times its neighbour.  A fine span may carry its own cell
    (a span, its end, a cell): the narrowest gap of a feed sets it, and coarsening the mesh never widens it."""
    boxes = [(b[0], b[1], min(fine, b[2]) if len(b) > 2 and b[2] else fine) for b in fine_boxes]
    def thr_at(x: float) -> float:
        # lines closer than a third of the local cell merge: a sliver cell sets the time step for the whole run
        c = min([c for a, b, c in boxes if a - 1e-9 <= x <= b + 1e-9] or [coarse])
        return min(c / 3, 0.25)
    # merge lines closer than a tenth of the fine cell (they only shrink the time step); the given lines (ports,
    # vias, copper edges) come first, since a port or a via off its mesh line is dropped by openEMS without a word
    # `hard` lines (ports, parts, vias) are all kept whatever their spacing
    import bisect
    must: list[float] = sorted(set(round(v, 4) for v in hard or []))
    for v in sorted(set(round(v, 4) for v in lines)):
        i = bisect.bisect_left(must, v)
        if (i < len(must) and must[i] - v < thr_at(v)) or (i > 0 and v - must[i - 1] < thr_at(v)):
            continue
        must.insert(i, v)
    extra: list[float] = []
    for a, b, c in boxes:
        n = max(1, math.ceil((b - a) / c))
        extra += [round(a + (b - a) * i / n, 4) for i in range(n + 1)]
    pts = list(must)
    for v in sorted(set(extra)):
        i = bisect.bisect_left(pts, v)
        if (i < len(pts) and pts[i] - v < thr_at(v)) or (i > 0 and v - pts[i - 1] < thr_at(v)):
            continue
        pts.insert(i, v)

    def limit(x: float) -> float:
        return min([c for a, b, c in boxes if a - 1e-9 <= x <= b + 1e-9] or [coarse])

    # fill each gap: grow cells geometrically from the smaller neighbour cell, capped by the local limit
    out = [pts[0]]
    for i in range(1, len(pts)):
        a, b = out[-1], pts[i]
        gap = b - a
        cap = min(limit(a), limit(b), max(fine, gap))
        left = out[-1] - out[-2] if len(out) > 1 else fine
        right = (pts[i + 1] - b) if i + 1 < len(pts) else fine
        if gap <= cap * 1.0001 and gap <= ratio * max(left, fine) * 1.0001:
            out.append(b)
            continue
        # cells from both ends towards the middle
        segs_l, segs_r = [], []
        cl, cr = min(left * ratio, cap), min(right * ratio, cap)
        lo, hi = a, b
        while hi - lo > max(cl, cr) * 1.0001:
            if cl <= cr:
                lo += cl
                segs_l.append(lo)
                cl = min(cl * ratio, cap)
            else:
                hi -= cr
                segs_r.append(hi)
                cr = min(cr * ratio, cap)
        # the remainder in the middle: a sliver joins its neighbour (one cell a little wider beats a run of hours)
        if hi - lo < 0.5 * min(cl, cr):
            if segs_l and (not segs_r or cl <= cr):
                segs_l.pop()
            elif segs_r:
                segs_r.pop()
        out += segs_l + segs_r[::-1] + [b]
    return out


# ---------------------------------------------------------------- the model

def snap_hard(model: dict, tol: float = 0.03) -> None:
    """Ports, parts and vias get mesh lines of their own; two of them a few microns apart would make a cell that
    small and the time step with it (a run of hours).  Coordinates closer than `tol` share one line."""
    for k in (0, 1):
        refs = []                                   # (value, setter)
        for v in model.get("vias") or []:
            key = "xy"[k]
            refs.append((float(v[key]), (lambda v=v, key=key: lambda x: v.__setitem__(key, x))()))
        for p in list(model.get("ports") or []) + list(model.get("lumped") or []):
            for end in ("start", "stop"):
                pt = p[end]
                refs.append((float(pt[k]), (lambda pt=pt: lambda x: pt.__setitem__(k, x))()))
        refs.sort(key=lambda r: r[0])
        i = 0
        while i < len(refs):
            j = i
            while j + 1 < len(refs) and refs[j + 1][0] - refs[i][0] < tol:
                j += 1
            if j > i:
                rep = refs[i][0] if all(abs(r[0] - refs[i][0]) < 1e-9 for r in refs[i:j + 1]) else round(sum(r[0] for r in refs[i:j + 1]) / (j - i + 1), 4)
                for r in refs[i:j + 1]:
                    r[1](rep)
            i = j + 1


def build(model: dict, work: str):
    snap_hard(model)
    import numpy as np
    from CSXCAD import ContinuousStructure
    from openEMS import openEMS

    q = dict(QUALITY.get(model.get("quality") or "normal", QUALITY["normal"]))
    fmin, fmax = float(model["fmin"]), float(model["fmax"])
    if not (0 < fmin < fmax <= 100e9):
        fail("The sweep must run between two frequencies above 0 and at most 100 GHz.")
    f0, fc = (fmin + fmax) / 2, (fmax - fmin) / 2
    diel = model.get("dielectrics") or []
    if not diel:
        fail("The model has no dielectric layers (the board's stackup).")
    er_max = max(float(d.get("er", 4.4)) for d in diel)
    lam_min = C0 / fmax * 1e3                                    # mm, in air
    fine = float(model.get("fine_cell") or q["fine"])
    air_cell = lam_min / q["air"]
    sub_cell = min(air_cell, lam_min / math.sqrt(er_max) / q["air"])

    region = model["region"]                                     # x0, y0, x1, y1 (board frame)
    x0, y0, x1, y1 = region
    # openEMS's frame: Y up (the board's Y negated), Z up from the bottom of the stack
    Y = lambda y: -float(y)                                      # noqa: E731
    z_top = max(d["z1"] for d in diel)
    z_bot = min(d["z0"] for d in diel)
    pad = float(model.get("air") or max(lam_min / 4, 10.0))      # air round the board: a quarter wave at the top of the sweep

    FDTD = openEMS(NrTS=int(model.get("max_steps") or 400000), EndCriteria=10 ** (-min(60.0, max(20.0, float(model["end_db"]))) / 10) if model.get("end_db") else q["end"])
    FDTD.SetGaussExcite(f0, fc)
    FDTD.SetBoundaryCond([model.get("boundary") or q["boundary"]] * 6)
    CSX = ContinuousStructure()
    FDTD.SetCSX(CSX)
    grid = CSX.GetGrid()
    grid.SetDeltaUnit(1e-3)

    # -------- materials
    for i, d in enumerate(diel):
        er, tand = float(d.get("er", 4.4)), float(d.get("tand", 0.02))
        kappa = 2 * math.pi * f0 * EPS0 * er * tand
        m = CSX.AddMaterial(f"diel{i}", epsilon=er, kappa=kappa)
        for poly in model.get("outline") or [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]:
            pts = np.array([[p[0] for p in poly], [Y(p[1]) for p in poly]])
            m.AddLinPoly(pts, "z", float(d["z0"]), float(d["z1"]) - float(d["z0"]), priority=1)
    cu = CSX.AddMetal("copper")
    zs = {l["name"]: float(l["z"]) for l in model["layers"]}
    npoly = 0
    for c in model.get("copper") or []:
        z = zs.get(c["layer"])
        if z is None:
            continue
        for poly in c["polys"]:
            if len(poly) < 3:
                continue
            pts = np.array([[p[0] for p in poly], [Y(p[1]) for p in poly]])
            cu.AddPolygon(pts, "z", z, priority=10)
            npoly += 1
    for v in model.get("vias") or []:
        za, zb = zs.get(v["from"]), zs.get(v["to"])
        if za is None or zb is None or za == zb:
            continue
        r = float(v.get("d", 0.3)) / 2
        lo, hi = min(za, zb), max(za, zb)
        if r * 2 >= 2 * fine:
            cu.AddCylinder([v["x"], Y(v["y"]), lo], [v["x"], Y(v["y"]), hi], r, priority=10)
        else:        # thinner than two cells: a wire on the nearest mesh line
            cu.AddBox([v["x"], Y(v["y"]), lo], [v["x"], Y(v["y"]), hi], priority=10)

    # -------- mesh lines that must exist: the region, the layers, the ports' and parts' ends, the given edges
    side = float(model["air_side"]) if model.get("air_side") is not None else pad    # a feed check cuts the board at the boundary
    xs, ys, zl = [x0 - side, x1 + side], [Y(y1) - side, Y(y0) + side], [z_bot - pad, z_top + pad]
    xs += [x0, x1]
    hx, hy, hz = [], [], []                     # lines that must stay exactly where they are
    for v in model.get("vias") or []:        # a via drawn as a wire needs its own mesh lines
        hx.append(float(v["x"]))
        hy.append(Y(float(v["y"])))
    ys += [Y(y0), Y(y1)]
    for h in (model.get("lines") or {}).get("x", []):
        xs.append(float(h))
    for h in (model.get("lines") or {}).get("y", []):
        ys.append(Y(h))
    fine_x, fine_y = [], []
    for b in model.get("fine") or []:
        cell = float(b[4]) if len(b) > 4 and b[4] else None
        fine_x.append((min(b[0], b[2]), max(b[0], b[2]), cell))
        fine_y.append((min(Y(b[1]), Y(b[3])), max(Y(b[1]), Y(b[3])), cell))
    for p in list(model.get("ports") or []) + list(model.get("lumped") or []):
        hx += [p["start"][0], p["stop"][0]]
        hy += [Y(p["start"][1]), Y(p["stop"][1])]
        hz += [p["start"][2], p["stop"][2]]
    # z: every copper layer, cells inside every dielectric
    zfine = []
    for d in diel:
        a, b = float(d["z0"]), float(d["z1"])
        n = max(q["z_cells"], math.ceil((b - a) / sub_cell))
        zl += [a + (b - a) * i / n for i in range(n + 1)]
        zfine.append((a, b))
    zl += list(zs.values())
    th_min = min(float(d["z1"]) - float(d["z0"]) for d in diel)
    zfine_cell = max(th_min / q["z_cells"], min(0.05, th_min))      # thin prepregs: no z cell under 50 um

    def axes(fine_xy: float):
        gx = smooth(xs, fine_x, fine_xy, air_cell, hard=hx)
        gy = smooth(ys, fine_y, fine_xy, air_cell, hard=hy)
        gz = smooth(zl, zfine, max(zfine_cell, min(fine_xy, sub_cell)), air_cell, hard=hz + list(zs.values()))
        return gx, gy, gz

    gx, gy, gz = axes(fine)
    cells = (len(gx) - 1) * (len(gy) - 1) * (len(gz) - 1)
    coarsened = None
    while cells > q["cells"] and fine < 2.0:
        fine *= 1.25
        coarsened = fine
        gx, gy, gz = axes(fine)
        cells = (len(gx) - 1) * (len(gy) - 1) * (len(gz) - 1)
    for d, ln in (("x", gx), ("y", gy), ("z", gz)):
        grid.AddLine(d, ln)
    say("mesh", json.dumps({"x": len(gx), "y": len(gy), "z": len(gz), "cells": cells, "fine_cell_mm": round(fine, 3),
                            "coarsened_to": round(coarsened, 3) if coarsened else None, "polygons": npoly}))

    # -------- ports and parts
    def ordered(s, e, ax):
        """Start and stop in openEMS's frame, low to high across the port (along it the given order is kept)."""
        a3, b3 = [s[0], Y(s[1]), s[2]], [e[0], Y(e[1]), e[2]]
        for k in range(3):
            if "xyz"[k] != ax and a3[k] > b3[k]:
                a3[k], b3[k] = b3[k], a3[k]
        return a3, b3

    ports = []
    for p in model.get("ports") or []:
        s, e = p["start"], p["stop"]
        d = [abs(e[0] - s[0]), abs(e[1] - s[1]), abs(e[2] - s[2])]
        ax = p.get("dir") or "xyz"[d.index(max(d))]
        a3, b3 = ordered(s, e, ax)
        for k, lines in enumerate((gx, gy, gz)):       # openEMS drops a port off its mesh lines without a word
            for v in (a3[k], b3[k]):
                if min(abs(t - v) for t in lines) > 1e-3:
                    fail(f"port {p.get('label') or p['n']} is off the mesh ({'xyz'[k]} {v:.4f} mm)")
        port = FDTD.AddLumpedPort(int(p["n"]), float(p.get("R", 50)), a3, b3, ax,
                                  1.0 if p.get("excite") else 0, priority=20)
        ports.append((p, port))
    if not any(p.get("excite") for p, _ in ports):
        fail("The model has no port to drive.")
    for i, el in enumerate(model.get("lumped") or []):
        s, e = el["start"], el["stop"]
        if el.get("short"):          # a 0 ohm link: plain copper
            cu.AddBox([s[0], Y(s[1]), s[2]], [e[0], Y(e[1]), e[2]], priority=15)
            continue
        d = [abs(e[0] - s[0]), abs(e[1] - s[1]), abs(e[2] - s[2])]
        ax = "xyz".index(el["dir"]) if el.get("dir") else d.index(max(d))
        kw = {}
        for k in ("R", "C", "L"):
            if el.get(k):
                kw[k] = float(el[k])
        if not kw:
            continue
        le = CSX.AddLumpedElement(f"le{i}_{el.get('ref', '')}", ny=ax, caps=True, LEtype=1 if el.get("series", True) else 0, **kw)
        a3, b3 = ordered(s, e, "xyz"[ax])
        le.AddBox(a3, b3, priority=15)

    nf2ff = None
    if model.get("farfield") and model.get("mode", "antenna") == "antenna":
        nf2ff = FDTD.CreateNF2FFBox()
    return FDTD, CSX, ports, nf2ff, {"cells": cells, "fine_cell_mm": round(fine, 3), "coarsened": coarsened is not None,
                                     "mesh": [len(gx), len(gy), len(gz)], "f0": f0, "fc": fc,
                                     "mode": model.get("mode", "antenna"), "title": model.get("title", ""), "quality": model.get("quality") or "normal"}


# ---------------------------------------------------------------- the answer

def contiguous(f, mask, i):
    """The span of True round index i."""
    if not mask[i]:
        return None
    a = b = i
    while a > 0 and mask[a - 1]:
        a -= 1
    while b < len(mask) - 1 and mask[b + 1]:
        b += 1
    return a, b


def finite(v):
    """The answer with every NaN or infinity as null: JSON has neither, and one would make the reader refuse it all."""
    if isinstance(v, dict):
        return {k: finite(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [finite(x) for x in v]
    if isinstance(v, float) and not math.isfinite(v):
        return None
    return v


def read_back(model: dict, work: str, ports, nf2ff, info: dict) -> dict:
    import numpy as np

    fmin, fmax = float(model["fmin"]), float(model["fmax"])
    n = int(model.get("points") or 401)
    f = np.linspace(fmin, fmax, n)
    driven = next(pt for p, pt in ports if p.get("excite"))
    for _, pt in ports:
        pt.CalcPort(work, f, ref_impedance=float(model.get("z0", 50)))
    with np.errstate(divide="ignore", invalid="ignore"):
        s11 = driven.uf_ref / driven.uf_inc
        zin = driven.uf_tot / driven.if_tot
    # a frequency the excitation carried no energy at (or a port that saw none) gives 0/0: it is left out of the
    # sweep, since JSON has no NaN and the reader would refuse the whole answer
    keep = np.isfinite(s11) & np.isfinite(zin)
    if not keep.any():
        fail("the ports saw no signal over the sweep (is the feed connected to the port?)")
    f, s11, zin = f[keep], s11[keep], zin[keep]
    s11_db = 20 * np.log10(np.maximum(np.abs(s11), 1e-12))
    out: dict = {"f": [float(v) for v in f], "s11_db": [round(float(v), 3) for v in s11_db],
                 "zin_re": [round(float(v), 3) for v in np.real(zin)], "zin_im": [round(float(v), 3) for v in np.imag(zin)]}
    others = [(p, pt) for p, pt in ports if not p.get("excite")]
    if others:
        p2 = others[0][1]
        with np.errstate(divide="ignore", invalid="ignore"):
            s21 = (p2.uf_ref / driven.uf_inc)[keep]
        out["s21_db"] = [round(float(v), 3) if np.isfinite(v) else -120.0 for v in 20 * np.log10(np.maximum(np.abs(np.nan_to_num(s21)), 1e-12))]
    # the complex S-parameters, for a Touchstone file (main() adds S12 and S22 when the second port is driven too)
    cx = lambda a: [[float(np.real(v)), float(np.imag(v))] if np.isfinite(v) else [0.0, 0.0] for v in a]   # noqa: E731
    out["sparams"] = {"z0": float(model.get("z0", 50)), "ports": 1, "s11": cx(s11)}
    if others:
        out["sparams"]["s21"] = cx(np.nan_to_num(s21))

    band = model.get("band") or [fmin + (fmax - fmin) * 0.4, fmin + (fmax - fmin) * 0.6]
    inb = (f >= band[0]) & (f <= band[1])
    if not inb.any():
        inb = np.abs(f - (band[0] + band[1]) / 2) == np.min(np.abs(f - (band[0] + band[1]) / 2))
    i_min = int(np.argmin(s11_db))
    i_c = int(np.argmin(np.abs(f - (band[0] + band[1]) / 2)))
    summary: dict = {
        "best_db": round(float(s11_db[i_min]), 2), "best_hz": float(f[i_min]),
        "band_hz": [float(band[0]), float(band[1])],
        "worst_in_band_db": round(float(np.max(s11_db[inb])), 2),
        "centre_db": round(float(s11_db[i_c]), 2),
        "zin_centre": [round(float(np.real(zin[i_c])), 2), round(float(np.imag(zin[i_c])), 2)],
    }
    g = abs(10 ** (s11_db[i_c] / 20))
    summary["vswr_centre"] = round(float((1 + g) / (1 - g)), 2) if g < 0.999 else None
    span = contiguous(f, s11_db <= -10, i_min)
    if span:
        a, b = span
        summary["minus10_hz"] = [float(f[a]), float(f[b])]
        summary["minus10_bandwidth_hz"] = float(f[b] - f[a])
    if others:
        s21_db = np.array(out["s21_db"])
        summary["s21_centre_db"] = round(float(s21_db[i_c]), 2)
        summary["s21_worst_in_band_db"] = round(float(np.min(s21_db[inb])), 2)
    # mismatch: the share of the power the source offers that the board takes, at the centre of the band
    summary["accepted_centre"] = round(float(1 - g * g), 3)

    if nf2ff is not None:
        # at the best match when the antenna takes power there, else at the band's centre; a frequency where almost
        # everything comes back leaves too little radiated power to measure
        fr = float(f[i_min]) if s11_db[i_min] <= -6 else float(f[i_c])
        try:
            theta = np.arange(0.0, 181.0, 3.0)
            phi = np.arange(0.0, 361.0, 6.0)
            say("phase", "farfield")
            r = nf2ff.CalcNF2FF(work, fr, theta, phi, center=[0, 0, 0], read_cached=False)
            driven.CalcPort(work, np.array([fr]), ref_impedance=float(model.get("z0", 50)))
            p_acc = float(np.real(0.5 * driven.uf_tot * np.conj(driven.if_tot))[0])
            p_inc = float(np.real(driven.P_inc)[0]) if hasattr(driven, "P_inc") else None
            prad = float(r.Prad[0])
            dmax = float(r.Dmax[0])
            g_r = abs(10 ** (float(np.interp(fr, f, s11_db)) / 20))
            eff = prad / p_acc if p_acc > 0 and g_r < 0.95 else None
            if eff is not None and eff > 1.05:          # more out than in: the run did not settle (raise the quality)
                summary["farfield_note"] = "The radiated power came out larger than the accepted power; the run did not settle well enough to trust the efficiency. Run it at a higher quality."
                eff = None
            summary["farfield"] = {
                "at_hz": fr, "directivity_dbi": round(10 * math.log10(dmax), 2) if dmax > 0 else None,
                "radiation_efficiency": round(eff, 3) if eff is not None else None,
                "gain_dbi": round(10 * math.log10(dmax * eff), 2) if eff and eff > 0 and dmax > 0 else None,
                "total_efficiency": round(prad / p_inc, 3) if p_inc else None,
            }
            # the pattern in the two main cuts (phi 0 and 90), normalised directivity in dBi
            E = np.array(r.E_norm[0])
            emax = float(np.max(E)) or 1.0
            def cut(ph):
                j = int(np.argmin(np.abs(phi - ph)))
                return [round(float(20 * math.log10(max(E[k, j] / emax, 1e-6)) + 10 * math.log10(max(dmax, 1e-9))), 2) for k in range(len(theta))]
            out["pattern"] = {"theta": [float(t) for t in theta], "phi0": cut(0), "phi90": cut(90)}
        except Exception as e:                                       # noqa: BLE001
            summary["farfield_error"] = str(e)[:300]
    out["summary"] = summary
    out["info"] = info
    return out


def main() -> None:
    if len(sys.argv) != 3:
        fail("usage: junction_em.py <model.json> <work dir>", 64)
    model_path, work = sys.argv[1], os.path.abspath(sys.argv[2])
    with open(model_path, encoding="utf-8") as fh:
        model = json.load(fh)
    os.makedirs(work, exist_ok=True)
    t0 = time.time()
    say("phase", "model")
    FDTD, CSX, ports, nf2ff, info = build(model, work)
    if model.get("setup_only"):
        say("phase", "setup only")
        with open(os.path.join(work, "result.json"), "w", encoding="utf-8") as fh:
            json.dump({"info": info, "setup_only": True}, fh)
        return
    say("phase", "solve")
    threads = int(os.environ.get("JEM_THREADS") or 0)
    FDTD.Run(work, cleanup=True, verbose=1, numThreads=threads)
    say("phase", "ports")
    out = read_back(model, work, ports, nf2ff, info)
    if model.get("touchstone") and len(model.get("ports") or []) >= 2 and "s21" in out.get("sparams", {}):
        # a two-port Touchstone file needs S12 and S22: the same model again with the other port driven
        say("phase", "solve port 2")
        m2 = dict(model, farfield=False)
        m2["ports"] = [dict(p, excite=not p.get("excite")) for p in model["ports"]]
        w2 = os.path.join(work, "port2")
        os.makedirs(w2, exist_ok=True)
        F2, _c2, ports2, _n2, _i2 = build(m2, w2)
        F2.Run(w2, cleanup=True, verbose=1, numThreads=threads)
        import numpy as np
        n = int(model.get("points") or 401)
        f = np.linspace(float(model["fmin"]), float(model["fmax"]), n)
        for _, pt in ports2:
            pt.CalcPort(w2, f, ref_impedance=float(model.get("z0", 50)))
        d2 = next(pt for p, pt in ports2 if p.get("excite"))
        o2 = next(pt for p, pt in ports2 if not p.get("excite"))
        with np.errstate(divide="ignore", invalid="ignore"):
            s22, s12 = d2.uf_ref / d2.uf_inc, o2.uf_ref / d2.uf_inc
        keep = np.isin(f, np.array(out["f"]))
        cx = lambda a: [[float(np.real(v)), float(np.imag(v))] if np.isfinite(v) else [0.0, 0.0] for v in a]   # noqa: E731
        out["sparams"].update({"ports": 2, "s22": cx(s22[keep]), "s12": cx(s12[keep])})
    out["info"]["seconds"] = round(time.time() - t0, 1)
    with open(os.path.join(work, "result.json"), "w", encoding="utf-8") as fh:
        json.dump(finite(out), fh, allow_nan=False)
    say("done")


if __name__ == "__main__":
    main()
