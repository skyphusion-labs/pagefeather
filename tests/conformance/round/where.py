#!/usr/bin/env python3
"""Where each job of a round ran (pagefeather#4939, epic #4733): the one reader of the box lines and the writer of docs/results/where/<tag>.md.

The box states, in conditions.txt:

    where region <code>                                                                  the region of the test box
    where probe <before|after> <cf-ray location> <cf-placement> <query count> <query ms>  one per uncached request (tests/conformance/where_probe.py)

A value that was not read is `-`. A line of another shape is not read. A value with no line that gives it reads `not measured`, never a zero.
The milliseconds per query are query ms divided by query count for each probe; p50 and p90 are the nearest rank over the probes of one job that ran MIN_QUERIES or more queries (the filter of #4932) and read more than 0 ms.
A clock that does not move during a query (SQLite in the object) reads 0 ms: that is no measurement. They come from probe requests before and after the browser suite, not from the suite's requests.
Nothing here changes a verdict, the end of a box or an exit code. Stdlib only; runs under `python3 -I`.
"""
import json
import math
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "ci"))
import latency_rows as LR  # noqa: E402

DIR = "docs/results/where"
NOT_MEASURED = "not measured"
PHASES = ("before", "after")
MAX_PROBES = 20      # lines read of one phase
MIN_QUERIES = 10     # a probe with fewer queries is not in p50 and p90
ENOUGH = 10          # with fewer probes than this, the record says so beside the count
MAX_BYTES = 16384    # of a run file of an older round
TIERS = LR.TIERS
RAY = re.compile(r"[A-Z]{3}", re.ASCII)
PLACEMENT = re.compile(r"(?:local|remote)-[A-Z]{3}", re.ASCII)
CALLS = re.compile(r"[1-9][0-9]{0,4}", re.ASCII)
MS = re.compile(r"0|[1-9][0-9]{0,5}", re.ASCII)
_REGION = re.compile(r"  where region ([a-z]{3})", re.ASCII)
_PROBE = re.compile(r"  where probe (before|after) (-|%s) (-|%s) (-|%s) (-|%s)" % (RAY.pattern, PLACEMENT.pattern, CALLS.pattern, MS.pattern), re.ASCII)
_LIST = r"%s(?:\+%s){0,4}"
_COUNT = re.compile(r"[0-9] \(fewer than 10\)|[1-9][0-9]", re.ASCII)
FIELDS = (   # key, the words of the run file, the shape of a value
    ("region", "box region", re.compile(r"[a-z]{3}", re.ASCII)),
    ("ray_before", "cf-ray location before", re.compile(_LIST % (RAY.pattern, RAY.pattern), re.ASCII)),
    ("ray_after", "cf-ray location after", re.compile(_LIST % (RAY.pattern, RAY.pattern), re.ASCII)),
    ("placement_before", "cf-placement before", re.compile(_LIST % (PLACEMENT.pattern, PLACEMENT.pattern), re.ASCII)),
    ("placement_after", "cf-placement after", re.compile(_LIST % (PLACEMENT.pattern, PLACEMENT.pattern), re.ASCII)),
    ("ms_p50", "ms per query p50", re.compile(r"[0-9]{1,6}\.[0-9]", re.ASCII)),
    ("ms_p90", "ms per query p90", re.compile(r"[0-9]{1,6}\.[0-9]", re.ASCII)),
    ("probes", "probes with 10 or more queries", _COUNT),
    ("timed", "probes in p50 and p90", _COUNT),
)


def _joined(seen):
    return "+".join(sorted(seen)[:5]) if seen else NOT_MEASURED


def _rank(sorted_values, p):
    return "%.1f" % sorted_values[math.ceil(p * len(sorted_values) / 100) - 1]


def _count(n):
    return str(n) if n >= ENOUGH else "%d (fewer than %d)" % (n, ENOUGH)


def values(conditions):
    """The values of one box from the bytes of its conditions.txt, or None when it holds no `where` line."""
    lines = [x for x in (conditions or b"").decode("utf-8", "replace").split("\n") if x.startswith("  where ")]
    if not lines:
        return None
    region = set()
    ray, placement = {p: set() for p in PHASES}, {p: set() for p in PHASES}
    read, per_query, answered, queried = {p: 0 for p in PHASES}, [], 0, 0
    for x in lines:
        m = _REGION.fullmatch(x)
        if m:
            region.add(m.group(1))
            continue
        m = _PROBE.fullmatch(x)
        if not m or read[m.group(1)] >= MAX_PROBES:
            continue
        phase, r, p, n, t = m.groups()
        read[phase] += 1
        if r != "-":
            ray[phase].add(r)
        if p != "-":
            placement[phase].add(p)
        if n != "-" and t != "-":
            answered += 1
            if int(n) >= MIN_QUERIES:
                queried += 1
                if int(t):   # 0 ms for 1 or more queries: the clock did not move, so nothing was measured
                    per_query.append(int(t) / int(n))
    per_query.sort()
    return {"region": region.pop() if len(region) == 1 else NOT_MEASURED,
            "ray_before": _joined(ray["before"]), "ray_after": _joined(ray["after"]),
            "placement_before": _joined(placement["before"]), "placement_after": _joined(placement["after"]),
            "ms_p50": _rank(per_query, 50) if per_query else NOT_MEASURED, "ms_p90": _rank(per_query, 90) if per_query else NOT_MEASURED,
            "probes": _count(queried) if answered else NOT_MEASURED, "timed": _count(len(per_query)) if answered else NOT_MEASURED}


def not_measured():
    return {k: NOT_MEASURED for k, _, _ in FIELDS}


def values_ok(v):
    return isinstance(v, dict) and set(v) == {k for k, _, _ in FIELDS} and all(isinstance(v[k], str) and (v[k] == NOT_MEASURED or rx.fullmatch(v[k]) is not None) for k, _, rx in FIELDS)


def render_file(run, pinned, before):
    """The run file. `run`: {"tag", "date", "sha", "tiers": {tier: values}}. `pinned`: the tag of the last pinned round or None; `before`: its {tier: values} (parse_file)."""
    if not (LR.TAG_RE.fullmatch(run["tag"]) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", run["date"]) and re.fullmatch(r"[0-9a-f]{40}", run["sha"])
            and run["tiers"] and set(run["tiers"]) <= set(TIERS) and all(values_ok(v) for v in run["tiers"].values())):
        raise ValueError("WHERE_BAD")
    out = ["# Where round %s ran: date %s, main %s" % (run["tag"], run["date"], run["sha"]), "",
           "p50 and p90 come from probe requests before and after the browser suite, not from the requests of the suite. The probes are uncached requests of the home page of the wp site; "
           "only a probe with 10 or more queries counts. A probe that reads 0 ms is not in p50 and p90: with SQLite in the object (b-dosql) the clock does not move during a query, and 0 ms is not a measurement, "
           "so such a site reads `not measured`. These values do not change the verdict.", "",
           "| Tier | Value | %s | %s |" % (run["tag"], pinned or "no pinned round"), "| --- | --- | --- | --- |"]
    for tier in TIERS:
        if tier not in run["tiers"]:
            continue
        old = (before or {}).get(tier) or not_measured()
        out += ["| %s | %s | %s | %s |" % (tier, words, run["tiers"][tier][k], old[k]) for k, words, _ in FIELDS]
    return "\n".join(out) + "\n"


def parse_file(text):
    """{tier: values} of a run file: the column of its own round. A cell that does not have the shape of its field reads `not measured`."""
    got = {}
    for line in text.split("\n"):
        cells = line.split(" | ")
        if len(cells) != 4 or not cells[0].startswith("| ") or cells[0][2:] not in TIERS:
            continue
        for k, words, rx in FIELDS:
            if cells[1] == words:
                v = got.setdefault(cells[0][2:], not_measured())
                if rx.fullmatch(cells[2]):
                    v[k] = cells[2]
    return got


def _read(path):
    try:
        with open(path, "rb") as f:
            return f.read(MAX_BYTES + 1)[:MAX_BYTES].decode("utf-8", "replace")
    except OSError:
        return ""


def last_pinned(root, baseline):
    """(tag, {tier: values}) of the pinned round with the newest date (the date of its latency run file), from the checkout at `root`; (None, {}) when no round is known."""
    try:
        tags = [r["tag"] for r in json.loads(baseline)["pinned_rounds"] if LR.TAG_RE.fullmatch(r["tag"])]
    except (ValueError, KeyError, TypeError):
        return None, {}
    dated = []
    for tag in tags:
        m = re.search(r"date ([0-9]{4}-[0-9]{2}-[0-9]{2}),", _read(os.path.join(root, LR.LATENCY_DIR, tag + ".md")).split("\n")[0])
        dated.append((m.group(1) if m else "", tag))
    if not dated:
        return None, {}
    tag = max(dated)[1]
    return tag, parse_file(_read(os.path.join(root, DIR, tag + ".md")))
