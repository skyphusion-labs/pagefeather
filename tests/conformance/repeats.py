#!/usr/bin/env python3
"""The repeat runs of the failed tests of one suite arm (#4732, epic #4733, TM-RP1226 N7, N8, N9, N12). The box calls it from box-job.sh.

  select  reads the first report, writes the plan (one entry for each failed name) and the filter file for Playwright
  count   reads the reports of the counted run, one for each selected name, and writes repeats-<arm>.json
  mask    in finalize, before redact.py: writes each name of repeats-<arm>.json as it reads in the first report after the masks, then masks its plain form

The report is untrusted text. A test title never leaves this program as a command, an option or a filter: a filter is the file path and the
line NUMBER of the test, each checked by rule. Names are the escaped form of round/failures.py. The output of this program holds counts and
fixed words only.

The counted run has recording off and 0 retries. It is one Playwright command for each selected name, in sorted order, each with its own time
limit, all inside one total (vps-run.sh). The folder of that run holds name-<i>.started, name-<i>.json and name-<i>.rc for the i-th selected
name of the plan. A name has a count only with exactly RUNS first tries in its own report, under exactly that name.
Anything else is "not repeated", with a word of REASONS. A name whose command was ended at a time limit reads "short"; a name whose command
never started reads "not-started". COLLECT decides which names need a count: this file is not a verdict.

A name is escaped, so redact.py over the text of the file does not find a value that has an escaped character. `mask` runs the two masks of redact.py (the known values,
then the patterns) over the whole first report in memory and takes each name from that masked report. When the report cannot be read before or after the masks, it masks
each title as one text. So a name here is also the name COLLECT reads from the redacted report, except where the mask of the plain name or the later pass of redact.py over
this file masks more (the limits in docs/engineering/conformance.md).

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
sys.path.insert(0, HERE)
import redact as RD  # noqa: E402  (the masks of the report; `mask` runs the same ones)

RUNS = 5                  # repeats of each selected name (TM-RP1226 SM-22)
MAX_NAMES = 20            # selected names of one arm, in sorted order
MAX_REPEAT_REPORT = 32 * 1024 * 1024
MAX_BASELINE = 1024 * 1024
SCHEMA = 1
REASONS = ("ok", "over-name-cap", "no-location", "hint", "short", "ambiguous", "bad-recording", "no-report", "not-started")
_CUT_RC = ("124", "130", "137")   # the exit of a command that a time limit ended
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


def _specs(rep, every=False):
    """(escaped name, spec, suite titles) for each spec with a writable name (every=True: each spec; the name can be unwritable or None), in the depth and node bounds of failures.py."""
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
            if every or (name is not None and F.FR.valid_name(name)):
                yield name, sp, here
        stack.extend((x, here, depth + 1) for x in reversed(subs))


def _location(spec):
    """"file:line" of one spec, or None."""
    path, line = spec.get("file"), spec.get("line")
    if not isinstance(path, str) or _PATH.fullmatch(path) is None or ".." in path.split("/"):
        return None
    if type(line) is not int or not 0 < line < 1000000:
        return None
    return "%s:%d" % (path, line)


def _units(text):
    """Text as a JavaScript pattern with no character of the text in it: each UTF-16 unit as a backslash, u and four hex digits."""
    b = text.encode("utf-16-be", "surrogatepass")
    return "".join("\\u%04x" % int.from_bytes(b[i:i + 2], "big") for i in range(0, len(b), 2))


def _grep(spec, chain):
    """The anchored pattern of one spec over the title Playwright greps: project, file, suites, title, with tags between them."""
    path, title = spec.get("file"), spec.get("title")
    parts = list(chain[1:] if chain and chain[0] == path else chain)
    parts = [path] + [p for p in parts if p] + [title]   # a suite with no title is not in the grepped title
    tags = r"(?:\u0020@\S+)*"
    return r"\u0020" + (tags + r"\u0020").join(_units(p) for p in parts) + tags + "$"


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
    where, specs = {}, {}
    for name, sp, chain in _specs(rep):
        specs[name] = specs.get(name, 0) + 1
        where[name] = _location(sp), _grep(sp, chain)
    names, filters, greps = [], [], []
    for name in first["names"]:   # sorted
        if name in skip:
            reason = "hint"
        elif specs.get(name, 0) > 1:
            reason = "ambiguous"   # two tests with one name: no run of one of them belongs to the name
        elif len(filters) >= MAX_NAMES:
            reason = "over-name-cap"
        elif where.get(name, (None, None))[0] is None:
            reason = "no-location"
        else:
            reason = ""
            filters.append(where[name][0])   # line i is the i-th selected name
            greps.append(where[name][1])
        names.append({"name": name, "reason": reason})
    return {"names": names, "unreadable": first["unreadable"]}, filters, greps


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


def _rc(path):
    """The exit word of one command, or None when the command did not end by itself."""
    try:
        return _load(path, 16).decode("ascii").strip()
    except (Refused, OSError, ValueError):
        return None


def _one(base, name):
    """(runs, passed, reason) of one selected name from the files of its own command."""
    if not os.path.exists(base + ".started"):
        return 0, 0, "not-started"
    lost = "short" if _rc(base + ".rc") in (None,) + _CUT_RC else "no-report"
    try:
        rep = _report(_load(base + ".json", MAX_REPEAT_REPORT))
        if rep is None:
            return 0, 0, lost
        if rep.get("config", {}).get("metadata", {}).get("pfRecording") != "off":
            return 0, 0, "bad-recording"
        tests = [t for _spec, t in _tests(rep, name)]
    except (Refused, OSError, AttributeError):
        return 0, 0, lost
    if len(tests) > RUNS:
        return 0, 0, "ambiguous"
    runs, passed = _tally(tests)
    return runs, passed, "ok" if runs == RUNS else "short"


def _tests(rep, name):
    """(spec, test) for each test of one name in a report, in report order."""
    return [(sp, t) for found, sp, _ in _specs(rep) if found == name for t in sp["tests"]]


def failed_tries(plan_path, reports, late=None):
    """(escaped name, spec file, [(run, first result)]) for each selected name of the counted run, with its failed first tries (#4807). `run` is the place of the try
    among the repeats of the name, from 1. A name with no readable report with recording off, or with more than RUNS tries, is left out. When `late()` is true before the
    report of a name, the walk ends and that report is not read."""
    i = 0
    for e in json.loads(_load(plan_path, F.MAX_REPORT).decode("ascii"))["names"]:
        if e["reason"] != "":
            continue
        i += 1
        if late is not None and late():
            return
        try:
            rep = _report(_load(os.path.join(reports, "name-%d.json" % i), MAX_REPEAT_REPORT))
            if rep is None or rep.get("config", {}).get("metadata", {}).get("pfRecording") != "off":
                continue
            found = _tests(rep, e["name"])
        except (Refused, OSError, AttributeError):
            continue
        if not found or len(found) > RUNS:
            continue
        tries = []
        for run, (_spec, t) in enumerate(found, 1):
            res = t.get("results") if isinstance(t, dict) else None
            if isinstance(res, list) and res and isinstance(res[0], dict) and res[0].get("status") in ("failed", "timedOut"):
                tries.append((run, res[0]))
        yield e["name"], found[0][0].get("file"), tries


def count(plan, reports, arm, evidence):
    out, i = [], 0
    for e in plan["names"]:
        name, reason, runs, passed = e["name"], e["reason"], 0, 0
        if reason == "":
            i += 1
            runs, passed, reason = _one(os.path.join(reports, "name-%d" % i), name)
        out.append({"name": name, "runs": runs, "passed": passed, "reason": reason})
    return {"schema": SCHEMA, "arm": arm, "recording": "off", "evidence": evidence, "unreadable": plan["unreadable"], "names": out}


def mask_title(raw, forms):
    """One raw text, masked with the known values, then the patterns of redact.py, over its JSON form. A title the mask leaves unreadable is "***".
    box-job.sh uses it too, for the failed names of the arm result note."""
    text, _ = RD.mask_values(json.dumps(raw, ensure_ascii=False), forms)
    text, _ = RD.redact_text(text)
    try:
        out = json.loads(text)
    except ValueError:
        return "***"
    return out if isinstance(out, str) else "***"


def _masked_names(report_path, forms, text=None):
    """{name of the first report: the name of the redacted report}. The two masks of redact.py run over the whole text of the report, in memory, so a mask that needs two
    lines of it is the same in both files. `text` is the masked report, when the caller has it already. Empty when the report cannot be read before or after the masks: `mask` then masks each name as one text."""
    try:
        data = _load(report_path, F.MAX_REPORT)
        if text is None:
            text, _ = RD.mask_values(data.decode("utf-8", "surrogateescape"), forms)
            text, _ = RD.redact_text(text)
        before, after = _report(data), _report(text.encode("utf-8", "surrogateescape"))
        if before is None or after is None:
            return {}
        a, b = list(_specs(before, every=True)), list(_specs(after, every=True))
    except (Refused, OSError, UnicodeError):
        return {}
    return {x[0]: y[0] for x, y in zip(a, b) if x[0] is not None} if len(a) == len(b) else {}


def _mask_plain(name, forms):
    """One escaped name, masked again in its plain form. scan.py reads each name of the count file in this form (#4770), and a mask over JSON text can stop
    at a JSON escape that the plain text does not have."""
    text, _ = RD.mask_values(F.FR.decode_name(name), forms)
    return F.FR.encode_name(" > ".join(RD.redact_text(part)[0] for part in text.split(" > ")))


def mask(doc, masked, forms):
    """The count file with each name masked before the escape. As in the report: a name over the cap after its mask is not written and counts as unreadable, and so does
    a name that is written already. The one entry of such a name gets no count, because its count is of one of two tests."""
    names, written, unreadable = [], {}, doc["unreadable"]
    for e in doc["names"]:
        name = masked[e["name"]] if e["name"] in masked else F.FR.encode_name(mask_title(F.FR.decode_name(e["name"]), forms))
        if name is not None and F.FR.valid_name(name):
            name = _mask_plain(name, forms)
        if name is None or not F.FR.valid_name(name):
            unreadable += 1
        elif name in written:
            unreadable += 1
            written[name].update(runs=0, passed=0, reason="ambiguous")
        else:
            written[name] = dict(e, name=name)
            names.append(written[name])
    return dict(doc, names=names, unreadable=min(unreadable, 9999))


def _write(path, text):
    with open(path, "w", encoding="ascii") as f:
        f.write(text)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="repeats")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("select")
    s.add_argument("--report", required=True)
    s.add_argument("--arm", required=True, choices=F.SUITE_ARMS)
    s.add_argument("--tier", required=True, choices=tuple(TIER_OF.values()) + ("none",))   # none: a box with no tier word, so no hint
    s.add_argument("--baseline")
    s.add_argument("--plan", required=True)
    s.add_argument("--filters", required=True)
    s.add_argument("--greps", required=True)
    c = sub.add_parser("count")
    c.add_argument("--plan", required=True)
    c.add_argument("--reports", required=True)
    c.add_argument("--arm", required=True, choices=F.SUITE_ARMS)
    c.add_argument("--evidence", required=True, choices=EVIDENCE)
    c.add_argument("--out", required=True)
    m = sub.add_parser("mask")
    m.add_argument("--values-file", required=True)
    m.add_argument("--counts", required=True)
    m.add_argument("--report", required=True)
    a = ap.parse_args(argv)
    try:
        if a.cmd == "select":
            plan, filters, greps = select(a.report, a.arm, a.tier, a.baseline)
            _write(a.plan, json.dumps(plan))
            _write(a.filters, "".join(f + "\n" for f in filters))
            _write(a.greps, "".join(g + "\n" for g in greps))
            chosen = sum(e["reason"] == "" for e in plan["names"])
            print("selected %d, not selected %d, unreadable %d" % (chosen, len(plan["names"]) - chosen, plan["unreadable"]))
        elif a.cmd == "mask":
            forms = RD.all_forms(RD.load_values(a.values_file))
            doc = mask(json.loads(_load(a.counts, F.MAX_REPORT).decode("ascii")), _masked_names(a.report, forms), forms)
            _write(a.counts, json.dumps(doc, sort_keys=True, indent=1) + "\n")   # one entry on each line: redact.py reads the file next, and its patterns work line by line
            print("masked %d names" % len(doc["names"]))
        else:
            plan = json.loads(_load(a.plan, F.MAX_REPORT).decode("ascii"))
            doc = count(plan, a.reports, a.arm, a.evidence)
            _write(a.out, json.dumps(doc, sort_keys=True) + "\n")
            why = [e["reason"] for e in doc["names"]]
            print("counted %d of %d names, short %d, not started %d" % (why.count("ok"), len(why), why.count("short"), why.count("not-started")))
    except (Refused, OSError, ValueError, KeyError, TypeError, RecursionError, MemoryError):
        print("repeats: refused", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
