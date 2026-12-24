"""Signing in to Junction and calling its MCP tools, for the MCAD add-ins.

Sign-in is the desktop app's: the browser opens /auth/desktop/authorize with a PKCE challenge and a loopback
address on this computer, the person presses Allow, the one-time code comes back to the loopback listener and is
traded at /auth/desktop/token for a token that works as a Bearer on /mcp for 30 days.  The token is kept in
~/.junction/mcad.json (one per server), readable only by the person.

Only the Python standard library is used.
"""

import base64
import hashlib
import json
import os
import secrets
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer

DEFAULT_SERVER = "https://junctioneda.com"
CONFIG = os.path.join(os.path.expanduser("~"), ".junction", "mcad.json")
USER_AGENT = "Junction-MCAD-addin/1"


class JunctionError(Exception):
    """Something the person should read: a tool's answer that is an error, or the server out of reach."""


def _load():
    try:
        with open(CONFIG, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _save(cfg):
    os.makedirs(os.path.dirname(CONFIG), exist_ok=True)
    tmp = CONFIG + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=1)
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, CONFIG)


def settings():
    """The saved server address and who is signed in there."""
    cfg = _load()
    server = cfg.get("server") or DEFAULT_SERVER
    tok = (cfg.get("tokens") or {}).get(server) or {}
    return {"server": server, "login": tok.get("login"), "signed_in": bool(tok.get("token")) and tok.get("expires", 0) > time.time()}


def set_server(url):
    url = (url or DEFAULT_SERVER).strip().rstrip("/")
    if not url.startswith(("http://", "https://")):
        url = "https://" + url
    cfg = _load()
    cfg["server"] = url
    _save(cfg)
    return url


def _context():
    # Fusion's and FreeCAD's Pythons do not always find the system's certificates
    try:
        import certifi  # noqa: F401
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


def _http(method, url, body=None, headers=None, timeout=120):
    data = None
    h = {"User-Agent": USER_AGENT}
    h.update(headers or {})
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_context() if url.startswith("https:") else None) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except (urllib.error.URLError, OSError) as e:
        raise JunctionError("%s could not be reached: %s" % (urllib.parse.urlsplit(url).netloc, getattr(e, "reason", e)))


_PAGE = ("<!doctype html><meta charset=utf-8><title>Junction</title><body style=\"font:15px system-ui;background:#111;color:#eee;"
         "display:grid;place-items:center;height:90vh\"><div><h2>%s</h2><p>%s</p></div>")


def login(server=None, open_browser=webbrowser.open, timeout=300, pump=None):
    """Sign in through the browser (PKCE, loopback).  Returns the login.  Waits until the person answers; pump, when
    given, is called while waiting (a CAD tool's event loop, so it does not freeze)."""
    server = (server or settings()["server"]).rstrip("/")
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(16)
    got = {}
    done = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            if q.get("state", [""])[0] != state or "code" not in q:
                self.send_response(400)
                self.end_headers()
                self.wfile.write((_PAGE % ("Sign-in failed", "This answer was not for this sign-in. Try again from the add-in.")).encode())
                return
            got["code"] = q["code"][0]
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write((_PAGE % ("Signed in to Junction", "You can close this tab and go back to your CAD tool.")).encode())
            done.set()

        def log_message(self, *a):
            pass

    srv = HTTPServer(("127.0.0.1", 0), Handler)
    redirect = "http://127.0.0.1:%d/callback" % srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        url = "%s/auth/desktop/authorize?%s" % (server, urllib.parse.urlencode({
            "redirect_uri": redirect, "state": state, "code_challenge": challenge, "code_challenge_method": "S256"}))
        open_browser(url)
        if pump is None:
            ok = done.wait(timeout)
        else:
            end = time.time() + timeout
            while not done.is_set() and time.time() < end:
                pump()
                done.wait(0.05)
            ok = done.is_set()
        if not ok:
            raise JunctionError("Nobody answered the sign-in in the browser within %d minutes." % (timeout // 60))
    finally:
        srv.shutdown()
        srv.server_close()
    status, raw = _http("POST", server + "/auth/desktop/token", {"grant_type": "authorization_code", "code": got["code"], "code_verifier": verifier, "redirect_uri": redirect})
    if status != 200:
        raise JunctionError("The sign-in was refused (%d): %s" % (status, raw[:200].decode("utf-8", "replace")))
    tok = json.loads(raw.decode("utf-8"))
    return remember(server, tok["access_token"], tok.get("expires_in", 30 * 86400))


def remember(server, token, expires_in=30 * 86400):
    """Keep a token for a server (the sign-in does this; tests hand one in).  Returns the login it is for."""
    login_ = None
    try:
        payload = token.split(".")[1]
        login_ = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))).get("login")
    except Exception:
        pass
    cfg = _load()
    cfg["server"] = server.rstrip("/")
    cfg.setdefault("tokens", {})[cfg["server"]] = {"token": token, "login": login_, "expires": time.time() + float(expires_in) - 60}
    _save(cfg)
    return login_


def logout(server=None):
    cfg = _load()
    server = (server or cfg.get("server") or DEFAULT_SERVER).rstrip("/")
    (cfg.get("tokens") or {}).pop(server, None)
    _save(cfg)


class Client(object):
    """Calls Junction's MCP tools with the saved token."""

    def __init__(self, server=None, token=None):
        s = settings()
        self.server = (server or s["server"]).rstrip("/")
        if token is None:
            tok = (_load().get("tokens") or {}).get(self.server) or {}
            if not tok.get("token") or tok.get("expires", 0) <= time.time():
                raise JunctionError("Sign in to Junction first.")
            token = tok["token"]
        self.token = token
        self._id = 0

    def call(self, tool, **args):
        """One tool call; its answer (the JSON the tool returns) or JunctionError with the tool's message."""
        self._id += 1
        args = {k: v for k, v in args.items() if v is not None}
        status, raw = _http("POST", self.server + "/mcp", {"jsonrpc": "2.0", "id": self._id, "method": "tools/call", "params": {"name": tool, "arguments": args}},
                            {"Authorization": "Bearer " + self.token, "Accept": "application/json"}, timeout=300)
        if status == 401:
            raise JunctionError("Junction asked to sign in again (the sign-in has run out or was revoked).")
        if status != 200:
            raise JunctionError("Junction answered %d: %s" % (status, raw[:300].decode("utf-8", "replace")))
        msg = json.loads(raw.decode("utf-8"))
        if "error" in msg:
            raise JunctionError(msg["error"].get("message") or str(msg["error"]))
        res = msg.get("result") or {}
        texts = [c.get("text", "") for c in res.get("content") or [] if c.get("type") == "text"]
        if res.get("isError"):
            raise JunctionError(" ".join(texts) or "The tool failed.")
        out = None
        for t in texts:
            try:
                out = json.loads(t)
                break
            except ValueError:
                continue
        if isinstance(out, dict) and out.get("running") and out.get("run_id"):
            return self.call("get_run", run_id=out["run_id"])
        return out if out is not None else {"text": " ".join(texts)}

    def projects(self):
        r = self.call("list_projects")
        rows = r.get("projects") if isinstance(r, dict) else r
        return rows or []

    def mcad(self, project, action, **args):
        return self.call("mcad_exchange", project=project, action=action, **args)
