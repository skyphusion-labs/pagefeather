#!/usr/bin/env python3
"""deploy/lib/cf_retry.py against every case of deploy/lib/cf-retry-vectors.json (#2078).

A fake opener answers each case's answers in order; the sleeps are recorded, not slept. Each case checks the count of
requests sent, the waits, what the caller sees, one log line per retry with the method, the masked path, the code and
the try number, and that no line holds the token. CF_RETRY_HELPER points it at another copy (the mutation runs).

  python3 -I deploy/tests/cf-retry-py-test.py
"""
import email.message
import importlib.util
import io
import json
import os
import socket
import sys
import urllib.error
import urllib.request

for _k in ("CF_RETRY_TRIES", "CF_RETRY_BASE_S", "CF_RETRY_AFTER_MAX_S"):
    os.environ.pop(_k, None)  # the vectors are the defaults
HERE = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.join(HERE, "..", "lib")
spec = importlib.util.spec_from_file_location("cf_retry", os.environ.get("CF_RETRY_HELPER") or os.path.join(LIB, "cf_retry.py"))
cf_retry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cf_retry)
VEC = json.load(open(os.path.join(LIB, "cf-retry-vectors.json")))
TOKEN = "tok-SECRET-2078"
URL = "https://api.cloudflare.com/client/v4/accounts/0123abcd/workers/scripts/wp-one?x=1"
fails = 0


def check(name, got, want):
    global fails
    if got == want:
        print("ok   " + name)
    else:
        fails += 1
        print("FAIL %s: got %r, want %r" % (name, got, want))


class FakeResp:
    def __init__(self, status, headers, body):
        self.status, self.headers, self._b = status, headers, body

    def read(self):
        return self._b

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def opener_for(answers, sent):
    def opener(req, timeout=None, **kw):
        sent.append(req.get_method())
        a = answers[min(len(sent), len(answers)) - 1]
        if "error" in a:
            raise {
                "connect": urllib.error.URLError(ConnectionRefusedError(61, "refused")),
                "timeout": urllib.error.URLError(socket.timeout("timed out")),
                "drop": ConnectionResetError(54, "reset"),
            }[a["error"]]
        h = email.message.Message()
        if a.get("retry_after"):
            h["Retry-After"] = a["retry_after"]
        body = a.get("body", "").encode()
        if a["status"] >= 400:
            raise urllib.error.HTTPError(req.full_url, a["status"], "x", h, io.BytesIO(body))
        return FakeResp(a["status"], h, body)
    return opener


for c in VEC["cases"]:
    sent, sleeps, logs = [], [], []
    req = urllib.request.Request(URL, method=c["method"], headers={"Authorization": "Bearer " + TOKEN},
                                 data=b"{}" if c["method"] in ("POST", "PUT", "PATCH") else None)
    seen = None
    try:
        r = cf_retry.urlopen(req, timeout=5, idempotent=c.get("idempotent", False), opener=opener_for(c["answers"], sent),
                             sleep=sleeps.append, log=logs.append)
        seen = ("status", r.status)
        r.read()
    except urllib.error.HTTPError as e:
        seen = ("status", e.code)
        want_body = c["answers"][len(sent) - 1].get("body", "").encode()
        check(c["name"] + ": the HTTPError still carries the last body", e.read(), want_body)
    except Exception as e:  # noqa: BLE001
        seen = ("error", cf_retry.error_kind(e))
    ex = c["expect"]
    check(c["name"] + ": requests sent", len(sent), ex["tries"])
    check(c["name"] + ": waits", sleeps, ex["sleeps"])
    check(c["name"] + ": the caller sees", seen, ("error", ex["error"]) if "error" in ex else ("status", ex["status"]))
    retries = [m for m in logs if "retrying in" in m]
    check(c["name"] + ": one log line per retry", len(retries), len(ex["sleeps"]))
    for i, m in enumerate(retries, 1):
        a = c["answers"][i - 1]
        label = {"connect": "no connection", "timeout": "a timeout", "drop": "a dropped connection"}.get(a.get("error"), "HTTP %s" % a.get("status"))
        ok = m.startswith("cf api: %s /accounts/<acct>/workers/scripts/wp-one answered %s" % (c["method"], label)) and ("try %d of 4" % i) in m
        check(c["name"] + ": retry line %d names method, path, code and try" % i, ok, True)
    check(c["name"] + ": no line holds the token or the account id", any(TOKEN in m or "0123abcd" in m or "x=1" in m for m in logs), False)

print("cf_retry.py: %d failure(s)" % fails)
sys.exit(1 if fails else 0)
