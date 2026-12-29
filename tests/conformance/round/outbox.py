#!/usr/bin/env python3
"""The signed copy of what a closing COLLECT pass must still deliver (#4760): `run/<run_id>/outbox.json`.

COLLECT writes it BEFORE the save that closes the round, and only when the pass has an issue or a results PR to make. Job `delivered` deletes it, and only after job `results-pr`
ended green. While it exists, a later pass with no open round gives the same artifact again, MAX_TRIES times; a pass that holds a locked round gives only the copy of that round.
After MAX_TRIES every such pass is red with a give-up issue until a green `results-pr`; job `delivered` then moves the copy to GIVEN_UP_NAME, where no pass lists it.
"No object" means "nothing left to deliver".

It is read only together with a record of the same run that verifies as closed (collect_io.RoundStore.read_outbox): an open round can hold one after a failed save, and it is
not read then. The bytes are canonical JSON of {"mac", "state"}, HMAC-SHA256 with RUN_RECORD_HMAC_KEY under its own domain, bound to the run id; `state` holds the artifact
(results.validate_out), the count of the later passes that gave it, and the `close` value that the closing pass also wrote into the collect state. Refusals are `Refused` with a fixed code. Stdlib only; runs under `python3 -I`.
"""
import hmac
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import cstate as CS  # noqa: E402
from kinds import Refused  # noqa: E402
import record as REC  # noqa: E402
import results as R  # noqa: E402

DOMAIN = b"pf-conformance-outbox-v1"
MAX_BYTES = 8 * 1024 * 1024   # the failing names of a round are the large part (cstate.FAIL_MAX_BYTES is 1.4 MB for one box)
MAX_TRIES = 5                 # later passes that give one artifact again before a person is asked
NAME = "outbox.json"
GIVEN_UP_NAME = "outbox-given-up.json"   # the same signed bytes after the give-up issue was posted: no pass lists it, a person delivers from it


def key_for(run_id):
    return "%s%s/%s" % (REC.RECORD_PREFIX, REC.check_run_id(run_id), NAME)


def given_up_key_for(run_id):
    return "%s%s/%s" % (REC.RECORD_PREFIX, REC.check_run_id(run_id), GIVEN_UP_NAME)


def run_of(key):
    """The run id of an outbox key, else None."""
    parts = key.split("/") if isinstance(key, str) else []
    ok = len(parts) == 3 and parts[0] + "/" == REC.RECORD_PREFIX and parts[2] == NAME and REC.RUN_ID_RE.fullmatch(parts[1]) is not None
    return parts[1] if ok else None


def seal(run_id, out, tries, key, close):
    """`close` is the random value that the closing pass also writes into the collect state: it binds this copy to that pass."""
    key_for(run_id)
    R.validate_out(out)
    body = {"v": 1, "run_id": run_id, "tries": tries, "out": out, "close": close}
    data = CS._canon({"state": body, "mac": CS._mac(REC._key_bytes(key), body, DOMAIN)})
    if len(data) > MAX_BYTES:
        raise Refused("OUTBOX_BIG", "the undelivered artifact is over the size cap")
    return data


def open_signed(data, key, run_id):
    """(out, tries, close) of one run, verified: size, mac (its own domain), shape, run id, a closing artifact. Never a half-read object."""
    k = REC._key_bytes(key)
    if not isinstance(data, (bytes, bytearray)) or len(data) > MAX_BYTES:
        raise Refused("OUTBOX_SIZE", "the undelivered artifact is not bytes or is over the size cap")
    try:
        env = json.loads(bytes(data).decode("utf-8"), object_pairs_hook=REC._no_dup_pairs, parse_constant=REC._no_const)
        ok = isinstance(env, dict) and set(env) == {"state", "mac"} and isinstance(env["mac"], str) and isinstance(env["state"], dict)
        want = CS._mac(k, env["state"], DOMAIN) if ok else ""
    except (ValueError, UnicodeDecodeError, RecursionError, TypeError):
        raise Refused("OUTBOX_PARSE", "the undelivered artifact is not valid JSON") from None
    if not ok or not hmac.compare_digest(want.encode("ascii"), env["mac"].encode("utf-8", "replace")):
        raise Refused("OUTBOX_MAC", "the undelivered artifact signature does not verify")
    b = env["state"]
    if set(b) != {"v", "run_id", "tries", "out", "close"} or not isinstance(b["close"], str) or b["v"] != 1 or b["run_id"] != run_id or not CS._int(b["tries"], MAX_TRIES):
        raise Refused("OUTBOX_BODY", "the undelivered artifact is for another run or is not well formed")
    try:
        out = R.validate_out(b["out"])
    except Exception:   # noqa: BLE001 - whatever the check raises, nothing of the object is used
        raise Refused("OUTBOX_OUT", "the undelivered artifact does not pass the artifact check") from None
    if out["closed"] is not True or out.get("outbox") != run_id:
        raise Refused("OUTBOX_OUT", "the undelivered artifact is not the closing one of this run")
    return out, b["tries"], b["close"]
