"""A live session between the board open in stock KiCad and its online document on Junction.

The server is the authority, as for every Junction client: edits travel as ops of whole items keyed by KiCad's
own item ids, the server numbers them, and last writer wins per item part.

- Remote edits: the item's text (from the snapshot and every op since) is turned into the IPC API's message by
  the server (KiCad's own code) and created, updated or deleted in KiCad as one undo step per batch.
- Local edits: KiCad has no change notifications, so the board is read as text a few times a second and
  compared item by item.  A changed item is read as an API message and sent to the server with the message it
  had before; the server lays the difference onto the document's own text of the item, so anything the API
  cannot carry (a 3D model offset, a render cache, attributes newer than KiCad 10) is never lost.
- Presence: this person's selection (and its middle, as their cursor) goes to everyone; who else is in the
  document shows in the plugin's panel.
- The file on disk is saved after the board has been in step for a few seconds, and the state at that moment is
  remembered (<project>.collab/kicad-plugin/<doc>.json), so edits made later without the plugin running are
  told apart from edits made online in the meantime and both survive the next join.
"""

import base64
import hashlib
import json
import os
import queue
import threading
import time
import uuid

from . import sexpr
from .account import JunctionError
from .board import Busy, from_any, to_any

POLL_S = 0.35
PRESENCE_S = 0.25
KEEPALIVE_S = 10.0
SAVE_AFTER_S = 3.0
MAX_OP_BYTES = 900_000


def _h(text):
    return hashlib.sha1(text.encode("utf-8")).hexdigest()


class Session(object):
    def __init__(self, api, kb, project, doc, ws_factory=None, log=None):
        self.api = api
        self.kb = kb
        self.project = project          # {"projectId", "name"}
        self.doc = doc                  # {"docId", "path"}
        self.doc_id = doc["docId"]
        self.client_id = "kicad-" + uuid.uuid4().hex[:12]
        self.ws_factory = ws_factory
        self.inbox = queue.Queue()
        self.log_lines = []
        self._log_cb = log
        self.peers = {}                 # clientId -> {"user": {...}, "state": {...}}
        self.me = None
        self.role = None
        self.status = "connecting"
        self.error = None
        self.stop_flag = threading.Event()
        self.ws = None
        self.ws_lock = threading.Lock()
        self.outbox = []                # [(clientOpId, msg)] not acknowledged yet
        self.op_n = 0
        # the document as the server has it
        self.seq = 0
        self.doc_version = 0
        self.header_full = ""
        self.header_bare = ""
        self.shadow = {}                # id -> (text, version)
        self.ready = False
        # the board as KiCad had it the last time it was in step
        self.local_text = {}            # id -> text (KiCad 10 format, as SaveDocumentToString writes it)
        self.local_any = {}             # id -> Any (the API message)
        self.remote_pending = {}        # id -> True (changed online, not yet applied here)
        self.dirty_since = None
        self.last_sel = None
        self.last_presence = 0.0
        self.counts = {"sent": 0, "received": 0}

    # ------------------------------------------------------------ logging / state for the panel

    def log(self, msg):
        line = time.strftime("%H:%M:%S ") + msg
        self.log_lines = (self.log_lines + [line])[-200:]
        if self._log_cb:
            self._log_cb(line)

    def snapshot_state(self):
        return {
            "status": self.status, "error": self.error, "project": self.project, "doc": self.doc,
            "board": self.kb.path, "seq": self.seq, "role": self.role, "me": self.me,
            "peers": [{"clientId": k, "name": (v.get("user") or {}).get("name") or (v.get("user") or {}).get("login"),
                       "color": (v.get("user") or {}).get("color"), "client": (v.get("user") or {}).get("client"),
                       "selection": len(((v.get("state") or {}).get("selection") or []))}
                      for k, v in self.peers.items() if k != self.client_id],
            "sent": self.counts["sent"], "received": self.counts["received"], "log": self.log_lines[-60:],
        }

    # ------------------------------------------------------------ the socket

    def _ws_url(self):
        s = self.api.server
        return ("wss://" + s[len("https://"):] if s.startswith("https://") else "ws://" + s[len("http://"):]) + "/ws"

    def _send(self, msg):
        with self.ws_lock:
            if self.ws is None:
                return False
            try:
                self.ws.send(json.dumps(msg))
                return True
            except Exception:
                return False

    def _reader(self):
        import websocket  # websocket-client
        backoff = 1.0
        while not self.stop_flag.is_set():
            try:
                ws = self.ws_factory(self._ws_url()) if self.ws_factory else websocket.create_connection(
                    self._ws_url(), timeout=30, header=["User-Agent: Junction-KiCad-plugin/1"])
                with self.ws_lock:
                    self.ws = ws
                ws.send(json.dumps({"type": "hello", "proto": 1, "token": self.api.token, "clientId": self.client_id,
                                    "client": "kicad"}))
                backoff = 1.0
                ws.settimeout(60)
                while not self.stop_flag.is_set():
                    raw = ws.recv()
                    if raw is None or raw == "":
                        raise ConnectionError("closed")
                    try:
                        self.inbox.put(json.loads(raw))
                    except ValueError:
                        pass
            except Exception as e:
                with self.ws_lock:
                    self.ws = None
                if self.stop_flag.is_set():
                    break
                self.inbox.put({"type": "_disconnected", "why": str(e)})
                time.sleep(backoff)
                backoff = min(backoff * 2, 20.0)

    # ------------------------------------------------------------ the loop

    def run(self):
        threading.Thread(target=self._reader, daemon=True).start()
        last_poll = 0.0
        closed_polls = 0
        while not self.stop_flag.is_set():
            try:
                self._drain()
                now = time.time()
                if self.ready and now - last_poll >= POLL_S:
                    last_poll = now
                    open_now = self.kb.still_open()
                    closed_polls = closed_polls + 1 if open_now is False else 0
                    if closed_polls >= 2:
                        self.status = "board closed"
                        self.log("The board was closed in KiCad; the session ends.")
                        break
                    self._tick()
                time.sleep(0.05)
            except Busy:
                time.sleep(0.2)
            except JunctionError as e:
                self.error = str(e)
                self.log("Junction: %s" % e)
                time.sleep(2)
            except Exception as e:  # keep the session alive through one bad step
                self.error = "%s: %s" % (type(e).__name__, e)
                self.log("Error: %s" % self.error)
                time.sleep(1)
        self.stop()

    def stop(self):
        self.stop_flag.set()
        with self.ws_lock:
            if self.ws is not None:
                try:
                    self.ws.close()
                except Exception:
                    pass
                self.ws = None
        if self.status not in ("board closed",):
            self.status = "stopped"

    # ------------------------------------------------------------ messages from the server

    def _drain(self):
        while True:
            try:
                m = self.inbox.get_nowait()
            except queue.Empty:
                return
            self._on_message(m)

    def _on_message(self, m):
        t = m.get("type")
        if t == "hello_ok":
            self.me = {"name": m.get("name"), "login": m.get("login"), "color": m.get("color")}
            self.status = "joining"
            self._send({"type": "join_doc", "docId": self.doc_id, "sinceSeq": self.seq if self.ready else None})
        elif t == "doc_info" and m.get("docId") == self.doc_id:
            self.role = m.get("role")
            for p in m.get("peers") or []:
                self.peers.setdefault(p.get("clientId"), {})["user"] = p
            if self.role not in ("editor", "owner"):
                self.log("You can view this project but not edit it: edits made here are not sent.")
        elif t == "snapshot" and m.get("docId") == self.doc_id:
            self._load_snapshot(m.get("file") or "", int(m.get("seq") or 0), m.get("thenOps") or [])
        elif t == "ops" and m.get("docId") == self.doc_id:
            for op in m.get("ops") or []:
                self._remote_op(op)
            self._resend_outbox()
        elif t == "op" and m.get("docId") == self.doc_id:
            self._remote_op(m)
        elif t == "ack" and m.get("docId") == self.doc_id:
            self.outbox = [(k, v) for (k, v) in self.outbox if k != m.get("clientOpId")]
            self.seq = max(self.seq, int(m.get("seq") or 0))
        elif t == "presence" and m.get("docId") == self.doc_id:
            for cid, v in (m.get("peers") or {}).items():
                cur = self.peers.setdefault(cid, {})
                if v is None:
                    self.peers.pop(cid, None)
                    continue
                if v.get("user"):
                    cur["user"] = v["user"]
                if "state" in v:
                    cur["state"] = v["state"]
        elif t == "peer_joined" and m.get("docId") == self.doc_id:
            p = m.get("peer") or m.get("user") or {}
            self.peers.setdefault(p.get("clientId"), {})["user"] = p
            self.log("%s joined" % (p.get("name") or p.get("login") or "someone"))
        elif t == "peer_left" and m.get("docId") == self.doc_id:
            p = self.peers.pop(m.get("clientId"), None)
            if p:
                self.log("%s left" % ((p.get("user") or {}).get("name") or "someone"))
        elif t == "reset" and m.get("docId") == self.doc_id:
            self.log("The online document was reset (a version was restored); loading it again.")
            self._send({"type": "resync", "docId": self.doc_id})
        elif t == "request" and m.get("docId") == self.doc_id and m.get("action") == "fill_zones":
            who = ((m.get("from") or {}).get("name")) or "someone"
            self.log("%s asked for the zones to be refilled; refilling here." % who)
            try:
                self.kb.refill_zones()
            except Exception as e:
                self.log("Refill failed: %s" % e)
        elif t == "error":
            self.error = m.get("code")
            self.log("Server: %s" % m.get("code"))
            if m.get("code") in ("unauthorized", "forbidden", "not_found"):
                self.status = "refused"
        elif t == "_disconnected":
            if self.status not in ("refused",):
                self.status = "reconnecting"
            self.peers = {}

    def _load_snapshot(self, file_text, seq, then_ops):
        b = sexpr.Board(file_text)
        self.doc_version = b.version
        self.header_full = b.header(True)
        self.header_bare = b.header(False)
        self.shadow = {u: (t, b.version) for u, t in b.items.items()}
        self.seq = seq
        was_ready = self.ready
        for op in then_ops:
            self._remote_op(op, initial=True)
        self.remote_pending = {}
        if not was_ready:
            self._first_sync()
        else:
            # a resync: whatever differs is the server's
            self._resync_all()
        self._resend_outbox()

    def _remote_op(self, op, initial=False):
        seq = int(op.get("seq") or 0)
        if seq and seq <= self.seq and not initial:
            return
        self.seq = max(self.seq, seq)
        author = (op.get("author") or {})
        if author.get("clientId") == self.client_id:
            return
        changes = op.get("changes")
        if isinstance(changes, dict):
            changes = changes.get("changes") or []
        for c in changes or []:
            cid = c.get("id")
            kind = c.get("kind")
            if not cid or not kind:
                continue
            if kind == "REMOVED":
                if cid in self.shadow:
                    self.shadow.pop(cid, None)
                    self.remote_pending[cid] = True
                continue
            text = c.get("sexpr") or c.get("itemSexpr")
            if not text:
                # a property delta with no whole item: only a full reload can tell what it did
                if cid in self.shadow:
                    self._send({"type": "resync", "docId": self.doc_id})
                continue
            ver, items = sexpr.fragment_items(text)
            for it in items:
                u = sexpr.uuid_of(it)
                if not u:
                    continue
                self.shadow[u] = (it, ver or self.doc_version)
                self.remote_pending[u] = True
        if not initial:
            self.counts["received"] += 1
            if self.ready and changes:
                who = author.get("name") or author.get("login") or "someone"
                self.log("%s: %d change%s" % (who, len(changes), "" if len(changes) == 1 else "s"))

    # ------------------------------------------------------------ joining

    def _base_path(self):
        folder = os.path.dirname(self.kb.path)
        stem = os.path.splitext(os.path.basename(self.kb.path))[0]
        return os.path.join(folder, stem + ".collab", "kicad-plugin", self.doc_id + ".json")

    def _load_base(self):
        try:
            with open(self._base_path(), "r", encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return None

    def _save_base(self):
        data = {
            "seq": self.seq, "saved": time.time(),
            "local": {u: _h(t) for u, t in self.local_text.items()},
            "server": {u: _h(t) for u, (t, _) in self.shadow.items()},
            "any": {u: from_any(a) for u, a in self.local_any.items()},
        }
        p = self._base_path()
        os.makedirs(os.path.dirname(p), exist_ok=True)
        tmp = p + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, p)

    def _first_sync(self):
        """Bring the open board and the online document into step.  With a remembered state from the last
        session, edits on either side since then are kept (an item edited on both: the online one wins); without
        one, the online version is loaded (one undo step in KiCad)."""
        base = self._load_base()
        _, now = self.kb.items_text()
        api_ids = {u for u, (t, _) in self.shadow.items() if sexpr.api_can_make(t)}
        push_mod, push_add, push_rm, pull = [], [], [], set()
        before_any = {}
        if base:
            lb, sb = base.get("local") or {}, base.get("server") or {}
            n_conf = 0
            for u in set(now) | set(lb) | set(self.shadow) | set(sb):
                local_now, server_now = now.get(u), self.shadow.get(u)
                local_changed = (_h(local_now) if local_now is not None else None) != lb.get(u)
                server_changed = (_h(server_now[0]) if server_now else None) != sb.get(u)
                if server_changed:
                    pull.add(u)                      # online wins where both changed
                    n_conf += 1 if local_changed else 0
                elif not local_changed:
                    continue
                elif local_now is not None and server_now:
                    push_mod.append(u)
                    if u in (base.get("any") or {}):
                        before_any[u] = to_any(base["any"][u])
                elif local_now is not None:
                    push_add.append(u)
                elif server_now:
                    push_rm.append(u)
            self.log("Joined %s at version %d: %d edits made here offline, %d made online meanwhile%s."
                     % (self.doc.get("path"), self.seq, len(push_mod) + len(push_add) + len(push_rm), len(pull),
                        (", %d both (online kept)" % n_conf) if n_conf else ""))
        else:
            def same(u):
                return u in now and sexpr.canonical(now[u]) == sexpr.canonical(self.shadow[u][0])
            pull = {u for u in api_ids if not same(u)} | {u for u in now if u not in self.shadow}
            if pull:
                self.log("Joined %s at version %d: loading the online version of %d items (Undo in KiCad takes it "
                         "back)." % (self.doc.get("path"), self.seq, len(pull)))
            else:
                self.log("Joined %s at version %d: the board matches the online version."
                         % (self.doc.get("path"), self.seq))
        # what KiCad has now is the starting point for the edits pushed below
        self.local_text = dict(now)
        self.local_any = self.kb.all_anys()
        for u, a in before_any.items():
            self.local_any.setdefault(u, a)
        self._apply_remote(pull, message="Junction: load online changes")
        if push_mod or push_add or push_rm:
            # pretend the pushed items were as remembered, so their edits go out as edits
            for u in push_mod:
                if u in before_any:
                    self.local_any[u] = before_any[u]
            self._push(push_mod + push_add, push_rm, self.local_text, refresh=True)
        self.ready = True
        self.status = "live"
        self.dirty_since = time.time()

    def _resync_all(self):
        """After a reset or a resync the server's document wins wherever the two differ."""
        _, now = self.kb.items_text()
        api_ids = {u for u, (t, _) in self.shadow.items() if sexpr.api_can_make(t)}
        self._apply_remote(set(api_ids) | {u for u in now if u not in self.shadow}, message="Junction: reload")

    # ------------------------------------------------------------ one step

    def _tick(self):
        version, now = self.kb.items_text()
        changed = [u for u, t in now.items() if self.local_text.get(u) != t]
        removed = [u for u in self.local_text if u not in now]
        if changed or removed:
            if self.role in ("editor", "owner"):
                self._push(changed, removed, now)
            else:
                for u in changed:
                    self.local_text[u] = now[u]
                for u in removed:
                    self.local_text.pop(u, None)
            self.dirty_since = time.time()
        if self.remote_pending:
            ids = set(self.remote_pending)
            self.remote_pending = {}
            self._apply_remote(ids, message="Junction: edits from collaborators")
            self.dirty_since = time.time()
        self._presence()
        if self.dirty_since and time.time() - self.dirty_since > SAVE_AFTER_S and not self.outbox:
            try:
                self.kb.save()
                self._save_base()
                self.dirty_since = None
            except Busy:
                pass
            except Exception as e:
                self.log("Could not save the board: %s" % e)
                self.dirty_since = None

    def _push(self, changed, removed, now, refresh=False):
        anys = self.kb.anys(changed)
        groups = {}
        added_ids = []
        for u in changed:
            a = anys.get(u)
            if a is None:
                continue
            cur = self.shadow.get(u)
            if cur:
                ver = cur[1]
                entry = dict(from_any(a))
                if u in self.local_any:
                    entry["before"] = from_any(self.local_any[u])
                entry["current"] = cur[0]
            else:
                ver = self.doc_version
                entry = dict(from_any(a))
                added_ids.append(u)
            groups.setdefault(ver, []).append(entry)
        out_changes = []
        for ver, entries in groups.items():
            r = self.api.convert({"version": ver, "header": self.header_full if ver == self.doc_version else self.header_bare,
                                  "toSexpr": entries})
            for s in r.get("sexpr") or []:
                u = s["id"]
                text = s["sexpr"]
                c = {"id": u, "kind": "MODIFIED" if u in self.shadow else "ADDED", "typeName": sexpr.type_name(text),
                     "sexpr": sexpr.wrap(ver, text)}
                n = sexpr.net_name(text)
                if n is not None:
                    c["netName"] = n
                if sexpr.head(text) == "footprint":
                    c["padNets"] = sexpr.pad_nets(text)
                if sexpr.head(text) == "group":
                    c["groupMembers"] = sexpr.group_members(text)
                if s.get("zoneFill"):
                    c["zoneFill"] = True
                out_changes.append(c)
                self.shadow[u] = (text, ver)
        for u in removed:
            if u in self.shadow:
                out_changes.append({"id": u, "kind": "REMOVED", "typeName": sexpr.type_name(self.shadow[u][0])})
                self.shadow.pop(u, None)
        # the edit is now the starting point here
        for u in changed:
            if u in now:
                self.local_text[u] = now[u]
            if u in anys:
                self.local_any[u] = anys[u]
        for u in removed:
            self.local_text.pop(u, None)
            self.local_any.pop(u, None)
        if out_changes:
            self._send_changes(out_changes)

    def _send_changes(self, changes):
        # split under the server's message limit, keeping each item whole
        batch, size = [], 0
        for c in changes:
            n = len(c.get("sexpr") or "") + 200
            if batch and size + n > MAX_OP_BYTES:
                self._send_op(batch)
                batch, size = [], 0
            batch.append(c)
            size += n
        if batch:
            self._send_op(batch)

    def _send_op(self, changes):
        self.op_n += 1
        op_id = "%s-%d" % (self.client_id, self.op_n)
        msg = {"type": "op", "docId": self.doc_id, "clientOpId": op_id, "baseSeq": self.seq, "changes": changes}
        self.outbox.append((op_id, msg))
        self._send(msg)
        self.counts["sent"] += 1
        kinds = {}
        for c in changes:
            kinds[c["kind"]] = kinds.get(c["kind"], 0) + 1
        self.log("Sent " + ", ".join("%d %s" % (n, k.lower()) for k, n in sorted(kinds.items())))

    def _resend_outbox(self):
        for _, msg in list(self.outbox):
            self._send(msg)

    def _apply_remote(self, ids, message):
        """Make KiCad's board match the online document for these items."""
        ids = set(ids)
        if not ids:
            return
        create_or_update = [u for u in ids if u in self.shadow and sexpr.api_can_make(self.shadow[u][0])]
        delete = [u for u in ids if u not in self.shadow and u in self.local_text]
        groups = {}
        for u in create_or_update:
            text, ver = self.shadow[u]
            groups.setdefault(ver, []).append(text)
        protos = {}
        for ver, texts in groups.items():
            for i in range(0, len(texts), 2000):
                r = self.api.convert({"version": ver, "header": self.header_full if ver == self.doc_version else self.header_bare,
                                      "toProto": texts[i:i + 2000]})
                for p in r.get("proto") or []:
                    protos[p["id"]] = to_any(p)
        creates, updates = [], []
        for u in create_or_update:
            a = protos.get(u)
            if a is None:
                continue
            (updates if u in self.local_text else creates).append(a)
        if not (creates or updates or delete):
            return
        failed = self.kb.apply(creates, updates, delete, message)
        for u, why in failed:
            self.log("Could not show item %s here: %s" % (u[:8], why))
        zones = [u for u in create_or_update if sexpr.head(self.shadow[u][0]) == "zone"]
        if zones:
            # KiCad 10 does not connect pads to a fill that arrives through the API (it shows them unrouted)
            # until its own filler has run: refill here.  The fill KiCad computes is its own business, so fill-
            # only differences that follow are not sent as edits.
            before = {u: sexpr.without_fill(t) for u, t in self.local_text.items() if sexpr.head(t) == "zone"}
            try:
                self.kb.refill_zones()
            except Exception as e:
                self.log("Could not refill zones here: %s" % e)
        else:
            before = {}
        # the new state is the starting point: nothing applied here counts as an edit made here
        _, now = self.kb.items_text()
        for u, key in before.items():
            if u in now and sexpr.without_fill(now[u]) == key:
                self.local_text[u] = now[u]
        touched = set(create_or_update) | set(delete)
        fresh = self.kb.anys([u for u in touched if u in now])
        for u in touched:
            if u in now:
                self.local_text[u] = now[u]
                if u in fresh:
                    self.local_any[u] = fresh[u]
            else:
                self.local_text.pop(u, None)
                self.local_any.pop(u, None)
        # groups made or changed here may pull members along; take their texts too
        for u, t in now.items():
            if u not in self.local_text:
                self.local_text[u] = t

    def _presence(self):
        now = time.time()
        if now - self.last_presence < PRESENCE_S:
            return
        try:
            sel = self.kb.selection()
        except Busy:
            return
        if sel == self.last_sel and now - self.last_presence < KEEPALIVE_S:
            return
        state = {"selection": sel, "activity": "in KiCad"}
        if sel:
            try:
                c = self.kb.center_of(sel)
                if c:
                    state["cursor"] = c[0]
            except Exception:
                pass
        self.last_sel = sel
        self.last_presence = now
        self._send({"type": "presence", "docId": self.doc_id, "state": state})
