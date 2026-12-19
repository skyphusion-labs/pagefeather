#!/usr/bin/env python3
"""The per-box bearer and its KV registry (pagefeather #3323, epic #3327, ernst TM-BS1219 N1, N2, N9, SM-03, SM-05, SM-08, SM-10, SM-20).

python3 -I tests/conformance/boxlog/register_test.py

Fake transport only: this proves the decision path and the refusal path. The first live round (pf#3326) is the first real KV call.
"""
import hashlib
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
CONF = os.path.dirname(HERE)
sys.dont_write_bytecode = True
for p in (HERE, os.path.join(CONF, "broker"), os.path.join(CONF, "round")):
    sys.path.insert(0, p)
import contract as C  # noqa: E402
import boxlog_kv as K  # noqa: E402
import parallel as par  # noqa: E402
import broker as b  # noqa: E402
import kinds  # noqa: E402
import record  # noqa: E402

FAILS = []
TOKEN = "KVtok" + "k" * 35
STEM = "cq7k2mp-b02"
RUN = "run0123456789ab"
NOW = 1_800_000_000
BEARER = "ab" * 32


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


class Kv:
    """A fake KV over the transport signature (method, url, headers, body, timeout) -> (status, bytes)."""
    def __init__(self, put=200, stuck=False, tamper=False):
        self.d, self.calls, self.put, self.stuck, self.tamper = {}, [], put, stuck, tamper

    def __call__(self, method, url, headers, body, timeout=None):
        self.calls.append((method, url, headers.get("Authorization")))
        key = url.split("/values/")[1].split("?")[0]
        if method == "PUT":
            if self.put != 200:
                return self.put, b""
            self.d[key] = body if not self.tamper else b"{}"
            return 200, b"{}"
        if method == "GET":
            return (200, self.d[key]) if key in self.d else (404, b"")
        if method == "DELETE":
            if not self.stuck:
                self.d.pop(key, None)
            return 200, b"{}"
        return 405, b""


def refused(fn, *a):
    try:
        fn(*a)
        return False
    except K.Refused:
        return True


# grammar, before any call (SM-08)
kv = Kv()
for bad in ("cq7k2mp-b99x", "CQ7K2MP-B01", "../x", "cq7k2mp-b01/..", "", "cq7k2mx-b01", "cq7k2mp-b01\n"):
    check("register refuses the stem %r before any call" % bad, refused(K.register, TOKEN, bad, RUN, BEARER, NOW + 3600, NOW, kv))
    check("unregister refuses the stem %r before any call" % bad, refused(K.unregister, TOKEN, bad, kv))
for label, args in (("a run id that is not run<12 hex>", (TOKEN, STEM, "run-1", BEARER, NOW + 3600, NOW)), ("a bearer that is not 64 lowercase hex", (TOKEN, STEM, RUN, "A" * 64, NOW + 3600, NOW)),
                    ("a short bearer", (TOKEN, STEM, RUN, "a" * 63, NOW + 3600, NOW))):
    check("register refuses " + label, refused(K.register, *args, kv))
check("no call was made by any refusal above", kv.calls == [])

# expiration: the box token's own end, never missing, never over 24 h (N9)
for label, exp in (("no expiration", None), ("zero", 0), ("a string", "x"), ("in the past", NOW - 5), ("under 60 s ahead", NOW + 30), ("over 24 h", NOW + C.KV_TTL_MAX + 1), ("a bool", True)):
    check("register refuses an expiration that is %s, with no call" % label, refused(K.register, TOKEN, STEM, RUN, BEARER, exp, NOW, kv) and kv.calls == [])

# the happy path: PUT then a read-back of the same bytes
kv = Kv()
K.register(TOKEN, STEM, RUN, BEARER, NOW + 3 * 3600, NOW, kv)
check("register does a PUT with the expiration, then a GET, with the KV token", [c[0] for c in kv.calls] == ["PUT", "GET"] and all(c[2] == "Bearer " + TOKEN for c in kv.calls) and "expiration=%d" % (NOW + 3 * 3600) in kv.calls[0][1])
val = json.loads(list(kv.d.values())[0])
check("the value is {h: sha256(bearer), run} and never the bearer", val == {"h": hashlib.sha256(BEARER.encode()).hexdigest(), "run": RUN} and BEARER.encode() not in list(kv.d.values())[0])
check("the key is box:<stem>, URL-encoded", list(kv.d)[0] == "box%3A" + STEM and C.KV_NAMESPACE_ID in kv.calls[0][1])
check("a PUT that is not 200 is refused", refused(K.register, TOKEN, STEM, RUN, BEARER, NOW + 3600, NOW, Kv(put=500)))
check("a read-back of other bytes is refused", refused(K.register, TOKEN, STEM, RUN, BEARER, NOW + 3600, NOW, Kv(tamper=True)))

# unregister: gone only on a 404 read-back (SM-18, N9)
r = K.unregister(TOKEN, STEM, kv)
check("unregister deletes then reads back 404: gone", r["gone"] is True and r["get"] == 404 and kv.d == {})
st = Kv(stuck=True)
st.d["box%3A" + STEM] = b"x"
r = K.unregister(TOKEN, STEM, st)
check("a key that still reads 200 after the DELETE is not gone", r["gone"] is False and r["get"] == 200)
check("an unregister of a key that never existed is gone (404)", K.unregister(TOKEN, STEM, Kv())["gone"] is True)

# the grammars are the repo's own, not a copy that can drift
check("boxlog_kv STEM_RE is kinds.STEM_RE", K.STEM_RE.pattern.strip("^$") == kinds.STEM_RE.pattern.strip("^$"))
check("boxlog_kv RUN_RE is record.RUN_ID_RE", K.RUN_RE.pattern.strip("^$") == record.RUN_ID_RE.pattern.strip("^$"))

# residents (SM-20): the Worker and the namespace are singletons the owned-delete function refuses
check("parallel.py constants equal contract.py (it cannot import across directories)", par.BOXLOG_SCRIPT == C.SCRIPT and par.BOXLOG_KV_ID == C.KV_NAMESPACE_ID)
scope = par.Scope("cq7k2mp-", "cq7k2mp-b02")
check("classify says singleton for the Worker and for the namespace id", par.classify(scope, {}, "scripts", C.SCRIPT, None) == "singleton" and par.classify(scope, {}, "kv", "pf-box-log-live", C.KV_NAMESPACE_ID) == "singleton")
check("the Worker is in the singleton set", C.SCRIPT in par.SINGLETONS["scripts"])

b.PREFIX, b.JOB_ACCT = "cq7k2mp-", "a" * 32   # the lane a configured round would set

# validate_creds: the one place BOXLOG_* is allowed (N1, SM-03)
b.configure_boxlog("ok", RUN, TOKEN, Kv())
base = {"CLOUDFLARE_API_TOKEN": "t" * 40, "CLOUDFLARE_ACCOUNT_ID": b.JOB_ACCT}
good = {"BOXLOG_TOKEN": "a" * 64, "BOXLOG_URL": C.URL}


def vrefused(**kw):
    try:
        b.validate_creds(dict(base, **kw), stem=STEM)
        return False
    except b.Refused:
        return True


try:
    b.check_boxlog_creds(dict(base, **good), STEM)
    pair_ok = True
except b.Refused:
    pair_ok = False
check("the BOXLOG check takes the pair with the contract URL (validate_creds goes on to its other rules)", pair_ok)
check("validate_creds refuses another URL, a slash, http, a lone key, an upper-case or short bearer",
      all(vrefused(**kw) for kw in ({"BOXLOG_TOKEN": "a" * 64, "BOXLOG_URL": "https://example.invalid"}, {"BOXLOG_TOKEN": "a" * 64, "BOXLOG_URL": C.URL + "/"}, {"BOXLOG_TOKEN": "a" * 64, "BOXLOG_URL": C.URL.replace("https", "http")},
                                    {"BOXLOG_TOKEN": "a" * 64}, {"BOXLOG_URL": C.URL}, {"BOXLOG_TOKEN": "A" * 64, "BOXLOG_URL": C.URL}, {"BOXLOG_TOKEN": "a" * 63, "BOXLOG_URL": C.URL})))
b.configure_boxlog("failed", RUN, TOKEN, Kv())
check("validate_creds refuses BOXLOG_* when the deploy result is not ok (BOXLOG_DEPLOY_FAILED)", vrefused(**good))
b.configure_boxlog(None, None, None)

# SM-10: the bearer and its sha256 are scan needles, and a planted copy of either is found in output
nd = b.needles(b.prepare([BEARER])[0])
for label, data in (("the bearer", BEARER.encode()), ("its sha256", hashlib.sha256(BEARER.encode()).hexdigest().encode()), ("the bearer inside a header line", b"Authorization: Bearer " + BEARER.encode())):
    check("a planted copy of %s is found by the output scan" % label, b.scan(data, nd) > 0)
check("clean output is not a hit", b.scan(b"ordinary output\n", nd) == 0)

check("BOXLOG_TOKEN is in the broker SECRET_KEYS and BOXLOG_URL is not (SM-10)", "BOXLOG_TOKEN" in b.SECRET_KEYS and "BOXLOG_URL" not in b.SECRET_KEYS)

# a BOXLOG register with no KV token proves nothing (teardown still reads back)
b.configure_boxlog(None, RUN, None)
check("boxlog_unregister with no KV token is not gone", b.boxlog_unregister(STEM)["gone"] is False)
b.configure_boxlog(None, None, None)

print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)
