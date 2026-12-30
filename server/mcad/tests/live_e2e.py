"""End-to-end test of the MCAD add-ins' core against a running Junction server: the same calls the Fusion 360 and
FreeCAD add-ins make (junction_mcad.sync with a stand-in CAD model), through /mcp with a desktop token.

  pull (the baseline goes out) -> the CAD side moves a part and adds a hole -> push (kept for review) -> the review
  through mcad_exchange (as the editor's dialog does it) -> pull again (nothing to ask) -> the board moves a part ->
  pull takes it -> push "take it now" turns a part -> the add-in zips download

and then what goes wrong: the connection breaks at every single step of a pull and of a push, two people pull at the
same moment, a proposal still waits when the next one is sent, the sign-in ends, the board is renamed, the project has
two boards, the board is gone, and a board of 1,000 parts.

Server and database as for the other end-to-end tests (see scripts/e2e.mjs), with node on the server's PATH:
  E2E_BASE=http://127.0.0.1:8099 E2E_PG_URL=postgres://postgres@127.0.0.1:55432/collabtest E2E_JWT_SECRET=testsecret \
    python3 mcad/tests/live_e2e.py
"""

import base64
import hashlib
import hmac
import io
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request
import uuid
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from junction_mcad import client as C  # noqa: E402
from junction_mcad import idx as I  # noqa: E402
from junction_mcad import sync as S  # noqa: E402

BASE = os.environ.get("E2E_BASE", "http://127.0.0.1:8099").rstrip("/")
PG = os.environ["E2E_PG_URL"]
SECRET = os.environ["E2E_JWT_SECRET"].encode()
passed = failed = 0


def check(name, ok, detail=""):
    global passed, failed
    print("%s  %s%s" % ("PASS" if ok else "FAIL", name, (" — " + str(detail)[:400]) if detail and not ok else ""))
    if ok:
        passed += 1
    else:
        failed += 1
    return ok


def b64(o):
    return base64.urlsafe_b64encode(json.dumps(o, separators=(",", ":")).encode()).rstrip(b"=").decode()


def mint(sub, login):
    now = int(time.time())
    head, body = b64({"alg": "HS256", "typ": "JWT"}), b64({"sub": sub, "login": login, "iat": now, "exp": now + 7200})
    sig = base64.urlsafe_b64encode(hmac.new(SECRET, ("%s.%s" % (head, body)).encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
    return "%s.%s.%s" % (head, body, sig)


def psql(sql):
    return subprocess.run(["psql", PG, "-At", "-c", sql], capture_output=True, text=True, check=True).stdout.strip()


uid = int(psql("INSERT INTO users (github_id, login, name) VALUES (-9481, 'mcad-ada', 'Ada') ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id").splitlines()[0])
psql("DELETE FROM projects WHERE owner_id = %d" % uid)
token = mint(uid, "mcad-ada")

def api(method, path, body=None, tok=None, headers=None):
    data = body if isinstance(body, bytes) else None if body is None else json.dumps(body).encode()
    h = {"Authorization": "Bearer " + (tok or token), "Content-Type": "application/json"}
    h.update(headers or {})
    raw = urllib.request.urlopen(urllib.request.Request(BASE + path, data=data, method=method, headers=h)).read()
    return json.loads(raw) if raw.strip() else None


def upload(name, files):
    """A project made of these files; its id."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for path, text in files.items():
            z.writestr(path, text)
    boundary = uuid.uuid4().hex
    body = (("--%s\r\nContent-Disposition: form-data; name=\"name\"\r\n\r\n%s\r\n" % (boundary, name)).encode()
            + ("--%s\r\nContent-Disposition: form-data; name=\"archive\"; filename=\"p.zip\"\r\nContent-Type: application/zip\r\n\r\n" % boundary).encode()
            + buf.getvalue() + ("\r\n--%s--\r\n" % boundary).encode())
    r = api("POST", "/api/projects", body, headers={"Content-Type": "multipart/form-data; boundary=" + boundary})
    return r.get("projectId") or r.get("id")


def pro(name):
    return json.dumps({"meta": {"filename": name + ".kicad_pro", "version": 3}})


# the project: the board of the IDX tests, with a project file to keep the exchange in
board = json.loads(subprocess.run(["node", os.path.join(HERE, "ts_bridge.js")], input='{"op":"board"}', capture_output=True, text=True, check=True).stdout)["text"]
pid = upload("enclosure-test", {"enclosure-test.kicad_pcb": board, "enclosure-test.kicad_pro": pro("enclosure-test")})
check("project uploaded", bool(pid), pid)

os.environ["HOME"] = os.path.join(HERE, ".e2e-home")   # the token store, away from the real one
C.CONFIG = os.path.join(os.environ["HOME"], ".junction", "mcad.json")
check("a desktop token is remembered with its login", C.remember(BASE, token) == "mcad-ada" and C.settings()["signed_in"])
j = C.Client()
check("list_projects through /mcp with the desktop token", any(p["id"] == pid for p in j.projects()))


class Cad(object):
    """A stand-in CAD model: what the add-ins' adapters do, without the CAD tool."""

    def __init__(self):
        self.items, self.state = [], None

    def read_items(self, synced):
        return [dict(i) for i in self.items]

    def build(self, items):
        self.items = [dict(i) for i in items]

    def load_state(self):
        return json.loads(json.dumps(self.state)) if self.state else None

    def save_state(self, s):
        self.state = json.loads(json.dumps(s))


cad = Cad()
r = S.pull(j, cad, pid, system="Fusion 360")
kinds = sorted(i["kind"] for i in cad.items)
check("first pull sends the baseline: board, cutout, parts, hole, keep-out", kinds == ["board", "component", "component", "cutout", "hole", "keepout"], kinds)
st = j.mcad(pid, "status")
check("Junction holds the baseline the CAD side has", st["baseline"] and st["baseline"]["items"] == 6 and not st.get("since_baseline", {}).get("changed"), st)

# the CAD side moves U1, flips C1 to the top and adds a boss hole
for i in cad.items:
    if i["name"] == "U1":
        i.update(x=13, y=12)
    if i["name"] == "C1":
        i.update(side="top")
cad.items.append({"key": "MCAD_HOLE_1", "kind": "hole", "name": "M3 boss", "x": 46, "y": 4, "d": 3.2, "plated": False})
r = S.push(j, cad, system="Fusion 360")
check("push is kept for review", r.get("held") and len(r["proposals"]) == 3, r)
st = j.mcad(pid, "status")
check("status shows the inbox", st.get("inbox") and st["inbox"]["changes"] == 3 and st["inbox"]["by"] == "mcad-ada", st.get("inbox"))
asked = []
r = S.pull(j, cad, pid, confirm=lambda t: asked.append(t) or False, system="Fusion 360")
check("pulling while the push waits asks first", r.get("cancelled") and "waiting for review" in asked[0], asked)

# someone in Junction reviews it (the dialog's Review link does the same through the editor)
listed = j.mcad(pid, "import")
ids = {p["name"]: p["id"] for p in listed["proposals"]}
check("the inbox lists its changes", sorted(ids) == ["C1", "M3 boss", "U1"], listed)
decided = j.mcad(pid, "import", decide={ids["U1"]: "accept", ids["M3 boss"]: "accept", ids["C1"]: "reject: the cap stays underneath"})
check("taking two of three changes the board", decided.get("took") == 2 and decided.get("board_changes", 0) >= 2, decided)
st = j.mcad(pid, "status")
check("the inbox is answered", not st.get("inbox"), st)
comps = {c["ref"]: c for c in (j.call("list_components", project=pid, document="board").get("components") or [])}
u1 = comps.get("U1") or {}
check("U1 is where the CAD side put it", abs((u1.get("x") or 0) - 13) < 1e-6 and abs((u1.get("y") or 0) - 12) < 1e-6, u1)

r = S.pull(j, cad, pid, confirm=lambda t: False, system="Fusion 360")
by = {i["name"]: i for i in cad.items}
check("pull brings the agreed board: the taken changes stay, the rejected flip goes back", not r.get("cancelled") and by["U1"]["x"] == 13 and by["C1"]["side"] == "bottom"
      and any(i["kind"] == "hole" and i["x"] == 46 for i in cad.items), r)

# the board moves C1; the CAD side takes it on its next pull
moved = j.call("apply_changes", project=pid, document="board", edits=[{"op": "move", "ref": "C1", "x": 25, "y": 12}])
st = j.mcad(pid, "status")
check("the board's change shows since the baseline", any(c["name"] == "C1" for c in (st.get("since_baseline") or {}).get("changed") or []), st)
seen = []
r = S.pull(j, cad, pid, choose=lambda rows: seen.extend(x["text"] for x in rows) or [True] * len(rows), system="Fusion 360")
check("pull lists the board's change and takes it", any("C1 moved" in t for t in seen) and r["took"] and next(i for i in cad.items if i["name"] == "C1")["x"] == 25, seen)
st = j.mcad(pid, "status")
check("Junction heard the answer: nothing pending, nothing since the baseline", not st.get("waiting_for_answer_to") and not (st.get("since_baseline") or {}).get("changed"), st)

# take at once: the CAD side turns U1 and the board follows straight away
for i in cad.items:
    if i["name"] == "U1":
        i["rot"] = 0
r = S.push(j, cad, apply_now=True, system="FreeCAD")
comps = {c["ref"]: c for c in (j.call("list_components", project=pid, document="board").get("components") or [])}
check("push with take-now turns U1 on the board", r.get("took") == 1 and abs((comps["U1"].get("rotation") or 0)) < 1e-6, (r, comps.get("U1")))
check("nothing left to push", S.push(j, cad, system="FreeCAD").get("note", "").startswith("Nothing"))

for kind in ("fusion", "freecad"):
    data = urllib.request.urlopen(BASE + "/download/mcad/" + kind).read()
    names = zipfile.ZipFile(io.BytesIO(data)).namelist()
    want = "Junction/Junction.py" if kind == "fusion" else "Junction/InitGui.py"
    check("the %s add-in downloads as a zip with the core" % kind, want in names and "Junction/junction_mcad/idx.py" in names, names[:5])


# ---------------------------------------------------------------- what goes wrong

class Shaky(C.Client):
    """A client whose connection breaks at the n-th call of the exchange: before the call arrives, or on its way back.
    It stays broken until up() is called."""

    def __init__(self, tok=None):
        super().__init__(BASE, tok)
        self.up()

    def up(self):
        self.n, self.at, self.after, self.dead = 0, None, False, False

    def breaks(self, at, after):
        self.up()
        self.at, self.after = at, after

    def _call(self, tool, args):
        if tool != "mcad_exchange":
            return super()._call(tool, args)
        self.n += 1
        if self.dead:
            raise C.ConnectionLost("The connection broke off.")
        if self.n == self.at:
            self.dead = True
            if self.after:
                super()._call(tool, args)
            raise C.ConnectionLost("The connection broke off.")
        return super()._call(tool, args)


def move(p, ref, x, y, document="board", client=None):
    (client or j).call("apply_changes", project=p, document=document, edits=[{"op": "move", "ref": ref, "x": x, "y": y}])


def differ(a, b):
    d = I.diff_items(a, b)
    return ["+" + i["name"] for i in d["added"]] + ["-" + i["name"] for i in d["removed"]] + ["%s: %s" % (c["now"]["name"], ", ".join(c["what"])) for c in d["changed"]]


def agreed(p, document=None):
    return I.read_idx(j.mcad(p, "get_baseline", inline=True, document=document)["idx"])["items"]


def place(items, name):
    i = next(i for i in items if i["name"] == name)
    return (i["x"], i["y"])


def on_board(p, ref, document="board"):
    c = next(c for c in j.call("list_components", project=p, document=document)["components"] if c["ref"] == ref)
    return (c["x"], c["y"])


FILES = {"enclosure-test.kicad_pcb": board, "enclosure-test.kicad_pro": pro("enclosure-test")}
_sleep, C.time.sleep = C.time.sleep, lambda s: None     # no pause before a call is made again
shaky = Shaky()

# the first pull, broken at each of its calls in turn
bad, broke = [], 0
for after in (False, True):
    for at in range(1, 9):
        p, cad = upload("shaky-first", FILES), Cad()
        shaky.breaks(at, after)
        try:
            S.pull(shaky, cad, p, system="Fusion 360")
        except C.ConnectionLost:
            broke += 1
            if cad.items or cad.state:
                bad.append((at, after, "something was built or saved although the pull failed"))
        shaky.up()
        S.pull(shaky, cad, p, confirm=lambda t: bad.append((at, after, t)) or True, system="Fusion 360")
        bad += [(at, after, x) for x in differ(agreed(p), cad.items) + differ(cad.items, cad.state["synced"])]
check("the first pull, broken at each call: nothing half done, and the next pull is right", broke >= 8 and not bad, (broke, bad))

# a later pull, with a change of the board to take and one to reject
p, cad = upload("shaky-pull", FILES), Cad()
S.pull(shaky, cad, p, system="Fusion 360")
bad, broke, told, n = [], 0, 0, 0
for after in (False, True):
    for at in range(1, 9):
        n += 1
        move(p, "U1", 12 + n * 0.25, 10)
        move(p, "C1", 22 + n * 0.25, 11)
        was = [dict(i) for i in cad.items]
        shaky.breaks(at, after)
        try:
            r = S.pull(shaky, cad, p, choose=lambda rows: ["U1" in x["text"] for x in rows], system="Fusion 360")
            told += 1 if r.get("note") else 0
        except C.ConnectionLost:
            broke += 1
            if differ(was, cad.items):
                bad.append((at, after, "the CAD model changed although the pull failed"))
        shaky.up()
        # the state is what the CAD model has, and Junction's agreed board is never ahead of it
        bad += [(at, after, "state", x) for x in differ(cad.state["synced"], cad.items)]
        if place(agreed(p), "U1") not in (place(cad.items, "U1"), place(was, "U1")):
            bad.append((at, after, "Junction agreed to more than is here"))
        r = S.pull(shaky, cad, p, confirm=lambda t: bad.append((at, after, t)) or True, system="Fusion 360")
        bad += [(at, after, "after", x) for x in differ(agreed(p), cad.items) + differ(cad.state["synced"], cad.items)]
        if place(cad.items, "U1") != (12 + n * 0.25, 10) or cad.state.get("answer") or r.get("note"):
            bad.append((at, after, "the next pull did not finish it", place(cad.items, "U1"), r))
check("a pull broken at each call: the CAD model, its state and Junction agree, and the next pull finishes it", broke == 6 and told == 2 and not bad, (broke, told, bad))

# a push, broken at each call: kept for review, and taken at once
for now in (False, True):
    p, cad = upload("shaky-push", FILES), Cad()
    S.pull(shaky, cad, p, system="Fusion 360")
    bad, broke, n, x0 = [], 0, 0, place(cad.items, "U1")[0]
    for after in (False, True):
        for at in range(1, 6):
            n += 1
            next(i for i in cad.items if i["name"] == "U1").update(x=12 + n * 0.25)
            shaky.breaks(at, after)
            try:
                S.push(shaky, cad, apply_now=now, system="Fusion 360")
            except C.ConnectionLost:
                broke += 1
            shaky.up()
            asked = []
            r = S.pull(shaky, cad, p, confirm=lambda t: asked.append(t) or False, system="Fusion 360")
            if not now and (len(asked) != 1 or not r.get("cancelled")):       # one question: not sent yet, or waiting there
                bad.append((at, after, "asked", asked))
            if place(cad.state["synced"], "U1")[0] not in (12 + n * 0.25, 12 + (n - 1) * 0.25 if n > 1 and now else x0):
                bad.append((at, after, "state", place(cad.state["synced"], "U1")))
            S.push(shaky, cad, apply_now=now, system="Fusion 360")
            st = j.mcad(p, "status")
            if now:
                if on_board(p, "U1")[0] != 12 + n * 0.25 or differ(agreed(p), cad.items) or differ(cad.state["synced"], cad.items):
                    bad.append((at, after, "after", on_board(p, "U1"), differ(agreed(p), cad.items), differ(cad.state["synced"], cad.items)))
            elif not st.get("inbox") or st["inbox"]["changes"] != 1:
                bad.append((at, after, "inbox", st.get("inbox")))
    check("a push %s broken at each call, then sent again: arrives once and is right" % ("taken at once," if now else "for review,"), broke >= 4 and not bad, (broke, bad))

# building fails half way in the CAD tool
p, cad = upload("half-built", FILES), Cad()
S.pull(j, cad, p, system="FreeCAD")
move(p, "U1", 14, 10)
move(p, "C1", 24, 11)
whole = cad.build


def half(items):
    cad.items = [dict(i) for i in items[:3]]
    raise RuntimeError("the kernel gave up")


cad.build = half
try:
    S.pull(j, cad, p, system="FreeCAD")
    ok = False
except RuntimeError:
    ok = True
cad.build = whole
st = j.mcad(p, "status")
check("a pull that fails while building: Junction is not told it was taken", ok and st["since_baseline"]["changed"] and cad.state.get("unfinished"), st)
try:
    S.push(j, cad, system="FreeCAD")
    ok = "nothing raised"
except C.JunctionError as e:
    ok = "Pull again" in str(e) or str(e)
check("nothing of a half built board is sent", ok is True and not j.mcad(p, "status").get("inbox"), ok)
asked = []
S.pull(j, cad, p, confirm=lambda t: asked.append(t) or True, system="FreeCAD")
check("the next pull puts it right without asking", not asked and not differ(agreed(p), cad.items) and not cad.state.get("unfinished") and place(cad.items, "U1") == (14, 10), asked)

# two people
uid2 = int(psql("INSERT INTO users (github_id, login, name) VALUES (-9482, 'mcad-ben', 'Ben') ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id").splitlines()[0])
p = upload("two-people", FILES)
psql("INSERT INTO permissions (project_id, user_id, role) VALUES ('%s', %d, 'editor') ON CONFLICT DO NOTHING" % (p, uid2))
ada, ben = Shaky(token), Shaky(mint(uid2, "mcad-ben"))
cad1, cad2 = Cad(), Cad()


def at_once(*jobs):
    """Run these at the same moment; what each raised."""
    gate, out = threading.Barrier(len(jobs)), [None] * len(jobs)

    def run(k):
        gate.wait()
        try:
            jobs[k]()
        except Exception as e:
            out[k] = "%s: %s" % (type(e).__name__, e)
    ts = [threading.Thread(target=run, args=(k,)) for k in range(len(jobs))]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    return [e for e in out if e]


errs = at_once(lambda: S.pull(ada, cad1, p, system="Fusion 360"), lambda: S.pull(ben, cad2, p, system="FreeCAD"))
check("two people make the first pull at the same moment: both have the board", not errs and not differ(cad1.items, cad2.items) and not differ(agreed(p), cad1.items) and len(cad1.items) == 6, errs)
bad = []
for n in range(1, 7):
    move(p, "U1", 12 + n * 0.5, 10)
    move(p, "C1", 22 + n * 0.5, 11)
    errs = at_once(lambda: S.pull(ada, cad1, p, system="Fusion 360"), lambda: S.pull(ben, cad2, p, choose=lambda rows: [False] * len(rows), system="FreeCAD"))
    bad += [(n, e) for e in errs]
    for c, who in ((cad1, ada), (cad2, ben)):
        bad += [(n, "state", x) for x in differ(c.state["synced"], c.items)]
        S.pull(who, c, p, confirm=lambda t: bad.append((n, t)) or True, system="Fusion 360" if c is cad1 else "FreeCAD")
    bad += [(n, "after", x) for c in (cad1, cad2) for x in differ(agreed(p), c.items)]
    if place(cad1.items, "U1") != (12 + n * 0.5, 10) or place(cad2.items, "U1") != (12 + n * 0.5, 10):
        bad.append((n, place(cad1.items, "U1"), place(cad2.items, "U1")))
check("two people take the board's changes at the same moment, one of them rejects: both end with the board", not bad, bad)

# the worst order: while Ben looks at the list, Ada pulls everything, and the board moves on
move(p, "U1", 20, 10)


def meanwhile(rows):
    S.pull(ada, cad1, p, system="Fusion 360")
    move(p, "U1", 21, 10)
    move(p, "C1", 30, 11)
    return [True] * len(rows)


S.pull(ben, cad2, p, choose=meanwhile, system="FreeCAD")
st = j.mcad(p, "status")
check("the board moved on while somebody read the list: the later change is still offered", place(cad2.items, "U1") == (20, 10) and len(st["since_baseline"]["changed"]) == 2 and not differ(agreed(p), cad2.items), st["since_baseline"])
for who, c in ((ada, cad1), (ben, cad2), (ada, cad1)):
    S.pull(who, c, p, system="Fusion 360" if c is cad1 else "FreeCAD")
check("and everybody has it after their next pull", place(cad1.items, "U1") == (21, 10) and not differ(cad1.items, cad2.items), differ(cad1.items, cad2.items))

# a proposal still waits when the next one is sent
next(i for i in cad1.items if i["name"] == "U1").update(x=15)
S.push(ada, cad1, system="Fusion 360")
next(i for i in cad2.items if i["name"] == "C1").update(x=28)
try:
    S.push(ben, cad2, system="FreeCAD")
    said = ""
except C.JunctionError as e:
    said = str(e)
check("another person's waiting proposal is not replaced without asking", "mcad-ada" in said and "Fusion 360" in said and j.mcad(p, "status")["inbox"]["by"] == "mcad-ada", said)
asked = []
r = S.push(ben, cad2, system="FreeCAD", confirm=lambda t: asked.append(t) or False)
check("asked, and no: it stays", r.get("cancelled") and len(asked) == 1 and j.mcad(p, "status")["inbox"]["by"] == "mcad-ada", asked)
next(i for i in cad1.items if i["name"] == "C1").update(x=27)
r = S.push(ada, cad1, system="Fusion 360", confirm=lambda t: asked.append(t) or False)
st = j.mcad(p, "status")
check("one's own waiting proposal is replaced by the next, which has everything", r.get("held") and len(asked) == 1 and st["inbox"]["changes"] == 2, st.get("inbox"))
r = S.push(ben, cad2, system="FreeCAD", confirm=lambda t: asked.append(t) or True)
check("asked, and yes: the new one waits instead", r.get("held") and j.mcad(p, "status")["inbox"]["by"] == "mcad-ben")
asked = []
S.pull(ada, cad1, p, confirm=lambda t: asked.append(t) or True, system="Fusion 360")
check("a pull does not call another person's proposal one's own", not any("still waiting for review" in t for t in asked), asked)

# take at once: only what this person sent is agreed in their CAD file, not what others changed
S.pull(ada, cad1, p, system="Fusion 360")
S.pull(ben, cad2, p, system="FreeCAD")
move(p, "C1", 33, 11)
S.pull(ada, cad1, p, system="Fusion 360")          # C1's move is agreed now, but Ben does not have it
next(i for i in cad2.items if i["name"] == "U1").update(x=17)
cad2.items.append({"key": "MCAD_HOLE_1", "kind": "hole", "name": "Boss", "x": 40, "y": 15, "d": 2.5, "plated": False})
S.push(ben, cad2, system="FreeCAD", apply_now=True, confirm=lambda t: asked.append(t) or True)
check("one's own older proposal is asked about as one's own", asked and "you sent from FreeCAD" in asked[-1], asked)
check("push with take-now leaves another person's change alone", on_board(p, "C1") == (33, 11) and on_board(p, "U1") == (17, 10), (on_board(p, "C1"), on_board(p, "U1")))
hole = next(i for i in cad2.state["synced"] if i["kind"] == "hole" and i["d"] == 2.5)
check("the state has the new hole under the board's own key, and not the other person's move", hole["key"] != "MCAD_HOLE_1" and place(cad2.state["synced"], "C1") != (33, 11), hole)
next(i for i in cad2.items if i["key"] == "MCAD_HOLE_1")["key"] = hole["key"]      # the add-ins find holes by their place
_, _, d = S.local_changes(cad2)
check("and nothing is left to send", not S._count(d), differ(cad2.state["synced"], cad2.items))
S.pull(ben, cad2, p, system="FreeCAD")
check("the next pull brings the other person's move", place(cad2.items, "C1") == (33, 11))

# the sign-in ends
C.remember(BASE, token[:-4] + "AAAA", 3600)
was, state = [dict(i) for i in cad1.items], json.dumps(cad1.state)
said = []
for job in (lambda: S.pull(C.Client(), cad1, p, system="Fusion 360"), lambda: C.Client()):
    try:
        job()
    except C.SignInNeeded as e:
        said.append(str(e))
check("a dead sign-in: said as such, forgotten, nothing touched", len(said) == 2 and "sign in again" in said[0] and "Sign in to Junction first" in said[1] and not C.settings()["signed_in"]
      and was == cad1.items and state == json.dumps(cad1.state), said)
C.remember(BASE, token)
check("the token store is for its owner only", os.stat(C.CONFIG).st_mode & 0o77 == 0, oct(os.stat(C.CONFIG).st_mode))

# the board is renamed
S.pull(j, cad1, p, system="Fusion 360")
api("POST", "/api/projects/%s/renamed" % p, {"renames": [{"from": "enclosure-test.kicad_pcb", "to": "case.kicad_pcb"}, {"from": "enclosure-test.kicad_pro", "to": "case.kicad_pro"}]})
move(p, "U1", 18, 10)
r = S.pull(j, cad1, p, confirm=lambda t: False, system="Fusion 360")
check("a renamed board is still the same board", not r.get("cancelled") and place(cad1.items, "U1") == (18, 10) and j.mcad(p, "status")["board"]["path"] == "case.kicad_pcb", r)

# two boards in one project, each with its own exchange
p2 = upload("two-boards", {"Main/Main.kicad_pcb": board, "Main/Main.kicad_pro": pro("Main"), "Panel/Panel.kicad_pcb": board.replace("U1", "U7").replace("C1", "C7"), "Panel/Panel.kicad_pro": pro("Panel")})
check("the project's boards are listed", sorted(j.boards(p2)) == ["Main/Main.kicad_pcb", "Panel/Panel.kicad_pcb"], j.boards(p2))
one, two = Cad(), Cad()
S.pull(j, one, p2, document="Main/Main.kicad_pcb", system="Fusion 360")
S.pull(j, two, p2, document="Panel/Panel.kicad_pcb", system="Fusion 360")
check("each CAD file has its own board", any(i["name"] == "U1" for i in one.items) and any(i["name"] == "U7" for i in two.items) and not any(i["name"] == "U7" for i in one.items))
next(i for i in two.items if i["name"] == "U7").update(x=16)
S.push(j, two, system="Fusion 360")
check("a push goes to its own board", bool(j.mcad(p2, "status", document="Panel/board").get("inbox")) and not j.mcad(p2, "status", document="Main/board").get("inbox"))
j.call("list_components", project=p2, document="Panel/board")            # the connection worked on the other one last
move(p2, "U1", 19, 10, "Main/board")
j.call("list_components", project=p2, document="Panel/board")
r = S.pull(j, one, p2, confirm=lambda t: False, system="Fusion 360")
check("a pull goes to its own board, whichever was used last", not r.get("cancelled") and place(one.items, "U1") == (19, 10), r)
r = S.pull(j, one, p2, document="Main/Main.kicad_pcb", confirm=lambda t: False, system="Fusion 360")
check("naming the same board again asks nothing", not r.get("cancelled") and one.state["document"] != "Main/Main.kicad_pcb", r)
asked = []
r = S.pull(j, one, p2, document="Panel/Panel.kicad_pcb", confirm=lambda t: asked.append(t) or False, system="Fusion 360")
check("linking a CAD file to the other board asks first", r.get("cancelled") and "another Junction board" in asked[0], asked)

# a board is gone: its PCB was put into the project's trash, first one, then the other
S.pull(j, one, p2, confirm=lambda t: True, system="Fusion 360")
S.pull(j, two, p2, confirm=lambda t: True, system="Fusion 360")
api("POST", "/api/projects/%s/docs/remove" % p2, {"folder": "Main", "force": True})
state, said, waits = json.dumps(one.state), [], j.mcad(p2, "status", document="Panel/board").get("inbox")
next(i for i in one.items if i["name"] == "U1").update(x=18.5)
was = [dict(i) for i in one.items]
try:
    S.push(j, one, system="Fusion 360")
except C.JunctionError as e:
    said.append(str(e))
r = S.pull(j, one, p2, confirm=lambda t: said.append(t) or False, system="Fusion 360")
check("a board that is gone: a push says so, a pull offers the one there is, and nothing is touched", len(said) == 2 and all("no longer in two-boards" in t for t in said) and "Link this document" in said[1]
      and r.get("cancelled") and state == json.dumps(one.state) and was == one.items and j.mcad(p2, "status", document="Panel/board").get("inbox") == waits, said)
S.pull(j, one, p2, confirm=lambda t: True, system="Fusion 360")
check("and links to it when asked to", any(i["name"] == "U7" for i in one.items) and one.state["document"] == two.state["document"])
api("POST", "/api/projects/%s/docs/remove" % p2, {"folder": "Panel", "force": True})
state, was, said = json.dumps(two.state), [dict(i) for i in two.items], []
next(i for i in two.items if i["name"] == "U7").update(x=18.5)
for job in (lambda: S.pull(j, two, p2, system="Fusion 360"), lambda: S.push(j, two, system="Fusion 360")):
    try:
        job()
    except C.JunctionError as e:
        said.append(str(e))
check("a project without any board says so, and nothing is touched", len(said) == 2 and all("no board any more" in t for t in said) and state == json.dumps(two.state), said)

# a board of 1,000 parts: its file is longer than an answer may be
n = 1000
big = board[:board.rindex(")")] + "".join(
    '\n  (footprint "Resistor_SMD:R_0402" (layer "F.Cu") (uuid "%s") (at %g %g %d) (property "Reference" "R%d" (at 0 -1) (layer "F.SilkS"))'
    ' (fp_rect (start -0.9 -0.5) (end 0.9 0.5) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "%s")))'
    % (uuid.UUID(int=k + 1), 1 + (k % 50) * 0.96, 1 + (k // 50) * 1.4, (k * 30) % 360, k + 1, uuid.UUID(int=10000 + k)) for k in range(n)) + "\n)\n"
p = upload("thousand", {"big.kicad_pcb": big, "big.kicad_pro": pro("big")})
cad = Cad()
t0 = time.time()
S.pull(j, cad, p, system="Fusion 360")
t1 = time.time()
check("a board of 1,000 parts is pulled whole", len(cad.items) == n + 6 and not differ(agreed(p), cad.items), len(cad.items))
for i in cad.items:
    if i["name"] in ("R1", "R1000"):
        i.update(x=i["x"] + 0.25)
S.push(j, cad, system="Fusion 360", apply_now=True)
t2 = time.time()
S.pull(j, cad, p, confirm=lambda t: False, system="Fusion 360")
check("and two of its parts are moved", not differ(agreed(p), cad.items) and abs(on_board(p, "R1")[0] - 1.25) < 1e-6)
print("      1,000 parts: first pull %.1f s, push %.1f s, pull with nothing new %.1f s" % (t1 - t0, t2 - t1, time.time() - t2))
C.time.sleep = _sleep

print("\n%d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
