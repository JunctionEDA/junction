"""The person at the stand-in's Fusion: starts it, presses its buttons, answers its questions, moves parts by hand."""

import copy
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import adsk.cam  # noqa: E402
import adsk.core  # noqa: E402
import adsk.fusion  # noqa: E402
from adsk._strict import RIG, inside  # noqa: E402


def start_fusion():
    RIG.reset()
    return adsk.core._new_application()


def app():
    return adsk.core.Application._it


def new_design(**kw):
    return adsk.fusion._new_document(app(), **kw)


def close(doc):
    """Close a document: the running command ends, everything of the document is gone."""
    a = app()
    if a._userInterface._running is not None:
        a._userInterface._running._end()
    doc._open = False
    a._docs.remove(doc)
    a._doc_now = a._docs[-1] if a._docs else None


def save_and_reopen(doc):
    """What a file keeps: the design with its attributes.  Every Python object of before is dead."""
    doc._undo = []
    limit = sys.getrecursionlimit()
    sys.setrecursionlimit(20000)
    try:
        with inside():
            new = copy.deepcopy(doc)
    finally:
        sys.setrecursionlimit(limit)
    a = app()
    close(doc)
    new._open = True
    a._docs.append(new)
    a._doc_now = new
    return new


def running():
    return app()._userInterface._running


def button(cid):
    """The control on a panel, as the person sees it."""
    for t in app()._userInterface._workspaces._items[0]._tabs:
        for p in t._toolbarPanels._items:
            for c in p._controls._items:
                if c._id == cid:
                    return c
    return None


def press(cid):
    """Press a button of the panel; returns the dialog that is open then, or None."""
    c = button(cid)
    if c is None or not c._definition._valid():
        raise AssertionError("no working button %s" % cid)
    c._definition._start()
    return running()


def idle(until=None, limit=20.0):
    """Fusion is idle: the custom events that wait are handled, in the main thread.  With until: go on until it is true."""
    end = time.time() + limit
    while True:
        while RIG.queue:
            with RIG.lock:
                eid, info = RIG.queue.pop(0)
            ev = app()._events.get(eid)
            if ev is not None:
                ev._fire(adsk.core.CustomEventArgs(None, additionalInfo=info))
        if until is None or until():
            return True
        if time.time() > end:
            return False
        time.sleep(0.005)


def field(cid, cmd=None):
    cmd = cmd or running()
    return next((i for i in cmd._inputs if i._id == cid), None)


def rows():
    """The table of the open dialog as the person reads it: [(ticked, text, text)]."""
    t = next(i for i in running()._inputs if isinstance(i, adsk.core.TableCommandInput))
    out = {}
    for (r, c), i in sorted(t._cells.items(), key=lambda kv: kv[0]):
        out.setdefault(r, []).append(i._html if isinstance(i, adsk.core.TextBoxCommandInput) else i._value)
    return [tuple(out[r]) for r in sorted(out)]


def set_input(i, value):
    """The person changes an input of the open dialog."""
    cmd = running()
    if isinstance(i, adsk.core.DropDownCommandInput):
        i._chosen = next(x for x in i._listItems._items if x._word == value)
    else:
        i._value = value
    cmd._inputChanged._fire(adsk.core.InputChangedEventArgs(None, input=i))


def tick(row, on):
    t = next(i for i in running()._inputs if isinstance(i, adsk.core.TableCommandInput))
    set_input(t._cells[row, 0], on)


def ok():
    """Press OK: False when it is grey or not there."""
    cmd = running()
    if not cmd._isOKButtonVisible or not cmd._ok_is_on():
        return False
    cmd._run()
    return True


def cancel():
    running()._end()


def undo(doc):
    return doc._undo_last()


def here_only():
    return threading.get_ident() == RIG.main
