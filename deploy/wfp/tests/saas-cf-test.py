#!/usr/bin/env python3
"""#1975: up.sh confirms Cloudflare for SaaS is on for the SaaS zone before any write, and the stack sets the zone fallback origin.
Offline: a stub API, a terraform shim, and (section 3) the real terraform with no refresh. No account, no secrets.

  python3 -I deploy/wfp/tests/saas-cf-test.py

The read is GET /zones/<id>/custom_hostnames?per_page=1. FROM DOCS, LIVE CHECK PENDING for the OFF answer; the ON answer was measured
(HTTP 200, success true, result [], total_count 0) and an auth refusal (code 10000) was measured on a token without SSL and Certificates.
1. shared_plan.py saas-check: the documented 200 is on; auth (401, 403, code 10000) is exit 2 naming SSL and Certificates Read, never off;
   a 4xx naming Cloudflare for SaaS is off, exit 2 with the setting, the dashboard path, the cost and both links; every other
   answer (malformed, empty, success false, result not a list, no result_info, 5xx, 404 code 1551) is exit 2, never an assumed on.
2. saas_zone_check and up.sh through a stub: on goes on (rc 0); off, auth and malformed are exit 2, ONE zone GET and ONE SaaS GET, no
   other request, ZERO terraform calls, "Nothing was changed".
3. Real terraform: a SaaS zone plans cloudflare_custom_hostname_fallback_origin.saas[0] (origin = the fallback, Free and Pro); no
   SaaS zone plans none; the origin waits for the fallback record.
Mutants (see the PR): a bare 403 no longer read as auth; the check removed from saas_zone_check; "off" read as on; an auth refusal read as on; the origin resource removed.
Under CI a missing terraform is a failure; locally section 3 is a loud SKIP.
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
import time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # python3 -I drops the script directory
from tf_init_retry import INIT_TIMEOUT_S, init_retry  # noqa: E402  (#3084)

HERE = os.path.dirname(os.path.abspath(__file__))
WFP = os.path.normpath(os.path.join(HERE, ".."))
LIB = os.path.join(WFP, "lib.sh")
PLANPY = os.path.join(WFP, "shared_plan.py")
TFSRC = os.path.join(WFP, "terraform", "shared")
IN_CI = bool(os.environ.get("CI"))
BASE_PATH = os.environ.get("PATH", "/usr/bin:/bin")
BASE_ENV = {"PATH": BASE_PATH, "HOME": os.environ.get("HOME", "/tmp"), "TMPDIR": os.environ.get("TMPDIR", "/tmp")}
Z = "0123456789abcdef0123456789abcdef"
ACC = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
FB = "fallback.zone.example"
CH = "GET /zones/%s/custom_hostnames?per_page=1" % Z
fails = 0


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-700:] + ")") if detail else ""))
        fails += 1


def j(o):
    return json.dumps(o).encode()


ON = j({"success": True, "errors": [], "messages": [], "result": [], "result_info": {"count": 0, "page": 1, "per_page": 1, "total_count": 0, "total_pages": 0}})
OFF = j({"success": False, "errors": [{"code": 1400, "message": "Cloudflare for SaaS is not enabled for this zone"}], "messages": [], "result": None})
AUTH = j({"success": False, "errors": [{"code": 10000, "message": "Authentication error"}], "messages": [], "result": None})
NF = j({"success": False, "errors": [{"code": 1551, "message": "Resource not found."}], "messages": [], "result": None})
ZONE = j({"success": True, "errors": [], "messages": [], "result": {"id": Z, "name": "zone.example", "account": {"id": ACC, "name": "x"}, "plan": {"legacy_id": "free"}}})


def sc(code, body):
    p = subprocess.run([sys.executable, "-I", PLANPY, "saas-check", str(code), Z], input=body if isinstance(body, bytes) else body.encode(), capture_output=True)
    return p.returncode, p.stdout.decode(), p.stderr.decode()


print("== 1. shared_plan.py saas-check")
rc, out, err = sc(200, ON)
ok("the documented 200 (result [], result_info): on, exit 0, silent", rc == 0 and out == "" and err == "", (rc, out, err))
rc, out, err = sc(200, j({"success": True, "result": [{"hostname": "a.example"}], "result_info": {"total_count": 1}}))
ok("a 200 with a hostname in the list is on too", rc == 0, (rc, err))
rc, out, err = sc(400, OFF)
ok("SaaS off (a 4xx naming Cloudflare for SaaS; FROM DOCS, LIVE CHECK PENDING): exit 2, names the setting, the dashboard path, cost and both links",
   rc == 2 and all(x in err for x in ("Cloudflare for SaaS is not enabled", "Custom Hostnames, Enable", "payment details", "100 custom hostnames", "$0.10",
                                      "cloudflare-for-saas/plans/", "cloudflare-for-saas/start/enable/", "Nothing was changed")) and out == "", (rc, err))
for label, code, body in [("HTTP 403", 403, AUTH), ("HTTP 401", 401, b"{}"), ("a bare HTTP 403, no code 10000 (N2)", 403, b"{}"), ("HTTP 403 with an unrelated error code", 403, j({"success": False, "errors": [{"code": 9109, "message": "Forbidden"}]})), ("HTTP 200 carrying code 10000", 200, AUTH), ("HTTP 400 code 10000", 400, AUTH)]:
    rc, out, err = sc(code, body)
    ok("auth refused (%s): exit 2 naming SSL and Certificates Read, NOT read as off" % label,
       rc == 2 and "SSL and Certificates Read" in err and "not enabled" not in err and out == "", (rc, err))
for label, code, body in [("not JSON", 200, b"<html>"), ("empty body", 200, b""), ("a list, not an object", 200, b"[]"), ("success false on 200", 200, OFF),
                          ("result not a list", 200, j({"success": True, "result": {}, "result_info": {}})), ("no result_info", 200, j({"success": True, "result": []})),
                          ("success a string", 200, j({"success": "true", "result": [], "result_info": {}})), ("404 code 1551 (not an on or off signal)", 404, NF),
                          ("500", 500, b"oops"), ("no code at all", "", ON), ("a 3xx", 302, ON), ("a 4xx with an unrelated error", 400, j({"success": False, "errors": [{"code": 9, "message": "x"}]}))]:
    rc, out, err = sc(code, body)
    ok("malformed or unexpected (%s): exit 2, REFUSED, no traceback, never an assumed on" % label, rc == 2 and "REFUSED" in err and "Traceback" not in err and out == "", (rc, err))

print("== 2. saas_zone_check and up.sh through a stub")
reqs = []
answer = {"zone": (200, ZONE), "ch": (200, ON)}


class Stub(http.server.BaseHTTPRequestHandler):
    def _any(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        reqs.append(self.command + " " + self.path)
        if self.path in ("/logpush/jobs", f"/zones/{Z}/logpush/jobs"):
            code, b = 200, b'{"success":true,"result":[]}'
        else:
            code, b = answer["ch"] if "/custom_hostnames" in self.path else answer["zone"]
        self.send_response(code)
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
T = tempfile.mkdtemp(prefix="saas-cf-test.")
atexit.register(shutil.rmtree, T, True)  # the terraform plugin cache is ~200 MB: removed on every exit, a Python error included (#1977 B1)
bindir = os.path.join(T, "bin")
os.makedirs(bindir)
calls = os.path.join(T, "tf.log")
with open(os.path.join(bindir, "terraform"), "w") as f:
    f.write('#!/bin/sh\nprintf \'%s\\n\' "$*" >> "@CALLS@"\nexit 1\n'.replace("@CALLS@", calls))
os.chmod(os.path.join(bindir, "terraform"), 0o755)
PROBE = '. "$0"; saas_zone_check; rc=$?; echo "rc=$rc plan=${TF_VAR_saas_zone_plan-UNSET}"'


def probe(ch):
    answer["ch"] = ch
    del reqs[:]
    e = dict(BASE_ENV, WFP_API=API, ACCOUNT_ID=ACC, CLOUDFLARE_API_TOKEN="t", TF_VAR_saas_zone_id=Z, TF_VAR_saas_fallback_hostname=FB)
    p = subprocess.run(["bash", "-c", PROBE, LIB], env=e, capture_output=True, text=True, timeout=60)
    return p.stdout + p.stderr, list(reqs)


def run_up(ch):
    answer["ch"] = ch
    open(calls, "w").close()
    del reqs[:]
    e = {"PATH": bindir + ":" + BASE_PATH, "HOME": BASE_ENV["HOME"], "TMPDIR": BASE_ENV["TMPDIR"], "WFP_API": API, "WFP_STATE": "local",
         "CLOUDFLARE_API_TOKEN": "t", "ACCOUNT_ID": ACC, "BUILD": "0", "GONE_WAIT_S": "1", "WFP_SAAS_ZONE_ID": Z, "WFP_SAAS_FALLBACK": FB}
    p = subprocess.Popen(["bash", os.path.join(WFP, "up.sh")], env=e, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, cwd=WFP)
    t0 = time.time()
    while time.time() - t0 < 25 and p.poll() is None and os.path.getsize(calls) == 0:
        time.sleep(0.1)
    if p.poll() is None:
        p.kill()
    out = p.communicate()[0]
    return p.returncode, out, list(reqs), [l for l in open(calls).read().splitlines() if l]


out, rq = probe((200, ON))
ok("SaaS on: saas_zone_check rc 0, the plan is exported, the zone GET then the SaaS GET and nothing else", "rc=0 plan=free" in out and rq == ["GET /zones/" + Z, CH], (out, rq))
rc, out, rq, tf = run_up((200, ON))
ok("SaaS on: up.sh checks Logpush after the SaaS checks and before Terraform",
   rq == [f"GET /zones/{Z}", CH, "GET /logpush/jobs", f"GET /zones/{Z}/logpush/jobs"]
   and tf == [] and "REFUSED" not in out, (rc, rq, tf, out))
for label, ch, want in [("SaaS off", (400, OFF), "Custom Hostnames, Enable"), ("auth refused", (403, AUTH), "SSL and Certificates Read"),
                        ("auth refused as code 10000 on a 400", (400, AUTH), "SSL and Certificates Read"), ("malformed", (200, b"<html>"), "could not be confirmed"),
                        ("an empty 200", (200, b""), "could not be confirmed")]:
    out, rq = probe(ch)
    ok("%s: saas_zone_check rc 2, no plan exported" % label, "rc=2 plan=UNSET" in out and want in out, out)
    rc, out, rq, tf = run_up(ch)
    ok("%s: up.sh exit 2, two GETs only (no write), ZERO terraform calls, Nothing was changed, names %r" % (label, want),
       rc == 2 and rq == ["GET /zones/" + Z, CH] and tf == [] and "Nothing was changed" in out and want in out and "Traceback" not in out, (rc, rq, tf, out))
rc, out, rq, tf = run_up((403, AUTH))
ok("auth refused is not worded as off", "not enabled" not in out, out)
rc, out, rq, tf = run_up((403, b"{}"))
ok("a bare 403 (no code): up.sh exit 2 naming SSL and Certificates Read, ZERO terraform calls (N2)", rc == 2 and "SSL and Certificates Read" in out and tf == [] and rq == ["GET /zones/" + Z, CH], (rc, rq, tf, out))

# ---- 3. real terraform
print("== 3. terraform plans the zone fallback origin")
TF = shutil.which("terraform")
TFENV = {"CLOUDFLARE_API_TOKEN": "0" * 40, "CLOUDFLARE_BASE_URL": API + "/client/v4", "TF_IN_AUTOMATION": "1",
         "TF_PLUGIN_CACHE_DIR": os.path.join(T, "plugcache"), "TF_CLI_ARGS_init": "-backend=false",
         # #2071: terraform's registry timeout and retries, so a slow registry does not fail the init (ci.yml sets them for the job).
         "TF_REGISTRY_CLIENT_TIMEOUT": os.environ.get("TF_REGISTRY_CLIENT_TIMEOUT", "60"), "TF_REGISTRY_DISCOVERY_RETRY": os.environ.get("TF_REGISTRY_DISCOVERY_RETRY", "6"), "TF_PROVIDER_DOWNLOAD_RETRY": os.environ.get("TF_PROVIDER_DOWNLOAD_RETRY", "6")}
os.makedirs(TFENV["TF_PLUGIN_CACHE_DIR"], exist_ok=True)


def tf_run(d, args, env=None, timeout=None):
    e = dict(BASE_ENV, **TFENV)
    e.update(env or {})
    return subprocess.run([TF] + args, cwd=d, env=e, capture_output=True, text=True, timeout=timeout)


def plan(d, env):
    answer["zone"] = (405, j({"success": False, "errors": [{"code": 10405, "message": "stub"}], "result": None}))
    answer["ch"] = answer["zone"]
    p = tf_run(d, ["plan", "-refresh=false", "-input=false", "-no-color", "-out=p.tfplan", "-var", "namespace=wp-wfp"], env)
    if p.returncode != 0:
        return p.returncode, None, p.stdout + p.stderr
    s = tf_run(d, ["show", "-json", "p.tfplan"], env)
    return 0, {c["address"]: c["change"] for c in json.loads(s.stdout).get("resource_changes", [])}, p.stdout


FO = "cloudflare_custom_hostname_fallback_origin.saas[0]"
if TF is None and not IN_CI:
    print("SKIP section 3 LOUDLY: terraform is not on PATH (CI installs it and treats a missing one as a failure); run it locally before a push")
elif TF is None:
    ok("terraform is on PATH under CI (section 3 needs it)", False)
else:
    d = os.path.join(T, "shared")
    shutil.copytree(TFSRC, d, ignore=shutil.ignore_patterns(".terraform", "*.tfstate*", "backend_override.tf", ".terraform.lock.hcl"))
    i = init_retry(lambda: tf_run(d, ["init", "-input=false", "-no-color"], timeout=INIT_TIMEOUT_S))
    ok("terraform init of the shared root", i.returncode == 0, i.stdout + i.stderr)
    if i.returncode == 0:
        zone = {"TF_VAR_account_id": ACC, "TF_VAR_saas_zone_id": Z, "TF_VAR_saas_fallback_hostname": FB}
        for tier in ("free", "pro"):
            rc, ch, txt = plan(d, dict(zone, TF_VAR_saas_zone_plan=tier))
            ok("%s: the plan succeeds and CREATES the fallback origin (zone, origin = the fallback hostname)" % tier,
               rc == 0 and ch is not None and FO in ch and ch[FO]["actions"] == ["create"] and ch[FO]["after"]["zone_id"] == Z and ch[FO]["after"]["origin"] == FB, txt)
        rc, ch, txt = plan(d, dict(zone, TF_VAR_saas_zone_plan="free", TF_VAR_saas_zone_id=""))
        ok("no SaaS zone: no fallback origin in the plan", rc == 0 and ch is not None and not [a for a in ch if "fallback_origin" in a], (rc, txt))
        src = open(os.path.join(TFSRC, "saas-home.tf")).read()
        ok("the origin waits for the fallback record (depends_on)", "depends_on = [cloudflare_dns_record.saas_fallback]" in src)

print("all passed" if fails == 0 else "%d FAILED" % fails)
sys.exit(1 if fails else 0)
