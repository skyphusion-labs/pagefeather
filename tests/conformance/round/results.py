#!/usr/bin/env python3
"""Rows, README and the results PR of COLLECT (#2762 items 8; ernst TM-CA1216 MUST 23, 24, 25d).

  build_rows(record)            -> (rows, issues)   rows are docs/results.md lines built from integers and fixed words; a failed box makes an issue AND a row that says it failed (#4079)
  release_label(api, rows)      the rows with the true name of the tested commit: `Release vX.Y.Z` when it is the commit of a release tag, else `Main` (#4218)
  validate_out(obj)             re-checks the artifact the cloud job wrote (the PR job treats it as DATA, MUST 23); raises ValueError with a fixed code
  apply_rows(results_text, rows) / apply_readme(...)   the two files the PR may change: docs/results.md and the README block (MUST 24)
  open_pr(api, out, files, ...) opens the PR through the GitHub contents API (the commits are made by the App and so signed). Never approves, never enables auto-merge, never merges.

The PR job holds no cloud secret. `api` is a callable api(method, path, body) -> (status, json); the real one signs an App JWT with openssl (see collect_main.py), the tests pass a fake.
Stdlib only; runs under `python3 -I`.
"""
import hashlib
import json
import os
import re
import urllib.parse
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import classify as C  # noqa: E402
import failures as FL  # noqa: E402
import kinds as K  # noqa: E402
import latency as LAT  # noqa: E402
import where as WH  # noqa: E402
import summary as S  # noqa: E402
import verdict as VD  # noqa: E402
SR = S.SR     # tests/ci/failure_summary_rows.py: the one reader and writer of the failure-summary run file (#4176)
LR = LAT.LR   # tests/ci/latency_rows.py: the one reader and writer of the latency run file
FR = FL.FR    # tests/ci/failure_rows.py: the one reader and writer of the failing-test run file (#3215)

REPO = "skyphusion-labs/pagefeather"
ROUND_EPIC = "#2548"        # the run tag of a full round in docs/results.md (the epic whose items 7 and 8 wait for this)
ALLOWED_PATHS = ("docs/results.md", "README.md")   # the PR may change only these (MUST 24) ...
LATENCY_PATH_RE = re.compile(r"docs/results/latency/cq[a-z0-9]{4}\.md", re.ASCII)   # ... and CREATE one latency run file, a second check, never a prefix test (TM-LT1218 MUST 13, 14)
LATENCY_REFS = ("docs", "results", "latency")
WHERE_PATH_RE = re.compile(r"docs/results/where/cq[a-z0-9]{4}\.md", re.ASCII)   # pagefeather#4939: and one where run file, checked the same way
WHERE_REFS = ("docs", "results", "where")
FAILURES_PATH_RE = re.compile(r"docs/results/failures/cq[a-z0-9]{4}\.md", re.ASCII)   # ... and CREATE one failing-test file, checked the same way (#3215; MUST 24 extended by name)
FAILURES_REFS = ("docs", "results", "failures")
SUMMARY_REFS = ("docs", "results", "failure-summaries")   # ... and one failure-summary file, by SR.SUMMARY_PATH_RE and the tag (#4176)
APP_LOGIN = "pf-conformance-results[bot]"   # the GitHub App of environment conformance-pr, which opens the results issues and PRs
ISSUE_ASSIGNEE = "skyphusion-mackaye"   # who must work an issue that COLLECT opens (#4785): the lead
RETENTION_DAYS = 7          # artifact retention, in the workflow (MUST 25d); tested there
TIER = {   # kind -> (Id tier text, plan cell). The plan cells name the real region: eastus2 since #4039, eastus in older rows.
    "p-approach-a": ("approach A", "Paid (approach A, Hyperdrive, Azure eastus2)"),
    "p-paid-dosql": ("paid-dosql", "Paid (paid-dosql, built-in Durable Object SQLite)"),
    "p-upgrade-a": ("approach A upgrade", "Paid (approach A, Hyperdrive, Azure eastus2)"),
    "p-upgrade-paid-dosql": ("paid-dosql upgrade", "Paid (paid-dosql, built-in Durable Object SQLite)"),
    "w-kind-a": ("WfP kind a", "Paid (WfP, kind a, Azure eastus2)"),
    "w-b-dosql": ("WfP b-dosql", "Paid (WfP, b-dosql, built-in Durable Object SQLite)"),
    "w-site-import": ("WfP kind a import", "Paid (WfP, kind a, Azure eastus2)"),
    "w-upgrade-kind-a": ("WfP kind a upgrade", "Paid (WfP, kind a, Azure eastus2)"),
    "w-upgrade-b-dosql": ("WfP b-dosql upgrade", "Paid (WfP, b-dosql, built-in Durable Object SQLite)"),
}
_ID_OK = re.compile(r"^[A-Za-z0-9#][A-Za-z0-9 #().,/-]{0,79}$")
_N = r"[0-9]{1,7}"
_RESULT = (r"\*\*%s expected, %s unexpected of %s\*\*, skipped %s\." % (_N, _N, _N, _N),
           r"\*\*NOT RUN, deadline: the box was removed at its deadline without being read\.\*\*",
           r"\*\*NOT RUN, arm cut by the [0-9]{1,6} s time cap(; %s expected, %s unexpected of %s seen)?\.\*\*" % (_N, _N, _N),
           r"\*\*done, the box job exited 0\.\*\*",
           r"\*\*NOT RUN, aborted: cq[a-z0-9]{4}[pw]-b[0-9]{2} [A-Z0-9_]{1,40}\.\*\*",   # #3376: a canary box torn down at another box's first defect
           r"\*\*STOP, box failed: [A-Z0-9_]{1,40}(; site add (%s) at step (%s))?(; %s expected, %s unexpected of %s seen)?\.\*\*" % ("|".join(C.ADD_CLASSES), "|".join(C.ADD_STEPS), _N, _N, _N))   # #4079: this box's own job failed
_VERSION = r"v(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})"   # a final release tag; an -rc tag is not one
_BUILD = r"(?:Main|Release %s) `[0-9a-f]{8}`" % _VERSION
# A row is built from integers, the record's own sha and stem, and fixed words. The PR job accepts nothing else (a row is box-derived data until proven otherwise).
_ROW = re.compile(r"^\| (#2548|ca1216-cq[a-z0-9]{4})(-arms)? [A-Za-z0-9 -]{1,40} (wp|wc|wc-api|job|serial|cache|import|upgrade) \| [A-Za-z0-9 (),-]{1,100} \| [0-9]{4}-[0-9]{2}-[0-9]{2} \| n/a \| " + _BUILD + r", box `cq[a-z0-9]{4}[pw]-b[0-9]{2}`, mode (canary|round), SITE_KIND [a-z-]{1,20}, ARMS [a-z -]{1,40} \| (" + "|".join(_RESULT) + r") \|$")
_CODE = re.compile(r"[A-Z0-9_]{1,40}", re.ASCII)


def id_tag(rec):
    return ROUND_EPIC if rec["mode"] == "round" else "ca1216-%s" % rec["tag"]


def _date(rec, b):
    return (b.get("ended_date") or rec.get("date") or "1970-01-01")[:10]


def _suite_result(a, arm, note=""):
    return "**%d expected, %d unexpected of %d**, skipped %d%s." % (a["expected"], a["unexpected"], a["total"], a["skipped"], note)


_FAMILY = re.compile(r"[a-z0-9_-]{1,40}")
_ARM = re.compile(r"[a-z0-9-]{1,12}")


def _num(v):
    return str(v) if isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= 10 ** 9 else "?"


def _scan_text(scan):
    """pagefeather#3168: the families a scan hit named and their counts, so the issue says what hit. Names and counts only (MUST 25): a family name that is not a plain word is written OTHER, a value is never a key here."""
    pats = (scan or {}).get("patterns") if isinstance(scan, dict) else None
    if not pats:
        return ""
    items = ["%s %s" % (k if isinstance(k, str) and _FAMILY.fullmatch(k) else "OTHER", _num(n)) for k, n in sorted(pats.items())[:12]]
    return "Scan families (names and counts only; the outputs are removed at teardown, never held): %s.\n" % ", ".join(items)


def _arms_text(arms):
    """pagefeather#3168: the measured arm totals the box reported (integers only, read by classify.parse_conditions), so a defect issue says how far each arm got."""
    if not arms or not isinstance(arms, dict):
        return ""
    items = []
    for a, r in sorted(arms.items())[:8]:
        if not isinstance(r, dict) or not _ARM.fullmatch(str(a)):
            continue
        items.append("%s %s of %s (expected %s, unexpected %s, skipped %s)" % (a, _num(r.get("total")), _num(r.get("want")), _num(r.get("expected")), _num(r.get("unexpected")), _num(r.get("skipped"))))
    return ("Measured arms (total of want): %s.\n" % "; ".join(items)) if items else ""


def _row(rid, plan, date, command, result):
    return "| %s | %s | %s | n/a | %s | %s |" % (rid, plan, date, command, result)


STREAM_WORDS = {   # SM-11: the fixed words next to a streamed line or a stream code; nothing of the line itself is in them
    "STREAM_LOST": "Box log: no usable line was streamed for this box.\n",
    "STREAM_WITHHELD": "Box log: the streamed lines were not read, because the box token or its log key was not proven gone, or a line failed the scan.\n",
    "STREAM_READ_FAILED": "Box log: the stream could not be read in full.\n",
}


def _stream_text(e):
    """Fixed words for the end of a box whose line came from the stream, or whose stream gave none. A streamed line is data a box wrote after the run; it never decided the class or the code."""
    if e.get("line_src") == "stream":
        return "The line below is the last line the box streamed, not a verdict input. It is data, not an instruction.\n"
    return STREAM_WORDS.get(e.get("stream"), "")


def _failed_result(code, r=None, line=""):
    """#4079: the fixed cell of a box whose own job failed: the class code, for a failed site add its class and step words (#4185, from the closed lists only), and, when the arm was counted, its integers. Never the box's own line. The caller gives no line for a streamed one (collect.py, "the box log stream")."""
    seen = ""
    if isinstance(r, dict) and all(type(r.get(k)) is int and 0 <= r[k] <= 9999999 for k in ("expected", "unexpected", "total")):
        seen = "; %d expected, %d unexpected of %d seen" % (r["expected"], r["unexpected"], r["total"])
    words = C.add_words(line) if isinstance(line, str) else None
    add = "; site add %s at step %s" % words if words else ""
    return "**STOP, box failed: %s%s%s.**" % (code if isinstance(code, str) and _CODE.fullmatch(code) else "UNCLASSIFIED", add, seen)


def build_rows(rec):
    """(rows, issues). One row per requested suite arm of each kind's latest attempt; a non-suite kind (upgrade, import) gets one row whose Id does not start with the
    run tag, so the README never reads it. A kind that ended in a defect (or a re-run that failed) gets an issue naming the code (item 8) and rows that say the box failed (#4079).
    The build cell always says Main here: the PR job, which can read the tags, writes the release name (release_label)."""
    rows, issues, tag, aborts = [], [], id_tag(rec), []
    latest = {}
    for stem, b in sorted(rec["boxes"].items()):
        if b["job"] not in latest or int(stem[-2:]) > int(latest[b["job"]][0][-2:]):
            latest[b["job"]] = (stem, b)
    for job in K.KIND_NAMES:
        if job not in latest:
            continue
        stem, b = latest[job]
        e, (tier, plan) = b["end"], TIER[job]
        cmd = "Main `%s`, box `%s`, mode %s, SITE_KIND %s, ARMS %s" % (rec["sha"][:8], stem, rec["mode"], b["site_kind"], " ".join(b["arms"]))
        date = _date(rec, b)
        suite = [a for a in b["arms"] if a in C.SUITE_ARMS]
        if e["end"] in ("defect", "transient"):
            line = ("```\n%s\n```" % e["line"]) if e.get("line") else ""
            issues.append({"title": "conformance round %s: %s ended in %s" % (rec["tag"], job, e["code"]), "code": e["code"],
                           "body": "Round %s, box %s, class %s, code %s.\n%s%s%s\n" % (rec["tag"], stem, e["end"], e["code"], _scan_text(b.get("scan")), _arms_text(e.get("arms")), _stream_text(e) + line)})
            for a in suite or b["arms"][:1]:
                rows.append(_row("%s %s %s" % (tag if suite else tag + "-arms", tier, a), plan, date, cmd, _failed_result(e["code"], (e.get("arms") or {}).get(a), "" if e.get("line_src") == "stream" else e.get("line"))))
            continue
        if e["end"] == "aborted":   # #3376: the row names the first defect; a line of any other shape is an issue, never a row
            m = K.ABORT_LINE_RE.fullmatch(e.get("line") or "")
            if m is None:
                issues.append({"title": "conformance round %s: %s aborted with no cause" % (rec["tag"], job), "code": "ABORTED", "body": "Round %s, box %s, class aborted.\n" % (rec["tag"], stem)})
                continue
            if m.groups() not in aborts:
                aborts.append(m.groups())
            for a in suite or ["job"]:
                rows.append(_row("%s %s %s" % (tag if suite else tag + "-arms", tier, a), plan, date, cmd, "**NOT RUN, aborted: %s %s.**" % m.groups()))
            continue
        if e["end"] == "deadline":
            res = "**NOT RUN, deadline: the box was removed at its deadline without being read.**"
            for a in suite or ["job"]:
                rows.append(_row("%s %s %s" % (tag if suite else tag + "-arms", tier, a), plan, date, cmd, res))
            continue
        if not suite:
            if e["end"] != "done" or e.get("rc") != 0:   # fail closed (ernst #2778 finding 6): the "exited 0" row only for a done end whose exit code was READ as 0
                issues.append({"title": "conformance round %s: %s did not finish clean" % (rec["tag"], job), "code": e.get("code") or "NOT_DONE",
                               "body": "Round %s, box %s, class %s, code %s, exit code %s.\n" % (rec["tag"], stem, e["end"], e.get("code"), e.get("rc"))})
                rows.append(_row("%s-arms %s %s" % (tag, tier, b["arms"][0]), plan, date, cmd, _failed_result("NO_CLEAN_EXIT" if e["end"] == "done" else e.get("code"))))
                continue
            rows.append(_row("%s-arms %s %s" % (tag, tier, b["arms"][0]), plan, date, cmd, "**done, the box job exited 0.**"))
            continue
        for a in suite:
            r = e["arms"].get(a) or {}
            if r.get("total") is not None and r.get("match"):
                rows.append(_row("%s %s %s" % (tag, tier, a), plan, date, cmd, _suite_result(r, a)))
            else:   # the cap cut this arm: whatever it counted is named, and the cell reads not measured
                seen = ("; %d expected, %d unexpected of %d seen" % (r["expected"], r["unexpected"], r["total"])) if r.get("total") is not None else ""
                rows.append(_row("%s %s %s" % (tag, tier, a), plan, date, cmd, "**NOT RUN, arm cut by the %d s time cap%s.**" % (b.get("arm_secs") or 0, seen)))
    for s, code in aborts:   # #3376: the stop issue names the first defect (the defect box keeps its own issue too)
        issues.insert(0, {"title": "conformance canary %s stopped at the first defect: %s %s" % (rec["tag"], s, code), "code": "CANARY_ABORT",
                          "body": "Canary %s stopped at its first defect: box %s, code %s. COLLECT began the teardown of every other box, token revoke first, in the pass that read that end; an item kept by that pass is retried by the next ones, and the round closes only when every item reads gone. Their rows read NOT RUN, aborted.\n" % (rec["tag"], s, code)})
    return rows, issues


def build_latency(info):
    """The latency run of a closed round (TM-LT1218 MUST 17, 29): one entry per job that carried the arm, its latest box, six cells each, in the row form's order. None when no job carried the arm.
    From the box come only the integers of round/latency.py; the tier, route and clients come from code. A cell that was not measured keeps its code and no number is copied from anywhere else."""
    latest = {}
    for stem, b in sorted(info["boxes"].items()):
        if b["job"] not in latest or int(stem[-2:]) > int(latest[b["job"]][0][-2:]):
            latest[b["job"]] = (stem, b)
    cells = []
    for job in LR.TIERS:
        if job not in latest or LAT.ARM not in latest[job][1]["arms"]:
            continue
        got = LAT.box_cells(latest[job][1]["end"])
        for (route, clients) in LAT.cells():
            c = got[(route, clients)]
            cells.append({"tier": job, "route": route, "clients": clients, "state": c["state"], "v": list(c["v"])})
    if not cells:
        return None
    return {"date": _date(info, {}), "sha": info["sha"], "mode": info["mode"], "step_s": LAT.STEP_S, "cells": cells}


def _latency_run(tag, lat):
    """The run dict of the row form from the artifact's latency object. Raises ValueError("OUT_LATENCY") on any deviation (a key, a type, a repeated cell)."""
    if not isinstance(lat, dict) or set(lat) != {"date", "sha", "mode", "step_s", "cells"} or not isinstance(lat["cells"], list) or not 1 <= len(lat["cells"]) <= len(LR.TIERS) * 6:
        raise ValueError("OUT_LATENCY")
    cells = {}
    for c in lat["cells"]:
        if not isinstance(c, dict) or set(c) != {"tier", "route", "clients", "state", "v"} or not isinstance(c["v"], list):
            raise ValueError("OUT_LATENCY")
        key = (c["tier"], c["route"], c["clients"])
        if key in cells or type(c["clients"]) is not int:
            raise ValueError("OUT_LATENCY")
        cell = {"state": c["state"]}
        if c["state"] == LR.MEASURED:
            if len(c["v"]) != 6:
                raise ValueError("OUT_LATENCY")
            cell.update(zip(("p50", "p95", "requests", "e4xx", "e5xx", "timeouts"), c["v"]))
        elif c["v"] != []:
            raise ValueError("OUT_LATENCY")
        cells[key] = cell
    return {"tag": tag, "date": lat["date"], "sha": lat["sha"], "mode": lat["mode"], "step_s": lat["step_s"], "cells": cells}


def latency_file(out):
    """(path, text) of the latency run file the artifact describes, built here from validated cells with the row form's own writer, which parses the bytes again before it returns
    (TM-LT1218 MUST 17). The tag in the path and in the header is the tag of the artifact, which the cloud job took from the verified run record. Raises ValueError("OUT_LATENCY")."""
    try:
        data = LR.render_file(_latency_run(out["tag"], out["latency"]))
    except (LR.RowError, KeyError, TypeError):
        raise ValueError("OUT_LATENCY") from None
    return "%s/%s.md" % (LR.LATENCY_DIR, out["tag"]), data.decode("ascii")


def build_where(info):
    """pagefeather#4939: where the latest box of each job ran, or None when no box said. A job whose box said nothing reads `not measured`."""
    latest = {}
    for stem, b in sorted(info["boxes"].items()):
        if b["job"] not in latest or int(stem[-2:]) > int(latest[b["job"]][0][-2:]):
            latest[b["job"]] = (stem, b)
    ends = {job: (b["end"] or {}) for job, (_, b) in latest.items() if job in WH.TIERS}
    if not any("where" in e for e in ends.values()):
        return None
    return {"date": _date(info, {}), "sha": info["sha"], "tiers": {j: dict(e.get("where") or WH.not_measured()) for j, e in ends.items()}}


def where_file(out, root):
    """(path, text) of the where run file: the values of this round (validated) beside those of the last pinned round, read from the checkout at `root`. Raises ValueError("OUT_WHERE")."""
    try:
        try:
            with open(VD.BASELINE_PATH if root is None else os.path.join(root, "tests", "ci", "name_baseline.json"), "rb") as f:
                baseline = f.read()
        except OSError:
            baseline = b""   # no baseline: the other column reads `not measured`
        pinned, before = WH.last_pinned(root or VD.REPO_ROOT, baseline)
        text = WH.render_file(dict(out["where"], tag=out["tag"]), pinned, before)
    except (KeyError, TypeError):
        raise ValueError("OUT_WHERE") from None
    return "%s/%s.md" % (WH.DIR, out["tag"]), text


def _where_ok(out):
    w = out["where"]
    if not (isinstance(w, dict) and set(w) == {"date", "sha", "tiers"} and isinstance(w["tiers"], dict)):
        raise ValueError("OUT_WHERE")
    try:
        WH.render_file(dict(w, tag=out["tag"]), None, {})
    except (ValueError, KeyError, TypeError):
        raise ValueError("OUT_WHERE") from None


def _suite_boxes(info):
    """(job, box, suite arms) of the latest box of each job that carried a suite arm, in the order of the run files."""
    latest = {}
    for stem, b in sorted(info["boxes"].items()):
        if b["job"] not in latest or int(stem[-2:]) > int(latest[b["job"]][0][-2:]):
            latest[b["job"]] = (stem, b)
    for job in FR.TIERS:
        if job not in latest:
            continue
        b = latest[job][1]
        arms = [a for a in FL.SUITE_ARMS if a in b["arms"]]
        if arms:
            yield job, b, arms


def build_summaries(info):
    """The failure-summary rows of a closed round (#4176), one for each section of build_failures, from the same box."""
    rows = []
    for job, b, arms in _suite_boxes(info):
        for a in arms:
            sec = (b.get("summary") or {}).get(a)
            rows.append(dict(sec if SR.section_ok(sec) else SR.no_read("REFUSED"), tier=job, arm=a))
    return rows


def build_failures(info):
    """The failing-test run of a closed round (#3215): one section per suite arm of each job's latest box, in the order of the file form. None when no job carried a suite arm.
    From the box come only validated names and counts (round/failures.py); the tier and arm come from code. `expected` is the unexpected count the box's conditions.txt gave for the arm,
    read only from a released box and only when the arm's total matched; it is the number the names plus `unreadable` must add up to (failures_incomplete)."""
    secs = []
    for job, b, arms in _suite_boxes(info):
        got = FL.box_sections(b["end"], arms)
        for a in arms:
            sec = got[a]
            r = (b["end"].get("arms") or {}).get(a) or {}
            exp = r.get("unexpected") if sec["state"] in (FR.READ, "NO_REPORT", "PARSE") and r.get("match") and type(r.get("unexpected")) is int else None
            word = (b["end"].get("recording") or {}).get(a, "unknown")   # #4781: the validated word of classify.recording_words
            secs.append({"tier": job, "arm": a, "state": sec["state"], "names": list(sec["names"]), "unreadable": sec["unreadable"], "recording": word, "expected": exp})
    if not secs:
        return None
    return {"date": _date(info, {}), "sha": info["sha"], "mode": info["mode"], "sections": secs}


def failures_incomplete(f):
    """The sections whose names plus unreadable do not add up to the unexpected count of the arm, as fixed text with numbers only (#3215). Empty when the file carries every failure."""
    bad = []
    for s in f["sections"]:
        if s["expected"] is not None and len(s["names"]) + s["unreadable"] != s["expected"]:
            bad.append("%s %s: %d written, %d unreadable, %d unexpected" % (s["tier"], s["arm"], len(s["names"]), s["unreadable"], s["expected"]))
    return bad


def _failures_run(tag, f):
    """The run dict of the file form from the artifact's failures object. Raises ValueError("OUT_FAILURES") on any deviation (a key, a type, a repeated section, a bad name)."""
    if not isinstance(f, dict) or set(f) != {"date", "sha", "mode", "sections"} or not isinstance(f["sections"], list) or not 1 <= len(f["sections"]) <= len(FR.TIERS) * len(FR.ARMS):
        raise ValueError("OUT_FAILURES")
    secs = {}
    for s in f["sections"]:
        if not isinstance(s, dict) or set(s) != {"tier", "arm", "state", "names", "unreadable", "recording", "expected"}:
            raise ValueError("OUT_FAILURES")
        key = (s["tier"], s["arm"])
        if key in secs or key not in FR._ORDER or not (s["expected"] is None or (type(s["expected"]) is int and 0 <= s["expected"] <= 99999)):
            raise ValueError("OUT_FAILURES")
        secs[key] = {"state": s["state"], "names": s["names"], "unreadable": s["unreadable"], "recording": s["recording"]}
    return {"tag": tag, "date": f["date"], "sha": f["sha"], "mode": f["mode"], "sections": secs}


def failures_file(out):
    """(path, text) of the failing-test file the artifact describes, built here from validated names with the row form's own writer, which parses the bytes again before it returns (#3215).
    The tag in the path and in the header is the tag of the artifact, which the cloud job took from the verified run record. Raises ValueError("OUT_FAILURES")."""
    try:
        data = FR.render_file(_failures_run(out["tag"], out["failures"]))
    except (FR.RowError, KeyError, TypeError):
        raise ValueError("OUT_FAILURES") from None
    return "%s/%s.md" % (FR.FAILURES_DIR, out["tag"]), data.decode("ascii")


def summary_file(out):
    """(path, text) of the failure-summary file the artifact describes: the strict check of every row again, beside the bytes of the names file of the same PR (#4176). Raises ValueError("OUT_SUMMARY")."""
    names = failures_file(out)[1].encode("ascii")
    f = out["failures"]
    return S.summary_file(out["tag"], f["date"], f["sha"], f["mode"], out["summary"], names)


def deliverable(out):
    """True when the artifact has work for job `results-pr`: an issue, a verdict that is not a pass, or a row, a latency cell or a name list of a closed round."""
    red = out["closed"] and out["verdict"]["verdict"] != VD.PASS
    return bool(out["issues"] or red or (out["closed"] and (out["rows"] or out.get("latency") or out.get("failures"))))


def drop_summary(out):
    """N17: the round is closed already, so a summary that the check refuses costs the summary text and never the rows, the verdict or the results PR."""
    out["summary"] = [dict(SR.no_read("REFUSED"), tier=s["tier"], arm=s["arm"]) for s in out["failures"]["sections"]]
    out["codes"].append("SUMMARY_OUT")


def drop_where(out):
    """pagefeather#4939: the where values are reported only. One that the check refuses is dropped: it never costs the outbox or the results PR."""
    del out["where"]
    out["codes"].append("WHERE_OUT")
    print("COLLECT where dropped: its values did not pass the check")


def drop_refused(out, code):
    """True when the refusal `code` of validate_out names a part that can be dropped, and it is dropped now."""
    if code == "OUT_SUMMARY" and "SUMMARY_OUT" not in out["codes"]:
        drop_summary(out)
    elif code == "OUT_WHERE" and "where" in out:
        drop_where(out)
    else:
        return False
    return True


def validate_out(obj):
    """The artifact is data. Every field is re-checked by a fixed schema; any odd byte refuses the whole artifact (fixed code, no echo)."""
    if not isinstance(obj, dict) or set(obj) - {"status", "tag", "codes", "rows", "issues", "closed", "latency", "where", "failures", "summary", "verdict", "saved_verdict", "outbox", "kept_issues", "newer"}:
        raise ValueError("OUT_SHAPE")
    if obj["status"] not in ("no_round", "open", "closed", "record_bad", "pin_refused", "stopped") or not isinstance(obj.get("closed"), bool):
        raise ValueError("OUT_STATUS")
    if not isinstance(obj["tag"], str) or not re.fullmatch(r"cq[a-z0-9]{4}|\?", obj["tag"]):
        raise ValueError("OUT_TAG")
    if obj["closed"] != ("verdict" in obj):   # #4658: a pass that closes a round carries its verdict, and no other pass does; a verdict that is dropped never reads as green
        raise ValueError("OUT_VERDICT")
    if "verdict" in obj:
        if obj["tag"] == "?":
            raise ValueError("OUT_VERDICT")
        VD.check(obj["verdict"])
    if "saved_verdict" in obj and (obj["status"] != "closed" or obj["closed"] or obj["saved_verdict"] not in VD.WORDS + ("unreadable",)):   # #4658: only a pass that finds a closed round carries it
        raise ValueError("OUT_VERDICT")
    if "outbox" in obj and (obj["status"] != "closed" or obj["closed"] is not True or not isinstance(obj["outbox"], str) or not re.fullmatch(r"run[0-9a-f]{12}", obj["outbox"])):   # #4760
        raise ValueError("OUT_OUTBOX")
    if "kept_issues" in obj and ("outbox" not in obj or type(obj["kept_issues"]) is not int or not 0 <= obj["kept_issues"] <= 30):
        raise ValueError("OUT_OUTBOX")
    if "newer" in obj and ("outbox" not in obj or not isinstance(obj["newer"], list) or not all(isinstance(t, str) and re.fullmatch(r"cq[a-z0-9]{4}", t) for t in obj["newer"])):
        raise ValueError("OUT_OUTBOX")
    for r in obj["rows"]:
        if not isinstance(r, str) or _ROW.fullmatch(r) is None:
            raise ValueError("OUT_ROW")
    if "latency" in obj:   # the one new key (TM-LT1218 MUST 17): checked by building the file the row form writes, so one row too many, a row twice or a bad number refuses the artifact
        if not obj["closed"] or obj["tag"] == "?":
            raise ValueError("OUT_LATENCY")
        latency_file(obj)
    if "where" in obj:
        if not obj["closed"] or obj["tag"] == "?":
            raise ValueError("OUT_WHERE")
        _where_ok(obj)
    if "failures" in obj:   # #3215: checked by building the file the row form writes. Completeness (names plus unreadable against the unexpected count) is open_pr's check, which refuses with its own code
        if not obj["closed"] or obj["tag"] == "?":
            raise ValueError("OUT_FAILURES")
        failures_file(obj)
    if "summary" in obj:   # #4176, N16: one row for a section of the names, each passed by section_ok, and the whole file renders
        rows = obj["summary"]
        if "failures" not in obj or not isinstance(rows, list) or not all(isinstance(r, dict) and isinstance(r.get("tier"), str) and isinstance(r.get("arm"), str) for r in rows):
            raise ValueError("OUT_SUMMARY")
        if not {(r["tier"], r["arm"]) for r in rows} <= {(s["tier"], s["arm"]) for s in obj["failures"]["sections"]}:
            raise ValueError("OUT_SUMMARY")
        summary_file(obj)
    if len(obj["rows"]) > 60 or len(obj["issues"]) > 30:
        raise ValueError("OUT_SIZE")
    for i in obj["issues"]:
        if not isinstance(i, dict) or set(i) != {"title", "code", "body"} or not all(isinstance(i[k], str) for k in i):
            raise ValueError("OUT_ISSUE")
        if len(i["title"]) > 120 or len(i["body"]) > 1500 or re.search(r"[@\x00-\x08\x0b-\x1f\x7f]|::|#[0-9]", i["title"] + i["body"]) or "```" in i["title"]:
            raise ValueError("OUT_ISSUE_TEXT")   # no mention, no issue reference, no workflow command; the line sits in one code block
        if i["body"].count("```") not in (0, 2):
            raise ValueError("OUT_ISSUE_FENCE")
    return obj


def release_label(api, rows):
    """#4218: the rows with the build cell named from GitHub's own tag list, never from the artifact: `Release vX.Y.Z` when the commit is the commit of a final release tag, else `Main`.
    `rows` passed validate_out. The match is on the 8 characters a row holds. An unreadable list refuses (API_TAGS): a wrong name is never written, and the job can run again."""
    names = {}
    for page in range(1, 11):
        c, got = api("GET", "/repos/%s/tags?per_page=100&page=%d" % (REPO, page), None)
        if c != 200 or not isinstance(got, list):
            raise ValueError("API_TAGS")
        for t in got:
            sha = t["commit"].get("sha") if isinstance(t, dict) and isinstance(t.get("commit"), dict) else None
            if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{40}", sha) or not isinstance(t.get("name"), str):
                raise ValueError("API_TAGS")
            if re.fullmatch(_VERSION, t["name"]):
                names.setdefault(sha[:8], []).append(t["name"])
        if len(got) < 100:
            break
    else:
        raise ValueError("API_TAGS")
    newest = {s: max(v, key=lambda n: [int(x) for x in n[1:].split(".")]) for s, v in names.items()}

    def name(m):
        sha = m.group(0)[-9:-1]
        return "%s `%s`" % ("Release " + newest[sha] if sha in newest else "Main", sha)
    return [re.sub(_BUILD, name, r, count=1) for r in rows]


def _row_of(line, tags):
    """True for a table row that names a box of one of the rounds `tags`."""
    return line.startswith("| ") and any(re.search(r"box `%s[pw]-b[0-9]{2}`" % re.escape(t), line) for t in tags)


def newer_in(results_text, tags):
    """The rounds of `tags` that have a row in the results text."""
    return [t for t in tags if any(_row_of(line, [t]) for line in results_text.split("\n"))]


def apply_rows(results_text, rows, newer=()):
    """Appends the rows after the last row of the results table, before the link list that follows it. A round that is delivered late goes above the first row of a round
    in `newer` (#4760): the README takes the last row of a tier, so the newer round keeps it."""
    lines = results_text.split("\n")
    last = max((i for i, l in enumerate(lines) if l.startswith("| ")), default=None)
    if last is None:
        raise ValueError("RESULTS_NO_TABLE")
    at = next((i for i, l in enumerate(lines) if _row_of(l, newer)), last + 1)
    return "\n".join(lines[:at] + list(rows) + lines[at:])


def _has_suite_rows(results_text, tag):
    """True when the text holds a row the generator reads for `tag`: a `| <tag> ` row whose id is not an `-arms` row. The README has no canary block (#4731)."""
    for line in results_text.splitlines():
        if line.startswith("| " + tag + " ") and "-arms" not in line.split(" | ")[0]:
            return True
    return False


def _old_list_ok(data, tag):
    """True when the strict reader takes the list of an older round. The generator refuses a bad list; an older one must not hold the rows of the round in hand (#4731)."""
    try:
        return FR.parse_text(data)["tag"] == tag
    except FR.RowError:
        return False


def apply_readme(readme_text, results_text, rule_script=None, runs_dir=None, failures_tag=None, failures_dir=None, failures_text=None):
    """Runs tests/ci/readme_conformance.py (the one generator; the block is never typed by hand) on copies and returns the new README text. The run tag is added to the marker only when it is
    not there AND the new results text has a row the generator reads for it (a canary changes no cell of the README, #4731; the generator can add a line for its new names, #4793). Exit 2 from the script (a row it cannot read) raises ValueError("README_GENERATOR").
    An older list that the strict reader refuses is not copied: its cell says that there is no name list, a fixed code goes to stderr, and the README check of the results PR stays red on the file (#4731).
    The generator also reads the run files of docs/results/runs/ (#2993), so it is told the real folder with --runs (pagefeather#3146): `runs_dir`, or by default docs/results/runs of the checkout this
    script sits in. The folder is read, never copied or written: COLLECT still writes only README.md and docs/results.md (MUST 24)."""
    import subprocess
    import tempfile
    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
    script = rule_script or os.path.join(repo_root, "tests", "ci", "readme_conformance.py")
    runs = os.path.abspath(runs_dir if runs_dir is not None else os.path.join(repo_root, "docs", "results", "runs"))
    with tempfile.TemporaryDirectory() as d:
        rp, sp = os.path.join(d, "README.md"), os.path.join(d, "results.md")
        txt = readme_text
        m = re.search(r"<!-- conformance:begin run=([^ ]+) -->", txt)
        if m and ROUND_EPIC not in m.group(1).split(",") and _has_suite_rows(results_text, ROUND_EPIC):
            txt = txt.replace(m.group(0), "<!-- conformance:begin run=%s,%s -->" % (m.group(1), ROUND_EPIC), 1)
        open(rp, "w").write(txt)
        open(sp, "w").write(results_text)
        fl = os.path.join(d, "failures")   # the generator counts the names in each list (#4731): the lists of the checkout, and the text of the one this PR creates
        os.mkdir(fl)
        real = os.path.abspath(failures_dir if failures_dir is not None else os.path.join(repo_root, "docs", "results", "failures"))
        names = [n for n in (os.listdir(real) if os.path.isdir(real) else []) if FR._FILE_NAME.fullmatch(n)]
        if failures_tag is not None and FR.TAG_RE.fullmatch(failures_tag):
            names.append(failures_tag + ".md")
        for n in names:
            src = os.path.join(real, n)
            with open(os.path.join(fl, n), "wb") as out_f:
                if failures_text is not None and n == "%s.md" % failures_tag:   # the text this PR commits, never a second reading of the list
                    out_f.write(failures_text.encode("ascii"))
                elif os.path.isfile(src) and not os.path.islink(src):
                    with open(src, "rb") as in_f:
                        data = in_f.read(FR.MAX_BYTES + 1)
                    if _old_list_ok(data, n[:-3]):   # left empty, the copy is a name-only placeholder
                        out_f.write(data)
                    elif data:
                        print("collect: README_OLD_LIST_REFUSED %s" % n[:-3], file=sys.stderr)
        r = subprocess.run([sys.executable, "-I", script, "--runs", runs, "--failures", fl, rp, sp], capture_output=True, text=True, timeout=120, cwd=d)
        if r.returncode != 0:
            raise ValueError("README_GENERATOR")
        return open(rp).read()


def blob_id(path):
    """The git blob id of the file, the `sha` that the contents API gives."""
    with open(path, "rb") as f:
        data = f.read()
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def open_pr(api, out, files, base="main", now_tag="0", redo=False, newer=(), was=None, root=None):
    """files: {path: new text}. Refuses any path outside ALLOWED_PATHS (MUST 24) BEFORE any API call, except at most one latency run file, one failing-test file and one failure-summary file, each by regex AND the tag of this run.
    `was`: {path: blob id of the file the new text was built from}. A file that differs at the head of `base` is refused (BASE_MOVED, #4893): an old checkout would delete newer rows.
    Refuses a failing-test list that does not carry every failure (FAILURES_INCOMPLETE) before any API call (#3215). Creates a branch from the head of `base`, commits each file through the
    contents API (the App's commits are signed by GitHub), opens the PR. Never approves, never enables auto-merge, never merges. Returns the PR number."""
    import base64
    tag = out.get("tag") if isinstance(out, dict) else None
    extra = [p for p in files if p not in ALLOWED_PATHS]
    lat_paths, fail_paths, sum_paths, where_paths = [], [], [], []
    for p in extra:   # MUST 14: the second check, by regex AND the tag of this run; at most one file of each kind, before any API call
        if not isinstance(p, str) or not isinstance(tag, str):
            raise ValueError("PATH_NOT_ALLOWED")
        if LATENCY_PATH_RE.fullmatch(p) is not None and p == "%s/%s.md" % (LR.LATENCY_DIR, tag):
            lat_paths.append(p)
        elif FAILURES_PATH_RE.fullmatch(p) is not None and p == "%s/%s.md" % (FR.FAILURES_DIR, tag):
            fail_paths.append(p)
        elif SR.SUMMARY_PATH_RE.fullmatch(p) is not None and p == "%s/%s.md" % (SR.SUMMARY_DIR, tag):
            sum_paths.append(p)
        elif WHERE_PATH_RE.fullmatch(p) is not None and p == "%s/%s.md" % (WH.DIR, tag):
            where_paths.append(p)
        else:
            raise ValueError("PATH_NOT_ALLOWED")
    if len(lat_paths) > 1 or len(fail_paths) > 1 or len(sum_paths) > 1 or len(where_paths) > 1:
        raise ValueError("PATH_NOT_ALLOWED")
    validate_out(out)
    if lat_paths:   # the file must be exactly the one the validated cells render to (MUST 17)
        want_path, want_text = latency_file(out)
        if lat_paths[0] != want_path or files[want_path] != want_text:
            raise ValueError("LATENCY_BAD")
    if where_paths:   # the file must be exactly the one the validated values and the checkout render to
        if "where" not in out or files[where_paths[0]] != where_file(out, root)[1]:
            raise ValueError("WHERE_BAD")
    if "failures" in out and failures_incomplete(out["failures"]):
        raise ValueError("FAILURES_INCOMPLETE")   # no PR is opened with a partial file (#3215)
    if "failures" in out and not fail_paths:
        raise ValueError("FAILURES_BAD")   # the artifact names failing tests and the file is not among the files: refused before any API call (#3219)
    if fail_paths:   # the file must be exactly the one the validated names render to
        if "failures" not in out:
            raise ValueError("FAILURES_BAD")
        want_path, want_text = failures_file(out)
        if fail_paths[0] != want_path or files[want_path] != want_text:
            raise ValueError("FAILURES_BAD")
    if ("summary" in out) != bool(sum_paths):
        raise ValueError("SUMMARY_BAD")   # the rows and the file go together
    if sum_paths:   # the file must be exactly the one the validated rows render to
        want_path, want_text = summary_file(out)
        if sum_paths[0] != want_path or files[want_path] != want_text:
            raise ValueError("SUMMARY_BAD")
    c, ref = api("GET", "/repos/%s/git/ref/heads/%s" % (REPO, base), None)
    if c != 200 or not isinstance(ref, dict):
        raise ValueError("API_BASE_REF")
    sha = ref["object"]["sha"]
    if lat_paths:
        _latency_preflight(api, sha, lat_paths[0], base)
    if fail_paths:
        _latency_preflight(api, sha, fail_paths[0], base, FAILURES_REFS, "FAILURES")
    if sum_paths:
        _latency_preflight(api, sha, sum_paths[0], base, SUMMARY_REFS, "SUMMARY")
    if where_paths:
        _latency_preflight(api, sha, where_paths[0], base, WHERE_REFS, "WHERE")
    for p, old in sorted((was or {}).items()):
        c, cur = api("GET", "/repos/%s/contents/%s?ref=%s" % (REPO, p, sha), None)
        if c != 200 or not isinstance(cur, dict):
            raise ValueError("API_READ")
        if cur.get("sha") != old:
            raise ValueError("BASE_MOVED")
    branch = "conformance-results/%s" % out["tag"]
    c, _ = api("POST", "/repos/%s/git/refs" % REPO, {"ref": "refs/heads/" + branch, "sha": sha})
    if c not in (200, 201) and redo:   # #4760: `redo` is the word of the caller that it read no PR for this kept artifact (an earlier job stopped between the branch and the PR); the artifact alone never asks for a delete
        api("DELETE", "/repos/%s/git/refs/heads/%s" % (REPO, branch), None)
        c, _ = api("POST", "/repos/%s/git/refs" % REPO, {"ref": "refs/heads/" + branch, "sha": sha})
    if c not in (200, 201):
        raise ValueError("API_BRANCH")
    for p, text in sorted(files.items()):
        if p in lat_paths or p in fail_paths or p in sum_paths or p in where_paths:   # create only (MUST 15): the PUT has no `sha`, so GitHub itself refuses when the file exists
            what = "latency" if p in lat_paths else "failing tests" if p in fail_paths else "where it ran" if p in where_paths else "failure summaries"
            c, _ = api("PUT", "/repos/%s/contents/%s" % (REPO, p), {"message": "docs(conformance): %s of round %s" % (what, out["tag"]), "branch": branch,
                                                                  "content": base64.b64encode(text.encode()).decode()})
            if c not in (200, 201):
                raise ValueError("API_COMMIT")
            continue
        c, cur = api("GET", "/repos/%s/contents/%s?ref=%s" % (REPO, p, branch), None)
        if c != 200:
            raise ValueError("API_READ")
        c, _ = api("PUT", "/repos/%s/contents/%s" % (REPO, p), {"message": "docs(conformance): results of round %s" % out["tag"], "branch": branch,
                                                              "sha": cur["sha"], "content": base64.b64encode(text.encode()).decode()})
        if c not in (200, 201):
            raise ValueError("API_COMMIT")
    body = ("Results of conformance round %s, written by the COLLECT workflow from a verified run record.\n\nPart of #2548 and Part of #2762.\n\n"
            "Rows: %d. Only docs/results.md and the README block change%s%s%s%s. Nothing here was read by a person before it was written.\n"
            % (out["tag"], len(out["rows"]), ", and one new latency run file is created" if lat_paths else "",
               ", and one new failing-test file is created (names that matched the strict rule, and a count of those that did not)" if fail_paths else "",
               ", and one new failure-summary file is created (masked evidence of each failed test, or why an arm has none)" if sum_paths else "",
               ", and one new file says where each job ran (box region, Cloudflare location, ms per query) beside the last pinned round" if where_paths else ""))
    if "verdict" in out:
        body += "\n" + VD.report(out["tag"], out["verdict"])
    if newer:
        lines = files.get("docs/results.md", "").split("\n")
        full = [t for t in newer if any(line.startswith("| " + ROUND_EPIC + " ") and _row_of(line, [t]) for line in lines)]   # the README takes full rounds only (#4731)
        body += "\nThis round is older than a round that is already in docs/results.md (%s). Its rows are above the rows of the newer round." % ", ".join(newer)
        if full:
            body += " The newer results of the full round %s stay in the README." % ", ".join(full)
        body += " README.md is changed.\n" if "README.md" in files else " README.md is not changed.\n"
    c, pr = api("POST", "/repos/%s/pulls" % REPO, {"title": "docs(conformance): results of round %s" % out["tag"], "head": branch, "base": base, "body": body})
    if c not in (200, 201):
        raise ValueError("API_PR")
    return pr["number"]


def _latency_preflight(api, sha, path, base, refs=None, word="LATENCY"):
    """Before the branch exists (MUST 15, 16): `docs`, `docs/results` and `docs/results/latency` are trees or absent at the head of the base (a symlink there, mode 120000, is refused),
    and the file is ABSENT there: a 404 and nothing else. A 200 is LATENCY_EXISTS, any other answer refuses (an error is not "absent")."""
    cur = sha
    for name in (refs or LATENCY_REFS):
        c, t = api("GET", "/repos/%s/git/trees/%s" % (REPO, cur), None)
        if c != 200 or not isinstance(t, dict) or not isinstance(t.get("tree"), list) or t.get("truncated"):
            raise ValueError("API_TREE")
        hit = [e for e in t["tree"] if isinstance(e, dict) and e.get("path") == name]
        if not hit:
            break
        if len(hit) != 1 or hit[0].get("mode") != "040000" or hit[0].get("type") != "tree" or not isinstance(hit[0].get("sha"), str):
            raise ValueError(word + "_TREE")
        cur = hit[0]["sha"]
    c, _ = api("GET", "/repos/%s/contents/%s?ref=%s" % (REPO, path, urllib.parse.quote(base, safe="")), None)
    if c == 200:
        raise ValueError(word + "_EXISTS")
    if c != 404:
        raise ValueError("API_READ")


def _by_app(item):
    user = item.get("user") if isinstance(item, dict) else None
    return isinstance(user, dict) and user.get("login") == APP_LOGIN and user.get("type") == "Bot"


def existing_pr(api, tag):
    """The number of the results PR of this round in any state (open, merged, closed), else None. Only a PR that the App opened counts; a list with other PRs only refuses. An
    unreadable list refuses too: a second PR is never opened blind (#4760)."""
    c, got = api("GET", "/repos/%s/pulls?state=all&head=%s:conformance-results/%s" % (REPO, REPO.split("/")[0], tag), None)
    if c != 200 or not isinstance(got, list):
        raise ValueError("API_PR_LIST")
    mine = [p for p in got if _by_app(p)]
    if got and not mine:
        raise ValueError("API_PR_AUTHOR")
    return mine[0].get("number") if mine else None


def open_issue(api, issue, any_state=False):
    """Only issues that the App opened count. One OPEN issue per title: the title is the dedup key (a fixed text per round and cause), so a 15 minute schedule cannot open the same issue again and again
    (ernst #2778 finding 5). An unreadable search refuses (the job goes red) instead of posting blind. Returns the number, an existing one included."""
    q = 'repo:%s is:issue author:app/%s %sin:title "%s"' % (REPO, APP_LOGIN[:-len("[bot]")], "" if any_state else "is:open ", issue["title"].replace('"', " "))
    c, found = api("GET", "/search/issues?q=" + urllib.parse.quote(q) + "&per_page=30", None)
    if c != 200 or not isinstance(found, dict) or not isinstance(found.get("items"), list):
        raise ValueError("API_ISSUE_SEARCH")
    for it in found["items"]:
        if _by_app(it) and it.get("title") == issue["title"] and (any_state or it.get("state", "open") == "open"):
            return it.get("number")
    new = {"title": issue["title"], "body": issue["body"], "labels": []}
    c, d = api("POST", "/repos/%s/issues" % REPO, dict(new, assignees=[ISSUE_ASSIGNEE]))
    if c == 422:   # #4785: a refused assignee never loses the issue
        c, d = api("POST", "/repos/%s/issues" % REPO, new)
    if c not in (200, 201):
        raise ValueError("API_ISSUE")
    n = d.get("number")
    if not d.get("assignees"):   # #4785: GitHub drops an assignee the App may not set, with a 201 and no error
        print("ISSUE_NOT_ASSIGNED %d" % n if type(n) is int else "ISSUE_NOT_ASSIGNED")
    return n
