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
"""

from datetime import datetime, timezone

from . import idx as I
from .client import JunctionError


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


def pull(client, adapter, project, choose=lambda changes: [True] * len(changes), confirm=lambda text: True, system="MCAD"):
    """Bring the board into the CAD model.

    choose(changes) gets the board's changes since the agreed baseline (each {kind, item, was, text}) and returns
    one True/False per change (take it or not).  confirm(text) is asked before local work would be overwritten.
    Returns a summary dict: {built, took, rejected, project, note}."""
    st = adapter.load_state() or {}
    if st.get("project") and st.get("project") != project:
        if not confirm("This document was linked to another Junction project. Link it to this one instead? Its board is replaced."):
            return {"cancelled": True}
        st = {}
    status = client.mcad(project, "status")
    if st.get("synced") is not None:
        _, now, d = local_changes(adapter, since_push=True)
        if _count(d) and not confirm("%d change%s made here %s not been pushed to Junction. Pulling replaces %s with the board. Pull anyway?" % (
                _count(d), "" if _count(d) == 1 else "s", "has" if _count(d) == 1 else "have", "it" if _count(d) == 1 else "them")):
            return {"cancelled": True}
    inbox = status.get("inbox")
    if inbox and st.get("pushed") and not confirm("Your changes sent %s are still waiting for review in Junction. Pulling shows the board without them until they are taken. Pull anyway?" % (inbox.get("sent") or "")):
        return {"cancelled": True}
    took, rejected = [], []
    if not status.get("baseline"):
        r = client.mcad(project, "send_baseline", inline=True)
        items = I.read_idx(r["idx"])["items"]
        agreed = _now()
    else:
        base = I.read_idx(client.mcad(project, "get_baseline", inline=True)["idx"])["items"]
        items = base
        agreed = status["baseline"].get("agreed")
        since = status.get("since_baseline") or {}
        if since.get("changed") or since.get("added") or since.get("removed"):
            r = client.mcad(project, "send_changes", inline=True)
            f = I.read_idx(r["idx"])
            rows = []
            for c in f["changes"]:
                c = dict(c)
                c["text"] = I.describe(c)
                rows.append(c)
            picks = list(choose(rows)) if rows else []
            decided = []
            add, rem = [], []
            for c, ok in zip(rows, picks + [False] * (len(rows) - len(picks))):
                decided.append((c, ok, None if ok else "Rejected in %s" % system))
                (took if ok else rejected).append(c["text"])
                if not ok:
                    continue
                if c["kind"] == "removed" and c.get("was"):
                    rem.append(c["was"]["key"])
                elif c.get("item"):
                    add.append(c["item"])
            items = I.merge_items(base, add, rem)
            client.mcad(project, "import", idx=I.response_file(f, decided, system=system))
            agreed = _now()
    adapter.build(items)
    adapter.save_state({"server": client.server, "project": project, "synced": items, "agreed": agreed})
    return {"built": len(items), "took": took, "rejected": rejected, "project": project}


def push(client, adapter, project=None, apply_now=False, system="MCAD", name=None):
    """Send what changed in the CAD model as a proposal.  Returns {proposals, held | took, note}."""
    st, now, d = local_changes(adapter)
    project = project or st.get("project")
    if not project or st.get("synced") is None:
        raise JunctionError("Pull the board from Junction first: a push sends what changed since the last pull.")
    if not _count(d):
        return {"proposals": [], "note": "Nothing has changed here since the last pull."}
    seq = int(st.get("pushes") or 0) + 1
    text, _ = I.changes_file(st["synced"], now, system=system, sequence=seq)
    file = name or "%s changes %d.idx" % (system, seq)
    if not apply_now:
        r = client.mcad(project, "import", idx=text, hold=True, file=file)
        st.update({"pushes": seq, "pushed": _now(), "pushed_items": now})
        adapter.save_state(st)
        return r
    listed = client.mcad(project, "import", idx=text)
    ps = listed.get("proposals") or []
    decide = {p["id"]: ("accept" if p.get("applicable") else "reject") for p in ps}
    r = client.mcad(project, "import", idx=text, decide=decide, inline=True) if ps else listed
    # what Junction took is the new agreed board; the CAD model keeps what it has
    base = I.read_idx(client.mcad(project, "get_baseline", inline=True)["idx"])["items"]
    st.update({"pushes": seq, "synced": base, "agreed": _now()})
    st.pop("pushed", None)
    st.pop("pushed_items", None)
    adapter.save_state(st)
    r["proposals"] = ps
    return r
