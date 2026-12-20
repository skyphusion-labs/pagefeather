#!/usr/bin/env python3
"""Refuse to rotate a resident conformance token while a round lock is held (pagefeather#3604). Stdlib only; `python3 -I`.

A round pins the id of every resident token of the job account in its baseline. A token rotated while the round is open (the lock `run/LOCK` exists in the results bucket) leaves that
baseline stale and holds the round at CF_NOT_CLEAN; cq0c5b was held that way by two rotations. The rotation runbook (docs/runbooks/conformance.md, "Rotating a resident conformance
token") runs this command BEFORE any mint or delete of a resident token, joined with `&&`, so a non-zero exit stops the rotation:

    ROUND_READ_TOKEN=<a token with Workers R2 Storage Read on the results account> python3 -I tests/conformance/round/rotation_guard.py && <the mint or delete>

Exit 0   the listing of `run/LOCK` was a whole 200 and no key is exactly `run/LOCK`: no round is open, rotate.
Exit 3   ROTATION_REFUSED_LOCK_HELD: a round lock exists. Do not rotate. Wait for the round to close (COLLECT deletes the lock), or, if the round is dead, release it first.
Exit 4   ROTATION_REFUSED_UNREADABLE: no token, a non-200 answer, a malformed or truncated answer. An unreadable lock is never a free lock.
The one line it prints is a fixed word; it never prints a token, a key list or an answer body. The account and bucket are the repo constants of broker/config.py.
"""
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
LOCK_KEY = "run/LOCK"


def _http(url, token):
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token, "User-Agent": "conformance-rotation-guard/1"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read(1 << 20)
    except urllib.error.HTTPError as e:
        return e.code, b""
    except (OSError, ValueError):
        return 0, b""


def verdict(account, bucket, token, http=_http):
    """One of FREE, LOCK_HELD, UNREADABLE. `http(url, token)` is the test seam."""
    if not token or not account or not bucket:
        return "UNREADABLE"
    q = urllib.parse.urlencode({"prefix": LOCK_KEY, "per_page": 1000})
    code, body = http("https://api.cloudflare.com/client/v4/accounts/%s/r2/buckets/%s/objects?%s" % (account, bucket, q), token)
    if code != 200:
        return "UNREADABLE"
    try:
        d = json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeError):
        return "UNREADABLE"
    if not isinstance(d, dict) or d.get("success") is not True or not isinstance(d.get("result"), list):
        return "UNREADABLE"
    ri = d.get("result_info")
    if isinstance(ri, dict) and (ri.get("is_truncated") or ri.get("cursor")):
        return "UNREADABLE"   # a page that says more follows proves nothing about absence
    keys = []
    for x in d["result"]:
        if not isinstance(x, dict) or not isinstance(x.get("key"), str):
            return "UNREADABLE"
        keys.append(x["key"])
    return "LOCK_HELD" if LOCK_KEY in keys else "FREE"


def main(environ=None, http=_http, out=print):
    environ = os.environ if environ is None else environ
    import config
    c = config.CONSTANTS
    v = verdict(c["results_account"], c["results_bucket"], environ.get("ROUND_READ_TOKEN", ""), http)
    if v == "FREE":
        out("ROTATION_GUARD free: no round lock")
        return 0
    out("ROTATION_REFUSED_%s" % v)
    return 3 if v == "LOCK_HELD" else 4


if __name__ == "__main__":
    sys.exit(main())
