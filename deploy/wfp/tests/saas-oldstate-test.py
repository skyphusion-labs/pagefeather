#!/usr/bin/env python3
"""#1976 (Ernst B1, N1): a state made before #1889 holds the five SaaS resources at UN-INDEXED addresses; the moved blocks carry them to
[0] on the next untargeted plan. REAL terraform on such a crafted state, no account, no secrets.

  python3 -I deploy/wfp/tests/saas-oldstate-test.py

1. The premise, measured: on that state both -target plans (up.sh stage 1: the namespace and the site map; down.sh: the route) FAIL with
   "Moved resource instances excluded by targeting".
2. up.sh: the real lib.sh shared_state_addrs shows the namespace and the site map in that state, so stage 1 is skipped; the full
   (untargeted) plan then records the five moves with no delete.
3. down.sh: the real shared_settle_moves moves the five addresses to [0] (state mv: no API call), after which the targeted route destroy
   plans exactly one delete; settling twice changes nothing.
4. N1: an unreadable state (shared_state_addrs, shared_settle_moves) returns non-zero and prints why, never an empty list.
Mutants: see saas-dispatcher-order-test.sh (the up.sh and down.sh wiring) and the PR. Under CI a missing terraform is a failure; locally a loud SKIP.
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
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # python3 -I drops the script directory
from tf_init_retry import INIT_TIMEOUT_S, init_retry  # noqa: E402  (#3084)

HERE = os.path.dirname(os.path.abspath(__file__))
WFP = os.path.normpath(os.path.join(HERE, ".."))
LIB = os.path.join(WFP, "lib.sh")
TFSRC = os.path.join(WFP, "terraform", "shared")
IN_CI = bool(os.environ.get("CI"))
BASE_ENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.environ.get("HOME", "/tmp"), "TMPDIR": os.environ.get("TMPDIR", "/tmp")}
Z = "0123456789abcdef0123456789abcdef"
FB = "fallback.zone.example"
ACC = "acc1"
OLD = ["cloudflare_workers_route.saas_dispatch", "cloudflare_dns_record.saas_fallback", "cloudflare_ruleset.waf_managed",
       "cloudflare_ruleset.waf_custom", "cloudflare_ruleset.waf_ratelimit"]
fails = 0


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-700:] + ")") if detail else ""))
        fails += 1


TF = shutil.which("terraform")
if TF is None:
    if IN_CI:
        ok("terraform is on PATH under CI", False)
    else:
        print("SKIP LOUDLY: terraform is not on PATH (CI installs it and treats a missing one as a failure); run it locally before a push")
    print("all passed" if fails == 0 else "%d failed" % fails)
    sys.exit(1 if fails else 0)


class Stub(http.server.BaseHTTPRequestHandler):
    def _any(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        b = json.dumps({"success": False, "errors": [{"code": 10405, "message": "stub"}], "messages": [], "result": None}).encode()
        self.send_response(405)
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    do_GET = do_PUT = do_POST = do_DELETE = do_PATCH = _any

    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stub)
threading.Thread(target=srv.serve_forever, daemon=True).start()
T = tempfile.mkdtemp(prefix="saas-oldstate-test.")
atexit.register(shutil.rmtree, T, True)  # the terraform plugin cache is ~200 MB: removed on every exit
os.makedirs(os.path.join(T, "plugcache"))
ENV = dict(BASE_ENV, CLOUDFLARE_API_TOKEN="0" * 40, CLOUDFLARE_BASE_URL="http://127.0.0.1:%d/client/v4" % srv.server_address[1], TF_IN_AUTOMATION="1",
           TF_PLUGIN_CACHE_DIR=os.path.join(T, "plugcache"), TF_CLI_ARGS_init="-backend=false",
           # #2071: the registry timeout and retries (ci.yml sets them for the job).
           TF_REGISTRY_CLIENT_TIMEOUT=os.environ.get("TF_REGISTRY_CLIENT_TIMEOUT", "60"), TF_REGISTRY_DISCOVERY_RETRY=os.environ.get("TF_REGISTRY_DISCOVERY_RETRY", "6"), TF_PROVIDER_DOWNLOAD_RETRY=os.environ.get("TF_PROVIDER_DOWNLOAD_RETRY", "6"),
           TF_VAR_account_id=ACC, TF_VAR_saas_zone_id=Z, TF_VAR_saas_fallback_hostname=FB, TF_VAR_saas_zone_plan="pro")


def tf(d, args, env=None, timeout=None):
    return subprocess.run([TF] + args, cwd=d, env=dict(ENV, **(env or {})), capture_output=True, text=True, timeout=timeout)


def fresh(name):
    d = os.path.join(T, name)
    shutil.copytree(TFSRC, d, ignore=shutil.ignore_patterns(".terraform", "*.tfstate*", "backend_override.tf", ".terraform.lock.hcl"))
    return d


d = fresh("old")
i = init_retry(lambda: tf(d, ["init", "-input=false", "-no-color"], timeout=INIT_TIMEOUT_S))
ok("terraform init of the shared root", i.returncode == 0, i.stdout + i.stderr)
if i.returncode != 0:
    print("%d failed" % fails)
    sys.exit(1)
SC = json.loads(tf(d, ["providers", "schema", "-json"]).stdout)["provider_schemas"]["registry.terraform.io/cloudflare/cloudflare"]["resource_schemas"]


def res(t, n, attrs):
    a = {k: None for k in SC[t]["block"]["attributes"]}
    a.update(attrs)
    return {"mode": "managed", "type": t, "name": n, "provider": 'provider["registry.terraform.io/cloudflare/cloudflare"]',
            "instances": [{"schema_version": SC[t]["version"], "attributes": a, "sensitive_attributes": []}]}


def write_old_state(dd):
    rs = [res("cloudflare_workers_for_platforms_dispatch_namespace", "wfp", {"id": "wp-wfp", "account_id": ACC, "name": "wp-wfp", "namespace_name": "wp-wfp"}),
          res("cloudflare_workers_kv_namespace", "sites", {"id": "kv-fake-1", "account_id": ACC, "title": "wp-wfp-sites"}),
          res("cloudflare_workers_route", "saas_dispatch", {"id": "route-fake", "zone_id": Z, "pattern": "*/*", "script": "wp-dispatch"}),
          res("cloudflare_dns_record", "saas_fallback", {"id": "rec-fake", "zone_id": Z, "name": FB, "type": "AAAA", "content": "100::", "proxied": True, "ttl": 1}),
          res("cloudflare_ruleset", "waf_managed", {"id": "rs-m", "zone_id": Z, "name": "WFP SaaS home managed WAF", "kind": "zone", "phase": "http_request_firewall_managed"}),
          res("cloudflare_ruleset", "waf_custom", {"id": "rs-c", "zone_id": Z, "name": "WFP SaaS home custom WAF", "kind": "zone", "phase": "http_request_firewall_custom"}),
          res("cloudflare_ruleset", "waf_ratelimit", {"id": "rs-l", "zone_id": Z, "name": "WFP SaaS home rate limits", "kind": "zone", "phase": "http_ratelimit"})]
    with open(os.path.join(dd, "terraform.tfstate"), "w") as f:
        json.dump({"version": 4, "terraform_version": "1.17.1", "serial": 1, "lineage": "00000000-0000-0000-0000-000000001976", "outputs": {}, "resources": rs}, f)


write_old_state(d)
TGT_UP = ["-target=cloudflare_workers_for_platforms_dispatch_namespace.wfp", "-target=cloudflare_workers_kv_namespace.sites"]
TGT_DOWN = ["-target=cloudflare_workers_route.saas_dispatch"]

print("== 1. the premise: a -target plan fails on a pre-#1889 state")
p = tf(d, ["plan", "-refresh=false", "-input=false", "-no-color", "-var", "namespace=wp-wfp"] + TGT_UP)
ok("up.sh stage 1 (the namespace and the site map, -target) FAILS on the old-address state", p.returncode != 0 and "Moved resource instances excluded by targeting" in p.stdout + p.stderr, p.stdout + p.stderr)
p = tf(d, ["plan", "-destroy", "-refresh=false", "-input=false", "-no-color", "-var", "namespace=wp-wfp"] + TGT_DOWN)
ok("down.sh's targeted route destroy FAILS on the old-address state", p.returncode != 0 and "Moved resource instances excluded by targeting" in p.stdout + p.stderr, p.stdout + p.stderr)

BASH = ('. "$0"; tfr() { shift; terraform -chdir="$D" "$@"; }; ' + 'eval "$1"')


def lib(script, dd):
    e = dict(ENV, ACCOUNT_ID=ACC, D=dd)
    p = subprocess.run(["bash", "-c", BASH, LIB, script], env=e, capture_output=True, text=True, timeout=120)
    return p.returncode, p.stdout, p.stderr


print("== 2. up.sh: stage 1 is skipped, the full plan records the moves")
rc, out, err = lib("shared_state_addrs", d)
addrs = out.split()
ok("the real shared_state_addrs lists the namespace, the site map and the five old addresses", rc == 0 and "cloudflare_workers_for_platforms_dispatch_namespace.wfp" in addrs
   and "cloudflare_workers_kv_namespace.sites" in addrs and all(a in addrs for a in OLD), (rc, out, err))
p = tf(d, ["plan", "-refresh=false", "-input=false", "-no-color", "-out=p.tfplan", "-var", "namespace=wp-wfp"])
s = tf(d, ["show", "-json", "p.tfplan"]) if p.returncode == 0 else None
ch = json.loads(s.stdout)["resource_changes"] if s is not None and s.returncode == 0 else []
bad = [c["address"] for c in ch if "delete" in c["change"]["actions"]]
prev = sorted(c["previous_address"] for c in ch if c.get("previous_address"))
ok("the full (untargeted) plan succeeds, deletes nothing and records the five moves (previous_address)", p.returncode == 0 and not bad and prev == sorted(OLD), (p.stdout + p.stderr, bad, prev))

print("== 3. down.sh: settle the moves, then the targeted route destroy plans one delete")
rc, out, err = lib("shared_settle_moves", d)
ok("the real shared_settle_moves moves the five addresses (rc 0)", rc == 0 and out.count("state: moving") == 5, (rc, out, err))
rc, out, err = lib("shared_state_addrs", d)
addrs = out.split()
ok("after it the state holds the five at [0] and none un-indexed", rc == 0 and all(a + "[0]" in addrs for a in OLD) and not [a for a in OLD if a in addrs], addrs)
p = tf(d, ["plan", "-destroy", "-refresh=false", "-input=false", "-no-color", "-out=q.tfplan", "-var", "namespace=wp-wfp"] + TGT_DOWN)
s = tf(d, ["show", "-json", "q.tfplan"]) if p.returncode == 0 else None
ch = json.loads(s.stdout)["resource_changes"] if s is not None and s.returncode == 0 else []
ok("the targeted route destroy now plans, and deletes exactly the route", p.returncode == 0 and [(c["address"], c["change"]["actions"]) for c in ch] == [("cloudflare_workers_route.saas_dispatch[0]", ["delete"])], (p.stdout + p.stderr, ch))
rc, out, err = lib("shared_settle_moves", d)
ok("settling a settled state changes nothing", rc == 0 and "state: moving" not in out, (rc, out, err))

print("== 4. N1: an unreadable state is never read as empty")
bad_d = fresh("bad")
bi = init_retry(lambda: tf(bad_d, ["init", "-input=false", "-no-color"], timeout=INIT_TIMEOUT_S))
ok("terraform init of the corrupt-state root (a failed init must not pass the read-failure checks below)", bi.returncode == 0, bi.stdout + bi.stderr)
with open(os.path.join(bad_d, "terraform.tfstate"), "w") as f:
    f.write("this is not a state file")
rc, out, err = lib("shared_state_addrs", bad_d)
ok("shared_state_addrs on a corrupt state: non-zero, says why, prints no address", rc != 0 and out == "" and "could not be read" in err, (rc, out, err))
rc, out, err = lib("shared_settle_moves", bad_d)
ok("shared_settle_moves on a corrupt state: exit 2", rc == 2, (rc, out, err))
empty = fresh("empty")
ei = init_retry(lambda: tf(empty, ["init", "-input=false", "-no-color"], timeout=INIT_TIMEOUT_S))
ok("terraform init of the empty-state root", ei.returncode == 0, ei.stdout + ei.stderr)
rc, out, err = lib("shared_state_addrs", empty)
ok("control: a state with nothing in it is rc 0 and prints nothing (the instrument can say none)", rc == 0 and out == "", (rc, out, err))

print("== 5. Ernst's mutant gaps: the unreadable branch of state-addrs, and a failed state mv")
PLANPY = os.path.join(WFP, "shared_plan.py")


def addrs(py, text):
    p = subprocess.run([sys.executable, "-I", py, "state-addrs"], input=text, capture_output=True, text=True)
    return p.returncode, p.stdout


for label, text in [("not JSON", "junk"), ("an object with no format_version", "{}"), ("another format_version", '{"format_version":"2.0"}'),
                    ("values not an object", '{"format_version":"1.0","values":[]}'), ("root_module not an object", '{"format_version":"1.0","values":{"root_module":[]}}'),
                    ("a resource that is not an object", '{"format_version":"1.0","values":{"root_module":{"resources":[1]}}}')]:
    rc, out = addrs(PLANPY, text)
    ok("state-addrs on %s: exit 1 and no address" % label, rc == 1 and out == "", (rc, out))
rc, out = addrs(PLANPY, '{"format_version":"1.0"}')
ok("state-addrs on an empty state: exit 0, nothing printed (control)", rc == 0 and out == "", (rc, out))
# mutant: the unreadable branch returns 0
mp = os.path.join(T, "plan-mutant.py")
src = open(PLANPY).read()
a = '        print("the shared state could not be read (%s)" % e, file=sys.stderr)\n        return 1\n    for a, m, z, ac in res:'
assert src.count(a) == 1
open(mp, "w").write(src.replace(a, a.replace("return 1", "return 0"), 1))
bad = sum(1 for t in ("junk", "{}", '{"format_version":"2.0"}') if addrs(mp, t)[0] != 1)
ok("mutant: state-addrs unreadable branch returns 0: RED (%d case(s) differ)" % bad, bad > 0)

# settle: a failed `state mv` is exit 2 (not ignored). tfr is a stub that fails any state mv and answers show -json from the real state.
d2 = fresh("mvfail")
mi = init_retry(lambda: tf(d2, ["init", "-input=false", "-no-color"], timeout=INIT_TIMEOUT_S))
ok("terraform init of the failed-move root", mi.returncode == 0, mi.stdout + mi.stderr)
write_old_state(d2)
MVFAIL = ('. "$0"; tfr() { shift; if [ "$1 $2" = "state mv" ]; then echo mv-failed >&2; return 1; fi; terraform -chdir="$D" "$@"; }; ' + 'eval "$1"')


def lib_mvfail(script, dd, libpath=LIB):
    p = subprocess.run(["bash", "-c", MVFAIL, libpath, script], env=dict(ENV, ACCOUNT_ID=ACC, D=dd), capture_output=True, text=True, timeout=120)
    return p.returncode, p.stdout, p.stderr


rc, out, err = lib_mvfail("shared_settle_moves", d2)
ok("shared_settle_moves with a state mv that fails: exit 2, not ignored", rc == 2, (rc, out, err))
ls = open(LIB).read()
b = 'tfr shared state mv "$a" "$a[0]" >/dev/null || return 2'
assert ls.count(b) == 1
mlib = os.path.join(WFP, "lib.mutant-%d.sh" % os.getpid())  # beside lib.sh: it finds its own directory
open(mlib, "w").write(ls.replace(b, 'tfr shared state mv "$a" "$a[0]" >/dev/null || true', 1))
try:
    rc, out, err = lib_mvfail("shared_settle_moves", d2, mlib)
finally:
    os.remove(mlib)
ok("mutant: settle ignores a failed state mv: RED (rc %d, want 2)" % rc, rc != 2, (rc, out, err))

print("all passed" if fails == 0 else "%d failed" % fails)
sys.exit(1 if fails else 0)
