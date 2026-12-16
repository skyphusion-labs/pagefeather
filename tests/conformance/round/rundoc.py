#!/usr/bin/env python3
"""The signed baseline of a round: the second document of the run record (#2761; ernst TM-CA1216 MUST 15, 17, 21). Stdlib only; `python3 -I`.

COLLECT deletes only what the owned rule allows, and that rule needs the round's baseline (the residents it must never touch, the ids of the broker's own and baseline tokens). The
baseline is read by START and signed with the same key as the record, then written to `run/<run_id>/baseline.json`. COLLECT verifies it before it uses it, exactly as it does the record.

The MAC covers `BASELINE_DOMAIN NUL run_id NUL canonical(baseline)`: the run id inside the MAC stops one round's baseline standing in for another's, and the domain stops a record MAC standing in
for a baseline MAC. The baseline holds names, ids (32 hex), policy hashes and counts of the test account; never a secret value.
"""
import hashlib
import hmac
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from kinds import Refused  # noqa: E402
import record as R  # noqa: E402

BASELINE_DOMAIN = b"pf-conformance-baseline-v1"
MAX_BASELINE_BYTES = 4 * 1024 * 1024


def baseline_key(run_id):
    R.record_key(run_id)   # validates the run id
    return "%s%s/baseline.json" % (R.RECORD_PREFIX, run_id)


def _mac(key, run_id, baseline):
    return hmac.new(key, BASELINE_DOMAIN + b"\x00" + run_id.encode("ascii") + b"\x00" + R._canon(baseline), hashlib.sha256).hexdigest()


def seal_baseline(run_id, baseline, key):
    k = R._key_bytes(key)
    baseline_key(run_id)
    if not isinstance(baseline, dict) or not baseline:
        raise Refused("BASELINE_DOC_BAD", "the baseline is not a non-empty object")
    out = R._canon({"run_id": run_id, "baseline": baseline, "mac": _mac(k, run_id, baseline)})
    if len(out) > MAX_BASELINE_BYTES:
        raise Refused("BASELINE_DOC_BIG", "the baseline is over the size cap")
    return out


def open_baseline(run_id, data, key):
    """Verify, then return the baseline dict. Constant-time compare; the run id in the document must equal the one asked for."""
    k = R._key_bytes(key)
    baseline_key(run_id)
    if not isinstance(data, (bytes, bytearray)) or len(data) > MAX_BASELINE_BYTES:
        raise Refused("BASELINE_DOC_SIZE", "the baseline is not bytes or is over the size cap")
    try:
        env = json.loads(bytes(data).decode("utf-8"), object_pairs_hook=R._no_dup_pairs, parse_constant=R._no_const)
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise Refused("BASELINE_DOC_PARSE", "the baseline is not valid JSON")
    if not isinstance(env, dict) or set(env) != {"run_id", "baseline", "mac"} or env["run_id"] != run_id or not isinstance(env["mac"], str) or not isinstance(env["baseline"], dict):
        raise Refused("BASELINE_DOC_ENVELOPE", "the baseline envelope is not {run_id, baseline, mac} for this run")
    try:
        want = _mac(k, run_id, env["baseline"])
    except (ValueError, TypeError, RecursionError):
        raise Refused("BASELINE_DOC_PARSE", "the baseline is not canonical JSON")
    if not hmac.compare_digest(want.encode("ascii"), env["mac"].encode("utf-8", "replace")):
        raise Refused("BASELINE_DOC_MAC", "the baseline signature does not verify")
    return env["baseline"]
