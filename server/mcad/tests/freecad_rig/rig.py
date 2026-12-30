"""Real clicks in a running FreeCAD (Xvfb and xdotool), against a running Junction server.  See README.md."""

import base64
import hashlib
import hmac
import io
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
import uuid
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
MCAD = os.path.dirname(os.path.dirname(HERE))
sys.dont_write_bytecode = True
sys.path.insert(0, MCAD)
from junction_mcad import client as C  # noqa: E402
from junction_mcad import idx as I  # noqa: E402

RIG = os.environ.get("FCRIG", "/tmp/fcrig-fc")
BASE = os.environ.get("E2E_BASE", "http://127.0.0.1:8099").rstrip("/")
PG = os.environ.get("E2E_PG_URL", "postgres://postgres:test@127.0.0.1:5432/collabtest")
SECRET = os.environ.get("E2E_JWT_SECRET", "testsecret").encode()
# name -> (display, the freecad program)
VERSIONS = json.loads(os.environ.get("FCRIG_VERSIONS") or '{"new": [61, "/opt/mamba/envs/fc_new/bin/freecad"], "v11": [62, "/opt/mamba/envs/fc_v11/bin/freecad"]}')

HELP = r'''
import json as _j
from PySide import QtCore as Q
try:
    from PySide import QtWidgets as W
except ImportError:
    from PySide import QtGui as W
def wmap(w, x=None, y=None):
    p = w.mapToGlobal(Q.QPoint(w.width()//2 if x is None else x, w.height()//2 if y is None else y)); return [p.x(), p.y()]
def modal():
    return W.QApplication.activeModalWidget()
def button(text):
    for w in W.QApplication.allWidgets():
        if isinstance(w, W.QAbstractButton) and w.isVisible() and w.isEnabled() and w.text().replace('&','') == text and (modal() is None or w.window() is modal()):
            return wmap(w) if not isinstance(w, (W.QCheckBox, W.QRadioButton)) else wmap(w, 10)
def modaltext():
    m = modal()
    if m is None: return None
    t = [m.windowTitle()]
    if isinstance(m, W.QMessageBox): t += [m.text(), m.informativeText()]
    for w in m.findChildren(W.QLabel):
        if w.isVisible(): t.append(w.text())
    for w in m.findChildren(W.QListWidget): t += [w.item(i).text() for i in range(w.count())]
    for w in m.findChildren(W.QTableWidget): t += [' | '.join(w.item(r,c).text() if w.item(r,c) else '' for c in range(w.columnCount())) for r in range(w.rowCount())]
    for w in m.findChildren(W.QAbstractButton):
        if w.isVisible() and w.text(): t.append('[%s%s]' % (w.text().replace('&',''), '' if w.isEnabled() else ' (off)'))
    return [x for x in t if x and not x.startswith('<!DOCTYPE')]
def objs():
    out = []
    for o in FreeCAD.ActiveDocument.Objects:
        r = getattr(o, 'JunctionRole', None)
        if not r: continue
        s = getattr(o, 'Shape', None); ok = s is not None and not s.isNull(); b = s.BoundBox if ok else None
        out.append(dict(name=o.Name, label=o.Label, type=o.TypeId, role=r, key=getattr(o, 'JunctionKey', None), state=list(o.State),
                        box=[round(v, 3) for v in (b.XMin, b.YMin, b.ZMin, b.XMax, b.YMax, b.ZMax)] if ok else None, vol=round(s.Volume, 3) if ok else None))
    return out
def by(label):
    return [o for o in FreeCAD.ActiveDocument.Objects if o.Label == label][0]
def placed(label):
    """Where an object is: [x, y, z], its turn in degrees, and whether it looks up (1) or down (-1)."""
    import math
    o = by(label); p = o.getGlobalPlacement() if hasattr(o, 'getGlobalPlacement') else o.Placement; a = p.Rotation.multVec(FreeCAD.Vector(1,0,0))
    return [round(v, 4) for v in p.Base], round(math.degrees(math.atan2(a.y, a.x)), 3) % 360, round(p.Rotation.multVec(FreeCAD.Vector(0,0,1)).z, 4)
def put(label, x, y, z, turn=0, flip=False):
    R = FreeCAD.Rotation(FreeCAD.Vector(0,0,1), turn)
    if flip: R = R.multiply(FreeCAD.Rotation(FreeCAD.Vector(1,0,0), 180))
    FreeCAD.ActiveDocument.openTransaction('Move'); by(label).Placement = FreeCAD.Placement(FreeCAD.Vector(x, y, z), R); FreeCAD.ActiveDocument.commitTransaction(); FreeCAD.ActiveDocument.recompute()
def treeitem(label):
    def find(m, parent):
        for r in range(m.rowCount(parent)):
            i = m.index(r, 0, parent)
            if m.data(i) == label: return i
            j = find(m, i)
            if j: return j
    for t in FreeCADGui.getMainWindow().findChildren(W.QTreeWidget):
        if not t.isVisible(): continue
        i = find(t.model(), Q.QModelIndex())
        if not i: continue
        p = i.parent()
        while p.isValid(): t.expand(p); p = p.parent()
        t.scrollTo(i); r = t.visualRect(i)
        return wmap(t.viewport(), min(r.left() + 40, r.right() - 2), r.center().y())
def prop(*path):
    """The value cell of a property in the Data tab, its groups opened."""
    for v in FreeCADGui.getMainWindow().findChildren(W.QTreeView):
        if 'PropertyEditor' not in v.metaObject().className() or not v.isVisible(): continue
        m = v.model()
        def find(parent, name):
            for r in range(m.rowCount(parent)):
                i = m.index(r, 0, parent)
                if str(m.data(i)).strip().lower() == name.lower(): return i
                if parent == Q.QModelIndex():
                    j = find(i, name)
                    if j: return j
        at = Q.QModelIndex()
        for name in path:
            at = find(at, name)
            if at is None: break
            v.expand(at)
        if at is None: continue
        c = at.sibling(at.row(), 1); v.scrollTo(c); r = v.visualRect(c)
        return wmap(v.viewport(), r.left() + r.width() // 2, r.center().y())
def combo(k=0):
    c = modal().findChildren(W.QComboBox)[k]; return wmap(c, c.width() - 12) if c.isVisible() else None
def choice(text, k=0):
    c = modal().findChildren(W.QComboBox)[k]; v = c.view()
    if not v.isVisible(): return None
    i = v.model().index(c.findText(text), 0); v.scrollTo(i); r = v.visualRect(i); return wmap(v.viewport(), r.center().x(), r.center().y())
def tick(row):
    """The check box of a row (its text holds `row`) of the list or the table in the open window."""
    m = modal()
    for l in m.findChildren(W.QListWidget):
        for i in range(l.count()):
            if row in l.item(i).text(): l.scrollToItem(l.item(i)); r = l.visualItemRect(l.item(i)); return wmap(l.viewport(), r.left() + 11, r.center().y())
    for t in m.findChildren(W.QTableWidget):
        for i in range(t.rowCount()):
            if row in t.item(i, 1).text(): t.scrollToItem(t.item(i, 1)); r = t.visualItemRect(t.item(i, 0)); return wmap(t.viewport(), r.left() + 11, r.center().y())
'''


class Rig(Exception):
    pass


class FC(object):
    def __init__(self, n):
        self.n = n
        self.disp = ":%d" % VERSIONS[n][0]
        self.dir = os.path.join(RIG, n)
        self.pid = None
        self.count = 0

    # -- the program
    def start(self):
        r = subprocess.run([os.path.join(HERE, "start.sh"), self.n, VERSIONS[self.n][1], str(VERSIONS[self.n][0])], capture_output=True, text=True, env=dict(os.environ, FCRIG=RIG))
        self.pid = int(r.stdout.strip().splitlines()[-1])
        with open(os.path.join(RIG, self.n + ".pid"), "w") as f:
            f.write(str(self.pid))
        self.attach(60)
        self.fx("FreeCADGui.activateWorkbench('JunctionWorkbench')")
        time.sleep(.5)
        return self

    def attach(self, wait=5):
        self.fx(HELP, wait)
        return self

    def alive(self):
        try:
            pid = int(open(os.path.join(RIG, self.n + ".pid")).read())
            os.kill(pid, 0)
            return open("/proc/%d/stat" % pid).read().split()[2] != "Z"
        except (OSError, ValueError):
            return False

    def stop(self):
        if self.alive():
            os.kill(int(open(os.path.join(RIG, self.n + ".pid")).read()), 9)
            time.sleep(.5)

    # -- Python inside it
    def fx(self, code, wait=30):
        self.count += 1
        name = "%d-%d.py" % (time.time() * 1e6, self.count)
        with open(os.path.join(self.dir, name), "w") as f:
            f.write(code)
        os.replace(os.path.join(self.dir, name), os.path.join(self.dir, "in", name))
        out, end = os.path.join(self.dir, "out", name), time.time() + wait
        while time.time() < end:
            if os.path.exists(out):
                with open(out) as f:
                    t = f.read().strip()
                os.remove(out)
                if t.startswith("ERR ") or "\nERR " in t:
                    raise Rig("%s: %s\n%s" % (self.n, code[-300:], t))
                return t
            time.sleep(.03)
        raise Rig("%s: FreeCAD does not answer (%s)" % (self.n, "running" if self.alive() else "it has stopped"))

    def val(self, expr, wait=30):
        return json.loads(self.fx("print(_j.dumps(%s))" % expr, wait).splitlines()[-1])

    # -- the mouse and the keyboard
    def x(self, *a):
        subprocess.run(["xdotool"] + [str(i) for i in a], env=dict(os.environ, DISPLAY=self.disp), check=True)

    def click(self, p, button=1, double=False):
        self.x("mousemove", p[0], p[1])
        time.sleep(.06)
        self.x("click", *(["--repeat", 2, "--delay", 60] if double else []), button)
        time.sleep(.2)

    def key(self, *k):
        self.x("key", *k)
        time.sleep(.2)

    def type(self, text):
        self.x("type", "--delay", 5, text)
        time.sleep(.15)

    def shot(self, name):
        f = os.path.join(RIG, "shots", "%s-%s.png" % (self.n, name))
        subprocess.run(["scrot", "-o", f], env=dict(os.environ, DISPLAY=self.disp))
        return f

    def wait(self, expr, what, wait=30):
        end = time.time() + wait
        while time.time() < end:
            v = self.val(expr)
            if v:
                return v
            time.sleep(.1)
        self.shot("missing")
        raise Rig("%s: no %s; the window shows %s" % (self.n, what, self.val("modaltext()")))

    def button(self, text, wait=20):
        self.click(self.wait("button(%r)" % text, "button %r" % text, wait))

    def modal(self, want=None, wait=30):
        end, t = time.time() + wait, None
        while time.time() < end:
            t = self.val("modaltext()")
            if t and (want is None or any(want in x for x in t)):
                return t
            time.sleep(.1)
        self.shot("missing")
        raise Rig("%s: no window with %r; have %s" % (self.n, want, t))

    def closed(self, wait=30):
        end = time.time() + wait
        while time.time() < end:
            if self.val("modaltext()") is None:
                return True
            time.sleep(.1)
        self.shot("missing")
        raise Rig("%s: a window is still open: %s" % (self.n, self.val("modaltext()")))

    def menu(self, item, top="Junction"):
        self.click(self.wait("[wmap(mb, mb.actionGeometry(a).center().x(), mb.actionGeometry(a).center().y()) for mb in [FreeCADGui.getMainWindow().menuBar()] for a in mb.actions() if a.text().replace('&','')==%r]" % top, "menu " + top)[0])
        q = self.wait("[wmap(m, m.actionGeometry(a).center().x(), m.actionGeometry(a).center().y()) for m in [W.QApplication.activePopupWidget()] if m for a in m.actions() if a.text().replace('&','')==%r]" % item, "menu item " + item, 5)
        self.click(q[0])

    def objs(self):
        return self.val("objs()")


class Proxy(object):
    """Between FreeCAD and the server, to break the connection: mode "pass", "down" (nobody answers), "stall" (accepts and
    says nothing), "login" (the sign-in is not known), or the name of an exchange action whose answer never arrives."""

    def __init__(self, port, to=BASE):
        import http.client
        import http.server
        import socketserver
        self.mode, self.url, self.seen, self.httpd, self.port = "pass", "http://127.0.0.1:%d" % port, [], None, port
        me = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.go(None)

            def do_POST(self):
                self.go(self.rfile.read(int(self.headers.get("Content-Length") or 0)))

            def go(self, body):
                act = re.search(rb'"action": ?"(\w+)"', body or b"")
                act = act.group(1).decode() if act else self.path
                me.seen.append(act)
                if me.mode == "stall":
                    time.sleep(60)
                    return
                if me.mode == "login":
                    self.send_response(401)
                    self.end_headers()
                    return
                c = http.client.HTTPConnection(to.split("//")[1], timeout=60)       # as it is, redirects and cookies too
                c.request(self.command, self.path, body, {k: v for k, v in self.headers.items() if k.lower() not in ("host", "connection", "accept-encoding")})
                a = c.getresponse()
                data = a.read()
                if me.mode == act:              # the server did it, the answer is lost
                    self.connection.close()
                    return
                self.send_response(a.status)
                for k, v in a.getheaders():
                    if k.lower() not in ("transfer-encoding", "content-length", "connection"):
                        self.send_header(k, v)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True
            allow_reuse_address = True
        self.make = lambda: S(("127.0.0.1", port), H)
        self.up()

    def up(self):
        import threading
        self.httpd = self.make()
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def down(self):
        if self.httpd:
            self.httpd.shutdown()
            self.httpd.server_close()
            self.httpd = None


# ---------------------------------------------------------------- checks

passed = failed = 0


def check(n, name, ok, d=""):
    global passed, failed
    print("%s %s  %s%s" % ("PASS" if ok else "FAIL", n, name, "" if ok else "  -- " + str(d)[:1200]), flush=True)
    passed += bool(ok)
    failed += not ok
    return ok


def done(n, t0):
    print("%s: %d passed, %d failed in %.0f s" % (n, passed, failed, time.time() - t0))
    sys.exit(1 if failed else 0)


# ---------------------------------------------------------------- the Junction side

def psql(q):
    return subprocess.run(["psql", PG, "-At", "-c", q], capture_output=True, text=True, check=True).stdout.strip()


def b64(o):
    return base64.urlsafe_b64encode(json.dumps(o, separators=(",", ":")).encode()).rstrip(b"=").decode()


def mint(sub, login):
    now = int(time.time())
    h, b = b64({"alg": "HS256", "typ": "JWT"}), b64({"sub": sub, "login": login, "iat": now, "exp": now + 7200})
    return "%s.%s.%s" % (h, b, base64.urlsafe_b64encode(hmac.new(SECRET, ("%s.%s" % (h, b)).encode(), hashlib.sha256).digest()).rstrip(b"=").decode())


def user(login, gh, browser=True):
    """A person on the test server; with browser, the one who is signed in in the rig's browser."""
    uid = int(psql("INSERT INTO users (github_id, login, name) VALUES (%d, '%s', '%s') ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id" % (gh, login, login)).splitlines()[0])
    if browser:
        with open(os.path.join(RIG, "user.json"), "w") as f:
            json.dump({"id": uid, "login": login}, f)
    return uid, mint(uid, login)


def upload(token, name, files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for k, v in files.items():
            z.writestr(k, v)
    b = uuid.uuid4().hex
    body = (("--%s\r\nContent-Disposition: form-data; name=\"name\"\r\n\r\n%s\r\n" % (b, name)).encode()
            + ("--%s\r\nContent-Disposition: form-data; name=\"archive\"; filename=\"p.zip\"\r\nContent-Type: application/zip\r\n\r\n" % b).encode()
            + buf.getvalue() + ("\r\n--%s--\r\n" % b).encode())
    r = json.loads(urllib.request.urlopen(urllib.request.Request(BASE + "/api/projects", data=body, method="POST", headers={"Authorization": "Bearer " + token, "Content-Type": "multipart/form-data; boundary=" + b})).read())
    return r.get("projectId") or r.get("id")


def test_board():
    return json.loads(subprocess.run(["node", os.path.join(os.path.dirname(HERE), "ts_bridge.js")], input='{"op":"board"}', capture_output=True, text=True, check=True).stdout)["text"]


def project(token, uid, name, board=None, boards=()):
    """A fresh project of that name with one board (None: the board of the IDX tests; "": no board), or with several,
    each in a folder of its own."""
    psql("DELETE FROM projects WHERE owner_id=%d AND name='%s'" % (uid, name))
    pro = lambda n: json.dumps({"meta": {"filename": n + ".kicad_pro", "version": 3}})
    if boards:
        return upload(token, name, {"%s/%s.%s" % (b, b, e): t for b in boards for e, t in (("kicad_pcb", test_board()), ("kicad_pro", pro(b)))})
    files = {name + ".kicad_pro": pro(name)}
    if board != "":
        files[name + ".kicad_pcb"] = board or test_board()
    else:
        files[name + ".kicad_sch"] = '(kicad_sch (version 20250114) (generator "eeschema") (uuid "11111111-1111-4111-8111-111111111111") (paper "A4") (lib_symbols) (sheet_instances (path "/" (page "1"))))'
    return upload(token, name, files)


def junction(token):
    """The person in Junction: the same tools the editor's dialog and an assistant use."""
    return C.Client(BASE, token)
