#!/usr/bin/env python3
"""A stand-in for junctioneda.com's part in a desktop update, for the update test (update_test.py) and for trying an
update by hand.  It answers the three requests the desktop app makes:

  GET /api/desktop/latest?platform=P&arch=A&from=V   the newest release, and whether it may install by itself
                                                     (JX_UPDATE_SERVER points the app here)
  GET /api/desktop/update?platform=P&arch=A&from=V   the signed manifest of that release's file
  GET /file/<name>                                   the file itself, with Range so a download can be resumed

and takes crash reports (POST /api/desktop/crash-reports, JX_CRASH_SERVER) so a test sees them instead of the real
server.  Everything asked is kept in `requests`.  Standard library only, Python 3.9.

By hand, with a folder that holds update.json, update.sig and the release file they describe (its "url" must name
this server, for example http://127.0.0.1:8765/file/Junction-2.4.6-macos.dmg):

  python3 packaging/tests/offer_server.py <folder> --port 8765
"""

import argparse
import json
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler
from socketserver import ThreadingTCPServer
from urllib.parse import parse_qs, unquote, urlsplit

CHUNK = 1 << 20


class LoopbackServer(ThreadingTCPServer):
    # HTTPServer resolves the machine name on bind. The test only needs loopback,
    # and local network prompts on macOS can cover the update screenshots.
    allow_reuse_address = True
    daemon_threads = True


class OfferServer:
    """Serves one release.  `mode` says how: "ok", "tamper" (one byte of the file differs, same size), "cut" (the
    connection drops after 40 % of the next whole download, once) or "paused" (the release is announced, and nobody gets
    it by itself: DESKTOP_UPDATES_PAUSED on the real server)."""

    def __init__(self, port=0):
        self.folder = None
        self.manifest_text = ""
        self.manifest = {}
        self.signature = ""
        self.mode = "ok"
        self.requests = []
        self.crash_reports = []
        self.lock = threading.Lock()
        server = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                server.answer(self)

            def do_HEAD(self):
                server.answer(self, head=True)

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if urlsplit(self.path).path == "/api/desktop/crash-reports":
                    with server.lock:
                        server.crash_reports.append(body.decode("utf-8", "replace"))
                server.note(self, 200, "%d bytes" % len(body))
                server.send(self, 200, b"{}", "application/json")

        self.http = LoopbackServer(("127.0.0.1", port), Handler)
        self.port = self.http.server_address[1]
        self.url = "http://127.0.0.1:%d" % self.port
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def close(self):
        self.http.shutdown()
        self.http.server_close()

    def offer(self, folder):
        """Offers the release in `folder`: update.json byte for byte, update.sig, and the file."""
        with open(os.path.join(folder, "update.json"), "rb") as f:
            text = f.read().decode("utf-8")
        with open(os.path.join(folder, "update.sig"), encoding="ascii") as f:
            signature = f.read().strip()
        self.folder, self.manifest_text, self.signature = folder, text, signature
        self.manifest = json.loads(text)

    def forget(self):
        """A new case: nothing asked yet, and the release is handed out as it is."""
        with self.lock:
            self.requests = []
            self.crash_reports = []
        self.mode = "ok"

    # ------------------------------------------------------------------------------------------- what was asked

    def asked(self, prefix):
        with self.lock:
            return [r for r in self.requests if r["path"].startswith(prefix)]

    def downloads(self):
        """The file requests, as (first byte asked for, status, bytes sent)."""
        return [(r["start"], r["status"], r["sent"]) for r in self.asked("/file/") if r["method"] == "GET"]

    def note(self, handler, status, what="", start=0):
        parts = urlsplit(handler.path)
        entry = {
            "at": time.strftime("%H:%M:%S"),
            "method": handler.command,
            "path": unquote(parts.path),
            "query": {k: v[0] for k, v in parse_qs(parts.query).items()},
            "status": status,
            "start": start,
            "sent": 0,
            "note": what,
        }
        with self.lock:
            self.requests.append(entry)
        return entry

    def report(self):
        with self.lock:
            return "".join(
                "%(at)s %(method)s %(path)s %(query)s -> %(status)s from byte %(start)s, %(sent)s sent %(note)s\n" % r
                for r in self.requests
            )

    # ------------------------------------------------------------------------------------------------- answers

    def send(self, handler, status, body, kind="text/plain", head=False):
        handler.send_response(status)
        handler.send_header("Content-Type", kind)
        handler.send_header("Content-Length", str(len(body)))
        handler.send_header("Cache-Control", "no-store")
        handler.end_headers()
        if not head:
            handler.wfile.write(body)

    def answer(self, handler, head=False):
        try:
            self.route(handler, head)
        except (BrokenPipeError, ConnectionResetError):
            pass  # the app gave up on the transfer; what it had got by then is in the log

    def route(self, handler, head):
        parts = urlsplit(handler.path)
        query = {k: v[0] for k, v in parse_qs(parts.query).items()}
        path = unquote(parts.path)
        platform = query.get("platform", "")

        if path == "/api/desktop/latest" and self.manifest:
            self.note(handler, 200)
            body = {
                "version": self.manifest["version"],
                "release_date": "2026-01-01T00:00:00Z",
                "details_url": self.url + "/release",
                "downloads_url": self.url + "/release",
                "automatic": self.mode != "paused",
            }
            return self.send(handler, 200, json.dumps(body).encode(), "application/json", head)

        if path == "/api/desktop/update" and self.mode == "paused":
            self.note(handler, 404, "paused")
            body = {"error": "Automatic updates are paused."}
            return self.send(handler, 404, json.dumps(body).encode(), "application/json", head)

        if path == "/api/desktop/update" and self.manifest and platform == self.manifest["platform"]:
            self.note(handler, 200)
            body = {"manifest": self.manifest_text, "signature": self.signature}
            return self.send(handler, 200, json.dumps(body).encode(), "application/json", head)

        if self.manifest and path == "/file/" + self.manifest["file"]:
            return self.send_file(handler, head)

        self.note(handler, 404)
        return self.send(handler, 404, b"not here", head=head)

    def send_file(self, handler, head):
        name = os.path.join(self.folder, self.manifest["file"])
        size = os.path.getsize(name)
        start = 0
        asked = re.match(r"bytes=(\d+)-$", handler.headers.get("Range") or "")

        if asked:
            start = int(asked.group(1))

            if start >= size:
                self.note(handler, 416, start=start)
                handler.send_response(416)
                handler.send_header("Content-Range", "bytes */%d" % size)
                handler.send_header("Content-Length", "0")
                handler.end_headers()
                return

        entry = self.note(handler, 206 if asked else 200, self.mode, start)
        handler.send_response(entry["status"])
        handler.send_header("Content-Type", "application/octet-stream")
        handler.send_header("Accept-Ranges", "bytes")
        handler.send_header("Content-Length", str(size - start))
        if asked:
            handler.send_header("Content-Range", "bytes %d-%d/%d" % (start, size - 1, size))
        handler.end_headers()

        if head:
            return

        stop = size
        if self.mode == "cut" and start == 0:
            stop, self.mode = int(size * 0.4), "ok"

        # The byte that is changed sits past the point where a cut download is resumed, so both can be combined.
        changed = size // 2 if self.mode == "tamper" else -1
        at = start

        with open(name, "rb") as f:
            f.seek(start)
            while at < stop:
                data = f.read(min(CHUNK, stop - at))
                if not data:
                    break
                if at <= changed < at + len(data):
                    data = bytearray(data)
                    data[changed - at] ^= 0xFF
                handler.wfile.write(data)
                at += len(data)
                entry["sent"] = at - start

        if stop < size:
            handler.wfile.flush()
            handler.close_connection = True
            handler.connection.close()


def main():
    p = argparse.ArgumentParser(description="Serve one signed desktop release to a Junction started with JX_UPDATE_SERVER")
    p.add_argument("folder", help="holds update.json, update.sig and the release file")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--mode", choices=["ok", "tamper", "cut", "paused"], default="ok",
                   help="tamper: one byte differs, cut: the connection drops once, paused: not handed out")
    a = p.parse_args()
    server = OfferServer(a.port)
    server.offer(os.path.abspath(a.folder))
    server.mode = a.mode
    print("%s offers %s %s (%s)" % (server.url, server.manifest["platform"], server.manifest["version"], a.mode), flush=True)
    shown = 0
    try:
        while True:
            time.sleep(0.5)
            lines = server.report().splitlines()
            for line in lines[shown:]:
                print(line, flush=True)
            shown = len(lines)
    except KeyboardInterrupt:
        server.close()
        return 0


if __name__ == "__main__":
    sys.exit(main())
