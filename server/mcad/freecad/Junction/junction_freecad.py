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
"""

import json
import os
import traceback

import FreeCAD
import Part

from junction_mcad import cadmath as M
from junction_mcad import client as C
from junction_mcad import idx as I
from junction_mcad import sync as S

SYSTEM = "FreeCAD"
HERE = os.path.dirname(os.path.abspath(__file__))
V = FreeCAD.Vector


def icon(name):
    return os.path.join(HERE, "Resources", "icons", "%s.png" % name)


def gui():
    return FreeCAD.GuiUp


def tag(obj, role, key=None):
    if "JunctionRole" not in obj.PropertiesList:
        obj.addProperty("App::PropertyString", "JunctionRole", "Junction", "What this is in the Junction exchange")
        obj.setEditorMode("JunctionRole", 1)
    obj.JunctionRole = role
    if key is not None:
        if "JunctionKey" not in obj.PropertiesList:
            obj.addProperty("App::PropertyString", "JunctionKey", "Junction", "The item's key in Junction")
            obj.setEditorMode("JunctionKey", 1)
        obj.JunctionKey = key


def role(obj):
    return getattr(obj, "JunctionRole", None)


def key(obj):
    return getattr(obj, "JunctionKey", None)


class FreeCadCad(object):
    """The adapter sync.py drives."""

    def __init__(self, doc):
        self.doc = doc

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
        return [o for o in self.doc.Objects if role(o) == r]

    # -- state
    def load_state(self):
        p = self.pcb()
        try:
            return json.loads(p.JunctionState) if p and p.JunctionState else None
        except ValueError:
            return None

    def save_state(self, st):
        self.pcb(create=True).JunctionState = json.dumps(st, separators=(",", ":"))

    # -- reading
    @staticmethod
    def loops(shape):
        """Each closed wire as points (mm, CAD frame), and circles as (cx, cy, d)."""
        out = []
        for w in shape.Wires:
            edges = w.Edges
            if len(edges) == 1 and isinstance(edges[0].Curve, Part.Circle) and edges[0].isClosed():
                c = edges[0].Curve
                out.append({"circle": (c.Center.x, c.Center.y, 2 * c.Radius), "area": 3.14159 * c.Radius ** 2})
                continue
            pts = M.chain([[(p.x, p.y) for p in e.discretize(Deflection=0.001)] for e in w.OrderedEdges])
            out.append({"pts": pts, "area": abs(I.area(pts))})
        return out

    def read_items(self, synced):
        pcb = self.pcb()
        if not pcb:
            return []
        thickness = next((i.get("thickness") for i in synced if i["kind"] == "board"), 1.6) or 1.6
        ext = next(iter(self.ours("board-blank")), None)
        if ext is not None:
            thickness = I.r4(float(ext.LengthFwd))
        out = []
        sk = next(iter(self.ours("board-sketch")), None)
        if sk is not None:
            loops = sorted(self.loops(sk.Shape), key=lambda l: -l["area"])
            outer = next((l for l in loops if l.get("pts")), None)
            if outer:
                inner = [l for l in loops if l is not outer]
                inner += [{"circle": (h.Placement.Base.x, h.Placement.Base.y, 2 * float(h.Radius)), "key": key(h)} for h in self.ours("hole")]
                out += M.board_items(outer["pts"], inner, thickness, synced)
        by_key = {i["key"]: i for i in synced}
        for o in self.ours("part"):
            if key(o) not in by_key:
                continue
            pl = o.Placement
            x, z = pl.Rotation.multVec(V(1, 0, 0)), pl.Rotation.multVec(V(0, 0, 1))
            it = dict(by_key[key(o)])
            it.update(M.from_placement((pl.Base.x, pl.Base.y, pl.Base.z), (x.x, x.y, x.z), (z.x, z.y, z.z)))
            out.append(it)
        for o in self.doc.Objects:
            if o.TypeId != "Sketcher::SketchObject" or role(o) == "board-sketch":
                continue
            if role(o) != "keepout" and not M.parse_keepout_name(o.Label):
                continue
            loops = sorted([l for l in self.loops(o.Shape) if l.get("pts")], key=lambda l: -l["area"])
            if loops:
                out.append(M.keepout_item(o.Label, loops[0]["pts"], key(o), synced, thickness))
        return out

    # -- building
    def build(self, items):
        pcb = self.pcb(create=True)
        board = next((i for i in items if i["kind"] == "board"), None)
        thickness = (board or {}).get("thickness") or 1.6
        st = self.load_state() or {}
        built = {i["key"]: i for i in st.get("synced") or []}
        shape = [i for i in items if i["kind"] in ("board", "cutout", "hole")]
        same = self.ours("board-sketch") and not any(I.diff_items([v for v in built.values() if v["kind"] in ("board", "cutout", "hole")], shape).values())
        if not same:
            self.build_board(pcb, shape, thickness)
        self.build_keepouts(pcb, [i for i in items if i["kind"] == "keepout"])
        self.build_parts(pcb, [i for i in items if i["kind"] == "component"], built, thickness)
        self.doc.recompute()

    def remove(self, objs):
        for o in objs:
            try:
                self.doc.removeObject(o.Name)
            except Exception:
                pass

    @staticmethod
    def polygon(pts, z=0.0):
        return [Part.LineSegment(V(p[0], p[1], z), V(q[0], q[1], z)) for p, q in zip(pts, pts[1:] + pts[:1])]

    def build_board(self, pcb, shape, thickness):
        for r in ("board", "holes", "board-blank", "hole", "board-sketch"):
            self.remove(self.ours(r))
        sk = self.doc.addObject("Sketcher::SketchObject", "JunctionBoardOutline")
        sk.Label = "Board outline"
        tag(sk, "board-sketch")
        geo = []
        for it in shape:
            if it["kind"] in ("board", "cutout"):
                geo += self.polygon([M.cad_xy(p) for p in it["poly"]])
        sk.addGeometry(geo, False)
        pcb.addObject(sk)
        ext = self.doc.addObject("Part::Extrusion", "JunctionBoardBlank")
        ext.Base = sk
        ext.DirMode = "Custom"
        ext.Dir = V(0, 0, 1)
        ext.LengthFwd = thickness
        ext.Solid = True
        tag(ext, "board-blank")
        pcb.addObject(ext)
        holes = []
        for it in shape:
            if it["kind"] != "hole":
                continue
            h = self.doc.addObject("Part::Cylinder", "JunctionHole")
            h.Label = it["name"]
            h.Radius = it["d"] / 2
            h.Height = thickness + 0.2
            h.Placement = FreeCAD.Placement(V(it["x"], -it["y"], -0.1), FreeCAD.Rotation())
            tag(h, "hole", it["key"])
            pcb.addObject(h)
            holes.append(h)
        result = ext
        if holes:
            comp = self.doc.addObject("Part::Compound", "JunctionHoles")
            comp.Links = holes
            tag(comp, "holes")
            pcb.addObject(comp)
            cut = self.doc.addObject("Part::Cut", "JunctionBoard")
            cut.Base = ext
            cut.Tool = comp
            tag(cut, "board")
            pcb.addObject(cut)
            result = cut
        result.Label = "Board"
        if gui():
            for o in [sk, ext] + holes:
                o.ViewObject.Visibility = o is ext and not holes
            if holes:
                comp.ViewObject.Visibility = False
            result.ViewObject.Visibility = True
            result.ViewObject.ShapeColor = (0.18, 0.49, 0.2)

    def build_keepouts(self, pcb, kos):
        self.remove(self.ours("keepout"))
        for it in kos:
            sk = self.doc.addObject("Sketcher::SketchObject", "JunctionKeepout")
            sk.Label = M.keepout_name(it)
            tag(sk, "keepout", it["key"])
            sk.addGeometry(self.polygon([M.cad_xy(p) for p in it["poly"]]), False)
            pcb.addObject(sk)

    def build_parts(self, pcb, parts, built, thickness):
        want = {i["key"]: i for i in parts}
        have = {}
        for o in self.ours("part"):
            k = key(o)
            was, it = built.get(k), want.get(k)
            if it is None or k in have or not was or was.get("side") != it.get("side") or not I.same_poly(was.get("poly"), it.get("poly")) \
                    or abs((was.get("height") or 0) - (it.get("height") or 0)) > 0.01:
                self.remove([o])
                continue
            have[k] = o
        for k, it in want.items():
            o = have.get(k)
            if o is None:
                o = self.doc.addObject("Part::Feature", "JunctionPart")
                o.Label = it["name"]
                face = Part.Face(Part.makePolygon([V(p[0], p[1], 0) for p in M.part_outline(it)] + [V(*(M.part_outline(it)[0] + (0,)))]))
                o.Shape = face.extrude(V(0, 0, M.part_height(it)))
                tag(o, "part", k)
                pcb.addObject(o)
                if gui():
                    o.ViewObject.ShapeColor = (0.25, 0.25, 0.27)
            org, x, y, z = M.placement(it, thickness)
            m = FreeCAD.Matrix(x[0], y[0], z[0], org[0],
                               x[1], y[1], z[1], org[1],
                               x[2], y[2], z[2], org[2],
                               0, 0, 0, 1)
            o.Placement = FreeCAD.Placement(m)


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


def main_window():
    import FreeCADGui
    return FreeCADGui.getMainWindow()


def message(text):
    QtCore, Qw = _qt()
    Qw.QMessageBox.information(main_window(), "Junction", text)


def ask(text):
    QtCore, Qw = _qt()
    return Qw.QMessageBox.question(main_window(), "Junction", text, Qw.QMessageBox.Yes | Qw.QMessageBox.No) == Qw.QMessageBox.Yes


def report(e):
    FreeCAD.Console.PrintError("Junction: %s\n" % traceback.format_exc())
    message(str(e) if isinstance(e, C.JunctionError) else "Something went wrong:\n%s" % e)


def client():
    QtCore, Qw = _qt()
    s = C.settings()
    if not s["signed_in"]:
        if not ask("Sign in to Junction (%s)? Your browser opens to confirm." % s["server"]):
            raise C.JunctionError("Not signed in.")
        C.login(s["server"], pump=Qw.QApplication.processEvents)
    return C.Client()


def document():
    doc = FreeCAD.ActiveDocument or FreeCAD.newDocument("Board")
    return doc


class PullDialog(object):
    def __init__(self, j, doc):
        QtCore, Qw = _qt()
        self.j, self.doc = j, doc
        self.projects = j.projects()
        if not self.projects:
            raise C.JunctionError("You have no Junction projects yet.")
        linked = (FreeCadCad(doc).load_state() or {}).get("project")
        d = self.dlg = Qw.QDialog(main_window())
        d.setWindowTitle("Pull from Junction")
        d.resize(620, 420)
        lay = Qw.QVBoxLayout(d)
        row = Qw.QHBoxLayout()
        row.addWidget(Qw.QLabel("Project"))
        self.combo = Qw.QComboBox()
        for p in self.projects:
            self.combo.addItem(p["name"], p["id"])
        idx = next((n for n, p in enumerate(self.projects) if p["id"] == linked), 0)
        self.combo.setCurrentIndex(idx)
        row.addWidget(self.combo, 1)
        lay.addLayout(row)
        self.info = Qw.QLabel()
        self.info.setWordWrap(True)
        lay.addWidget(self.info)
        self.table = Qw.QTableWidget(0, 3)
        self.table.setHorizontalHeaderLabels(["Take", "Item", "Change"])
        self.table.horizontalHeader().setStretchLastSection(True)
        self.table.verticalHeader().setVisible(False)
        lay.addWidget(self.table, 1)
        bb = Qw.QDialogButtonBox(Qw.QDialogButtonBox.Ok | Qw.QDialogButtonBox.Cancel)
        bb.button(Qw.QDialogButtonBox.Ok).setText("Pull")
        bb.accepted.connect(d.accept)
        bb.rejected.connect(d.reject)
        lay.addWidget(bb)
        self.rows = []
        self.combo.currentIndexChanged.connect(lambda *_: self.refresh())
        self.refresh()

    def refresh(self):
        QtCore, Qw = _qt()
        pid = self.combo.itemData(self.combo.currentIndex())
        s = self.j.mcad(pid, "status")
        lines = []
        if not s.get("baseline"):
            lines.append("No baseline yet: pulling sends the whole board here once.")
        else:
            lines.append("Board agreed %s, %d items." % (s["baseline"].get("agreed", ""), s["baseline"].get("items", 0)))
        if s.get("inbox"):
            lines.append("Your proposal (%s changes) is waiting for review in Junction." % s["inbox"].get("changes"))
        since = s.get("since_baseline") or {}
        rows = [(c["kind"], c["name"], ", ".join(c.get("what") or [])) for c in since.get("changed") or []]
        rows += [(c["kind"], c["name"], "new") for c in since.get("added") or []]
        rows += [(c["kind"], c["name"], "removed") for c in since.get("removed") or []]
        if s.get("baseline"):
            lines.append(("%d change%s on the board since then: untick the ones not to take." % (len(rows), "" if len(rows) == 1 else "s")) if rows else "Nothing changed on the board since then.")
        self.info.setText("\n".join(lines))
        self.table.setRowCount(len(rows))
        self.rows = []
        for n, (kind, name, what) in enumerate(rows):
            cb = Qw.QTableWidgetItem()
            cb.setFlags(QtCore.Qt.ItemIsUserCheckable | QtCore.Qt.ItemIsEnabled)
            cb.setCheckState(QtCore.Qt.Checked)
            self.table.setItem(n, 0, cb)
            self.table.setItem(n, 1, Qw.QTableWidgetItem("%s %s" % (kind, name)))
            self.table.setItem(n, 2, Qw.QTableWidgetItem(what))
            self.rows.append((kind, name, cb))

    def run(self):
        QtCore, Qw = _qt()
        if not self.dlg.exec_():
            return
        pid = self.combo.itemData(self.combo.currentIndex())
        picks = {(k, n): cb.checkState() == QtCore.Qt.Checked for k, n, cb in self.rows}

        def choose(rows):
            return [picks.get(((r.get("item") or r.get("was") or {}).get("kind"), (r.get("item") or r.get("was") or {}).get("name")), True) for r in rows]
        r = S.pull(self.j, FreeCadCad(self.doc), pid, choose=choose, confirm=ask, system=SYSTEM)
        if r.get("cancelled"):
            return
        try:
            import FreeCADGui
            FreeCADGui.SendMsgToActiveView("ViewFit")
        except Exception:
            pass
        msg = "Pulled the board: %d items." % r["built"]
        if r["took"] or r["rejected"]:
            msg += "\nTook %d change%s%s." % (len(r["took"]), "" if len(r["took"]) == 1 else "s", ", rejected %d (Junction was told)" % len(r["rejected"]) if r["rejected"] else "")
        message(msg)


class Pull(object):
    def GetResources(self):
        return {"Pixmap": icon("junction-pull"), "MenuText": "Pull from Junction", "ToolTip": "Bring the Junction board into this document, or update it with the board's changes."}

    def IsActive(self):
        return True

    def Activated(self):
        try:
            PullDialog(client(), document()).run()
        except Exception as e:
            report(e)


class Push(object):
    def GetResources(self):
        return {"Pixmap": icon("junction-push"), "MenuText": "Push to Junction", "ToolTip": "Send what changed here to Junction as a proposal: parts moved or turned, outline, holes, keep-outs."}

    def IsActive(self):
        return FreeCAD.ActiveDocument is not None

    def Activated(self):
        QtCore, Qw = _qt()
        try:
            doc = FreeCAD.ActiveDocument
            doc.recompute()
            cad = FreeCadCad(doc)
            st, now, d = S.local_changes(cad)
            if not st.get("project"):
                message("Pull a board from Junction first: a push sends what changed since the last pull.")
                return
            rows = [I.describe({"kind": "changed", "item": c["now"], "was": c["was"]}) for c in d["changed"]]
            rows += [I.describe({"kind": "added", "item": i}) for i in d["added"]]
            rows += [I.describe({"kind": "removed", "was": i}) for i in d["removed"]]
            if not rows:
                message("Nothing has changed here since the last pull.")
                return
            dlg = Qw.QDialog(main_window())
            dlg.setWindowTitle("Push to Junction")
            dlg.resize(560, 360)
            lay = Qw.QVBoxLayout(dlg)
            lay.addWidget(Qw.QLabel("%d change%s since the last pull:" % (len(rows), "" if len(rows) == 1 else "s")))
            lst = Qw.QListWidget()
            lst.addItems(rows)
            lay.addWidget(lst, 1)
            now_box = Qw.QCheckBox("Take them in Junction now (needs edit rights in the project)")
            lay.addWidget(now_box)
            bb = Qw.QDialogButtonBox(Qw.QDialogButtonBox.Ok | Qw.QDialogButtonBox.Cancel)
            bb.button(Qw.QDialogButtonBox.Ok).setText("Push")
            bb.accepted.connect(dlg.accept)
            bb.rejected.connect(dlg.reject)
            lay.addWidget(bb)
            if not dlg.exec_():
                return
            take = now_box.isChecked()
            r = S.push(client(), cad, apply_now=take, system=SYSTEM)
            n = len(r.get("proposals") or [])
            if take:
                message("Junction took %s of %d change%s.%s" % (r.get("took", 0), n, "" if n == 1 else "s", ("\n" + "\n".join(r["failed"])) if r.get("failed") else ""))
            else:
                message("Sent %d change%s to Junction for review. Pull again once they are taken." % (n, "" if n == 1 else "s"))
        except Exception as e:
            report(e)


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
            lay.addRow("Server", server)
            lay.addRow("", Qw.QLabel("Signed in as %s." % s["login"] if s["signed_in"] else "Not signed in."))
            bb = Qw.QDialogButtonBox()
            sign_in = bb.addButton("Sign In", Qw.QDialogButtonBox.AcceptRole)
            sign_out = bb.addButton("Sign Out", Qw.QDialogButtonBox.DestructiveRole)
            bb.addButton(Qw.QDialogButtonBox.Close)
            chosen = {}
            sign_in.clicked.connect(lambda: (chosen.setdefault("a", "in"), dlg.accept()))
            sign_out.clicked.connect(lambda: (chosen.setdefault("a", "out"), dlg.accept()))
            bb.rejected.connect(dlg.reject)
            lay.addRow(bb)
            dlg.exec_()
            url = C.set_server(server.text())
            if chosen.get("a") == "out":
                C.logout(url)
                message("Signed out of %s." % url)
            elif chosen.get("a") == "in":
                who = C.login(url, pump=Qw.QApplication.processEvents)
                message("Signed in to %s as %s." % (url, who))
        except Exception as e:
            report(e)


COMMANDS = ["Junction_Pull", "Junction_Push", "Junction_Settings"]


def register():
    import FreeCADGui
    FreeCADGui.addCommand("Junction_Pull", Pull())
    FreeCADGui.addCommand("Junction_Push", Push())
    FreeCADGui.addCommand("Junction_Settings", Settings())
