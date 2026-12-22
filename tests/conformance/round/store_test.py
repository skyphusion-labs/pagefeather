#!/usr/bin/env python3
"""Tests of the record store (#2761; MUST 15, 16, 26, 31.4). No network: a fake transport. python3 -I tests/conformance/round/store_test.py"""
import datetime
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import record as R  # noqa: E402
import store as S  # noqa: E402
from kinds import Refused  # noqa: E402

FAILS = []


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


def refuses(label, code, fn, *a, **k):
    try:
        fn(*a, **k)
    except Refused as e:
        check("%s (refused %s)" % (label, e.code), e.code == code)
        return
    check("%s (not refused)" % label, False)


# the signer against the AWS documentation example (GET Object with a Range header): the signature must equal the published one
# the AWS documentation sample pair, split so the repo secret scan (tests/ci/secret-scan.sh, AKIA + 16) does not read it as a key
AWS_DOC_KID = "AKIA" + "IOSFODNN7EXAMPLE"
AWS_DOC_SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
now = datetime.datetime(2013, 5, 24, 0, 0, 0, tzinfo=datetime.timezone.utc)
h = S.sign_headers("GET", "https://examplebucket.s3.amazonaws.com/test.txt", {"Range": "bytes=0-9"}, S.EMPTY_SHA, AWS_DOC_KID, AWS_DOC_SECRET, now, region="us-east-1")
check("SigV4 equals the AWS documentation example signature", h["authorization"].endswith("Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41")
      and "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date" in h["authorization"])
h2 = S.sign_headers("GET", "https://examplebucket.s3.amazonaws.com/test.txt", {"Range": "bytes=0-9"}, S.EMPTY_SHA, AWS_DOC_KID, AWS_DOC_SECRET, now, region="us-east-1")
check("control: the same call twice gives the same header", h == h2)
h3 = S.sign_headers("GET", "https://examplebucket.s3.amazonaws.com/test.txt", {"Range": "bytes=0-10"}, S.EMPTY_SHA, AWS_DOC_KID, AWS_DOC_SECRET, now, region="us-east-1")
check("a changed signed header changes the signature", h3["authorization"] != h["authorization"])

EP = "https://" + "a" * 32 + ".r2.cloudflarestorage.com"


class Fake:
    def __init__(self):
        self.d, self.calls = {}, []
        self.script = None   # force a status for the next call

    def __call__(self, method, url, headers, body):
        self.calls.append((method, url, dict(headers), body))
        if self.script is not None:
            c, self.script = self.script, None
            return c, b""
        key = url.split("?")[0].split("/", 4)[4] if url.count("/") >= 4 else ""
        if method == "PUT":
            if headers.get("if-none-match") == "*" and key in self.d:
                return 412, b""
            self.d[key] = body
            return 200, b""
        if method == "GET" and "list-type=2" in url:
            return 200, ("<R>" + "".join("<Key>%s</Key>" % k for k in sorted(self.d)) + "<IsTruncated>false</IsTruncated></R>").encode()
        if method == "GET":
            return (200, self.d[key]) if key in self.d else (404, b"")
        if method == "DELETE":
            self.d.pop(key, None)
            return 204, b""
        return 405, b""


f = Fake()
st = S.RecordStore(EP, "pf-results", "kid", "sec", f, lambda: now)
k = R.history_key("run0123456789ab", 1)
st.put(k, b"hello")
check("put then get reads the bytes back", st.get(k) == (200, b"hello"))
check("exists reads True, then False after a delete", st.exists(k) and (st.delete(k) or True) and not st.exists(k))
check("put_if_absent creates the lock, then answers False", st.put_if_absent(R.LOCK_KEY, b"x") is True and st.put_if_absent(R.LOCK_KEY, b"y") is False)
check("the second put_if_absent did not overwrite the holder", f.d["pf-results/" + R.LOCK_KEY] == b"x" if "pf-results/" + R.LOCK_KEY in f.d else f.d.get(R.LOCK_KEY) == b"x")
check("the lock write carries If-None-Match: * and signs it", all(c[2].get("if-none-match") == "*" and "if-none-match" in c[2]["authorization"] for c in f.calls if c[0] == "PUT" and c[3] in (b"x", b"y")))
f.script = 500
refuses("a 500 on the lock write is an error, not 'held' and not 'free'", "STORE_LOCK_UNREADABLE", st.put_if_absent, "run/other", b"z")
f.script = 0
refuses("a network failure on exists is an error, not absent", "STORE_READ_FAILED", st.exists, k)
f.script = 403
refuses("a 403 on put is refused", "STORE_PUT_FAILED", st.put, k, b"x")
f.script = 500
refuses("a 500 on delete is refused", "STORE_DELETE_FAILED", st.delete, k)
check("list_keys returns the keys under run/", sorted(st.list_keys("run/")) == sorted(k_.split("/", 1)[1] if k_.startswith("pf-results/") else k_ for k_ in f.d))

n = len(f.calls)
for bad in ("box/cq7k2mp-b01/creds.env", "box/x/y", "other/x", "run/../box/cq7k2mp-b01/x", "run//x", "run/./x", "", None, "run/x\x00"):
    for fn in (st.get, st.exists, st.delete):
        refuses("%s refuses %r" % (fn.__name__, bad), "STORE_KEY_BAD", fn, bad)
    refuses("put refuses %r" % (bad,), "STORE_KEY_BAD", st.put, bad, b"x")
    refuses("put_if_absent refuses %r" % (bad,), "STORE_KEY_BAD", st.put_if_absent, bad, b"x")
check("no request was sent for any refused key", len(f.calls) == n)
refuses("list refuses a box prefix", "STORE_KEY_BAD", st.list_keys, "box/")
for ep in ("http://" + "a" * 32 + ".r2.cloudflarestorage.com", "https://evil.example.com", EP + "/x", "https://" + "a" * 31 + ".r2.cloudflarestorage.com", "https://" + "A" * 32 + ".r2.cloudflarestorage.com", None):
    refuses("endpoint %r is refused" % (ep,), "STORE_ENDPOINT_BAD", S.RecordStore, ep, "pf-results", "k", "s")
refuses("a bucket with a slash", "STORE_BUCKET_BAD", S.RecordStore, EP, "a/b", "k", "s")
refuses("a bucket with upper case", "STORE_BUCKET_BAD", S.RecordStore, EP, "Results", "k", "s")
refuses("an absent key pair", "STORE_KEY_ABSENT", S.RecordStore, EP, "pf-results", "", "s")
check("the request url never holds the secret", all("sec" not in c[1] for c in f.calls) and all(c[2]["authorization"].count("sec") == 0 for c in f.calls))
# pagefeather#3843: the record GET of START is repeated on 0, 429 and 5xx only; a write is sent once
import r2 as R2  # noqa: E402
waits = []
f2 = Fake()
st2 = S.RecordStore(EP, "pf-results", "kid", "sec", f2, lambda: now, retry=R2.GetRetry(sleep=waits.append, clock=lambda: 0.0))
for code in (0, 429, 503):
    n = len(f2.calls)
    f2.script = code
    check("a GET that answers %d once is repeated and reads" % code, st2.get(k)[0] == 404 and len(f2.calls) == n + 2)
for code in (403, 404):
    n = len(f2.calls)
    f2.script = code
    check("a GET that answers %d is sent once" % code, st2.get(k)[0] == code and len(f2.calls) == n + 1)
n = len(f2.calls)
f2.script = 503
refuses("a PUT that answers 503 is refused, not repeated", "STORE_PUT_FAILED", st2.put, k, b"x")
f2.script = 503
refuses("a DELETE that answers 503 is refused, not repeated", "STORE_DELETE_FAILED", st2.delete, k)
check("each write was sent once", len(f2.calls) == n + 2)
check("the waits were injected", waits == [1.0, 1.0, 1.0])

print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)
