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
# The skipped tests of a section (#4759): an optional key "skipped", only when the report has one. `explained`: no skip or fixme annotation, and a failed test in the same file and
# suite (what a serial group leaves behind). `alone`: every other one. Failures and skips share the MAX_NAMES of a section, so the signed object keeps its size cap.
DECLARED = ("skip", "fixme")
SKIP_LISTS = ("explained", "alone")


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


def group_text(name):
    """The file and suite that an escaped name reads as. `>` is a safe character, so a title with ` > ` in it can make two suites read alike."""
    return name.rsplit(" > ", 1)[0]


def _declared(test):
    """A test that says itself that it is skipped. A shape that cannot be read counts as declared: no failure explains it."""
    notes = test.get("annotations", [])
    return not isinstance(notes, list) or any(not isinstance(n, dict) or n.get("type") in DECLARED for n in notes)


def _skips(found, failed, readers, room):
    """found: (name or None, group, the skipped tests) of each spec that has one. failed: the groups with a failed test. readers: the groups whose failed names read as each group text. room: the names the section can still hold."""
    seen, got, unreadable = set(), {"explained": [], "alone": []}, 0
    for n, group, tests in found:
        if n is None or not FR.valid_name(n) or n in seen:
            unreadable += len(tests)
            continue
        seen.add(n)
        unreadable += len(tests) - 1
        # verdict.py compares groups by name text, and only `group` here keeps two suites that read alike apart (#5004): when a failed name of another group reads as this one, a blocking name there cannot be told from one here
        alone = group not in failed or bool(readers.get(group_text(n), set()) - {group}) or any(_declared(t) for t in tests)
        got["alone" if alone else "explained"].append(n)
    for k in ("alone", "explained"):   # over the cap: counted, not written; the unexplained names are kept first
        names = sorted(got[k])
        got[k], room = names[:room], room - len(names[:room])
        unreadable += len(names) - len(got[k])
    return dict(got, unreadable=min(unreadable, 9999))


def read_report(data):
    """data: the bytes of one report. Returns {"state", "names", "unreadable"}: READ with the sorted names of the failed and timed-out specs, or PARSE. With a skipped test also "skipped" (#4759).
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
    failed, readers, skipped = set(), {}, []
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
            left = [t for t in sp["tests"] if isinstance(t, dict) and t.get("status") == "skipped"]
            f, st = sp.get("file"), sp.get("title")
            group = (f if isinstance(f, str) else None, here)
            if left:
                skipped.append((_spec_name(f, here, st), group, left))
            if k == 0:
                continue   # passed, skipped or flaky: not a failure
            failed.add(group)
            n = _spec_name(f, here, st)
            if n is not None and FR.valid_name(n):
                readers.setdefault(group_text(n), set()).add(group)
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
    sec = {"state": FR.READ, "names": out, "unreadable": min(unreadable, 9999)}
    if skipped:
        sec["skipped"] = _skips(skipped, failed, readers, FR.MAX_NAMES - len(out))
    return sec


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
    return all(_section_ok(v[a]) for a in v)


def _section_ok(sec):
    """A section of failure_rows, with or without the skipped tests."""
    if not isinstance(sec, dict) or "skipped" not in sec:
        return FR._section_ok(sec)
    rest = {k: x for k, x in sec.items() if k != "skipped"}
    s = sec["skipped"]
    if not FR._section_ok(rest) or rest["state"] != FR.READ or not isinstance(s, dict) or set(s) != set(SKIP_LISTS) | {"unreadable"}:
        return False
    if type(s["unreadable"]) is not int or not 0 <= s["unreadable"] <= 9999:
        return False
    if any(not isinstance(s[k], list) or any(not FR.valid_name(n) for n in s[k]) or s[k] != sorted(set(s[k])) for k in SKIP_LISTS):
        return False
    both = s["explained"] + s["alone"]
    return len(set(both)) == len(both) and len(rest["names"]) + len(both) <= FR.MAX_NAMES


def has_names(sec):
    """A section whose names are in the box's signed object, not in the state."""
    s = sec.get("skipped")
    return bool(sec["names"]) or bool(s and (s["explained"] or s["alone"]))


def restored(count):
    """The section of a count with no name."""
    sec = {"state": count["state"], "names": [], "unreadable": count["unreadable"]}
    if "skipped" in count:
        sec["skipped"] = {"explained": [], "alone": [], "unreadable": count["skipped"][2]}
    return sec


def none_named(count):
    return count["named"] == 0 and not any(count.get("skipped", [0, 0])[:2])


def box_sections(end, arms):
    """The sections of one box for the run file, from its stored end. An end with no failures verdict (a state written before this) is NO_REPORT, never a copy from elsewhere."""
    v = end.get("failures") if isinstance(end, dict) else None
    if v is not None and verdict_ok(v):
        return {a: v[a] for a in arms if a in v} | {a: {"state": "NO_REPORT", "names": [], "unreadable": 0} for a in arms if a not in v}
    code = (end or {}).get("code") if isinstance(end, dict) else None
    return not_read({"DEADLINE": "DEADLINE", "SCAN_HIT": "SCAN_HOLD"}.get(code, "NO_REPORT"), arms)


def counts(v):
    """The part of a verdict the signed collect state keeps: state, how many names and how many unreadable, per arm. The names themselves live in the box's own signed object (cstate.seal_failures), never in the 64 KiB state (#3215, ernst F1)."""
    out = {}
    for a, s in v.items():
        out[a] = {"state": s["state"], "named": len(s["names"]), "unreadable": s["unreadable"]}
        if "skipped" in s:
            k = s["skipped"]
            out[a]["skipped"] = [len(k["explained"]), len(k["alone"]), k["unreadable"]]
    return out


def counts_ok(c):
    """A stored counts record is well formed: arms of the closed list, a closed state, small integers, nothing else; a state other than READ holds no count."""
    if not isinstance(c, dict) or not c or not set(c) <= set(SUITE_ARMS):
        return False
    for s in c.values():
        if not isinstance(s, dict) or set(s) - {"skipped"} != {"state", "named", "unreadable"} or s["state"] not in FR.STATES:
            return False
        if "skipped" in s:
            k = s["skipped"]
            if s["state"] != FR.READ or not isinstance(k, list) or len(k) != 3 or any(type(x) is not int or not 0 <= x <= 9999 for x in k):
                return False
            if type(s["named"]) is not int or s["named"] + k[0] + k[1] > FR.MAX_NAMES:
                return False
        n, u = s["named"], s["unreadable"]
        if type(n) is not int or type(u) is not int or not 0 <= n <= FR.MAX_NAMES or not 0 <= u <= 9999 or (s["state"] != FR.READ and (n or u)):
            return False
    return True
