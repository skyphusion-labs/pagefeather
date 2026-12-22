#!/usr/bin/env python3
"""The signed run record: the one contract between START (writes it) and COLLECT (reads it). #2761 (epic #2758), ernst TM-CA1216.

What it is: one JSON document in R2 that names a round (run id, sha, mode, kinds), the box stems and the state of each, and a deadline. START writes it BEFORE the
first mint (write-ahead, MUST 19) and again after each create. COLLECT acts only on a record whose HMAC it verified (MUST 15).

Meets:
  MUST 15  HMAC-SHA256 with RUN_RECORD_HMAC_KEY (held only in environment conformance), a schema version, a run id, a counter that only rises, a `closed` state.
           `open_signed` verifies in constant time BEFORE it looks at any field, and refuses every unknown key at every level (a forged field cannot ride along).
  MUST 16  The record prefix `run/` is apart from the box prefix `box/<stem>/`. Boxes get presigned PUTs to exact `box/<stem>/...` keys only; `assert_box_key` refuses a key
           under the record prefix, and the broker side calls it for every presigned key. A box therefore cannot write, replace or delete a record.
  MUST 18  The record holds ids and names, never a value: a token id is 32 hex, an instance id a uuid, and a field that holds anything else is refused. A token VALUE (40
           characters of [A-Za-z0-9_-]) does not fit either grammar. The Vultr address and the firewall rule are NOT in the record (MUST 14: read from the Vultr API by id).
  MUST 19  The write-ahead rule is a function: `check_advance(prev, new)` refuses a new record that changes the stem set, the run id, the sha, the mode, the kinds or the
           deadline, that lowers or repeats the counter, that reopens a closed record, or that closes with a stem not torn_down (MUST 29). COLLECT sweeps by name every stem of every
           record that is not closed. There is ONE write path and ONE read path: `write_record` (exclusive create of the history object of the new counter; nothing else is written) and
           `read_record` (the newest history object, after the whole chain verified). A kill between two writes cannot exist: there is one write.
  MUST 26  `lock_key` is one exclusive-create key (`put_if_absent`); START refuses when it exists. `acquire_lock` and `release_lock` are written over a two-method store.

A signed record is canonical JSON bytes (sorted keys, no spaces, ASCII only). The HMAC covers `RECORD_DOMAIN + NUL + canonical(record)`. The domain string stops a
signature of this record from standing in for anything else signed with the same key.

Refusals are `Refused` with a FIXED code and text; no refusal echoes a value from the document (MUST 25e). Stdlib only; runs under `python3 -I`.
"""
import hashlib
import hmac
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from kinds import GLOBAL_BOX_CAP, Refused, KIND_NAMES, MODES, STEM_RE, SHA_RE  # noqa: E402

SCHEMA_VERSION = 1
RECORD_DOMAIN = b"pf-conformance-record-v1"
MAX_RECORD_BYTES = 65536                  # a record of 16 stems is about 3 KB; anything near this is not a record
MIN_KEY_BYTES = 32                        # RUN_RECORD_HMAC_KEY: 32 bytes or more (the pin is only safe for a random 128-bit-plus value, MUST 31)

# ---- the R2 key layout (MUST 16, 26) ---------------------------------------------------------------------------------
BOX_PREFIX = "box/"                       # box/<stem>/...  the only keys a box may be handed a presigned url for
RECORD_PREFIX = "run/"                    # run/<run_id>/...  nothing a box can name
LOCK_KEY = RECORD_PREFIX + "LOCK"         # exclusive create; present means a round is open (or START died holding it: a lead duty, named in the runbook)
RUN_ID_RE = re.compile(r"^run[0-9a-f]{12}$")
TOKEN_ID_RE = re.compile(r"^[0-9a-f]{32}$")                                            # a Cloudflare token id
INSTANCE_ID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")   # a Vultr instance id (uuid)

ROUND_STATES = ("open", "closed")
# Per-stem states, in the order a stem moves through them. `kept` is a teardown item not yet proven gone (MUST 29); only `torn_down` proves it gone, and only an all-torn_down record may close. A stem may go from `planned` straight to `torn_down` (a stop before any mint: nothing was made, so nothing is left), and a record of such stems closes.
STEM_STATES = ("planned", "minted", "created", "released", "ended", "kept", "torn_down")
_RANK = {s: i for i, s in enumerate(STEM_STATES)}
BOX_PART_RE = re.compile(r"[A-Za-z0-9._-]{1,128}")
MAX_BOX_KEY = 512                         # a presigned box key is at most this long
MAX_ROUND_S = 48 * 3600                   # a record's deadline is at most this far past its creation (token life is 24 h at most, MUST 22; this leaves the COLLECT slack)

_TOP_KEYS = frozenset(("v", "run_id", "counter", "state", "sha", "mode", "kinds", "stems", "created", "deadline"))
_STEM_KEYS = frozenset(("stem", "kind", "state", "token_id", "instance_id"))
_ENVELOPE_KEYS = frozenset(("record", "mac"))


def check_run_id(run_id):
    if not isinstance(run_id, str) or RUN_ID_RE.fullmatch(run_id) is None:
        raise Refused("RUN_ID_BAD", "the run id is not run plus 12 lowercase hex")
    return run_id


def history_prefix(run_id):
    return "%s%s/h/" % (RECORD_PREFIX, check_run_id(run_id))


def history_key(run_id, counter):
    """The ONLY key a record is written to: one immutable object per counter value, made by exclusive create."""
    if not isinstance(counter, int) or isinstance(counter, bool) or not 1 <= counter <= 999999:
        raise Refused("COUNTER_BAD", "the counter is not a whole number from 1 to 999999")
    return "%s%06d" % (history_prefix(run_id), counter)


def history_counter(key, run_id):
    """The counter named by a history key of this run, else None."""
    pre = history_prefix(run_id)
    if not isinstance(key, str) or not key.startswith(pre):
        return None
    tail = key[len(pre):]
    return int(tail) if re.fullmatch(r"[0-9]{6}", tail) else None


def box_key_ok(key, stem=None):
    """A key a box may be handed a presigned url for: `box/<stem>/<rest>`, the stem of the grammar, a rest that is a plain relative path (no `..`, no empty part, no NUL).
    With `stem` given, the key must be under that exact stem."""
    if not isinstance(key, str) or not key.startswith(BOX_PREFIX) or "\x00" in key:
        return False
    parts = key[len(BOX_PREFIX):].split("/")
    if len(parts) < 2 or STEM_RE.fullmatch(parts[0]) is None or (stem is not None and parts[0] != stem):
        return False
    if len(key) > MAX_BOX_KEY:
        return False
    # ALLOW-LIST (ernst r2776 note 4): letters, digits, dot, underscore, hyphen. No %, space, tab, &, =, ?, #, backslash, control or bidi character can be in a presigned key, so there is nothing to encode
    return all(p not in ("", ".", "..") and BOX_PART_RE.fullmatch(p) is not None for p in parts[1:])


def assert_box_key(key, stem=None):
    """MUST 16. The broker calls this for EVERY key it presigns for a box. Never echoes the key."""
    if not box_key_ok(key, stem):
        raise Refused("BOX_KEY_BAD", "a presigned box key is not box/<stem>/<path>")
    if key.startswith(RECORD_PREFIX):          # unreachable while box_key_ok holds; kept so a later edit of BOX_PREFIX cannot open the record prefix quietly
        raise Refused("BOX_KEY_IN_RECORD_PREFIX", "a presigned box key is under the record prefix")
    return key


# ---- shape -----------------------------------------------------------------------------------------------------------
def _is_int(x):
    return isinstance(x, int) and not isinstance(x, bool)


def validate_record(rec):
    """The schema of a record, with every unknown key refused at every level. Raises Refused; returns rec. A record that fails this is never acted on."""
    if not isinstance(rec, dict):
        raise Refused("RECORD_SCHEMA", "the record is not an object")
    if set(rec) != _TOP_KEYS:
        raise Refused("RECORD_KEYS", "the record has a missing or an unknown key")
    if rec["v"] != SCHEMA_VERSION or not _is_int(rec["v"]):
        raise Refused("RECORD_VERSION", "the record schema version is not the one this code reads")
    if not isinstance(rec["run_id"], str) or RUN_ID_RE.fullmatch(rec["run_id"]) is None:
        raise Refused("RUN_ID_BAD", "the run id is not run plus 12 lowercase hex")
    if not _is_int(rec["counter"]) or not 1 <= rec["counter"] <= 999999:
        raise Refused("COUNTER_BAD", "the counter is not a whole number from 1 to 999999")
    if rec["state"] not in ROUND_STATES:
        raise Refused("STATE_BAD", "the round state is not open or closed")
    if not isinstance(rec["sha"], str) or SHA_RE.fullmatch(rec["sha"]) is None:
        raise Refused("SHA_BAD", "the sha is not 40 lowercase hex")
    if rec["mode"] not in MODES:
        raise Refused("MODE_BAD", "the mode is not canary or round")
    kinds = rec["kinds"]
    if not isinstance(kinds, list) or not kinds or any(not isinstance(k, str) or k not in KIND_NAMES for k in kinds) or len(set(kinds)) != len(kinds):
        raise Refused("KIND_UNKNOWN", "the kinds are not a non-empty list of distinct fixed kind names")
    if kinds != [n for n in KIND_NAMES if n in kinds]:
        raise Refused("KIND_ORDER", "the kinds are not in the fixed order")
    if not _is_int(rec["created"]) or not _is_int(rec["deadline"]) or rec["created"] <= 0 or not 0 < rec["deadline"] - rec["created"] <= MAX_ROUND_S:
        raise Refused("DEADLINE_BAD", "the deadline is not within 48 h after the creation time")
    stems = rec["stems"]
    if not isinstance(stems, list) or not stems or len(stems) > GLOBAL_BOX_CAP:
        raise Refused("STEMS_BAD", "the stem list must have 1 to %d entries" % GLOBAL_BOX_CAP)
    seen = set()
    for e in stems:
        if not isinstance(e, dict) or not {"stem", "kind", "state"} <= set(e) or not set(e) <= _STEM_KEYS:
            raise Refused("STEM_KEYS", "a stem entry has a missing or an unknown key")
        if not isinstance(e["stem"], str) or STEM_RE.fullmatch(e["stem"]) is None:
            raise Refused("STEM_BAD", "a stem is not of the stem grammar")
        if e["stem"] in seen:
            raise Refused("STEM_DUPLICATE", "a stem is listed twice")
        seen.add(e["stem"])
        if not isinstance(e["kind"], str) or e["kind"] not in rec["kinds"]:
            raise Refused("STEM_KIND", "a stem names a kind that the round does not hold")
        if not isinstance(e["state"], str) or e["state"] not in _RANK:
            raise Refused("STEM_STATE_BAD", "a stem state is not one of the fixed states")
        if "token_id" in e and (not isinstance(e["token_id"], str) or TOKEN_ID_RE.fullmatch(e["token_id"]) is None):
            raise Refused("ID_BAD", "a token id is not 32 lowercase hex")
        if "instance_id" in e and (not isinstance(e["instance_id"], str) or INSTANCE_ID_RE.fullmatch(e["instance_id"]) is None):
            raise Refused("ID_BAD", "an instance id is not a uuid")
    return rec


def new_record(run_id, sha, mode, kinds, stems, created, deadline):
    """The first record of a round (counter 1, open). `stems` is a list of (stem, kind) pairs: every stem, before the first mint (MUST 19). Validated before it returns."""
    rec = {"v": SCHEMA_VERSION, "run_id": run_id, "counter": 1, "state": "open", "sha": sha, "mode": mode, "kinds": list(kinds), "created": created, "deadline": deadline,
           "stems": [{"stem": s, "kind": k, "state": "planned"} for s, k in stems]}
    return validate_record(rec)


def _canon(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode("ascii")


def _mac(key, rec):
    return hmac.new(key, RECORD_DOMAIN + b"\x00" + _canon(rec), hashlib.sha256).hexdigest()


def _key_bytes(key):
    if isinstance(key, str):
        key = key.encode("utf-8")
    if not isinstance(key, (bytes, bytearray)) or len(key) < MIN_KEY_BYTES:
        raise Refused("KEY_BAD", "the record key is absent or shorter than 32 bytes")
    return bytes(key)


def seal(rec, key):
    """The bytes START writes: canonical JSON of {"mac", "record"}. Validates first, so a bad record is never signed."""
    validate_record(rec)
    k = _key_bytes(key)
    out = _canon({"record": rec, "mac": _mac(k, rec)})
    if len(out) > MAX_RECORD_BYTES:
        raise Refused("RECORD_TOO_BIG", "the record is over the size cap")
    return out


def _no_dup_pairs(pairs):
    d = {}
    for k, v in pairs:
        if k in d:
            raise ValueError("duplicate key")
        d[k] = v
    return d


def _no_const(_):
    raise ValueError("non-finite number")


def open_signed(data, key, run_id):
    """The one way COLLECT reads a record. Order: size cap, parse (no duplicate key, no NaN), envelope shape, HMAC in constant time, THEN the schema. A record that fails
    any step is a Refused with a fixed code and is never acted on. The record must be FOR `run_id` (ernst r2776 1: a genuine signed record copied under another run's key reads as
    that run's, so the caller names the run it asked for). Returns the record dict."""
    k = _key_bytes(key)
    check_run_id(run_id)
    if not isinstance(data, (bytes, bytearray)) or len(data) > MAX_RECORD_BYTES:
        raise Refused("RECORD_SIZE", "the record is not bytes or is over the size cap")
    try:
        env = json.loads(bytes(data).decode("utf-8"), object_pairs_hook=_no_dup_pairs, parse_constant=_no_const)
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise Refused("RECORD_PARSE", "the record is not valid JSON")
    if not isinstance(env, dict) or set(env) != _ENVELOPE_KEYS or not isinstance(env["mac"], str) or not isinstance(env["record"], dict):
        raise Refused("RECORD_ENVELOPE", "the record envelope is not {record, mac}")
    try:
        want = _mac(k, env["record"])
    except (ValueError, TypeError, RecursionError):
        raise Refused("RECORD_PARSE", "the record is not canonical JSON")
    if not hmac.compare_digest(want.encode("ascii"), env["mac"].encode("utf-8", "replace")):
        raise Refused("RECORD_MAC", "the record signature does not verify")
    rec = validate_record(env["record"])
    if rec["run_id"] != run_id:
        raise Refused("RECORD_RUN_MISMATCH", "the record is for another run")
    return rec


# ---- the write-ahead rules (MUST 19) ---------------------------------------------------------------------------------
_FIXED_FIELDS = ("v", "run_id", "sha", "mode", "kinds", "created", "deadline")


def check_advance(prev, new):
    """Refuses a `new` record that is not a legal next step of `prev`. Both are verified records. The stem set is fixed at the first write (write-ahead), the counter rises by
    exactly 1, a closed record stays closed, a stem never moves back to an earlier state, and an id once recorded is never changed."""
    validate_record(prev)
    validate_record(new)
    for f in _FIXED_FIELDS:
        if prev[f] != new[f]:
            raise Refused("ADVANCE_FIELD", "a fixed field of the record changed")
    if new["counter"] != prev["counter"] + 1:
        raise Refused("ADVANCE_COUNTER", "the counter did not rise by exactly one")
    if prev["state"] == "closed" and new["state"] != "closed":
        raise Refused("ADVANCE_REOPEN", "a closed record was reopened")
    pm = {e["stem"]: e for e in prev["stems"]}
    nm = {e["stem"]: e for e in new["stems"]}
    if set(pm) != set(nm) or [e["stem"] for e in prev["stems"]] != [e["stem"] for e in new["stems"]]:
        raise Refused("ADVANCE_STEMS", "the stem set or its order changed")
    for s, e in nm.items():
        p = pm[s]
        if e["kind"] != p["kind"]:
            raise Refused("ADVANCE_STEMS", "a stem changed kind")
        if _RANK[e["state"]] < _RANK[p["state"]]:
            raise Refused("ADVANCE_STATE", "a stem moved back to an earlier state")
        for idk in ("token_id", "instance_id"):
            if idk in p and e.get(idk) != p[idk]:
                raise Refused("ADVANCE_ID", "a recorded id changed")
    if new["state"] == "closed" and any(e["state"] != "torn_down" for e in new["stems"]):
        raise Refused("ADVANCE_CLOSE", "a record was closed with a stem not torn down")
    return new


def write_record(store, key, rec, prev=None):
    """THE write path. Checks the step against `prev` (None for the first record, counter 1), seals, and creates the history object of rec["counter"] EXCLUSIVELY
    (`store.put_if_absent(key, bytes) is True`); an object that already exists, or any other answer, is a refusal. Nothing else is written, so a kill leaves either the old
    state or the new one, never a gap between a live key and a history key. Returns the bytes written."""
    validate_record(rec)
    if prev is None:
        if rec["counter"] != 1 or rec["state"] != "open":
            raise Refused("ADVANCE_COUNTER", "the first record is counter 1 and open")
    else:
        check_advance(prev, rec)
    data = seal(rec, key)
    if store.put_if_absent(history_key(rec["run_id"], rec["counter"]), data) is not True:
        raise Refused("HISTORY_EXISTS", "the history object of this counter exists or could not be created")
    return data


def _read_refused(code, text, status):
    """The refusal of a read, with the HTTP status of that read as a number (pagefeather#3843). The code stays the field that other code compares."""
    e = Refused(code, text)
    e.status = status
    return e


def _must_be_absent(store, k):
    c, _ = store.get(k)
    if c != 404:
        raise _read_refused("RECORD_LIST_SHORT", "an object the list did not show reads present (or unreadable): the list is not the whole history", c)


def read_record(store, key, run_id):
    """THE read path. Lists the history objects of `run_id`; None when there are none. The counters must be 1..N with no gap (a deleted object is a refusal, not a rollback). EVERY object is
    fetched and verified (MAC, schema, this run id, counter equals its key) and each step is checked by `check_advance`, then the newest is returned. A substituted, copied-in or
    forged object anywhere in the chain is a refusal with a fixed code. `store` needs list_keys(prefix) and get(key) -> (status, bytes)."""
    check_run_id(run_id)
    counters = sorted(n for n in (history_counter(k, run_id) for k in store.list_keys(history_prefix(run_id))) if n is not None)
    if not counters:
        _must_be_absent(store, history_key(run_id, 1))      # a list that hides object 1 must not read as "no round" (ernst r2776 note 1)
        return None
    if counters != list(range(1, len(counters) + 1)):
        raise Refused("RECORD_HISTORY_GAP", "the history counters are not 1 to N")
    prev = None
    for n in counters:
        c, data = store.get(history_key(run_id, n))
        if c != 200:
            raise _read_refused("RECORD_UNREADABLE", "a history object could not be read", c)
        rec = open_signed(data, key, run_id)
        if rec["counter"] != n:
            raise Refused("RECORD_COUNTER_MISMATCH", "a history object holds another counter than its key")
        if prev is None:
            if n != 1 or rec["state"] != "open":
                raise Refused("ADVANCE_COUNTER", "the first record is counter 1 and open")
        else:
            check_advance(prev, rec)
        prev = rec
    if counters[-1] < 999999:
        _must_be_absent(store, history_key(run_id, counters[-1] + 1))   # a list that hides the NEWEST object must not read as the older state
    return prev


# ---- the round lock (MUST 26) ----------------------------------------------------------------------------------------
def acquire_lock(store, run_id):
    """Exclusive create of LOCK_KEY. `store.put_if_absent(key, body) -> True` created, `False` exists (R2: `If-None-Match: *`, 412). ONLY the bool True takes the lock and ONLY the bool False reads
    as held: any other answer (a response object, None) is LOCK_UNREADABLE. The body names the run id; the lock's content is never trusted for anything but "is it mine"."""
    check_run_id(run_id)
    r = store.put_if_absent(LOCK_KEY, run_id.encode("ascii"))
    if r is True:
        return LOCK_KEY
    if r is False:
        raise Refused("ROUND_OPEN", "a round is already open")
    raise Refused("LOCK_UNREADABLE", "the lock write answered neither created nor exists")


def release_lock(store, run_id):
    """Delete the lock only when this run holds it, then read it back gone. A lock held by another run is never deleted (LOCK_NOT_OURS); one that still reads present is LOCK_STUCK."""
    check_run_id(run_id)
    c, body = store.get(LOCK_KEY)
    if c == 404:
        return
    if c != 200:
        raise _read_refused("LOCK_UNREADABLE", "the lock could not be read", c)
    if body != run_id.encode("ascii"):
        raise Refused("LOCK_NOT_OURS", "the lock is held by another run")
    store.delete(LOCK_KEY)
    if store.exists(LOCK_KEY):
        raise Refused("LOCK_STUCK", "the round lock still reads present after the delete")
