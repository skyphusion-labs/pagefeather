#!/usr/bin/env python3
"""#1983: down.sh survives two eventual-consistency traps found in the live SaaS teardown. Offline: a stub API, a stub terraform. No account.

  python3 -I deploy/wfp/tests/down-saas-teardown-test.py

1. shared_destroy (lib.sh): terraform destroy answers HTTP 400 code 1039 ("configured as a fallback origin") once, and then succeeds: the
   destroy is run again and succeeds (2 calls). A refusal that outlasts the bound (SHARED_DESTROY_WAIT_S) is exit 1 with the terraform
   output and a REFUSED line, never a success; any other failure stops at the first call; a first-try success is one call.
2. ns_script_state / ns_gone (lib.sh) through the real `api` against a stub: a script of a namespace that reads 404 is GONE (a rerun after
   a partial shared destroy reaches the shared destroy and the purge budget); the namespace GET answering anything else (200, 500, junk)
   with the list unreadable stays unknown; the readable-list cases (present, gone, ghost) are unchanged.
Mutants, each on a copy of lib.sh beside it: no retry; a timeout read as success; every failure retried; the namespace check removed;
the list 404 read as gone without the namespace read; a namespace 200 read as gone. Each must go red here.
"""
import atexit
import http.server
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
WFP = os.path.normpath(os.path.join(HERE, ".."))
LIB = os.path.join(WFP, "lib.sh")
NS = "wp-test"
fails = 0
routes = {}


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-600:] + ")") if detail else ""))
        fails += 1


class Stub(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        p = self.path
        key = "list" if p.endswith("/scripts?per_page=1000") else ("one" if "/scripts/" in p else "ns")
        code, body = routes.get(key, (404, {}))
        b = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stub)
threading.Thread(target=srv.serve_forever, daemon=True).start()
API = "http://127.0.0.1:%d" % srv.server_address[1]
T = tempfile.mkdtemp(prefix="down-saas-teardown-test.")
atexit.register(shutil.rmtree, T, True)
ENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.environ.get("HOME", "/tmp"), "TMPDIR": os.environ.get("TMPDIR", "/tmp"),
       "ACCOUNT_ID": "acc1", "CLOUDFLARE_API_TOKEN": "t", "WFP_API": API, "NAMESPACE": NS}


def sh(script, lib=LIB, extra=None):
    e = dict(ENV, **(extra or {}))
    p = subprocess.run(["bash", "-c", '. "$0"; ' + script, lib], env=e, capture_output=True, text=True, timeout=120)
    return p.returncode, p.stdout, p.stderr


# ---- 1. shared_destroy
print("== 1. shared_destroy: code 1039 once, then success")
E1039 = "Error: failed to delete DNS record: DELETE .../dns_records/x: 400 code 1039: Deletion of this record is not allowed. This has been configured as a fallback origin server for SSL for SaaS."


def destroy(lib, fail_text, fail_times, cap="3", poll="0.2"):
    """Run shared_destroy with a stub tfr that fails fail_times times (printing fail_text), then succeeds. (rc, calls, out, err)."""
    cnt = os.path.join(T, "cnt")
    open(cnt, "w").write("0")
    script = ('tfr() { local n=$(cat "%s"); n=$((n+1)); echo $n > "%s"; if [ "$n" -le %d ]; then echo "%s" >&2; return 1; fi; echo applied; return 0; }; '
              'shared_destroy; echo "rc=$?"; echo "calls=$(cat "%s")"') % (cnt, cnt, fail_times, fail_text, cnt)
    rc, out, err = sh(script, lib, {"SHARED_DESTROY_WAIT_S": cap, "SHARED_DESTROY_POLL_S": poll})
    m = re.search(r"rc=(\d+)", out)
    c = re.search(r"calls=(\d+)", out)
    return int(m.group(1)) if m else -1, int(c.group(1)) if c else -1, out, err


def checks(lib, tag=""):
    res = []
    rc, calls, out, err = destroy(lib, E1039, 1)
    res.append(("1039 once, then success: rc 0 on the 2nd call (waits, retries)", rc == 0 and calls == 2, (rc, calls, err)))
    rc, calls, out, err = destroy(lib, E1039, 99, cap="1", poll="0.3")
    res.append(("1039 outlasting the bound: rc 1, REFUSED, terraform output shown, never a success", rc == 1 and calls >= 2 and "REFUSED" in err and "code 1039" in err, (rc, calls, err)))
    rc, calls, out, err = destroy(lib, "Error: 403 forbidden", 99)
    res.append(("another failure: stops at the FIRST call with its rc and its output (not retried)", rc == 1 and calls == 1 and "forbidden" in err and "REFUSED" not in err, (rc, calls, err)))
    rc, calls, out, err = destroy(lib, E1039, 0)
    res.append(("success on the first try: one call, rc 0", rc == 0 and calls == 1, (rc, calls, err)))
    return res


for name, cond, detail in checks(LIB):
    ok(name, cond, detail)
rc, out, err = sh("shared_destroy", LIB, {"SHARED_DESTROY_WAIT_S": "0"})
ok("a bad bound (0) is exit 2, not an endless loop", rc == 2 and "must be 1 to 600" in err, (rc, err))

# ---- 2. ns_script_state / ns_gone
print("== 2. a namespace that is gone means its scripts are gone")
LISTOK = (200, {"success": True, "result": [{"id": "other"}]})
NSOK = (200, {"success": True, "result": {"namespace_name": NS}})
NF = (404, {"success": False, "errors": [{"code": 100119, "message": "namespace not found"}]})
SRV = (500, {"success": False})
CASES = [
    ("list 404 and namespace 404 (a rerun after the shared destroy)", dict(list=NF, one=NF, ns=NF), "gone"),
    ("list 404, script 404, namespace 200: not told gone", dict(list=NF, one=NF, ns=NSOK), "unknown"),
    ("list 500, namespace 500: unknown", dict(list=SRV, one=SRV, ns=SRV), "unknown"),
    ("list 500, namespace 404: the namespace is gone, so its scripts are", dict(list=SRV, one=SRV, ns=NF), "gone"),
    ("list 404, namespace answers junk (200 with no body): unknown", dict(list=NF, one=NF, ns=(200, {})), "unknown"),
    ("list ok without the script, script 404 (unchanged)", dict(list=LISTOK, one=NF, ns=NSOK), "gone"),
    ("list ok WITH the script (unchanged)", dict(list=(200, {"success": True, "result": [{"id": "site-cacheprobe"}]}), one=(200, {"result": {"id": "site-cacheprobe"}}), ns=NSOK), "present"),
    ("list ok without it, the single GET a ghost (unchanged)", dict(list=LISTOK, one=(200, {"success": True, "result": {"id": None, "script": {"id": None}}}), ns=NSOK), "gone"),
]


def state(lib, kw):
    routes.clear()
    routes.update(kw)
    rc, out, err = sh("ns_script_state site-cacheprobe", lib)
    return out.strip()


for label, kw, want in CASES:
    got = state(LIB, kw)
    ok("%s: %s" % (label, want), got == want, got)
routes.clear()
routes.update(dict(list=NF, one=NF, ns=NF))
rc, out, err = sh("ns_gone site-cacheprobe site-cacheprobe; echo rc=$?", LIB, {"GONE_WAIT_S": "2", "GONE_POLL_S": "1"})
ok("ns_gone on a gone namespace returns at once (the rerun goes on to the shared destroy and the purge budget)", "rc=0" in out and "is gone" in out, (out, err))
routes.update(dict(list=SRV, one=SRV, ns=SRV))
rc, out, err = sh("ns_gone site-cacheprobe site-cacheprobe; echo rc=$?", LIB, {"GONE_WAIT_S": "2", "GONE_POLL_S": "1"})
ok("control: ns_gone with every read failing still stops (exit 1, NOT known to be gone): the instrument can say unknown", rc == 1 and "NOT known to be gone" in err, (rc, out, err))

# ---- mutants: a copy of lib.sh beside it (it finds its siblings by its own directory)
print("== mutants")
src = open(LIB).read()


def mutant(name, a, b):
    assert src.count(a) == 1, name
    p = os.path.join(WFP, "lib.mutant-%s-%d.sh" % (name, os.getpid()))
    open(p, "w").write(src.replace(a, b, 1))
    try:
        bad = [n for n, c, d in checks(p) if not c]
        for label, kw, want in CASES:
            if state(p, kw) != want:
                bad.append(label)
    finally:
        os.remove(p)
    ok("mutant %s: RED (%d check(s) failed)" % (name, len(bad)), len(bad) > 0)


mutant("no-retry", "    if grep -q '1039' \"$lg\" && grep -qi 'fallback origin' \"$lg\"; then", "    if false; then")
mutant("timeout-as-success", '        echo "REFUSED: the destroy was still refused', '        return 0; echo "REFUSED: the destroy was still refused')
mutant("every-failure-retried", "    if grep -q '1039' \"$lg\" && grep -qi 'fallback origin' \"$lg\"; then", "    if true; then")
mutant("ns-check-removed", 'print("gone" if nc == "404" else "unknown"); sys.exit()', 'print("unknown"); sys.exit()')
mutant("list-404-as-gone", 'print("gone" if nc == "404" else "unknown"); sys.exit()', 'print("gone" if lc == "404" else "unknown"); sys.exit()')
mutant("ns-200-as-gone", 'print("gone" if nc == "404" else "unknown"); sys.exit()', 'print("gone" if nc in ("404", "200") else "unknown"); sys.exit()')
print("all passed" if fails == 0 else "%d failed" % fails)
sys.exit(1 if fails else 0)
