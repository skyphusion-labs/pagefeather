#!/usr/bin/env python3
"""The failure summary of one box and one round (#4176, TM-RP1226 N13 to N17).

Three steps, in the order the data moves. The box writes step 1 (summary_box.py); COLLECT runs step 2 (collect.py) and step 3 (results.py).
  1. extract(report bytes): on the box, a pure read of one Playwright JSON report into the box form `summary-<arm>.json`. It runs code of the sha
     under test, so it proves nothing: it only keeps raw data on the box.
  2. read_box(files, arms): in the collect job, from the workflow's commit. Strict keys and bounds, then every mask again. It never raises.
     seal_summary / open_summary: the signed object of one box, in the style of cstate.seal_failures, with its own HMAC domain.
  3. summary_file(...): the job that opens the results PR. The strict check again, then the bytes of the committed file (failure_summary_rows.py).
A summary never changes a verdict, a row, a count or the teardown (N17): a box that cannot give one reads as a state from a closed list.
A JSON report holds no request. request_rows is for the reader of the recording, which is not written: until then a failure has no request row.
Stdlib only; runs under `python3 -I`.
"""
import hashlib
import hmac
import json
import os
import re
import sys
import time
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "..", "ci"))
import failure_rows as FR  # noqa: E402
import failure_summary_rows as SR  # noqa: E402
import failure_text as FT  # noqa: E402
import redact as RD  # noqa: E402
import failures as FL  # noqa: E402
import record as REC  # noqa: E402
from kinds import Refused, STEM_RE  # noqa: E402

DOMAIN = b"pf-conformance-summary-v1"
MAX_BYTES = SR.MAX_BYTES          # the box file and the signed object of one box
_RAW_TEXT = 100000                # a box form text or path longer than this is not a box form
ARM_BUDGET_S = 30                 # the masks of one box form take no longer: the collect job goes on to the teardown (N17)
RECORD_BUDGET_S = 5       # all records of one box file, the repeats included (#4808): a slow mask costs records, never the summary (the job kills the step after 30 s)


class Records:
    """The records of #4808 of one box file, and the time that is left for them."""

    def __init__(self, left=RECORD_BUDGET_S):
        self.left = left

    def of(self, message, forms):
        """(record, masks in its element lines). After the time: no fingerprint and no line."""
        if self.left <= 0:
            return {"sha": "unread", "length": None, "elements": []}, 0
        start = time.perf_counter()
        sha, length = FT.fingerprint(message, forms)
        elements, masked = FT.element_lines(message, forms)
        self.left -= time.perf_counter() - start
        return {"sha": sha, "length": length, "elements": elements}, masked


def member(arm):
    return "summary-%s.json" % arm


MEMBERS = tuple(member(a) for a in FL.SUITE_ARMS)   # the out.tgz members COLLECT reads for this file (collect_io._read_members)


def _canon(o):
    return json.dumps(o, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode("ascii")


def _ranged(x, lo, hi):
    return x if type(x) is int and lo <= x <= hi else None


def request_rows(raw, site_host, forms=()):
    """raw: (method, url, status, ms) tuples in time order. Returns (rows, other, masked): the last MAX_REQUESTS requests to the site, and one count of the rest.
    No host, scheme, port, query or fragment is in a row. A method, status or time out of range drops the row."""
    rows, other, masked = [], 0, 0
    for method, url, status, ms in raw:
        try:
            u = urllib.parse.urlsplit(url)
            host = u.hostname
        except (ValueError, TypeError, AttributeError):
            host = None
        if not host or host != site_host.lower():
            other += 1
            continue
        if method not in SR.METHODS or not (type(status) is int and (status == 0 or 100 <= status <= 599)) or _ranged(ms, 0, SR.MAX_REQ_MS) is None:
            continue
        path, n = FT.clean_path(u.path, forms)
        masked += n
        rows.append({"method": method, "path": path, "status": status, "ms": ms})
    return rows[-SR.MAX_REQUESTS:], min(other, SR.MAX_COUNT), masked


def _place(result, spec_file):
    """(line, column) of the failed line IN THE SPEC FILE the name holds, or (None, None). A line of a helper file is not written: the file of it is not published."""
    want = "/" + spec_file
    err = result.get("error") if isinstance(result.get("error"), dict) else {}
    for loc in (result.get("errorLocation"), err.get("location")):
        if isinstance(loc, dict) and isinstance(loc.get("file"), str) and ("/" + loc["file"]).endswith(want):
            return _ranged(loc.get("line"), 1, SR.MAX_LINE), _ranged(loc.get("column"), 1, SR.MAX_COLUMN)
    stack = err.get("stack")
    if isinstance(stack, str):
        m = re.search(re.escape(want) + r":([0-9]{1,6}):([0-9]{1,4})(?![0-9])", "/" + stack[:20000])
        if m:
            return _ranged(int(m.group(1)), 1, SR.MAX_LINE), _ranged(int(m.group(2)), 1, SR.MAX_COLUMN)
    return None, None


def _failure(name, spec_file, test, run, forms, records):
    res = test.get("results")
    res = res[-1] if isinstance(res, list) and res and isinstance(res[-1], dict) else {}
    err = res.get("error") if isinstance(res.get("error"), dict) else {}
    message = next((err[k] for k in ("message", "value", "stack") if isinstance(err.get(k), str) and err[k].strip()), "")
    text, masked = FT.clean_text(message, forms)
    full, hidden = records.of(message, forms)
    masked += hidden
    line, column = _place(res, spec_file)
    dur = res.get("duration")
    ms = _ranged(int(dur), 0, SR.MAX_MS) if type(dur) in (int, float) and 0 <= dur <= SR.MAX_MS else None
    return {"name": name, "class": FT.classify(res.get("status"), message), "line": line, "column": column, "ms": ms, "run": run,
            "text": "" if text == "(none)" else text, "other": 0, "requests": [], "repeats": [],
            "full": full}, masked


def extract(data, run=0, forms=(), records=None):
    """One Playwright JSON report to the box form, or None when the report is not one (failures.read_report is the one judge of its shape)."""
    if FL.read_report(data)["state"] != FR.READ or not (type(run) is int and 0 <= run <= SR.MAX_RUN):
        return None
    found, over = {}, 0
    stack = [(s, ()) for s in reversed(json.loads(bytes(data).decode("utf-8"))["suites"])]
    while stack:
        suite, chain = stack.pop()
        here = chain + (suite["title"],)
        for spec in suite.get("specs", []):
            bad = [t for t in spec["tests"] if isinstance(t, dict) and t.get("status") == "unexpected"]
            if not bad:
                continue
            name = FL._spec_name(spec.get("file"), here, spec.get("title"))
            if name is None or not FR.valid_name(name) or name in found:
                over += len(bad)
            else:
                found[name] = (spec["file"], bad[0])
                over += len(bad) - 1
        stack.extend((s, here) for s in reversed(suite.get("suites", [])))
    failures, masked, records = [], 0, records or Records()
    for name in sorted(found)[:SR.MAX_FAILURES]:
        f, n = _failure(name, found[name][0], found[name][1], run, forms, records)
        failures.append(f)
        masked += n
    over += max(0, len(found) - SR.MAX_FAILURES)
    return {"v": 1, "failures": failures, "over": min(over, SR.MAX_COUNT), "masked": min(masked, SR.MAX_COUNT)}


def _in_time(stop):
    if time.monotonic() > stop:
        raise ValueError("time")


def _box_full(row, forms, stop):
    """The record of a box row (#4808), with each element line masked again and a fingerprint that is a value of the job replaced by the word `secret`.
    Returns (row, masked); a row without one stays as it is."""
    if "full" not in row:   # a box of an older commit
        return row, 0
    full = row["full"]
    if not isinstance(full, dict) or set(full) != SR.FULL_KEYS or not isinstance(full["elements"], list) or len(full["elements"]) > FT.ELEMENTS \
            or not all(isinstance(t, str) and len(t) <= _RAW_TEXT for t in full["elements"]):
        raise ValueError("full")
    elements, masked = [], 0
    for t in full["elements"]:
        _in_time(stop)
        text, n = FT.clean_text(t, forms)
        elements.append(text)
        masked += n
    full = dict(full, elements=elements)
    if isinstance(full["sha"], str) and RD.mask_values(full["sha"], forms)[1]:
        full, masked = dict(full, sha="secret", length=None), masked + 1
    return dict(row, full=full), masked


def _box_section(data, forms):
    """One box form to a strict section. Raises ValueError on a key, type or bound the form does not allow, or when the masks pass ARM_BUDGET_S; the text and the paths are masked here, not judged."""
    stop = time.monotonic() + ARM_BUDGET_S
    obj = json.loads(data.decode("utf-8"), object_pairs_hook=REC._no_dup_pairs, parse_constant=REC._no_const)
    if not isinstance(obj, dict) or set(obj) != {"v", "failures", "over", "masked"} or type(obj["v"]) is not int or obj["v"] != 1 or type(obj["masked"]) is not int or not 0 <= obj["masked"] <= SR.MAX_COUNT:
        raise ValueError("form")
    if not isinstance(obj["failures"], list) or len(obj["failures"]) > SR.MAX_FAILURES:
        raise ValueError("failures")
    masked, out = obj["masked"], []
    for f in obj["failures"]:
        if isinstance(f, dict) and "repeats" not in f:   # a box of an older commit
            f = dict(f, repeats=[])
        if not isinstance(f, dict) or set(f) - {"full"} != SR.FAILURE_KEYS or not isinstance(f["repeats"], list) or len(f["repeats"]) > SR.MAX_RUN or not isinstance(f["text"], str) or len(f["text"]) > _RAW_TEXT \
                or not isinstance(f["requests"], list) or len(f["requests"]) > SR.MAX_REQUESTS:
            raise ValueError("failure")
        _in_time(stop)
        text, n = FT.clean_text(f["text"], forms)
        masked += n
        reqs = []
        for r in f["requests"]:
            if not isinstance(r, dict) or set(r) != SR.REQUEST_KEYS or not isinstance(r["path"], str) or len(r["path"]) > _RAW_TEXT or re.search(r"[?#%=&@:]", r["path"]):
                raise ValueError("request")
            _in_time(stop)
            path, n = FT.clean_path(r["path"], forms)
            masked += n
            reqs.append(dict(r, path=path))
        f, n = _box_full(f, forms, stop)
        masked += n
        again = []
        for r in f["repeats"]:
            if not isinstance(r, dict) or set(r) - {"full"} != set(SR.REPEAT_KEYS) or not isinstance(r["text"], str) or len(r["text"]) > _RAW_TEXT:
                raise ValueError("repeat")
            _in_time(stop)
            line, n = FT.clean_text(r["text"], forms)
            masked += n
            r, n = _box_full(r, forms, stop)
            masked += n
            again.append(dict(r, text="" if line == "(none)" else line))
        out.append(dict(f, text="" if text == "(none)" else text, requests=reqs, repeats=again))
    sec = {"state": SR.READ, "failures": sorted(out, key=lambda f: str(f["name"])), "over": obj["over"], "masked": min(masked, SR.MAX_COUNT)}
    if not SR.section_ok(sec):
        raise ValueError("section")
    return sec


def read_box(files, arms, names, deadline=False, scan="release", forms=()):
    """files: the released members of the box; arms: the suite arms of the job; names: failures.box_verdict of the SAME box; forms: redact.all_forms of the values this job holds.
    One section per arm. NEVER raises (N17). A section that does not agree with the names of its arm (SR.agreement) is REFUSED.
    The precedence is that of the suite end: a deadline or a held scan reads nothing from the box."""
    out = {}
    for arm in [a for a in FL.SUITE_ARMS if a in arms]:
        if deadline or scan != "release":
            out[arm] = SR.no_read("DEADLINE" if deadline else "SCAN_HOLD")
            continue
        try:
            data = (files or {}).get(member(arm))
            if (files or {}).get(member(arm) + ".bad"):
                out[arm] = SR.no_read("REFUSED")
            elif (files or {}).get(member(arm) + ".held"):
                out[arm] = SR.no_read("SCAN_HOLD")
            elif data is None:
                out[arm] = SR.no_read("NO_SUMMARY")
            elif len(data) > MAX_BYTES:
                out[arm] = SR.no_read("OVER_CAP")
            else:
                sec = _box_section(bytes(data), forms)
                out[arm] = SR.no_read("REFUSED") if SR.agreement(sec, (names or {}).get(arm)) else sec
        except Exception:   # noqa: BLE001 - N17: whatever a box wrote, the summary is a state and nothing else changes
            out[arm] = SR.no_read("REFUSED")
    return out


def summary_key(run_id, stem):
    if not isinstance(run_id, str) or REC.RUN_ID_RE.fullmatch(run_id) is None or not isinstance(stem, str) or STEM_RE.fullmatch(stem) is None:
        raise Refused("SUMMARY_KEY", "the summary object key needs a run id and a stem")
    return "%s%s/summary-%s.json" % (REC.RECORD_PREFIX, run_id, stem)


def _arms_ok(arms):
    return isinstance(arms, dict) and bool(arms) and set(arms) <= set(FL.SUITE_ARMS) and all(SR.section_ok(s) for s in arms.values())


def _mac(key, body):
    return hmac.new(key, DOMAIN + b"\x00" + _canon(body), hashlib.sha256).hexdigest()


def seal_summary(run_id, stem, arms, key):
    """The signed object of one box. Over MAX_BYTES the records of #4808 go first, then the repeat lines, then the largest sections become OVER_CAP until it fits."""
    summary_key(run_id, stem)
    if not _arms_ok(arms):
        raise Refused("SUMMARY_SECTIONS", "the summary sections are not well formed")
    k, arms = REC._key_bytes(key), dict(arms)
    while True:
        body = {"v": 1, "run_id": run_id, "stem": stem, "arms": arms}
        out = _canon({"state": body, "mac": _mac(k, body)})
        if len(out) <= MAX_BYTES:
            return out
        if any("full" in r for s in arms.values() for f in s["failures"] for r in [f] + f["repeats"]):
            arms = {a: SR.without_full(s) for a, s in arms.items()}
            continue
        if any(f["repeats"] for s in arms.values() for f in s["failures"]):
            arms = {a: SR.without_repeats(s) for a, s in arms.items()}
            continue
        arms[max(sorted(arms), key=lambda a: len(_canon(arms[a])))] = SR.no_read("OVER_CAP")


def open_summary(data, key, run_id, stem):
    """The sections of one box, verified: the size, the mac, the run, the stem and the strict check. Raises Refused; never returns a half-read object."""
    summary_key(run_id, stem)
    k = REC._key_bytes(key)
    if not isinstance(data, (bytes, bytearray)) or len(data) > MAX_BYTES:
        raise Refused("SUMMARY_SIZE", "the summary object is not bytes or is over the size cap")
    try:
        env = json.loads(bytes(data).decode("utf-8"), object_pairs_hook=REC._no_dup_pairs, parse_constant=REC._no_const)
        ok = isinstance(env, dict) and set(env) == {"state", "mac"} and isinstance(env["mac"], str) and isinstance(env["state"], dict)
        want = _mac(k, env["state"]) if ok else ""
    except (ValueError, UnicodeDecodeError, RecursionError, TypeError):
        raise Refused("SUMMARY_PARSE", "the summary object is not valid JSON") from None
    if not ok or not hmac.compare_digest(want.encode("ascii"), env["mac"].encode("utf-8", "replace")):
        raise Refused("SUMMARY_MAC", "the summary object signature does not verify")
    b = env["state"]
    if set(b) != {"v", "run_id", "stem", "arms"} or type(b["v"]) is not int or b["v"] != 1 or b["run_id"] != run_id or b["stem"] != stem or not _arms_ok(b["arms"]):
        raise Refused("SUMMARY_BODY", "the summary object is for another box or is not well formed")
    return b["arms"]


def summary_file(tag, date, sha, mode, rows, names_file):
    """(path, text) of the committed file, from rows of {"tier", "arm", "state", "failures", "over", "masked"} and the bytes of the names file of the same PR.
    A section that does not agree with that file is written as REFUSED, so this never writes what CI refuses. Raises ValueError("OUT_SUMMARY") on any deviation."""
    try:
        names = FR.parse_text(names_file)
        secs = {}
        for row in rows:
            key = (row["tier"], row["arm"])
            if key in secs or set(row) != SR.SECTION_KEYS | {"tier", "arm"}:
                raise ValueError("row")
            sec = {k: row[k] for k in SR.SECTION_KEYS}
            if not SR.section_ok(sec):
                raise ValueError("section")
            secs[key] = SR.no_read("REFUSED") if SR.agreement(sec, names["sections"].get(key)) else sec
        data = SR.render_file({"tag": tag, "date": date, "sha": sha, "mode": mode, "sections": secs})
        SR.check_names(SR.parse_text(data), names)
    except (SR.RowError, KeyError, TypeError, ValueError):
        raise ValueError("OUT_SUMMARY") from None
    path = "%s/%s.md" % (SR.SUMMARY_DIR, tag)
    if SR.SUMMARY_PATH_RE.fullmatch(path) is None:
        raise ValueError("OUT_SUMMARY")
    return path, data.decode("ascii")
