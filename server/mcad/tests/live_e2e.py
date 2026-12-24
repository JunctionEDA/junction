"""End-to-end test of the MCAD add-ins' core against a running Junction server: the same calls the Fusion 360 and
FreeCAD add-ins make (junction_mcad.sync with a stand-in CAD model), through /mcp with a desktop token.

  pull (the baseline goes out) -> the CAD side moves a part and adds a hole -> push (kept for review) -> the review
  through mcad_exchange (as the editor's dialog does it) -> pull again (nothing to ask) -> the board moves a part ->
  pull takes it -> push "take it now" turns a part -> the add-in zips download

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

# the project: the board of the IDX tests, with a project file to keep the exchange in
board = json.loads(subprocess.run(["node", os.path.join(HERE, "ts_bridge.js")], input='{"op":"board"}', capture_output=True, text=True, check=True).stdout)["text"]
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w") as z:
    z.writestr("enclosure-test.kicad_pcb", board)
    z.writestr("enclosure-test.kicad_pro", json.dumps({"meta": {"filename": "enclosure-test.kicad_pro", "version": 3}}))
boundary = uuid.uuid4().hex
body = (("--%s\r\nContent-Disposition: form-data; name=\"name\"\r\n\r\nenclosure-test\r\n" % boundary).encode()
        + ("--%s\r\nContent-Disposition: form-data; name=\"archive\"; filename=\"p.zip\"\r\nContent-Type: application/zip\r\n\r\n" % boundary).encode()
        + buf.getvalue() + ("\r\n--%s--\r\n" % boundary).encode())
req = urllib.request.Request(BASE + "/api/projects", data=body, method="POST", headers={"Authorization": "Bearer " + token, "Content-Type": "multipart/form-data; boundary=" + boundary})
project = json.loads(urllib.request.urlopen(req).read())
pid = project.get("projectId") or project.get("id")
check("project uploaded", bool(pid), project)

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

print("\n%d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
