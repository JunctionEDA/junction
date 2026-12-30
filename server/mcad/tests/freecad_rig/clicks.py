"""The FreeCAD add-in with real clicks: sign in, pull, change, push, review in Junction, pull again.  See README.md.

  python3 clicks.py <version> [--start] [part ...]        (every part of PARTS, in order, when none is named)
"""

import json
import os
import re
import sys
import time

from rig import *  # noqa: F401,F403
from rig import BASE, FC, HERE, RIG, VERSIONS, Proxy, check, done, junction, project, psql, test_board, user

n = sys.argv[1]
only = [a for a in sys.argv[2:] if a != "--start"]
f = FC(n)
if "--start" in sys.argv:
    f.stop()
    f.start()
f.attach()
uid, token = user("mech-" + n, 990100 + ord(n[0]))
J = junction(token)
NAME = "Clicks " + n


def pid():
    return psql("SELECT id FROM projects WHERE owner_id=%d AND name='%s'" % (uid, NAME))


def item(key=None, name=None, items=None):
    """An item as the board in Junction has it now."""
    from junction_mcad import idx as I
    items = items or I.read_idx(J.mcad(pid(), "get_baseline", preview=True)["idx"])["items"]
    return next((i for i in items if i["key"] == key or i["name"] == name), None)


def mode(m):
    with open(os.path.join(RIG, "browser.mode"), "w") as fh:
        fh.write(m)


def close_all():
    f.fx("for d in list(FreeCAD.listDocuments()): FreeCAD.closeDocument(d)")


# ---------------------------------------------------------------- the parts of the test

def signin():
    """Settings: the server, a sign-in given up, the page opened again, one that goes through."""
    f.fx("from junction_mcad import client as C\nC.logout(%r)\nC.set_server(%r)" % (BASE, BASE))
    mode("ignore")
    f.menu("Junction Settings")
    t = f.modal("Junction Settings")
    check(n, "settings say who is signed in", "Not signed in" in t and "[Sign Out (off)]" in t, t)
    f.shot("settings-out")
    f.button("Sign In")
    t = f.modal("Sign In to Junction")
    time.sleep(2.5)
    f.shot("signin")
    check(n, "the sign-in window says what to do", any("Press Allow there" in x for x in t) and "[Open the Page Again]" in t and "[Cancel]" in t, t)
    before = len(open(os.path.join(RIG, "browser.urls")).read().splitlines())
    f.button("Open the Page Again")
    time.sleep(.5)
    urls = open(os.path.join(RIG, "browser.urls")).read().splitlines()
    check(n, "the page opens again at the same address", len(urls) == before + 1 and urls[-1].split()[1] == urls[-2].split()[1] and "app=FreeCAD" in urls[-1], urls[-2:])
    f.button("Cancel")
    check(n, "Cancel closes it without a word", f.closed(5))
    mode("allow")
    f.menu("Junction Settings")
    f.modal("Junction Settings")
    f.button("Sign In")
    t = f.modal("Signed in to", 40)
    check(n, "a second attempt after Cancel goes through", any("as mech-" in x for x in t), t)
    f.shot("signin-done")
    f.button("OK")
    f.menu("Junction Settings")
    t = f.modal("Junction Settings")
    check(n, "settings name the account", any("Signed in as mech-" in x for x in t) and "[Sign In Again]" in t, t)
    f.shot("settings-in")
    f.button("Close")
    f.closed()


def pull():
    """The first pull into a new document."""
    project(token, uid, NAME)
    close_all()
    f.menu("Pull from Junction")
    t = f.modal("Pull from Junction")
    f.shot("pull-first")
    check(n, "the first pull says what comes", any("Pull brings the whole board" in x for x in t), t)
    f.button("Pull")
    t = f.modal("Pulled the board")
    f.shot("pull-first-done")
    check(n, "and what came", any("2 parts, 1 hole, 1 cutout, 1 keep-out" in x for x in t), t)
    f.button("OK")
    f.closed()
    o = f.objs()
    check(n, "nothing is left to recompute", all(x["state"] == ["Up-to-date"] for x in o), [(x["label"], x["state"]) for x in o])
    check(n, "one undo step", f.val("FreeCAD.ActiveDocument.UndoNames") == ["Pull from Junction"], f.val("FreeCAD.ActiveDocument.UndoNames"))


def near(a, b, e=.01):
    return a is not None and abs(a - b) < e


def on_board():
    """The parts as the board in Junction has them."""
    return {c["ref"]: c for c in (J.call("list_components", project=pid(), document="board").get("components") or [])}


def agreed():
    from junction_mcad import idx as I
    return I.read_idx(J.mcad(pid(), "get_baseline", inline=True)["idx"])["items"]


def send(shot, take=False, untick=()):
    """Push with clicks: (the window's text, the message after it)."""
    f.menu("Push to Junction")
    t = f.modal("since the last pull")
    for u in untick:
        f.click(f.wait("tick(%r)" % u, "row " + u, 5))
    if take:
        f.button("Take them in Junction now, without a review (needs edit rights in the project)")
    f.shot(shot)
    f.button("Push")
    r = f.modal("Junction took" if take else "Sent ")
    f.shot(shot + "-done")
    f.button("OK")
    f.closed()
    return t, r


def fetch(shot, untick=(), press=None):
    """Pull with clicks: (the window's text, the message after it)."""
    f.menu("Pull from Junction")
    t = f.modal("Pull from Junction")
    for u in untick:
        f.click(f.wait("tick(%r)" % u, "row " + u, 5))
    if press:
        f.button(press)
    f.shot(shot)
    f.button("Pull")
    r = f.modal("Pulled the board")
    f.shot(shot + "-done")
    f.button("OK")
    f.closed()
    return t, "\n".join(r)


def pick(name, k=0):
    f.click(f.wait("combo(%d)" % k, "list of projects or boards", 5))
    f.click(f.wait("choice(%r, %d)" % (name, k), name + " in the list", 5))
    time.sleep(.6)


def nothing_to_send(name):
    f.menu("Push to Junction")
    t = f.modal()
    ok = check(n, name, any("Nothing has changed here" in x for x in t), t)
    f.button("OK" if ok else "Cancel")
    f.closed()


def answer(**words):
    """The review in Junction: name="accept" or name="reject: why" for each waiting change."""
    ps = J.mcad(pid(), "import")["proposals"]
    return J.mcad(pid(), "import", decide={p["id"]: words.get(p["name"].replace(" ", "_").replace("-", "_"), "reject") for p in ps})


def edit():
    """Parts moved by hand, turned and flipped, sent, one taken and one turned down, pulled again."""
    f.click(f.wait("treeitem('U1')", "U1 in the tree"))
    f.click(f.wait("prop('Placement', 'Position', 'x')", "Position x in the Data tab"), double=True)
    f.key("ctrl+a")
    f.type("13")
    f.key("Return")
    f.shot("edit-x")
    check(n, "U1 moves in the Data tab", near(f.val("placed('U1')")[0][0], 13), f.val("placed('U1')"))
    f.fx("put('U1', 13, -12, 1.6, 45)\nput('C1', 22, -11, 1.6)")
    t, r = send("edit-push")
    check(n, "both changes are listed", any("U1" in x for x in t) and any("C1" in x for x in t), t)
    check(n, "and sent for review", any("Sent 2 changes to Junction for review" in x for x in r), r)
    f.menu("Pull from Junction")
    t = f.modal("Pull from Junction")
    check(n, "the pull window says that they wait", any("2 changes you sent today at" in x and "wait for review" in x for x in t), t)
    f.shot("edit-waiting")
    f.button("Cancel")
    f.closed()
    answer(U1="accept", C1="reject: the cap stays underneath")
    c = on_board()["U1"]
    check(n, "Junction has U1 at 13, 12 and turned", near(c["x"], 13) and near(c["y"], 12) and near((c.get("rotation") or 0) % 360, 45), c)
    t, r = fetch("edit-answer")
    check(n, "the pull window says that there is an answer", any("Junction has answered the changes you sent" in x for x in t), t)
    check(n, "the answer: one taken, one not", "Junction took 1 of the 2 changes you sent" in r and "Not taken, back as on the board" in r and "C1" in r.split("Not taken, back")[1], r)
    if "answer" in J.mcad(pid(), "status"):
        check(n, "with the reason given in Junction", '("the cap stays underneath")' in r, r)
    check(n, "U1 stays, C1 is back underneath", near(f.val("placed('U1')")[0][0], 13) and near(f.val("placed('U1')")[1], 45) and f.val("placed('C1')")[2] == -1, (f.val("placed('U1')"), f.val("placed('C1')")))
    nothing_to_send("nothing is left to send")


def outline():
    """The outline drawn wider in the open sketch, a hole added and one deleted, a new keep-out; one change held back, the rest taken at once."""
    f.fx("""import Part
d=FreeCAD.ActiveDocument
sk=[o for o in d.Objects if getattr(o,'JunctionRole','')=='board-sketch'][0]
FreeCADGui.ActiveDocument.setEdit(sk.Name)
d.openTransaction('Drag')
g=[]
for x in sk.Geometry:
    if isinstance(x, Part.LineSegment):
        a,b=FreeCAD.Vector(x.StartPoint),FreeCAD.Vector(x.EndPoint)
        a.x=56 if abs(a.x-50)<1e-6 else a.x; b.x=56 if abs(b.x-50)<1e-6 else b.x
        x=Part.LineSegment(a,b)
    g.append(x)
sk.Geometry=g
sk.addGeometry(Part.Circle(FreeCAD.Vector(52,-26,0),FreeCAD.Vector(0,0,1),1.1),False)
d.commitTransaction()
FreeCADGui.activateWorkbench('JunctionWorkbench')""")
    f.shot("outline-open")               # FreeCAD greys Junction's commands until the sketch is closed
    f.fx("""import Part
FreeCADGui.ActiveDocument.resetEdit()
d=FreeCAD.ActiveDocument
d.openTransaction('Delete'); d.removeObject(by('H1').Name); d.commitTransaction()
d.openTransaction('Boss')
k=d.addObject('Sketcher::SketchObject','Boss'); k.Label='Keep-out: Boss [route]'
k.addGeometry(Part.Circle(FreeCAD.Vector(8,-23,0),FreeCAD.Vector(0,0,1),3),False)
d.commitTransaction()""")
    t, r = send("outline-push", take=True, untick=["H1"])
    rows = [x for x in t if any(w in x for w in ("outline", "Outline", "hole", "Keep-out", "keep-out", "H1"))]
    check(n, "outline, new hole, deleted hole and keep-out are listed", len(rows) >= 4, t)
    check(n, "three are taken at once", any("Junction took all 3 changes" in x for x in r), r)
    a = agreed()
    b = next(i for i in a if i["kind"] == "board")
    holes = sorted((round(i["x"], 2), round(i["y"], 2), round(i["d"], 2)) for i in a if i["kind"] == "hole")
    check(n, "Junction's board is 56 wide, with the new hole and still with H1", near(max(p[0] for p in b["poly"]), 56) and len(holes) == 2 and (52, 26, 2.2) in holes, (b["poly"][:4], holes))
    check(n, "and with the round keep-out for tracks", any(i["kind"] == "keepout" and i["name"] == "Boss" and i.get("keepout") == "route" and len(i["poly"]) > 12 for i in a), [i for i in a if i["kind"] == "keepout"])
    t, r = fetch("outline-pull")
    check(n, "what was held back is shown as changed here", any("H1" in x for x in t) and "[Keep these as they are here]" in t, t)
    check(n, "and stays as here", "1 change not in Junction yet stays as here" in r and f.val("len([o for o in FreeCAD.ActiveDocument.Objects if o.Label=='H1'])") == 0, r)
    check(n, "the keep-out sketch drawn here is the board's now, once", f.val("[(o.Name, bool(o.JunctionKey)) for o in FreeCAD.ActiveDocument.Objects if o.Label=='Keep-out: Boss [route]']") == [["Boss", True]], f.val("[(o.Name,o.Label) for o in FreeCAD.ActiveDocument.Objects]"))
    t, r = fetch("outline-replace", press="Replace them with the board")
    check(n, "replacing brings H1 back", f.val("len([o for o in FreeCAD.ActiveDocument.Objects if o.Label=='H1'])") == 1, r)
    nothing_to_send("nothing is left to send after that")
    bb = f.val("objs()")
    b = next(o for o in bb if o["role"] == "board")
    check(n, "the board is 56 wide here", near(b["box"][3], 56), b)


def both():
    """The board changes in Junction while things change here; one of the board's changes is not taken."""
    f.fx("put('U1', 16, -16, 1.6)")
    J.call("apply_changes", project=pid(), document="board", edits=[{"op": "move", "ref": "C1", "x": 25, "y": 12}, {"op": "move", "ref": "U1", "x": 15, "y": 15}])
    t, r = fetch("both", untick=["U1"])
    check(n, "both sides' changes are shown", len([x for x in t if " | " in x]) == 2 and any("U1" in x and "moved" in x for x in t if " | " not in x), t)
    check(n, "one taken, one not, one kept", "From the board" in r and "C1" in r.split("Not taken here")[0] and "U1" in r.split("Not taken here (Junction was told)")[1] and "1 change not in Junction yet stays as here" in r, r)
    check(n, "C1 moved, U1 as here", near(f.val("placed('C1')")[0][0], 25) and near(f.val("placed('U1')")[0][0], 16), (f.val("placed('C1')"), f.val("placed('U1')")))
    send("both-push")
    answer(U1="accept")
    t, r = fetch("both-answer")
    check(n, "the kept change is taken in the review", "Junction took the change you sent" in r and near(on_board()["U1"]["x"], 16), r)


def undo():
    """One Ctrl+Z takes back one pull; a send changes nothing in the model."""
    J.call("apply_changes", project=pid(), document="board", edits=[{"op": "move", "ref": "C1", "x": 30, "y": 14}])
    before = f.val("[o['box'] for o in objs()]")
    steps = f.val("FreeCAD.ActiveDocument.UndoNames")
    fetch("undo")
    after = f.val("[o['box'] for o in objs()]")
    check(n, "a pull is one step", f.val("FreeCAD.ActiveDocument.UndoNames") == ["Pull from Junction"] + steps, f.val("FreeCAD.ActiveDocument.UndoNames"))
    f.click(f.val("treeitem('Junction PCB')"))
    f.key("ctrl+z")
    check(n, "Ctrl+Z takes the whole pull back", f.val("[o['box'] for o in objs()]") == before and before != after)
    f.key("ctrl+shift+z") if f.val("FreeCAD.ActiveDocument.RedoCount") and False else f.fx("FreeCADGui.runCommand('Std_Redo')")
    check(n, "and Redo brings it again", f.val("[o['box'] for o in objs()]") == after)
    f.key("ctrl+z")
    t, r = fetch("undo-again")
    check(n, "a pull after the undo brings the board's change once more", f.val("[o['box'] for o in objs()]") == after, (t, r))
    f.fx("put('C1', 31, -14, 0, 0, True)")
    steps = f.val("FreeCAD.ActiveDocument.UndoNames")
    send("undo-push")
    check(n, "a send adds no undo step", f.val("FreeCAD.ActiveDocument.UndoNames") == steps, f.val("FreeCAD.ActiveDocument.UndoNames"))
    f.click(f.val("treeitem('Junction PCB')"))
    f.key("ctrl+z")
    check(n, "Ctrl+Z after a send takes the move back", near(f.val("placed('C1')")[0][0], 30), f.val("placed('C1')"))
    answer(C1="accept")
    t, r = fetch("undo-sent", press="Replace them with the board")
    check(n, "the pull window shows the move taken back here", any("C1 moved from (31, 14) to (30, 14)" in x for x in t), t)
    check(n, "and replacing brings what Junction took", near(f.val("placed('C1')")[0][0], 31), r)


def reopen():
    """Saved, closed, opened again: the exchange goes on."""
    p = os.path.join(RIG, n, "board.FCStd")
    f.fx("d=FreeCAD.ActiveDocument; d.saveAs(%r); FreeCAD.closeDocument(d.Name); FreeCAD.openDocument(%r); FreeCADGui.activateWorkbench('JunctionWorkbench')" % (p, p))
    time.sleep(.5)
    nothing_to_send("after opening the file again nothing differs")
    f.fx("put('U1', 18, -12, 1.6)")
    send("reopen-push")
    answer(U1="accept")
    t, r = fetch("reopen-pull")
    check(n, "and a change goes to Junction and back", "Junction took the change you sent" in r and near(on_board()["U1"]["x"], 18), r)


def second():
    """Another project's board in the same FreeCAD; each document keeps its own link."""
    other = project(token, uid, NAME + " two")
    first = f.val("FreeCAD.ActiveDocument.Name")
    f.menu("Pull from Junction")
    f.modal("Pull from Junction")
    pick(NAME + " two")
    t = f.modal("This document holds the board of")
    f.shot("second-pick")
    check(n, "the window says that the document holds another board", any("A pull replaces it with the board of %s two" % NAME in x for x in t), t)
    f.button("Pull")
    t = f.modal("already holds the board of")
    f.shot("second-ask")
    f.button("Pull into a New Document")
    f.modal("Pulled the board")
    f.button("OK")
    f.closed()
    d = f.val("[FreeCAD.ActiveDocument.Name, len(FreeCAD.listDocuments())]")
    check(n, "it comes in a document of its own", d[0] != first and d[1] == 2, d)
    f.fx("put('U1', 9, -9, 1.6)")
    send("second-push", take=True)
    a = {c["ref"]: c for c in J.call("list_components", project=other, document="board")["components"]}
    check(n, "a push goes to its own project", near(a["U1"]["x"], 9) and not near(on_board()["U1"]["x"], 9), a["U1"])
    f.fx("FreeCAD.closeDocument(FreeCAD.ActiveDocument.Name); FreeCAD.setActiveDocument(%r); FreeCADGui.activateWorkbench('JunctionWorkbench')" % first)
    nothing_to_send("the first document is untouched")


def enclosure():
    """A case drawn on the board and on U1 keeps standing when the outline gets corners and the part moves."""
    from junction_mcad import idx as I
    f.fx("""import sys
sys.path.insert(0, %r)
import io
src = io.open(%r, encoding='utf8').read().split('def test_build')[0]
G = {'__name__': 'geo', '__file__': %r}
exec(compile(src, 'geo', 'exec'), G)
import junction_freecad as J
FreeCAD.ActiveDocument.openTransaction('Case')
CASE = G['Enclosure'](FreeCAD.ActiveDocument, J.FreeCadCad(FreeCAD.ActiveDocument))
FreeCAD.ActiveDocument.commitTransaction()
FreeCADGui.activateWorkbench('JunctionWorkbench')""" % (os.path.dirname(HERE), os.path.join(os.path.dirname(HERE), "freecad_geometry.py"), os.path.join(os.path.dirname(HERE), "freecad_geometry.py")))
    names = f.val("[o.Name for o in FreeCAD.ActiveDocument.Objects]")
    base = agreed()
    now = json.loads(json.dumps(base))
    b = next(i for i in now if i["kind"] == "board")
    b["poly"] = [[0, 0], [56, 0], [56, 28], [54, 30], [0, 30]]
    b["poly"] = I.simplify(I.ccw(b["poly"]))
    u = next(i for i in now if i["name"] == "U1")
    u["x"], u["y"] = 12, 18
    text, _ = I.changes_file(base, now, system="Another CAD", sequence=50)
    ps = J.mcad(pid(), "import", idx=text)["proposals"]
    J.mcad(pid(), "import", idx=text, decide={p["id"]: "accept" for p in ps})
    t, r = fetch("enclosure")
    check(n, "changes agreed with another program are named", any("from another document or CAD program" in x and "U1" in x for x in t) and "U1" in r, (t, r))
    check(n, "no object of the case or the board is new or gone", f.val("[o.Name for o in FreeCAD.ActiveDocument.Objects]") == names)
    check(n, "nothing is in error", f.val("[o.Label for o in FreeCAD.ActiveDocument.Objects if 'Invalid' in o.State or 'Touched' in o.State]") == [], f.val("[(o.Label, o.State) for o in FreeCAD.ActiveDocument.Objects if 'Up-to-date' not in o.State]"))
    check(n, "the pocket went with U1", near(f.val("round(FreeCAD.ActiveDocument.getObject('PocketSketch').getGlobalPlacement().Base.x, 4)"), 12), f.val("str(FreeCAD.ActiveDocument.getObject('PocketSketch').getGlobalPlacement())"))
    f.shot("enclosure-end")


def errors():
    """The connection breaks at every point of a pull and a push; the sign-in ends; no rights; no outline; no board."""
    proxy = Proxy(int(os.environ.get("FCRIG_PROXY", 8194)) + sorted(VERSIONS).index(n))
    f.fx("""from junction_mcad import client as C
c = C._load(); c['tokens'][%r] = c['tokens'][%r]; C._save(c); C.set_server(%r)""" % (proxy.url, BASE, proxy.url))
    model = lambda: f.val("[[o['name'], o['box']] for o in objs()]")
    state = lambda: f.val("_j.loads([o for o in FreeCAD.ActiveDocument.Objects if hasattr(o, 'JunctionState')][0].JunctionState)")
    J.call("apply_changes", project=pid(), document="board", edits=[{"op": "move", "ref": "C1", "x": 28, "y": 9}])
    was, st, steps = model(), state(), f.val("FreeCAD.ActiveDocument.UndoNames")

    proxy.down()
    f.menu("Pull from Junction")
    t = f.modal("could not be reached")
    f.shot("error-down")
    check(n, "no server: said in words", any("Check the internet connection" in x for x in t), t)
    f.button("OK")
    f.closed()
    proxy.up()
    proxy.mode = "stall"
    f.menu("Pull from Junction")
    t = f.modal("Talking to Junction")
    f.shot("error-stall")
    f.button("Cancel")
    check(n, "a server that does not answer: Cancel ends the wait", f.closed(5))
    for at in ("send_changes", "get_baseline"):
        proxy.mode = "pass"
        f.menu("Pull from Junction")
        f.modal("Pull from Junction")
        proxy.mode = at
        f.button("Pull")
        t = f.modal("could not be reached")
        f.button("OK")
        f.closed()
        check(n, "the connection breaks at %s: nothing half done here" % at, model() == was and state() == st and f.val("FreeCAD.ActiveDocument.UndoNames") == steps, (f.val("FreeCAD.ActiveDocument.UndoNames"), t))
    proxy.mode = "pass"
    f.menu("Pull from Junction")
    f.modal("Pull from Junction")
    proxy.mode = "import"
    f.button("Pull")
    t = f.modal("Pulled the board")
    f.shot("error-untold")
    check(n, "it breaks after the board came: the board is here and Junction hears of it with the next pull", any("It is told with your next pull or push" in x for x in t) and near(f.val("placed('C1')")[0][0], 28) and "answer" in state(), t)
    f.button("OK")
    f.closed()
    proxy.mode = "pass"
    t, r = fetch("error-after")
    check(n, "the next pull tells it", "answer" not in state() and any(i["name"] == "C1" and near(i["x"], 28) for i in agreed()), (t, r))
    nothing_to_send("and nothing is left over")

    f.fx("put('C1', 27, -9, 0, 0, True)")
    was = model()
    f.menu("Push to Junction")
    f.modal("since the last pull")
    proxy.mode = "import"
    f.button("Push")
    t = f.modal("could not be reached")
    f.button("OK")
    f.closed()
    proxy.mode = "pass"
    check(n, "a push whose answer is lost leaves the model as it is", model() == was)
    f.menu("Pull from Junction")
    t = f.modal("Pull from Junction")
    check(n, "the pull window knows that they arrived all the same", any("1 change you sent today at" in x and "waits for review" in x for x in t), t)
    f.button("Cancel")
    f.closed()
    t, r = send("error-push-again")
    check(n, "the push window knows whose changes wait", any("The changes you sent today at" in x and "Sending again replaces them" in x for x in t), t)
    answer(C1="accept")
    t, r = fetch("error-push-pulled")
    check(n, "and it can be sent again", near(on_board()["C1"]["x"], 27), r)

    # the sign-in is not known any more
    proxy.mode = "login"
    f.menu("Pull from Junction")
    t = f.modal("Sign in again?")
    f.shot("error-signedout")
    check(n, "an ended sign-in asks to sign in again", any("Your sign-in to Junction has ended" in x for x in t) and "[Sign In]" in t, t)
    user("mech-" + n, 990100 + ord(n[0]))
    mode("allow")
    proxy.mode = "pass"
    f.button("Sign In")
    t = f.modal("Pull from Junction", 40)
    check(n, "and goes on with the pull by itself", True)
    f.button("Cancel")
    f.closed()

    # someone who may only look
    owner, ot = user("owner-" + n, 990200 + ord(n[0]), browser=False)
    look = project(ot, owner, NAME + " to look at")
    psql("INSERT INTO permissions (project_id, user_id, role) VALUES ('%s', %d, 'viewer')" % (look, uid))
    close_all()
    f.menu("Pull from Junction")
    f.modal("Pull from Junction")
    pick(NAME + " to look at")
    t = f.modal("You can only view")
    f.shot("error-viewer")
    check(n, "who may only look is told so and cannot pull", "[Pull (off)]" in t and any("you need the editor role" in x for x in t), t)
    f.button("Cancel")
    f.closed()
    check(n, "and no empty document is made", not f.val("list(FreeCAD.listDocuments())"), f.val("list(FreeCAD.listDocuments())"))

    # a board without an outline, a project without a board
    bare = test_board().replace('(layer "Edge.Cuts")', '(layer "Dwgs.User")')
    project(token, uid, NAME + " bare", bare)
    project(token, uid, NAME + " none", "")
    f.menu("Pull from Junction")
    f.modal("Pull from Junction")
    pick(NAME + " none")
    t = f.modal("has no board yet")
    f.shot("error-noboard")
    check(n, "a project without a board says so and cannot be pulled", "[Pull (off)]" in t, t)
    pick(NAME + " bare")
    f.button("Pull")
    t = f.modal("Pulled the board")
    f.shot("error-nooutline")
    check(n, "a board without an outline brings its parts and says it", any("no closed outline" in x for x in t) and f.val("sum(1 for o in objs() if o['role'] == 'part')") == 2, t)
    f.button("OK")
    f.closed()
    nothing_to_send("and nothing of it is to be sent")
    f.fx("C.set_server(%r)" % BASE)
    proxy.down()


def look():
    """Pictures of every window in FreeCAD's light and dark theme, to look at (<rig>/shots/<version>-look-*.png)."""
    for theme in ("Light", "Dark"):
        close_all()
        f.fx("""m = FreeCAD.ParamGet('User parameter:BaseApp/Preferences/MainWindow')
m.SetString('Theme', 'FreeCAD %s')
import os
for q in ('FreeCAD %s.qss', 'FreeCAD.qss'):
    if any(os.path.exists(os.path.join(d, q)) for d in Q.QDir.searchPaths('qss')): m.SetString('StyleSheet', q); break""" % (theme, theme))
        time.sleep(1)
        f.menu("Pull from Junction")
        f.modal("Pull from Junction")
        pick(NAME)
        f.shot("look-%s-pull" % theme.lower())
        f.button("Pull")
        f.modal("Pulled the board")
        f.button("OK")
        f.closed()
        f.fx("put('U1', 19, -13, 1.6)\nput('C1', 24, -8, 0, 90, True)")
        J.call("apply_changes", project=pid(), document="board", edits=[{"op": "move", "ref": "C1", "x": 29 + (theme == "Dark"), "y": 9}])
        f.menu("Pull from Junction")
        f.modal("Pull from Junction")
        time.sleep(.5)
        f.shot("look-%s-both" % theme.lower())
        f.button("Cancel")
        f.closed()
        f.menu("Push to Junction")
        f.modal("Push to Junction")
        f.shot("look-%s-push" % theme.lower())
        f.button("Cancel")
        f.closed()
        f.menu("Junction Settings")
        f.modal("Junction Settings")
        f.shot("look-%s-settings" % theme.lower())
        f.button("Close")
        f.closed()
    check(n, "pictures of every window in both themes", True)


def boards():
    """A project with two boards: each document holds one of them, known by its id."""
    if "board" not in J.mcad(pid(), "status"):
        print("     (this server's exchange knows one board for each project: left out)")
        return
    name = NAME + " pair"
    p = project(token, uid, name, boards=("Main", "Power"))
    f.fx("FreeCAD.newDocument('Empty')")
    f.menu("Pull from Junction")
    f.modal("Pull from Junction")
    pick(NAME)
    check(n, "one board: no choice of boards", not f.val("modal().findChildren(W.QComboBox)[1].isVisible()"))
    pick(name)
    check(n, "two boards: the window asks which", f.val("[modal().findChildren(W.QComboBox)[1].isVisible(), sorted(modal().findChildren(W.QComboBox)[1].itemText(i) for i in range(2))]") == [True, ["Main", "Power"]], f.modal())
    pick("Power", 1)
    f.shot("boards")
    f.button("Pull")
    f.modal("Pulled the board")
    f.button("OK")
    f.closed()
    f.fx("put('U1', 9, -9, 1.6)")
    send("boards-push", take=True)
    at = lambda d: {c["ref"]: c for c in J.call("list_components", project=p, document=d)["components"]}["U1"]["x"]
    check(n, "a push changes that board only", near(at("Power/Power.kicad_pcb"), 9) and not near(at("Main/Main.kicad_pcb"), 9), (at("Power/Power.kicad_pcb"), at("Main/Main.kicad_pcb")))
    f.menu("Pull from Junction")
    t = f.modal("Pull from Junction")
    check(n, "the next pull finds its board by itself", f.val("modal().findChildren(W.QComboBox)[1].currentText()") == "Power" and any("Nothing has changed" in x for x in t), t)
    pick("Main", 1)
    t = f.modal("This document holds the board Power of")
    f.shot("boards-other")
    f.button("Pull")
    f.modal("already holds the board Power of")
    f.button("Pull into a New Document")
    f.modal("Pulled the board")
    f.button("OK")
    f.closed()
    check(n, "the other board comes in a document of its own", not near(f.val("placed('U1')")[0][0], 9) and f.val("FreeCAD.ActiveDocument.Label") == "Main", f.val("FreeCAD.ActiveDocument.Label"))
    nothing_to_send("nothing of it is to be sent")


PARTS = [signin, pull, edit, outline, both, undo, reopen, second, enclosure, errors, boards, look]
if __name__ == "__main__":
    t0 = time.time()
    if f.val("modal() is not None"):
        f.key("Escape")
    f.fx("from junction_mcad import client as C\nC.set_server(%r)" % BASE)
    for p in PARTS:
        if only and p.__name__ not in only:
            continue
        try:
            p()
        except Exception as e:
            import traceback
            check(n, p.__name__ + " runs to its end", False, traceback.format_exc()[-900:])
            f.shot("broken-" + p.__name__)
            for _ in range(4):
                if f.val("modal() is None"):
                    break
                f.key("Escape")
    done(n, t0)
