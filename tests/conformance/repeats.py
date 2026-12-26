#!/usr/bin/env python3
"""The repeat runs of the failed tests of one suite arm (#4732, epic #4733, TM-RP1226 N7, N8, N9, N12). The box calls it from box-job.sh.

  select  reads the first report, writes the plan (one entry for each failed name) and the filter file for Playwright
  count   reads the report of the repeat run and writes repeats-<arm>.json

The report is untrusted text. A test title never leaves this program as a command, an option or a filter: a filter is the file path and the
line NUMBER of the test, each checked by rule. Names are the escaped form of round/failures.py. The output of this program holds counts and
fixed words only.

The counted run has recording off and 0 retries. A name has a count only with exactly RUNS first tries in that run, under exactly that name.
Anything else is "not repeated", with a word of REASONS. COLLECT decides which names need a count: this file is not a verdict.

repeats-<arm>.json:
  {"schema": 1, "arm": "wp", "recording": "off", "evidence": "ran"|"not-run", "unreadable": <failed tests with no writable name>,
   "names": [{"name": <escaped name>, "runs": 0..5, "passed": 0..runs, "reason": <word of REASONS>}]}
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "round"))
import failures as F  # noqa: E402  (the one reader of failed names; it puts tests/ci on the path for the name rule)

RUNS = 5                  # repeats of each selected name (TM-RP1226 SM-22)
MAX_NAMES = 20            # selected names of one arm, in sorted order
MAX_REPEAT_REPORT = 32 * 1024 * 1024
MAX_BASELINE = 1024 * 1024
SCHEMA = 1
REASONS = ("ok", "over-name-cap", "no-location", "hint", "short", "ambiguous", "bad-recording", "no-report")
EVIDENCE = ("ran", "not-run")
TIER_OF = {"approach-a": "p-approach-a", "paid-dosql": "p-paid-dosql", "a": "w-kind-a", "b-dosql": "w-b-dosql"}   # box SITE_KIND -> the tier word of the baseline
_PATH = re.compile(r"[A-Za-z0-9._/][A-Za-z0-9._/-]{0,199}", re.ASCII)   # the first character is not "-": a filter is never an option


class Refused(Exception):
    pass


def _load(path, limit):
    with open(path, "rb") as f:
        data = f.read(limit + 1)
    if len(data) > limit:
        raise Refused()
    return data


def _report(data):
    """The report as a dict with a list of suites, or None."""
    try:
        rep = json.loads(data.decode("utf-8"))
    except (ValueError, RecursionError, MemoryError):
        return None
    return rep if isinstance(rep, dict) and isinstance(rep.get("suites"), list) else None


def _specs(rep):
    """(escaped name, spec) for each spec with a writable name, in the depth and node bounds of failures.py."""
    nodes = 0
    stack = [(s, (), 1) for s in reversed(rep["suites"])]
    while stack:
        s, chain, depth = stack.pop()
        nodes += 1
        if nodes > F.MAX_NODES or depth > F.MAX_DEPTH or not isinstance(s, dict) or not isinstance(s.get("title"), str):
            raise Refused()
        here = chain + (s["title"],)
        specs, subs = s.get("specs", []), s.get("suites", [])
        if not isinstance(specs, list) or not isinstance(subs, list):
            raise Refused()
        for sp in specs:
            nodes += 1
            if nodes > F.MAX_NODES or not isinstance(sp, dict) or not isinstance(sp.get("tests"), list):
                raise Refused()
            name = F._spec_name(sp.get("file"), here, sp.get("title"))
            if name is not None and F.FR.valid_name(name):
                yield name, sp
        stack.extend((x, here, depth + 1) for x in reversed(subs))


def _location(spec):
    """"file:line" of one spec, or None."""
    path, line = spec.get("file"), spec.get("line")
    if not isinstance(path, str) or _PATH.fullmatch(path) is None or ".." in path.split("/"):
        return None
    if type(line) is not int or not 0 < line < 1000000:
        return None
    return "%s:%d" % (path, line)


def _hint(path, arm, tier):
    """The names the baseline file of the box tree says need no repeats (known, by design) on this site kind. A hint only: any doubt is no hint."""
    try:
        base = json.loads(_load(path, MAX_BASELINE).decode("utf-8"))
        return {e["name"] for e in base["suites"][arm] if e["class"] in ("known", "by-design") and tier in e["kinds"]}
    except (Refused, OSError, ValueError, KeyError, TypeError, RecursionError, MemoryError):
        return set()


def select(report_path, arm, tier, baseline_path):
    data = _load(report_path, F.MAX_REPORT)
    first = F.read_report(data)
    rep = _report(data)
    if first["state"] != F.FR.READ or rep is None:
        raise Refused()
    skip = _hint(baseline_path, arm, tier) if baseline_path else set()
    where = {}
    for name, sp in _specs(rep):
        loc = _location(sp)
        if loc is not None:
            where.setdefault(name, set()).add(loc)
    names, filters, taken = [], set(), 0
    for name in first["names"]:   # sorted
        if name in skip:
            reason = "hint"
        elif taken >= MAX_NAMES:
            reason = "over-name-cap"
        elif name not in where:
            reason = "no-location"
        else:
            reason = ""
            taken += 1
            filters |= where[name]
        names.append({"name": name, "reason": reason})
    return {"names": names, "unreadable": first["unreadable"]}, sorted(filters)


def _tally(tests):
    """(runs, passed) over the tests of one name: only the first try of each counts. A skipped, interrupted or not started test is no run."""
    runs = passed = 0
    for t in tests:
        res = t.get("results") if isinstance(t, dict) else None
        first = res[0].get("status") if isinstance(res, list) and res and isinstance(res[0], dict) else None
        if first in ("passed", "failed", "timedOut"):
            runs += 1
            passed += first == "passed" and t.get("status") == "expected"
    return runs, passed


def count(plan, report_path, arm, evidence):
    wanted = [e["name"] for e in plan["names"] if e["reason"] == ""]
    found, blocked = {n: [] for n in wanted}, "no-report"
    try:
        rep = _report(_load(report_path, MAX_REPEAT_REPORT))
        if rep is not None:
            meta = rep.get("config", {}).get("metadata", {})
            if meta.get("pfRecording") != "off":
                blocked = "bad-recording"
            else:
                for name, sp in _specs(rep):
                    if name in found:
                        found[name].extend(sp["tests"])
                blocked = None
    except (Refused, OSError, AttributeError):
        pass
    out = []
    for e in plan["names"]:
        name, reason, runs, passed = e["name"], e["reason"], 0, 0
        if reason == "":
            if blocked:
                reason = blocked
            elif len(found[name]) > RUNS:
                reason = "ambiguous"   # the same name in two places: no count belongs to it
            else:
                runs, passed = _tally(found[name])
                reason = "ok" if runs == RUNS else "short"
        out.append({"name": name, "runs": runs, "passed": passed, "reason": reason})
    return {"schema": SCHEMA, "arm": arm, "recording": "off", "evidence": evidence, "unreadable": plan["unreadable"], "names": out}


def _write(path, text):
    with open(path, "w", encoding="ascii") as f:
        f.write(text)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="repeats")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("select")
    s.add_argument("--report", required=True)
    s.add_argument("--arm", required=True, choices=F.SUITE_ARMS)
    s.add_argument("--tier", required=True, choices=tuple(TIER_OF.values()))
    s.add_argument("--baseline")
    s.add_argument("--plan", required=True)
    s.add_argument("--filters", required=True)
    c = sub.add_parser("count")
    c.add_argument("--plan", required=True)
    c.add_argument("--report", required=True)
    c.add_argument("--arm", required=True, choices=F.SUITE_ARMS)
    c.add_argument("--evidence", required=True, choices=EVIDENCE)
    c.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    try:
        if a.cmd == "select":
            plan, filters = select(a.report, a.arm, a.tier, a.baseline)
            _write(a.plan, json.dumps(plan))
            _write(a.filters, "".join(f + "\n" for f in filters))
            chosen = sum(e["reason"] == "" for e in plan["names"])
            print("selected %d, not selected %d, unreadable %d" % (chosen, len(plan["names"]) - chosen, plan["unreadable"]))
        else:
            plan = json.loads(_load(a.plan, F.MAX_REPORT).decode("ascii"))
            doc = count(plan, a.report, a.arm, a.evidence)
            _write(a.out, json.dumps(doc, sort_keys=True) + "\n")
            print("counted %d of %d names" % (sum(e["reason"] == "ok" for e in doc["names"]), len(doc["names"])))
    except (Refused, OSError, ValueError, KeyError, TypeError, RecursionError, MemoryError):
        print("repeats: refused", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
