"""The plugin's window: a small page served on this computer (127.0.0.1) and opened in the browser, since a
plugin for stock KiCad has no window of its own inside KiCad.  It shows who is signed in, which online project
the board is, who else is in it, and what went back and forth."""

import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import account
from .account import JunctionError

PAGE = r"""<!doctype html>
<html><head><meta charset="utf-8"><title>Junction for KiCad</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark;--bg:#fafafa;--fg:#111;--mut:#666;--line:#ddd;--card:#fff;--acc:#111}
@media (prefers-color-scheme:dark){:root{--bg:#0b0b0b;--fg:#eee;--mut:#999;--line:#2a2a2a;--card:#141414;--acc:#eee}}
body{margin:0;font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:720px;margin:0 auto;padding:28px 20px}
h1{font-size:18px;margin:0 0 4px} .mut{color:var(--mut)} section{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:14px 16px;margin:14px 0}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:var(--mut);margin:0 0 8px}
button{font:inherit;padding:5px 12px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}
button.pri{background:var(--acc);color:var(--bg);border-color:var(--acc)} button:disabled{opacity:.5;cursor:default}
input{font:inherit;padding:5px 8px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--fg);width:260px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:6px;vertical-align:middle}
ul{list-style:none;margin:0;padding:0} li{padding:5px 0;border-bottom:1px solid var(--line)} li:last-child{border:0}
pre{font:12px/1.4 ui-monospace,Menlo,monospace;white-space:pre-wrap;margin:0;max-height:260px;overflow:auto;color:var(--mut)}
.err{color:#d33}
</style></head><body><main>
<h1>Junction for KiCad</h1>
<div class="mut">Live collaboration for the board open in KiCad's PCB Editor.</div>
<div id="app"></div>
</main>
<script>
const $ = (h) => { const d = document.createElement("div"); d.innerHTML = h; return d; };
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
async function post(path, body) {
  const r = await fetch(path, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body || {})});
  const j = await r.json().catch(() => ({})); if (j.error) alert(j.error); refresh(); return j;
}
let projects = null, busy = false;
async function refresh() {
  if (busy) return; busy = true;
  try {
    const s = await (await fetch("/state")).json();
    render(s);
  } catch (e) { document.getElementById("app").innerHTML = '<section class="err">The plugin has stopped. Start it again from KiCad (Junction button).</section>'; }
  busy = false;
}
function render(s) {
  const app = document.getElementById("app"); let h = "";
  h += '<section><h2>Account</h2>';
  if (s.login) h += '<div class="row">Signed in as <b>' + esc(s.login) + '</b> on ' + esc(s.server) + ' <button onclick="post(\'/signout\')">Sign out</button></div>';
  else h += '<div class="row">Not signed in. <button class="pri" onclick="post(\'/signin\')">Sign in with the browser</button></div>'
    + '<div class="row mut">Server <input id="srv" value="' + esc(s.server) + '"> <button onclick="post(\'/server\',{url:document.getElementById(\'srv\').value})">Use</button></div>';
  if (s.signinPending) h += '<div class="mut">Waiting for you to press Allow in the browser…</div>';
  h += '</section>';
  h += '<section><h2>Board</h2>';
  if (!s.board) h += '<div class="err">' + esc(s.boardError || "Open a board in KiCad's PCB Editor, then press the Junction button again.") + '</div>';
  else {
    h += '<div class="row"><code>' + esc(s.board) + '</code></div>';
    if (s.linked) h += '<div class="row">Online project: <b>' + esc(s.linked.name || s.linked.projectId) + '</b> · ' + esc(s.linked.path || "") + (s.linked.url ? ' · <a href="' + esc(s.linked.url) + '" target="_blank">open in the browser</a>' : '') + '</div>';
  }
  h += '</section>';
  const ss = s.session;
  if (ss) {
    const live = ss.status === "live";
    h += '<section><h2>Live</h2><div class="row"><span class="dot" style="background:' + (live ? "#2a2" : "#c90") + '"></span><b>' + esc(ss.status) + '</b>'
      + (ss.me ? ' as <span class="dot" style="background:' + esc(ss.me.color) + '"></span>' + esc(ss.me.name) : '')
      + ' · version ' + ss.seq + ' · ' + ss.sent + ' sent, ' + ss.received + ' received'
      + ' <button onclick="post(\'/stop\')">Leave</button></div>';
    if (ss.error) h += '<div class="err">' + esc(ss.error) + '</div>';
    h += '<h2 style="margin-top:12px">In the document</h2><ul>';
    if (!ss.peers.length) h += '<li class="mut">Nobody else right now.</li>';
    for (const p of ss.peers) h += '<li><span class="dot" style="background:' + esc(p.color) + '"></span>' + esc(p.name) + ' <span class="mut">(' + esc(p.client === "web" ? "browser" : p.client === "mcp" ? "assistant" : p.client === "kicad" ? "KiCad" : "Junction desktop") + (p.selection ? ", " + p.selection + " selected" : "") + ')</span></li>';
    h += '</ul></section><section><h2>Activity</h2><pre>' + esc((ss.log || []).slice().reverse().join("\n")) + '</pre></section>';
  } else if (s.login && s.board) {
    h += '<section><h2>Go live</h2>';
    if (s.linked && s.linked.docId) h += '<div class="row"><button class="pri" onclick="post(\'/start\')">Join live</button></div>';
    else {
      h += '<div class="mut">This board is not an online project yet. Pick the online project it belongs to, or download one to open in KiCad.</div><ul id="plist"><li class="mut">Loading your projects…</li></ul>';
    }
    h += '</section>';
  }
  if (s.downloaded) h += '<section><h2>Downloaded</h2><div>Open <code>' + esc(s.downloaded) + '</code> in KiCad (File › Open), then press the Junction button again.</div></section>';
  if (s.error) h += '<section class="err">' + esc(s.error) + '</section>';
  app.innerHTML = h;
  const pl = document.getElementById("plist");
  if (pl) {
    if (projects === null) { projects = []; fetch("/projects").then(r => r.json()).then(j => { projects = j.projects || []; refresh(); }); }
    else {
      pl.innerHTML = projects.length ? "" : '<li class="mut">No online projects yet. Create one at ' + esc(s.server) + '.</li>';
      for (const p of projects) {
        const li = $('<li class="row"><b>' + esc(p.name) + '</b> <span class="mut">' + esc(p.ownerLogin || "") + ' · ' + esc(p.role || "") + '</span>'
          + ' <button data-a="link">This board is this project</button> <button data-a="open">Download to open</button></li>').firstChild;
        li.querySelector('[data-a=link]').onclick = () => post("/link", {projectId: p.projectId});
        li.querySelector('[data-a=open]').onclick = () => post("/download", {projectId: p.projectId});
        pl.appendChild(li);
      }
    }
  }
}
refresh(); setInterval(refresh, 1000);
</script></body></html>
"""


class Panel(object):
    def __init__(self, controller, port=0):
        self.c = controller
        panel = self

        class Handler(BaseHTTPRequestHandler):
            def _json(self, obj, code=200):
                data = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)

            def _same_origin(self):
                # only this page may drive the plugin: refuse requests another site's page makes
                origin = self.headers.get("Origin")
                host = self.headers.get("Host", "")
                return origin is None or origin in ("http://" + host,)

            def do_GET(self):  # noqa: N802
                if self.path == "/" or self.path.startswith("/?"):
                    data = PAGE.encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.end_headers()
                    self.wfile.write(data)
                elif self.path == "/state":
                    self._json(panel.c.state())
                elif self.path == "/ping":
                    self._json({"ok": True, "pid": os.getpid()})
                elif self.path == "/projects":
                    try:
                        self._json({"projects": panel.c.projects()})
                    except JunctionError as e:
                        self._json({"projects": [], "error": str(e)})
                else:
                    self.send_response(404)
                    self.end_headers()

            def do_POST(self):  # noqa: N802
                if not self._same_origin():
                    self.send_response(403)
                    self.end_headers()
                    return
                n = int(self.headers.get("Content-Length") or 0)
                try:
                    body = json.loads(self.rfile.read(n).decode("utf-8") or "{}") if n else {}
                except ValueError:
                    body = {}
                try:
                    out = panel.c.action(self.path.strip("/"), body) or {}
                    self._json(out)
                except JunctionError as e:
                    self._json({"error": str(e)})
                except Exception as e:
                    self._json({"error": "%s: %s" % (type(e).__name__, e)})

            def log_message(self, *a):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.port = self.httpd.server_address[1]
        self.url = "http://127.0.0.1:%d/" % self.port
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
