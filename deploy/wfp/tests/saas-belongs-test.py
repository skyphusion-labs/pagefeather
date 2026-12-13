#!/usr/bin/env python3
"""#1904: up.sh checks the SaaS zone belongs to ACCOUNT_ID and holds the fallback hostname, before the build and any write.
Offline: a stub API answers GET /zones/<id>, a terraform shim logs every call. No account, no secrets, no terraform binary.

  python3 -I deploy/wfp/tests/saas-belongs-test.py

Refusal rows assert exit 2, both values printed, exactly ONE request (the zone GET) and ZERO terraform calls. The pass row
asserts the check asked once and said nothing. Non-200 rows serve a MATCHING body with the bad code, so a
check that reads the body and ignores the status goes red. Mutants (check removed, account compare off, hostname compare
off, the dot dropped, a non-200 read as a pass) go red here; see the PR for the run.
"""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
WFP = os.path.normpath(os.path.join(HERE, ".."))
BASE_PATH = os.environ.get("PATH", "/usr/bin:/bin")
Z = "0123456789abcdef0123456789abcdef"
ACC = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
ZNAME = "zone.example"
FB = "fallback.zone.example"
fails = 0
reqs = []
answer = {"code": 200, "body": b""}


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-700:] + ")") if detail else ""))
        fails += 1


def zone_body(account=ACC, name=ZNAME, zid=Z, success=True):
    return json.dumps({"success": success, "errors": [], "messages": [], "result": {"id": zid, "name": name, "account": {"id": account, "name": "x"}, "plan": {"legacy_id": "free"}}}).encode()


class Stub(http.server.BaseHTTPRequestHandler):
    def _any(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        reqs.append(self.command + " " + self.path)
        if "/custom_hostnames" in self.path:
            b = json.dumps({"success": True, "errors": [], "messages": [], "result": [], "result_info": {"count": 0, "page": 1, "per_page": 1, "total_count": 0, "total_pages": 0}}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)
            return
        b = answer["body"]
        self.send_response(answer["code"])
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = _any

    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stub)
threading.Thread(target=srv.serve_forever, daemon=True).start()
API = "http://127.0.0.1:%d" % srv.server_address[1]
T = tempfile.mkdtemp(prefix="saas-belongs-test.")
bindir = os.path.join(T, "bin"); os.makedirs(bindir)
calls = os.path.join(T, "tf.log")
with open(os.path.join(bindir, "terraform"), "w") as f:
    f.write('#!/bin/sh\nprintf \'%s\\n\' "$*" >> "@CALLS@"\nexit 1\n'.replace("@CALLS@", calls))
os.chmod(os.path.join(bindir, "terraform"), 0o755)


def run(code, body, env=None, saas=True, api=API, up=None):
    """Run up.sh. Returns (rc, output, requests, terraform calls). It is killed at the first terraform call."""
    answer["code"], answer["body"] = code, body
    open(calls, "w").close()
    del reqs[:]
    e = {"PATH": bindir + ":" + BASE_PATH, "HOME": os.environ.get("HOME", "/tmp"), "TMPDIR": os.environ.get("TMPDIR", "/tmp"), "WFP_API": api,
         "WFP_STATE": "local", "CLOUDFLARE_API_TOKEN": "t", "ACCOUNT_ID": ACC, "BUILD": "0", "GONE_WAIT_S": "1"}
    if saas:
        e.update({"WFP_SAAS_ZONE_ID": Z, "WFP_SAAS_FALLBACK": FB})
    e.update(env or {})
    p = subprocess.Popen(["bash", up or os.path.join(WFP, "up.sh")], env=e, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, cwd=WFP)
    t0 = time.time()
    while time.time() - t0 < 25 and p.poll() is None and os.path.getsize(calls) == 0:
        time.sleep(0.1)
    if p.poll() is None:
        p.kill()
    out = p.communicate()[0]
    return p.returncode, out, list(reqs), [l for l in open(calls).read().splitlines() if l]


def refused(label, code, body, env=None, show=(), api=API, gets=1):
    rc, out, rq, tf = run(code, body, env, api=api)
    ok("%s: exit 2, %s, ZERO terraform calls" % (label, "one zone GET only" if gets == 1 else "%d zone GETs (the retry, #2078)" % gets),
       rc == 2 and tf == [] and (rq == ["GET /zones/" + Z] * gets or api != API) and "REFUSED" in out and all(x in out for x in show) and "Traceback" not in out, (rc, rq, tf, out))


print("== #1904 saas_zone_check")
rc, out, rq, tf = run(200, zone_body())
# up.sh's next gate (a build check, no terraform shim call before it) stops the run offline; what matters is that the zone
# check asked once and said nothing.
ok("match: the zone is the account's and the fallback is inside it: the zone check and the SaaS read (#1975) ask once each and pass (requests %s)" % rq, rq == ["GET /zones/" + Z, "GET /zones/" + Z + "/custom_hostnames?per_page=1"] and "REFUSED" not in out and "SaaS zone" not in out, (rc, rq, tf, out))
rc, out, rq, tf = run(200, zone_body(), saas=False)
ok("no SaaS zone set: no zone request at all and no refusal", rq == [] and "REFUSED" not in out, (rc, rq, tf, out))
refused("account mismatch", 200, zone_body(account="other-account"), show=("other-account", ACC))
refused("hostname outside the zone", 200, zone_body(name="elsewhere.example"), show=(FB, "elsewhere.example"))
refused("a fallback that ends with the zone name WITHOUT the dot", 200, zone_body(), env={"WFP_SAAS_FALLBACK": "evilzone.example"}, show=("evilzone.example", ".zone.example"))
refused("a fallback that is the zone apex", 200, zone_body(), env={"WFP_SAAS_FALLBACK": ZNAME}, show=(ZNAME,))
refused("a fallback in a sibling zone that shares a suffix", 200, zone_body(), env={"WFP_SAAS_FALLBACK": "fallback.myzone.example"}, show=("fallback.myzone.example",))
refused("the zone name is a parent of the fallback only by text (zone one.example, fallback two.example)", 200, zone_body(name="one.example"), env={"WFP_SAAS_FALLBACK": "x.two.example"})
for code in (403, 404, 401, 301, 204):
    refused("HTTP %d with a body that would otherwise match" % code, code, zone_body(), show=(str(code),))
# #2078: a 5xx is retried (4 tries) and each retry prints its code; it still refuses after the last try.
refused("HTTP 500 with a body that would otherwise match", 500, zone_body(), env={"CF_RETRY_BASE_S": "0"}, show=("500", "cf api: GET", "try 1 of 4", "no tries left"), gets=4)
refused("HTTP 200 with a body that is not JSON", 200, b"<html>nope</html>", show=("cannot be read",))
refused("HTTP 200 with success false", 200, zone_body(success=False), show=("success false",))
refused("HTTP 200 with another zone's id", 200, zone_body(zid="f" * 32), show=("another zone",))
refused("HTTP 200 with no account", 200, json.dumps({"success": True, "result": {"id": Z, "name": ZNAME}}).encode(), show=("cannot be read",))
refused("HTTP 200 with a null result", 200, json.dumps({"success": True, "result": None}).encode(), show=("cannot be read",))
refused("HTTP 200 with an empty body", 200, b"", show=("cannot be read",))
refused("HTTP 200 with a list body", 200, b"[]", show=("cannot be read",))
refused("no answer at all (nothing listens)", 200, zone_body(), api="http://127.0.0.1:9")
import shutil
shutil.rmtree(T, ignore_errors=True)
print("all passed" if fails == 0 else "%d failed" % fails)
sys.exit(1 if fails else 0)
