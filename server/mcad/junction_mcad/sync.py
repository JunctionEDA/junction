"""Push and pull between a CAD model and a Junction board, the way the CAD add-ins do it.

The CAD side is an adapter with four methods:

    read_items(synced)   the items as the CAD model has them now (synced: the items as last agreed, for what the
                         CAD model does not hold, such as a part's outline and package)
    build(items)         make the CAD model match these items (add, move, rebuild, delete)
    load_state()         what was last agreed for this CAD document: {server, project, synced: [items], agreed}
    save_state(state)

Pull makes the CAD model match the board: the baseline both sides agreed, plus the board's changes since (which the
person takes or rejects one by one; Junction hears the answer).  Push sends what changed in the CAD model as a
proposal, kept in the Junction project until someone there takes or rejects each change (or takes it at once, when
the person asks to and may edit the board).

What is agreed is never ahead of what the CAD model has, wherever it breaks off: a pull builds first, then saves the
state, then tells Junction.  An answer that does not get through stays in the state (answer) and goes out with the
next pull or push; a pull that stopped while building leaves its mark (unfinished), and nothing is sent until the
next one is through.  Several people may do this at once: the baseline is always the one Junction holds last.
"""

from datetime import datetime, timezone

from . import idx as I
from .client import ConnectionLost, JunctionError, SignInNeeded


def _now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def local_changes(adapter, since_push=False):
    """What the CAD model changed since it last matched the board (or, since_push, since it last pushed): (state, now, diff)."""
    st = adapter.load_state() or {}
    synced = st.get("synced") or []
    now = adapter.read_items(synced)
    return st, now, I.diff_items(st.get("pushed_items") or synced if since_push else synced, now)


def _count(d):
    return len(d["added"]) + len(d["removed"]) + len(d["changed"])


def _when(iso):
    """A time Junction gave, as the person's clock shows it."""
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone().strftime("%d %b, %H:%M")
    except (AttributeError, ValueError):
        return iso or ""


def _mine(client, st, inbox, system):
    """Whether the proposal that waits in Junction is the one this document sent."""
    if not st.get("pushed") or inbox.get("from") not in (None, system):
        return False
    if st.get("pushed_id") and inbox.get("sent"):
        return st["pushed_id"] == inbox["sent"]
    return inbox.get("by") in (None, getattr(client, "login", None))


def _settle(client, st, inbox, system):
    """After a push whose answer got lost (sending): Junction's status tells whether it arrived."""
    sent = st.pop("sending", None)
    if sent and inbox and inbox.get("from") in (None, system) and inbox.get("by") in (None, getattr(client, "login", None)) and inbox.get("sent") != st.get("pushed_id"):
        st.update(sent, pushed_id=inbox.get("sent"))


def _tell(client, adapter, st):
    """Junction hears what the last pull took and rejected here, when that did not get through at the time.  Its
    other errors are no reason to stop: then the same changes are only asked about again."""
    if not st.get("answer"):
        return
    try:
        client.mcad(st["project"], "import", idx=st["answer"], document=st.get("document"))
    except (ConnectionLost, SignInNeeded):
        raise
    except JunctionError:
        pass
    st.pop("answer")
    adapter.save_state(st)


def _build(adapter, st, before, items):
    """Build; when that fails half way, note it, unless the CAD model was put back as it was."""
    try:
        adapter.build(items)
    except BaseException:
        if st.get("synced") is not None:
            try:
                same = not _count(I.diff_items(before, adapter.read_items(st["synced"])))
            except Exception:
                same = False
            if not same:
                try:
                    adapter.save_state(dict(st, unfinished=True))
                except Exception:
                    pass
        raise


def pull(client, adapter, project, choose=lambda changes: [True] * len(changes), confirm=lambda text: True, system="MCAD", document=None):
    """Bring the board into the CAD model.

    choose(changes) gets the board's changes since the agreed baseline (each {kind, item, was, text}) and returns
    one True/False per change (take it or not).  confirm(text) is asked before local work would be overwritten.
    document is the board's path, for a project with several (else the one of the last pull, else the first).
    Returns a summary dict: {built, took, rejected, project, note}."""
    st = adapter.load_state() or {}
    other = "This document was linked to another Junction %s. Link it to this one instead? Its board is replaced."
    if st.get("project") and st["project"] != project:
        if not confirm(other % "project"):
            return {"cancelled": True}
        st = {}
    given, document = document, document or st.get("document")

    def mcad(action, **args):
        return client.mcad(project, action, document=document, **args)
    _tell(client, adapter, st)
    try:
        status = mcad("status")
    except JunctionError as e:
        if given or "is no longer in" not in str(e):
            raise
        if not confirm("%s Link this document to that board instead? It replaces what is here." % e):
            return {"cancelled": True}
        st, document = {}, None
        status = mcad("status")
    document = (status.get("board") or {}).get("id") or document       # its id: a rename does not change it
    if st.get("document") and st["document"] != document:
        if not confirm(other % "board"):
            return {"cancelled": True}
        st = {}
    inbox, before = status.get("inbox"), []
    _settle(client, st, inbox, system)
    if st.get("synced") is not None:
        before = adapter.read_items(st["synced"])
        d = I.diff_items(st.get("pushed_items") or st["synced"], before)
        if _count(d) and not st.get("unfinished") and not confirm("%d change%s made here %s not been pushed to Junction. Pulling replaces %s with the board. Pull anyway?" % (
                _count(d), "" if _count(d) == 1 else "s", "has" if _count(d) == 1 else "have", "it" if _count(d) == 1 else "them")):
            return {"cancelled": True}
    if inbox and _mine(client, st, inbox, system) and not confirm("Your changes sent %s are still waiting for review in Junction. Pulling shows the board without them until they are taken. Pull anyway?" % _when(inbox.get("sent"))):
        return {"cancelled": True}
    if not status.get("baseline"):
        why = JunctionError("Junction did not keep the board's baseline. Try again.")
        try:
            mcad("send_baseline", inline=True)
        except (ConnectionLost, SignInNeeded):
            raise
        except JunctionError as e:
            why = e        # somebody else may have pulled at the same moment: then theirs is the baseline
        status = mcad("status")
        if not status.get("baseline"):
            raise why
    f, rows, picks = None, [], []
    since = status.get("since_baseline") or {}
    if since.get("changed") or since.get("added") or since.get("removed"):
        try:
            f = I.read_idx(mcad("send_changes", inline=True)["idx"])
            f = f if f["changes"] else None         # an answer that names no change would take them all
        except JunctionError as e:
            if "Nothing has changed" not in str(e):     # it was undone, or somebody else took it, this moment
                raise
    if f:
        rows = [dict(c, text=I.describe(c)) for c in f["changes"]]
        picks = list(choose(rows)) if rows else []
        picks += [False] * (len(rows) - len(picks))
    # read after the person has answered: somebody else may have agreed more in the meantime
    r = mcad("get_baseline", inline=True)
    items, agreed, answer = I.read_idx(r["idx"])["items"], r.get("agreed") or status["baseline"].get("agreed"), None
    if f:
        items = I.merge_items(items, [c["item"] for c, ok in zip(rows, picks) if ok and c["kind"] != "removed" and c.get("item")],
                              [c["was"]["key"] for c, ok in zip(rows, picks) if ok and c["kind"] == "removed" and c.get("was")])
        answer, agreed = I.response_file(f, [(c, ok, None if ok else "Rejected in %s" % system) for c, ok in zip(rows, picks)], system=system), _now()
    _build(adapter, st, before, items)
    new = {"server": client.server, "project": project, "synced": items, "agreed": agreed}
    new.update({k: v for k, v in (("document", document), ("pushes", st.get("pushes")), ("answer", answer)) if v})
    adapter.save_state(new)
    out = {"built": len(items), "took": [c["text"] for c, ok in zip(rows, picks) if ok], "rejected": [c["text"] for c, ok in zip(rows, picks) if not ok], "project": project}
    try:
        _tell(client, adapter, new)
    except JunctionError as e:
        out["note"] = "The board is here, but Junction could not be told what you took: %s It is told with your next pull or push." % (str(e) if str(e).endswith(".") else str(e) + ".")
    return out


def _agreed(synced, base, changes):
    """The agreed items after Junction took some of this document's changes at once: those, as the board has them now,
    and nothing else.  What others changed on the board is not here yet: the next pull brings it."""
    have = {i["key"]: i for i in base}
    known = set(i["key"] for i in synced)
    add, rem = [], []
    for c in changes:
        it = c.get("item") or c.get("was")
        if not it or c.get("accepted") is False:
            continue
        if c["kind"] == "removed":
            rem.append((c.get("was") or it)["key"])
            continue
        # a hole or a keep-out drawn here has a key of its own on the board
        now = have.get(it["key"]) or next((b for b in base if b["key"] not in known and b["kind"] == it["kind"] and not I.item_diff(it, b)), None)
        add.append(now if now and not I.item_diff(it, now) else it)
    return I.merge_items(synced, add, rem)


def push(client, adapter, project=None, apply_now=False, system="MCAD", name=None, confirm=None, document=None):
    """Send what changed in the CAD model as a proposal.  Returns {proposals, held | took, note}.

    confirm(text) is asked before a proposal somebody else sent, and nobody has looked at yet, is replaced; without
    it the push stops with that sentence."""
    st, now, d = local_changes(adapter)
    project, document = project or st.get("project"), document or st.get("document")
    if not project or st.get("synced") is None:
        raise JunctionError("Pull the board from Junction first: a push sends what changed since the last pull.")
    if st.get("unfinished"):
        raise JunctionError("The last pull stopped half way, so this is not the board as Junction has it. Pull again before you send changes.")
    if not _count(d):
        return {"proposals": [], "note": "Nothing has changed here since the last pull."}

    def mcad(action, **args):
        return client.mcad(project, action, document=document, **args)
    _tell(client, adapter, st)
    inbox = mcad("status").get("inbox")
    _settle(client, st, inbox, system)
    if inbox and not _mine(client, st, inbox, system):
        n = inbox.get("changes") or 0
        who = "you" if inbox.get("by") and inbox["by"] == getattr(client, "login", None) else inbox.get("by") or "somebody else"
        text = "%s %s sent from %s (%s) still wait%s for review in Junction. Sending now replaces %s." % (
            "%d changes" % n if n != 1 else "A change", who, inbox.get("from") or "another CAD tool", _when(inbox.get("sent")), "" if n != 1 else "s", "them" if n != 1 else "it")
        if confirm is None:
            raise JunctionError(text + " Have %s looked at first in Junction (File > Export > MCAD Exchange), then send again." % ("them" if n != 1 else "it"))
        if not confirm(text + " Send anyway?"):
            return {"cancelled": True}
    seq = int(st.get("pushes") or 0) + 1
    text, _ = I.changes_file(st["synced"], now, system=system, sequence=seq)
    file = name or "%s changes %d.idx" % (system, seq)
    if not apply_now:
        sent = {"pushes": seq, "pushed": _now(), "pushed_items": now}
        try:
            r = mcad("import", idx=text, hold=True, file=file)
        except ConnectionLost:
            adapter.save_state(dict(st, sending=sent))       # it may have arrived: the next pull or push finds out
            raise
        st.update(sent, pushed_id=r.get("sent"))
        adapter.save_state(st)
        return r
    listed = mcad("import", idx=text)
    ps = listed.get("proposals") or []
    r = mcad("import", idx=text, decide={p["id"]: ("accept" if p.get("applicable") else "reject") for p in ps}, inline=True) if ps else listed
    # Junction's answer says what it took; what the board had already is agreed too
    base = I.read_idx(mcad("get_baseline", inline=True)["idx"])["items"]
    took = {}
    for c in (I.read_idx(r["idx"])["changes"] if r.get("idx") else []):
        it = c.get("item") or c.get("was") or {}
        took[(c["kind"] == "removed", it.get("key"))] = c.get("accepted") is not False
    mine = [dict(c, accepted=took.get((c["kind"] == "removed", ((c.get("item") or c.get("was")) or {}).get("key")), True)) for c in I.read_idx(text)["changes"]]
    st.update({"pushes": seq, "synced": _agreed(st["synced"], base, mine), "agreed": _now()})
    for k in ("pushed", "pushed_items", "pushed_id"):
        st.pop(k, None)
    adapter.save_state(st)
    r["proposals"] = ps
    return r
