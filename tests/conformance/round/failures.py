#!/usr/bin/env python3
"""The failing test names of a conformance round: the one reader of what a box says about them (#3215, part of #3169).

A box ships one Playwright report per suite arm (`report-wp.json`, `report-wc.json`, `report-wc-api.json`), redacted and scanned like every other output. COLLECT used to read
only the counts, and teardown removed the rest, so no round could say which tests failed. This module reads the reports of a RELEASED box and keeps the names of the failed
and timed-out specs, as a verdict next to the suite verdict. It never changes `end` or `code` of the suite verdict; a report that cannot be read is its own state.

Trust: the report is attacker-shaped text. A name is kept ESCAPED (failure_rows.encode_name): every character outside a small safe set becomes \\xNN, \\uNNNN or \\UNNNNNNNN, so the name is reversible and carries no raw
`@`, `#`, backtick, `::`, newline or non-ASCII byte. A failing test is counted as `unreadable` only when its name is over the cap, a part is not a string, or it repeats a written name. The JSON is read from at most MAX_REPORT bytes, walked with an explicit stack (no recursion) with a depth cap and a node cap;
anything that is not the report shape is PARSE for the arm. A deadline or a held scan reads NOTHING from the box (the same precedence as the suite end, TM-CA1216 MUST 18, 27).
Stdlib only; runs under `python3 -I`.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "ci"))
import failure_rows as FR  # noqa: E402

# Sized from MEASURED reports (#3218), the committed real ones in docs/results-raw: `stock-wc` is 417,948 bytes with 5 failing tests and `kinda-wc` is 648,579 bytes with 45, so a wc
# report is about 389,118 bytes of base plus 5,766 bytes per failing test. At MAX_NAMES (400) failing tests that is 389,118 + 400 * 5,766 = 2,695,518 bytes, over the old 2 MiB (2,097,152),
# which read PARSE and so made FAILURES_INCOMPLETE and no PR for a round that failed the most. 4 MiB (4,194,304) holds the base plus 660 failing tests, 1.65 times MAX_NAMES, so a round
# that fails past the name cap still reads (the names over the cap are counted `unreadable`). Parse cost is linear in the size and the walk is iterative with a node cap: measured 0.21 s
# at 2 MiB, so about 0.5 s at 4 MiB (a test at the 400-failure size bounds it). Memory: one report in RAM at a time per arm, 3 arms per box.
MAX_REPORT = 4 * 1024 * 1024
MAX_DEPTH = 16
MAX_NODES = 100000
SUITE_ARMS = FR.ARMS
MEMBERS = tuple("report-%s.json" % a for a in SUITE_ARMS)


def member(arm):
    return "report-%s.json" % arm


def not_read(state, arms):
    return {a: {"state": state, "names": [], "unreadable": 0} for a in arms}


def _spec_name(file, chain, title):
    """The ESCAPED name: file > suite titles > spec title. The top suite of a Playwright report is the file: its title is not repeated. Every part is escaped on its own and
    the parts are joined with the fixed ` > `. None when any part is not a string."""
    parts = list(chain)
    if parts and parts[0] == file:
        parts = parts[1:]
    parts = [file] + parts + [title]
    if not all(isinstance(p, str) for p in parts):
        return None
    return " > ".join(FR.encode_name(p) for p in parts)


def read_report(data):
    """data: the bytes of one report. Returns {"state", "names", "unreadable"}: READ with the sorted names of the failed and timed-out specs, or PARSE.
    Every test the report calls `unexpected` (failed, timed out, interrupted) is counted once: as a written name, or under `unreadable`, so len(names) + unreadable is the unexpected count (#3215)."""
    bad = {"state": "PARSE", "names": [], "unreadable": 0}
    if not isinstance(data, (bytes, bytearray)) or len(data) > MAX_REPORT or len(data) == 0:
        return bad
    try:
        rep = json.loads(bytes(data).decode("utf-8"))
    except (ValueError, RecursionError, MemoryError):
        return bad
    if not isinstance(rep, dict) or not isinstance(rep.get("suites"), list) or not isinstance(rep.get("stats"), dict):
        return bad   # not the Playwright report shape: an empty or foreign JSON must never read as "no test failed"
    names, unreadable, nodes = set(), 0, 0
    stack = [(s, (), 1) for s in reversed(rep["suites"])]
    while stack:
        s, chain, depth = stack.pop()
        nodes += 1
        if nodes > MAX_NODES or depth > MAX_DEPTH or not isinstance(s, dict):
            return bad
        title = s.get("title")
        specs, subs = s.get("specs", []), s.get("suites", [])
        if not isinstance(title, str) or not isinstance(specs, list) or not isinstance(subs, list):
            return bad
        here = chain + (title,)
        for sp in specs:
            nodes += 1
            if nodes > MAX_NODES or not isinstance(sp, dict) or not isinstance(sp.get("tests"), list):
                return bad
            k = sum(1 for t in sp["tests"] if isinstance(t, dict) and t.get("status") == "unexpected")
            if k == 0:
                continue   # passed, skipped or flaky: not a failure
            f, st = sp.get("file"), sp.get("title")
            n = _spec_name(f, here, st)
            if n is not None and FR.valid_name(n) and n not in names:
                names.add(n)
                unreadable += k - 1   # `unreadable` counts the failing TESTS whose name is not written, so names plus unreadable is the unexpected count of the report
            else:
                unreadable += k       # a name over the cap, a part that is not a string, or one already written (the same spec in two projects)
        for x in reversed(subs):
            stack.append((x, here, depth + 1))
    out = sorted(names)
    if len(out) > FR.MAX_NAMES:
        unreadable += len(out) - FR.MAX_NAMES   # over the cap: counted, not written
        out = out[:FR.MAX_NAMES]
    return {"state": FR.READ, "names": out, "unreadable": min(unreadable, 9999)}


def read_box(files, arms):
    """files: the released members of the box. `arms`: the suite arms the job carried. One section per arm. A missing report is NO_REPORT; an oversize or repeated one is PARSE."""
    files = files or {}
    out = {}
    for a in arms:
        if files.get(member(a) + ".bad"):
            out[a] = {"state": "PARSE", "names": [], "unreadable": 0}
        elif files.get(member(a)) is None:
            out[a] = {"state": "NO_REPORT", "names": [], "unreadable": 0}
        else:
            out[a] = read_report(files[member(a)])
    return out


def box_verdict(arms, deadline=False, scan="release", files=None):
    """What the box told, by the same order of precedence as the suite end: a deadline or a held scan reads NOTHING from the box."""
    arms = [a for a in SUITE_ARMS if a in arms]
    if deadline:
        return not_read("DEADLINE", arms)
    if scan != "release":
        return not_read("SCAN_HOLD", arms)
    return read_box(files, arms)


def verdict_ok(v):
    """A stored verdict (collect state) is well formed: arms of the closed list, each section valid. The order of the keys is not checked: the signed state sorts its keys (the file form puts the sections in its own order)."""
    if not isinstance(v, dict) or not v or not set(v) <= set(SUITE_ARMS):
        return False
    return all(FR._section_ok(v[a]) for a in v)


def box_sections(end, arms):
    """The sections of one box for the run file, from its stored end. An end with no failures verdict (a state written before this) is NO_REPORT, never a copy from elsewhere."""
    v = end.get("failures") if isinstance(end, dict) else None
    if v is not None and verdict_ok(v):
        return {a: v[a] for a in arms if a in v} | {a: {"state": "NO_REPORT", "names": [], "unreadable": 0} for a in arms if a not in v}
    code = (end or {}).get("code") if isinstance(end, dict) else None
    return not_read({"DEADLINE": "DEADLINE", "SCAN_HIT": "SCAN_HOLD"}.get(code, "NO_REPORT"), arms)


def counts(v):
    """The part of a verdict the signed collect state keeps: state, how many names and how many unreadable, per arm. The names themselves live in the box's own signed object (cstate.seal_failures), never in the 64 KiB state (#3215, ernst F1)."""
    return {a: {"state": s["state"], "named": len(s["names"]), "unreadable": s["unreadable"]} for a, s in v.items()}


def counts_ok(c):
    """A stored counts record is well formed: arms of the closed list, a closed state, small integers, nothing else; a state other than READ holds no count."""
    if not isinstance(c, dict) or not c or not set(c) <= set(SUITE_ARMS):
        return False
    for s in c.values():
        if not isinstance(s, dict) or set(s) != {"state", "named", "unreadable"} or s["state"] not in FR.STATES:
            return False
        n, u = s["named"], s["unreadable"]
        if type(n) is not int or type(u) is not int or not 0 <= n <= FR.MAX_NAMES or not 0 <= u <= 9999 or (s["state"] != FR.READ and (n or u)):
            return False
    return True
