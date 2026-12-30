"""A small Junction for the Fusion add-in's tests: the sign-in pages, /mcp with list_projects and mcad_exchange, and a
board that is a list of items.  It talks HTTP, so the add-in's own client, sign-in and threads are all in the test."""

import base64
import hashlib
import json
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from junction_mcad import idx as I


def diff(was, now):
    """I.diff_items, without comparing what is the same thing (the test boards have outlines of many points)."""
    same = {i["key"] for i in was if i in now}
    return I.diff_items([i for i in was if i["key"] not in same], [i for i in now if i["key"] not in same])


class Board(object):
    """One project's board and its exchange with the MCAD side, as mcad_exchange keeps it."""

    def __init__(self, items):
        self.items, self.baseline, self.pending, self.held, self.told, self.calls = items, None, None, None, [], []
        self.sender = "ada"       # who sent what is held

    def named(self, name):
        return next(i for i in self.items if i["name"] == name)

    def change(self, which, **kw):
        self.items = [dict(i, **kw) if i["name"] == which else i for i in self.items]

    def drop(self, name):
        self.items = [i for i in self.items if i["name"] != name]

    def add(self, item):
        self.items = self.items + [item]

    def _apply(self, changes):
        """Changes of the MCAD side, taken onto the board; what the board adds gets a name of its own."""
        for c in changes:
            if c["kind"] == "removed":
                self.items = [i for i in self.items if i["key"] != c["was"]["key"]]
            elif c["kind"] == "added":
                self.items = self.items + [dict(c["item"], key="board-" + c["item"]["key"].lower())]
            else:
                self.items = [c["item"] if i["key"] == c["item"]["key"] else i for i in self.items]

    def review(self, accept):
        """Somebody in Junction looks at the held proposal: accept(change) says yes or no."""
        yes = [c for c in self.held["changes"] if accept(c)]
        self._apply(yes)
        self.baseline = list(self.items)
        self.held = None
        return len(yes)

    def tool(self, a):
        do = a["action"]
        self.calls.append(do)
        if do == "status":
            out = {"baseline": None, "inbox": {"sent": "2026-12-30T10:00:00Z", "by": self.sender, "from": "Fusion 360", "changes": len(self.held["changes"])} if self.held else None}
            if self.baseline is not None:
                d = diff(self.baseline, self.items)

                def row(i, what=None):
                    return {"kind": i["kind"], "name": i["name"], "what": what}
                out["baseline"] = {"agreed": "2026-12-30", "items": len(self.baseline)}
                out["since_baseline"] = {"changed": [row(c["now"], c["what"]) for c in d["changed"]], "added": [row(i) for i in d["added"]], "removed": [row(i) for i in d["removed"]]}
            return out
        if do == "send_baseline":
            self.baseline = list(self.items)
            return {"idx": I.write_idx("baseline", self.items)}
        if do == "get_baseline":
            return {"idx": I.write_idx("baseline", self.baseline)}
        if do == "send_changes":
            text, _ = I.changes_file(self.baseline, self.items)
            self.pending = {c["id"]: c for c in I.read_idx(text)["changes"]}
            return {"idx": text}
        assert do == "import", do
        f = I.read_idx(a["idx"])
        if self.pending and all(c["accepted"] is not None for c in f["changes"]):
            for c in f["changes"]:
                mine = self.pending[c["id"]]
                it = mine.get("item") or mine["was"]
                self.told.append((it["name"], c["accepted"]))
                if c["accepted"]:
                    self.baseline = I.merge_items(self.baseline, [mine["item"]] if mine["kind"] != "removed" else [], [it["key"]] if mine["kind"] == "removed" else [])
            self.pending = None
            return {"accepted": True}
        if a.get("hold"):
            self.held, self.sender = f, "ada"
            return {"held": True, "proposals": [{"id": c["id"], "applicable": True} for c in f["changes"]]}
        if a.get("decide"):
            yes = [c for c in f["changes"] if a["decide"].get(c["id"]) == "accept"]
            self._apply(yes)
            self.baseline = list(self.items)
            return {"took": len(yes)}
        return {"proposals": [{"id": c["id"], "applicable": True} for c in f["changes"]]}


class FakeJunction(object):
    """projects: {name: Board}, or {name: {path: Board}} for one with several boards ({}: none).
    allow(url) plays the browser: it opens the sign-in page and presses Allow."""

    def __init__(self, projects):
        self.projects = projects
        self.tokens, self.codes, self.n, self.slow, self.down = set(), {}, 0, 0.0, False
        me = self

        class Page(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def reply(self, status, body, kind="application/json", **headers):
                raw = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(raw)))
                for k, v in headers.items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):  # noqa: N802
                u = urllib.parse.urlsplit(self.path)
                q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
                assert u.path == "/auth/desktop/authorize", self.path
                assert q["code_challenge_method"] == "S256" and q["redirect_uri"].startswith("http://127.0.0.1:")
                me.n += 1
                code = "code%d" % me.n
                me.codes[code] = q
                self.reply(302, b"", Location="%s?%s" % (q["redirect_uri"], urllib.parse.urlencode({"code": code, "state": q["state"]})))

            def do_POST(self):  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if self.path == "/auth/desktop/token":
                    q = me.codes.pop(body["code"])
                    want = base64.urlsafe_b64encode(hashlib.sha256(body["code_verifier"].encode()).digest()).rstrip(b"=").decode()
                    assert want == q["code_challenge"] and body["redirect_uri"] == q["redirect_uri"]
                    return self.reply(200, {"access_token": me.token(), "expires_in": 86400})
                if me.slow:
                    time.sleep(me.slow)
                if self.headers.get("Authorization", "")[7:] not in me.tokens:
                    return self.reply(401, {"error": "no"})
                name, a = body["params"]["name"], body["params"]["arguments"]
                if name == "list_projects":
                    out = {"projects": [{"id": "id-" + n, "name": n} for n in me.projects]}
                else:
                    boards = me.projects[a["project"][3:]]
                    boards = boards if isinstance(boards, dict) else {a["project"][3:] + ".kicad_pcb": boards}
                    path = next((p for p in boards if a.get("document") in (None, p, "id-of-" + p)), None)
                    if name == "get_project":
                        out = {"documents": [{"path": p} for p in list(boards) + ["main.kicad_sch"]]}
                    elif not boards:
                        out = "%s has no board any more." % a["project"][3:]
                    elif not path:
                        out = "The board this was linked to is no longer in %s. The project has %s." % (a["project"][3:], next(iter(boards)))
                    else:
                        out = boards[path].tool(a)
                        if a["action"] == "status":
                            out["board"] = {"path": path.split("/")[-1], "id": "id-of-" + path}      # from the board's own folder
                self.reply(200, {"jsonrpc": "2.0", "id": body["id"], "result": {"isError": isinstance(out, str), "content": [{"type": "text", "text": out if isinstance(out, str) else json.dumps(out)}]}})
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Page)
        self.url = "http://127.0.0.1:%d" % self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, args=(0.02,), daemon=True).start()

    def token(self):
        self.n += 1
        part = base64.urlsafe_b64encode(json.dumps({"login": "ada", "n": self.n}).encode()).rstrip(b"=").decode()
        t = "x.%s.y" % part
        self.tokens.add(t)
        return t

    def allow(self, url):
        """The person's browser: the page opens, Allow is pressed, the browser goes to the add-in's address."""
        with urllib.request.urlopen(url, timeout=10) as r:
            return r.read()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()
