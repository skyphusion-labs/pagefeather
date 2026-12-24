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
import ssl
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

# ernst rt1209 #5: a TLS error other than a failed certificate check may come after Cloudflare acted: a drop, so a
# POST is not sent again. A failed certificate check is "never sent".
import ssl  # noqa: E402
check("an SSLError while reading is a drop", cf_retry.error_kind(urllib.error.URLError(ssl.SSLError("bad record"))), "drop")
check("a failed certificate check is no connection", cf_retry.error_kind(urllib.error.URLError(ssl.SSLCertVerificationError("cert"))), "connect")
sent = []
def ssl_then_ok(req, timeout=None, **kw):
    sent.append(1)
    raise urllib.error.URLError(ssl.SSLError("EOF"))
try:
    cf_retry.urlopen(urllib.request.Request(URL, method="POST", data=b"{}"), opener=ssl_then_ok, sleep=lambda s: None, log=lambda m: None)
except urllib.error.URLError:
    pass
check("a POST that hit a TLS error mid-answer is sent once", len(sent), 1)
# ernst rt1209 #6: a file body reaches every try; a strange Retry-After falls back to the backoff, never raises.
bodies = []
def record(req, timeout=None, **kw):
    bodies.append(req.data)
    if len(bodies) == 1:
        raise urllib.error.HTTPError(req.full_url, 502, "x", email.message.Message(), io.BytesIO(b""))
    return FakeResp(200, email.message.Message(), b"{}")
cf_retry.urlopen(urllib.request.Request(URL, method="PUT", data=io.BytesIO(b"the-body")), opener=record, sleep=lambda s: None, log=lambda m: None)
check("a file body is sent whole on every try", bodies, [b"the-body", b"the-body"])
for ra in ("\u00b2", "9" * 5000, "-1", "1.5"):
    sl = []
    h = email.message.Message(); h["Retry-After"] = ra
    answers = iter([urllib.error.HTTPError(URL, 429, "x", h, io.BytesIO(b"")), None])
    def op(req, timeout=None, **kw):
        e = next(answers)
        if e:
            raise e
        return FakeResp(200, email.message.Message(), b"{}")
    try:
        r = cf_retry.urlopen(urllib.request.Request(URL), opener=op, sleep=sl.append, log=lambda m: None)
        got = (r.status, sl)
    except Exception as e:  # noqa: BLE001
        got = repr(e)[:60]
    check("Retry-After %r: the backoff, no exception" % ra[:8], got, (200, [2]))
# Knobs: digits only, tries capped at 10.
for v, want in (("abc", 4), ("99", 10), ("0", 1)):
    os.environ["CF_RETRY_TRIES"] = v
    n = []
    def five(req, timeout=None, **kw):
        n.append(1)
        raise urllib.error.HTTPError(req.full_url, 503, "x", email.message.Message(), io.BytesIO(b""))
    try:
        cf_retry.urlopen(urllib.request.Request(URL), opener=five, sleep=lambda s: None, log=lambda m: None)
    except urllib.error.HTTPError:
        pass
    check("CF_RETRY_TRIES=%s: %d tries" % (v, want), len(n), want)
os.environ.pop("CF_RETRY_TRIES", None)
# A redirect crosses origins. The target must receive no request at all (#3786).
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread
from unittest.mock import patch


class Redirect(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        hits.append(self.path)
        if self.path == "/start":
            self.send_response(307)
            self.send_header("Location", "http://localhost:%d/target" % self.server.server_port)
        else:
            self.send_response(200)
        self.end_headers()


with HTTPServer(("127.0.0.1", 0), Redirect) as server:
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = "http://127.0.0.1:%d" % server.server_port
    try:
        hits = []
        try:
            status = cf_retry.urlopen(urllib.request.Request(base + "/start", headers={"Authorization": "Bearer fixture"}), timeout=5).status
        except urllib.error.HTTPError as error:
            status = error.code
        check("default refuses redirect", (status, hits), (307, ["/start"]))
        hits = []
        try:
            status = cf_retry.urlopen(urllib.request.Request(base + "/start", headers={"Authorization": "Bearer fixture"}), timeout=5, context=ssl.create_default_context()).status
        except urllib.error.HTTPError as error:
            status = error.code
        check("TLS context refuses redirect", (status, hits), (307, ["/start"]))
        hits = []
        spec = importlib.util.spec_from_file_location("snapshot", os.path.join(HERE, "..", "wfp", "snapshot.py"))
        snapshot = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(snapshot)
        with patch.dict(os.environ, WFP_API=base, CLOUDFLARE_API_TOKEN="fixture"):
            check("snapshot refuses redirect", (snapshot.api("/start")[0], hits), (307, ["/start"]))
    finally:
        server.shutdown()
        thread.join()


print("cf_retry.py: %d failure(s)" % fails)
sys.exit(1 if fails else 0)
