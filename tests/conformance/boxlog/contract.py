#!/usr/bin/env python3
"""The box log stream contract (pf#3333, epic pf#3327, ernst TM-BS1219 N5, N6, N7).

Constants and the one line rule, shared by the box shipper (tests/conformance/boxlog_ship.py), the reader
(tests/conformance/round/boxlog.py) and, through boxlog/line_vectors.json, the Worker. Repo constants, never env (SM-03, SM-22).
Nothing here makes a call. Stdlib only; runs under `python3 -I`.

line_ok(s) is the N6 rule: 1 to 240 bytes of 0x20 to 0x7e, no `@`, `#`, backtick or `::`, and no run of RUN_CLAUSE or more
characters of [A-Za-z0-9_-]. The box withholds a line that breaks it, the Worker refuses the batch, the reader drops the line and counts it.
"""
import re

ACCOUNT = "32ce15b8adb82f5a85b67d6c46b28177"   # conformance paid account; never production fabcb25d (N1)
SCRIPT = "pf-box-log"
URL = "https://pf-box-log.vivijure-coldrun.workers.dev"
KV_NAMESPACE_ID = "567fbbdcfcb641fcaa5c2d5cd7699356"   # title pf-box-log-live
PATH_PREFIX = "/v1/lines/"
KV_KEY_PREFIX = "box:"   # the live key of a stem in the namespace is KV_KEY_PREFIX + stem; the Worker and COLLECT's 404 proof both name it from here (pf#3384)
MAX_LINES = 50
MAX_LINE = 240
MAX_BODY = 16384
SEQ_MAX = 999999
RATE_LIMIT = 12        # requests per RATE_PERIOD seconds, per stem
RATE_PERIOD = 60
KV_TTL_MAX = 86400
FLUSH_SECONDS = 5
EXIT_FLUSH_SECONDS = 10
RUN_CLAUSE = 32        # no run of this many or more [A-Za-z0-9_-]

_RUN = re.compile(r"[A-Za-z0-9_-]{%d,}" % RUN_CLAUSE)
_FORBIDDEN = ("@", "#", "`", "::")


def line_ok(s):
    """True when s is a line the stream may carry (N6). Anything that is not a str is not ok."""
    if not isinstance(s, str):
        return False
    try:
        b = s.encode("ascii")
    except UnicodeEncodeError:
        return False
    if not 1 <= len(b) <= MAX_LINE:
        return False
    if any(c < 0x20 or c > 0x7E for c in b):
        return False
    if any(f in s for f in _FORBIDDEN):
        return False
    if _RUN.search(s):
        return False
    return True
