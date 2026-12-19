#!/usr/bin/env python3
"""COLLECT's own signed state (#2762; ernst TM-CA1216 MUST 15, 24).

The run record (record.py) is START's: its stem states and ids are all it may hold. What COLLECT learns about each box (what ended it, the scores, the scan hit counts, the
teardown items and their retries, the one re-run) lives here, in `run/<run_id>/collect.json`, signed with the same key under another domain, so a forged state cannot change a
row of the results PR. Every field is a fixed schema: integers, listed words, and the `line` that classify.safe_line made. An unknown key at any level refuses the document.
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
import latency as LAT  # noqa: E402
from kinds import Refused, STEM_RE  # noqa: E402
import record as REC  # noqa: E402

COLLECT_DOMAIN = b"pf-conformance-collect-v1"
MAX_BYTES = 65536
ENDS = ("done", "arm_cut", "transient", "defect", "deadline")
CODE_RE = re.compile(r"^[A-Z0-9_]{1,40}$")
ITEM_RE = re.compile(r"^(gone|kept:[A-Z0-9_]{1,40})$")
ITEM_KEYS = ("token", "instance", "firewall", "azure_rule", "creds", "r2", "cf")
_STATS = ("expected", "unexpected", "skipped", "flaky", "duration_ms", "total", "want")


def key_for(run_id):
    return "%s%s/collect.json" % (REC.RECORD_PREFIX, run_id)


def empty(run_id, date):
    return {"v": 1, "run_id": run_id, "counter": 1, "hold": False, "date": date, "log": [], "boxes": {}}


def box_entry():
    return {"end": None, "teardown": {}, "kept_tries": 0, "issue_opened": False, "rerun_of": "", "reruns": 0, "scan": {"hits": 0, "patterns": {}}}


def _int(x, hi=10 ** 9):
    return isinstance(x, int) and not isinstance(x, bool) and 0 <= x <= hi


def _end_ok(e):
    if e is None:
        return True
    if not isinstance(e, dict) or set(e) - {"latency", "failures"} != {"end", "code", "line", "arms", "rc"}:   # "latency" and "failures" are optional: a state written before them has none
        return False
    if "latency" in e and not LAT.verdict_ok(e["latency"]):
        return False
    if "failures" in e and not FL.verdict_ok(e["failures"]):
        return False
    if e["end"] not in ENDS or not isinstance(e["code"], str) or not CODE_RE.fullmatch(e["code"]):
        return False
    if not isinstance(e["line"], str) or e["line"] != C.safe_line(e["line"]):   # already clean: a state cannot carry a line safe_line would change
        return False
    if e["rc"] is not None and not _int(e["rc"], 999):
        return False
    if not isinstance(e["arms"], dict) or any(a not in C.SUITE_ARMS for a in e["arms"]):
        return False
    for r in e["arms"].values():
        if not isinstance(r, dict) or not set(r) <= set(_STATS) | {"match"} or any(k != "match" and not _int(v) for k, v in r.items()) or ("match" in r and not isinstance(r["match"], bool)):
            return False
    return True


def validate(cs, run_id=None):
    if not isinstance(cs, dict) or set(cs) != {"v", "run_id", "counter", "hold", "date", "log", "boxes"} or cs["v"] != 1:
        raise Refused("CSTATE_KEYS", "the collect state has a missing or an unknown key")
    if not isinstance(cs["run_id"], str) or REC.RUN_ID_RE.fullmatch(cs["run_id"]) is None or (run_id is not None and cs["run_id"] != run_id):
        raise Refused("CSTATE_RUN", "the collect state is for another run")
    if not _int(cs["counter"], 999999) or cs["counter"] < 1 or not isinstance(cs["hold"], bool) or not isinstance(cs["date"], str) or not re.fullmatch(r"([0-9]{4}-[0-9]{2}-[0-9]{2})?", cs["date"]):
        raise Refused("CSTATE_FIELD", "a collect state field has the wrong type")
    if not isinstance(cs["log"], list) or len(cs["log"]) > 40 or any(not isinstance(x, str) or x != C.safe_line(x, 160) for x in cs["log"]):
        raise Refused("CSTATE_LOG", "the collect log is not a short list of clean lines")
    if not isinstance(cs["boxes"], dict) or len(cs["boxes"]) > 16:
        raise Refused("CSTATE_BOXES", "the collect boxes are not a map of 16 or fewer")
    for s, b in cs["boxes"].items():
        if STEM_RE.fullmatch(s) is None or not isinstance(b, dict) or set(b) != set(box_entry()):
            raise Refused("CSTATE_BOX", "a collect box entry has a bad stem or an unknown key")
        if not _end_ok(b["end"]) or not _int(b["kept_tries"], 99) or not _int(b["reruns"], 9) or not isinstance(b["issue_opened"], bool):
            raise Refused("CSTATE_BOX", "a collect box entry has a bad field")
        if b["rerun_of"] != "" and STEM_RE.fullmatch(b["rerun_of"]) is None:
            raise Refused("CSTATE_BOX", "a collect box entry has a bad rerun_of")
        if not isinstance(b["teardown"], dict) or any(k.split(":")[0] not in ITEM_KEYS + ("instance", "firewall", "azure_rule") or not isinstance(v, str) or not ITEM_RE.fullmatch(v) for k, v in b["teardown"].items()):
            raise Refused("CSTATE_TEARDOWN", "a teardown entry is not gone or kept with a code")
        sc = b["scan"]
        if not isinstance(sc, dict) or set(sc) != {"hits", "patterns"} or not _int(sc["hits"]) or not isinstance(sc["patterns"], dict) \
                or any(not re.fullmatch(r"[a-z0-9_-]{1,40}", k) or not _int(v) for k, v in sc["patterns"].items()):
            raise Refused("CSTATE_SCAN", "a scan entry is not a count and family names")
    return cs


def _canon(o):
    return json.dumps(o, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode("ascii")


def _mac(key, cs):
    return hmac.new(key, COLLECT_DOMAIN + b"\x00" + _canon(cs), hashlib.sha256).hexdigest()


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

