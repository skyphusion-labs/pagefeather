#!/usr/bin/env python3
"""What ended a box, and what it scored (#2762 items 3 and 4, #2763 rows "arm cut", "early transient death", "node v18", "v0.5.0 grants 404").

  safe_line(text, n=120)            the log line that names the end: printable ASCII, no `@`, `#`, backtick or `::`, cut to a fixed length (ernst TM-CA1216 MUST 24)
  parse_conditions(text)            conditions.txt read by a FIXED schema: only whole numbers and listed words are kept (MUST 24)
  arm_cut_only(scores, arm_secs)    True when every arm that missed its total was cut by the ARM_SECS time cap and nothing else failed
  classify_end(ctx)                 -> {"end": done|arm_cut|transient|defect|deadline, "code", "line", "arms", "rc"} and, when the job asked for the latency arm, "latency"
                                       (the latency verdict is separate: it never changes "end" or "code", TM-LT1218 MUST 22)

Box output is attacker-shaped (it runs third-party test suites). Nothing here returns a string a box typed except through `safe_line`, and `safe_line`
output is only ever shown inside a code block. The scoring is a port of the lead kit's canary.py (arm_cut_only) and score.py; the kit was not readable
from the crew seat, so the rules below are written from box-job.sh (what it writes and when it calls a total a MISMATCH) and are stated in the runbook.
Stdlib only; runs under `python3 -I`.
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import failures as FL  # noqa: E402
import repeat_read as RR  # noqa: E402  (imports cstate, which imports this module: use RR inside functions only)
import latency as LAT  # noqa: E402
import where as WH  # noqa: E402

LINE_LEN = 120
SUITE_ARMS = ("wp", "wc", "wc-api")
STATS_KEYS = ("expected", "unexpected", "skipped", "flaky")
CUT_SLACK_S = 120          # a suite arm whose Playwright duration is within this of ARM_SECS was stopped by the cap, not by itself
EARLY_LINE = "no arm report"

# the exit codes of box-job.sh, and what a recurrence means (#2763): transient = a retry can fix it, defect = a human must
TRANSIENT_RC = {10: "APT_LOCK", 12: "TF_DOWNLOAD", 13: "CLONE", 14: "TOKEN_VERIFY", 15: "FIXTURE_PRESIGN", 24: "AZURE_HOST_WAIT", 25: "BOX_STACK"}
DEFECT_RC = {11: "NODE_INSTALL", 19: "PREFLIGHT_REFUSED", 20: "BOX_JOB", 21: "SITE_STILL_UP", 22: "JOB_FAILED", 23: "BOX_JOB", 26: "STORE_FAILED"}   # 26 (pagefeather#3512): only the store site arms failed; the suite arms in `arms` are read as they are, so the wp row stands on its own report
GRANTS_404 = re.compile(r"grants?[^\n]{0,80}404|404[^\n]{0,80}grants?", re.I)   # v0.5.0 grants 404 (#2755): a transient if it recurs
NODE_OLD = re.compile(r"node(\.js)? v?18\b|reads \[v18", re.I)                      # node v18 on the box (#2755): a recurrence is a defect

_BAD = re.compile(r"[^\x20-\x7e]")
_STRIP = re.compile(r"[@#`]")
_STATS = re.compile(r"^arm (wp|wc|wc-api) tests: (\{.*\})\s*$", re.M)
_TOTAL = re.compile(r"^arm (wp|wc|wc-api) total: ([0-9]{1,7}) of expected ([0-9]{1,7}) for tier ([a-z][a-z-]{0,19}) \((MATCH|MISMATCH)", re.M)
_RC = re.compile(r"finalize start \(job rc ([0-9]{1,3})\)")
_STOP_RC = re.compile(r"job exit code ([0-9]{1,3})")
_JOBFAIL = re.compile(r"^job failures: (.*)$", re.M)
_ONLY_TOTAL_FAIL = re.compile(r"^arm (wp|wc|wc-api): test total [0-9]{1,7} is not the expected [0-9]{1,7} for tier [a-z-]{1,20}: not measured$")


# #4185, #4787: the cause of a failed site add, as box-job.sh writes it. Only these words are read; the same lists are in box-job.sh and docs/engineering/conformance.md
ADD_CLASSES = ("grants-404", "grants-5xx", "grants-other", "grants-job", "ocv-status", "ocv-install", "ocv-readback", "upload", "redact", "unreachable", "install", "build-failed",
               "post-check", "incomplete", "refused", "terraform", "wrangler", "mysql", "timeout", "empty", "other")
ADD_STEPS = ("none", "build", "data-plane", "user-upload", "dispatcher", "site-wait", "grants-guard", "install", "measure", "artifact", "site-check")
ADD_REASONS = ("no-site", "not-deployed", "bad-entry", "dispatch", "moving", "edge-error", "none", "other")
_ADD_ITEM = re.compile(r"site add [a-z0-9-]{1,30} failed \(exit [0-9]{1,3}\) class=(%s) step=(%s) secs=[0-9]{1,7}(?: http=[0-9]{3} reason=(?:%s))?(?: class1=(?:%s))?"
                       % ("|".join(ADD_CLASSES), "|".join(ADD_STEPS), "|".join(ADD_REASONS), "|".join(ADD_CLASSES)), re.ASCII)
_ADD_PREFIX = re.compile(r"(?:[0-9T:.-]{1,32}Z )?(?:job FAILED: |job STORE FAILED \([^)]{0,80}\): )?", re.ASCII)


def _add_items(line):
    """(the `;` items of a box line without its time and verdict words, the index of the first site add item, its match) or None."""
    items = [i for i in line[_ADD_PREFIX.match(line).end():].split(";") if i]
    for n, item in enumerate(items):
        m = _ADD_ITEM.fullmatch(item)
        if m:
            return items, n, m
    return None


def add_first(line):
    """A box line that holds a site add failure, with that item first, so the cut to LINE_LEN does not take its words. Any other line is returned as it is."""
    found = _add_items(line)
    if not found:
        return line
    items, n, _m = found
    item = items.pop(n)
    if len(item) > LINE_LEN:
        item = item.split(" class1=")[0]
    return ";".join([item] + items)


def add_words(line):
    """(class word, step word) of the site add item that starts the line, or None."""
    m = _ADD_ITEM.match(line or "")
    return (m.group(1), m.group(2)) if m else None


def safe_line(text, n=LINE_LEN):
    """Printable ASCII only; `@`, `#` and backticks removed (no mention, no issue reference, no code-span break); `::` cannot form a workflow command; cut to n.
    The result is shown inside a code block and nowhere else (MUST 24)."""
    t = text.decode("utf-8", "replace") if isinstance(text, (bytes, bytearray)) else str(text)
    t = _BAD.sub(" ", t)
    t = _STRIP.sub("", t)
    t = re.sub(r":{2,}", ":", t)
    t = re.sub(r" +", " ", t).strip()
    return t[:n].rstrip()   # cut FIRST, strip after: a cut that lands on a space must not leave one, or safe_line(safe_line(x)) != safe_line(x) and cstate refuses the state (#3256)


def expected_total(arm, kind):
    """The totals of box-job.sh expected_total (wc-api is 244 on the DO SQL tiers, else 214)."""
    if arm == "wp":
        return 118   # the WordPress 7.2 suite pin (pins.env WP_DEVELOP_SHA); 22 at the 7.1.5 pin. Keep equal to box-job.sh expected_total.
    if arm == "wc":
        return 230
    if arm == "wc-api":
        return 244 if kind in ("b-dosql", "paid-dosql") else 214
    return 0


def _int(v, hi=10 ** 7):
    return v if isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= hi else None


def parse_conditions(text):
    """{"arms": {arm: {"expected","unexpected","skipped","flaky","duration_ms","total","want","match"}}, "jobfail": [safe strings], "none": bool}.
    Only integers and the words MATCH or MISMATCH are taken from the box; every other value is dropped. A line that does not fit the schema is not read."""
    t = text.decode("utf-8", "replace") if isinstance(text, (bytes, bytearray)) else (text or "")
    arms = {}
    for m in _STATS.finditer(t):
        try:
            d = json.loads(m.group(2))
        except ValueError:
            continue
        if not isinstance(d, dict):
            continue
        row = {k: _int(d.get(k)) for k in STATS_KEYS}
        dur = d.get("duration")
        row["duration_ms"] = int(dur) if isinstance(dur, (int, float)) and not isinstance(dur, bool) and 0 <= dur <= 10 ** 9 else None
        if None in [row[k] for k in STATS_KEYS]:
            continue
        arms[m.group(1)] = row
    for m in _TOTAL.finditer(t):
        a = arms.setdefault(m.group(1), {k: None for k in STATS_KEYS + ("duration_ms",)})
        a["total"], a["want"], a["match"] = int(m.group(2)), int(m.group(3)), m.group(5) == "MATCH"
    jf = _JOBFAIL.search(t)
    raw = jf.group(1).strip() if jf else ""
    parts = [] if raw in ("", "none") else [p.strip() for p in raw.split(";") if p.strip()]
    return {"arms": arms, "jobfail": parts, "none": raw == "none"}


_SEED_PREP_FAIL = re.compile(r"_(seed|prepare)_exit:[1-9]")
_NOT_PROVEN = re.compile(r"KEPT|STILL UP|LEFT BEHIND|NOT removed|not shown gone")
_JOBFAILED_LINE = re.compile(r"job FAILED: ")
_CUT_ITEM = re.compile(r"^arm (wp|wc|wc-api)(?::? (?:run exit 124|summarize exit [1-9][0-9]{0,2}|no report)|: test total [0-9]{1,7} is not the expected [0-9]{1,7} for tier [a-z-]{1,20}: not measured)$")


def arm_cut_only(cond, arm_secs, job_log=""):
    """The port of the kit's arm_cut_only, FAIL CLOSED: missing evidence is not a cut. True only when
    (a) at least one suite arm missed its total and each such arm ran to within CUT_SLACK_S of ARM_SECS and counted at least one test;
    (b) job.log holds `arm <a>_run_exit:124 end` for each cut arm (the time cap's own signature);
    (c) job.log has exactly one `job FAILED: ` line and every item of `cond` job failures is a cut item of a cut arm (total missed, run exit 124, summarize exit, no report);
    (d) no seed or prepare exit is non-zero (`_(seed|prepare)_exit:[1-9]`);
    (e) job.log shows no teardown that was not proven (KEPT, STILL UP, LEFT BEHIND, NOT removed, not shown gone)."""
    log = job_log.decode("utf-8", "replace") if isinstance(job_log, (bytes, bytearray)) else (job_log or "")
    missed = [a for a, r in cond["arms"].items() if a in SUITE_ARMS and r.get("match") is False]
    if not missed or not cond["jobfail"]:
        return False
    if _SEED_PREP_FAIL.search(log) or _NOT_PROVEN.search(log) or len(_JOBFAILED_LINE.findall(log)) != 1:
        return False
    cap_ms = (int(arm_secs) - CUT_SLACK_S) * 1000
    for a in missed:
        r = cond["arms"][a]
        d = r.get("duration_ms")
        ran = sum(r.get(k) or 0 for k in ("expected", "unexpected", "flaky"))
        if d is None or d < cap_ms or ran < 1 or ("arm %s_run_exit:124 end" % a) not in log:
            return False
    for p in cond["jobfail"]:
        m = _CUT_ITEM.match(p)
        if not m or m.group(1) not in missed:
            return False
    return True


def job_rc(job_log, stop_txt):
    """The exit code of the box job: job.log "finalize start (job rc N)", else STOP.txt "job exit code N", else None."""
    for blob, rx in ((job_log, _RC), (stop_txt, _STOP_RC)):
        m = rx.search(blob.decode("utf-8", "replace") if isinstance(blob, (bytes, bytearray)) else (blob or ""))
        if m:
            return int(m.group(1))
    return None


SUMMARIZE_LOGS = tuple("summarize-%s.log" % a for a in SUITE_ARMS)   # box-job.sh writes `runner.py summarize` stdout and stderr here; teardown purges it (#3319)
_SUMMARIZE_STOP = re.compile(r"^STOP: (.+)$", re.M)   # the fixed form of runner.py main: `STOP: <reason>` on stderr, exit 3


def summarize_stop(files, cause):
    """The first fixed-form STOP line of the first summarize log that has one, as `<arm> summarize STOP: <reason>` through safe_line, or "" (#3319). The reason is box text: only safe_line output leaves here.
    `cause` is the STOP.txt and job.log text: an arm's line is used only when that text names the arm's summarize exit ("arm wp summarize exit 3"), so a box that stopped for another cause (NODE_V18, a wc arm failure) keeps its own line (#3347)."""
    for a, n in zip(SUITE_ARMS, SUMMARIZE_LOGS):
        if ("arm %s summarize exit" % a) not in cause:
            continue
        m = _SUMMARIZE_STOP.search(_text(files.get(n, b"")))
        if m:
            return safe_line("%s summarize STOP: %s" % (a, m.group(1)))
    return ""


def _text(b):
    return b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) else (b or "")


def _last_line(job_log):
    lines = [x for x in _text(job_log).splitlines() if x.strip()]
    for x in reversed(lines):
        if "FAILED" in x or "STOP" in x:
            return x
    return lines[-1] if lines else ""


# N18: the recording setting of each suite arm run, as the box states it in conditions.txt. The box validates it to on or off; anything else here is "unknown", never a guess.
RECORDING_WORDS = ("on", "off", "unknown")
# The tier part is one of the words of box-job.sh PF_TIER_VAL; one of them holds a space.
_RECORDING = re.compile(r"  arm (?:wp|wc|wc-api) PF_TIER=(?:WfP|Hyperdrive|Paid DO) recording=(on|off)", re.ASCII)


def recording_words(arms, text):
    """{arm: word}. A word only when each line of the arm has the fixed shape and all say the same."""
    t = text.decode("utf-8", "replace") if isinstance(text, (bytes, bytearray)) else (text or "")
    out = {}
    for arm in arms:
        got = [_RECORDING.fullmatch(line) for line in t.split("\n") if line.startswith("  arm %s PF_TIER=" % arm)]
        words = {m.group(1) if m else "unknown" for m in got}
        out[arm] = words.pop() if len(words) == 1 else "unknown"
    return out


def classify_end(ctx):
    """The suite verdict of a box (_classify_suite, unchanged by the latency arm), plus the latency verdict when the job asked for that arm. The latency verdict is its own channel
    (TM-LT1218 MUST 22): a clean suite box whose latency arm failed is still `done` with its suite rows, and a latency failure is never a job failure."""
    out = _classify_suite(ctx)
    if LAT.ARM in (ctx.get("arms") or []):
        out["latency"] = LAT.box_verdict(deadline=bool(ctx.get("deadline")), scan=ctx.get("scan"), files=ctx.get("files"))
    if not ctx.get("deadline") and ctx.get("scan") == "release":   # pagefeather#4939: where the box and the site ran; it never changes `end`, `code` or a verdict
        where = WH.values((ctx.get("files") or {}).get("conditions.txt"))
        if where is not None:
            out["where"] = where
    suite = [a for a in FL.SUITE_ARMS if a in (ctx.get("arms") or [])]
    if suite:   # the failing test names (#3215): their own channel too, read only from a released box; it never changes `end` or `code`
        out["failures"] = FL.box_verdict(suite, deadline=bool(ctx.get("deadline")), scan=ctx.get("scan"), files=ctx.get("files"))
        out["repeats"] = RR.box_verdict(out["failures"], ctx.get("files"), bool(ctx.get("deadline")), ctx.get("scan"))   # #4732: a count only for a name of the first report
        released = not ctx.get("deadline") and ctx.get("scan") == "release"
        out["recording"] = recording_words(suite, (ctx.get("files") or {}).get("conditions.txt") if released else None)
    return out


def _classify_suite(ctx):
    """ctx: {"deadline": bool, "scan": "release"|"hold", "status": "done"|"FAILED"|"running", "kind": site kind, "arm_secs": int, "arms": [requested arms],
             "files": {"conditions.txt": bytes, "STOP.txt": bytes, "job.log": bytes}}  (files only when the scan released them)
    Returns {"end", "code", "line", "arms", "rc"}. `line` is safe_line text or "" and `arms` holds integers only."""
    out = {"end": "defect", "code": "UNCLASSIFIED", "line": "", "arms": {}, "rc": None}
    if ctx.get("deadline"):
        out.update(end="deadline", code="DEADLINE")
        return out   # MUST 27: nothing is read from the box
    if ctx.get("scan") != "release":
        out.update(end="defect", code="SCAN_HIT")
        return out   # the hits are family names and counts, kept by the caller; no byte of the output is shown
    files = ctx.get("files") or {}
    cond = parse_conditions(files.get("conditions.txt", b""))
    out["arms"] = {a: {k: v for k, v in r.items() if v is not None} for a, r in cond["arms"].items()}
    stop, log = files.get("STOP.txt", b""), files.get("job.log", b"")
    out["rc"] = job_rc(log, stop)
    status = ctx.get("status")
    if status == "done" and not stop and out["rc"] in (0, None) and not cond["jobfail"]:
        want = [a for a in ctx.get("arms", []) if a in SUITE_ARMS]
        if all(cond["arms"].get(a, {}).get("match") for a in want):
            out.update(end="done", code="DONE")
            return out
    text = _text(stop) + "\n" + _text(log)
    out["line"] = summarize_stop(files, text) or safe_line(add_first(_text(stop).splitlines()[0] if _text(stop).strip() else _last_line(log)))   # #3319: a setup STOP of summarize is the cause, and teardown purges its log
    if arm_cut_only(cond, ctx.get("arm_secs") or 0, log):
        out.update(end="arm_cut", code="ARM_CUT")
        return out
    measured = any(r.get("total") is not None for r in cond["arms"].values())
    rc = out["rc"]
    if NODE_OLD.search(text):
        out.update(end="defect", code="NODE_V18")
    elif rc in DEFECT_RC:
        out.update(end="defect", code=DEFECT_RC[rc])
    elif not measured and (rc in TRANSIENT_RC or GRANTS_404.search(text)):
        out.update(end="transient", code=TRANSIENT_RC.get(rc, "GRANTS_404"))
    else:
        out.update(end="defect", code="UNCLASSIFIED" if measured or rc is None else "MEASURED_FAILURE")
    return out
