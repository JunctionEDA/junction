#!/usr/bin/env python3
"""Review benchmark: the design review against designs with known mistakes.

Each design in review-bench.json comes with a key: the mistakes that are known to be in it, each with the evidence
it was read from.  A review is scored on how many of them it finds, how many of the ones that stop the board it
finds, and how many of its own "critical" findings are not in the key (a critical finding nobody can confirm costs
the reader more than a missed note).

    python3 scripts/review-bench.py harness-tester                 # the built-in review (board.review(), sch.review())
    python3 scripts/review-bench.py harness-tester --findings f.json   # a reviewer's own findings (an AI's report)
    python3 scripts/review-bench.py --all --record                 # write the scores to review-bench.scores.json

A findings file is a JSON list; each finding is {"severity": "critical" | "warning" | "note", "where": "schematic" |
"board", "text": "...", "evidence": "..."}.  A finding with no evidence is not scored: no evidence, no finding.

The designs are never written: every run works on a copy.  Needs `pip install -e server/harness` (or PYTHONPATH) and
the built engine (npm run build:harness).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
MANIFEST = os.path.join(HERE, "review-bench.json")
SCORES = os.path.join(HERE, "review-bench.scores.json")
SEVERITIES = ("critical", "warning", "note")


def fetch(name: str, entry: dict, cache: str) -> str:
    """The design's folder in the cache, cloned at the pinned revision the first time."""
    repo = os.path.join(cache, name)
    if not os.path.isdir(os.path.join(repo, ".git")):
        os.makedirs(cache, exist_ok=True)
        subprocess.run(["git", "clone", entry["repo"], repo], check=True, capture_output=True)
        if entry.get("rev"):
            subprocess.run(["git", "-C", repo, "checkout", "--quiet", entry["rev"]], check=True, capture_output=True)
    return os.path.join(repo, entry.get("folder", ""))


def tool_findings(folder: str) -> list[dict]:
    """What the built-in review says about every sheet and the board, as findings."""
    try:
        import kicad_harness as kh
    except ImportError:
        sys.path.insert(0, os.path.join(HERE, "..", "harness"))
        import kicad_harness as kh
    project = kh.open(folder)
    out: list[dict] = []
    for where, doc in (("schematic", project.schematic()), ("board", project.board())):
        raw = doc._call("review_design")
        for f in raw.get("findings", []):
            items = f.get("items") or []
            out.append({"severity": f.get("severity") or {"error": "critical"}.get(f.get("level"), f.get("level")), "where": where,
                        "text": f"{f.get('rule')}: {f.get('message')}", "evidence": "; ".join(items) if items else f.get("message", ""), "rule": f.get("rule")})
    return out


def score(key: list[dict], findings: list[dict]) -> dict:
    """Match findings to the key.  A key entry is found by a finding in the right document whose text and evidence
    hold every one of the entry's patterns; one finding may answer several entries."""
    scored = [f for f in findings if str(f.get("evidence") or "").strip() and f.get("severity") in SEVERITIES]
    bare = len(findings) - len(scored)
    found: dict[str, dict] = {}
    used: set[int] = set()
    for k in key:
        for i, f in enumerate(scored):
            if k.get("where", "any") != "any" and f.get("where") not in (k["where"], None, "any"):
                continue
            text = f"{f.get('text', '')} {f.get('evidence', '')}"
            if all(re.search(p, text, re.I) for p in k["all"]):
                found[k["id"]] = f
                used.add(i)
                break
    crit = [k for k in key if k["severity"] == "critical"]
    unconfirmed = [f for i, f in enumerate(scored) if f["severity"] == "critical" and i not in used]
    # a finding that was right about the mistake but called it less than it is counts as found, and is listed
    under = [k["id"] for k in crit if k["id"] in found and found[k["id"]]["severity"] != "critical"]
    return {
        "found": len(found), "of": len(key), "critical_found": sum(1 for k in crit if k["id"] in found), "critical_of": len(crit),
        "missed": [k["id"] for k in key if k["id"] not in found], "underrated": under,
        "critical_unconfirmed": len(unconfirmed), "unconfirmed": [f["text"][:160] for f in unconfirmed][:12],
        "without_evidence": bare, "findings": len(findings),
        "score": round(100.0 * len(found) / max(1, len(key)), 1),
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("design", nargs="?", help="a design named in review-bench.json")
    ap.add_argument("--all", action="store_true", help="every design in review-bench.json")
    ap.add_argument("--findings", help="score this findings file (a reviewer's report) and not the built-in review")
    ap.add_argument("--cache", default=os.path.join(os.path.expanduser("~"), ".cache", "junction-review-bench"), help="where the designs are cloned")
    ap.add_argument("--record", action="store_true", help="write the scores to review-bench.scores.json")
    ap.add_argument("--json", action="store_true", help="print the result as JSON")
    args = ap.parse_args()
    with open(MANIFEST, encoding="utf-8") as fh:
        designs = json.load(fh)["designs"]
    names = list(designs) if args.all else [args.design] if args.design else []
    if not names or any(n not in designs for n in names):
        ap.error("name a design: " + ", ".join(designs))
    results = {}
    for name in names:
        entry = designs[name]
        if args.findings:
            with open(args.findings, encoding="utf-8") as fh:
                findings = json.load(fh)
        else:
            source = fetch(name, entry, args.cache)
            work = tempfile.mkdtemp(prefix="review-bench-")
            try:
                folder = os.path.join(work, name)
                shutil.copytree(source, folder)
                findings = tool_findings(folder)
            finally:
                shutil.rmtree(work, ignore_errors=True)
        results[name] = score(entry["key"], findings)
    if args.record:
        with open(SCORES, "w", encoding="utf-8") as fh:
            json.dump({"about": "The built-in review's scores on review-bench.json (scripts/review-bench.py --all --record): the numbers to beat.", "scores": results}, fh, indent=1)
            fh.write("\n")
    if args.json:
        print(json.dumps(results, indent=1))
    else:
        for name, r in results.items():
            print(f"{name}: {r['score']}  found {r['found']} of {r['of']} known mistakes ({r['critical_found']} of {r['critical_of']} critical), "
                  f"{r['critical_unconfirmed']} critical findings not in the key, {r['without_evidence']} findings without evidence")
            if r["missed"]:
                print("  missed: " + ", ".join(r["missed"]))
            if r["underrated"]:
                print("  found but not called critical: " + ", ".join(r["underrated"]))
            for u in r["unconfirmed"]:
                print("  not in the key: " + u)
    return 0


if __name__ == "__main__":
    sys.exit(main())
