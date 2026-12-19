#!/usr/bin/env python3
"""Rows, README and the results PR of COLLECT (#2762 items 8; ernst TM-CA1216 MUST 23, 24, 25d).

  build_rows(record)            -> (rows, issues)   rows are docs/results.md lines built from integers and fixed words; a defect makes an issue, not a row
  validate_out(obj)             re-checks the artifact the cloud job wrote (the PR job treats it as DATA, MUST 23); raises ValueError with a fixed code
  apply_rows(results_text, rows) / apply_readme(...)   the two files the PR may change: docs/results.md and the README block (MUST 24)
  open_pr(api, out, files, ...) opens the PR through the GitHub contents API (the commits are made by the App and so signed). Never approves, never enables auto-merge, never merges.

The PR job holds no cloud secret. `api` is a callable api(method, path, body) -> (status, json); the real one signs an App JWT with openssl (see collect_main.py), the tests pass a fake.
Stdlib only; runs under `python3 -I`.
"""
import json
import os
import re
import urllib.parse
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import classify as C  # noqa: E402
import kinds as K  # noqa: E402

REPO = "skyphusion-labs/pagefeather"
ROUND_EPIC = "#2548"        # the run tag of a full round in docs/results.md (the epic whose items 7 and 8 wait for this)
ALLOWED_PATHS = ("docs/results.md", "README.md")   # the PR may change only these (MUST 24)
RETENTION_DAYS = 7          # artifact retention, in the workflow (MUST 25d); tested there
TIER = {   # kind -> (Id tier text, plan cell). The plan cells equal the existing rc1212 rows so the README tiers do not split.
    "p-approach-a": ("approach A", "Paid (approach A, Hyperdrive, Azure eastus)"),
    "p-paid-dosql": ("paid-dosql", "Paid (paid-dosql, built-in Durable Object SQLite)"),
    "p-upgrade-a": ("approach A upgrade", "Paid (approach A, Hyperdrive, Azure eastus)"),
    "p-upgrade-paid-dosql": ("paid-dosql upgrade", "Paid (paid-dosql, built-in Durable Object SQLite)"),
    "w-kind-a": ("WfP kind a", "Paid (WfP, kind a, Azure eastus)"),
    "w-b-dosql": ("WfP b-dosql", "Paid (WfP, b-dosql, built-in Durable Object SQLite)"),
    "w-site-import": ("WfP kind a import", "Paid (WfP, kind a, Azure eastus)"),
    "w-upgrade-kind-a": ("WfP kind a upgrade", "Paid (WfP, kind a, Azure eastus)"),
    "w-upgrade-b-dosql": ("WfP b-dosql upgrade", "Paid (WfP, b-dosql, built-in Durable Object SQLite)"),
}
_ID_OK = re.compile(r"^[A-Za-z0-9#][A-Za-z0-9 #().,/-]{0,79}$")
_N = r"[0-9]{1,7}"
_RESULT = (r"\*\*%s expected, %s unexpected of %s\*\*, skipped %s\." % (_N, _N, _N, _N),
           r"\*\*NOT RUN, deadline: the box was removed at its deadline without being read\.\*\*",
           r"\*\*NOT RUN, arm cut by the [0-9]{1,6} s time cap(; %s expected, %s unexpected of %s seen)?\.\*\*" % (_N, _N, _N),
           r"\*\*done, the box job exited 0\.\*\*")
# A row is built from integers, the record's own sha and stem, and fixed words. The PR job accepts nothing else (a row is box-derived data until proven otherwise).
_ROW = re.compile(r"^\| (#2548|ca1216-cq[a-z0-9]{4})(-arms)? [A-Za-z0-9 -]{1,40} (wp|wc|wc-api|job|serial|cache|import|upgrade) \| [A-Za-z0-9 (),-]{1,100} \| [0-9]{4}-[0-9]{2}-[0-9]{2} \| n/a \| "
                  r"Main `[0-9a-f]{8}`, box `cq[a-z0-9]{4}[pw]-b[0-9]{2}`, mode (canary|round), SITE_KIND [a-z-]{1,20}, ARMS [a-z -]{1,40} \| (%s) \|$" % "|".join(_RESULT))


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


def build_rows(rec):
    """(rows, issues). One row per requested suite arm of each kind's latest attempt; a non-suite kind (upgrade, import) gets one row whose Id does not start with the
    run tag, so the README never reads it. A kind that ended in a defect (or a re-run that failed) gets an issue naming the code, not a row (item 8)."""
    rows, issues, tag = [], [], id_tag(rec)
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
                           "body": "Round %s, box %s, class %s, code %s.\n%s%s%s\n" % (rec["tag"], stem, e["end"], e["code"], _scan_text(b.get("scan")), _arms_text(e.get("arms")), line)})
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
    return rows, issues


def validate_out(obj):
    """The artifact is data. Every field is re-checked by a fixed schema; any odd byte refuses the whole artifact (fixed code, no echo)."""
    if not isinstance(obj, dict) or set(obj) - {"status", "tag", "codes", "rows", "issues", "closed"}:
        raise ValueError("OUT_SHAPE")
    if obj["status"] not in ("no_round", "open", "closed", "record_bad", "pin_refused") or not isinstance(obj.get("closed"), bool):
        raise ValueError("OUT_STATUS")
    if not isinstance(obj["tag"], str) or not re.fullmatch(r"cq[a-z0-9]{4}|\?", obj["tag"]):
        raise ValueError("OUT_TAG")
    for r in obj["rows"]:
        if not isinstance(r, str) or _ROW.fullmatch(r) is None:
            raise ValueError("OUT_ROW")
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


def apply_rows(results_text, rows):
    """Appends the rows after the last row of the results table, before the link list that follows it."""
    lines = results_text.split("\n")
    last = max((i for i, l in enumerate(lines) if l.startswith("| ")), default=None)
    if last is None:
        raise ValueError("RESULTS_NO_TABLE")
    return "\n".join(lines[:last + 1] + list(rows) + lines[last + 1:])


def _has_suite_rows(results_text, tag):
    """True when the text holds a row the generator reads for `tag`: a `| <tag> ` row whose id is not an `-arms` row (canary rows are never read)."""
    for line in results_text.splitlines():
        if line.startswith("| " + tag + " ") and "-arms" not in line.split(" | ")[0]:
            return True
    return False


def apply_readme(readme_text, results_text, rule_script=None, runs_dir=None):
    """Runs tests/ci/readme_conformance.py (the one generator; the block is never typed by hand) on copies and returns the new README text. The run tag is added to the marker only when it is
    not there AND the new results text has a row the generator reads for it (a canary, or a round with no suite rows, leaves the README as it was). Exit 2 from the script (a row it cannot read) raises ValueError("README_GENERATOR").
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
        r = subprocess.run([sys.executable, "-I", script, "--runs", runs, rp, sp], capture_output=True, text=True, timeout=120, cwd=d)
        if r.returncode != 0:
            raise ValueError("README_GENERATOR")
        return open(rp).read()


def open_pr(api, out, files, base="main", now_tag="0"):
    """files: {path: new text}. Refuses any path outside ALLOWED_PATHS (MUST 24) BEFORE any API call. Creates a branch from the head of `base`, commits each file through the
    contents API (the App's commits are signed by GitHub), opens the PR. Never approves, never enables auto-merge, never merges. Returns the PR number."""
    import base64
    for p in files:
        if p not in ALLOWED_PATHS:
            raise ValueError("PATH_NOT_ALLOWED")
    validate_out(out)
    c, ref = api("GET", "/repos/%s/git/ref/heads/%s" % (REPO, base), None)
    if c != 200 or not isinstance(ref, dict):
        raise ValueError("API_BASE_REF")
    sha = ref["object"]["sha"]
    branch = "conformance-results/%s" % out["tag"]
    c, _ = api("POST", "/repos/%s/git/refs" % REPO, {"ref": "refs/heads/" + branch, "sha": sha})
    if c not in (200, 201):
        raise ValueError("API_BRANCH")
    for p, text in sorted(files.items()):
        c, cur = api("GET", "/repos/%s/contents/%s?ref=%s" % (REPO, p, branch), None)
        if c != 200:
            raise ValueError("API_READ")
        c, _ = api("PUT", "/repos/%s/contents/%s" % (REPO, p), {"message": "docs(conformance): results of round %s" % out["tag"], "branch": branch,
                                                              "sha": cur["sha"], "content": base64.b64encode(text.encode()).decode()})
        if c not in (200, 201):
            raise ValueError("API_COMMIT")
    body = ("Results of conformance round %s, written by the COLLECT workflow from a verified run record.\n\nPart of #2548 and Part of #2762.\n\n"
            "Rows: %d. Only docs/results.md and the README block change. Nothing here was read by a person before it was written.\n" % (out["tag"], len(out["rows"])))
    c, pr = api("POST", "/repos/%s/pulls" % REPO, {"title": "docs(conformance): results of round %s" % out["tag"], "head": branch, "base": base, "body": body})
    if c not in (200, 201):
        raise ValueError("API_PR")
    return pr["number"]


def open_issue(api, issue):
    """One OPEN issue per title: the title is the dedup key (a fixed text per round and cause), so a 15 minute schedule cannot open the same issue again and again
    (ernst #2778 finding 5). An unreadable search refuses (the job goes red) instead of posting blind. Returns the number, an existing one included."""
    q = 'repo:%s is:issue is:open in:title "%s"' % (REPO, issue["title"].replace('"', " "))
    c, found = api("GET", "/search/issues?q=" + urllib.parse.quote(q) + "&per_page=30", None)
    if c != 200 or not isinstance(found, dict) or not isinstance(found.get("items"), list):
        raise ValueError("API_ISSUE_SEARCH")
    for it in found["items"]:
        if isinstance(it, dict) and it.get("title") == issue["title"] and it.get("state", "open") == "open":
            return it.get("number")
    c, d = api("POST", "/repos/%s/issues" % REPO, {"title": issue["title"], "body": issue["body"], "labels": []})
    if c not in (200, 201):
        raise ValueError("API_ISSUE")
    return d.get("number")
