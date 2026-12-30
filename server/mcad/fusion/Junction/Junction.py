"""Junction for Fusion 360: bring a Junction board into the design, and send mechanical changes back.

Commands (Utilities tab > Junction panel, also on the Solid tab):
  Pull from Junction   the board outline and thickness, cutouts, holes, parts (placed, with height) and keep-outs;
                       after the first pull, only what changed on the board, each change taken or rejected
  Push to Junction     what changed here (parts moved, turned or flipped, outline, holes, cutouts, keep-outs) as a
                       proposal; someone in Junction takes or rejects each change (or take it at once)
  Junction Settings    the server, signing in and out

The exchange goes through Junction's mcad_exchange tool in ProStep IDX, the same files Junction trades with any
MCAD tool.  Fusion works in centimetres; the board is in millimetres, hence MM.

How it keeps to Fusion's rules (each is in Autodesk's API reference, see tests/adsk_reference.py):
  - Only the main thread may use Fusion.  The sign-in and the first questions to Junction run in a thread of their
    own (Background); a custom event brings the answer back, and a small window with Cancel shows what is going on.
  - The design is changed in a command's execute event only, so one Undo takes back a whole pull.
  - A later pull changes what is there (sketches, extrudes, parts) instead of making it again, so an enclosure built
    on the board keeps its references.  A sketch in use is only edited with the timeline rolled back to it.
"""

import html
import json
import math
import os
import sys
import threading
import traceback
import webbrowser
from datetime import datetime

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
TABS = (("ToolsTab", "JunctionMcadPanel"), ("SolidTab", "JunctionMcadPanelSolid"))   # a panel's id must be unique over all tabs
WORKSPACE = "FusionSolidEnvironment"
CMDS = [
    ("JunctionMcadPull", "Pull from Junction", "Bring the Junction board into this design, or update it with the board's changes."),
    ("JunctionMcadPush", "Push to Junction", "Send what changed here to Junction as a proposal: parts moved or turned, outline, holes, keep-outs."),
    ("JunctionMcadSettings", "Junction Settings", "The Junction server, and signing in or out."),
]
WAIT_ID = "JunctionMcadWait"          # the small window that shows what is going on; it has no button
EVENT_ID = "JunctionMcadBackground"   # brings the background's answers to the main thread
PATIENCE = 90                         # seconds a call may take while Fusion waits for it
SAME = 0.0005                         # mm: two curves are the same
PIECE = 30000                         # characters of the state in one attribute

app = adsk.core.Application.get()
ui = app.userInterface
handlers = []     # for as long as the add-in runs
dialogs = []      # the open dialogs, with their handlers


class Stopped(Exception):
    """The person cancelled."""


# ---------------------------------------------------------------- talking to the person

def say(text):
    ui.messageBox(text, "Junction")


def ask(text):
    return ui.messageBox(text, "Junction", adsk.core.MessageBoxButtonTypes.YesNoButtonType, adsk.core.MessageBoxIconTypes.QuestionIconType) == adsk.core.DialogResults.DialogYes


def words(e):
    """An error for the person."""
    if isinstance(e, C.JunctionError):
        return str(e)
    return "Something went wrong in the Junction add-in. Please send this text to Junction:\n\n%s" % "".join(traceback.format_exception(type(e), e, e.__traceback__))[-3000:]


def report(e):
    if not isinstance(e, Stopped):
        say(words(e))


def when(iso):
    """A time Junction gave, as the clock here shows it."""
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone().strftime("%d %b %Y, %H:%M")
    except (AttributeError, ValueError):
        return iso or "the last pull"


def plural(n, word):
    return "%d %s%s" % (n, word, "" if n == 1 else "s")


# ---------------------------------------------------------------- events: Fusion does not keep Python's handlers alive

def _handler(base):
    class Handler(base):
        def __init__(self, fn):
            super().__init__()
            self.fn = fn

        def notify(self, args):
            try:
                self.fn(args)
            except Exception as e:
                report(e)
    return Handler


OnCreated = _handler(adsk.core.CommandCreatedEventHandler)
OnCommand = _handler(adsk.core.CommandEventHandler)
OnInput = _handler(adsk.core.InputChangedEventHandler)
OnValidate = _handler(adsk.core.ValidateInputsEventHandler)
OnCustom = _handler(adsk.core.CustomEventHandler)


def connect(event, kind, fn, keep):
    h = kind(fn)
    event.add(h)
    keep.append(h)


class Dialog(object):
    """One open command: it lives as long as Fusion shows it."""

    def __init__(self, cmd):
        self.cmd, self.inp, self.hands, self.open = cmd, cmd.commandInputs, [], True
        cmd.isExecutedWhenPreEmpted = False   # starting another command must not press OK here
        connect(cmd.destroy, OnCommand, self._closed, self.hands)
        dialogs.append(self)

    def on_ok(self, fn):
        connect(self.cmd.execute, OnCommand, fn, self.hands)

    def on_change(self, fn):
        connect(self.cmd.inputChanged, OnInput, fn, self.hands)

    def ok_when(self, fn):
        def check(args):
            args.areInputsValid = bool(fn())
        connect(self.cmd.validateInputs, OnValidate, check, self.hands)

    def text(self, id, content, rows=2):
        box = self.inp.addTextBoxCommandInput(id, "", content, rows, True)
        box.isFullWidth = True
        return box

    def _closed(self, args):
        self.open = False
        if self in dialogs:
            dialogs.remove(self)
        self.closed()

    def closed(self):
        pass


# ---------------------------------------------------------------- the background: work that must not hold Fusion up

class Background(object):
    """Runs a piece of work in a thread and hands its result to the main thread.

    A thread may call nothing of Fusion but fireCustomEvent; Fusion then calls `arrived` when it is idle."""

    def __init__(self):
        self.jobs, self.n, self.lock = {}, 0, threading.Lock()

    def start(self, work, then):
        with self.lock:
            self.n += 1
            n = self.n
            self.jobs[n] = then

        def run():
            try:
                r, e = work(), None
            except BaseException as x:
                r, e = None, x
            self.post(n, r, e)
        threading.Thread(target=run, daemon=True, name="Junction").start()
        return n

    def post(self, n, r=None, e=None):
        with self.lock:
            then = self.jobs.get(n)
            if then is None:
                return   # nobody waits for it any more
            self.jobs[n] = (then, r, e)
        try:
            app.fireCustomEvent(EVENT_ID, str(n))
        except Exception:
            pass         # Fusion is closing

    def soon(self, fn):
        """Call fn from the main thread once Fusion is idle; not inside the event that is running now."""
        with self.lock:
            self.n += 1
            n = self.n
            self.jobs[n] = lambda r, e: fn()
        self.post(n)

    def forget(self, n):
        with self.lock:
            self.jobs.pop(n, None)

    def arrived(self, args):
        with self.lock:
            job = self.jobs.pop(int(args.additionalInfo), None)
        if isinstance(job, tuple):
            job[0](job[1], job[2])


background = Background()


def bounded(call, what=""):
    """A call to Junction while Fusion waits: never longer than PATIENCE, whatever the connection does."""
    got, done = {}, threading.Event()

    def run():
        try:
            got["r"] = call()
        except BaseException as e:
            got["e"] = e
        done.set()
    threading.Thread(target=run, daemon=True, name="Junction").start()
    if not done.wait(PATIENCE):
        raise C.JunctionError("Junction did not answer within %d seconds.%s" % (PATIENCE, what))
    if "e" in got:
        raise got["e"]
    return got["r"]


class Junction(C.Client):
    """Junction's tools, for the main thread."""

    def mcad(self, project, action, **args):
        sent = " Look in Junction whether your changes arrived before you send them again." if action == "import" else ""
        return bounded(lambda: C.Client.mcad(self, project, action, **args), sent)


def look(j, project, document=None):
    """The boards of a project, and where the exchange of one of them stands: {pid, boards, board, status, problem}.
    document: the path of a board, or its id, which stays when it is renamed; without it, the board nearest the top of
    the project.  (This waits for Junction: the main thread calls it through bounded.)"""
    def status(which):
        return C.Client.mcad(j, project, "status", document=which)
    boards = j.boards(project)
    out = {"pid": project, "boards": boards, "board": None, "status": None, "problem": ""}
    first = min(boards, key=lambda p: p.count("/")) if len(boards) > 1 else None
    for which in (document, first) if document else (first,):   # the board this was linked to may be gone: then the other one
        try:
            s = out["status"] = status(which)
        except (C.SignInNeeded, C.ConnectionLost):
            raise
        except C.JunctionError as e:        # a project without a board, say: another one can be chosen
            out["problem"] = out["problem"] or str(e)
            if "is no longer in" in str(e):
                continue
            return out
        if which in boards or len(boards) < 2:
            out["board"] = which or (boards or [None])[0]
        else:       # known by its id: the answer's path starts at the board's own folder, so it can fit more than one
            fit = [p for p in boards if ("/" + p).endswith("/" + s["board"]["path"])]
            out["board"] = fit[0] if len(fit) == 1 else next((p for p in fit if status(p)["board"]["id"] == which), None)
        return out
    return out


class Task(object):
    """What happens between a press of a button and its dialog: sign in when needed, ask Junction, open the dialog.

    There is one at a time: a new one ends the one before (two sign-ins never wait at once)."""

    now = None

    def __init__(self, load, then, sign_in=False, server=None):
        self.load, self.then = load, then
        self.server = server or C.settings()["server"]
        self.stop, self.url, self.over, self.window = threading.Event(), None, False, None
        self.sign_in = sign_in or not C.settings()["signed_in"]
        self.stage = "sign-in" if self.sign_in else "ask"

    def start(self):
        if Task.now:
            Task.now.cancel()
        Task.now = self
        self.job = background.start(self.work, self.finished)
        if self.sign_in:
            background.soon(self.show)
        else:
            t = threading.Timer(0.6, background.soon, (self.show,))   # a quick answer needs no window
            t.daemon = True
            t.start()

    # -- in the thread
    def work(self):
        who = None
        if self.sign_in:
            who = C.login(self.server, open_browser=self.browser, pump=self.check)
            self.stage = "ask"
            background.soon(self.refresh)
        self.check()
        return self.load(who) if self.load else who

    def check(self):
        if self.stop.is_set():
            raise Stopped()

    def browser(self, url):
        self.url = url + "&app=Fusion%20360"        # the page says then which program asks
        background.soon(self.refresh)
        return webbrowser.open(self.url)

    # -- in the main thread
    def text(self):
        host = html.escape(self.server.split("://")[-1])
        if self.stage != "sign-in":
            return "Asking %s…" % host
        link = "<br><br>No page opened? <a href=\"%s\">Open it here</a>." % html.escape(self.url, True) if self.url else ""
        return "Your browser opens a page of <b>%s</b>.<br>Press <b>Allow</b> there; this window then closes by itself.%s" % (host, link)

    def show(self):
        if not self.over and Task.now is self and self.window is None:
            ui.commandDefinitions.itemById(WAIT_ID).execute()

    def refresh(self):
        if self.window and self.window.open:
            self.window.box.formattedText = self.text()

    def close_window(self):
        if self.window and self.window.open:
            ui.commandDefinitions.itemById("SelectCommand").execute()   # as the manual ends a running command

    def cancel(self):
        self.over = True
        self.stop.set()
        background.forget(self.job)
        if Task.now is self:
            Task.now = None

    def finished(self, r, e):
        if self.over:
            return
        self.over = True
        Task.now = None
        self.close_window()
        if e is None:
            self.then(r)
        elif isinstance(e, Stopped):
            pass
        elif isinstance(e, C.SignInNeeded):
            self.again()
        else:
            report(e)

    def again(self):
        C.logout(self.server)
        if ask("Junction asks you to sign in again. Sign in now?"):
            Task(self.load, self.then).start()


class WaitDialog(Dialog):
    """What is going on, and Cancel."""

    def __init__(self, cmd):
        super().__init__(cmd)
        self.task = Task.now
        self.task.window = self
        cmd.isRepeatable = False
        cmd.isOKButtonVisible = False
        cmd.setDialogInitialSize(360, 190)
        self.box = self.text("text", self.task.text(), 6)

    def closed(self):
        if not self.task.over:
            self.task.cancel()   # Cancel was pressed, or another command was started


def wait_created(args):
    if Task.now and not Task.now.over:
        WaitDialog(args.command)


# ---------------------------------------------------------------- small geometry

def P(x, y, z=0.0):
    return adsk.core.Point3D.create(x * MM, y * MM, z * MM)


def V(v):
    return adsk.core.Vector3D.create(v[0], v[1], v[2])


def attr(entity, name):
    a = entity.attributes.itemByName(ATTR, name)
    return a.value if a else None


def set_attr(entity, name, value):
    entity.attributes.add(ATTR, name, str(value))


def near(p, q, tol=SAME):
    return abs(p[0] - q[0]) <= tol and abs(p[1] - q[1]) <= tol


def arc_middle(a, m, b):
    """The middle of the arc from a over m to b, and its radius."""
    c = I.arc_from3(a, m, b)
    if not c:
        return ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2), 0.0
    f = math.atan2(a[1] - c[1], a[0] - c[0])
    turn = (a[0] - m[0]) * (b[1] - m[1]) - (a[1] - m[1]) * (b[0] - m[0])   # < 0: counter-clockwise
    sweep = (math.atan2(b[1] - c[1], b[0] - c[0]) - f) % (2 * math.pi)
    if turn > 0:
        sweep -= 2 * math.pi
    return (c[0] + c[2] * math.cos(f + sweep / 2), c[1] + c[2] * math.sin(f + sweep / 2)), c[2]


def flat(segs):
    """Lines, arcs and circles as the points of an outline, arcs as finely as Junction cuts them (0.0001 mm)."""
    out = []
    for s in segs:
        if s[0] == "circle":
            n = min(720, max(48, int(math.ceil(math.pi / math.acos(max(0.0, 1 - 1e-4 / s[2]))))))
            return [(s[1][0] + s[2] * math.cos(2 * math.pi * i / n), s[1][1] + s[2] * math.sin(2 * math.pi * i / n)) for i in range(n)]
        if s[0] == "line":
            out.append(tuple(s[1]))
        elif s[0] == "points":
            out += [tuple(p) for p in s[1][:-1]]
        else:
            a, m, b = s[1:]
            c = I.arc_from3(a, m, b)
            if not c:
                out.append(tuple(a))
                continue
            f = math.atan2(a[1] - c[1], a[0] - c[0])
            sweep = (math.atan2(b[1] - c[1], b[0] - c[0]) - f) % (2 * math.pi)
            if (a[0] - m[0]) * (b[1] - m[1]) - (a[1] - m[1]) * (b[0] - m[0]) > 0:
                sweep -= 2 * math.pi
            n = max(4, int(math.ceil(abs(sweep) / (2 * math.acos(max(0.0, 1 - 1e-4 / c[2]))))))
            out += [(c[0] + c[2] * math.cos(f + sweep * i / n), c[1] + c[2] * math.sin(f + sweep * i / n)) for i in range(n)]
    return out


def turned_round(segs):
    """The same outline, run the other way."""
    out = []
    for s in reversed(segs):
        out.append(s if s[0] == "circle" else ("points", s[1][::-1]) if s[0] == "points" else (s[0],) + tuple(reversed(s[1:])))
    return out


def same_seg(a, b, tol=SAME):
    """Two curves the same, whichever way they run."""
    if a[0] != b[0]:
        return False
    if a[0] == "circle":
        return near(a[1], b[1], tol) and abs(a[2] - b[2]) <= tol
    if a[0] == "points":
        return False
    if not ((near(a[1], b[1], tol) and near(a[-1], b[-1], tol)) or (near(a[1], b[-1], tol) and near(a[-1], b[1], tol))):
        return False
    return a[0] == "line" or near(arc_middle(*a[1:])[0], arc_middle(*b[1:])[0], 4 * tol)


def same_loop(A, B):
    return len(A) == len(B) and all(any(same_seg(a, b) for b in B) for a in A)


def loop_of(segs, key=None):
    """A closed loop the way the shared code takes it: a true circle, or points."""
    if segs[0][0] == "circle":
        return {"circle": (segs[0][1][0], segs[0][1][1], 2 * segs[0][2]), "key": key}
    return {"pts": flat(segs), "key": key}


def item_segs(it):
    """The curves to draw for an item, in mm of the CAD side (a part: in its own frame)."""
    if it["kind"] == "hole":
        return [("circle", (it["x"], -it["y"]), it["d"] / 2)]
    if it["kind"] == "component":
        return M.segments(M.part_outline(it))
    return M.segments([M.cad_xy(p) for p in it["poly"]])


# ---------------------------------------------------------------- the design as items

def design():
    d = adsk.fusion.Design.cast(app.activeProduct)
    if not d:
        if app.activeDocument:
            raise C.JunctionError("Switch to the Design workspace first. A drawing has none: open the design it shows.")
        raise C.JunctionError("Open a design first.")
    if adsk.fusion.Sketch.cast(d.activeEditObject):
        raise C.JunctionError("Finish the sketch you are editing first.")
    if d.designType == adsk.fusion.DesignTypes.ParametricDesignType and d.timeline.markerPosition < d.timeline.count:
        raise C.JunctionError("The timeline is rolled back. Drag its marker to the end first.")
    return d


def intent(des):
    """"Part", "Assembly" or "Hybrid"; designs of before 2026 are all hybrid."""
    try:
        now = des.designIntent
    except AttributeError:
        return "Hybrid"
    T = adsk.fusion.DesignIntentTypes
    return "Part" if now == T.PartDesignIntentType else "Assembly" if now == T.AssemblyDesignIntentType else "Hybrid"


def room_for_a_board(des):
    """A board is a component with its parts inside; only hybrid designs hold that."""
    kind = intent(des)
    if kind == "Assembly":
        raise C.JunctionError("This is an assembly design: Fusion lets no board be built in it.\n\nMake a new hybrid design (File > New Design), pull the board there and save it. Then insert that design into this assembly.")
    if kind == "Part" and not ask("This is a part design, which cannot hold the board with its parts. Turn it into a hybrid design? What is in it stays."):
        raise Stopped()
    return kind == "Part"


class FusionCad(object):
    """The adapter sync.py drives: the Junction board as a component "Junction PCB" in this design."""

    def __init__(self, des):
        self.des = des
        self.root = des.rootComponent
        self.parametric = des.designType == adsk.fusion.DesignTypes.ParametricDesignType
        self.notes = []     # what the person should know after a pull or before a push
        self.broken = []    # why nothing can be sent

    # -- state, kept in the design
    def load_state(self):
        at = self.des.attributes
        first = at.itemByName(ATTR, "state")
        if not first:
            return None
        text = first.value
        n = 1
        while True:
            more = at.itemByName(ATTR, "state.%d" % n)
            if not more:
                break
            text += more.value
            n += 1
        try:
            return json.loads(text)
        except ValueError:
            return None

    def save_state(self, st):
        text = json.dumps(st, separators=(",", ":"))
        pieces = [text[i:i + PIECE] for i in range(0, len(text), PIECE)]
        at = self.des.attributes
        for i, piece in enumerate(pieces):
            at.add(ATTR, "state.%d" % i if i else "state", piece)
        n = len(pieces)
        while at.itemByName(ATTR, "state.%d" % n):
            at.itemByName(ATTR, "state.%d" % n).deleteMe()
            n += 1

    # -- finding our things
    def pcb(self, create=False):
        """The component with the board: at the top, or wherever the person has put it."""
        for occ in self.root.occurrences:
            if attr(occ, "role") == "pcb" or attr(occ.component, "role") == "pcb" and not occ.isReferencedComponent:
                return occ.component
        for occ in self.root.allOccurrences:
            if not occ.isReferencedComponent and attr(occ.component, "role") == "pcb":
                return occ.component
        if not create:
            return None
        occ = self.root.occurrences.addNewComponent(adsk.core.Matrix3D.create())
        if not occ:
            raise C.JunctionError("Fusion could not make a component for the board in this design.")
        occ.component.name = "Junction PCB"
        set_attr(occ, "role", "pcb")
        set_attr(occ.component, "role", "pcb")
        return occ.component

    def tagged(self, collection, role):
        return next((x for x in collection if attr(x, "role") == role), None)

    # -- reading
    def read_items(self, synced):
        """The items as the design has them now.  What was not touched here is given back exactly as it was agreed."""
        self.notes, self.broken = [], []
        comp = self.pcb()
        if not comp:
            return []
        thickness = self.thickness(comp) or next((i.get("thickness") for i in synced if i["kind"] == "board"), None) or 1.6
        out = self.read_shape(comp, synced, thickness)
        by_key, seen = {i["key"]: i for i in synced}, set()
        for child in comp.occurrences:
            key = attr(child, "key")
            if not key or key not in by_key or key in seen:
                continue
            seen.add(key)
            out.append(self.read_part(child, by_key[key], thickness))
        kos = [sk for sk in comp.sketches if attr(sk, "role") in ("keepout", None) and M.parse_keepout_name(sk.name)]
        used = {attr(sk, "key") for sk in kos}
        for sk in kos:
            name, _ = M.parse_keepout_name(sk.name)
            outer, _ = self.loops(sk)
            if not outer:
                (self.broken if attr(sk, "key") else self.notes).append("The keep-out \"%s\" is not a closed shape. Close it%s." % (name, ", then push again" if attr(sk, "key") else " to send it"))
                continue
            if sk.profiles.count > 1:
                self.notes.append("The keep-out \"%s\" is made of more than one shape. Only the biggest is sent: draw each in a sketch of its own." % name)
            it = M.keepout_item(sk.name, loop_of(outer[0]), attr(sk, "key"), synced, thickness, used)
            while not attr(sk, "key") and it["key"] in used:
                it["key"] += "_2"
            used.add(it["key"])
            out.append(it)
        return out

    def read_part(self, occ, was, thickness):
        o, x, y, z = occ.transform2.getAsCoordinateSystem()
        it = dict(was)
        it.update(M.from_placement((o.x / MM, o.y / MM, o.z / MM), (x.x, x.y, x.z), (z.x, z.y, z.z)))
        up = z.z > 0
        lift = o.z / MM - (thickness if up else 0)
        if abs(z.z) < 0.9999:
            self.notes.append("%s is tilted. A board only knows parts that lie flat: its place is sent, not the tilt." % it["name"])
        elif abs(lift) > 0.01:
            self.notes.append("%s is %s mm %s the board. A board has no place for that: it is sent as lying on it." % (
                it["name"], ("%.2f" % abs(lift)).rstrip("0").rstrip("."), "off" if (lift > 0) == up else "inside"))
        return it

    def read_shape(self, comp, synced, thickness):
        """The board, its cutouts and its holes, from the sketch of the outline."""
        old = [dict(i) for i in synced if i["kind"] in ("board", "cutout", "hole")]
        board = next((i for i in old if i["kind"] == "board"), None)
        sk = self.tagged(comp.sketches, "board")
        if not sk:
            if board:
                self.notes.append("The sketch of the board's outline is gone here. Pull again to get it back.")
            return old
        if not board:
            return old      # Junction had no outline at the last pull: what is drawn here is from before that, and stays
        board["thickness"] = thickness
        want = {i["key"]: item_segs(i) for i in old}
        if not self.differs(sk, list(want.items())):
            return old
        kind = {i["key"]: i["kind"] for i in old}
        have, inner, done = {}, [], set()
        for c in self.solid(sk):
            have.setdefault(attr(c, "key"), []).append(self.curve(c.geometry))
        for key, segs in have.items():      # by the key on its curves: also a hole on the board's edge, or beside it
            if kind.get(key) == "hole":
                rings = [s for s in segs if s[0] == "circle"]
            else:
                rings = segs if kind.get(key) == "cutout" and same_loop(segs, want[key]) else []
            if rings:
                inner += [loop_of([s], key) for s in rings] if kind[key] == "hole" else [loop_of(self.in_order(rings), key)]
                done.add(key)
        outer, rest = self.loops(sk)
        for segs, keys in rest:
            if not done.intersection(keys):
                inner.append(loop_of(segs, next((k for k in keys if kind.get(k) == "cutout"), None)))
        if outer and all(k in want for k in outer[1]) and same_loop(have.get(board["key"], []), want[board["key"]]):
            edge = [M.cad_xy(p) for p in board["poly"]]     # as it was; a hole on the edge may bite into it here
        elif outer and (None in outer[1] or board["key"] in outer[1]):
            edge = loop_of(outer[0])
        else:
            self.broken.append("The outline of the board is not closed in the sketch \"%s\". Close it, then push again." % sk.name)
            return [dict(i, poly=[]) if i is board else i for i in old]     # a change: a pull asks before it draws over it
        return M.board_items(edge, inner, thickness, synced)

    def thickness(self, comp):
        ext = self.extrude(comp, "board")
        if ext:
            d = adsk.fusion.DistanceExtentDefinition.cast(ext.extentOne)
            return I.r4(abs(d.distance.value) / MM) if d else None
        body = self.tagged(comp.bRepBodies, "board")
        if body:
            box = body.boundingBox
            return I.r4((box.maxPoint.z - box.minPoint.z) / MM)
        return None

    def curve(self, g):
        """A curve of a sketch in mm: ("line", a, b), ("arc", a, m, b), ("circle", c, r) or ("points", [...])."""
        kind = g.objectType
        if kind == adsk.core.Circle3D.classType():
            return ("circle", (g.center.x / MM, g.center.y / MM), g.radius / MM)
        ev = g.evaluator
        ok, t0, t1 = ev.getParameterExtents()
        if kind == adsk.core.Line3D.classType():
            a, b = g.startPoint, g.endPoint
            return ("line", (a.x / MM, a.y / MM), (b.x / MM, b.y / MM))
        ok, pts = ev.getStrokes(t0, t1, 0.0001)
        pts = [(p.x / MM, p.y / MM) for p in pts]
        if kind == adsk.core.Arc3D.classType() and len(pts) > 2:
            c, r = (g.center.x / MM, g.center.y / MM), g.radius / MM
            a, m, b = pts[0], pts[len(pts) // 2], pts[-1]
            f = r / (math.hypot(m[0] - c[0], m[1] - c[1]) or 1)
            return ("arc", a, (c[0] + (m[0] - c[0]) * f, c[1] + (m[1] - c[1]) * f), b)
        return ("points", pts)

    def biggest(self, sk):
        best, size = None, 0.0
        for pr in sk.profiles:
            a = pr.areaProperties(adsk.fusion.CalculationAccuracy.LowCalculationAccuracy).area
            if a > size:
                best, size = pr, a
        return best

    def loops(self, sk):
        """The biggest profile: its outer loop and its inner ones, each as (curves in order, the keys on them)."""
        best = self.biggest(sk)
        return self.loops_of(best) if best else (None, [])

    def loops_of(self, profile):
        outer, inner = None, []
        for loop in profile.profileLoops:
            segs, keys = [], []
            for pc in loop.profileCurves:
                keys.append(attr(pc.sketchEntity, "key"))
                segs.append(self.curve(pc.geometry))
            one = (self.in_order(segs), keys)
            if loop.isOuter:
                outer = one
            else:
                inner.append(one)
        return outer, inner

    @staticmethod
    def in_order(segs):
        """The curves of a loop end to end, each turned the way the loop runs."""
        if len(segs) < 2:
            return segs

        def ends(s):
            return (s[1][0], s[1][-1]) if s[0] == "points" else (s[1], s[-1])

        def gap(p, q):
            return math.hypot(p[0] - q[0], p[1] - q[1])
        left, out = list(segs[1:]), [segs[0]]
        while left:
            at = ends(out[-1])[1]
            i, back = min(((i, b) for i in range(len(left)) for b in (0, 1)), key=lambda ib: gap(at, ends(left[ib[0]])[ib[1]]))
            s = left.pop(i)
            out.append(turned_round([s])[0] if back else s)
        return out

    # -- building
    def build(self, items):
        self.notes = []
        self.snapshot()          # moves of the person first: modelling would undo them
        comp = self.pcb(create=True)
        thickness = next((i.get("thickness") for i in items if i["kind"] == "board"), None) or 1.6
        parts = [i for i in items if i["kind"] == "component"]
        built = {i["key"]: i for i in (self.load_state() or {}).get("synced") or []}
        with Progress("Junction", len(parts) + 1) as progress:
            self.build_board(comp, [i for i in items if i["kind"] in ("board", "cutout", "hole")], thickness)
            self.build_keepouts(comp, [i for i in items if i["kind"] == "keepout"])
            progress.step()
            self.build_parts(comp, parts, built, thickness, progress)
        self.snapshot()

    def snapshot(self):
        if self.parametric and self.des.snapshots.hasPendingSnapshot:
            self.des.snapshots.add()

    # -- drawing in a sketch
    def draw(self, sk, segs, key, ends=()):
        """Draw one closed outline; its curves share their end points and carry the item's key.
        ends: [(mm point, sketch point)] that are there already."""
        curves, points = sk.sketchCurves, list(ends)

        def at(p):
            return next((s for q, s in points if near(q, p)), None) or P(*p)
        for s in segs:
            if s[0] == "circle":
                c = curves.sketchCircles.addByCenterRadius(P(*s[1]), s[2] * MM)
            elif s[0] == "line":
                c = curves.sketchLines.addByTwoPoints(at(s[1]), at(s[2]))
            else:
                c = curves.sketchArcs.addByThreePoints(at(s[1]), P(*s[2]), at(s[3]))
            if not c:
                raise C.JunctionError("Fusion could not draw a curve of the outline at (%s, %s) mm." % (I._f(s[1][0]), I._f(-s[1][1])))
            set_attr(c, "key", key)
            if s[0] != "circle":
                points += [(self.xy(p), p) for p in (c.startSketchPoint, c.endSketchPoint)]

    @staticmethod
    def xy(point):
        g = point.geometry
        return (g.x / MM, g.y / MM)

    def solid(self, sk):
        """The curves that bound something (no construction lines, nothing projected)."""
        return [c for c in sk.sketchCurves if not c.isConstruction and not c.isReference]

    def differs(self, sk, want):
        """Whether the sketch shows anything else than these outlines ([(key, curves)])."""
        have = [self.curve(c.geometry) for c in self.solid(sk)]
        segs = [s for _, ss in want for s in ss]
        return len(have) != len(segs) or not all(any(same_seg(s, h) for h in have) for s in segs)

    def redraw(self, sk, want):
        """Change a sketch to these outlines, and keep every curve that can stay: what is built on it stays with it."""
        marker = self.des.timeline if self.parametric else None
        back = bool(marker) and sk.timelineObject.rollTo(False)   # right after the sketch: nothing depends on it there
        try:
            self.move_points(sk, want)
            if self.differs(sk, want):
                self.replace(sk, want, back)
            if self.differs(sk, want):          # a constraint of the person's holds it: draw it anew
                for c in list(self.solid(sk)):
                    if c.isValid:
                        c.deleteMe()
                for key, segs in want:
                    self.draw(sk, segs, key)
            self.tag(sk, want)
        finally:
            if back:
                marker.moveToEnd()

    def move_points(self, sk, want):
        """Outlines with the same curves as before, in other places: move their corners and circles."""
        old = {}
        for c in self.solid(sk):
            old.setdefault(attr(c, "key"), []).append(c)
        for key, segs in want:
            cur = old.get(key) or []
            if len(cur) != len(segs):
                continue
            now = [self.curve(c.geometry) for c in cur]
            if [s[0] for s in now] != [s[0] for s in segs]:
                continue
            if segs[0][0] == "circle":
                c, (_, centre, r) = cur[0], segs[0]
                self.shift(c.centerSketchPoint, centre)
                if abs(c.radius / MM - r) > SAME / 10:
                    c.radius = r * MM
                continue
            n = len(segs)
            corners = []
            for i in range(n):      # corner i is where curve i begins: the point it shares with the curve before
                a = [cur[i - 1].startSketchPoint, cur[i - 1].endSketchPoint]
                b = [cur[i].startSketchPoint, cur[i].endSketchPoint]
                pairs = [(math.dist(self.xy(p), self.xy(q)), q) for p in a for q in b]
                d, q = min(pairs, key=lambda t: t[0])
                if d > SAME:
                    break
                corners.append(q)
            if len(corners) == n and n > 2:
                for q, s in zip(corners, segs):
                    self.shift(q, s[1])

    def shift(self, point, to):
        x, y = self.xy(point)
        if abs(to[0] - x) > SAME / 10 or abs(to[1] - y) > SAME / 10:
            point.move(adsk.core.Vector3D.create((to[0] - x) * MM, (to[1] - y) * MM, 0.0))

    def replace(self, sk, want, deferred):
        """Take away the curves that are not wanted, draw the ones that are missing."""
        left = [(c, self.curve(c.geometry)) for c in self.solid(sk)]
        missing = []
        for key, segs in want:
            for s in segs:
                hit = next((i for i, (c, h) in enumerate(left) if same_seg(s, h)), None)
                if hit is None:
                    missing.append((key, s))
                else:
                    left.pop(hit)
        if deferred:
            sk.isComputeDeferred = True
        try:
            for c, _ in left:
                if c.isValid:
                    c.deleteMe()
            ends = []
            for c in self.solid(sk):
                if c.objectType != adsk.fusion.SketchCircle.classType():
                    ends += [(self.xy(p), p) for p in (c.startSketchPoint, c.endSketchPoint)]
            for key in dict.fromkeys(k for k, _ in missing):
                self.draw(sk, [s for k, s in missing if k == key], key, ends)
        finally:
            if deferred:
                sk.isComputeDeferred = False

    def tag(self, sk, want):
        """Each curve carries the key of its item (a hole the person drew gets the board's)."""
        have = [(c, self.curve(c.geometry)) for c in self.solid(sk)]
        for key, segs in want:
            for s in segs:
                c = next((c for c, h in have if same_seg(s, h)), None)
                if c and attr(c, "key") != key:
                    set_attr(c, "key", key)

    # -- the block a sketch is pulled up to
    def block(self, comp, sk, height, role, name, changed=True):
        """The solid of a sketch: made once, changed afterwards.  A direct design keeps no features: made again there."""
        prof = self.biggest(sk)
        if not prof:
            raise C.JunctionError("The outline of %s is not closed, so Fusion cannot make a solid of it." % name)
        ext = self.extrude(comp, role)
        if ext:
            if changed or role == "board":
                self.follow(ext, sk)
            d = adsk.fusion.DistanceExtentDefinition.cast(ext.extentOne)
            if d and abs(abs(d.distance.value) - height * MM) > 1e-6:
                d.distance.value = math.copysign(height * MM, d.distance.value)
            return
        mine = [b for b in comp.bRepBodies if attr(b, "role") == role]
        if mine and not changed and not self.parametric and abs(mine[0].boundingBox.maxPoint.z - mine[0].boundingBox.minPoint.z - height * MM) < 1e-6:
            return
        for b in mine:
            b.deleteMe()
        ext = comp.features.extrudeFeatures.addSimple(prof, adsk.core.ValueInput.createByReal(height * MM), adsk.fusion.FeatureOperations.NewBodyFeatureOperation)
        if not ext:
            raise C.JunctionError("Fusion could not make a solid of %s." % name)
        if self.parametric:
            set_attr(ext, "role", role)
            ext.name = "Junction board" if role == "board" else name
        for body in ext.bodies:
            body.name = "Board" if role == "board" else name
            set_attr(body, "role", role)
            if role == "board":
                self.paint(body)

    def extrude(self, comp, role):
        """The feature that makes the solid; a direct design keeps none."""
        if not self.parametric:
            return None
        ext = self.tagged(comp.features.extrudeFeatures, role)
        return ext or (role == "part" and next(iter(comp.features.extrudeFeatures), None)) or None   # add-in 1.0 did not mark a part's

    def follow(self, ext, sk):
        """The extrude is made of the whole outline as it is now (a new hole, say, changes the profile)."""
        best = self.biggest(sk)
        try:
            now = self.loops_of(ext.profile) if ext.profile else None
        except RuntimeError:
            now = None      # the profile it had is gone
        new = self.loops_of(best)
        if now and same_loop(now[0][0], new[0][0]) and len(now[1]) == len(new[1]) and all(any(same_loop(a, b) for b, _ in new[1]) for a, _ in now[1]):
            return
        ext.timelineObject.rollTo(True)
        try:
            ext.profile = self.biggest(sk)
        finally:
            self.des.timeline.moveToEnd()

    def paint(self, body):
        try:
            look = app.materialLibraries.itemByName("Fusion Appearance Library") or app.materialLibraries.itemByName("Fusion 360 Appearance Library")
            green = look.appearances.itemByName("Paint - Enamel Glossy (Green)") if look else None
            if green:
                body.appearance = green
        except Exception:
            pass   # only its colour

    def shape(self, comp, sk, want, height, role, name):
        """A sketch and its solid as wanted, changing only what is different."""
        changed = self.differs(sk, want)
        if changed:
            self.redraw(sk, want)
        elif role == "board":
            self.tag(sk, want)      # what the person drew and Junction took is the board's own now
        self.block(comp, sk, height, role, name, changed)

    def new_sketch(self, comp, name, role, want):
        sk = comp.sketches.add(comp.xYConstructionPlane)
        if not sk:
            raise C.JunctionError("Fusion could not make a sketch for %s." % name)
        sk.name = name
        set_attr(sk, "role", role)
        sk.isComputeDeferred = True
        try:
            for key, segs in want:
                self.draw(sk, segs, key)
        finally:
            sk.isComputeDeferred = False
        return sk

    # -- the board, the keep-outs, the parts
    def build_board(self, comp, shape, thickness):
        want = [(i["key"], item_segs(i)) for i in shape]
        if not any(i["kind"] == "board" for i in shape):
            self.notes.append("The board has no closed outline in Junction. " + ("The one here stays as it was." if self.tagged(comp.sketches, "board") else "So there is no board to show, only its parts."))
            return
        sk, ext = self.tagged(comp.sketches, "board"), self.extrude(comp, "board")
        if sk:
            self.shape(comp, sk, want, thickness, "board", "the board")
            return
        if ext:         # its sketch was deleted here: a new one in the old one's place, so that the solid stays the same one
            ext.timelineObject.rollTo(True)
        try:
            sk = self.new_sketch(comp, "Junction board outline", "board", want)
            if ext:
                ext.profile = self.biggest(sk)
        finally:
            if ext:
                self.des.timeline.moveToEnd()
        self.block(comp, sk, thickness, "board", "the board")

    def build_keepouts(self, comp, kos):
        have = [sk for sk in comp.sketches if attr(sk, "role") == "keepout" or (attr(sk, "role") is None and M.parse_keepout_name(sk.name))]
        todo = []
        for it in kos:
            sk = next((s for s in have if attr(s, "key") == it["key"]), None)
            if sk:
                have = [s for s in have if attr(s, "key") != it["key"]]
            todo.append((it, sk))
        for it, sk in todo:
            want = [(it["key"], item_segs(it))]
            if not sk:      # one the person drew here, that came back from Junction as the board's own
                i = next((i for i, s in enumerate(have) if not self.differs(s, want)), None)
                sk = have.pop(i) if i is not None else None
            if not sk:
                sk = self.new_sketch(comp, M.keepout_name(it), "keepout", want)
            elif self.differs(sk, want):
                self.redraw(sk, want)
            if sk.name != M.keepout_name(it):
                sk.name = M.keepout_name(it)
            if attr(sk, "key") != it["key"] or attr(sk, "role") != "keepout":
                set_attr(sk, "role", "keepout")
                set_attr(sk, "key", it["key"])
        for sk in have:
            sk.deleteMe()

    def build_parts(self, comp, parts, built, thickness, progress):
        want = {i["key"]: i for i in parts}
        have = {}
        for child in list(comp.occurrences):
            key = attr(child, "key")
            if key is None:
                continue        # something of the person's own
            if key not in want or key in have:
                child.deleteMe()
            else:
                have[key] = child
        for key, it in want.items():
            segs, height = [(key, item_segs(it))], M.part_height(it)
            if key in have:
                part = have[key].component
                sk = self.tagged(part.sketches, "part") or next(iter(part.sketches), None)   # add-in 1.0 did not mark it
                if sk:
                    self.shape(part, sk, segs, height, "part", it["name"])
                if (built.get(key) or {}).get("name", it["name"]) != it["name"]:
                    part.name = it["name"]
            else:
                occ = comp.occurrences.addNewComponent(self.matrix(it, thickness))
                if not occ:
                    raise C.JunctionError("Fusion could not make a component for %s." % it["name"])
                part = occ.component
                part.name = it["name"]
                set_attr(occ, "key", key)
                try:
                    occ.isGroundToParent = False      # new components are held in place; this one is to be moved
                except AttributeError:
                    pass                              # Fusion before May 2024 has no such thing
                sk = self.new_sketch(part, "Outline", "part", segs)
                self.block(part, sk, height, "part", it["name"])
                sk.isLightBulbOn = False
            progress.step()
        stuck = []
        for key, occ in have.items():     # after all modelling: that would take moves back
            m = self.matrix(want[key], thickness)
            if not self.at(occ, m):
                occ.transform2 = m
                if not self.at(occ, m):
                    stuck.append(want[key]["name"])
        if stuck:
            self.notes.append("%s could not be moved to %s place on the board: a joint or a grounding here holds %s." % (
                ", ".join(stuck[:12]) + (" and %d more" % (len(stuck) - 12) if len(stuck) > 12 else ""), "its" if len(stuck) == 1 else "their", "it" if len(stuck) == 1 else "them"))

    @staticmethod
    def at(occ, m):
        a, b = occ.transform2.getAsCoordinateSystem(), m.getAsCoordinateSystem()
        return all(abs(p.x - q.x) < 1e-5 and abs(p.y - q.y) < 1e-5 and abs(p.z - q.z) < 1e-5 for p, q in zip(a, b))

    def matrix(self, it, thickness):
        o, x, y, z = M.placement(it, thickness)
        m = adsk.core.Matrix3D.create()
        m.setWithCoordinateSystem(P(*o), V(x), V(y), V(z))
        return m


class Progress(object):
    """A bar with Cancel, for boards with many parts."""

    def __init__(self, title, n):
        self.n, self.i, self.bar = n, 0, None
        if n > 25:
            self.bar = ui.createProgressDialog()
            self.bar.isCancelButtonShown = True
            self.bar.show(title, "Building the board: %v of %m", 0, n, 1)

    def __enter__(self):
        return self

    def step(self):
        self.i += 1
        if self.bar:
            self.bar.progressValue = self.i
            if self.bar.wasCancelled:
                raise Stopped()

    def __exit__(self, *a):
        if self.bar:
            self.bar.hide()


# ---------------------------------------------------------------- the commands

def linked(des):
    """The project, and its board, that this design was pulled from."""
    st = FusionCad(des).load_state() or {}
    return st.get("project"), st.get("document")


def fail(args, e):
    """An error while a command changes the design: Fusion takes back what it did, and the person is told."""
    args.executeFailed = True
    args.executeFailedMessage = "Cancelled." if isinstance(e, Stopped) else words(e).split("\n")[0]
    report(e)


def sign_in_then(command):
    """Ask, then sign in and start the command again."""
    s = C.settings()
    if ask("Sign in to Junction (%s)? Your browser opens to confirm." % s["server"]):
        Task(None, lambda who: ui.commandDefinitions.itemById(command).execute()).start()


class PullDialog(Dialog):
    """The project, and what changed on its board since the last pull: one row for each change, to take or not."""

    ready = None    # what the background fetched for the next dialog

    def __init__(self, cmd, des, got):
        super().__init__(cmd)
        cmd.isPositionDependent = True    # Fusion asks what to do with parts that were moved and not captured
        cmd.isRepeatable = False
        cmd.okButtonText = "Pull"
        cmd.setDialogInitialSize(480, 420)
        self.client, self.projects = got["client"], got["projects"]
        self.rows, self.gen, self.status, self.boards = [], 0, None, []
        self.project, self.document = linked(des)
        self.dd = self.inp.addDropDownCommandInput("project", "Project", adsk.core.DropDownStyles.TextListDropDownStyle)
        for p in self.projects:
            self.dd.listItems.add(p["name"], p["id"] == got["pid"])
        self.which = self.inp.addDropDownCommandInput("board", "Board", adsk.core.DropDownStyles.TextListDropDownStyle)
        self.which.tooltip = "This project has more than one board. A design is linked to one of them."
        self.info = self.text("info", "", 4)
        self.table = self.inp.addTableCommandInput("changes", "Board changes", 3, "1:3:6")
        self.table.maximumVisibleRows = 12
        self.table.isFullWidth = True
        self.fill(got)
        self.on_change(self.changed)
        self.on_ok(self.pull)
        self.ok_when(lambda: self.status is not None)

    def pid(self):
        i = self.dd.selectedItem
        return self.projects[i.index]["id"] if i else None

    def board(self):
        """The id of the board that is shown (a rename does not change it)."""
        return ((self.status or {}).get("board") or {}).get("id")

    def changed(self, args):
        if args.input.id not in ("project", "board"):
            return
        self.table.clear()
        self.rows, self.status = [], None
        pid, i = self.pid(), self.which.selectedItem
        document = self.boards[i.index] if args.input.id == "board" and i else self.document if pid == self.project else None
        if pid:
            try:
                self.fill(bounded(lambda: look(self.client, pid, document)))
            except C.JunctionError as e:
                self.info.formattedText = html.escape(str(e))

    def fill(self, got):
        """Show what a pull of the chosen board would bring."""
        s = self.status = got["status"]
        if got["boards"] != self.boards:
            self.boards = got["boards"]
            self.which.listItems.clear()
            for path in self.boards:
                self.which.listItems.add(path, path == got["board"])
        self.which.isVisible = len(self.boards) > 1
        lines = [got["problem"]] if got["problem"] else []
        if self.project and all(p["id"] != self.project for p in self.projects):
            lines.append("The project this design is linked to is not among yours any more.")
        since = (s or {}).get("since_baseline") or {}
        rows = [(c["kind"], c["name"], ", ".join(c.get("what") or [])) for c in since.get("changed") or []]
        rows += [(c["kind"], c["name"], "new") for c in since.get("added") or []]
        rows += [(c["kind"], c["name"], "removed") for c in since.get("removed") or []]
        if not s:
            pass
        elif not s.get("baseline"):
            lines.append("This is the first pull: the whole board comes here.")
        elif rows:
            lines.append("%s on the board since %s. Untick the ones not to take; Junction is told." % (plural(len(rows), "change"), when(s["baseline"].get("agreed"))))
        else:
            lines.append("Nothing changed on the board since %s. A pull puts it here as it is." % when(s["baseline"].get("agreed")))
        if s and s.get("inbox"):
            lines.append("%s sent to Junction %s for review there." % (plural(s["inbox"].get("changes") or 0, "change"), "still waits" if s["inbox"].get("changes") == 1 else "still wait"))
        self.info.formattedText = "<br>".join(html.escape(x) for x in lines)
        self.table.isVisible = bool(rows)
        self.gen += 1
        for n, (kind, name, what) in enumerate(rows):
            tag = "%d_%d" % (self.gen, n)
            take = self.inp.addBoolValueInput("take_" + tag, "", True, "", True)
            who = self.inp.addTextBoxCommandInput("name_" + tag, "", html.escape(name), 1, True)
            how = self.inp.addTextBoxCommandInput("what_" + tag, "", html.escape(what), 1, True)
            for col, i in enumerate((take, who, how)):
                self.table.addCommandInput(i, n, col)
            self.rows.append((kind, name, take))

    def pull(self, args):
        try:
            picks = {(k, n): b.value for k, n, b in self.rows}

            def choose(rows):
                out = []
                for r in rows:
                    it = r.get("item") or r.get("was") or {}
                    out.append(picks.get((it.get("kind"), it.get("name")), True))
                return out
            des = design()
            if room_for_a_board(des):
                des.designIntent = adsk.fusion.DesignIntentTypes.HybridDesignIntentType
            cad = FusionCad(des)
            r = S.pull(self.client, cad, self.pid(), choose=choose, confirm=ask, system=SYSTEM, document=self.board())
            if r.get("cancelled"):
                return
            msg = "The board is here: %s." % plural(r["built"], "item")
            if r["took"] or r["rejected"]:
                msg = "The board is up to date: %s taken%s." % (plural(len(r["took"]), "change"), ", %d rejected (Junction was told)" % len(r["rejected"]) if r["rejected"] else "")
            say("\n\n".join([msg] + ([r["note"]] if r.get("note") else []) + cad.notes))
        except Exception as e:
            if isinstance(e, C.SignInNeeded):
                args.executeFailed = True
                args.executeFailedMessage = "Not signed in."
                C.logout()
                background.soon(lambda: sign_in_then("JunctionMcadPull"))
            else:
                fail(args, e)


def pull_created(args):
    got, PullDialog.ready = PullDialog.ready, None
    des = design()
    if got:
        PullDialog(args.command, des, got)
        return
    if intent(des) == "Assembly":
        room_for_a_board(des)
    if not C.settings()["signed_in"] and not ask("Sign in to Junction (%s)? Your browser opens to confirm." % C.settings()["server"]):
        return
    project, document = linked(des)

    def load(who):
        j = Junction()
        ps = j.projects()
        pid = project if any(p["id"] == project for p in ps) else ps[0]["id"] if ps else None
        return dict(look(j, pid, document if pid == project else None) if ps else {}, client=j, projects=ps)

    def then(got):
        if not got["projects"]:
            say("You have no Junction projects yet. Make one in Junction first.")
            return
        PullDialog.ready = got
        ui.commandDefinitions.itemById("JunctionMcadPull").execute()
    Task(load, then).start()


class PushDialog(Dialog):
    """What changed here since the last pull."""

    def __init__(self, cmd, des):
        super().__init__(cmd)
        cmd.isRepeatable = False
        cad = FusionCad(des)
        st, now, d = S.local_changes(cad)
        rows = [I.describe({"kind": "changed", "item": c["now"], "was": c["was"]}) for c in d["changed"]]
        rows += [I.describe({"kind": "added", "item": i}) for i in d["added"]]
        rows += [I.describe({"kind": "removed", "was": i}) for i in d["removed"]]
        shown = [html.escape(r) for r in cad.broken or rows] or ["Nothing has changed here since the last pull."]
        shown += ["<i>%s</i>" % html.escape(n) for n in cad.notes]
        self.text("changes", "<br>".join(shown), min(14, max(2, len(shown) + 1)))
        if not rows or cad.broken:
            cmd.isOKButtonVisible = False
            return
        cmd.okButtonText = "Send"
        cmd.setDialogInitialSize(480, 360)
        now_box = self.inp.addBoolValueInput("now", "Take them in Junction now", True, "", False)
        now_box.tooltip = "Change the board at once instead of leaving the proposal for review. You need edit rights in the project."
        self.on_ok(self.push)

    def push(self, args):
        try:
            now = self.inp.itemById("now").value
            r = S.push(Junction(), FusionCad(design()), apply_now=now, system=SYSTEM, confirm=ask)
            if r.get("cancelled"):
                return
            n = len(r.get("proposals") or [])
            if not n and r.get("note"):
                say(r["note"])
            elif now:
                say("Junction took %s of %s.%s" % (r.get("took", 0), plural(n, "change"), "\n\n" + "\n".join(r["failed"]) if r.get("failed") else ""))
            else:
                say("Sent %s to Junction for review. Pull again once somebody there has looked at %s." % (plural(n, "change"), "it" if n == 1 else "them"))
        except Exception as e:
            if isinstance(e, C.SignInNeeded):
                args.executeFailed = True
                args.executeFailedMessage = "Not signed in."
                C.logout()
                background.soon(lambda: sign_in_then("JunctionMcadPush"))
            else:
                fail(args, e)


def push_created(args):
    des = design()
    if not linked(des)[0]:
        raise C.JunctionError("Pull a board from Junction first. A push sends what changed since the last pull.")
    if not C.settings()["signed_in"]:
        background.soon(lambda: sign_in_then("JunctionMcadPush"))
        return
    PushDialog(args.command, des)


class SettingsDialog(Dialog):
    def __init__(self, cmd):
        super().__init__(cmd)
        cmd.setDialogInitialSize(420, 240)
        s = C.settings()
        self.server = self.inp.addStringValueInput("server", "Server", s["server"])
        self.server.tooltip = "junctioneda.com, or the address of your own Junction."
        self.text("who", html.escape("Signed in as %s." % s["login"] if s["signed_in"] else "Not signed in."), 1)
        self.enter = self.inp.addBoolValueInput("signin", "Sign in again" if s["signed_in"] else "Sign in", True, "", not s["signed_in"])
        self.leave = self.inp.addBoolValueInput("signout", "Sign out", True, "", False)
        self.leave.isEnabled = s["signed_in"]
        self.on_change(self.changed)
        self.on_ok(self.save)

    def changed(self, args):
        """Signing in and signing out at once makes no sense."""
        if args.input.id == "signout" and self.leave.value:
            self.enter.value = False
        elif args.input.id == "signin" and self.enter.value:
            self.leave.value = False

    def save(self, args):
        server = C.set_server(self.server.value)
        if self.leave.value:
            C.logout(server)
            say("Signed out of %s." % server)
        elif self.enter.value:
            Task(None, lambda who: say("Signed in to %s as %s." % (server, who)), sign_in=True, server=server).start()


def settings_created(args):
    SettingsDialog(args.command)


CREATED = {"JunctionMcadPull": pull_created, "JunctionMcadPush": push_created, "JunctionMcadSettings": settings_created, WAIT_ID: wait_created}


# ---------------------------------------------------------------- starting and stopping

def clear():
    """Take away our buttons, panels and event, also what a run that broke has left."""
    ws = ui.workspaces.itemById(WORKSPACE)
    for tab_id, panel_id in TABS:
        tab = ws.toolbarTabs.itemById(tab_id) if ws else None
        panel = tab.toolbarPanels.itemById(panel_id) if tab else None
        if panel:
            for cid, _, _ in CMDS:
                control = panel.controls.itemById(cid)
                if control:
                    control.deleteMe()
            panel.deleteMe()
    for cid in CREATED:
        d = ui.commandDefinitions.itemById(cid)
        if d:
            d.deleteMe()
    app.unregisterCustomEvent(EVENT_ID)


def run(context):
    try:
        clear()
        event = app.registerCustomEvent(EVENT_ID)
        connect(event, OnCustom, background.arrived, handlers)
        ws = ui.workspaces.itemById(WORKSPACE)
        panels = []
        for tab_id, panel_id in TABS:
            tab = ws.toolbarTabs.itemById(tab_id) if ws else None
            panel = tab.toolbarPanels.add(panel_id, "Junction") if tab else None
            if panel:
                panels.append(panel)
        for cid, name, tip in CMDS + [(WAIT_ID, "Junction", "")]:
            folder = os.path.join(HERE, "resources", cid)
            d = ui.commandDefinitions.addButtonDefinition(cid, name, tip, folder if os.path.isdir(folder) else "")
            connect(d.commandCreated, OnCreated, CREATED[cid], handlers)
            for panel in panels if cid != WAIT_ID else []:
                c = panel.controls.addCommand(d)
                if c:
                    c.isPromotedByDefault = cid != "JunctionMcadSettings"
                    c.isPromoted = c.isPromotedByDefault
    except Exception:
        ui.messageBox("Junction could not start:\n%s" % traceback.format_exc(), "Junction")


def stop(context):
    try:
        if Task.now:
            Task.now.cancel()
        clear()
        handlers.clear()
        dialogs.clear()
    except Exception:
        pass
    for name in [n for n in sys.modules if n.split(".")[0] == "junction_mcad"]:
        del sys.modules[name]    # a newer add-in put in this folder is read afresh at the next start
