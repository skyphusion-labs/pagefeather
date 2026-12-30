#!/usr/bin/env python3
"""#1976 (Ernst B2): shared_dispatcher.py decides whether the Worker wp-dispatch is THIS deployment's, from its ACTIVE version's bindings.
Offline: a stub API, no account, no secrets.

  python3 -I deploy/wfp/tests/shared-dispatcher-test.py

Exit 0 ours (a dispatch_namespace binding names this namespace, or a kv_namespace binding has this site map id); 1 bound to another
deployment's namespace or site map; 2 unknown (deployments or version unreadable, an empty binding list, no namespace or site map binding).
Mutants, run on a copy: another deployment's read as ours; an unreadable answer read as ours; an empty binding list read as ours.
"""
import atexit
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
WFP = os.path.normpath(os.path.join(HERE, ".."))
PB = os.path.normpath(os.path.join(WFP, "..", "purge-budget"))
NS, KV = "wp-wfp", "kv-mine"
fails = 0
MU = "--mutants" in sys.argv[1:]   # #5050: the mutants run only with --mutants, which CI passes
seen_mutants = []   # every mutant of the list, run or left out
state = {"deployments": (200, None), "version": (200, None)}


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-500:] + ")") if detail else ""))
        fails += 1


class Stub(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        code, body = state["deployments"] if self.path.endswith("/deployments") else state["version"]
        b = json.dumps(body if body is not None else {"success": False}).encode()
        self.send_response(code)
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stub)
threading.Thread(target=srv.serve_forever, daemon=True).start()
API = "http://127.0.0.1:%d" % srv.server_address[1]
T = tempfile.mkdtemp(prefix="shared-dispatcher-test.")
atexit.register(shutil.rmtree, T, True)
DEPLOY = {"result": {"deployments": [{"created_on": "2026-12-08T00:00:00.000000Z", "versions": [{"version_id": "v1", "percentage": 100}]}]}}


def serve(bindings=None, dep=(200, DEPLOY), ver_code=200):
    state["deployments"] = dep
    state["version"] = (ver_code, {"result": {"resources": {"bindings": bindings}}} if bindings is not None else None)


def owner(script_dir=None):
    py = os.path.join(script_dir or WFP, "shared_dispatcher.py")
    p = subprocess.run([sys.executable, "-I", py, "owner", "wp-dispatch", NS, KV], env={"ACCOUNT_ID": "acc1", "WFP_API": API, "CLOUDFLARE_API_TOKEN": "t", "PATH": os.environ.get("PATH", "")},
                       capture_output=True, text=True, timeout=60)
    return p.returncode, p.stdout + p.stderr


CASES = [
    ("bound to this namespace", dict(bindings=[{"type": "dispatch_namespace", "binding": "DISPATCHER", "namespace": NS}]), 0),
    ("bound to this site map", dict(bindings=[{"type": "kv_namespace", "binding": "SITES", "namespace_id": KV}]), 0),
    ("another deployment's namespace and site map", dict(bindings=[{"type": "dispatch_namespace", "namespace": "wp-other"}, {"type": "kv_namespace", "namespace_id": "kv-other"}]), 1),
    ("another namespace only", dict(bindings=[{"type": "dispatch_namespace", "namespace": "wp-other"}]), 1),
    ("an empty binding list", dict(bindings=[]), 2),
    ("only unrelated bindings", dict(bindings=[{"type": "plain_text", "name": "X", "text": "y"}]), 2),
    ("deployments answer 500", dict(bindings=[{"type": "dispatch_namespace", "namespace": NS}], dep=(500, None)), 2),
    ("version answers 404", dict(bindings=[{"type": "dispatch_namespace", "namespace": NS}], ver_code=404), 2),
    ("no deployment listed", dict(bindings=[{"type": "dispatch_namespace", "namespace": NS}], dep=(200, {"result": {"deployments": []}})), 2),
]
for label, kw, want in CASES:
    serve(**kw)
    rc, out = owner()
    ok("%s: exit %d" % (label, want), rc == want and "Traceback" not in out, (rc, out))
serve(**CASES[2][1])
rc, out = owner()
ok("another deployment's: the line names its namespace and site map and no token", "wp-other" in out and "kv-other" in out and "Bearer" not in out, out)

# mutants on a copy of the two files (the module finds binders.py at ../purge-budget)
def mutant(name, a, b):
    seen_mutants.append(name)
    if not MU:
        return None
    d = os.path.join(T, "m-" + name)
    os.makedirs(os.path.join(d, "wfp"))
    shutil.copytree(PB, os.path.join(d, "purge-budget"), ignore=shutil.ignore_patterns("__pycache__"))
    # #2078: binders.py imports cf_retry from ../lib; without it every mutant would fail on the import, not on its mutation.
    os.makedirs(os.path.join(d, "lib"))
    shutil.copy(os.path.join(WFP, "..", "lib", "cf_retry.py"), os.path.join(d, "lib"))
    s = open(os.path.join(WFP, "shared_dispatcher.py")).read()
    assert s.count(a) == 1, name
    open(os.path.join(d, "wfp", "shared_dispatcher.py"), "w").write(s.replace(a, b, 1))
    bad = 0
    for label, kw, want in CASES:
        serve(**kw)
        rc, out = owner(os.path.join(d, "wfp"))
        bad += (rc != want)
    ok("mutant %s: RED (%d case(s) differ)" % (name, bad), bad > 0)


mutant("other-as-ours", '        return 1\n    print("none of', '        return 0\n    print("none of')
mutant("unreadable-as-ours", '        return 2\n    ns = ', '        return 0\n    ns = ')
mutant("empty-bindings-as-ours", 'cannot be told")\n    return 2', 'cannot be told")\n    return 0')
print(("mutants: ran %d of %d in the list" % (len(seen_mutants), len(seen_mutants))) if MU else "mutants: left out %d (run with --mutants)" % len(seen_mutants))
print("all passed" if fails == 0 else "%d failed" % fails)
sys.exit(1 if fails else 0)
