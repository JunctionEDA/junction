"""The open board in stock KiCad, through its IPC API (kicad-python).

Items go in and out as the API's own protobuf messages (google.protobuf.Any), untouched: the Junction server
turns them into the document's s-expressions and back with KiCad's own code.  The board is also read as text
(SaveDocumentToString) to see which items changed since the last look.
"""

import os
import threading
import time

from google.protobuf import any_pb2, symbol_database
from kipy import KiCad
from kipy.errors import ApiError
from kipy.errors import ConnectionError as KiCadNoReply
from kipy.proto.board import board_types_pb2  # noqa: F401  (registers the board item messages)
from kipy.proto.common.commands import editor_commands_pb2 as ed
from kipy.proto.common.envelope_pb2 import ApiStatusCode
from kipy.proto.common.types import base_types_pb2 as bt
from kipy.proto.common.types import enums_pb2 as en

from . import sexpr

TOP_LEVEL = [en.KOT_PCB_FOOTPRINT, en.KOT_PCB_SHAPE, en.KOT_PCB_REFERENCE_IMAGE, en.KOT_PCB_TEXT,
             en.KOT_PCB_TEXTBOX, en.KOT_PCB_TABLE, en.KOT_PCB_TRACE, en.KOT_PCB_VIA, en.KOT_PCB_ARC,
             en.KOT_PCB_DIMENSION, en.KOT_PCB_ZONE, en.KOT_PCB_GROUP]
for _name in ("KOT_PCB_BARCODE", "KOT_PCB_POINT"):
    if hasattr(en, _name):
        TOP_LEVEL.append(getattr(en, _name))

_CLASSES = {}


def unpack(a):
    name = a.type_url.split("/")[-1]
    cls = _CLASSES.get(name)
    if cls is None:
        cls = _CLASSES[name] = symbol_database.Default().GetSymbol(name)
    m = cls()
    m.ParseFromString(a.value)
    return m


def id_of(a):
    return unpack(a).id.value


class Busy(Exception):
    """KiCad is in the middle of something (a drag, a dialog); try again shortly."""


class KiCadBoard(object):
    def __init__(self, kicad=None):
        self.kicad = kicad or KiCad(client_name="junction-live")
        self.client = self.kicad._client
        # One request at a time on the socket: the session, the panel and the watchdog share it, and a reply
        # read by the wrong caller puts every later reply out of step.
        lock = threading.RLock()
        raw_send = self.client.send

        def send(command, response_type):
            with lock:
                return raw_send(command, response_type)
        self.client.send = send
        self.board = self.kicad.get_board()
        self.doc = self.board._doc

    # ------------------------------------------------------------ plumbing

    def send(self, cmd, resp, tries=1):
        for i in range(tries):
            try:
                return self.client.send(cmd, resp)
            except KiCadNoReply as e:
                # KiCad's event loop is held (an interactive move, a dialog, a zone fill): try again later
                if i + 1 < tries:
                    time.sleep(0.1)
                    continue
                raise Busy(str(e))
            except ApiError as e:
                if e.code in (ApiStatusCode.AS_BUSY, ApiStatusCode.AS_NOT_READY):
                    if i + 1 < tries:
                        time.sleep(0.1)
                        continue
                    raise Busy(str(e))
                raise

    def header(self):
        h = bt.ItemHeader()
        h.document.CopyFrom(self.doc)
        return h

    @property
    def path(self):
        proj = self.doc.project.path or ""
        return os.path.join(proj, self.doc.board_filename) if proj else self.doc.board_filename

    def still_open(self):
        """Whether the board this session started on is still the one open in KiCad (None: KiCad did not answer,
        e.g. it is busy with a drag or a dialog)."""
        try:
            docs = self.kicad.get_open_documents(bt.DOCTYPE_PCB)
        except Exception:
            return None
        return any(d.board_filename == self.doc.board_filename and d.project.path == self.doc.project.path for d in docs)

    # ------------------------------------------------------------ reading

    def text(self):
        cmd = ed.SaveDocumentToString()
        cmd.document.CopyFrom(self.doc)
        return self.send(cmd, ed.SavedDocumentResponse).contents

    def items_text(self):
        """id -> item text, for the items the API can make (the rest are not this plugin's to watch)."""
        b = sexpr.Board(self.text())
        return b.version, {u: t for u, t in b.items.items() if sexpr.api_can_make(t)}

    def all_anys(self):
        cmd = ed.GetItems()
        cmd.header.CopyFrom(self.header())
        cmd.types.extend(TOP_LEVEL)
        return {id_of(a): a for a in self.send(cmd, ed.GetItemsResponse, tries=30).items}

    def anys(self, ids):
        if not ids:
            return {}
        cmd = ed.GetItemsById()
        cmd.header.CopyFrom(self.header())
        for u in ids:
            cmd.items.add().value = u
        try:
            got = self.send(cmd, ed.GetItemsResponse, tries=30).items
        except ApiError:
            # one id that is gone fails the whole call: ask one by one
            got = []
            for u in ids:
                c = ed.GetItemsById()
                c.header.CopyFrom(self.header())
                c.items.add().value = u
                try:
                    got.extend(self.send(c, ed.GetItemsResponse, tries=30).items)
                except ApiError:
                    pass
        return {id_of(a): a for a in got}

    def selection(self):
        cmd = ed.GetSelection()
        cmd.header.CopyFrom(self.header())
        return [id_of(a) for a in self.send(cmd, ed.SelectionResponse).items]

    def center_of(self, ids):
        """The middle of the items' bounding box in nm, or None."""
        if not ids:
            return None
        cmd = ed.GetBoundingBox()
        cmd.header.CopyFrom(self.header())
        for u in ids[:200]:
            cmd.items.add().value = u
        cmd.mode = ed.BBM_ITEM_ONLY
        r = self.send(cmd, ed.GetBoundingBoxResponse)
        if not r.boxes:
            return None
        x0 = min(b.position.x_nm for b in r.boxes)
        y0 = min(b.position.y_nm for b in r.boxes)
        x1 = max(b.position.x_nm + b.size.x_nm for b in r.boxes)
        y1 = max(b.position.y_nm + b.size.y_nm for b in r.boxes)
        return [int((x0 + x1) / 2), int((y0 + y1) / 2)], [x0, y0, x1, y1]

    # ------------------------------------------------------------ writing

    def apply(self, create, update, delete, message):
        """One undo step: create and update items (Any messages), delete ids.  Returns the ids that failed."""
        failed = []
        bc = ed.BeginCommit()
        bc.header.CopyFrom(self.header())
        commit = self.send(bc, ed.BeginCommitResponse, tries=50)
        ok = False
        try:
            if delete:
                cmd = ed.DeleteItems()
                cmd.header.CopyFrom(self.header())
                for u in delete:
                    cmd.item_ids.add().value = u
                self.send(cmd, ed.DeleteItemsResponse, tries=30)
            # members before the groups that hold them
            create = sorted(create, key=lambda a: a.type_url.endswith(".Group"))
            if create:
                cmd = ed.CreateItems()
                cmd.header.CopyFrom(self.header())
                cmd.items.extend(create)
                r = self.send(cmd, ed.CreateItemsResponse, tries=30)
                for res, a in zip(r.created_items, create):
                    if res.status.code != ed.ISC_OK:
                        failed.append((id_of(a), res.status.error_message))
                # Creating a footprint gives its pads and graphics new ids; updating it with the same message
                # puts the document's back, so a pad is the same item here as everywhere else.
                fps = [a for a in create if a.type_url.endswith(".FootprintInstance")]
                if fps:
                    update = list(update) + fps
            if update:
                cmd = ed.UpdateItems()
                cmd.header.CopyFrom(self.header())
                cmd.items.extend(update)
                r = self.send(cmd, ed.UpdateItemsResponse, tries=30)
                for res, a in zip(r.updated_items, update):
                    if res.status.code != ed.ISC_OK:
                        failed.append((id_of(a), res.status.error_message))
            ok = True
        finally:
            ec = ed.EndCommit()
            ec.id.CopyFrom(commit.id)
            ec.header.CopyFrom(self.header())
            ec.action = ed.CMA_COMMIT if ok else ed.CMA_DROP
            ec.message = message
            self.send(ec, ed.EndCommitResponse, tries=50)
        return failed

    def refill_zones(self, wait_s=180):
        """Refill every zone with KiCad's own filler and wait until KiCad answers again."""
        from kipy.proto.board import board_commands_pb2 as bc
        from kipy.proto.common.commands import base_commands_pb2 as base
        from google.protobuf.empty_pb2 import Empty
        cmd = bc.RefillZones()
        cmd.board.CopyFrom(self.doc)
        self.send(cmd, Empty, tries=50)
        end = time.time() + wait_s
        while time.time() < end:
            time.sleep(0.5)
            try:
                self.client.send(base.Ping(), Empty)
                return
            except Exception:
                continue   # busy filling, or the reply timed out while it was
        raise Busy("KiCad was still filling zones after %d s" % wait_s)

    def save(self):
        self.board.save()


def to_any(item):
    """{"type", "value"(base64)} from the server -> Any."""
    import base64
    return any_pb2.Any(type_url=item["type"], value=base64.b64decode(item["value"]))


def from_any(a):
    import base64
    return {"type": a.type_url, "value": base64.b64encode(a.value).decode()}
