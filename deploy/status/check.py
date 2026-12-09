#!/usr/bin/env python3
"""Probe a Junction deployment and write status.json for the status page (index.html).

    python3 check.py --config targets.json --out /srv/status/status.json [--incidents incidents.json]

Run it every minute (cron, a systemd timer, or a Kubernetes CronJob) from OUTSIDE the cluster it watches, so it
sees what users see.  Standard library only.

Components and how each is judged:
  core      GET {publicUrl}/healthz          "ok" (it also runs SELECT 1 against the database)
  editor    GET {publicUrl}/app and {publicUrl}/static/dist/editor.js, both 200: the browser editor can load
  enterprise        GET {publicUrl}/enterprise/              any answer below 500 (the core proxies /enterprise/*; 502 = enterprise unreachable)
  database  inferred: /healthz failing while the core itself answers means the database is down; optionally also a
            TCP connect to databaseHost:databasePort when the checker can reach it

The core is also marked degraded when the site's TLS certificate expires within `certWarnDays` (default 14).

A component that fails `failuresBeforeOutage` checks in a row (default 2) is an outage; a slow answer (over
`slowMs`) is degraded.  An outage opens an incident in status.json automatically and resolving it closes it.
Hand-written incidents (maintenance, post-mortem notes) come from --incidents and are merged in.

status.json keeps, per component, one bucket per UTC day for 90 days (checks and failures) for the uptime bars,
and the last 200 incidents.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import socket
import ssl
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

DAYS_KEPT = 90
INCIDENTS_KEPT = 200
COMPONENTS = [
    ("core", "Core API"),
    ("editor", "Editor"),
    ("enterprise", "Enterprise (SSO, audit, approvals)"),
    ("database", "Database"),
]


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # noqa: D401 - urllib hook
        return None


def fetch(url: str, timeout: float, ctx: ssl.SSLContext | None) -> tuple[int | None, bytes, float, str]:
    """(status or None when unreachable, first 64 KiB of body, elapsed ms, error text)."""
    opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=ctx))
    req = urllib.request.Request(url, headers={"User-Agent": "junction-status-checker/1", "Accept": "*/*"})
    start = time.monotonic()
    try:
        with opener.open(req, timeout=timeout) as r:
            body = r.read(65536)
            return r.status, body, (time.monotonic() - start) * 1000, ""
    except urllib.error.HTTPError as e:
        return e.code, e.read(65536) if e.fp else b"", (time.monotonic() - start) * 1000, f"HTTP {e.code}"
    except (urllib.error.URLError, socket.timeout, ConnectionError, OSError) as e:
        reason = getattr(e, "reason", e)
        return None, b"", (time.monotonic() - start) * 1000, str(reason)


def tcp_ok(host: str, port: int, timeout: float) -> tuple[bool, str]:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True, ""
    except OSError as e:
        return False, str(e)


def cert_days_left(base: str, timeout: float, ctx: ssl.SSLContext) -> float | None:
    """Days until the site's TLS certificate expires (None for http:// or when it cannot be read)."""
    u = urllib.parse.urlsplit(base)
    if u.scheme != "https":
        return None
    try:
        with socket.create_connection((u.hostname, u.port or 443), timeout=timeout) as sock:
            with ctx.wrap_socket(sock, server_hostname=u.hostname) as tls:
                not_after = tls.getpeercert()["notAfter"]
    except (OSError, ssl.SSLError, KeyError):
        return None
    return (ssl.cert_time_to_seconds(not_after) - time.time()) / 86400


def probe(cfg: dict) -> dict[str, dict]:
    base = cfg["publicUrl"].rstrip("/")
    timeout = float(cfg.get("timeoutSeconds", 10))
    slow = float(cfg.get("slowMs", 2000))
    ctx = ssl.create_default_context(cafile=cfg.get("caFile") or None)
    out: dict[str, dict] = {}

    def result(ok: bool, ms: float, detail: str, degraded: bool = False) -> dict:
        state = "operational" if ok and not degraded and ms <= slow else ("degraded" if ok else "down")
        if ok and ms > slow and not detail:
            detail = f"slow: {ms:.0f} ms"
        return {"ok": ok, "state": state, "latencyMs": round(ms), "detail": detail}

    hs, hbody, hms, herr = fetch(f"{base}/healthz", timeout, ctx)
    core_ok = hs == 200 and hbody.strip() == b"ok"
    out["core"] = result(core_ok, hms, "" if core_ok else (herr or f"HTTP {hs}: {hbody[:120].decode('utf-8', 'replace')}"))
    left = cert_days_left(base, timeout, ctx)
    if core_ok and left is not None and left < float(cfg.get("certWarnDays", 14)):
        out["core"] = result(True, hms, f"TLS certificate expires in {left:.1f} days", degraded=True)

    as_, _, ams, aerr = fetch(f"{base}/app", timeout, ctx)
    js, _, jms, jerr = fetch(f"{base}/static/dist/editor.js", timeout, ctx)
    ed_ok = as_ == 200 and js == 200
    out["editor"] = result(ed_ok, max(ams, jms), "" if ed_ok else f"/app: {aerr or as_}; editor.js: {jerr or js}")

    if cfg.get("enterprise", True):
        es, _, ems, eerr = fetch(f"{base}/enterprise/", timeout, ctx)
        if es == 404:
            out["enterprise"] = {"ok": True, "state": "not_configured", "latencyMs": round(ems), "detail": "the server has no enterprise service configured"}
        else:
            enterprise_ok = es is not None and es < 500
            out["enterprise"] = result(enterprise_ok, ems, "" if enterprise_ok else (f"HTTP {es} from the /enterprise proxy" if es else eerr))

    # The core answering at all (any HTTP status on /app) while /healthz fails points at the database.
    core_up = as_ is not None
    db_ok = core_ok or not core_up
    db_detail = ""
    if not core_ok and core_up:
        db_detail = "the core is up but its database check (/healthz SELECT 1) fails"
    if cfg.get("databaseHost"):
        t_ok, t_err = tcp_ok(cfg["databaseHost"], int(cfg.get("databasePort", 5432)), timeout)
        if not t_ok:
            db_ok, db_detail = False, f"TCP {cfg['databaseHost']}: {t_err}"
    if not core_up and not cfg.get("databaseHost"):
        out["database"] = {"ok": True, "state": "unknown", "latencyMs": None, "detail": "not checkable while the core is unreachable"}
    else:
        out["database"] = result(db_ok, hms, db_detail)
    return out


def load_json(path: str, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def update(prev: dict, results: dict[str, dict], cfg: dict, manual: list[dict]) -> dict:
    ts = now_iso()
    today = ts[:10]
    need = int(cfg.get("failuresBeforeOutage", 2))
    prev_comps = {c["id"]: c for c in prev.get("components", [])}
    incidents: list[dict] = [i for i in prev.get("incidents", []) if i.get("source") == "checker"]
    comps = []
    for cid, name in COMPONENTS:
        if cid not in results:
            continue
        r = results[cid]
        p = prev_comps.get(cid, {})
        streak = p.get("failStreak", 0) + 1 if not r["ok"] else 0
        if r["state"] == "down":
            status = "outage" if streak >= need else "degraded"
        else:
            status = {"operational": "operational", "degraded": "degraded"}.get(r["state"], r["state"])
        days = {d["date"]: d for d in p.get("days", [])}
        day = days.setdefault(today, {"date": today, "checks": 0, "failures": 0})
        if r["state"] not in ("unknown", "not_configured"):
            day["checks"] += 1
            day["failures"] += 0 if r["ok"] else 1
        kept = sorted(days.values(), key=lambda d: d["date"])[-DAYS_KEPT:]
        checks = sum(d["checks"] for d in kept)
        fails = sum(d["failures"] for d in kept)
        comps.append({
            "id": cid, "name": name, "status": status, "latencyMs": r["latencyMs"], "detail": r["detail"],
            "checkedAt": ts, "failStreak": streak, "days": kept,
            "uptime90d": round(100.0 * (checks - fails) / checks, 3) if checks else None,
        })

        open_inc = next((i for i in incidents if i["component"] == cid and i["status"] != "resolved"), None)
        if status == "outage" and not open_inc:
            incidents.append({
                "id": f"auto-{cid}-{ts}", "source": "checker", "component": cid, "impact": "major",
                "title": f"{name} unavailable", "status": "investigating", "startedAt": ts, "resolvedAt": None,
                "updates": [{"at": ts, "status": "investigating", "text": f"Automated check failing: {r['detail']}"}],
            })
        elif open_inc and status == "operational":
            open_inc["status"] = "resolved"
            open_inc["resolvedAt"] = ts
            open_inc["updates"].append({"at": ts, "status": "resolved", "text": "Automated checks are passing again."})

    for m in manual:
        m = dict(m)
        m.setdefault("source", "manual")
        incidents.append(m)
    incidents.sort(key=lambda i: i.get("startedAt", ""), reverse=True)
    incidents = incidents[:INCIDENTS_KEPT]

    states = [c["status"] for c in comps]
    if "outage" in states:
        overall = "major_outage"
    elif "degraded" in states or any(i["status"] != "resolved" and i.get("impact") != "maintenance" for i in incidents):
        overall = "degraded"
    elif any(i["status"] != "resolved" and i.get("impact") == "maintenance" for i in incidents):
        overall = "maintenance"
    else:
        overall = "operational"
    return {
        "schema": 1, "name": cfg.get("name", "Junction"), "publicUrl": cfg["publicUrl"],
        "generatedAt": ts, "overall": overall, "components": comps, "incidents": incidents,
    }


def write_atomic(path: str, data: dict) -> None:
    d = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(prefix=".status.", dir=d)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=1)
        f.write("\n")
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--config", required=True, help="targets.json")
    ap.add_argument("--out", required=True, help="status.json to update")
    ap.add_argument("--incidents", help="hand-written incidents (JSON list) merged into status.json")
    args = ap.parse_args(argv)
    cfg = load_json(args.config, None)
    if not cfg or "publicUrl" not in cfg:
        print(f"{args.config}: needs at least {{\"publicUrl\": \"https://...\"}}", file=sys.stderr)
        return 2
    prev = load_json(args.out, {})
    # without --incidents, the hand-written incidents already in status.json are kept as they are
    manual = load_json(args.incidents, []) if args.incidents else [i for i in prev.get("incidents", []) if i.get("source") != "checker"]
    status = update(prev, probe(cfg), cfg, manual)
    write_atomic(args.out, status)
    print(f"{status['generatedAt']} {status['overall']}: " + ", ".join(f"{c['id']}={c['status']}" for c in status["components"]))
    return 1 if status["overall"] == "major_outage" else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
