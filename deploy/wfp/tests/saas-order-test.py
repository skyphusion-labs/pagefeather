#!/usr/bin/env python3
"""#1907: the SaaS route is made AFTER the three WAF rulesets. Offline: a stub API, no account, no secrets.

  python3 -I deploy/wfp/tests/saas-order-test.py

Reads the plan JSON `configuration` of the real shared root (terraform plan, then show -json), never the .tf text:
resource cloudflare_workers_route.saas_dispatch must list EVERY cloudflare_ruleset resource of the root in depends_on.
Mutants, one at a time: each of the three rulesets removed from depends_on, and the whole depends_on removed, must each be
seen as a failure by the same check. Needs terraform (under CI a missing terraform is a FAILURE, locally a loud SKIP).
"""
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
TFSRC = os.path.join(WFP, "terraform", "shared")
IN_CI = bool(os.environ.get("CI"))
BASE_ENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.environ.get("HOME", "/tmp"), "TMPDIR": os.environ.get("TMPDIR", "/tmp")}
Z = "0123456789abcdef0123456789abcdef"
ROUTE = "cloudflare_workers_route.saas_dispatch"
RULESETS = {"cloudflare_ruleset.waf_managed", "cloudflare_ruleset.waf_custom", "cloudflare_ruleset.waf_ratelimit"}
fails = 0


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-600:] + ")") if detail else ""))
        fails += 1


class Stub(http.server.BaseHTTPRequestHandler):
    def _any(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        b = json.dumps({"success": False, "errors": [{"code": 10405, "message": "stub"}], "messages": [], "result": None}).encode()
        self.send_response(405)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    do_GET = do_PUT = do_POST = do_DELETE = do_PATCH = _any

    def log_message(self, *a):
        pass


def configuration(tf, d, env):
    """init, plan a fresh stack with the SaaS zone set, show -json: the plan's `configuration` or (None, text)."""
    p = init_retry(lambda: subprocess.run([tf, "init", "-input=false", "-no-color"], cwd=d, env=env, capture_output=True, text=True, timeout=INIT_TIMEOUT_S))
    if p.returncode != 0:
        return None, p.stdout + p.stderr
    p = subprocess.run([tf, "plan", "-input=false", "-no-color", "-out=p.tfplan"], cwd=d, env=env, capture_output=True, text=True)
    if p.returncode != 0:
        return None, p.stdout + p.stderr
    s = subprocess.run([tf, "show", "-json", "p.tfplan"], cwd=d, env=env, capture_output=True, text=True)
    return json.loads(s.stdout)["configuration"], ""


def problems(conf):
    """What is wrong with the ordering in this configuration: [] when the route waits for every ruleset."""
    res = {r["address"]: r for r in conf["root_module"]["resources"]}
    rulesets = {a for a, r in res.items() if r["type"] == "cloudflare_ruleset"}
    out = []
    if rulesets != RULESETS:
        out.append("the root's rulesets are %s, not the three this test names" % sorted(rulesets))
    if ROUTE not in res:
        return out + ["no " + ROUTE]
    deps = set(res[ROUTE].get("depends_on") or [])
    out += ["the route does not depend on " + r for r in sorted(rulesets | RULESETS) if r not in deps]
    return out


def main():
    tf = shutil.which("terraform")
    if tf is None:
        if IN_CI:
            ok("terraform is on PATH under CI", False)
            return
        print("SKIP LOUDLY: terraform is not on PATH (CI installs it and treats a missing one as a failure); run it locally before a push")
        return
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stub)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    T = tempfile.mkdtemp(prefix="saas-order-test.")
    cache = os.path.join(T, "plugcache"); os.makedirs(cache)
    env = dict(BASE_ENV, CLOUDFLARE_API_TOKEN="0" * 40, CLOUDFLARE_BASE_URL="http://127.0.0.1:%d/client/v4" % srv.server_address[1],
               TF_IN_AUTOMATION="1", TF_PLUGIN_CACHE_DIR=cache, TF_CLI_ARGS_init="-backend=false",
               # #2071: the registry timeout and retries (ci.yml sets them for the job).
               TF_REGISTRY_CLIENT_TIMEOUT=os.environ.get("TF_REGISTRY_CLIENT_TIMEOUT", "60"), TF_REGISTRY_DISCOVERY_RETRY=os.environ.get("TF_REGISTRY_DISCOVERY_RETRY", "6"), TF_PROVIDER_DOWNLOAD_RETRY=os.environ.get("TF_PROVIDER_DOWNLOAD_RETRY", "6"),
               TF_VAR_account_id="acc1", TF_VAR_saas_zone_id=Z, TF_VAR_saas_fallback_hostname="fallback.zone.example", TF_VAR_saas_zone_plan="pro")

    def copy(name, edit=None):
        d = os.path.join(T, name)
        shutil.copytree(TFSRC, d, ignore=shutil.ignore_patterns(".terraform", "*.tfstate*", "backend_override.tf", ".terraform.lock.hcl"))
        if edit:
            p = os.path.join(d, "saas-home.tf")
            s = open(p).read()
            s2 = edit(s)
            assert s2 != s, "the mutant did not change the file"
            open(p, "w").write(s2)
        return d

    conf, txt = configuration(tf, copy("real"), env)
    ok("the real shared root plans with a SaaS zone set", conf is not None, txt)
    if conf is not None:
        ok("the route depends_on every ruleset of the root (plan JSON configuration)", problems(conf) == [], problems(conf))
        res = {r["address"]: r for r in conf["root_module"]["resources"]}
        ok("the rulesets are count-gated and the route is too (depends_on is the whole resource, every instance)",
           all(res[a].get("count_expression") for a in RULESETS | {ROUTE}), {a: res[a].get("count_expression") for a in RULESETS | {ROUTE}})
    # #1976: up.sh's stage 1 plans with these two -target args (lib.sh shared_apply). On a fresh state the plan holds the namespace and
    # the site map and NOTHING else: no route, no ruleset, no record, so no route exists before wp-dispatch is deployed.
    d1 = copy("stage1")
    ci = init_retry(lambda: subprocess.run([tf, "init", "-input=false", "-no-color"], cwd=d1, env=env, capture_output=True, text=True, timeout=INIT_TIMEOUT_S))
    ok("stage 1 (#1976): terraform init of the stage 1 copy succeeds (a timed-out or failed init must not pass on a later plan)", ci.returncode == 0, ci.stdout + ci.stderr)
    pl = subprocess.run([tf, "plan", "-input=false", "-no-color", "-out=p.tfplan", "-target=cloudflare_workers_for_platforms_dispatch_namespace.wfp",
                         "-target=cloudflare_workers_kv_namespace.sites", "-var", "namespace=wp-wfp"], cwd=d1, env=env, capture_output=True, text=True)
    sh = subprocess.run([tf, "show", "-json", "p.tfplan"], cwd=d1, env=env, capture_output=True, text=True)
    got = sorted((c["address"], c["change"]["actions"][0]) for c in json.loads(sh.stdout).get("resource_changes", [])) if sh.returncode == 0 else [ci.stdout + ci.stderr + pl.stdout + pl.stderr]
    ok("stage 1 (#1976): the targeted plan creates only the namespace and the site map, never the route", got == [("cloudflare_workers_for_platforms_dispatch_namespace.wfp", "create"), ("cloudflare_workers_kv_namespace.sites", "create")], got)
    for r in sorted(RULESETS):
        name = r.split(".")[1]
        c, txt = configuration(tf, copy("mut-" + name, lambda s, r=r: s.replace("    %s,\n" % r, "", 1)), env)
        got = problems(c) if c is not None else [txt]
        ok("mutant: %s removed from depends_on is seen" % name, c is not None and got == ["the route does not depend on " + r], got)
    c, txt = configuration(tf, copy("mut-all", lambda s: s[:s.index("  depends_on = [")] + s[s.index("  ]\n", s.index("  depends_on = [")) + 4:]), env)
    got = problems(c) if c is not None else [txt]
    ok("mutant: no depends_on at all is seen (three problems)", c is not None and len(got) == 3, got)
    shutil.rmtree(T, ignore_errors=True)


main()
print("all passed" if fails == 0 else "%d failed" % fails)
sys.exit(1 if fails else 0)
