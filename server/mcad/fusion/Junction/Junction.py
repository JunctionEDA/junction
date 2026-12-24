"""Junction for Fusion 360: bring a Junction board into the design, and send mechanical changes back.

Commands (Utilities tab > Junction panel, also on the Solid tab):
  Pull from Junction   the board outline and thickness, cutouts, holes, parts (placed, with height) and keep-outs;
                       after the first pull, only what changed on the board, each change taken or rejected
  Push to Junction     what changed here (parts moved, turned or flipped, outline, holes, cutouts, keep-outs) as a
                       proposal; someone in Junction takes or rejects each change (or take it at once)
  Junction Settings    the server, signing in and out

The exchange goes through Junction's mcad_exchange tool in ProStep IDX, the same files Junction trades with any
MCAD tool.  Fusion works in centimetres; the board is in millimetres, hence MM.
"""

import json
import math
import os
import sys
import traceback

import adsk.core
import adsk.fusion

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from junction_mcad import cadmath as M  # noqa: E402
from junction_mcad import client as C  # noqa: E402
from junction_mcad import idx as I  # noqa: E402
from junction_mcad import sync as S  # noqa: E402

SYSTEM = "Fusion 360"
MM = 0.1  # Fusion's internal unit is the centimetre
ATTR = "Junction"
PANEL_ID = "JunctionMcadPanel"
CMDS = [
    ("JunctionMcadPull", "Pull from Junction", "Bring the Junction board into this design, or update it with the board's changes."),
    ("JunctionMcadPush", "Push to Junction", "Send what changed here to Junction as a proposal: parts moved or turned, outline, holes, keep-outs."),
    ("JunctionMcadSettings", "Junction Settings", "The Junction server, and signing in or out."),
]

app = adsk.core.Application.get()
ui = app.userInterface
handlers = []


def report(e):
    if isinstance(e, C.JunctionError):
        ui.messageBox(str(e), "Junction")
    else:
        ui.messageBox("Something went wrong:\n%s" % traceback.format_exc(), "Junction")


def ask(text):
    return ui.messageBox(text, "Junction", adsk.core.MessageBoxButtonTypes.YesNoButtonType, adsk.core.MessageBoxIconTypes.QuestionIconType) == adsk.core.DialogResults.DialogYes


def design():
    d = adsk.fusion.Design.cast(app.activeProduct)
    if not d:
        raise C.JunctionError("Open a design (the Design workspace) first.")
    return d


def client():
    s = C.settings()
    if not s["signed_in"]:
        if not ask("Sign in to Junction (%s)? Your browser opens to confirm." % s["server"]):
            raise C.JunctionError("Not signed in.")
        C.login(s["server"], pump=adsk.doEvents)
    return C.Client()


def P(x, y, z=0.0):
    return adsk.core.Point3D.create(x * MM, y * MM, z * MM)


def V(v):
    return adsk.core.Vector3D.create(v[0], v[1], v[2])


def attr(entity, name):
    a = entity.attributes.itemByName(ATTR, name)
    return a.value if a else None


def set_attr(entity, name, value):
    entity.attributes.add(ATTR, name, str(value))


# ---------------------------------------------------------------- the design as items

class FusionCad(object):
    """The adapter sync.py drives: the Junction board as a component "Junction PCB" in this design."""

    def __init__(self, des):
        self.des = des
        self.root = des.rootComponent

    # -- state, kept in the design
    def load_state(self):
        a = self.des.attributes.itemByName(ATTR, "state")
        try:
            return json.loads(a.value) if a else None
        except ValueError:
            return None

    def save_state(self, st):
        self.des.attributes.add(ATTR, "state", json.dumps(st, separators=(",", ":")))

    # -- finding our things
    def pcb(self, create=False):
        for occ in self.root.occurrences:
            if attr(occ, "role") == "pcb":
                return occ
        if not create:
            return None
        occ = self.root.occurrences.addNewComponent(adsk.core.Matrix3D.create())
        occ.component.name = "Junction PCB"
        set_attr(occ, "role", "pcb")
        return occ

    def tagged(self, comp, collection, role):
        return [x for x in collection if attr(x, "role") == role]

    # -- reading
    def read_items(self, synced):
        occ = self.pcb()
        if not occ:
            return []
        comp = occ.component
        thickness = next((i.get("thickness") for i in synced if i["kind"] == "board"), 1.6) or 1.6
        out = []
        board_sk = next(iter(self.tagged(comp, comp.sketches, "board")), None)
        ext = next(iter(self.tagged(comp, comp.features.extrudeFeatures, "board")), None)
        if ext:
            try:
                thickness = I.r4(abs(adsk.fusion.DistanceExtentDefinition.cast(ext.extentOne).distance.value) / MM)
            except Exception:
                pass
        if board_sk:
            outer, inner = self.board_loops(board_sk)
            if outer:
                out += M.board_items(outer, inner, thickness, synced)
        by_key = {i["key"]: i for i in synced}
        for child in comp.occurrences:
            key = attr(child, "key")
            if not key or key not in by_key:
                continue
            o, x, y, z = child.transform2.getAsCoordinateSystem() if hasattr(child, "transform2") else child.transform.getAsCoordinateSystem()
            it = dict(by_key[key])
            it.update(M.from_placement((o.x / MM, o.y / MM, o.z / MM), (x.x, x.y, x.z), (z.x, z.y, z.z)))
            out.append(it)
        for sk in comp.sketches:
            role = attr(sk, "role")
            if role not in ("keepout", None) or (role is None and not M.parse_keepout_name(sk.name)):
                continue
            outer, _ = self.board_loops(sk)
            if outer:
                out.append(M.keepout_item(sk.name, outer, attr(sk, "key"), synced, thickness))
        return out

    def board_loops(self, sk):
        """The largest profile's outer loop, and its inner loops (circles kept as circles), in mm."""
        best, best_a = None, -1.0
        for pr in sk.profiles:
            a = pr.areaProperties(adsk.fusion.CalculationAccuracy.LowCalculationAccuracy).area
            if a > best_a:
                best, best_a = pr, a
        if not best:
            return None, []
        outer, inner = None, []
        for loop in best.profileLoops:
            curves = list(loop.profileCurves)
            if not loop.isOuter and len(curves) == 1 and curves[0].geometry.objectType == adsk.core.Circle3D.classType():
                g = curves[0].geometry
                ent = curves[0].sketchEntity
                inner.append({"circle": (g.center.x / MM, g.center.y / MM, 2 * g.radius / MM), "key": attr(ent, "key") if ent else None})
                continue
            strokes = []
            for pc in curves:
                ev = pc.geometry.evaluator
                ok, p0, p1 = ev.getParameterExtents()
                ok, pts = ev.getStrokes(p0, p1, 0.001)
                strokes.append([(p.x / MM, p.y / MM) for p in pts])
            pts = M.chain(strokes)
            if loop.isOuter:
                outer = pts
            else:
                inner.append({"pts": pts})
        return outer, inner

    # -- building
    def build(self, items):
        occ = self.pcb(create=True)
        comp = occ.component
        board = next((i for i in items if i["kind"] == "board"), None)
        thickness = (board or {}).get("thickness") or 1.6
        st = self.load_state() or {}
        built = {i["key"]: i for i in st.get("synced") or []}
        shape = [i for i in items if i["kind"] in ("board", "cutout", "hole")]
        same_board = (self.tagged(comp, comp.sketches, "board") and
                      not any(I.diff_items([built[k] for k in built if built[k]["kind"] in ("board", "cutout", "hole")], shape).values()))
        if not same_board:
            self.build_board(comp, shape, thickness)
        self.build_keepouts(comp, [i for i in items if i["kind"] == "keepout"])
        self.build_parts(comp, [i for i in items if i["kind"] == "component"], built, thickness)
        if self.des.designType == adsk.fusion.DesignTypes.ParametricDesignType:
            try:
                if self.des.snapshots.hasPendingSnapshot:
                    self.des.snapshots.add()
            except Exception:
                pass

    def remove(self, things):
        for t in list(things):
            try:
                t.deleteMe()
            except Exception:
                pass

    def polygon(self, sk, pts):
        lines = sk.sketchCurves.sketchLines
        first = prev = None
        for i, p in enumerate(pts):
            q = pts[(i + 1) % len(pts)]
            a = prev.endSketchPoint if prev else P(p[0], p[1])
            b = first.startSketchPoint if (first and i == len(pts) - 1) else P(q[0], q[1])
            prev = lines.addByTwoPoints(a, b)
            if not first:
                first = prev
        return first

    def build_board(self, comp, shape, thickness):
        self.remove(self.tagged(comp, comp.features.extrudeFeatures, "board"))
        self.remove(self.tagged(comp, comp.sketches, "board"))
        sk = comp.sketches.add(comp.xYConstructionPlane)
        sk.name = "Junction board outline"
        set_attr(sk, "role", "board")
        sk.isComputeDeferred = True
        for it in shape:
            if it["kind"] in ("board", "cutout"):
                self.polygon(sk, [M.cad_xy(p) for p in it["poly"]])
            else:
                c = sk.sketchCurves.sketchCircles.addByCenterRadius(P(it["x"], -it["y"]), it["d"] / 2 * MM)
                set_attr(c, "key", it["key"])
        sk.isComputeDeferred = False
        best, best_a = None, -1.0
        for pr in sk.profiles:
            a = pr.areaProperties(adsk.fusion.CalculationAccuracy.LowCalculationAccuracy).area
            if a > best_a:
                best, best_a = pr, a
        if not best:
            return
        ext = comp.features.extrudeFeatures.addSimple(best, adsk.core.ValueInput.createByReal(thickness * MM), adsk.fusion.FeatureOperations.NewBodyFeatureOperation)
        set_attr(ext, "role", "board")
        try:
            ext.name = "Junction board"
            body = ext.bodies.item(0)
            body.name = "Board"
            look = app.materialLibraries.itemByName("Fusion Appearance Library") or app.materialLibraries.itemByName("Fusion 360 Appearance Library")
            green = look.appearances.itemByName("Paint - Enamel Glossy (Green)") if look else None
            if green:
                body.appearance = green
        except Exception:
            pass

    def build_keepouts(self, comp, kos):
        self.remove(self.tagged(comp, comp.sketches, "keepout"))
        for it in kos:
            sk = comp.sketches.add(comp.xYConstructionPlane)
            sk.name = M.keepout_name(it)
            set_attr(sk, "role", "keepout")
            set_attr(sk, "key", it["key"])
            sk.isComputeDeferred = True
            self.polygon(sk, [M.cad_xy(p) for p in it["poly"]])
            sk.isComputeDeferred = False

    def build_parts(self, comp, parts, built, thickness):
        want = {i["key"]: i for i in parts}
        have = {}
        for child in list(comp.occurrences):
            key = attr(child, "key")
            if key is None:
                continue
            if key not in want or key in have:
                child.deleteMe()
                continue
            was = built.get(key)
            it = want[key]
            if not was or was.get("side") != it.get("side") or not I.same_poly(was.get("poly"), it.get("poly")) or abs((was.get("height") or 0) - (it.get("height") or 0)) > 0.01:
                child.deleteMe()   # its shape changed: made again below
                continue
            have[key] = child
        for key, it in want.items():
            m = self.matrix(it, thickness)
            if key in have:
                occ = have[key]
                if hasattr(occ, "transform2"):
                    occ.transform2 = m
                else:
                    occ.transform = m
                continue
            occ = comp.occurrences.addNewComponent(m)
            occ.component.name = it["name"]
            set_attr(occ, "key", key)
            sk = occ.component.sketches.add(occ.component.xYConstructionPlane)
            sk.isComputeDeferred = True
            self.polygon(sk, M.part_outline(it))
            sk.isComputeDeferred = False
            if sk.profiles.count:
                prof = max(list(sk.profiles), key=lambda pr: pr.areaProperties(adsk.fusion.CalculationAccuracy.LowCalculationAccuracy).area)
                ext = occ.component.features.extrudeFeatures.addSimple(prof, adsk.core.ValueInput.createByReal(M.part_height(it) * MM), adsk.fusion.FeatureOperations.NewBodyFeatureOperation)
                try:
                    ext.bodies.item(0).name = it["name"]
                except Exception:
                    pass
            sk.isVisible = False

    def matrix(self, it, thickness):
        o, x, y, z = M.placement(it, thickness)
        m = adsk.core.Matrix3D.create()
        m.setWithCoordinateSystem(P(*o), V(x), V(y), V(z))
        return m


# ---------------------------------------------------------------- the commands

def linked_project(des):
    st = FusionCad(des).load_state() or {}
    return st.get("project")


class PullCreated(adsk.core.CommandCreatedEventHandler):
    def notify(self, args):
        try:
            cmd = args.command
            inp = cmd.commandInputs
            j = client()
            des = design()
            linked = linked_project(des)
            dd = inp.addDropDownCommandInput("project", "Project", adsk.core.DropDownStyles.TextListDropDownStyle)
            self.projects = j.projects()
            for p in self.projects:
                dd.listItems.add(p["name"], p["id"] == linked or (not linked and p is self.projects[0]))
            if not self.projects:
                ui.messageBox("You have no Junction projects yet.", "Junction")
                return
            info = inp.addTextBoxCommandInput("info", "", "", 4, True)
            info.isFullWidth = True
            table = inp.addTableCommandInput("changes", "Board changes", 3, "1:2:6")
            table.maximumVisibleRows = 12
            table.isFullWidth = True
            state = {"rows": [], "client": j, "gen": 0}

            def refresh():
                pid = self.projects[dd.selectedItem.index]["id"] if dd.selectedItem else None
                table.clear()
                state["rows"] = []
                if not pid:
                    return
                s = j.mcad(pid, "status")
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
                    lines.append("%d change%s on the board since then: untick the ones not to take." % (len(rows), "" if len(rows) == 1 else "s") if rows else "Nothing changed on the board since then.")
                info.formattedText = "<br>".join(lines)
                state["gen"] += 1
                g = state["gen"]
                ti = table.commandInputs
                for n, (kind, name, what) in enumerate(rows):
                    b = ti.addBoolValueInput("take_%d_%d" % (g, n), "", True, "", True)
                    nm = ti.addStringValueInput("name_%d_%d" % (g, n), "", name)
                    nm.isReadOnly = True
                    table.addCommandInput(b, n, 0)
                    table.addCommandInput(nm, n, 1)
                    table.addCommandInput(ti.addTextBoxCommandInput("what_%d_%d" % (g, n), "", what, 1, True), n, 2)
                    state["rows"].append((kind, name, b))
            self.refresh = refresh
            self.state = state
            refresh()

            on_change = PullChanged(self)
            cmd.inputChanged.add(on_change)
            handlers.append(on_change)
            on_exec = PullExecute(self)
            cmd.execute.add(on_exec)
            handlers.append(on_exec)
        except Exception as e:
            report(e)


class PullChanged(adsk.core.InputChangedEventHandler):
    def __init__(self, owner):
        super().__init__()
        self.owner = owner

    def notify(self, args):
        try:
            if args.input.id == "project":
                self.owner.refresh()
        except Exception as e:
            report(e)


class PullExecute(adsk.core.CommandEventHandler):
    def __init__(self, owner):
        super().__init__()
        self.owner = owner

    def notify(self, args):
        try:
            inp = args.command.commandInputs
            dd = inp.itemById("project")
            pid = self.owner.projects[dd.selectedItem.index]["id"]
            picks = {(k, n): b.value for k, n, b in self.owner.state["rows"]}

            def choose(rows):
                return [picks.get(((r.get("item") or r.get("was") or {}).get("kind"), (r.get("item") or r.get("was") or {}).get("name")), True) for r in rows]
            des = design()
            r = S.pull(self.owner.state["client"], FusionCad(des), pid, choose=choose, confirm=ask, system=SYSTEM)
            if r.get("cancelled"):
                return
            msg = "Pulled the board: %d items." % r["built"]
            if r["took"] or r["rejected"]:
                msg += "\nTook %d change%s%s." % (len(r["took"]), "" if len(r["took"]) == 1 else "s", ", rejected %d (Junction was told)" % len(r["rejected"]) if r["rejected"] else "")
            ui.messageBox(msg, "Junction")
        except Exception as e:
            report(e)


class PushCreated(adsk.core.CommandCreatedEventHandler):
    def notify(self, args):
        try:
            cmd = args.command
            inp = cmd.commandInputs
            des = design()
            cad = FusionCad(des)
            st, now, d = S.local_changes(cad)
            if not st.get("project"):
                inp.addTextBoxCommandInput("none", "", "Pull a board from Junction first: a push sends what changed since the last pull.", 2, True).isFullWidth = True
                cmd.isOKButtonVisible = False
                return
            rows = [I.describe({"kind": "changed", "item": c["now"], "was": c["was"]}) for c in d["changed"]]
            rows += [I.describe({"kind": "added", "item": i}) for i in d["added"]]
            rows += [I.describe({"kind": "removed", "was": i}) for i in d["removed"]]
            text = "<br>".join(rows) if rows else "Nothing has changed here since the last pull."
            box = inp.addTextBoxCommandInput("changes", "Changes", text, min(12, max(2, len(rows) + 1)), True)
            box.isFullWidth = True
            inp.addBoolValueInput("now", "Take them in Junction now", True, "", False).tooltip = "Change the board at once instead of leaving the proposal for review (needs edit rights in the project)."
            on_exec = PushExecute()
            cmd.execute.add(on_exec)
            handlers.append(on_exec)
        except Exception as e:
            report(e)


class PushExecute(adsk.core.CommandEventHandler):
    def notify(self, args):
        try:
            now = args.command.commandInputs.itemById("now").value
            des = design()
            r = S.push(client(), FusionCad(des), apply_now=now, system=SYSTEM)
            if not r.get("proposals") and r.get("note"):
                ui.messageBox(r["note"], "Junction")
            elif now:
                ui.messageBox("Junction took %s of %d change%s." % (r.get("took", 0), len(r["proposals"]), "" if len(r["proposals"]) == 1 else "s")
                              + ("\n" + "\n".join(r.get("failed") or []) if r.get("failed") else ""), "Junction")
            else:
                ui.messageBox("Sent %d change%s to Junction for review. Pull again once they are taken." % (len(r["proposals"]), "" if len(r["proposals"]) == 1 else "s"), "Junction")
        except Exception as e:
            report(e)


class SettingsCreated(adsk.core.CommandCreatedEventHandler):
    def notify(self, args):
        try:
            cmd = args.command
            inp = cmd.commandInputs
            s = C.settings()
            inp.addStringValueInput("server", "Server", s["server"])
            inp.addTextBoxCommandInput("who", "", "Signed in as %s." % s["login"] if s["signed_in"] else "Not signed in.", 1, True)
            inp.addBoolValueInput("signin", "Sign in again", True, "", not s["signed_in"])
            inp.addBoolValueInput("signout", "Sign out", True, "", False)
            on_exec = SettingsExecute()
            cmd.execute.add(on_exec)
            handlers.append(on_exec)
        except Exception as e:
            report(e)


class SettingsExecute(adsk.core.CommandEventHandler):
    def notify(self, args):
        try:
            inp = args.command.commandInputs
            server = C.set_server(inp.itemById("server").value)
            if inp.itemById("signout").value:
                C.logout(server)
                ui.messageBox("Signed out of %s." % server, "Junction")
            elif inp.itemById("signin").value:
                who = C.login(server, pump=adsk.doEvents)
                ui.messageBox("Signed in to %s as %s." % (server, who), "Junction")
        except Exception as e:
            report(e)


CREATED = {"JunctionMcadPull": PullCreated, "JunctionMcadPush": PushCreated, "JunctionMcadSettings": SettingsCreated}


def run(context):
    try:
        res = os.path.join(HERE, "resources")
        panels = []
        for ws_id, tab_id in (("FusionSolidEnvironment", "ToolsTab"), ("FusionSolidEnvironment", "SolidTab")):
            ws = ui.workspaces.itemById(ws_id)
            tab = ws.toolbarTabs.itemById(tab_id) if ws else None
            if not tab:
                continue
            panel = tab.toolbarPanels.itemById(PANEL_ID) or tab.toolbarPanels.add(PANEL_ID, "Junction")
            panels.append(panel)
        for cid, name, tip in CMDS:
            d = ui.commandDefinitions.itemById(cid)
            if d:
                d.deleteMe()
            folder = os.path.join(res, cid)
            d = ui.commandDefinitions.addButtonDefinition(cid, name, tip, folder if os.path.isdir(folder) else "")
            h = CREATED[cid]()
            d.commandCreated.add(h)
            handlers.append(h)
            for panel in panels:
                if not panel.controls.itemById(cid):
                    c = panel.controls.addCommand(d)
                    c.isPromotedByDefault = cid != "JunctionMcadSettings"
                    c.isPromoted = c.isPromotedByDefault
    except Exception:
        ui.messageBox("Junction could not start:\n%s" % traceback.format_exc(), "Junction")


def stop(context):
    try:
        for ws_id, tab_id in (("FusionSolidEnvironment", "ToolsTab"), ("FusionSolidEnvironment", "SolidTab")):
            ws = ui.workspaces.itemById(ws_id)
            tab = ws.toolbarTabs.itemById(tab_id) if ws else None
            panel = tab.toolbarPanels.itemById(PANEL_ID) if tab else None
            if panel:
                panel.deleteMe()
        for cid, _, _ in CMDS:
            d = ui.commandDefinitions.itemById(cid)
            if d:
                d.deleteMe()
        handlers.clear()
    except Exception:
        pass


_ = math  # math is kept for scripts that import this module
