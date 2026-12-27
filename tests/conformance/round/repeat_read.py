#!/usr/bin/env python3
"""The reading side of the repeat runs in COLLECT (#4732, epic #4733; TM-RP1226 N8 to N12, SM-11, SM-12). Pure functions, no cloud call. classify.py, collect.py, collect_io.py,
cstate.py and verdict.py call them.

  read_arm(data, arm, first)        repeats-<arm>.json of one box -> {"state", "rows"}: one row for each name of the signed FIRST failure names, never a name of the file
  box_verdict(failures, files)      every suite arm of one box, against the failures verdict of the same box
  seal / open_signed / object_key   the signed object of one box: its own HMAC domain and cap, the run id and stem inside (the primitives of cstate.py)
  counts / counts_ok                what the 64 KiB collect state may keep: integers and a closed word
  round_input, for_compare, decide  the input of name_baseline.compare, which is the one place of the rule
  report_lines                      every first failure with its repeat result, also when each repeat passed

The box file is untrusted. A row has a count only for reason "ok" with runs 5 and passed 0 to 5; every other row is "not repeated" with a word of ROW_REASONS. COLLECT decides
from the baseline of its own checkout which names needed a count: the box words "hint" and "over-name-cap", and `evidence`, change nothing. `unreadable` is read and not used.

The box redacts report-<arm>.json and repeats-<arm>.json as TEXT, after it counted from the raw report. A test title can so have two spellings. Both sides are compared after
redact.redact_text ran over each decoded name part and the rest of a masked value was cut off (_key). A part after one that holds curl or wget gets the same user flag mask,
because the box saw both on one line. Two first names that then read the same get no count.

The join has limits. Each one reads "not repeated", which blocks, and gives no count:
  - a known secret VALUE that was masked in one of the two files and not in the other: COLLECT cannot make that mask;
  - a mask that crosses a name part, or two entries. The box writes one entry on each line. A file with its entries on one line can get a mask from a curl or wget word in one
    entry and a user flag in a later one, which the report does not have; the names of those entries read "no-entry";
  - a part with a word run over RUN_MAX, or a white space run over SPACE_MAX, that redaction changed: it is not given to redact_text, so it matches only as written. The bound
    is this module's own: it does not rest on the cost of the patterns of redact.py;
  - two names that the box file holds with one spelling (they differ only in a masked value): the file has a name two times, so each name of that arm has no count.

One read has a bound on the work of redact_text: RUN_MAX, SPACE_MAX and WORK_MAX. A file over WORK_MAX is REFUSED, so each name of that arm has no count. The file and the
first names share that bound, and the first names come from the box report: a box can get its own arm REFUSED through test titles alone. That blocks.
Stdlib only; runs under `python3 -I`.
"""
import hmac
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "..", "ci"))
sys.path.insert(0, os.path.dirname(HERE))
import cstate as CS  # noqa: E402
import failure_rows as FR  # noqa: E402
import failures as FL  # noqa: E402
import name_baseline as NB  # noqa: E402
import record as REC  # noqa: E402
import redact as RD  # noqa: E402
from kinds import Refused, STEM_RE  # noqa: E402

RUNS = NB.REPEATS
SCHEMA = 1
EVIDENCE = ("ran", "not-run")
# The words the box may write (repeats.py of the box part).
BOX_REASONS = ("ok", "over-name-cap", "no-location", "hint", "short", "ambiguous", "bad-recording", "no-report", "not-started")
# Why a whole file gives no count. READ is the one state with counts.
STATES = ("READ", "NO_REPORT", "NO_FILE", "TOO_LARGE", "REFUSED", "DEADLINE", "SCAN_HOLD")
_FILE_REASON = {s: s.lower().replace("_", "-") for s in ("NO_FILE", "TOO_LARGE", "REFUSED", "DEADLINE", "SCAN_HOLD")}
# box_verdict makes no row for DEADLINE or SCAN_HOLD (the first verdict then has no name); the two words stay, so that each state has one.
ROW_REASONS = BOX_REASONS + ("no-entry", "bad-count") + tuple(_FILE_REASON.values())
# One entry for each first failure name, FR.MAX_NAMES at most, each at most FR.MAX_NAME escaped characters: about 510 KiB with every backslash doubled.
FILE_MAX = 1024 * 1024
DOMAIN = b"pf-conformance-repeats-v1"
MAX_BYTES = len(FL.SUITE_ARMS) * FR.MAX_NAMES * (2 * FR.MAX_NAME + 96) + 4096
RUN_MAX = 64   # the longest run of letters, digits, _ . - in a name part that redact_text gets
# The work count below assumes short white space and short word runs. A pattern of redact.py that reads a long run from many of its starts costs more than the count says;
# the two caps keep that cost small whatever the patterns are.
SPACE_MAX = 8
_LONG_RUN = re.compile(r"[\w.-]{%d}|\s{%d}" % (RUN_MAX + 1, SPACE_MAX + 1))
_RUN = re.compile(r"[\w.-]+")
# A run that holds a secret word is counted as if its cost were the square of its length: a bound that does not rest on how redact.py reads it. So one read counts length x length
# of each such run that it gives to redact_text, over the file and the first names, and stops at WORK_MAX. The number is work, not seconds.
SECRET_WORDS = r"password|passwd|pwd|secret|token|api[_-]?key|consumer[_-]?key"
_SECRET_WORD = re.compile("(?i)" + SECRET_WORDS)
WORK_MAX = 4_000_000
# What is left of a value after its mask. The box file holds the ESCAPED name, so there the mask stops at the backslash of an escape; in the report it takes the whole value.
_MASK_REST = re.compile(r"\*\*\*[^\"'\s,;&}\])\\]+")
_CURL_WORD = re.compile(r"(?i)\b(?:curl|wget)\b")   # redact.py masks a user flag only after one of these words on the same line
CLASS_LISTS = ("new", "unstable", "known", "by_design", "now_passing")
_LABELS = {"new": "New", "unstable": "Unstable", "known": "Known", "by_design": "By design", "now_passing": "Now passing"}


def member(arm):
    return "repeats-%s.json" % arm


MEMBERS = tuple(member(a) for a in FL.SUITE_ARMS)


class _OverWork(Exception):
    """Not a ValueError: _key must not turn it into a name that matches only as written."""


def _int(x):
    return type(x) is int   # a bool is not an integer


def _masked(part, curl, work):
    """curl: an earlier part of the name holds curl or wget. The box file has the whole name on one line, the report one line for each title. work: [what is left of WORK_MAX]."""
    body = json.dumps(FR.decode_name(part), ensure_ascii=False)[1:-1]   # the form the report file holds
    if _LONG_RUN.search(body):
        raise ValueError("long run")
    work[0] -= sum(len(run) ** 2 for run in _RUN.findall(body) if _SECRET_WORD.search(run))
    if work[0] < 0:
        raise _OverWork()
    head = "curl " if curl else ""
    text, _ = RD.redact_text(head + body)
    return FR.encode_name(_MASK_REST.sub("***", json.loads('"%s"' % text[len(head):])))


def _key(name, work):
    """One spelling for a name before and after redaction. A name that cannot be given that spelling is its own key: it matches only as written."""
    try:
        out, curl = [], False
        for p in name.split(" > "):
            out.append(_masked(p, curl, work))
            curl = curl or _CURL_WORD.search(FR.decode_name(p)) is not None
        return " > ".join(out)
    except (ValueError, OverflowError):
        return name


def _entries(data, arm, work):
    """{key: (runs, passed, reason)} of one file. Raises ValueError on anything outside the closed schema."""
    doc = json.loads(bytes(data).decode("utf-8"), object_pairs_hook=REC._no_dup_pairs, parse_constant=REC._no_const)
    if not (isinstance(doc, dict) and set(doc) == {"schema", "arm", "recording", "evidence", "unreadable", "names"}
            and _int(doc["schema"]) and doc["schema"] == SCHEMA and doc["arm"] == arm and doc["recording"] == "off" and doc["evidence"] in EVIDENCE
            and _int(doc["unreadable"]) and 0 <= doc["unreadable"] <= 9999 and isinstance(doc["names"], list) and len(doc["names"]) <= FR.MAX_NAMES):
        raise ValueError("schema")
    out = {}
    for e in doc["names"]:
        if not (isinstance(e, dict) and set(e) == {"name", "runs", "passed", "reason"} and isinstance(e["name"], str) and 0 < len(e["name"]) <= 2 * FR.MAX_NAME
                and e["reason"] in BOX_REASONS and _int(e["runs"]) and _int(e["passed"])):
            raise ValueError("entry")
        key = _key(e["name"], work)
        if key in out:
            raise ValueError("duplicate name")
        out[key] = (e["runs"], e["passed"], e["reason"])
    return out


def _row(name, runs=0, passed=0, reason="no-entry"):
    return {"name": name, "runs": runs, "passed": passed, "reason": reason}


def _counted_row(name, got):
    if got is None:
        return _row(name)
    runs, passed, reason = got
    if reason != "ok":
        return _row(name, reason=reason)   # a cut run keeps the runs it saw in the box file ("short"): they are no count
    if runs != RUNS or not 0 <= passed <= RUNS:
        return _row(name, reason="bad-count")
    return _row(name, runs, passed, reason)


def read_arm(data, arm, first):
    """data: the bytes of repeats-<arm>.json or None. first: the failure names of the SIGNED first report of the same box and arm. The size cap is checked before the parse."""
    first = sorted(set(first))
    state, got, keys, work = "READ", {}, [], [WORK_MAX]
    if data is None:
        state = "NO_FILE"
    elif len(data) > FILE_MAX:
        state = "TOO_LARGE"
    else:
        try:
            got = _entries(data, arm, work)
            keys = [_key(n, work) for n in first]
        except (ValueError, TypeError, RecursionError, MemoryError, _OverWork):
            state = "REFUSED"
    if state != "READ":
        return {"state": state, "rows": [_row(n, reason=_FILE_REASON[state]) for n in first]}
    return {"state": state, "rows": [_counted_row(n, got.get(k)) if keys.count(k) == 1 else _row(n, reason="ambiguous") for n, k in zip(first, keys)]}


def box_verdict(failures, files, deadline=False, scan="release"):
    """failures: the failures verdict of the box (failures.box_verdict). files: its released members; `<member>.bad` marks an oversize or repeated one, `<member>.held` one that the
    scan did not release."""
    files = files or {}
    out = {}
    for arm, sec in failures.items():
        if deadline or scan != "release":
            state = "DEADLINE" if deadline else "SCAN_HOLD"
            out[arm] = {"state": state, "rows": [_row(n, reason=_FILE_REASON[state]) for n in sec["names"]]}
        elif sec["state"] != FR.READ:
            out[arm] = {"state": "NO_REPORT", "rows": []}
        elif files.get(member(arm) + ".bad"):
            out[arm] = {"state": "REFUSED", "rows": [_row(n, reason="refused") for n in sec["names"]]}
        elif files.get(member(arm) + ".held"):
            out[arm] = {"state": "SCAN_HOLD", "rows": [_row(n, reason=_FILE_REASON["SCAN_HOLD"]) for n in sec["names"]]}
        else:
            out[arm] = read_arm(files.get(member(arm)), arm, sec["names"])
    return out


def rows_ok(rows):
    """Sorted unique valid names, closed words, and a count only with reason "ok"."""
    if not isinstance(rows, list) or len(rows) > FR.MAX_NAMES:
        return False
    for r in rows:
        if not (isinstance(r, dict) and set(r) == {"name", "runs", "passed", "reason"} and FR.valid_name(r["name"]) and r["reason"] in ROW_REASONS
                and _int(r["runs"]) and _int(r["passed"])):
            return False
        if not (r["runs"] == RUNS and 0 <= r["passed"] <= RUNS if r["reason"] == "ok" else r["runs"] == 0 and r["passed"] == 0):
            return False
    names = [r["name"] for r in rows]
    return names == sorted(set(names))


def _arm_ok(a):
    """One arm: NO_REPORT has no row, and a state with no counts has only its own word in each row."""
    if not (isinstance(a, dict) and set(a) == {"state", "rows"} and a["state"] in STATES and rows_ok(a["rows"])):
        return False
    if a["state"] == "NO_REPORT":
        return not a["rows"]
    return a["state"] == "READ" or all(r["reason"] == _FILE_REASON[a["state"]] for r in a["rows"])


def verdict_ok(v):
    return isinstance(v, dict) and bool(v) and set(v) <= set(FL.SUITE_ARMS) and all(_arm_ok(a) for a in v.values())


def object_key(run_id, stem):
    if not isinstance(run_id, str) or REC.RUN_ID_RE.fullmatch(run_id) is None or not isinstance(stem, str) or STEM_RE.fullmatch(stem) is None:
        raise Refused("REPEATS_KEY", "the repeats object key needs a run id and a stem")
    return "%s%s/repeats-%s.json" % (REC.RECORD_PREFIX, run_id, stem)


def seal(run_id, stem, verdict, key):
    """The signed object of one box. Refuses a verdict that is not well formed or an object over MAX_BYTES."""
    object_key(run_id, stem)
    if not verdict_ok(verdict):
        raise Refused("REPEATS_VERDICT", "the repeats verdict is not well formed")
    body = {"v": 1, "run_id": run_id, "stem": stem, "arms": verdict}
    out = CS._canon({"state": body, "mac": CS._mac(REC._key_bytes(key), body, DOMAIN)})
    if len(out) > MAX_BYTES:
        raise Refused("REPEATS_BIG", "the repeats object is over the size cap")
    return out


def open_signed(data, key, run_id, stem):
    """The verdict of one box, verified: the size, the mac (its own domain), the run, the stem and the schema. Raises Refused; never returns a half-read object."""
    object_key(run_id, stem)
    k = REC._key_bytes(key)
    if not isinstance(data, (bytes, bytearray)) or len(data) > MAX_BYTES:
        raise Refused("REPEATS_SIZE", "the repeats object is not bytes or is over the size cap")
    try:
        env = json.loads(bytes(data).decode("utf-8"), object_pairs_hook=REC._no_dup_pairs, parse_constant=REC._no_const)
        ok = isinstance(env, dict) and set(env) == {"state", "mac"} and isinstance(env["mac"], str) and isinstance(env["state"], dict)
        want = CS._mac(k, env["state"], DOMAIN) if ok else ""
    except (ValueError, UnicodeDecodeError, RecursionError, TypeError):
        raise Refused("REPEATS_PARSE", "the repeats object is not valid JSON") from None
    if not ok or not hmac.compare_digest(want.encode("ascii"), env["mac"].encode("utf-8", "replace")):
        raise Refused("REPEATS_MAC", "the repeats object signature does not verify")
    b = env["state"]
    if set(b) != {"v", "run_id", "stem", "arms"} or not _int(b["v"]) or b["v"] != 1 or b["run_id"] != run_id or b["stem"] != stem or not verdict_ok(b["arms"]):
        raise Refused("REPEATS_BODY", "the repeats object is for another box or is not well formed")
    return b["arms"]


def counts(v):
    return {a: {"state": s["state"], "names": len(s["rows"]), "counted": sum(r["reason"] == "ok" for r in s["rows"])} for a, s in v.items()}


def counts_ok(c):
    if not isinstance(c, dict) or not c or not set(c) <= set(FL.SUITE_ARMS):
        return False
    return all(isinstance(s, dict) and set(s) == {"state", "names", "counted"} and s["state"] in STATES and _int(s["names"]) and _int(s["counted"])
               and 0 <= s["counted"] <= s["names"] <= FR.MAX_NAMES for s in c.values())


def for_compare(rows):
    """{name: (runs, failed runs)}, the `repeats` of name_baseline.compare. A row with no count is left out, and compare reads that as not repeated."""
    return {r["name"]: (r["runs"], r["runs"] - r["passed"]) for r in rows if r["reason"] == "ok"}


def round_input(boxes):
    """{(tier, arm): rows} from the LATEST box of each job (the same choice as verdict.make). boxes: {stem: {"job", "repeats": verdict or None}}."""
    latest = {}
    for stem, b in sorted(boxes.items()):
        if b["job"] not in latest or int(stem[-2:]) > int(latest[b["job"]][0][-2:]):
            latest[b["job"]] = (stem, b)
    return {(job, arm): a["rows"] for job, (_stem, b) in latest.items() for arm, a in (b.get("repeats") or {}).items()}


def decide(baseline, tier, arm, section, rows):
    """name_baseline.compare on the signed first names of one arm (`section`) with the counts of its rows."""
    return NB.compare(baseline, tier, arm, section["state"], section["names"], section["unreadable"], for_compare(rows))


def report_lines(arms, cap):
    """(lines, names not listed). arms: the arm entries of the verdict, each with "repeats" (rows) and "errors" (#4807). One line for each name of each class, `cap` at most over all arms.
    A blocking name takes its place in the cap before any other; the lines stay grouped by class. A name is in the escaped form and in a code span; the rest is fixed words
    and integers."""
    listed = [(k, i, name) for k in CLASS_LISTS for i, e in enumerate(arms) for name in e[k]]
    keep = set(sorted(listed, key=lambda x: x[2] not in arms[x[1]]["blocking"])[:cap])   # a stable sort: the class and arm order stays inside each half
    lines = []
    for k in CLASS_LISTS:
        block = []
        for i, e in enumerate(arms):
            got = {r["name"]: r for r in e["repeats"]}
            errors = {x["name"]: x["error"] for x in e.get("errors", [])}
            for name in e[k]:
                if (k, i, name) not in keep:
                    continue
                marks = ["blocks"] if name in e["blocking"] else []
                row = got.get(name)
                if row is not None and row["reason"] == "ok":
                    marks.append("%d of %d repeats passed" % (row["passed"], RUNS))
                    if name in errors:
                        marks.append(errors[name])
                elif k in ("new", "unstable"):
                    marks.append("not repeated: %s" % (row["reason"] if row else "unread"))   # no row: no repeat result of this box was read
                block.append("- `%s %s` `%s`%s" % (e["tier"], e["arm"], name, (" (%s)" % ", ".join(marks)) if marks else ""))
        if block:
            lines += ["", "%s:" % _LABELS[k]] + block
    return lines, len(listed) - len(keep)
