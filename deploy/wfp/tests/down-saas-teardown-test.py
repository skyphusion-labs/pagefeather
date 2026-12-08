#!/usr/bin/env python3
"""#1983: down.sh survives two eventual-consistency traps found in the live SaaS teardown. Offline: a stub API, a stub terraform. No account.

  python3 -I deploy/wfp/tests/down-saas-teardown-test.py

1. shared_destroy (lib.sh): terraform destroy answers HTTP 400 code 1039 ("configured as a fallback origin") once, and then succeeds: the
   destroy is run again (2 calls). The retry needs "1039" and "fallback origin" on ONE line: only one half, or the halves on two lines,
   is not retried (1 call). A refusal that outlasts the bound is exit 1 with the output and a REFUSED line, never a success. The bound is
   checked before sleeping, so a poll longer than the bound does not overrun it. The poll is a whole number of seconds, 1 or more.
2. ns_script_state / ns_gone (lib.sh) through the real `api` against a stub: a script of a namespace that reads 404 is GONE only when the
   state no longer holds a namespace or every one it holds is named $NAMESPACE (Ernst B1: a wrong NAMESPACE also reads 404 while the script
   sits in the real namespace, and must stop); an unreadable state is unknown; the other answers are as before.
3. shared_namespace_check (lib.sh, down.sh's first check): the state's recorded namespace must be $NAMESPACE, else exit 2 naming both.
Mutants, each on a copy of lib.sh beside it, must go red: no retry; a timeout read as success; every failure retried; only the 1039 half;
only the phrase half; a poll of 0 accepted; the bound checked after the sleep; the namespace check removed; the list 404 read as gone; a
namespace 200 read as gone; the state comparison dropped from the 404 arm; the namespace comparison dropped from shared_namespace_check.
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
import time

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
STATEF = os.path.join(T, "state.json")


def sh(script, lib=LIB, extra=None):
    e = dict(ENV, **(extra or {}))
    p = subprocess.run(["bash", "-c", '. "$0"; ' + script, lib], env=e, capture_output=True, text=True, timeout=120)
    return p.returncode, p.stdout, p.stderr


def state_json(names):
    """A `terraform show -json` state holding one dispatch namespace per name (none for an empty list)."""
    rs = [{"mode": "managed", "type": "cloudflare_workers_for_platforms_dispatch_namespace", "address": "cloudflare_workers_for_platforms_dispatch_namespace.wfp",
           "values": {"name": n, "namespace_name": n}} for n in names]
    return json.dumps({"format_version": "1.0", "values": {"root_module": {"resources": rs}}})


# tfr stand-in: `tfr shared show -json` prints the crafted state file; "FAIL" in the file makes it fail (an unreadable state)
TFR = 'tfr() { shift; if [ "$1 $2" = "show -json" ]; then if grep -q FAIL "%s"; then return 1; fi; cat "%s"; else return 1; fi; }; ' % (STATEF, STATEF)


def set_state(text):
    open(STATEF, "w").write(text)


# ---- 1. shared_destroy
E1039 = "Error: failed to delete DNS record: DELETE .../dns_records/x: 400 code 1039: Deletion of this record is not allowed. This has been configured as a fallback origin server for SSL for SaaS."


def destroy(lib, fail_text, fail_times, cap="3", poll="1"):
    """Run shared_destroy with a stub tfr that fails fail_times times (printing fail_text), then succeeds. (rc, calls, seconds, err)."""
    cnt = os.path.join(T, "cnt")
    open(cnt, "w").write("0")
    ftxt = os.path.join(T, "failtext")
    open(ftxt, "w").write(fail_text + "\n")
    script = ('tfr() { local n=$(cat "%s"); n=$((n+1)); echo $n > "%s"; if [ "$n" -le %d ]; then cat "%s" >&2; return 1; fi; echo applied; return 0; }; '
              'shared_destroy; echo "rc=$?"; echo "calls=$(cat "%s")"') % (cnt, cnt, fail_times, ftxt, cnt)
    t0 = time.time()
    rc, out, err = sh(script, lib, {"SHARED_DESTROY_WAIT_S": cap, "SHARED_DESTROY_POLL_S": poll})
    m = re.search(r"rc=(\d+)", out)
    c = re.search(r"calls=(\d+)", out)
    return (int(m.group(1)) if m else -1), (int(c.group(1)) if c else -1), time.time() - t0, err


def destroy_rows(lib):
    r = []
    rc, calls, sec, err = destroy(lib, E1039, 1)
    r.append(("1039 once, then success: rc 0 on the 2nd call (waits, retries)", rc == 0 and calls == 2, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, E1039, 99, cap="2", poll="1")
    r.append(("1039 outlasting the bound: rc 1, REFUSED, terraform output shown, never a success", rc == 1 and calls >= 2 and "REFUSED" in err and "code 1039" in err, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, "Error: 403 forbidden", 99)
    r.append(("another failure: stops at the FIRST call with its rc and its output (not retried)", rc == 1 and calls == 1 and "forbidden" in err and "REFUSED" not in err, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, E1039, 0)
    r.append(("success on the first try: one call, rc 0", rc == 0 and calls == 1, (rc, calls, err)))
    # N2: each half alone, and the two halves on two lines, are NOT the refusal
    rc, calls, sec, err = destroy(lib, "Error: 400 code 1039: something else entirely", 99)
    r.append(("N2: code 1039 WITHOUT the phrase: not retried (1 call)", rc == 1 and calls == 1, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, "Error: this was configured as a fallback origin server", 99)
    r.append(("N2: the phrase WITHOUT 1039: not retried (1 call)", rc == 1 and calls == 1, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, "Error: id 4f10391aa failed\nnote: configured as a fallback origin\nError: 403 forbidden", 99)
    r.append(("N1: 1039 and the phrase on DIFFERENT lines: not retried (1 call)", rc == 1 and calls == 1, (rc, calls, err)))
    # N4: the bound is checked before sleeping: a poll longer than the bound does not overrun it
    rc, calls, sec, err = destroy(lib, E1039, 99, cap="1", poll="5")
    r.append(("N4: bound 1 s, poll 5 s: refused at once, one call, no 5 s sleep (%.1f s)" % sec, rc == 1 and calls == 1 and sec < 4 and "REFUSED" in err, (rc, calls, sec, err)))
    # N3: the poll is a whole number, 1 or more
    for bad in ("0", "0.0", "00", "0.5", "1.5", "x", "-1"):
        rc, calls, sec, err = destroy(lib, E1039, 1, poll=bad)
        r.append(("N3: SHARED_DESTROY_POLL_S=[%s] is exit 2 with no terraform call" % bad, rc == 2 and calls == 0 and "whole number" in err, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, E1039, 1, cap="0")
    r.append(("a bad bound (0) is exit 2 with no call", rc == 2 and calls == 0 and "must be 1 to 600" in err, (rc, calls, err)))
    return r


# ---- 2. ns_script_state, 3. shared_namespace_check
LISTOK = (200, {"success": True, "result": [{"id": "other"}]})
NSOK = (200, {"success": True, "result": {"namespace_name": NS}})
NF = (404, {"success": False, "errors": [{"code": 100119, "message": "namespace not found"}]})
SRV = (500, {"success": False})
MATCH, OTHER, NONE, UNREAD = state_json([NS]), state_json(["real-ns"]), state_json([]), "FAIL"
CASES = [
    ("list 404 and namespace 404, the state holds NO namespace (a rerun after the shared destroy)", dict(list=NF, one=NF, ns=NF), NONE, "gone"),
    ("list 404 and namespace 404, the state holds a namespace named $NAMESPACE", dict(list=NF, one=NF, ns=NF), MATCH, "gone"),
    ("B1: list 404 and namespace 404, but the state's namespace is named real-ns (a wrong NAMESPACE)", dict(list=NF, one=NF, ns=NF), OTHER, "unknown"),
    ("B1: list 404 and namespace 404, the state cannot be read", dict(list=NF, one=NF, ns=NF), UNREAD, "unknown"),
    ("list 404, script 404, namespace 200: not told gone", dict(list=NF, one=NF, ns=NSOK), NONE, "unknown"),
    ("list 500, namespace 500: unknown", dict(list=SRV, one=SRV, ns=SRV), NONE, "unknown"),
    ("list 500, namespace 404 (state none): the namespace is gone, so its scripts are", dict(list=SRV, one=SRV, ns=NF), NONE, "gone"),
    ("list 404, namespace answers junk (200 with no body): unknown", dict(list=NF, one=NF, ns=(200, {})), NONE, "unknown"),
    ("list ok without the script, script 404 (unchanged)", dict(list=LISTOK, one=NF, ns=NSOK), OTHER, "gone"),
    ("list ok WITH the script (unchanged)", dict(list=(200, {"success": True, "result": [{"id": "site-cacheprobe"}]}), one=(200, {"result": {"id": "site-cacheprobe"}}), ns=NSOK), OTHER, "present"),
    ("list ok without it, the single GET a ghost (unchanged)", dict(list=LISTOK, one=(200, {"success": True, "result": {"id": None, "script": {"id": None}}}), ns=NSOK), OTHER, "gone"),
]


def ns_state(lib, kw, st):
    routes.clear()
    routes.update(kw)
    set_state(st)
    rc, out, err = sh(TFR + "ns_script_state site-cacheprobe", lib)
    return out.strip()


def ns_rows(lib):
    r = []
    for label, kw, st, want in CASES:
        got = ns_state(lib, kw, st)
        r.append(("%s: %s" % (label, want), got == want, got))
    return r


def check_rows(lib):
    r = []
    for label, st, want_rc, want_text in [("the state holds real-ns, NAMESPACE is wp-test", OTHER, 2, "real-ns"), ("the state holds wp-test", MATCH, 0, ""),
                                          ("the state holds no namespace", NONE, 0, ""), ("the state cannot be read", UNREAD, 2, "could not be read")]:
        set_state(st)
        rc, out, err = sh(TFR + "shared_namespace_check; echo rc=$?", lib)
        got = int(re.search(r"rc=(\d+)", out).group(1)) if re.search(r"rc=(\d+)", out) else -1
        extra = ("REFUSED" in err and "wp-test" in err and "Nothing was removed" in err) if want_rc == 2 and want_text == "real-ns" else True
        r.append(("B1 shared_namespace_check: %s: rc %d" % (label, want_rc), got == want_rc and want_text in err and extra, (got, err)))
    return r


print("== 1. shared_destroy")
for name, cond, detail in destroy_rows(LIB):
    ok(name, cond, detail)
print("== 2. a namespace that is gone means its scripts are gone, when it is THIS deployment's")
for name, cond, detail in ns_rows(LIB):
    ok(name, cond, detail)
routes.clear()
routes.update(dict(list=NF, one=NF, ns=NF))
set_state(NONE)
rc, out, err = sh(TFR + "ns_gone site-cacheprobe site-cacheprobe; echo rc=$?", LIB, {"GONE_WAIT_S": "2", "GONE_POLL_S": "1"})
ok("ns_gone on a gone namespace returns at once (the rerun goes on to the shared destroy and the purge budget)", "rc=0" in out and "is gone" in out, (out, err))
set_state(OTHER)
rc, out, err = sh(TFR + "ns_gone site-cacheprobe site-cacheprobe; echo rc=$?", LIB, {"GONE_WAIT_S": "2", "GONE_POLL_S": "1"})
ok("B1: ns_gone with a wrong NAMESPACE (the state records real-ns) STOPS (exit 1, NOT known to be gone), as on main", rc == 1 and "NOT known to be gone" in err, (rc, out, err))
routes.update(dict(list=SRV, one=SRV, ns=SRV))
set_state(NONE)
rc, out, err = sh(TFR + "ns_gone site-cacheprobe site-cacheprobe; echo rc=$?", LIB, {"GONE_WAIT_S": "2", "GONE_POLL_S": "1"})
ok("control: ns_gone with every read failing still stops: the instrument can say unknown", rc == 1 and "NOT known to be gone" in err, (rc, out, err))
print("== 3. down.sh's first check")
for name, cond, detail in check_rows(LIB):
    ok(name, cond, detail)

# ---- mutants: a copy of lib.sh beside it (it finds its siblings by its own directory)
print("== mutants")
src = open(LIB).read()


def mutant(name, a, b):
    assert src.count(a) == 1, name
    p = os.path.join(WFP, "lib.mutant-%s-%d.sh" % (name, os.getpid()))
    open(p, "w").write(src.replace(a, b, 1))
    try:
        bad = [n for n, c, d in destroy_rows(p) + ns_rows(p) + check_rows(p) if not c]
    finally:
        os.remove(p)
    ok("mutant %s: RED (%d check(s) failed)" % (name, len(bad)), len(bad) > 0)


G = "    if grep -Eqi '1039.*fallback origin' \"$lg\"; then"
mutant("no-retry", G, "    if false; then")
mutant("every-failure-retried", G, "    if true; then")
mutant("only-the-1039-half", G, "    if grep -q '1039' \"$lg\"; then")
mutant("only-the-phrase-half", G, "    if grep -qi 'fallback origin' \"$lg\"; then")
mutant("timeout-as-success", '        echo "REFUSED: the destroy was still refused', '        return 0; echo "REFUSED: the destroy was still refused')
mutant("poll-zero-accepted", '[[ "$poll" =~ ^[1-9][0-9]*$ ]]', '[[ "$poll" =~ ^[0-9]+(\\.[0-9]+)?$ ]] && [ "$poll" != 0 ]')
mutant("bound-checked-after-sleep", 'if [ $((SECONDS - t0 + poll)) -gt "$cap" ]; then', 'if [ $((SECONDS - t0)) -ge "$cap" ]; then')
mutant("ns-check-removed", 'print("gone-ns" if nc == "404" else "unknown"); sys.exit()', 'print("unknown"); sys.exit()')
mutant("list-404-as-gone", 'print("gone-ns" if nc == "404" else "unknown"); sys.exit()', 'print("gone-ns" if lc == "404" else "unknown"); sys.exit()')
mutant("ns-200-as-gone", 'print("gone-ns" if nc == "404" else "unknown"); sys.exit()', 'print("gone-ns" if nc in ("404", "200") else "unknown"); sys.exit()')
mutant("state-comparison-dropped-from-the-404-arm", 'if [ "$ok" = 1 ]; then res=gone; else res=unknown; fi', 'res=gone')
mutant("namespace-comparison-dropped", '[ "$n" = "$NAMESPACE" ] || { echo "REFUSED: the shared state holds', '[ "$n" = "$n" ] || { echo "REFUSED: the shared state holds')
print("all passed" if fails == 0 else "%d failed" % fails)
sys.exit(1 if fails else 0)
