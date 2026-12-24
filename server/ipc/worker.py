"""Item conversion for the stock-KiCad bridge (server side).

The Junction plugin for stock KiCad 10 talks to the PCB editor through KiCad's IPC API, which carries board
items as protobuf messages, while Junction's documents and ops carry them as KiCad s-expressions.  The two are
turned into each other here by KiCad's own code: a headless `kicad-cli api-server` from the Junction release
loads the items from text and hands back what its items' Serialize() writes (to_proto), or takes protobuf
items, creates them with Deserialize() on a board and saves that board as text (to_sexpr).  Nothing about the
item formats is written out by hand on either side.

One process serves the whole server: JSON requests on stdin, one per line, JSON answers on stdout, one per
line.  src/ipc_bridge.rs starts it on first use and restarts it if it dies.

  {"op": "to_proto", "version": 20241229, "header": "(layers ...)(setup ...)", "items": ["(footprint ...)", ...]}
    -> {"items": [{"id": "<uuid>", "type": "type.googleapis.com/kiapi.board.types.Track", "value": "<base64>"}]}
  {"op": "to_sexpr", "version": 20241229, "header": "...", "items": [{"type": ..., "value": ...}, ...]}
    -> {"items": [{"id": "<uuid>", "sexpr": "(segment ...)"}]}

`version` is the file format the text is (or is to be) in: footprint graphics are written in the board frame
below 20260616 and in the footprint frame from it on, so text of one version must never be read as another.
"""

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "proto"))

import pynng  # noqa: E402
from google.protobuf import any_pb2  # noqa: E402

from common import envelope_pb2  # noqa: E402
from common.commands import editor_commands_pb2 as ed  # noqa: E402
from common.commands import project_commands_pb2 as pc  # noqa: E402
from common.types import base_types_pb2 as bt  # noqa: E402
from common.types import enums_pb2 as en  # noqa: E402

# Top-level board items the IPC API can create.  Generators (tuning patterns) and targets cannot be made through
# it; their member tracks are ordinary items and travel on their own.
TOP_LEVEL = [en.KOT_PCB_FOOTPRINT, en.KOT_PCB_SHAPE, en.KOT_PCB_REFERENCE_IMAGE, en.KOT_PCB_TEXT,
             en.KOT_PCB_TEXTBOX, en.KOT_PCB_TABLE, en.KOT_PCB_TRACE, en.KOT_PCB_VIA, en.KOT_PCB_ARC,
             en.KOT_PCB_DIMENSION, en.KOT_PCB_ZONE, en.KOT_PCB_GROUP, en.KOT_PCB_BARCODE, en.KOT_PCB_POINT]


class ApiError(Exception):
    pass


class Api(object):
    """A minimal IPC API client (the envelope over an nng request socket)."""

    def __init__(self, path):
        self.sock = pynng.Req0(dial="ipc://" + path, send_timeout=60000, recv_timeout=120000)

    def send(self, msg, resp_type, tries=40):
        req = envelope_pb2.ApiRequest()
        req.header.client_name = "junction-ipc-convert"
        req.message.Pack(msg)
        data = req.SerializeToString()
        for _ in range(tries):
            self.sock.send(data)
            rsp = envelope_pb2.ApiResponse()
            rsp.ParseFromString(self.sock.recv())
            if rsp.status.status in (envelope_pb2.AS_BUSY, envelope_pb2.AS_NOT_READY):
                time.sleep(0.05)
                continue
            if rsp.status.status != envelope_pb2.AS_OK:
                raise ApiError("%s: %s" % (type(msg).__name__, rsp.status.error_message or rsp.status.status))
            out = resp_type()
            rsp.message.Unpack(out)
            return out
        raise ApiError("%s: KiCad stayed busy" % type(msg).__name__)


def kicad_cli():
    for c in (os.environ.get("JUNCTION_KICAD_CLI"), "/opt/junction/kicad-cli", shutil.which("kicad-cli")):
        if c and os.path.exists(c):
            return c
    raise ApiError("no kicad-cli (the Junction Linux release) is installed on this server")


# ---------------------------------------------------------------- s-expressions (only as far as splitting goes)

def split_children(text):
    """The direct children of the list `text` as source spans: [(start, end)], plus where the head ends."""
    i, n = text.index("(") + 1, len(text)
    while i < n and text[i] not in " \t\r\n()\"":
        i += 1
    head_end, spans = i, []
    while i < n:
        c = text[i]
        if c in " \t\r\n":
            i += 1
        elif c == ")":
            break
        elif c == "(":
            s, depth = i, 0
            while i < n:
                ch = text[i]
                if ch == '"':
                    i += 1
                    while i < n and text[i] != '"':
                        i += 2 if text[i] == "\\" else 1
                elif ch == "(":
                    depth += 1
                elif ch == ")":
                    depth -= 1
                    if depth == 0:
                        i += 1
                        break
                i += 1
            spans.append((s, i))
        elif c == '"':
            s = i
            i += 1
            while i < n and text[i] != '"':
                i += 2 if text[i] == "\\" else 1
            i += 1
            spans.append((s, i))
        else:
            s = i
            while i < n and text[i] not in " \t\r\n()":
                i += 1
            spans.append((s, i))
    return head_end, spans


def head_of(text):
    i = text.index("(") + 1
    j = i
    while j < len(text) and text[j] not in " \t\r\n()\"":
        j += 1
    return text[i:j]


def uuid_of(text):
    """The item's own (uuid ...) (a direct child), or None."""
    _, spans = split_children(text)
    for s, e in spans:
        if text[s] == "(" and head_of(text[s:e]) in ("uuid", "tstamp"):
            _, sp = split_children(text[s:e])
            if sp:
                v = text[s:e][sp[0][0]:sp[0][1]]
                return v.strip('"')
    return None


# ---------------------------------------------------------------- the headless editor

class Converter(object):
    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix="jx-ipc-")
        self.sock = os.path.join(self.dir, "api.sock")
        env = dict(os.environ)
        env.setdefault("HOME", self.dir)
        self.proc = subprocess.Popen([kicad_cli(), "api-server", "--socket", self.sock],
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
        end = time.time() + 60
        while not os.path.exists(self.sock):
            if self.proc.poll() is not None or time.time() > end:
                raise ApiError("the headless KiCad did not start")
            time.sleep(0.05)
        self.api = Api(self.sock)
        self.n = 0

    def close(self):
        try:
            self.proc.terminate()
            self.proc.wait(5)
        except Exception:
            pass
        shutil.rmtree(self.dir, ignore_errors=True)

    def _open(self, text):
        self.n += 1
        path = os.path.join(self.dir, "conv%d.kicad_pcb" % self.n)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        try:
            self.api.send(pc.CloseAllDocuments(force=True), _Empty)
        except ApiError:
            pass
        r = self.api.send(pc.OpenDocument(type=bt.DOCTYPE_PCB, path=path), pc.OpenDocumentResponse)
        return path, r.document

    def _board(self, version, header, items):
        return "(kicad_pcb (version %d) (generator \"pcbnew\")\n%s\n%s\n)\n" % (int(version), header or "", "\n".join(items))

    def to_proto(self, version, header, items):
        _, doc = self._open(self._board(version, header, items))
        want = [uuid_of(t) for t in items]
        req = ed.GetItems()
        req.header.document.CopyFrom(doc)
        req.types.extend(TOP_LEVEL)
        got = self.api.send(req, ed.GetItemsResponse)
        by_id = {}
        for a in got.items:
            by_id[_id_of_any(a)] = a
        out = []
        for u in want:
            a = by_id.get(u)
            if a is not None:
                out.append({"id": u, "type": a.type_url, "value": base64.b64encode(a.value).decode()})
        return out

    def to_sexpr(self, version, header, anys):
        path, doc = self._open(self._board(version, header, []))
        items = []
        for a in anys:
            x = any_pb2.Any(type_url=a["type"], value=base64.b64decode(a["value"]))
            items.append(x)
        # members before the groups that hold them
        items.sort(key=lambda x: x.type_url.endswith(".Group"))
        if items:
            cr = ed.CreateItems()
            cr.header.document.CopyFrom(doc)
            cr.items.extend(items)
            self.api.send(cr, ed.CreateItemsResponse)
            # Creating a footprint gives its pads and graphics new ids; an update with the same message puts
            # the sender's back (the update path keeps them).
            fps = [x for x in items if x.type_url.endswith(".FootprintInstance")]
            if fps:
                up = ed.UpdateItems()
                up.header.document.CopyFrom(doc)
                up.items.extend(fps)
                self.api.send(up, ed.UpdateItemsResponse)
        # SaveDocument keeps the file's own format version (Junction never raises it unless the content needs
        # it), so the text comes back in the version it was asked for.
        self.api.send(pc.SaveDocument(document=doc), _Empty)
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
        _, spans = split_children(text)
        texts = {}
        file_version = int(version)
        for s, e in spans:
            t = text[s:e]
            if t.startswith("(version"):
                file_version = int(t.split()[1].rstrip(")"))
                continue
            u = uuid_of(t) if t.startswith("(") else None
            if u:
                texts[u] = t
        out = []
        renumber = _renumberer(text, header) if file_version < NET_NAMES_FROM else None
        for a in items:
            u = _id_of_any(a)
            if u in texts:
                t = _text_angles(texts[u], a)
                out.append({"id": u, "sexpr": renumber(t) if renumber else t, "version": file_version})
        return out


# Before this file format version an item names its net by the board's number for it (and zones and pads by
# number and name); from it on by name alone.
NET_NAMES_FROM = 20251028
_NET_DECL = re.compile(r'\(net\s+(\d+)\s+("(?:[^"\\]|\\.)*"|[^\s()]+)\s*\)')
_NET_REF = re.compile(r'\(net\s+(\d+)(?=[\s)])')


def _net_table(text):
    """name -> number from a board's top-level (net N "name") declarations."""
    _, spans = split_children(text)
    out = {}
    for s, e in spans:
        m = _NET_DECL.fullmatch(text[s:e])
        if m:
            out[_unq(m.group(2))] = int(m.group(1))
    return out


def _unq(s):
    return s[1:-1].replace('\\"', '"').replace("\\\\", "\\") if s.startswith('"') else s


def _renumberer(saved, header):
    """Net numbers in text the converter saved are that temporary board's; the document's own numbers are in
    the header it was given.  Map one to the other through the net names."""
    theirs = {v: k for k, v in _net_table(saved).items()}
    ours = _net_table("(h " + (header or "") + ")")

    def fix(item):
        def sub(m):
            name = theirs.get(int(m.group(1)))
            code = ours.get(name) if name is not None else None
            if code is None:
                code = 0 if not name else int(m.group(1))
            return "(net %d" % code
        return _NET_REF.sub(sub, item)
    return fix


class _Empty(object):
    """google.protobuf.Empty without importing it under a second name."""

    def __new__(cls):
        from google.protobuf import empty_pb2
        return empty_pb2.Empty()


_AT = re.compile(r'\(at\s+([-0-9.eE+]+)\s+([-0-9.eE+]+)(?:\s+([-0-9.eE+]+))?\s*\)')


def _fmt_angle(deg):
    deg = deg % 360.0
    if abs(deg - round(deg)) < 1e-9:
        return "%d" % int(round(deg)) if round(deg) % 360 else ""
    return ("%.10f" % deg).rstrip("0").rstrip(".")


def _text_angles(item_text, a):
    """Junction releases up to 2.4.1 drop a board text's angle when it is made through the API (fixed in
    PCB_TEXT::Deserialize after them).  Put back the angle each text carries in its message: the file writes
    a text's absolute angle in its (at x y angle)."""
    angles = {}

    def walk(m):
        if m.DESCRIPTOR.full_name == "kiapi.board.types.BoardText":
            angles[m.id.value] = m.text.attributes.angle.value_degrees
        for fd, v in m.ListFields():
            if fd.message_type is None:
                continue
            for x in (v if fd.is_repeated else [v]):
                if fd.message_type.full_name == "google.protobuf.Any":
                    try:
                        walk(_unpack(x))
                    except Exception:
                        pass
                elif hasattr(x, "ListFields"):
                    walk(x)
    try:
        walk(_unpack(a))
    except Exception:
        return item_text
    if not angles:
        return item_text

    def patch(t):
        """t is a list; fix it if it is one of the texts, then its children."""
        head = head_of(t)
        if head in ("gr_text", "fp_text", "property", "text"):
            u = uuid_of(t)
            if u in angles:
                hs, spans = split_children(t)
                for s, e in spans:
                    c = t[s:e]
                    if c.startswith("(at ") or c.startswith("(at\t"):
                        m = _AT.fullmatch(c)
                        if m:
                            ang = _fmt_angle(angles[u])
                            new = "(at %s %s%s)" % (m.group(1), m.group(2), (" " + ang) if ang else "")
                            if new == c:
                                return t
                            t = t[:s] + new + t[e:]
                            # the glyph cache was drawn at the wrong angle; KiCad draws it again from the font
                            _, sp2 = split_children(t)
                            for s2, e2 in reversed(sp2):
                                if t[s2] == "(" and head_of(t[s2:e2]) == "render_cache":
                                    j = s2
                                    while j > 0 and t[j - 1] in " \t\r\n":
                                        j -= 1
                                    t = t[:j] + t[e2:]
                            return t
                        break
            return t
        if head not in ("footprint", "gr_text", "group", "table", "table_cell"):
            return t
        _, spans = split_children(t)
        out, last = [], 0
        for s, e in spans:
            if t[s] == "(":
                out.append(t[last:s])
                out.append(patch(t[s:e]))
                last = e
        out.append(t[last:])
        return "".join(out)
    return patch(item_text)


def _unpack(a):
    from google.protobuf import symbol_database
    import board.board_types_pb2  # noqa: F401
    cls = symbol_database.Default().GetSymbol(a.type_url.split("/")[-1])
    m = cls()
    m.ParseFromString(a.value)
    return m


_MSG_CACHE = {}


def _id_of_any(a):
    """The KIID of a packed board item, read through its own message type."""
    from google.protobuf import symbol_database
    name = a.type_url.split("/")[-1]
    cls = _MSG_CACHE.get(name)
    if cls is None:
        import board.board_types_pb2  # noqa: F401  (registers the board item types)
        cls = symbol_database.Default().GetSymbol(name)
        _MSG_CACHE[name] = cls
    m = cls()
    m.ParseFromString(a.value)
    return m.id.value


def main():
    conv = None
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if conv is None or conv.proc.poll() is not None:
                if conv is not None:
                    conv.close()
                conv = Converter()
            op = req.get("op")
            if op == "to_proto":
                ans = {"items": conv.to_proto(req.get("version") or 20241229, req.get("header") or "", req.get("items") or [])}
            elif op == "to_sexpr":
                ans = {"items": conv.to_sexpr(req.get("version") or 20241229, req.get("header") or "", req.get("items") or [])}
            elif op == "ping":
                ans = {"ok": True}
            else:
                ans = {"error": "unknown op %r" % op}
        except Exception as e:  # one bad request must not take the worker down
            ans = {"error": "%s" % e, "trace": traceback.format_exc()[-800:]}
            if conv is not None and conv.proc.poll() is not None:
                conv.close()
                conv = None
        sys.stdout.write(json.dumps(ans) + "\n")
        sys.stdout.flush()
    if conv is not None:
        conv.close()


if __name__ == "__main__":
    main()
