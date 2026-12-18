#!/usr/bin/env python3
"""logsafe.py and rundoc.py (#2761; ernst TM-CA1216 MUST 15, 17, 25). python3 -I tests/conformance/round/logsafe_test.py"""
import base64
import io
import os
import sys
import tempfile
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import logsafe as L  # noqa: E402
import rundoc as RD  # noqa: E402
from kinds import Refused  # noqa: E402

FAILS = []


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


def refuses(label, code, fn, *a):
    try:
        fn(*a)
    except Refused as e:
        check(label, e.code == code)
        return
    except Exception as e:  # noqa: BLE001
        check(label + " (wrong exception %s)" % type(e).__name__, False)
        return
    check(label + " (nothing refused)", False)


V = "tok/en+val=ue" + "z" * 20
f = L.mask_forms(V)
check("mask forms hold the value, standard and urlsafe base64 (padded and not), and percent-encoding",
      V in f and base64.b64encode(V.encode()).decode() in f and base64.urlsafe_b64encode(V.encode()).decode().rstrip("=") in f and urllib.parse.quote(V, safe="") in f)
s = io.StringIO()
o = L.Out(stream=s, summary_path=None)
o.mask(V)
o.say("after")
lines = s.getvalue().splitlines()
check("every mask line comes before the first say line", lines[-1] == "after" and all(l.startswith("::add-mask::") for l in lines[:-1]) and len(lines) > 4)
n = len(lines)
o.mask(V)
check("a value masked twice is not printed twice", len(s.getvalue().splitlines()) == n)
try:
    o.mask("abc")
    check("a short value is refused", False)
except ValueError:
    check("a short value is refused (a short mask hides other text)", True)
check("ids are cut to 8 characters", L.clean("token " + "ab" * 16 + " end") == "token abababab end" and L.clean("i 11111111-2222-3333-4444-555555555555 x") == "i 11111111 x")
check("a workflow command, a mention, a backtick and an issue ref are removed", "::" not in L.clean("::set-output name=x::y") and "@" not in L.clean("hi @bob") and "`" not in L.clean("`x`") and "#" not in L.clean("fixes #1"))
check("control characters and non-ASCII are removed", L.clean("a\x00b\ncéd") == "abcd")
s = io.StringIO()
L.Out(stream=s, summary_path=None).refuse("pins", "PIN_MISMATCH")
check("a refusal is a step and a code", s.getvalue() == "REFUSED step=pins code=PIN_MISMATCH\n")
s = io.StringIO()
L.Out(stream=s, summary_path=None).refuse("bad step!", "lower and a secret")
check("a malformed step or code never reaches the log as given", s.getvalue() == "REFUSED step=unknown code=UNCODED\n")
s = io.StringIO()
with tempfile.TemporaryDirectory() as d:
    summary = os.path.join(d, "summary")
    out = L.Out(stream=s, summary_path=summary)
    at_limit = " ".join("w%02d" % i for i in range(24))   # 24 words, under 200 characters: valid
    too_many = at_limit + " w24"                           # 25 words: refused
    too_long = "-".join(["a" * 20] * 10)                   # one string of 200 or more characters: refused
    out.refuse("preflight", "PREFLIGHT_FAILED", "dry-run w-site-import")
    out.refuse("preflight", "PREFLIGHT_FAILED", at_limit)
    for invalid in ("dry-run invalid!", "dry-run\nother", too_many, too_long, "UPPER_CASE"):
        out.refuse("preflight", "PREFLIGHT_FAILED", invalid)
    with open(summary) as f:
        summary_lines = f.read().splitlines()
    check("the limit case is valid (24 words, under 200 characters) and the invalid cases are not",
          len(at_limit.split()) == 24 and len(at_limit) < 200 and len(too_many.split()) == 25 and len(too_long) >= 200)
    check("only fullmatch detail reaches the refusal log and summary",
          s.getvalue().splitlines() == ["REFUSED step=preflight code=PREFLIGHT_FAILED detail=dry-run w-site-import",
                                        "REFUSED step=preflight code=PREFLIGHT_FAILED detail=" + at_limit]
          + ["REFUSED step=preflight code=PREFLIGHT_FAILED"] * 5
          and "detail dry-run w-site-import" in summary_lines[0]
          and at_limit in summary_lines[1]
          and all("detail" not in line for line in summary_lines[2:]))
s = io.StringIO()
o = L.Out(stream=s, summary_path=None)
w = L.masking_cf(lambda tok, m, p, b=None: (200, {"result": {"id": "i", "value": "NEWVALUE" + "q" * 20}}), o)
w("t", "POST", "/accounts/a/tokens", {})
check("the value of a token CREATE is masked as it returns", "::add-mask::NEWVALUE" in s.getvalue())
s2 = io.StringIO()
w = L.masking_cf(lambda tok, m, p, b=None: (200, {"result": {"id": "i", "value": "NEWVALUE" + "q" * 20}}), L.Out(stream=s2, summary_path=None))
w("t", "GET", "/accounts/a/tokens", None)
check("control: a GET is not masked (nothing to mask)", s2.getvalue() == "")

# ---- rundoc
KEY = "k" * 40
RUN, OTHER = "run0123456789ab", "run0123456789cd"
BL = {"account": "a" * 32, "tokens": {"ids": ["b" * 32]}}
d = RD.seal_baseline(RUN, BL, KEY)
check("a sealed baseline opens for its own run", RD.open_baseline(RUN, d, KEY) == BL)
refuses("the same bytes for another run are refused", "BASELINE_DOC_ENVELOPE", RD.open_baseline, OTHER, d, KEY)
refuses("another key is refused", "BASELINE_DOC_MAC", RD.open_baseline, RUN, d, "j" * 40)
refuses("a changed baseline is refused", "BASELINE_DOC_MAC", RD.open_baseline, RUN, d.replace(b"bbbb", b"cccc", 1), KEY)
refuses("garbage is refused", "BASELINE_DOC_PARSE", RD.open_baseline, RUN, b"nope", KEY)
refuses("an empty baseline is not sealed", "BASELINE_DOC_BAD", RD.seal_baseline, RUN, {}, KEY)
refuses("a bad run id has no key", "RUN_ID_BAD", RD.baseline_key, "x")
check("the baseline key is under the record prefix, never the box prefix", RD.baseline_key(RUN).startswith("run/") and not RD.baseline_key(RUN).startswith("box/"))
print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)
