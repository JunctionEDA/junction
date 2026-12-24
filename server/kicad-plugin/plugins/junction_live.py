"""Junction for KiCad: join a Junction online project live from stock KiCad 10.

KiCad starts this when the Junction button in the PCB Editor's toolbar is pressed (an IPC API plugin).  It opens
its panel in the browser and keeps the open board in step with the online document until the board is closed,
KiCad quits or Leave is pressed.  Pressing the button again while it runs just brings the panel back.
"""

import json
import os
import sys
import threading
import time
import urllib.request
import webbrowser

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from junction_bridge import account  # noqa: E402
from junction_bridge.account import JunctionError  # noqa: E402
from junction_bridge.panel import Panel  # noqa: E402

PORT_FILE = os.path.join(os.path.expanduser("~"), ".junction", "kicad-plugin.port")


class Controller(object):
    def __init__(self):
        self.kb = None
        self.board_error = None
        self.session = None
        self.session_thread = None
        self.linked = None
        self.signin_pending = False
        self.downloaded = None
        self.error = None
        self.lock = threading.RLock()
        self._projects = None
        self.connect_board()

    # ------------------------------------------------------------ KiCad

    def connect_board(self):
        from junction_bridge.board import KiCadBoard
        try:
            self.kb = KiCadBoard()
            self.board_error = None
        except Exception as e:
            self.kb = None
            self.board_error = ("No board is open in KiCad's PCB Editor (%s). Open one, then press the Junction "
                                "button again." % e)
        self.read_link()

    def project_folder(self):
        p = self.kb.doc.project.path if self.kb else ""
        return p or os.path.dirname(self.kb.path)

    def project_name(self):
        n = self.kb.doc.project.name if self.kb else ""
        return n or os.path.splitext(os.path.basename(self.kb.path))[0]

    def read_link(self):
        self.linked = None
        if not self.kb:
            return
        srv, pid = account.read_link(self.kb.path)
        if not pid:
            return
        self.linked = {"projectId": pid, "server": srv}
        if srv and srv != account.server():
            account.set_server(srv)
        self.resolve_doc()

    def resolve_doc(self):
        if not self.linked or not account.token():
            return
        api = account.Api()
        info = api.project(self.linked["projectId"])
        self.linked["name"] = info.get("name")
        self.linked["url"] = "%s/p/%s" % (api.server, self.linked["projectId"])
        rel = os.path.relpath(self.kb.path, self.project_folder()).replace("\\", "/")
        boards = [d for d in info.get("docs") or [] if d.get("docType") == "kicad_pcb"]
        pick = [d for d in boards if d.get("path") == rel] or \
               [d for d in boards if os.path.basename(d.get("path") or "") == os.path.basename(rel)] or \
               (boards if len(boards) == 1 else [])
        if pick:
            self.linked["docId"] = pick[0]["docId"]
            self.linked["path"] = pick[0]["path"]
        else:
            self.error = ("The online project has no board named %s. Open the project's board, or pick the right "
                          "project." % rel)

    # ------------------------------------------------------------ the panel's calls

    def state(self):
        with self.lock:
            return {
                "server": account.server(), "login": account.login_name(), "signinPending": self.signin_pending,
                "board": self.kb.path if self.kb else None, "boardError": self.board_error,
                "linked": self.linked, "session": self.session.snapshot_state() if self.session else None,
                "downloaded": self.downloaded, "error": self.error,
            }

    def projects(self):
        return account.Api().projects()

    def action(self, name, body):
        with self.lock:
            self.error = None
            if name == "signin":
                self.signin_pending = True

                def done(login, err):
                    self.signin_pending = False
                    if err:
                        self.error = err
                    else:
                        try:
                            self.resolve_doc()
                            self.maybe_start()
                        except JunctionError as e:
                            self.error = str(e)
                account.start_login(done_cb=done)
            elif name == "signout":
                self.stop()
                account.logout()
            elif name == "server":
                account.set_server(body.get("url"))
            elif name == "link":
                if not self.kb:
                    raise JunctionError("Open a board first.")
                api = account.Api()
                account.write_link(self.project_folder(), self.project_name(), api.server, body["projectId"])
                self.read_link()
                self.maybe_start()
            elif name == "download":
                api = account.Api()
                info = api.project(body["projectId"])
                safe = "".join(ch if ch.isalnum() or ch in "-_. " else "_" for ch in (info.get("name") or "project")).strip() or "project"
                folder = os.path.join(os.path.expanduser("~"), "Documents", "Junction", safe)
                api.download(body["projectId"], folder)
                pro = [f for f in os.listdir(folder) if f.endswith(".kicad_pro")]
                stem = os.path.splitext(pro[0])[0] if pro else safe
                account.write_link(folder, stem, api.server, body["projectId"])
                boards = [d["path"] for d in info.get("docs") or [] if d.get("docType") == "kicad_pcb"]
                self.downloaded = os.path.join(folder, boards[0]) if boards else folder
            elif name == "start":
                self.maybe_start(force=True)
            elif name == "stop":
                self.stop()
            elif name == "refresh":
                self.connect_board()
            else:
                raise JunctionError("unknown action %s" % name)
        return {"ok": True}

    def maybe_start(self, force=False):
        if self.session or not self.kb or not self.linked or not self.linked.get("docId") or not account.token():
            if force and not (self.linked and self.linked.get("docId")):
                raise JunctionError("Pick the online project this board belongs to first.")
            return
        from junction_bridge.session import Session
        api = account.Api()
        self.session = Session(api, self.kb, {"projectId": self.linked["projectId"], "name": self.linked.get("name")},
                               {"docId": self.linked["docId"], "path": self.linked.get("path")},
                               log=lambda line: print(line, flush=True))
        self.session_thread = threading.Thread(target=self._run_session, daemon=True)
        self.session_thread.start()

    def _run_session(self):
        s = self.session
        s.run()
        print("session ended: %s" % s.status, flush=True)

    def stop(self):
        if self.session:
            self.session.stop()
            self.session = None


def already_running():
    try:
        with open(PORT_FILE, "r") as f:
            port = int(f.read().strip())
        with urllib.request.urlopen("http://127.0.0.1:%d/ping" % port, timeout=1.5) as r:
            if json.loads(r.read().decode()).get("ok"):
                return port
    except Exception:
        return None
    return None


def main():
    port = already_running()
    if port:
        webbrowser.open("http://127.0.0.1:%d/" % port)
        return
    c = Controller()
    panel = Panel(c)
    os.makedirs(os.path.dirname(PORT_FILE), exist_ok=True)
    with open(PORT_FILE, "w") as f:
        f.write(str(panel.port))
    print("Junction panel: %s" % panel.url, flush=True)
    if not os.environ.get("JUNCTION_NO_BROWSER"):
        webbrowser.open(panel.url)
    try:
        c.maybe_start()
    except JunctionError as e:
        c.error = str(e)
    # Stay while KiCad is there; leave a little after it quits.
    gone_since = None
    while True:
        time.sleep(3)
        alive = False
        try:
            if c.kb:
                c.kb.kicad.ping()
                alive = True
        except Exception:
            alive = False
        if alive:
            gone_since = None
        else:
            gone_since = gone_since or time.time()
            if time.time() - gone_since > 20:
                break
        if c.session is not None and c.session.stop_flag.is_set():
            c.session = None
    c.stop()
    panel.close()
    try:
        os.remove(PORT_FILE)
    except OSError:
        pass


if __name__ == "__main__":
    main()
