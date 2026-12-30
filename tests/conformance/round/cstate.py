#!/usr/bin/env python3
"""COLLECT's own signed state (#2762; ernst TM-CA1216 MUST 15, 24).

The run record (record.py) is START's: its stem states and ids are all it may hold. What COLLECT learns about each box (what ended it, the scores, the scan hit counts, the
teardown items and their retries, the one re-run) lives here, in `run/<run_id>/collect.json`, signed with the same key under another domain, so a forged state cannot change a
row of the results PR. Every field is a fixed schema: integers, listed words, and the `line` that classify.safe_line made. An unknown key at any level refuses the document.
The failing test NAMES are box-typed text of a size a third-party suite decides, so they are NOT in this state (#3215, ernst F1): the state holds only per arm the closed state, a count of names and a count
of unreadable (failures.counts). The names live in one signed object per box, `run/<run_id>/failures-<stem>.json` (seal_failures, domain `pf-conformance-failures-v1`, its own cap FAIL_MAX_BYTES), written by
COLLECT BEFORE the box is torn down and read back when the round closes. A name reaches a file only through failure_rows.encode_name.
Stdlib only; runs under `python3 -I`.
"""
import hashlib
import hmac
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import classify as C  # noqa: E402
import failures as FL  # noqa: E402
import kinds as K  # noqa: E402
import where as WH  # noqa: E402
import latency as LAT  # noqa: E402
from kinds import ABORT_LINE_RE, Refused, STEM_RE  # noqa: E402
import record as REC  # noqa: E402
import repeat_read as RR  # noqa: E402  (it imports this module: use RR inside functions only)

COLLECT_DOMAIN = b"pf-conformance-collect-v1"
MAX_BYTES = 65536
FAIL_DOMAIN = b"pf-conformance-failures-v1"
# One box: at most 3 arms, MAX_NAMES names an arm, each at most MAX_NAME escaped characters. In canonical JSON every backslash of an escape is doubled, so a name takes at most 2 * MAX_NAME + 3 bytes
# (two quotes and a comma). 3 * 400 * 1203 = 1,443,600 bytes; the rest (keys, counts, the mac, the ids) is under 4 KiB.
FAIL_MAX_BYTES = len(FL.SUITE_ARMS) * FL.FR.MAX_NAMES * (2 * FL.FR.MAX_NAME + 3) + 4096
# pf#3325 part 2 (ernst TM-BS1219 N3, SM-11): where the end `line` came from, and why a box that ended with no line has none. Both are closed sets; neither is ever a verdict input.
LINE_SRC = ("box", "stream")
STREAM_CODES = ("STREAM_LOST", "STREAM_WITHHELD", "STREAM_READ_FAILED")
ENDS = ("done", "arm_cut", "transient", "defect", "deadline")
CODE_RE = re.compile(r"^[A-Z0-9_]{1,40}$")
ITEM_RE = re.compile(r"^(gone|kept:[A-Z0-9_]{1,40})$")
ITEM_KEYS = ("token", "instance", "firewall", "azure_rule", "creds", "r2", "cf", "boxlog")
_STATS = ("expected", "unexpected", "skipped", "flaky", "duration_ms", "total", "want")
# #4658 S1: the closing save keeps the verdict word and its source, as closed words and hex only, never a test name. verdict_test.py holds VERDICT_WORDS equal to verdict.WORDS.
VERDICT_WORDS = ("pass", "new failures", "not measured")
_VERDICT_HEX = {"baseline": re.compile(r"[0-9a-f]{64}", re.ASCII), "commit": re.compile(r"[0-9a-f]{40}", re.ASCII)}
ENDS += ("aborted",)   # #3376: a canary box torn down at the first defect of another box (its own line, clear of the stream ends of #3379)


def key_for(run_id):
    return "%s%s/collect.json" % (REC.RECORD_PREFIX, run_id)


def empty(run_id, date):
    return {"v": 1, "run_id": run_id, "counter": 1, "hold": False, "date": date, "log": [], "boxes": {}}


def box_entry():
    return {"end": None, "teardown": {}, "kept_tries": 0, "issue_opened": False, "rerun_of": "", "reruns": 0, "scan": {"hits": 0, "patterns": {}}}


def _int(x, hi=10 ** 9):
    return isinstance(x, int) and not isinstance(x, bool) and 0 <= x <= hi


def _end_bad(e):
    """None when the end is well formed, else a FIXED word naming the first check that failed (#3256): never a value of the end."""
    if e is None:
        return None
    if not isinstance(e, dict) or set(e) - {"latency", "failures", "repeats", "recording", "where", "line_src", "stream"} != {"end", "code", "line", "arms", "rc"}:   # the seven others are optional: a state written before them has none
        return "END_KEYS"
    if "where" in e and not WH.values_ok(e["where"]):
        return "END_WHERE"
    if "latency" in e and not LAT.verdict_ok(e["latency"]):
        return "END_LATENCY"
    if "failures" in e and not FL.counts_ok(e["failures"]):
        return "END_FAILURES"
    if "repeats" in e and not RR.counts_ok(e["repeats"]):
        return "END_REPEATS"
    if "recording" in e and not (isinstance(e["recording"], dict) and set(e["recording"]) <= set(C.SUITE_ARMS) and all(w in C.RECORDING_WORDS for w in e["recording"].values())):
        return "END_RECORDING"
    if "line_src" in e and (e["line_src"] not in LINE_SRC or (e["line_src"] == "stream" and not e["line"])):
        return "END_LINE_SRC"
    if "stream" in e and (e["stream"] not in STREAM_CODES or e["line"]):
        return "END_STREAM"
    if e["end"] not in ENDS:
        return "END_END"
    if not isinstance(e["code"], str) or not CODE_RE.fullmatch(e["code"]):
        return "END_CODE"
    if not isinstance(e["line"], str) or e["line"] != C.safe_line(e["line"]):   # already clean: a state cannot carry a line safe_line would change
        return "END_LINE"
    if e["end"] == "aborted" and ABORT_LINE_RE.fullmatch(e["line"]) is None:   # #3376: the line names the first defect, in a fixed shape
        return "END_ABORT"
    if e["rc"] is not None and not _int(e["rc"], 999):
        return "END_RC"
    if not isinstance(e["arms"], dict) or any(a not in C.SUITE_ARMS for a in e["arms"]):
        return "END_ARMS"
    for r in e["arms"].values():
        if not isinstance(r, dict) or not set(r) <= set(_STATS) | {"match"} or any(k != "match" and not _int(v) for k, v in r.items()) or ("match" in r and not isinstance(r["match"], bool)):
            return "END_ROW"
    return None


def _end_ok(e):
    return _end_bad(e) is None


def _verdict_ok(v):
    if not isinstance(v, dict) or set(v) != {"word", "mode"} | set(_VERDICT_HEX) or v["word"] not in VERDICT_WORDS or v["mode"] not in K.MODES:
        return False
    return all(isinstance(v[k], str) and rx.fullmatch(v[k]) is not None for k, rx in _VERDICT_HEX.items())


def validate(cs, run_id=None):
    if not isinstance(cs, dict) or set(cs) - {"verdict", "close"} != {"v", "run_id", "counter", "hold", "date", "log", "boxes"} or cs["v"] != 1:   # "verdict" is written by the closing pass; an open round holds it too when the record write after it failed, so read it only with a closed record
        raise Refused("CSTATE_KEYS", "the collect state has a missing or an unknown key")
    if not isinstance(cs["run_id"], str) or REC.RUN_ID_RE.fullmatch(cs["run_id"]) is None or (run_id is not None and cs["run_id"] != run_id):
        raise Refused("CSTATE_RUN", "the collect state is for another run")
    if not _int(cs["counter"], 999999) or cs["counter"] < 1 or not isinstance(cs["hold"], bool) or not isinstance(cs["date"], str) or not re.fullmatch(r"([0-9]{4}-[0-9]{2}-[0-9]{2})?", cs["date"]):
        raise Refused("CSTATE_FIELD", "a collect state field has the wrong type")
    if "verdict" in cs and not _verdict_ok(cs["verdict"]):
        raise Refused("CSTATE_VERDICT", "the saved verdict is not closed words and hex")
    if not isinstance(cs["log"], list) or len(cs["log"]) > 40 or any(not isinstance(x, str) or x != C.safe_line(x, 160) for x in cs["log"]):
        raise Refused("CSTATE_LOG", "the collect log is not a short list of clean lines")
    if not isinstance(cs["boxes"], dict) or len(cs["boxes"]) > 16:
        raise Refused("CSTATE_BOXES", "the collect boxes are not a map of 16 or fewer")
    for s, b in cs["boxes"].items():
        if STEM_RE.fullmatch(s) is None:
            raise Refused("CSTATE_BOX_STEM", "a collect box entry has a bad stem")
        if not isinstance(b, dict) or set(b) - {"group_seen"} != set(box_entry()):   # group_seen (#4895) is optional: a state written before it has none
            raise Refused("CSTATE_BOX_KEYS", "a collect box entry has an unknown key", s)   # the stem passed STEM_RE: a fixed-shape name
        bad = _end_bad(b["end"])
        if bad:
            raise Refused("CSTATE_BOX_" + bad, "a collect box entry has a bad end", s)
        if not _int(b["kept_tries"], 99):
            raise Refused("CSTATE_BOX_KEPT_TRIES", "a collect box entry has a bad kept_tries", s)
        if not _int(b["reruns"], 9):
            raise Refused("CSTATE_BOX_RERUNS", "a collect box entry has a bad reruns", s)
        if not isinstance(b["issue_opened"], bool):
            raise Refused("CSTATE_BOX_ISSUE_OPENED", "a collect box entry has a bad issue_opened", s)
        if b.get("group_seen") is not None and not _int(b["group_seen"], 10 ** 11):
            raise Refused("CSTATE_BOX_GROUP_SEEN", "a collect box entry has a bad group_seen", s)
        if not isinstance(b["rerun_of"], str) or (b["rerun_of"] != "" and STEM_RE.fullmatch(b["rerun_of"]) is None):
            raise Refused("CSTATE_BOX_RERUN_OF", "a collect box entry has a bad rerun_of", s)
        if not isinstance(b["teardown"], dict) or any(k.split(":")[0] not in ITEM_KEYS + ("instance", "firewall", "azure_rule") or not isinstance(v, str) or not ITEM_RE.fullmatch(v) for k, v in b["teardown"].items()):
            raise Refused("CSTATE_TEARDOWN", "a teardown entry is not gone or kept with a code")
        sc = b["scan"]
        if not isinstance(sc, dict) or set(sc) != {"hits", "patterns"} or not _int(sc["hits"]) or not isinstance(sc["patterns"], dict) \
                or any(not re.fullmatch(r"[a-z0-9_-]{1,40}", k) or not _int(v) for k, v in sc["patterns"].items()):
            raise Refused("CSTATE_SCAN", "a scan entry is not a count and family names")
    return cs


def _canon(o):
    return json.dumps(o, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode("ascii")


def _mac(key, cs, domain=COLLECT_DOMAIN):
    return hmac.new(key, domain + b"\x00" + _canon(cs), hashlib.sha256).hexdigest()


def seal(cs, key):
    validate(cs)
    k = REC._key_bytes(key)
    out = _canon({"state": cs, "mac": _mac(k, cs)})
    if len(out) > MAX_BYTES:
        raise Refused("CSTATE_BIG", "the collect state is over the size cap")
    return out


def open_signed(data, key, run_id):
    k = REC._key_bytes(key)
    if not isinstance(data, (bytes, bytearray)) or len(data) > MAX_BYTES:
        raise Refused("CSTATE_SIZE", "the collect state is not bytes or is over the size cap")
    try:
        env = json.loads(bytes(data).decode("utf-8"), object_pairs_hook=REC._no_dup_pairs, parse_constant=REC._no_const)
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise Refused("CSTATE_PARSE", "the collect state is not valid JSON")
    if not isinstance(env, dict) or set(env) != {"state", "mac"} or not isinstance(env["mac"], str) or not isinstance(env["state"], dict):
        raise Refused("CSTATE_ENVELOPE", "the collect state envelope is not {state, mac}")
    try:
        want = _mac(k, env["state"])
    except (ValueError, TypeError, RecursionError):
        raise Refused("CSTATE_PARSE", "the collect state is not canonical JSON")
    if not hmac.compare_digest(want.encode("ascii"), env["mac"].encode("utf-8", "replace")):
        raise Refused("CSTATE_MAC", "the collect state signature does not verify")
    return validate(env["state"], run_id)



def failures_key(run_id, stem):
    if not isinstance(run_id, str) or REC.RUN_ID_RE.fullmatch(run_id) is None or not isinstance(stem, str) or STEM_RE.fullmatch(stem) is None:
        raise Refused("FAILURES_KEY", "the failing-test object key needs a run id and a stem")
    return "%s%s/failures-%s.json" % (REC.RECORD_PREFIX, run_id, stem)


def seal_failures(run_id, stem, verdict, key):
    """The signed object of one box: its failures verdict with the names, bound to the run and the stem. Refuses a verdict that is not well formed or an object over FAIL_MAX_BYTES."""
    failures_key(run_id, stem)
    if not FL.verdict_ok(verdict):
        raise Refused("FAILURES_VERDICT", "the failing-test verdict is not well formed")
    body = {"v": 1, "run_id": run_id, "stem": stem, "arms": verdict}
    out = _canon({"state": body, "mac": _mac(REC._key_bytes(key), body, FAIL_DOMAIN)})
    if len(out) > FAIL_MAX_BYTES:
        raise Refused("FAILURES_BIG", "the failing-test object is over the size cap")
    return out


def open_failures(data, key, run_id, stem):
    """The verdict of one box, verified: the mac (its own domain), the run, the stem and the schema. Raises Refused; never returns a half-read object."""
    failures_key(run_id, stem)
    k = REC._key_bytes(key)
    if not isinstance(data, (bytes, bytearray)) or len(data) > FAIL_MAX_BYTES:
        raise Refused("FAILURES_SIZE", "the failing-test object is not bytes or is over the size cap")
    try:
        env = json.loads(bytes(data).decode("utf-8"), object_pairs_hook=REC._no_dup_pairs, parse_constant=REC._no_const)
        ok = isinstance(env, dict) and set(env) == {"state", "mac"} and isinstance(env["mac"], str) and isinstance(env["state"], dict)
        want = _mac(k, env["state"], FAIL_DOMAIN) if ok else ""
    except (ValueError, UnicodeDecodeError, RecursionError, TypeError):
        raise Refused("FAILURES_PARSE", "the failing-test object is not valid JSON") from None
    if not ok or not hmac.compare_digest(want.encode("ascii"), env["mac"].encode("utf-8", "replace")):
        raise Refused("FAILURES_MAC", "the failing-test object signature does not verify")
    b = env["state"]
    if set(b) != {"v", "run_id", "stem", "arms"} or b["v"] != 1 or b["run_id"] != run_id or b["stem"] != stem or not FL.verdict_ok(b["arms"]):
        raise Refused("FAILURES_BODY", "the failing-test object is for another box or is not well formed")
    return b["arms"]
