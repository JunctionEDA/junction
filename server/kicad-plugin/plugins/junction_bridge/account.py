"""Signing in to Junction and its REST calls, for the stock-KiCad plugin.

Sign-in is the Junction desktop app's: the browser opens /auth/desktop/authorize with a PKCE challenge and a
loopback address on this computer, the person presses Allow, the one-time code comes back to the loopback
listener and is traded at /auth/desktop/token for a token (30 days).  It is kept in ~/.junction/kicad-plugin.json,
readable only by the person.
"""

import base64
import hashlib
import io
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
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer

DEFAULT_SERVER = os.environ.get("JUNCTION_SERVER") or "https://junctioneda.com"
CONFIG = os.path.join(os.path.expanduser("~"), ".junction", "kicad-plugin.json")
USER_AGENT = "Junction-KiCad-plugin/1"


class JunctionError(Exception):
    """Something the person should read."""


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


def server():
    return (_load().get("server") or DEFAULT_SERVER).rstrip("/")


def set_server(url):
    url = (url or DEFAULT_SERVER).strip().rstrip("/")
    if not url.startswith(("http://", "https://")):
        url = "https://" + url
    cfg = _load()
    cfg["server"] = url
    _save(cfg)
    return url


def token(srv=None):
    """The saved token for a server, or None.  JUNCTION_TOKEN overrides it (tests, two people on one machine)."""
    env = os.environ.get("JUNCTION_TOKEN")
    if env:
        return env
    tok = (_load().get("tokens") or {}).get((srv or server()).rstrip("/")) or {}
    if tok.get("token") and tok.get("expires", 0) > time.time():
        return tok["token"]
    return None


def login_name(srv=None):
    t = token(srv)
    if not t:
        return None
    try:
        payload = t.split(".")[1]
        return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))).get("login")
    except Exception:
        return None


def _context():
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


def http(method, url, body=None, headers=None, timeout=120, raw=False):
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


def start_login(open_browser=webbrowser.open, timeout=300, done_cb=None):
    """Start a browser sign-in; done_cb(login or None, error or None) is called from a thread when it ends."""
    srv = server()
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
                self.wfile.write((_PAGE % ("Sign-in failed", "This answer was not for this sign-in. Try again from KiCad.")).encode())
                return
            got["code"] = q["code"][0]
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write((_PAGE % ("Signed in to Junction", "You can close this tab and go back to KiCad.")).encode())
            done.set()

        def log_message(self, *a):
            pass

    srv_http = HTTPServer(("127.0.0.1", 0), Handler)
    redirect = "http://127.0.0.1:%d/callback" % srv_http.server_address[1]
    threading.Thread(target=srv_http.serve_forever, daemon=True).start()

    def wait():
        try:
            if not done.wait(timeout):
                raise JunctionError("Nobody answered the sign-in in the browser within %d minutes." % (timeout // 60))
            status, raw = http("POST", srv + "/auth/desktop/token", {"grant_type": "authorization_code", "code": got["code"],
                                                                   "code_verifier": verifier, "redirect_uri": redirect})
            if status != 200:
                raise JunctionError("The sign-in was refused (%d)." % status)
            tok = json.loads(raw.decode("utf-8"))
            name = remember(srv, tok["access_token"], tok.get("expires_in", 30 * 86400))
            if done_cb:
                done_cb(name, None)
        except Exception as e:
            if done_cb:
                done_cb(None, str(e))
        finally:
            srv_http.shutdown()
            srv_http.server_close()

    threading.Thread(target=wait, daemon=True).start()
    url = "%s/auth/desktop/authorize?%s" % (srv, urllib.parse.urlencode({
        "redirect_uri": redirect, "state": state, "code_challenge": challenge, "code_challenge_method": "S256"}))
    open_browser(url)
    return url


def remember(srv, tok, expires_in=30 * 86400):
    cfg = _load()
    cfg["server"] = srv.rstrip("/")
    cfg.setdefault("tokens", {})[cfg["server"]] = {"token": tok, "expires": time.time() + float(expires_in) - 60}
    _save(cfg)
    return login_name(srv)


def logout():
    cfg = _load()
    (cfg.get("tokens") or {}).pop(server(), None)
    _save(cfg)


class Api(object):
    """Junction's REST API with the saved token."""

    def __init__(self, srv=None, tok=None):
        self.server = (srv or server()).rstrip("/")
        self.token = tok or token(self.server)
        if not self.token:
            raise JunctionError("Sign in to Junction first.")

    def _auth(self):
        return {"Authorization": "Bearer " + self.token, "Accept": "application/json"}

    def get(self, path, raw=False):
        status, body = http("GET", self.server + path, headers=self._auth())
        return self._answer(status, body, raw)

    def post(self, path, body, timeout=300):
        status, data = http("POST", self.server + path, body, self._auth(), timeout=timeout)
        return self._answer(status, data, False)

    def _answer(self, status, body, raw):
        if status == 401:
            raise JunctionError("Junction asked to sign in again (the sign-in has run out or was revoked).")
        if status >= 400:
            msg = body[:300].decode("utf-8", "replace")
            try:
                msg = json.loads(body.decode("utf-8")).get("message") or msg
            except Exception:
                pass
            raise JunctionError("Junction answered %d: %s" % (status, msg))
        return body if raw else json.loads(body.decode("utf-8") or "null")

    def projects(self):
        return (self.get("/api/projects") or {}).get("projects") or []

    def project(self, project_id):
        return self.get("/api/projects/%s/info" % project_id)

    def download(self, project_id, folder):
        """Unpack the project's files into folder (the server's current version of each)."""
        data = self.get("/api/projects/%s/archive" % project_id, raw=True)
        z = zipfile.ZipFile(io.BytesIO(data))
        names = z.namelist()
        os.makedirs(folder, exist_ok=True)
        root = os.path.realpath(folder)
        for n in names:
            rel = n
            if not rel or rel.endswith("/"):
                continue
            dest = os.path.realpath(os.path.join(folder, rel))
            if not dest.startswith(root + os.sep):
                continue  # a path that climbs out of the folder
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as f:
                f.write(z.read(n))
        return folder

    def convert(self, body):
        return self.post("/api/ipc/convert", body)


def write_link(folder, project_name, srv, project_id):
    """<project>.collab/link.json, as the Junction desktop app writes it: the folder is that online project."""
    d = os.path.join(folder, project_name + ".collab")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "link.json"), "w", encoding="utf-8") as f:
        json.dump({"server": srv, "projectId": project_id}, f, indent=2)


LEGACY_HOSTS = ("https://kicad.notaroomba.dev", "https://kicad-collab-production.up.railway.app")


def read_link(board_path):
    """(server, projectId) for the folder of an open board, or (None, None)."""
    folder = os.path.dirname(board_path)
    stem = os.path.splitext(os.path.basename(board_path))[0]
    cands = [os.path.join(folder, stem + ".collab", "link.json")]
    try:
        cands += [os.path.join(folder, d, "link.json") for d in sorted(os.listdir(folder)) if d.endswith(".collab")]
    except OSError:
        pass
    for c in cands:
        try:
            with open(c, "r", encoding="utf-8") as f:
                link = json.load(f)
        except (OSError, ValueError):
            continue
        srv = (link.get("server") or "").rstrip("/")
        if srv in LEGACY_HOSTS:
            srv = "https://junctioneda.com"
        if link.get("projectId"):
            return srv or DEFAULT_SERVER, link["projectId"]
    return None, None
