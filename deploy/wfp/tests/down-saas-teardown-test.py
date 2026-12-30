#!/usr/bin/env python3
"""#1983: down.sh survives two eventual-consistency traps found in the live SaaS teardown. Offline: a stub API, a stub terraform. No account.

  python3 -I deploy/wfp/tests/down-saas-teardown-test.py

1. shared_destroy (lib.sh): terraform destroy answers HTTP 400 code 1039 ("configured as a fallback origin") once, and then succeeds: the
   destroy is run again (2 calls). The retry (shared_plan.py fallback-1039, Ernst B2) needs the exact JSON token "code":1039 and the words
   "fallback origin" inside ONE diagnostic after the ANSI codes and the border are stripped and its wrapped lines joined (terraform wraps at
   about 78 columns, so the phrase can sit on two lines). The REAL wrapped output (fixtures/terraform-1039-wrapped.txt) and real terraform
   -no-color output retry; one half, an id that merely holds 1039, or the two halves in two separate errors do not (1 call). A refusal that outlasts the bound is exit 1 with the output and a REFUSED line, never a success. The bound is
   checked before sleeping, so a poll longer than the bound does not overrun it. The poll is a whole number of seconds, 1 or more.
2. ns_script_state / ns_gone (lib.sh) through the real `api` against a stub: a script of a namespace that reads 404 is GONE only when the
   state no longer holds a namespace or every one it holds is named $NAMESPACE (Ernst B1: a wrong NAMESPACE also reads 404 while the script
   sits in the real namespace, and must stop); an unreadable state is unknown; the other answers are as before.
3. shared_namespace_check (lib.sh, down.sh's first check): the state's recorded namespace must be $NAMESPACE, else exit 2 naming both.
The temp logs: after every real row no wfp-destroy.* is left in the (private) TMPDIR.
Mutants, each on a copy of lib.sh (and, for the matcher, of shared_plan.py) beside it, must go red: the old one-line grep; no retry; a timeout read as success; every failure retried; only the 1039 half;
only the phrase half; a poll of 0 accepted; the bound checked after the sleep; the namespace check removed; the list 404 read as gone; a
namespace 200 read as gone; the state comparison dropped from the 404 arm; the namespace comparison dropped from shared_namespace_check.
"""
import atexit
import glob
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
MU = "--mutants" in sys.argv[1:]   # #5050: the mutants run only with --mutants, which CI passes
seen_mutants = []   # every mutant of the list, run or left out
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
os.makedirs(os.path.join(T, "tmp"))  # a private TMPDIR: shared_destroy's logs (and a mutant's leak) are counted and removed with it
ENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.environ.get("HOME", "/tmp"), "TMPDIR": os.path.join(T, "tmp"),
       "ACCOUNT_ID": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "CLOUDFLARE_API_TOKEN": "t", "WFP_API": API, "NAMESPACE": NS,
       # #2078: the 500 rows are retried 4 times; with the real 2, 4, 8 s waits, once per mutant, this file took 1424 s, not 372 s
       "CF_RETRY_BASE_S": "0"}
STATEF = os.path.join(T, "state.json")
TF = shutil.which("terraform")
IN_CI = bool(os.environ.get("CI"))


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
ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
FIXTURE = open(os.path.join(HERE, "fixtures", "terraform-1039-wrapped.txt"), encoding="utf-8").read()  # REAL terraform output (ids redacted)
PHRASE = "Deletion of this record is not allowed. This has been configured as a fallback origin server for SSL for SaaS."


def tfblock(*lines):
    """A bordered terraform diagnostic."""
    return "\u2577\n\u2502 Error: failed to make http request\n\u2502 \n" + "".join("\u2502 %s\n" % l for l in lines) + "\u2575"


E1039 = tfblock('400 Bad Request', '{"result":null,"success":false,"errors":[{"code":1039,"message":"%s"}]}' % PHRASE)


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
    # N2: each half alone, an id that holds 1039, and two separate errors are NOT the refusal
    rc, calls, sec, err = destroy(lib, tfblock('{"errors":[{"code":1039,"message":"something else entirely"}]}'), 99)
    r.append(("N2: code 1039 WITHOUT the phrase, one diagnostic: not retried (1 call)", rc == 1 and calls == 1, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, tfblock('{"errors":[{"code":1040,"message":"configured as a fallback origin server"}]}'), 99)
    r.append(("N2: the phrase WITHOUT the 1039 token, one diagnostic: not retried (1 call)", rc == 1 and calls == 1, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, tfblock('{"id":"4f10391aa","errors":[{"code":1040,"message":"configured as a fallback origin server"}]}'), 99)
    r.append(("N1: an id that merely holds 1039, plus the phrase, in ONE diagnostic: not retried (1 call)", rc == 1 and calls == 1, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, tfblock('{"errors":[{"code":1039,"message":"x"}]}') + "\n\n" + tfblock('{"errors":[{"code":1040,"message":"a fallback origin"}]}'), 99)
    r.append(("B2: the token in one error and the phrase in ANOTHER (bordered): not retried (1 call)", rc == 1 and calls == 1, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, 'Error: one\n\n{"errors":[{"code":1039,"message":"x"}]}\n\nError: two\n\n{"errors":[{"code":1040,"message":"a fallback origin"}]}', 99)
    r.append(("B2: the token in one error and the phrase in ANOTHER (no border): not retried (1 call)", rc == 1 and calls == 1, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, "Error: id 4f10391aa failed\nnote: configured as a fallback origin\nError: 403 forbidden", 99)
    r.append(("N1: 1039 only inside an id, the phrase on another line: not retried (1 call)", rc == 1 and calls == 1, (rc, calls, err)))
    # B2: the REAL terraform output wraps the phrase over two lines; the fixture is that output (colour codes and border kept)
    rc, calls, sec, err = destroy(lib, FIXTURE, 1)
    r.append(("B2: the REAL wrapped fixture (colour, border, 'fallback' and 'origin' on two lines): retried, rc 0 on the 2nd call", rc == 0 and calls == 2, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, ANSI.sub("", FIXTURE), 1)
    r.append(("B2: the same output with the colour stripped (-no-color, border kept): retried", rc == 0 and calls == 2, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, FIXTURE, 99, cap="2", poll="1")
    r.append(("B2: the real wrapped fixture outlasting the bound: rc 1 and REFUSED, never a success", rc == 1 and "REFUSED" in err, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, "Error: Resource precondition failed\n\n400 Bad Request\n" + PHRASE.replace("fallback origin", "fallback\norigin") + '\n{"errors":[{"code":1039}]}', 1)
    r.append(("B2: no border, the phrase wrapped, the token on a later line of the same error: retried", rc == 0 and calls == 2, (rc, calls, err)))
    # N4: the bound is checked before sleeping: a poll longer than the bound does not overrun it
    rc, calls, sec, err = destroy(lib, E1039, 99, cap="1", poll="5")
    r.append(("N4: bound 1 s, poll 5 s: refused at once, one call, no 5 s sleep (%.1f s)" % sec, rc == 1 and calls == 1 and sec < 4 and "REFUSED" in err, (rc, calls, sec, err)))
    # N3: the poll is a whole number, 1 or more
    for bad in ("0", "0.0", "00", "0.5", "1.5", "x", "-1"):
        rc, calls, sec, err = destroy(lib, E1039, 1, poll=bad)
        r.append(("N3: SHARED_DESTROY_POLL_S=[%s] is exit 2 with no terraform call" % bad, rc == 2 and calls == 0 and "whole number" in err, (rc, calls, err)))
    rc, calls, sec, err = destroy(lib, E1039, 1, cap="0")
    r.append(("a bad bound (0) is exit 2 with no call", rc == 2 and calls == 0 and "must be 1 to 600" in err, (rc, calls, err)))
    r.append(("no wfp-destroy.* log is left in TMPDIR by any row above", not glob.glob(os.path.join(T, "tmp", "wfp-destroy.*")), glob.glob(os.path.join(T, "tmp", "*"))))
    return r


# The fixture uses only the built-in terraform_data resource. Its config and
# initialized data directory can be reused by the control and every mutant.
real_fixtures = {}


def real_fixture(code):
    if code not in real_fixtures:
        tf = os.path.join(T, "realtf-%d" % code)
        os.makedirs(tf)
        data = os.path.join(tf, "d")
        body = '{"result":null,"success":false,"errors":[{"code":%d,"message":"%s"}]}' % (code, PHRASE.replace("not allowed.", "not allowedxxxxx."))
        with open(os.path.join(tf, "main.tf"), "w") as config:
            config.write(
                'variable "namespace" { type = string }\nresource "terraform_data" "x" {\n  lifecycle {\n    precondition {\n'
                '      condition     = var.namespace == "nope"\n      error_message = %s\n    }\n  }\n}\n'
                % json.dumps("400 Bad Request\n" + body))
        init = subprocess.run(
            [TF, "-chdir=" + tf, "init", "-input=false", "-no-color"],
            capture_output=True, text=True, env=dict(ENV, TF_DATA_DIR=data),
        )
        real_fixtures[code] = (tf, data, init)
    return real_fixtures[code]


def real_rows(lib):
    """Run Terraform and test its real diagnostic output with no cloud account."""
    r = []
    for name, code, want, calls_want in (("1039 and the phrase", 1039, 0, 2), ("1040 and the phrase", 1040, 1, 1)):
        tf, data, i = real_fixture(code)
        cnt = os.path.join(T, "cnt")
        open(cnt, "w").write("0")
        # shared_destroy calls `tfr shared destroy <args>`; an empty destroy would not print the precondition, so the first call is an apply with the same args
        script = ('tfr() { local n=$(cat "%s"); n=$((n+1)); echo $n > "%s"; shift; if [ "$n" -le 1 ]; then shift; %s -chdir=%s apply "$@"; else echo applied; fi; }; '
                  'shared_destroy; echo "rc=$?"; echo "calls=$(cat "%s")"') % (cnt, cnt, TF, tf, cnt)
        rc, out, err = sh(script, lib, {"SHARED_DESTROY_WAIT_S": "5", "SHARED_DESTROY_POLL_S": "1", "TF_DATA_DIR": data})
        m = re.search(r"rc=(\d+)", out)
        c = re.search(r"calls=(\d+)", out)
        calls = int(c.group(1)) if c else -1
        r.append(("real terraform: init of the stand-in config", i.returncode == 0, i.stdout + i.stderr))
        r.append(("real terraform -no-color, %s: %s" % (name, "retried (2 calls)" if want == 0 else "NOT retried (1 call)"), m is not None and int(m.group(1)) == want and calls == calls_want, (rc, out, err)))
        if code == 1039:
            a = subprocess.run([TF, "-chdir=" + tf, "apply", "-input=false", "-no-color", "-auto-approve", "-var", "namespace=x"], capture_output=True, text=True,
                               env=dict(ENV, TF_DATA_DIR=data))
            r.append(("real terraform output wraps the phrase over two lines (the row exercises the wrap)", re.search(r"fallback\n\s*origin", a.stdout + a.stderr) is not None, a.stdout + a.stderr))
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
    ("namespace 404 with the wrong error code: unknown", dict(list=NF, one=NF, ns=(404, {"errors": [{"code": 10007}]})), NONE, "unknown"),
    ("namespace 404 without a readable errors list: unknown", dict(list=NF, one=NF, ns=(404, None)), NONE, "unknown"),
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
if TF:
    print("== 1b. real terraform -no-color output")
    for name, cond, detail in real_rows(LIB):
        ok(name, cond, detail)
elif IN_CI:
    ok("terraform is on PATH under CI", False)
else:
    print("SKIP LOUDLY: terraform is not on PATH (CI installs it); the real-terraform rows did not run")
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
    seen_mutants.append(name)
    if not MU:
        return None
    assert src.count(a) == 1, name
    p = os.path.join(WFP, "lib.mutant-%s-%d.sh" % (name, os.getpid()))
    open(p, "w").write(src.replace(a, b, 1))
    try:
        bad = [n for n, c, d in destroy_rows(p) + (real_rows(p) if TF else []) + ns_rows(p) + check_rows(p) if not c]
    finally:
        os.remove(p)
    ok("mutant %s: RED (%d check(s) failed)" % (name, len(bad)), len(bad) > 0)


G = "    if python3 -I \"$WFP/shared_plan.py\" fallback-1039 < \"$lg\"; then"
mutant("old-one-line-grep", G, "    if grep -Eqi '1039.*fallback origin' \"$lg\"; then")
mutant("no-retry", G, "    if false; then")
mutant("every-failure-retried", G, "    if true; then")
mutant("only-the-1039-half", G, "    if grep -q '1039' \"$lg\"; then")
mutant("only-the-phrase-half", G, "    if grep -qi 'fallback origin' \"$lg\"; then")
mutant("timeout-as-success", '        echo "REFUSED: the destroy was still refused', '        return 0; echo "REFUSED: the destroy was still refused')
mutant("poll-zero-accepted", '[[ "$poll" =~ ^[1-9][0-9]*$ ]]', '[[ "$poll" =~ ^[0-9]+(\\.[0-9]+)?$ ]] && [ "$poll" != 0 ]')
mutant("bound-checked-after-sleep", 'if [ $((SECONDS - t0 + poll)) -gt "$cap" ]; then', 'if [ $((SECONDS - t0)) -ge "$cap" ]; then')
mutant("ns-check-removed", 'print("gone-ns" if nc == "404" and missing else "unknown"); sys.exit()', 'print("unknown"); sys.exit()')
mutant("list-404-as-gone", 'print("gone-ns" if nc == "404" and missing else "unknown"); sys.exit()', 'print("gone-ns" if lc == "404" else "unknown"); sys.exit()')
mutant("ns-200-as-gone", 'print("gone-ns" if nc == "404" and missing else "unknown"); sys.exit()', 'print("gone-ns" if nc == "200" or (nc == "404" and missing) else "unknown"); sys.exit()')
mutant("any-namespace-404-as-gone", 'print("gone-ns" if nc == "404" and missing else "unknown"); sys.exit()', 'print("gone-ns" if nc == "404" else "unknown"); sys.exit()')
mutant("state-comparison-dropped-from-the-404-arm", 'if [ "$ok" = 1 ]; then res=gone; else res=unknown; fi', 'res=gone')
mutant("namespace-comparison-dropped", '[ "$n" = "$NAMESPACE" ] || { echo "REFUSED: the shared state holds', '[ "$n" = "$n" ] || { echo "REFUSED: the shared state holds')


# the matcher itself (shared_plan.py fallback-1039): a copy of shared_plan.py beside lib.sh, which the mutant lib calls
psrc = open(os.path.join(WFP, "shared_plan.py")).read()


def pymutant(name, a, b):
    seen_mutants.append(name)
    if not MU:
        return None
    assert psrc.count(a) == 1, name
    tag = "%s-%d" % (name, os.getpid())
    pp = os.path.join(WFP, "shared_plan.mutant-%s.py" % tag)
    lp = os.path.join(WFP, "lib.mutant-%s.sh" % tag)
    open(pp, "w").write(psrc.replace(a, b, 1))
    ref = 'shared_plan.py" fallback-1039'
    assert src.count(ref) == 1
    open(lp, "w").write(src.replace(ref, 'shared_plan.mutant-%s.py" fallback-1039' % tag, 1))
    try:
        bad = [n for n, c, d in destroy_rows(lp) + (real_rows(lp) if TF else []) if not c]
    finally:
        os.remove(lp)
        os.remove(pp)
    ok("matcher mutant %s: RED (%d check(s) failed)" % (name, len(bad)), len(bad) > 0)


TOK = "re.search(r'\"code\"\\s*:\\s*1039\\b', d)"
pymutant("token-loosened-to-bare-1039", TOK, "re.search(r'1039', d)")
pymutant("token-not-required", TOK + " and ", "")
pymutant("phrase-not-required", ' and re.search(r"fallback\\s+origin", d, re.I)', "")
pymutant("diagnostics-not-separated", "for words in _diagnostics(stream.read()):", "for words in [sum(_diagnostics(stream.read()), [])]:")
pymutant("matched-line-by-line", "for words in _diagnostics(stream.read()):", 'for words in [l.split() for l in ANSI.sub("", stream.read()).splitlines()]:')
pymutant("border-blocks-ignored", 'if "\\u2577" in text or "\\u2575" in text:', "if False:")
pymutant("unbordered-errors-not-split", 'if re.match(r"\\s*(Error|Warning):", line):', "if not blocks:")

print(("mutants: ran %d of %d in the list" % (len(seen_mutants), len(seen_mutants))) if MU else "mutants: left out %d (run with --mutants)" % len(seen_mutants))
print("all passed" if fails == 0 else "%d failed" % fails)
sys.exit(1 if fails else 0)
