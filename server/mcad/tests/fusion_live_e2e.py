"""End-to-end test of the Fusion 360 add-in against a running Junction server.  The add-in is the real one; Fusion is
played by the strict stand-in (fake_adsk), so no Fusion is needed, and none is opened.

  sign in through the server's own Allow page -> pull a board with round corners, a slot and a round cutout -> move, turn
  and flip parts, drill a hole, draw a keep-out, cut a corner, all as a person does it -> push (kept for review) -> the
  review: two turned down -> pull (what was turned down goes back) -> the board changes in Junction -> pull asks and
  takes it -> push "take them now" -> the sign-in is revoked -> it signs in again and goes on -> a project with two boards

Server and database as for live_e2e.py:
  E2E_BASE=http://127.0.0.1:8099 E2E_PG_URL=postgres://postgres@127.0.0.1:55432/collabtest E2E_JWT_SECRET=testsecret \
    python3 mcad/tests/fusion_live_e2e.py [board.kicad_pcb]
"""

import base64
import hashlib
import hmac
import io
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import uuid
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import fusion_addin_test as T  # noqa: E402
from fusion_addin_test import F, I, PULL, PUSH, RIG, adsk, inside  # noqa: E402

BASE = os.environ.get("E2E_BASE", "http://127.0.0.1:8099").rstrip("/")
PG = os.environ["E2E_PG_URL"]
SECRET = os.environ["E2E_JWT_SECRET"].encode()
passed = failed = 0


def check(name, ok, detail=""):
    global passed, failed
    print("%s  %s%s" % ("PASS" if ok else "FAIL", name, (" -- " + str(detail)[:600]) if detail and not ok else ""), flush=True)
    if ok:
        passed += 1
    else:
        failed += 1
    return ok


# ---------------------------------------------------------------- a person and a project

def b64(o):
    return base64.urlsafe_b64encode(json.dumps(o, separators=(",", ":")).encode()).rstrip(b"=").decode()


def mint(sub, login):
    now = int(time.time())
    text = "%s.%s" % (b64({"alg": "HS256", "typ": "JWT"}), b64({"sub": sub, "login": login, "iat": now, "exp": now + 7200}))
    return text + "." + base64.urlsafe_b64encode(hmac.new(SECRET, text.encode(), hashlib.sha256).digest()).rstrip(b"=").decode()


def psql(sql):
    return subprocess.run(["psql", PG, "-At", "-c", sql], capture_output=True, text=True, check=True).stdout.strip()


def upload(token, name, pcb, *more):
    """A project with one board, or with more of them, each in a folder of its own."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for path, text in ((name, pcb),) + more:
            z.writestr(path + ".kicad_pcb", text)
            z.writestr(path + ".kicad_pro", json.dumps({"meta": {"filename": path.split("/")[-1] + ".kicad_pro", "version": 3}}))
    b = uuid.uuid4().hex
    body = (("--%s\r\nContent-Disposition: form-data; name=\"name\"\r\n\r\n%s\r\n" % (b, name)).encode()
            + ("--%s\r\nContent-Disposition: form-data; name=\"archive\"; filename=\"p.zip\"\r\nContent-Type: application/zip\r\n\r\n" % b).encode()
            + buf.getvalue() + ("\r\n--%s--\r\n" % b).encode())
    req = urllib.request.Request(BASE + "/api/projects", data=body, method="POST",
                                 headers={"Authorization": "Bearer " + token, "Content-Type": "multipart/form-data; boundary=" + b})
    p = json.loads(urllib.request.urlopen(req).read())
    return p.get("projectId") or p.get("id")


def footprint(ref, x, y, rot=0, layer="F.Cu", w=4.0, h=3.0, extra=""):
    side = layer[0]
    lines = "".join('\n  (fp_line (start %s %s) (end %s %s) (stroke (width 0.05) (type solid)) (layer "%s.CrtYd") (uuid "%s"))' % (a, b, c, d, side, uuid.uuid4())
                    for a, b, c, d in ((-w / 2, -h / 2, w / 2, -h / 2), (w / 2, -h / 2, w / 2, h / 2), (w / 2, h / 2, -w / 2, h / 2), (-w / 2, h / 2, -w / 2, -h / 2)))
    return ('\n (footprint "Test:%s" (layer "%s") (uuid "%s") (at %s %s %s)\n  (property "Reference" "%s" (at 0 0 0) (layer "%s.SilkS") (uuid "%s"))'
            '\n  (property "Value" "v" (at 0 0 0) (layer "%s.Fab") (uuid "%s"))%s%s\n  (pad "1" smd rect (at -1 0) (size 0.6 0.6) (layers "%s.Cu") (uuid "%s")))') % (
                ref, layer, uuid.uuid4(), x, y, rot, ref, side, uuid.uuid4(), side, uuid.uuid4(), lines, extra, side, uuid.uuid4())


def test_board(thickness=1.6):
    """60 x 40 mm with corners of 3 mm, a slot, a round cutout, four mounting holes, parts on both sides, a keep-out."""
    k = 3 * math.sqrt(0.5)
    e = lambda t: '\n (%s (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "%s"))' % (t, uuid.uuid4())  # noqa: E731
    line = lambda a, b, c, d: e("gr_line (start %s %s) (end %s %s)" % (a, b, c, d))  # noqa: E731
    arc = lambda a, m, b: e("gr_arc (start %s %s) (mid %.6f %.6f) (end %s %s)" % (a + m + b))  # noqa: E731
    out = '(kicad_pcb (version 20240108) (generator "test") (general (thickness ' + str(thickness) + ')) (paper "A4")\n (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (36 "B.SilkS" user) (37 "F.SilkS" user) (44 "Edge.Cuts" user) (46 "B.CrtYd" user) (47 "F.CrtYd" user) (48 "B.Fab" user) (49 "F.Fab" user))\n (net 0 "")'
    out += line(103, 80, 157, 80) + arc((157, 80), (157 + k, 83 - k), (160, 83)) + line(160, 83, 160, 117) + arc((160, 117), (157 + k, 117 + k), (157, 120))
    out += line(157, 120, 103, 120) + arc((103, 120), (103 - k, 117 + k), (100, 117)) + line(100, 117, 100, 83) + arc((100, 83), (103 - k, 83 - k), (103, 80))
    out += line(126, 95, 134, 95) + arc((134, 95), (135.5, 96.5), (134, 98)) + line(134, 98, 126, 98) + arc((126, 98), (124.5, 96.5), (126, 95))
    out += e("gr_circle (center 145 104) (end 149 104) (fill none)")
    for i, (x, y) in enumerate(((105, 85), (155, 85), (105, 115), (155, 115)), 1):
        out += '\n (footprint "Test:Hole" (layer "F.Cu") (uuid "%s") (at %s %s)\n  (property "Reference" "H%d" (at 0 0 0) (layer "F.SilkS") (uuid "%s"))\n  (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask") (uuid "%s")))' % (
            uuid.uuid4(), x, y, i, uuid.uuid4(), uuid.uuid4())
    out += footprint("U1", 120, 90, 30) + footprint("J1", 101, 100, 90, w=8, h=6) + footprint("C1", 138, 113, -45, "B.Cu", w=2, h=1) + footprint("R1", 115, 108, w=2, h=1)
    out += '\n (zone (net 0) (net_name "") (layers "F&B.Cu") (uuid "%s") (name "Antenna") (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.25)\n  (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed)) (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))\n  (polygon (pts (xy 138 82) (xy 150 82) (xy 150 88) (xy 138 88))))' % uuid.uuid4()
    return out + "\n)\n"


# ---------------------------------------------------------------- the person at Fusion

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


class Live(T.Fusion):
    """The helpers of the add-in's own test, on the real server."""

    def runTest(self):
        pass

    def start(self, session):
        self.session, self.pages, self.may = session, [], threading.Event()

        T.FakeJunction, keep = lambda *_: type("J", (), {"url": BASE, "close": staticmethod(lambda: None)}), T.FakeJunction
        try:
            self.setUp()
        finally:
            T.FakeJunction = keep

    def browser(self, url):
        """The person's browser, signed in to Junction: it shows the page, and the person presses Allow."""
        self.opened.append(url)
        threading.Thread(target=self.press_allow, args=(url,), daemon=True).start()
        return True

    def press_allow(self, url):
        self.may.wait(60)
        open_ = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect()).open
        page = open_(urllib.request.Request(url, headers={"Cookie": self.session})).read().decode()
        self.pages.append(page)
        code = re.search(r'name="code" value="([^"]+)"', page).group(1)
        try:
            open_(urllib.request.Request(BASE + "/auth/desktop/confirm", data=urllib.parse.urlencode({"code": code}).encode()))
        except urllib.error.HTTPError as e:
            self.pages.append(open_(e.headers["Location"]).read().decode())

    def client(self):
        return self.J.C.Client()

    def baseline(self, pid, document=None):
        return I.read_idx(self.J.C.Client.mcad(self.client(), pid, "get_baseline", inline=True, document=document)["idx"])["items"]

    def same_as_junction(self, pid, name, document=None):
        """What is in the design is the agreed board, and nothing is left to send or to take."""
        cad, base = self.cad(), self.baseline(pid, document)
        d = I.diff_items(base, cad.read_items(base))
        st = self.client().mcad(pid, "status", document=document)
        since = st.get("since_baseline") or {}
        with inside():
            solids = [b for b in cad.pcb()._bodies if b._here()]
            sick = adsk.core.Application._it._doc_now._design._sick()
        outline = any(i["kind"] == "board" for i in base)       # a board without one has its parts here, and no solid
        check(name, not d["added"] and not d["removed"] and not d["changed"] and not any(since.values()) and len(solids) == outline and not sick and not cad.broken,
              ([(c["now"]["name"], c["what"]) for c in d["changed"]], [i["name"] for i in d["added"]], [i["name"] for i in d["removed"]], since, len(solids), sick, cad.broken))
        return base


def run(pcb):
    uid = int(psql("INSERT INTO users (github_id, login, name) VALUES (-9482, 'fusion-ada', 'Ada') ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id").splitlines()[0])
    psql("DELETE FROM projects WHERE owner_id = %d" % uid)
    token = mint(uid, "fusion-ada")
    pid = upload(token, "enclosure-test", pcb)
    me = Live()
    me.start("%s=%s" % (os.environ.get("E2E_COOKIE", "kc_session"), token))
    try:
        session(me, pid)
        if len(sys.argv) < 2:
            two = upload(token, "two-boards", pcb, ("panel/panel", test_board(1.0)))
            two_boards(me, two)
    finally:
        me.tearDown()
        me.doCleanups()
    check("no call broke a rule of Autodesk's reference", not RIG.faults, RIG.faults)


def session(me, pid):
    # -- sign in and pull
    RIG.answers = [True]
    F.press(PULL)
    there = F.idle(lambda: F.running() is not None and F.field("text") is not None and len(me.opened) == 1, 40)
    check("the sign-in window is there", there and "<b>Allow</b>" in F.field("text")._html, RIG.boxes)
    me.may.set()
    ready = F.idle(lambda: F.running() is not None and F.field("project") is not None, 40)
    if not check("Allow on the server's page signs in, and the pull goes on by itself", ready and me.J.C.settings()["login"] == "fusion-ada", (RIG.boxes, me.pages)):
        return
    t = time.time()
    check("the first pull builds the board", F.ok(), RIG.boxes)
    print("      %s (%.1f s)" % (" | ".join(b.replace("\n", " ") for b in me.boxes()), time.time() - t))
    base = me.same_as_junction(pid, "the design is the board: every item read back the same")
    F.press(PUSH)
    check("a push right after a pull has nothing to send", "Nothing has changed here" in F.field("changes")._html, F.field("changes")._html)
    F.cancel()
    if len(sys.argv) > 1:
        return      # another board than the test's own: only pulled and read back

    kinds = sorted(c.classType().split("::")[-1] for c in me.sketch().sketchCurves)
    check("round corners are arcs, the slot is two lines and two arcs, the round cutout and the holes are circles",
          (kinds.count("SketchArc"), kinds.count("SketchLine"), kinds.count("SketchCircle")) == (6, 6, 5), kinds)

    # -- the person works
    me.board.baseline = base
    me.move("U1", x=122, y=91, rot=75)
    me.move("C1", side="top")
    me.move("R1", x=117)
    with RIG.person("Capture Position"):        # Fusion asks for it before a sketch, else the parts go back
        me.cad().des.snapshots.add()
    sk, comp = me.sketch(), me.pcb()
    P = adsk.core.Point3D.create
    with RIG.person("draw"):
        sk.sketchCurves.sketchCircles.addByCenterRadius(P(11.0, -11.5, 0), 0.15)
        ko = comp.sketches.add(comp.xYConstructionPlane)
        ko.name = "Keep-out: Boss [component]"
        ko.sketchCurves.sketchCircles.addByCenterRadius(P(12.5, -11.4, 0), 0.4)
        # the corner at the top right is cut off: its arc goes, a line comes
        a = next(c for c in sk.sketchCurves if c.classType().endswith("SketchArc") and c.geometry.center.x > 15.5 and c.geometry.center.y > -9)
        p, q = (a.startSketchPoint, a.endSketchPoint)
        sk.sketchCurves.sketchLines.addByTwoPoints(p, q)
        a.deleteMe()
    F.press(PUSH)
    said = F.field("changes")._html
    check("the push window lists the six changes", said.count("<br>") == 5, said)
    print("      " + said.replace("<br>", " | "))
    check("sent for review", F.ok() and any("for review" in b for b in RIG.boxes[-1:]), RIG.boxes[-2:])
    me.boxes()

    # -- the review, as the window in Junction does it
    j = me.client()
    listed = j.mcad(pid, "import")
    ids = {p["name"]: p["id"] for p in listed["proposals"]}
    check("Junction has the same six", len(ids) == 6, listed)
    no = {"C1": "reject: it stays underneath", "R1": "reject: too near the slot"}
    r = j.mcad(pid, "import", decide={i: no.get(n, "accept") for n, i in ids.items()})
    check("four are taken", r.get("took") == 4, r)
    RIG.answers = []
    me.open_pull()
    check("pull again", F.ok(), RIG.boxes[-2:])
    print("      " + " | ".join(b.replace("\n", " ") for b in me.boxes()))
    base = me.same_as_junction(pid, "taken changes stay, the two turned down go back, nothing is left over")
    by = {i["name"]: i for i in base}
    check("C1 is underneath again, U1 where it was put", by["C1"]["side"] == "bottom" and by["U1"]["x"] == 122 and by["U1"]["rot"] == 75, (by["C1"], by["U1"]))
    check("the keep-out drawn here is one, not two", sum(1 for s in me.pcb().sketches if s.name.startswith("Keep-out")) == 2, [s.name for s in me.pcb().sketches])

    # -- the board changes in Junction
    keep = {n: me.occ(n) for n in ("U1", "J1", "C1", "R1")}
    j.call("apply_changes", project=pid, document="board", edits=[{"op": "move", "ref": "C1", "x": 142, "y": 113}, {"op": "move", "ref": "J1", "x": 101, "y": 98}])
    me.open_pull()
    rows = F.rows()
    check("pull shows both moves", len(rows) == 2, rows)
    print("      " + " | ".join(" ".join(str(x) for x in r) for r in rows))
    F.tick(next(i for i, r in enumerate(rows) if "J1" in str(r)), False)
    check("one taken, one not", F.ok(), RIG.boxes[-2:])
    print("      " + " | ".join(b.replace("\n", " ") for b in me.boxes()))
    cad = me.cad()
    now = {i["name"]: i for i in cad.read_items(me.baseline(pid))}
    check("C1 is at its new place, J1 at the old one, and they are the same parts as before", now["C1"]["x"] == 142 and now["J1"]["y"] == 100 and all(o.isValid for o in keep.values()), (now["C1"], now["J1"]))

    # -- take them now
    me.board.baseline = me.baseline(pid)
    me.move("U1", rot=0)
    said = me.push(now=True)
    comps = {c["ref"]: c for c in j.call("list_components", project=pid, document="board").get("components") or []}
    check("\"Take them in Junction now\" turns U1 on the board", any("took 1 of 1" in b for b in said) and abs(comps["U1"].get("rotation") or 0) < 1e-6, (said, comps.get("U1")))

    # -- the sign-in is not good any more
    me.J.C.remember(BASE, mint(987654321, "fusion-ada"))
    n = len(me.opened)
    RIG.answers = [True]
    me.move("U1", x=121)
    F.press(PUSH)
    if F.running():
        F.ok()
    F.idle(lambda: len(me.opened) > n and F.running() is not None and F.field("changes") is not None, 40)
    check("a sign-in that is refused: the add-in signs in again and shows the push again", len(me.opened) > n and F.field("changes") is not None, RIG.boxes[-3:])
    if F.running():
        check("and sends", F.ok() and "for review" in RIG.boxes[-1], RIG.boxes[-2:])


def two_boards(me, pid):
    """A project with a second board in a folder of its own: the window asks which, and the design stays with that one."""
    F.new_design(name="Panel")
    me.open_pull()
    F.set_input(F.field("project"), "two-boards")
    if not check("a project with two boards: the window asks which", F.field("board")._isVisible and F.field("board").selectedItem.name == "two-boards.kicad_pcb", F.field("info")._html):
        return
    F.set_input(F.field("board"), "panel/panel.kicad_pcb")
    check("the other board is pulled", F.ok(), (F.field("info")._html if F.running() else "", RIG.boxes[-2:]))
    base = me.same_as_junction(pid, "it is that board", "panel/panel.kicad_pcb")
    check("with its own thickness", next(i for i in base if i["kind"] == "board")["thickness"] == 1.0, base[:1])
    n = len(RIG.boxes)
    me.open_pull()
    now, said = F.field("board").selectedItem, F.field("info")._html
    check("the next pull shows the same board and asks nothing", now and now.name == "panel/panel.kicad_pcb" and F.ok() and len(RIG.boxes) == n + 1, (said, RIG.boxes[n:]))
    me.board.baseline = base
    me.move("U1", x=119)
    said = me.push()
    st = me.client().mcad(pid, "status", document="panel/panel.kicad_pcb")
    check("a push goes to that board", "for review" in said[-1] and (st.get("inbox") or {}).get("changes") == 1 and not me.client().mcad(pid, "status", document="two-boards.kicad_pcb").get("inbox"), (said, st))


if __name__ == "__main__":
    run(open(sys.argv[1], encoding="utf-8").read() if len(sys.argv) > 1 else test_board())
    print("\n%d passed, %d failed" % (passed, failed))
    sys.exit(1 if failed else 0)
