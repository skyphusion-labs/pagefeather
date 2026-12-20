#!/usr/bin/env python3
"""contract.py and line_vectors.json (pf#3333, ernst TM-BS1219 N6). python3 -I tests/conformance/boxlog/contract_test.py

The Worker test (tests/conformance/boxlog/worker) and the reader test load the same line_vectors.json."""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import contract as C  # noqa: E402

FAILS = []


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


V = json.load(open(os.path.join(HERE, "line_vectors.json")))
check("the vector file holds exactly accept and refuse", sorted(V) == ["accept", "refuse"])
check("accept has vectors", len(V["accept"]) >= 10)
check("refuse has vectors", len(V["refuse"]) >= 20)
# The accept vectors that carry a 12 hex sha are the SHORTENED shape the shipper sends (boxlog_ship.shorten_shas, pf#3324): box-job.sh logs a
# full 40 hex sha in job.log, and the same line with the full sha is a refuse vector below (the run clause withholds it).
for s in V["accept"]:
    check("accept %r" % s[:50], C.line_ok(s) is True)
for s in V["refuse"]:
    check("refuse %r" % s[:50], C.line_ok(s) is False)

# the real box-job.sh lines that carry a 40 hex sha (job start, pagefeather HEAD, upgrade deploy, local build id) are refused as logged
for key in ("job start, pagefeather ", "pagefeather HEAD ", "upgrade deploy ", "local build id: "):
    check("a refuse vector with the full sha shape of: " + key, any(key in s and re.search(r"(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])", s) for s in V["refuse"]))

# the rule at its edges
check("240 bytes is ok", C.line_ok("a " * 120))
check("241 bytes is refused", not C.line_ok("a " * 120 + "b"))
check("a run of 31 is ok, 32 is refused", C.line_ok("a" * 31) and not C.line_ok("a" * 32))
check("a run broken by a space is ok", C.line_ok("a" * 31 + " " + "a" * 31))
check("the run clause counts - and _", not C.line_ok("-" * 32) and not C.line_ok("_" * 32) and not C.line_ok("a-" * 16))
check("a single colon is ok, two are refused", C.line_ok("a: b") and not C.line_ok("a::b"))
check("bytes and None are not lines", not C.line_ok(b"abc") and not C.line_ok(None) and not C.line_ok(5))

# the vectors cover each family of N6 (a refuse vector for each, by shape)
fam = {
    "40-hex token": lambda s: len(s) == 40 and s.isalnum(),
    "32-hex key": lambda s: len(s) == 32,
    "64-hex bearer": lambda s: len(s) == 64,
    "241 bytes": lambda s: len(s) == 241,
    "empty": lambda s: s == "",
    "tab": lambda s: "\t" in s,
    "DEL": lambda s: "\x7f" in s,
    "non-ascii": lambda s: any(ord(c) > 0x7E for c in s),
    "@": lambda s: "@" in s,
    "#": lambda s: "#" in s,
    "backtick": lambda s: "`" in s,
    "::": lambda s: "::" in s,
}
for name, f in fam.items():
    check("a refuse vector for " + name, any(f(s) for s in V["refuse"]))

# constants (SM-03, SM-22)
check("account is the conformance paid account, never production", C.ACCOUNT.startswith("32ce15b8") and not C.ACCOUNT.startswith("fabcb25d"))
check("URL is https on workers.dev with no path", C.URL.startswith("https://pf-box-log.") and C.URL.endswith(".workers.dev"))
check("limits are the contract", (C.MAX_LINES, C.MAX_LINE, C.MAX_BODY, C.SEQ_MAX, C.RATE_LIMIT, C.RATE_PERIOD, C.KV_TTL_MAX, C.FLUSH_SECONDS, C.EXIT_FLUSH_SECONDS, C.RUN_CLAUSE)
      == (50, 240, 16384, 999999, 12, 60, 86400, 5, 10, 32))
check("50 lines of 240 fit in the body cap with the JSON envelope", C.MAX_LINES * (C.MAX_LINE + 3) + 64 <= C.MAX_BODY)

check("the live key prefix is box:", C.KV_KEY_PREFIX == "box:")
_cio = open(os.path.join(HERE, "..", "round", "collect_io.py")).read()
check("COLLECT's key proof names the contract prefix and holds no literal of its own", "BL.C.KV_KEY_PREFIX" in _cio and "values/box:" not in _cio and '"box:"' not in _cio)

_kv = open(os.path.join(HERE, "boxlog_kv.py")).read()
check("boxlog_kv.py builds the key from the contract prefix and holds no literal of its own", "C.KV_KEY_PREFIX + stem" in _kv and '"box:"' not in _kv)


def _wread(*p):
    with open(os.path.join(HERE, "worker", *p), encoding="utf-8") as fh:
        return fh.read()


_wk = _wread("src", "index.js")
_pre = re.findall(r"BOXLOG_LIVE\.get\(\"([^\"]*)\"\s*\+\s*stem", _wk)
check("the Worker reads the key under exactly the contract prefix, in every place it reads one", len(_pre) >= 1 and all(p == C.KV_KEY_PREFIX for p in _pre))
check("no other file under boxlog/ builds a box: key", all('"box:"' not in open(os.path.join(HERE, f)).read() for f in ("deploy.py", "boxlog_kv.py")))

print("FAIL %d" % len(FAILS) if FAILS else "contract_test: all ok")
sys.exit(1 if FAILS else 0)
