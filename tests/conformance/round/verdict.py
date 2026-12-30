#!/usr/bin/env python3
"""The verdict of a closed conformance round by test name (#4658, #3662; ernst TM-RP1226 N1 to N6, SM-11, SM-12).

COLLECT makes it once, when the round closes, from the baseline of its own checkout (tests/ci/name_baseline.json) and the names it read from the boxes. No path, value or
name of a box, a record, an input or the environment chooses the baseline. The artifact carries the verdict, the commit of the COLLECT run and the sha256 of the baseline
file; the results-pr job only checks the schema and renders it. It never computes one.

  own_baseline()            -> (baseline, sha256, commit) of this checkout; raises Unproven
  make(info, planned, ...)  -> the verdict object
  check(obj)                -> the closed schema; raises ValueError("OUT_VERDICT")
  report(tag, obj)          -> the text of the results PR and of the round issue: names in code spans, NAME_CAP at most
  issue(tag, obj)           -> the round issue of a verdict that is not "pass"

The verdict is one word of WORDS. A blocking name gives "new failures"; a name that needs repeat runs and has none blocks ("not repeated"). Without a blocking name, a round
with no planned suite arm, any suite arm that is not proven, or any job that did not end done, gives "not measured". The latency arm never changes it.
When the baseline owes a full round (name_baseline.list_state on this checkout, #4810), the object holds `baseline_owed`: the tags, or
None when that could not be judged. When no round of the list ran the pins of this checkout (just after a pin move), it holds
`baseline_old_pins`: True. The report says each in its second paragraph, and `flag` of collect_main gives one closed word for the list to
the `verdict` job. Neither changes the verdict word: the names are still judged on the list.
A suite arm is proven only at the test total that the main of COLLECT expects (classify.expected_total), and never when no test of it passed. A round that pins a
commit with another total is "not measured". The object also carries the mode and the planned kinds: a "pass" of a canary speaks for one kind.
Stdlib only; runs under `python3 -I`.
"""
import hashlib
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "..", "ci"))
import failure_rows as FR  # noqa: E402
import failure_summary_rows as SR  # noqa: E402
import name_baseline as NB  # noqa: E402
import failures as FL  # noqa: E402
import kinds as K  # noqa: E402
import latency as LAT  # noqa: E402
import classify as C  # noqa: E402
import repeat_read as RR  # noqa: E402

PASS, NEW, UNMEASURED = "pass", "new failures", "not measured"
WORDS = (PASS, NEW, UNMEASURED)
BASELINE_PATH = os.path.join(HERE, "..", "..", "ci", NB.BASELINE_NAME)
REPO_ROOT = os.path.normpath(os.path.join(HERE, "..", "..", ".."))
CLASS_LISTS = RR.CLASS_LISTS
NAME_LISTS = CLASS_LISTS + ("blocking", "not_repeated")
# Why a suite arm is not proven: an arm state of failure_rows, or one of these. "" is proven.
WHY = ("", "NO_BOX", "UNREADABLE", "TOTAL", "NONE_PASSED", "NAME_COUNT", "SKIP_COUNT", "SKIPPED", "BAD_NAMES") + tuple(s for s in FR.STATES if s != FR.READ)
NAME_CAP = 40
# What the failed repeats of one name say beside its first run (#4807). Only the first word says that nothing differs; a missing line is never "same".
ERRORS = ("same error", "another error", "no repeat error", "no first error")
ONE_SITE = "The 5 repeats of a name run on one used site, so 5 failures can be one lasting state counted 5 times."
_SHA = re.compile(r"[0-9a-f]{40}", re.ASCII)
_DIGEST = re.compile(r"[0-9a-f]{64}", re.ASCII)
_LABELS = {"new": "new", "unstable": "unstable", "known": "known", "by_design": "by design", "now_passing": "now passing"}   # the counts line; report_lines has the list heads


class Unproven(Exception):
    """The baseline or the commit of this checkout cannot be read. No verdict is made and the round stays open. `code` says which of the two."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def own_commit():
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    try:
        got = subprocess.run(["git", "-C", REPO_ROOT, "rev-parse", "HEAD"], capture_output=True, text=True, timeout=30, env=env)
    except (OSError, subprocess.SubprocessError):
        raise Unproven("COMMIT_UNREAD") from None
    sha = got.stdout.strip()
    if got.returncode != 0 or _SHA.fullmatch(sha) is None:
        raise Unproven("COMMIT_UNREAD")
    return sha


def own_baseline():
    """The baseline of this checkout, the sha256 of the bytes it was read from, and the commit of the checkout."""
    try:
        with open(BASELINE_PATH, "rb") as f:
            data = f.read(NB.MAX_BYTES + 1)
        base = NB.loads(data)
    except (OSError, NB.BaselineError):
        raise Unproven("BASELINE_UNREAD") from None
    return base, hashlib.sha256(data).hexdigest(), own_commit()


def list_state(baseline):
    """NB.list_state by this checkout; (None, False) when that cannot be judged. Never a reason to hold a closed round."""
    try:
        return NB.list_state(REPO_ROOT, baseline)
    except (NB.BaselineError, OSError, ValueError, KeyError, subprocess.SubprocessError):
        return None, False


def baseline_word(v):
    """The closed word for the list of a checked verdict object: current, owed, old_pins or unknown."""
    if "baseline_owed" in v:
        return "unknown" if v["baseline_owed"] is None else "owed"
    return "old_pins" if "baseline_old_pins" in v else "current"


def _error_word(first, passed):
    """first: the summary entry of the name from the first report, or None. passed: of RR.RUNS repeats, fewer than all of them."""
    if first is None or not first["text"]:
        return "no first error"
    want = (first["class"], first["line"], first["text"])
    if any(r["text"] and (r["class"], r["line"], r["text"]) != want for r in first["repeats"]):
        return "another error"
    if len(first["repeats"]) != RR.RUNS - passed or not all(r["text"] for r in first["repeats"]):
        return "no repeat error"
    return "same error"


def _failed_again(rows):
    return [r for r in rows if r["reason"] == "ok" and r["passed"] < RR.RUNS]


def _arm(baseline, job, arm, site_kind, end, sec, rows, summary):
    entry = {"tier": job, "arm": arm, "why": "", "recording": ((end or {}).get("recording") or {}).get(arm, "unknown"), "repeats": [], "errors": []}
    entry.update({k: [] for k in NAME_LISTS})
    if sec is None:
        entry["why"] = "NO_BOX"
        return entry
    if sec["state"] != FR.READ:
        entry["why"] = sec["state"] if sec["state"] in FR.STATES else "BAD_NAMES"
        return entry
    try:
        got = NB.compare(baseline, job, arm, FR.READ, sec["names"], sec["unreadable"], RR.for_compare(rows))
    except NB.BaselineError:
        entry["why"] = "BAD_NAMES"
        return entry
    for k in CLASS_LISTS + ("blocking",):
        entry[k] = list(got[k])
    entry["not_repeated"] = [n for n in got["blocking"] if n in got["needs_repeats"]]
    entry["repeats"] = [r for r in rows if r["name"] in sec["names"]]   # N9: never a name that the first report does not have
    first = {f["name"]: f for f in summary["failures"]} if SR.section_ok(summary) else {}
    entry["errors"] = [{"name": r["name"], "error": _error_word(first.get(r["name"]), r["passed"])} for r in _failed_again(entry["repeats"])]
    r = (end.get("arms") or {}).get(arm) or {}
    skips = sec.get("skipped") or {"explained": [], "alone": [], "unreadable": 0}   # #4759
    left = set(skips["explained"]) | set(skips["alone"])
    listed = {e["name"] for e in baseline["suites"][arm] + baseline.get("not_run", {}).get(arm, []) if job in e["kinds"]}
    blocked = {FL.group_text(n) for n in entry["blocking"]}   # #4885: a failure explains a skip only when its name blocks
    unexplained = set(skips["alone"]) | {n for n in skips["explained"] if FL.group_text(n) not in blocked}
    if left - listed:
        entry["skipped"] = sorted(left - listed)
    entry["now_passing"] = [n for n in entry["now_passing"] if n not in left]   # a skipped test did not pass
    if sec["unreadable"] or skips["unreadable"]:
        entry["why"] = "UNREADABLE"
    elif r.get("match") is not True or type(r.get("total")) is not int or r.get("total") != r.get("want") or r.get("want") != C.expected_total(arm, site_kind):   # `want` is a number the box sends: main's own total decides
        entry["why"] = "TOTAL"
    elif type(r.get("expected")) is not int or r["expected"] < 1:
        entry["why"] = "NONE_PASSED"
    elif type(r.get("unexpected")) is not int or len(sec["names"]) != r["unexpected"]:
        entry["why"] = "NAME_COUNT"
    elif type(r.get("skipped")) is not int or r["skipped"] != len(left) + skips["unreadable"]:   # every skipped test of the total has its name read
        entry["why"] = "SKIP_COUNT"
    elif unexplained - listed:
        entry["why"] = "SKIPPED"
    if entry["why"]:
        entry["now_passing"] = []   # an arm that is not proven cannot show that a name passes
    return entry


def make(info, planned, baseline, digest, commit):
    """info: the closed round ({"mode", "boxes": {stem: {"job", "site_kind", "arms", "end", "repeats"}}}, the ends with their names, "repeats" the rows COLLECT verified or None).
    planned: {job: arms} of every job the record holds."""
    repeats = RR.round_input(info["boxes"])
    latest = {}
    for stem, b in sorted(info["boxes"].items()):
        if b["job"] not in latest or int(stem[-2:]) > int(latest[b["job"]][0][-2:]):
            latest[b["job"]] = (stem, b)
    arms, not_done, no_latency = [], [], []
    for job in K.KIND_NAMES:
        if job not in planned:
            continue
        end = latest[job][1]["end"] if job in latest else None
        suite = [a for a in FL.SUITE_ARMS if a in planned[job]]
        if end is None or end["end"] != "done" or (not suite and end.get("rc") != 0):
            not_done.append(job)
        if LAT.ARM in planned[job] and (end is None or any(c["state"] == "ARM_NOT_RUN" for c in LAT.box_cells(end).values())):
            no_latency.append(job)
        sections = FL.box_sections(end, suite) if end is not None else {}
        site_kind = latest[job][1]["site_kind"] if job in latest else ""
        summaries = (latest[job][1].get("summary") or {}) if job in latest else {}
        arms.extend(_arm(baseline, job, a, site_kind, end, sections.get(a), repeats.get((job, a), []), summaries.get(a)) for a in suite)
    if any(e["blocking"] for e in arms):
        word = NEW
    elif not arms or not_done or any(e["why"] for e in arms):   # no suite arm: nothing was measured by test name
        word = UNMEASURED
    else:
        word = PASS
    out = {"verdict": word, "mode": info["mode"], "kinds": [j for j in K.KIND_NAMES if j in planned], "commit": commit, "baseline_sha256": digest, "arms": arms,
           "jobs_not_done": not_done, "latency_missing": no_latency}
    owed, old_pins = list_state(baseline)
    if owed != []:
        out["baseline_owed"] = owed
    if old_pins:
        out["baseline_old_pins"] = True
    return out


def check(v):
    """The closed schema. A word that the fields beside it contradict is refused too."""
    def need(ok):
        if not ok:
            raise ValueError("OUT_VERDICT")

    need(isinstance(v, dict) and set(v) - {"baseline_owed", "baseline_old_pins"} == {"verdict", "mode", "kinds", "commit", "baseline_sha256", "arms", "jobs_not_done", "latency_missing"})
    need(v.get("baseline_old_pins", True) is True)
    owed = v.get("baseline_owed")
    if owed is not None:
        need(isinstance(owed, list) and owed and all(isinstance(t, str) and FR.TAG_RE.fullmatch(t) for t in owed) and owed == sorted(set(owed)))
    need(isinstance(v["verdict"], str) and v["verdict"] in WORDS)
    need(isinstance(v["commit"], str) and _SHA.fullmatch(v["commit"]) is not None)
    need(isinstance(v["baseline_sha256"], str) and _DIGEST.fullmatch(v["baseline_sha256"]) is not None)
    need(isinstance(v["mode"], str) and v["mode"] in K.MODES)
    for key in ("kinds", "jobs_not_done", "latency_missing"):
        need(isinstance(v[key], list) and all(isinstance(j, str) and j in K.KIND_NAMES for j in v[key]) and len(set(v[key])) == len(v[key]))
    need(v["kinds"] and set(v["jobs_not_done"]) | set(v["latency_missing"]) <= set(v["kinds"]))
    need(isinstance(v["arms"], list) and len(v["arms"]) <= len(FR.TIERS) * len(FR.ARMS))
    seen = set()
    for e in v["arms"]:
        need(isinstance(e, dict) and set(e) - {"skipped"} == {"tier", "arm", "why", "recording", "repeats", "errors"} | set(NAME_LISTS))
        left = e.get("skipped", [])   # absent in an arm with no unlisted skip, so an artifact kept from before still reads
        need(isinstance(left, list) and len(left) <= FR.MAX_NAMES and all(isinstance(n, str) and FR.valid_name(n) for n in left) and left == sorted(set(left)))
        need(e["why"] != "SKIPPED" or left)
        need(isinstance(e["tier"], str) and isinstance(e["arm"], str) and e["tier"] in FR.TIERS and e["arm"] in FR.ARMS and (e["tier"], e["arm"]) not in seen)
        seen.add((e["tier"], e["arm"]))
        need(e["tier"] in v["kinds"])
        need(isinstance(e["why"], str) and e["why"] in WHY)
        need(isinstance(e["recording"], str) and e["recording"] in C.RECORDING_WORDS)
        need(RR.rows_ok(e["repeats"]))
        need(isinstance(e["errors"], list) and all(isinstance(x, dict) and set(x) == {"name", "error"} and x["error"] in ERRORS for x in e["errors"]))
        need([x["name"] for x in e["errors"]] == [r["name"] for r in _failed_again(e["repeats"])])
        for k in NAME_LISTS:
            need(isinstance(e[k], list) and len(e[k]) <= 2 * FR.MAX_NAMES and all(isinstance(n, str) and FR.valid_name(n) for n in e[k]) and len(set(e[k])) == len(e[k]))
    for e in v["arms"]:
        need(set(e["not_repeated"]) <= set(e["blocking"]) <= set(e["new"]) | set(e["unstable"]))
        counted = {r["name"]: r["passed"] for r in e["repeats"] if r["reason"] == "ok"}
        need({r["name"] for r in e["repeats"]} <= {n for k in CLASS_LISTS for n in e[k]})
        need(set(e["not_repeated"]) == set(e["blocking"]) - set(counted))
        need(all(counted.get(n, 0) > 0 for n in set(e["unstable"]) - set(e["blocking"])))   # an unstable name is cleared only by a count with a pass
        for n in set(e["new"]) - set(e["blocking"]):   # a new name is cleared only on an arm where the repeats can clear it, and only by 5 of 5
            need(e["arm"] not in NB.NEW_ALWAYS_BLOCKS and counted.get(n) == RR.RUNS)
    blocking = any(e["blocking"] for e in v["arms"])
    need(blocking == (v["verdict"] == NEW))
    need(v["verdict"] != PASS or (v["arms"] and not (v["jobs_not_done"] or any(e["why"] for e in v["arms"]))))
    return v


def report(tag, v):
    """Every first failure with its repeat result (repeat_read.report_lines) and the recording word of each arm (N18). Fixed text, fixed words and names in code spans (a name is in the escaped form, so it holds no backtick, `@`, `#`, `::` or newline). NAME_CAP names at most, then a count."""
    arms = v["arms"]
    total = lambda k: sum(len(e[k]) for e in arms)   # noqa: E731
    lines = ["Test names, round %s: **%s** (%s, %d of %d kinds)." % (tag, v["verdict"], v["mode"], len(v["kinds"]), len(K.KIND_NAMES)), "",
             "Baseline sha256 `%s`, COLLECT commit `%s`." % (v["baseline_sha256"], v["commit"]), "",
             "Counts: %s, blocking %d (not repeated %d)." % (", ".join("%s %d" % (_LABELS[k], total(k)) for k in CLASS_LISTS), total("blocking"), total("not_repeated"))]
    owed = v.get("baseline_owed", [])
    if "baseline_old_pins" in v:
        lines[2:2] = ["**No pinned round has the pins of this checkout (WordPress version and suite commits). The names were judged on the list of older pins.** Pin a full round at these pins, then start a new round before you judge a release candidate.", ""]
    if owed is None:
        lines[2:2] = ["**It is not known if the baseline of this verdict owes a round.** Run `python3 -I tests/ci/name_baseline.py --check .` on main before you use this verdict.", ""]
    elif owed:
        lines[2:2] = ["**The baseline of this verdict is old. It owes these rounds: %s.** The names were judged on the list without them. Pin them before you judge a release candidate." % ", ".join(owed), ""]
    unproven = ["- `%s %s`: %s" % (e["tier"], e["arm"], e["why"]) for e in arms if e["why"]]
    if not arms:
        lines += ["", "No suite arm was planned, so no test name was measured."]
    if unproven:
        lines += ["", "Suite arms not measured:"] + unproven
    if v["jobs_not_done"]:
        lines += ["", "Jobs that did not end done: %s." % ", ".join(v["jobs_not_done"])]
    if v["latency_missing"]:
        lines += ["", "Missing measurement, latency arm not run (no change to the verdict): %s." % ", ".join(v["latency_missing"])]
    if arms:
        lines += ["", "Recording in the arm run, as the box stated it: %s. A repeat count comes only from runs with recording off." % ", ".join(
            "`%s %s` %s" % (e["tier"], e["arm"], e["recording"]) for e in arms)]
    listed, held = RR.report_lines(arms, NAME_CAP)
    lines += listed
    left = []
    for e in arms:
        for n in e.get("skipped", []):
            before = sorted(f for k in CLASS_LISTS for f in e[k] if FL.group_text(f) == FL.group_text(n))   # #4885: the failures of its group
            more = " and %d more" % (len(before) - 1) if len(before) > 1 else ""
            left.append("- `%s %s` `%s`" % (e["tier"], e["arm"], n) + (", after `%s`%s" % (before[0], more) if before else ""))
    if left:
        lines += ["", "Skipped tests that are not on the list (only a failure that blocks explains a skip in its group; any other skip leaves the arm SKIPPED, not measured):"] + left[:NAME_CAP]
        if len(left) > NAME_CAP:
            lines += ["", "%d more skipped names are not listed here." % (len(left) - NAME_CAP)]
    if any(e["errors"] for e in arms):
        lines += ["", ONE_SITE + " \"same error\" means the same error class, line and filtered first line of the error as in the first run."
                  " A test timeout with no place in the spec file can read \"same error\" when the test hung at another step, because its first line is a fixed text."
                  " A name with fewer than 5 runs gets no word, also when the summary file has lines of its failed repeats."]
    if held:
        lines += ["", "%d more names are not listed here. The run file docs/results/failures/%s.md holds every failed name." % (held, tag)]
    return "\n".join(lines) + "\n"


def issue(tag, v):
    return {"title": "conformance round %s: test names verdict %s" % (tag, v["verdict"]), "body": report(tag, v)}
