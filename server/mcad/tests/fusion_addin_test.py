"""The whole Fusion 360 add-in, run on a strict stand-in of Autodesk's `adsk` (fake_adsk) and a small Junction
(fusion_fake_junction).  Nothing here opens Fusion.

What the stand-in checks by itself, after every test: only members the API reference lists are used (adsk_reference.py),
with arguments of the right type; nothing from another thread; nothing after it was deleted; the design changes only
inside a command; handlers are kept alive; sketches in use are only edited with the timeline rolled back; moved parts
are captured before anything is modelled.  Every breach is in RIG.faults and fails the test.

Run from server/: python3 -m unittest mcad/tests/fusion_addin_test.py   (test_fusion.py runs it with the others)
"""

import importlib
import math
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
MCAD = os.path.dirname(HERE)
for p in (MCAD, HERE, os.path.join(HERE, "fake_adsk")):
    if p not in sys.path:
        sys.path.insert(0, p)

import person as F  # noqa: E402
import adsk.cam  # noqa: E402
import adsk.core  # noqa: E402
import adsk.fusion  # noqa: E402
from adsk._strict import RIG, inside  # noqa: E402
from fusion_fake_junction import Board, FakeJunction  # noqa: E402
from junction_mcad import idx as I  # noqa: E402

PULL, PUSH, SETTINGS = "JunctionMcadPull", "JunctionMcadPush", "JunctionMcadSettings"


def rounded(w, h, r, x=0.0, y=0.0, step=None):
    """A rectangle with round corners as Junction sends it: arcs cut into chords 0.0001 mm off the arc."""
    out = []
    n = max(4, int(math.ceil((math.pi / 2) / (step or 2 * math.acos(1 - 1e-4 / r)))))
    for cx, cy, a0 in ((x + w - r, y + r, -90), (x + w - r, y + h - r, 0), (x + r, y + h - r, 90), (x + r, y + r, 180)):
        out += [[cx + r * math.cos(math.radians(a0) + math.pi / 2 * i / n), cy + r * math.sin(math.radians(a0) + math.pi / 2 * i / n)] for i in range(n + 1)]
    return I.simplify(I.ccw([I.rp(p) for p in out]))


def box(w, h, x=0.0, y=0.0):
    return I.ccw([[x, y], [x + w, y], [x + w, y + h], [x, y + h]])


def part(name, x, y, rot=0, side="top", w=4, h=3, height=1.5, **kw):
    return dict({"key": "key-" + name, "kind": "component", "name": name, "x": x, "y": y, "rot": rot, "side": side, "height": height, "pkg": "P", "poly": box(w, h, -w / 2, -h / 2)}, **kw)


def hole(name, x, y, d=3.2, **kw):
    return dict({"key": "key-" + name, "kind": "hole", "name": name, "x": x, "y": y, "d": d, "plated": False}, **kw)


def board(outline=None):
    return [{"key": "BOARD", "kind": "board", "name": "Board", "poly": outline or rounded(60, 40, 3, 100, 80), "thickness": 1.6},
            {"key": "CUTOUT_1", "kind": "cutout", "name": "Cutout 1", "poly": rounded(10, 6, 1, 125, 95)},
            hole("H1", 105, 85), hole("H2", 155, 85), hole("H3", 105, 115), hole("H4", 155, 115),
            part("U1", 120, 90, 30), part("J1", 101, 100, 90, w=8, h=6, height=3.2), part("C1", 140, 110, -45, "bottom", w=2, h=1, height=0.8, heightGuess=True),
            {"key": "key-KO", "kind": "keepout", "name": "Antenna", "poly": box(12, 8, 140, 84), "keepout": "route", "z0": -1.6, "z1": 10}]


class Fusion(unittest.TestCase):
    """Fusion with the add-in installed as the zip has it, and a Junction with one project."""

    PROJECTS = 1

    @staticmethod
    def forget(back=()):
        """Take the add-in's modules out of Python, and put the ones of the tests back."""
        for n in [n for n in sys.modules if n.split(".")[0] in ("Junction", "junction_mcad")]:
            del sys.modules[n]
        sys.modules.update(back)

    def setUp(self):
        self.addCleanup(self.forget, {n: m for n, m in sys.modules.items() if n.split(".")[0] == "junction_mcad"})
        self.tmp = tempfile.mkdtemp(prefix="junction-fusion-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.dir = os.path.join(self.tmp, "Junction")
        shutil.copytree(os.path.join(MCAD, "fusion", "Junction"), self.dir, ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copytree(os.path.join(MCAD, "junction_mcad"), os.path.join(self.dir, "junction_mcad"), ignore=shutil.ignore_patterns("__pycache__"))
        self.board = Board(board())
        self.junction = FakeJunction({"enclosure-test": self.board, "other": Board(board(rounded(70, 45, 2, 98, 78)))})
        self.addCleanup(self.junction.close)
        F.start_fusion()
        self.doc = F.new_design()
        self.boxes_read = 0
        self.expect = []          # faults a test makes on purpose
        self.load()
        self.J.C.CONFIG = os.path.join(self.tmp, "home", "mcad.json")
        self.J.C.set_server(self.junction.url)
        self.opened = []
        self.J.webbrowser = type("W", (), {"open": staticmethod(self.browser)})
        self.allow = True

    def load(self):
        """Fusion starts the add-in: a new module, then run()."""
        self.forget()
        sys.path.insert(0, self.dir)
        try:
            self.J = importlib.import_module("Junction")
        finally:
            sys.path.remove(self.dir)
        self.J.run({"IsApplicationStartup": True})

    def tearDown(self):
        self.J.stop({"IsApplicationClosing": True})
        self.assertEqual(RIG.faults, self.expect)
        self.assertEqual(RIG.pumped, 0, "adsk.doEvents must not be used in a loop")
        self.assertEqual([t.name for t in threading.enumerate() if t.name == "Junction" and not self.settled(t)], [])

    @staticmethod
    def settled(t):
        t.join(10)
        return not t.is_alive()

    # -- the person
    def browser(self, url):
        self.opened.append(url)
        if self.allow:
            threading.Thread(target=self.junction.allow, args=(url,), daemon=True).start()
        return True

    def boxes(self):
        """The messages shown since the last look."""
        new, self.boxes_read = RIG.boxes[self.boxes_read:], len(RIG.boxes)
        return new

    def signed_in(self):
        self.J.C.remember(self.junction.url, self.junction.token())

    def open_pull(self):
        """Press Pull; the dialog with the project is open then."""
        F.press(PULL)
        self.assertTrue(F.idle(lambda: F.running() is not None and F.field("project") is not None), RIG.boxes)
        return F.running()

    def pull(self, answers=()):
        RIG.answers = list(answers)
        self.last = self.open_pull()
        self.assertTrue(F.ok())
        self.assertEqual(RIG.answers, [], "a question was not asked")
        return self.boxes()

    def push(self, now=False):
        F.press(PUSH)
        if now:
            F.set_input(F.field("now"), True)
        self.assertTrue(F.ok(), RIG.boxes)
        return self.boxes()

    # -- what is in the design
    def cad(self):
        return self.J.FusionCad(adsk.fusion.Design.cast(adsk.core.Application.get().activeProduct))

    def pcb(self):
        return self.cad().pcb()

    def occ(self, name):
        comp = self.pcb()
        return next(o for o in comp.occurrences if o.component.name == name)

    def sketch(self, name="Junction board outline"):
        return next(s for s in self.pcb().sketches if s.name == name)

    def check_design(self, items=None):
        """The design is the board: every item read back is the item, and the solids are as big as they should be."""
        items = self.board.items if items is None else items
        cad = self.cad()
        d = I.diff_items(items, cad.read_items(items))
        self.assertEqual((d["added"], d["removed"], [(c["now"]["name"], c["what"]) for c in d["changed"]]), ([], [], []))
        doc = adsk.core.Application._it._doc_now
        self.assertEqual(doc._design._sick() if cad.parametric else [], [])
        def size(kind):
            return sum(abs(I.area(self.J.flat(self.J.item_segs(i)))) for i in items if i["kind"] == kind)
        want = size("board") - size("cutout") - sum(math.pi * i["d"] ** 2 / 4 for i in items if i["kind"] == "hole")
        t = next(i["thickness"] for i in items if i["kind"] == "board")
        comp = cad.pcb()
        with inside():
            solid = [b for b in comp._bodies if b._here()]
        self.assertEqual(len(solid), 1)
        self.assertAlmostEqual(solid[0]._volume() * 1000, want * t, delta=0.02 * t + want * t * 1e-5)
        for i in items:
            if i["kind"] == "component":
                o = self.occ(i["name"])
                with inside():
                    b = [b for b in o._comp._bodies if b._here()]
                self.assertEqual(len(b), 1, i["name"])
                self.assertAlmostEqual(b[0]._volume() * 1000, abs(I.area(i["poly"])) * i["height"], places=3)

    def move(self, name, x=None, y=None, rot=None, side=None, lift=0.0):
        """The person drags a part (board millimetres)."""
        it = dict(next(i for i in self.cad().read_items(self.board.baseline) if i["name"] == name))
        for k, v in (("x", x), ("y", y), ("rot", rot), ("side", side)):
            if v is not None:
                it[k] = v
        with RIG.person("move " + name):
            m = self.cad().matrix(it, 1.6 + lift)
            self.occ(name).transform2 = m


class StartAndStop(Fusion):
    def test_buttons_come_and_go(self):
        for _ in range(3):
            for cid, name, _tip in self.J.CMDS:
                self.assertTrue(F.button(cid)._definition._valid(), name)
            tabs = adsk.core.Application._it._userInterface._workspaces._items[0]._tabs
            self.assertEqual([len(t._toolbarPanels._items) for t in tabs], [1, 1])
            self.assertEqual([len(p._controls._items) for t in tabs for p in t._toolbarPanels._items], [3, 3])
            self.J.stop({})
            self.assertEqual([len(t._toolbarPanels._items) for t in tabs], [0, 0])
            ui = adsk.core.Application._it._userInterface
            self.assertEqual([d._id for d in ui._commandDefinitions._items], ["SelectCommand"])
            self.assertEqual(adsk.core.Application._it._events, {})
            self.assertFalse(any(n.startswith("junction_mcad") for n in sys.modules))
            self.load()
        self.assertEqual(RIG.boxes, [])
        self.J.C.CONFIG = os.path.join(self.tmp, "home", "mcad.json")

    def test_started_twice_without_a_stop(self):
        """An add-in that broke leaves its buttons; the next start has to clear them away."""
        self.J.run({})
        self.assertEqual(RIG.boxes, [])
        self.assertTrue(F.button(PULL)._definition._valid())

    def test_the_manifest(self):
        import json
        with open(os.path.join(self.dir, "Junction.manifest"), encoding="utf-8") as f:
            m = json.load(f)
        self.assertEqual((m["type"], m["autodeskProduct"], m["supportedOS"], m["runOnStartup"]), ("addin", "Fusion360", "windows|mac", True))


class SignIn(Fusion):
    def test_the_first_pull_signs_in_and_goes_on(self):
        self.allow = False
        RIG.answers = [True]
        self.assertIsNone(F.press(PULL))
        self.assertTrue(F.idle(lambda: F.running() is not None and self.opened and "Open it here" in F.field("text")._html))
        self.assertIn("Press <b>Allow</b>", F.field("text")._html)
        self.assertIn(self.opened[0].replace("&", "&amp;"), F.field("text")._html)
        self.assertFalse(F.ok(), "the waiting window has no OK")
        self.junction.allow(self.opened[0])
        self.assertTrue(F.idle(lambda: F.running() is not None and F.field("project") is not None))
        self.assertEqual(F.field("project")._chosen._word, "enclosure-test")
        self.assertIn("first pull", F.field("info")._html)
        self.assertTrue(F.ok())
        self.assertEqual(self.boxes()[-1], "The board is here: 10 items.")
        self.check_design()

    def test_cancel_ends_the_waiting(self):
        self.allow = False
        RIG.answers = [True]
        F.press(PULL)
        self.assertTrue(F.idle(lambda: F.running() is not None and self.opened))
        port = int(self.opened[0].split("127.0.0.1%3A")[1].split("%2F")[0])
        F.cancel()
        self.assertIsNone(self.J.Task.now)
        import socket
        end = time.time() + 3
        closed = False
        while not closed and time.time() < end:
            s = socket.socket()
            closed = s.connect_ex(("127.0.0.1", port)) != 0
            s.close()
            time.sleep(0.02)
        self.assertTrue(closed, "the add-in still listens")
        F.idle()
        self.assertIsNone(F.running())
        self.assertEqual(len(RIG.boxes), 1, RIG.boxes)     # only the question
        # and again, this time to the end
        self.allow = True
        RIG.answers = [True]
        F.press(PULL)
        self.assertTrue(F.idle(lambda: F.running() is not None and F.field("project") is not None))
        self.assertEqual(len(self.opened), 2)

    def test_a_second_press_replaces_the_first_sign_in(self):
        self.allow = False
        for n in (1, 2):
            RIG.answers = [True]
            F.press(PULL)
            self.assertTrue(F.idle(lambda: F.running() is not None and len(self.opened) == n))
        self.assertTrue(F.idle(lambda: sum(t.name == "Junction" for t in threading.enumerate()) == 1))     # the first one has ended
        self.junction.allow(self.opened[1])
        self.assertTrue(F.idle(lambda: F.running() is not None and F.field("project") is not None))

    def test_no_thanks(self):
        RIG.answers = [False]
        F.press(PULL)
        F.idle()
        self.assertEqual((F.running(), len(RIG.boxes), self.opened), (None, 1, []))

    def test_settings(self):
        F.press(SETTINGS)
        self.assertEqual(F.field("who")._html, "Not signed in.")
        self.assertTrue(F.ok())
        self.assertTrue(F.idle(lambda: len(RIG.boxes) == 1))
        self.assertEqual(self.boxes(), ["Signed in to %s as ada." % self.junction.url])
        F.press(SETTINGS)
        self.assertEqual(F.field("who")._html, "Signed in as ada.")
        F.set_input(F.field("signin"), True)
        F.set_input(F.field("signout"), True)
        self.assertFalse(F.field("signin")._value)
        F.ok()
        self.assertEqual(self.boxes(), ["Signed out of %s." % self.junction.url])
        self.assertFalse(self.J.C.settings()["signed_in"])

    def test_revoked(self):
        """Junction does not take the token any more: the add-in offers to sign in, and goes on."""
        self.signed_in()
        self.pull()
        self.junction.tokens.clear()
        RIG.answers = [True]
        F.press(PULL)
        self.assertTrue(F.idle(lambda: F.running() is not None and F.field("project") is not None))
        self.assertIn("sign in again", self.boxes()[0])
        # and while a dialog is open
        self.junction.tokens.clear()
        self.move("U1", x=122)
        F.cancel()
        RIG.answers = [True]
        F.press(PUSH)
        self.assertTrue(F.ok())
        self.assertTrue(F.idle(lambda: F.running() is not None and F.field("now") is not None))
        self.assertTrue(F.ok())
        self.assertIn("Sent 1 change to Junction for review", self.boxes()[-1])


class PullAndPush(Fusion):
    def setUp(self):
        super().setUp()
        self.signed_in()

    def test_the_first_pull_is_one_undo_step(self):
        self.pull()
        self.check_design()
        self.assertEqual([s.name for s in self.doc._undo], ["Pull from Junction"])
        sk = self.sketch()
        self.assertEqual(sorted(type(c).__name__ for c in sk.sketchCurves), ["SketchArc"] * 8 + ["SketchCircle"] * 4 + ["SketchLine"] * 8)
        self.assertFalse(self.occ("U1").isGroundToParent)
        F.undo(self.doc)
        self.assertEqual(self.doc._design._rootComponent._occs, [])
        self.assertIsNone(self.cad().load_state())

    def test_nothing_new_changes_nothing(self):
        self.pull()
        steps = len(self.doc._design.__dict__["_timeline"]._steps)
        self.open_pull()
        self.assertIn("Nothing changed on the board", F.field("info")._html)
        F.ok()
        self.assertEqual(len(self.doc._design.__dict__["_timeline"]._steps), steps)
        self.assertEqual(self.board.told, [])
        F.press(PUSH)
        self.assertIn("Nothing has changed here", F.field("changes")._html)
        self.assertFalse(F.ok())
        F.cancel()

    def test_take_and_reject(self):
        self.pull()
        self.board.change("U1", x=121)
        self.board.change("J1", y=101, rot=180)
        self.board.drop("H4")
        self.open_pull()
        self.assertEqual([r[1:] for r in F.rows()], [("U1", "moved from (120, 90) to (121, 90) mm"), ("J1", "moved from (101, 100) to (101, 101) mm, turned from 90° to 180°"), ("H4", "removed")])
        F.tick(1, False)
        F.ok()
        self.assertIn("2 changes taken, 1 rejected (Junction was told)", self.boxes()[-1])
        self.assertEqual(sorted(self.board.told), [("H4", True), ("J1", False), ("U1", True)])
        self.check_design([dict(i, y=100, rot=90) if i["name"] == "J1" else i for i in self.board.items])

    def test_moves_of_the_person_go_to_review(self):
        self.pull()
        self.move("U1", x=123.4567, y=91)
        self.move("J1", rot=0)
        self.move("C1", side="top")
        F.press(PUSH)
        text = F.field("changes")._html
        for want in ("U1 moved from (120, 90) to (123.4567, 91) mm", "J1 turned from 90° to 0°", "C1 to the top side"):
            self.assertIn(want, text)
        F.ok()
        self.assertIn("Sent 3 changes to Junction for review", self.boxes()[-1])
        self.assertEqual(len(self.board.held["changes"]), 3)
        # Junction takes one of them; the pull asks first, for the others go back
        self.board.review(lambda c: c["item"]["name"] == "U1")
        self.pull()
        self.check_design()
        self.assertEqual(self.board.named("U1")["x"], 123.4567)

    def test_waiting_for_review(self):
        self.pull()
        self.move("U1", x=123)
        self.push()
        RIG.answers = [False]
        self.open_pull()
        self.assertIn("1 change sent to Junction still waits for review", F.field("info")._html)
        F.ok()
        self.assertIn("Pull anyway?", self.boxes()[-1])
        self.assertAlmostEqual(self.occ("U1").transform2.getAsCoordinateSystem()[0].x, 12.3)

    def test_take_them_now(self):
        self.pull()
        self.move("U1", x=123)
        self.assertEqual(self.push(now=True), ["Junction took 1 of 1 change."])
        self.assertEqual(self.board.named("U1")["x"], 123)
        self.check_design()
        F.press(PUSH)
        self.assertIn("Nothing has changed here", F.field("changes")._html)
        F.cancel()

    def test_local_changes_are_not_lost_without_asking(self):
        self.pull()
        self.move("U1", x=123)
        asked = []
        self.pull([lambda t: asked.append(t) or True])
        self.assertIn("1 change made here has not been pushed", asked[0])
        self.check_design()

    def test_another_command_does_not_send(self):
        """Fusion runs an open command when another one is started, unless it is told not to."""
        self.pull()
        self.move("U1", x=123)
        F.press(PUSH)
        F.press(SETTINGS)
        F.cancel()
        self.assertIsNone(self.board.held)

    def test_notes_on_tilted_and_lifted_parts(self):
        self.pull()
        self.move("U1", lift=2)
        with RIG.person("tilt"):
            m = adsk.core.Matrix3D.create()
            s = math.sqrt(0.5)
            m.setWithCoordinateSystem(adsk.core.Point3D.create(10.1, -10.0, 0.16), adsk.core.Vector3D.create(1, 0, 0), adsk.core.Vector3D.create(0, s, s), adsk.core.Vector3D.create(0, -s, s))
            self.occ("J1").transform2 = m
        F.press(PUSH)
        self.assertIn("U1 is 2 mm off the board", F.field("changes")._html)
        self.assertIn("J1 is tilted", F.field("changes")._html)
        F.cancel()

    def test_holes_outside_the_outline_are_not_reported(self):
        """Tooling holes beside the board, and one on its edge: nobody touched them, so nothing is sent."""
        self.board.add(hole("T1", 90, 70))
        self.board.add({"key": "CUTOUT_9", "kind": "cutout", "name": "Cutout 9", "poly": box(3, 3, 90, 90)})
        self.pull()
        F.press(PUSH)
        self.assertIn("Nothing has changed here", F.field("changes")._html)
        F.cancel()
        self.move("U1", x=123)
        with RIG.person("draw"):
            self.sketch().sketchCurves.sketchCircles.addByCenterRadius(adsk.core.Point3D.create(13.0, -11.5, 0), 0.125)
        F.press(PUSH)
        self.assertEqual(F.field("changes")._html.count("<br>"), 1, F.field("changes")._html)
        F.cancel()

    def test_a_round_board(self):
        """A circle travels as 48 chords whatever its size; it is one circle here, and no change on the way back."""
        c = [I.rp([130 + 40 * math.cos(2 * math.pi * i / 48), 100 + 40 * math.sin(2 * math.pi * i / 48)]) for i in range(48)]
        self.board.change("Board", poly=I.simplify(I.ccw(c)))
        self.pull()
        self.assertEqual(sum(1 for c in self.sketch().sketchCurves if adsk.fusion.SketchCircle.cast(c)), 5)
        self.check_design()
        F.press(PUSH)
        self.assertIn("Nothing has changed here", F.field("changes")._html)
        F.cancel()

    def test_two_projects(self):
        self.pull()
        self.open_pull()
        F.set_input(F.field("project"), "other")
        self.assertIn("first pull", F.field("info")._html)
        RIG.answers = [lambda t: "linked to another Junction project" in t]
        F.ok()
        other = self.junction.projects["other"]
        self.check_design(other.items)

    def test_a_project_with_two_boards(self):
        """The list of boards is there for such a project only, and the design stays linked to the board that was chosen."""
        self.pull()
        self.assertFalse(F.field("board", self.last)._isVisible)
        small = Board(board(rounded(30, 20, 2, 100, 80))[:1] + [part("U7", 110, 90)])
        self.junction.projects["other"] = {"left/pcb.kicad_pcb": Board(board()), "right/pcb.kicad_pcb": small, "main.kicad_pcb": Board(board())}
        self.doc = F.new_design()
        self.open_pull()
        F.set_input(F.field("project"), "other")
        self.assertTrue(F.field("board")._isVisible)
        self.assertEqual(F.field("board").selectedItem.name, "main.kicad_pcb")
        F.set_input(F.field("board"), "right/pcb.kicad_pcb")
        self.assertIn("first pull", F.field("info")._html)
        F.ok()
        self.check_design(small.items)
        self.assertIsNone(self.junction.projects["other"]["main.kicad_pcb"].baseline)
        small.change("U7", x=112)
        self.open_pull()        # the next pull shows the same board by itself
        self.assertEqual(F.field("board").selectedItem.name, "right/pcb.kicad_pcb")
        self.assertEqual(F.rows(), [(True, "U7", "moved from (110, 90) to (112, 90) mm")])
        F.ok()
        self.board = small
        self.move("U7", x=114)
        self.assertIn("for review", self.push()[-1])
        self.assertEqual(len(small.held["changes"]), 1)
        # that board is deleted in Junction: the window says so and shows the one that is left
        del self.junction.projects["other"]["right/pcb.kicad_pcb"]
        del self.junction.projects["other"]["left/pcb.kicad_pcb"]
        self.open_pull()
        self.assertIn("is no longer in other", F.field("info")._html)
        self.assertIn("first pull", F.field("info")._html)
        self.assertFalse(F.field("board")._isVisible)
        RIG.answers = [lambda t: "linked to another Junction board" in t]
        F.ok()
        self.check_design(self.junction.projects["other"]["main.kicad_pcb"].items)

    def test_a_project_without_a_board_comes_first(self):
        """It is no reason not to open the window: another project can be chosen in it."""
        self.junction.projects = dict([("a case", {})] + list(self.junction.projects.items()))
        self.open_pull()
        self.assertEqual(F.field("project").selectedItem.name, "a case")
        self.assertIn("no board", F.field("info")._html)
        self.assertFalse(F.ok())
        F.set_input(F.field("project"), "enclosure-test")
        self.assertIn("first pull", F.field("info")._html)
        F.ok()
        self.check_design()

    def test_somebody_elses_changes_wait(self):
        """A push would replace what another person sent: it asks."""
        self.pull()
        self.move("U1", x=121)
        self.push()
        self.board.sender = "grace"
        self.move("U1", x=122)
        RIG.answers = [lambda t: "sent by grace" in t and False]
        F.press(PUSH)
        F.ok()
        self.assertEqual(self.board.held["changes"][0]["item"]["x"], 121)
        RIG.answers = [True]
        self.assertIn("for review", self.push()[-1])
        self.assertEqual(self.board.held["changes"][0]["item"]["x"], 122)

    def test_a_part_held_by_a_joint(self):
        self.pull()
        with inside():
            self.occ("U1").__dict__["_stuck"] = True
        self.board.change("U1", x=130)
        self.assertIn("U1 could not be moved to its place", self.pull()[-1])


class InPlace(Fusion):
    """An enclosure built on the board keeps what it is built on."""

    def setUp(self):
        super().setUp()
        self.signed_in()
        self.pull()
        comp = self.pcb()
        self.curves = [c for c in self.sketch().sketchCurves]
        self.body = comp.bRepBodies.item(0)
        self.occs = {o.component.name: o for o in comp.occurrences}
        self.ext = comp.features.extrudeFeatures.item(0)

    def kept(self):
        return sum(c.isValid for c in self.curves)

    def after(self):
        self.check_design()
        self.assertTrue(self.body.isValid)
        self.assertTrue(self.ext.isValid)

    def test_a_longer_board(self):
        self.board.change("Board", poly=rounded(66, 40, 3, 100, 80))
        self.board.change("Cutout 1", poly=rounded(10, 6, 1, 127, 97))
        self.board.change("H2", x=161, d=3.4)
        self.pull()
        self.after()
        self.assertEqual(self.kept(), 20)          # every curve is the one of before

    def test_a_thicker_board(self):
        self.board.change("Board", thickness=0.8)
        self.pull()
        self.after()
        self.assertEqual(self.kept(), 20)
        self.assertEqual(self.board.named("Board")["thickness"], 0.8)

    def test_other_corners(self):
        """The corner radius changes: the arcs may be new, the four long edges stay."""
        self.board.change("Board", poly=rounded(60, 40, 5, 100, 80))
        self.pull()
        self.after()
        lines = [c for c in self.curves if adsk.fusion.SketchLine.cast(c)]
        self.assertTrue(all(c.isValid for c in lines))

    def test_a_notch(self):
        """A new shape: curves that are the same on both sides stay."""
        p = rounded(60, 40, 3, 100, 80)
        i = next(i for i in range(len(p)) if abs(p[i][1] - 120) < 1e-9 and abs(p[(i + 1) % len(p)][1] - 120) < 1e-9)
        a = p[i][0] > p[(i + 1) % len(p)][0]
        notch = [[135, 120], [135, 112], [120, 112], [120, 120]]
        self.board.change("Board", poly=p[:i + 1] + (notch if a else notch[::-1]) + p[i + 1:])
        self.pull()
        self.after()
        self.assertEqual(self.kept(), 19)

    def test_holes_come_and_go(self):
        self.board.drop("H1")
        self.board.add(hole("H5", 130, 86, 2.2))
        self.board.add({"key": "CUTOUT_2", "kind": "cutout", "name": "Cutout 2", "poly": [[c[0] + 110, c[1] + 110] for c in I.circle_pts([0, 0], 5, 48)]})
        self.board.items = [dict(i, poly=I.simplify(I.ccw([I.rp(q) for q in i["poly"]]))) if i["name"] == "Cutout 2" else i for i in self.board.items]
        self.pull()
        self.after()
        self.assertEqual(self.kept(), 19)
        self.assertEqual(sum(1 for c in self.sketch().sketchCurves if adsk.fusion.SketchCircle.cast(c)), 5)

    def test_parts_stay_the_same_parts(self):
        self.board.change("U1", poly=box(5, 3, -2.5, -1.5), height=2.5)
        self.board.change("J1", side="bottom", poly=box(8, 6, -4, -2))
        self.board.change("C1", name="C101", x=141)
        self.pull()
        self.assertTrue(all(o.isValid for o in self.occs.values()))
        self.assertEqual(sorted(o.component.name for o in self.occs.values()), ["C101", "J1", "U1"])
        self.after()

    def test_parts_come_and_go(self):
        self.board.drop("J1")
        self.board.add(part("R1", 130, 112, 15, w=2, h=1, height=0.5))
        self.board.change("U1", x=121)
        self.pull()
        self.after()
        self.assertTrue(self.occs["U1"].isValid)
        self.assertFalse(self.occs["J1"].isValid)

    def test_keepouts(self):
        sk = self.sketch("Keep-out: Antenna [route]")
        self.board.change("Antenna", poly=box(14, 8, 138, 84), name="Aerial", keepout="component")
        self.pull()
        self.after()
        self.assertTrue(sk.isValid)
        self.assertEqual(sk.name, "Keep-out: Aerial [component]")
        self.board.drop("Aerial")
        self.pull()
        self.after()
        self.assertFalse(sk.isValid)

    def test_the_outline_changed_here_and_pulled_over(self):
        """The person drags an edge, does not send it, and pulls: the board's outline is back."""
        line = next(c for c in self.curves if adsk.fusion.SketchLine.cast(c) and abs(c.startSketchPoint.geometry.x - c.endSketchPoint.geometry.x) < 1e-6 and c.startSketchPoint.geometry.x > 15.9)
        with RIG.person("drag the edge"):
            for p in (line.startSketchPoint, line.endSketchPoint):
                p.move(adsk.core.Vector3D.create(0.4, 0.0, 0.0))
        self.pull([True])
        self.after()

    def test_a_constraint_of_the_person(self):
        """A corner the person fixed does not move: the outline is drawn anew, and is right."""
        sk = self.sketch()
        with inside():
            line = next(c for c in self.curves if type(c).__name__ == "SketchLine")
            sk._held.append(line._a)
        self.board.change("Board", poly=rounded(66, 44, 3, 100, 80))
        self.pull()
        self.after()


class DrawnHere(Fusion):
    """Changes the person makes in the sketches."""

    def setUp(self):
        super().setUp()
        self.signed_in()
        self.pull()

    def test_an_edge_moved(self):
        with inside():
            pts = []
            for c in self.sketch()._curves:
                pts += [p for p in c._points() if p._at[0] > 15.69 and self.J.attr(c, "key") == "BOARD" and not any(p == q for q in pts)]
        with RIG.person("drag"):        # the whole edge with its corners at once, as with the mouse
            for p in pts:
                p._put("_at", (p._at[0] + 0.5, p._at[1]))
            self.sketch()._changed()
        got = next(i for i in self.cad().read_items(self.board.baseline) if i["kind"] == "board")
        self.assertAlmostEqual(max(p[0] for p in got["poly"]), 165, places=3)
        self.push()
        self.assertEqual([c["item"]["kind"] for c in self.board.held["changes"]], ["board"])
        self.board.review(lambda c: True)
        self.pull()
        self.check_design()

    def test_a_hole_a_slot_and_a_keepout(self):
        sk = self.sketch()
        with RIG.person("draw"):
            c = sk.sketchCurves.sketchCircles.addByCenterRadius(adsk.core.Point3D.create(13.0, -11.5, 0), 0.125)
            comp = self.pcb()
            ko = comp.sketches.add(comp.xYConstructionPlane)
            ko.name = "Keep-out: Boss [component]"
            a = ko.sketchCurves.sketchLines
            pts = [adsk.core.Point3D.create(x, y, 0) for x, y in ((11, -9), (12, -9), (12, -10), (11, -10))]
            first = last = a.addByTwoPoints(pts[0], pts[1])
            last = a.addByTwoPoints(last.endSketchPoint, pts[2])
            last = a.addByTwoPoints(last.endSketchPoint, pts[3])
            a.addByTwoPoints(last.endSketchPoint, first.startSketchPoint)
        F.press(PUSH)
        self.assertIn("New hole MCAD hole 1", F.field("changes")._html)
        self.assertIn("New keep-out Boss", F.field("changes")._html)
        F.ok()
        self.board.review(lambda c: True)
        self.assertEqual(self.board.named("MCAD hole 1")["d"], 2.5)
        self.pull()
        self.check_design()
        self.assertTrue(c.isValid and ko.isValid)          # what was drawn here is now the board's
        F.press(PUSH)
        self.assertIn("Nothing has changed here", F.field("changes")._html)
        F.cancel()

    def test_a_rejected_hole_goes_away(self):
        with RIG.person("draw"):
            c = self.sketch().sketchCurves.sketchCircles.addByCenterRadius(adsk.core.Point3D.create(13.0, -11.5, 0), 0.125)
        self.push()
        self.board.review(lambda c: False)
        self.pull()
        self.check_design()
        self.assertFalse(c.isValid)

    def test_a_curve_that_is_no_arc(self):
        """An edge turned into a spline travels as points."""
        sk = self.sketch()
        line = next(c for c in sk.sketchCurves if adsk.fusion.SketchLine.cast(c) and min(c.startSketchPoint.geometry.x, c.endSketchPoint.geometry.x) > 15.9)
        with RIG.person("spline"):
            with inside():
                a, b = line._a, line._b
            with_ends = adsk.fusion.SketchFittedSpline(sk._doc, a=a, b=b, high=0.2, sketch=sk._handle(), isConstruction=False, isReference=False)
            sk._insert(sk._curves, len(sk._curves), with_ends, "a spline")
            line.deleteMe()
        got = next(i for i in self.cad().read_items(self.board.baseline) if i["kind"] == "board")
        self.assertGreater(abs(abs(I.area(got["poly"])) - abs(I.area(self.board.named("Board")["poly"]))), 20)
        self.push()
        self.board.review(lambda c: True)
        self.pull()
        self.check_design()

    def test_an_outline_that_is_open(self):
        """An edge was deleted: nothing is sent, and a pull brings the outline back."""
        line = next(c for c in self.sketch().sketchCurves if adsk.fusion.SketchLine.cast(c) and self.J.attr(c, "key") == "BOARD")
        with RIG.person("delete"):
            line.deleteMe()
        F.press(PUSH)
        self.assertIn("The outline of the board is not closed", F.field("changes")._html)
        self.assertFalse(F.ok())
        F.cancel()
        self.pull([True])
        self.check_design()

    def test_the_outline_sketch_deleted(self):
        with RIG.person("delete"):
            self.sketch().deleteMe()
        F.press(PUSH)
        self.assertIn("is gone here", F.field("changes")._html)
        self.assertFalse(F.ok())
        F.cancel()
        self.pull()
        self.check_design()

    def test_the_outline_is_open_in_junction(self):
        """Somebody edits the outline there just now: the board here stays, and nothing is sent or lost because of it."""
        whole = self.board.items
        self.board.items = [i for i in whole if i["kind"] not in ("board", "cutout")]
        self.assertIn("The one here stays as it was", self.pull()[-1])
        self.assertEqual(self.pcb().bRepBodies.count, 1)
        F.press(PUSH)
        self.assertIn("Nothing has changed here", F.field("changes")._html)
        F.cancel()
        self.board.items = whole
        self.pull()
        self.check_design()

    def test_save_and_reopen(self):
        """What the file keeps is enough: attributes, no Python objects."""
        self.move("U1", x=123)
        with RIG.person("capture"):
            adsk.core.Application.get().activeProduct.snapshots.add()
        self.doc = F.save_and_reopen(self.doc)
        self.push()
        self.board.review(lambda c: True)
        self.board.change("Board", poly=rounded(62, 40, 3, 100, 80))
        self.pull()
        self.check_design()

    def test_the_board_moved_into_another_component(self):
        d = self.doc._design
        with inside():
            root = d._rootComponent
            o = root._occs[0]
            box_ = adsk.fusion.Component(self.doc, "Electronics")
            outer = adsk.fusion.Occurrence(self.doc, comp=box_, of=root, matrix=adsk.core.Matrix3D.create(), isGroundToParent=False, isReferencedComponent=False, stuck=False)
            outer._kept, outer._step_ = outer._matrix, o._step_
            root._occs[:] = [outer]
            box_._occs = [o]
        self.board.change("U1", x=121)
        self.pull()
        self.assertEqual(len(d._rootComponent._occs), 1)
        self.check_design()


class OtherDesigns(Fusion):
    def setUp(self):
        super().setUp()
        self.signed_in()

    def message(self, cid=PULL):
        F.press(cid)
        F.idle()
        self.assertIsNone(F.running())
        return self.boxes()

    def test_nothing_open(self):
        F.close(self.doc)
        for cid in (PULL, PUSH):
            self.assertEqual(self.message(cid), ["Open a design first."])
        self.assertIsNotNone(F.press(SETTINGS))
        F.cancel()

    def test_a_drawing_and_the_manufacture_workspace(self):
        for front in (adsk.core.Product(self.doc, productType="DrawingProductType"), adsk.cam.CAM(self.doc, productType="CAMProductType")):
            self.doc._front = front
            for cid in (PULL, PUSH):
                self.assertIn("Switch to the Design workspace first", self.message(cid)[0])

    def test_a_sketch_is_open(self):
        self.pull()
        self.doc._design._activeEditObject = self.sketch()
        for cid in (PULL, PUSH):
            self.assertEqual(self.message(cid), ["Finish the sketch you are editing first."])

    def test_the_timeline_is_rolled_back(self):
        self.pull()
        with RIG.person("roll"):
            adsk.core.Application.get().activeProduct.timeline.markerPosition = 2
        for cid in (PULL, PUSH):
            self.assertIn("The timeline is rolled back", self.message(cid)[0])

    def test_push_before_any_pull(self):
        self.assertIn("Pull a board from Junction first", self.message(PUSH)[0])

    def test_a_part_design_becomes_hybrid(self):
        self.doc = F.new_design(intent="Part")
        self.pull([False])
        self.assertEqual(self.doc._undo, [])
        self.pull([lambda t: "Turn it into a hybrid design?" in t])
        self.check_design()
        self.assertEqual(self.doc._design._designIntent, adsk.fusion.DesignIntentTypes.HybridDesignIntentType)
        F.undo(self.doc)
        self.assertEqual(self.doc._design._designIntent, adsk.fusion.DesignIntentTypes.PartDesignIntentType)

    def test_an_assembly_design(self):
        self.doc = F.new_design(intent="Assembly")
        self.assertIn("This is an assembly design", self.message()[0])
        self.assertEqual(self.board.calls, [])

    def test_a_design_without_history(self):
        """No timeline and no features: the solids are made again where the outline changed, the rest stays."""
        self.doc = F.new_design(kind="Direct")
        self.pull()
        self.check_design()
        u1 = self.occ("U1")
        self.board.change("Board", poly=rounded(66, 40, 3, 100, 80), thickness=1.2)
        self.board.change("U1", x=121, height=2.0)
        self.pull()
        self.check_design()
        self.assertTrue(u1.isValid)
        self.move("U1", x=125)
        self.push()
        self.assertEqual(len(self.board.held["changes"]), 1)

    def test_an_older_fusion(self):
        """Before 2024: no design intents, no grounding to the parent."""
        RIG.hidden = {"fusion.Design.designIntent", "fusion.Occurrence.isGroundToParent"}
        self.pull()
        self.check_design()

    def test_no_projects(self):
        self.junction.projects.clear()
        F.press(PULL)
        self.assertTrue(F.idle(lambda: bool(RIG.boxes)))
        self.assertIn("no Junction projects yet", self.boxes()[0])

    def test_a_board_without_an_outline(self):
        self.board.items = [i for i in self.board.items if i["kind"] == "component"]
        self.assertIn("no closed outline", self.pull()[-1])


class Trouble(Fusion):
    def setUp(self):
        super().setUp()
        self.signed_in()

    def test_offline(self):
        self.junction.close()
        self.junction.close = lambda: None
        F.press(PULL)
        self.assertTrue(F.idle(lambda: bool(RIG.boxes)))
        self.assertIn("could not be reached", self.boxes()[0])
        self.assertIsNone(F.running())
        self.assertEqual(self.doc._undo, [])

    def test_offline_when_ok_is_pressed(self):
        self.open_pull()
        self.junction.srv.shutdown()
        self.junction.srv.server_close()
        self.junction.close = lambda: None
        F.ok()
        self.assertIn("could not be reached", self.boxes()[0])
        self.assertEqual(self.doc._undo, [])

    def test_a_slow_answer_shows_a_window_with_cancel(self):
        self.junction.slow = 1.5
        F.press(PULL)
        self.assertTrue(F.idle(lambda: F.running() is not None))
        self.assertIn("Asking 127.0.0.1", F.field("text")._html)
        F.cancel()
        self.assertIsNone(self.J.Task.now)
        time.sleep(1.8)
        F.idle()
        self.assertEqual((F.running(), RIG.boxes), (None, []))

    def test_no_answer_at_all(self):
        """Fusion never waits longer than the add-in's patience."""
        self.open_pull()
        self.J.PATIENCE = 0.3
        self.junction.slow = 1.2
        t = time.time()
        F.ok()
        self.assertLess(time.time() - t, 1)
        self.assertIn("did not answer within", self.boxes()[0])
        self.assertEqual(self.doc._undo, [])
        time.sleep(1.2)

    def test_the_document_is_closed_while_junction_is_asked(self):
        self.junction.slow = 0.3
        F.press(PULL)
        F.close(self.doc)
        self.assertTrue(F.idle(lambda: bool(RIG.boxes)))
        self.assertEqual(self.boxes(), ["Open a design first."])
        self.assertIsNone(F.running())

    def test_another_document_in_front_when_the_answer_comes(self):
        self.pull()
        self.junction.slow = 0.3
        F.press(PULL)
        self.doc = F.new_design(name="Second")
        self.junction.slow = 0
        self.assertTrue(F.idle(lambda: F.running() is not None and F.field("project") is not None))
        self.assertTrue(F.ok())
        self.check_design()

    def test_fusion_refuses_half_way(self):
        """Anything that goes wrong while the design changes takes everything back."""
        self.pull()
        self.board.change("U1", x=121)
        self.board.add(part("R1", 130, 112))
        real = adsk.fusion.ExtrudeFeatures.addSimple
        adsk.fusion.ExtrudeFeatures.addSimple = lambda self_, *a: None
        try:
            before = len(self.doc._undo)
            text = self.pull()[-1]
        finally:
            adsk.fusion.ExtrudeFeatures.addSimple = real
        self.assertEqual(text, "Fusion could not make a solid of R1.")
        self.assertEqual(len(self.doc._undo), before)
        self.assertEqual(len(self.pcb().occurrences), 3)
        self.pull()          # Junction heard "taken" already: the next pull brings it all the same
        self.check_design()

    def test_many_parts_and_cancel(self):
        for n in range(150):
            self.board.add(part("R%d" % (n + 1), 105 + n % 15 * 3, 90 + n // 15, w=2, h=1, height=0.5))
        self.pull()
        self.check_design()
        state = self.cad().load_state()
        self.assertEqual(len(state["synced"]), 160)
        with inside():
            pieces = [a for a in self.doc._design._attributes._items if a._key.startswith("state")]
        self.assertGreater(len(pieces), 1)
        self.assertLessEqual(max(len(a._value) for a in pieces), self.J.PIECE)
        # cancelled half way: nothing is left of it
        self.doc = F.new_design(name="Second")
        bar = adsk.core.ProgressDialog.wasCancelled
        adsk.core.ProgressDialog.wasCancelled = property(lambda self_: self_._progressValue > 40)
        try:
            self.assertEqual(self.pull(), [])
        finally:
            adsk.core.ProgressDialog.wasCancelled = bar
        self.assertEqual((self.doc._undo, self.doc._design._rootComponent._occs), ([], []))
        # fewer parts: the state is in one piece again
        self.pull()
        self.board.items = self.board.items[:10]
        self.pull()
        self.check_design()
        self.assertEqual(len(self.cad().load_state()["synced"]), 10)


if __name__ == "__main__":
    unittest.main()
