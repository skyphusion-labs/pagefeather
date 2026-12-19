#!/usr/bin/env python3
"""#1899: the SaaS zone's WAF is chosen by the zone's plan. Offline: a stub API, a terraform shim, and (section 3) the real
terraform on a clean state with no refresh. No account, no secrets.

  python3 -I deploy/wfp/tests/waf-by-plan-test.py

1. shared_plan.py zone-check reads result.plan.legacy_id: free is free; pro, business and enterprise are pro; lite, an empty
   string, a missing plan, a null, a number, another case and anything else is exit 2 (never a silent Pro).
2. lib.sh saas_zone_check through a stub API, one answer per tier: TF_VAR_saas_zone_plan is exported (free or pro), the Free
   notice names every skipped rule, the Pro notice names none. up.sh with an unknown plan is exit 2, one GET, zero terraform calls.
3. Real terraform: Free plans NO managed ruleset, one rate-limit rule (block, 10 s, 10 s, path only) and a custom ruleset
   with the xmlrpc block; Pro, Business and Enterprise (tier pro) plan today's three rulesets with today's rules; an empty or unknown
   plan on a SaaS zone does not plan; no SaaS zone plans no WAF resource whatever the plan; the Free rule counts by ip.src and cf.colo.id;
   B1 (#1970) a destroy WITH refresh (the call down.sh makes), zone set and no plan, on a state of seven resources, plans 7 to destroy.
4. shared_plan.py guard: a Pro to Free change names the downgrade as the cause; Free to Pro prints the xmlrpc line. 5. shared_apply passes -var.
Mutants (see the PR): Free applies the managed ruleset; Free keeps both rate-limit rules; Free drops the xmlrpc block; an unknown plan read as pro.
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
ZNAME = "zone.example"
FB = "fallback.zone.example"
fails = 0


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-700:] + ")") if detail else ""))
        fails += 1


MISSING = object()


def zone_body(plan, name=ZNAME):
    r = {"id": Z, "name": name, "account": {"id": ACC, "name": "x"}}
    if plan is not MISSING:
        r["plan"] = plan
    return json.dumps({"success": True, "errors": [], "messages": [], "result": r}).encode()


def legacy(v):
    return {"id": "x", "name": "x plan", "legacy_id": v}


# ---- 1. shared_plan.py zone-check
print("== 1. zone-check reads the plan")


def zc(body):
    p = subprocess.run([sys.executable, "-I", PLANPY, "zone-check", "200", Z, ACC, FB], input=body, capture_output=True)
    return p.returncode, p.stdout.decode().strip(), p.stderr.decode()


for lid, tier in [("free", "free"), ("pro", "pro"), ("business", "pro"), ("enterprise", "pro")]:
    rc, out, err = zc(zone_body(legacy(lid)))
    ok("legacy_id %r is tier %s: exit 0, the tier alone on stdout" % (lid, tier), rc == 0 and out == tier and err == "", (rc, out, err))
for label, plan in [("lite (not measured)", legacy("lite")), ("an empty string", legacy("")), ("Free in another case", legacy("Free")),
                    ("a number", legacy(3)), ("null", legacy(None)), ("a plan with no legacy_id", {"id": "x"}),
                    ("a plan that is null", None), ("a plan that is a string", "free"), ("no plan at all", MISSING),
                    ("pro_plus (unknown)", legacy("pro_plus")), ("partners_business (unknown)", legacy("partners_business"))]:
    rc, out, err = zc(zone_body(plan))
    ok("%s: exit 2, REFUSED, nothing on stdout" % label, rc == 2 and out == "" and "REFUSED" in err and "Traceback" not in err, (rc, out, err))
rc, out, err = zc(zone_body(legacy("free"), name="elsewhere.example"))
ok("a Free plan does not hide a hostname outside the zone: still exit 2, no tier", rc == 2 and out == "" and "not inside" in err, (rc, out, err))

# ---- 2. lib.sh through a stub API
print("== 2. saas_zone_check and up.sh through a stub API")
reqs = []
answer = {"code": 200, "body": b""}


class Stub(http.server.BaseHTTPRequestHandler):
    def _any(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        reqs.append(self.command + " " + self.path)
        if self.path in ("/logpush/jobs", f"/zones/{Z}/logpush/jobs"):
            code, b = 200, b'{"success":true,"result":[]}'
        elif "/custom_hostnames" in self.path:
            code = 200
            b = json.dumps({"success": True, "errors": [], "messages": [], "result": [], "result_info": {"count": 0, "page": 1, "per_page": 1, "total_count": 0, "total_pages": 0}}).encode()
        else:
            code, b = answer["code"], answer["body"]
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
T = tempfile.mkdtemp(prefix="waf-by-plan-test.")
atexit.register(shutil.rmtree, T, True)  # the terraform plugin cache is ~200 MB: removed on every exit, a Python error included (#1977 B1)
PROBE = '. "$0"; saas_zone_check; rc=$?; echo "rc=$rc plan=${TF_VAR_saas_zone_plan-UNSET}"'


def probe(plan, preset=None):
    answer["code"], answer["body"] = 200, zone_body(plan)
    del reqs[:]
    e = dict(BASE_ENV, WFP_API=API, ACCOUNT_ID=ACC, CLOUDFLARE_API_TOKEN="t", TF_VAR_saas_zone_id=Z, TF_VAR_saas_fallback_hostname=FB)
    if preset:
        e["TF_VAR_saas_zone_plan"] = preset
    p = subprocess.run(["bash", "-c", PROBE, LIB], env=e, capture_output=True, text=True, timeout=60)
    return p.stdout + p.stderr, list(reqs)


SKIPS = ["skipped: managed ruleset", "skipped: rate limit xmlrpc.php", "changed: rate limit wp-login.php", "added: custom rule block_xmlrpc"]
out, rq = probe(legacy("free"))
ok("free: rc 0, TF_VAR_saas_zone_plan=free, one zone GET", "rc=0 plan=free" in out and rq == ["GET /zones/" + Z, "GET /zones/" + Z + "/custom_hostnames?per_page=1"], (out, rq))
ok("free: the notice says the tier and names every skipped or changed rule, one line each", "WAF plan tier: free" in out and all(x in out for x in SKIPS) and out.count("  skipped:") == 2, out)
for lid in ("pro", "business", "enterprise"):
    out, rq = probe(legacy(lid))
    ok("%s: rc 0, TF_VAR_saas_zone_plan=pro, and the notice skips nothing" % lid, "rc=0 plan=pro" in out and "WAF plan tier: pro" in out and "skipped" not in out and "changed" not in out, out)
for label, plan in [("lite", legacy("lite")), ("no plan", MISSING), ("an empty legacy_id", legacy(""))]:
    out, rq = probe(plan)
    ok("%s: rc 2 and TF_VAR_saas_zone_plan is NOT set" % label, "rc=2 plan=UNSET" in out and "REFUSED" in out, out)
out, rq = probe(legacy("lite"), preset="pro")
ok("a TF_VAR_saas_zone_plan=pro the caller made is dropped on a refusal (one door)", "rc=2 plan=UNSET" in out, out)
out, rq = probe(legacy("free"), preset="pro")
ok("a TF_VAR_saas_zone_plan=pro the caller made does not beat the zone's Free plan", "rc=0 plan=free" in out, out)

calls = os.path.join(T, "tf.log")
bindir = os.path.join(T, "bin")
os.makedirs(bindir)
with open(os.path.join(bindir, "terraform"), "w") as f:
    f.write('#!/bin/sh\nprintf \'%s\\n\' "$*" >> "@CALLS@"\nexit 1\n'.replace("@CALLS@", calls))
os.chmod(os.path.join(bindir, "terraform"), 0o755)


def run_up(plan):
    answer["code"], answer["body"] = 200, zone_body(plan)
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


for label, plan in [("lite", legacy("lite")), ("no plan", MISSING)]:
    rc, out, rq, tf = run_up(plan)
    ok("up.sh on a zone with %s: exit 2, one GET, ZERO terraform calls, nothing changed" % label,
       rc == 2 and rq == ["GET /zones/" + Z] and tf == [] and "REFUSED" in out and "Nothing was changed" in out, (rc, rq, tf, out))
rc, out, rq, tf = run_up(legacy("free"))
# the next gate (the engine build check, BUILD=0 offline) stops the run, as in saas-belongs-test.py: the notice is printed before it
ok("up.sh on a Free zone prints the tier and skipped rules, then checks Logpush before Terraform",
   rq == [f"GET /zones/{Z}", f"GET /zones/{Z}/custom_hostnames?per_page=1",
          "GET /logpush/jobs", f"GET /zones/{Z}/logpush/jobs"]
   and tf == [] and "WAF plan tier: free" in out and out.count("  skipped:") == 2 and "plan legacy_id" not in out, (rc, rq, tf, out))

# ---- 3. real terraform
print("== 3. terraform plans by tier")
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


def plan(d, env, extra=()):
    """plan -refresh=false: (rc, {address: change}, text). A 405 on the provider's dry run is a warning, not an error."""
    answer["code"], answer["body"] = 405, json.dumps({"success": False, "errors": [{"code": 10405, "message": "stub"}], "result": None}).encode()
    p = tf_run(d, ["plan", "-refresh=false", "-input=false", "-no-color", "-out=p.tfplan", "-var", "namespace=wp-wfp"] + list(extra), env)
    if p.returncode != 0:
        return p.returncode, None, p.stdout + p.stderr
    s = tf_run(d, ["show", "-json", "p.tfplan"], env)
    return 0, {c["address"]: c["change"] for c in json.loads(s.stdout).get("resource_changes", [])}, p.stdout


def refs(ch, addr):
    return [r["ref"] for r in ch[addr]["after"]["rules"]]


M, C, R = "cloudflare_ruleset.waf_managed[0]", "cloudflare_ruleset.waf_custom[0]", "cloudflare_ruleset.waf_ratelimit[0]"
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
        rc, ch, txt = plan(d, dict(zone, TF_VAR_saas_zone_plan="free"))
        ok("free: the plan succeeds", rc == 0 and ch is not None, txt)
        if ch is not None:
            ok("free: NO managed ruleset in the plan", M not in ch and not [a for a in ch if "waf_managed" in a], sorted(ch))
            ok("free: the custom and rate-limit rulesets, the route and the record are planned", all(a in ch for a in (C, R, "cloudflare_workers_route.saas_dispatch[0]", "cloudflare_dns_record.saas_fallback[0]")), sorted(ch))
            ok("free: ONE rate-limit rule (Free allows 1), on wp-login.php, path only (no method on Free)", refs(ch, R) == ["block_wp_login_burst"] and ch[R]["after"]["rules"][0]["expression"] == 'http.request.uri.path eq "/wp-login.php"', ch[R]["after"]["rules"])
            rl = ch[R]["after"]["rules"][0]
            ok("free: the rate limit is block, 10 s period, 10 s timeout, 5 requests (the only period and timeout Free allows)", rl["action"] == "block" and rl["ratelimit"]["period"] == 10 and rl["ratelimit"]["mitigation_timeout"] == 10 and rl["ratelimit"]["requests_per_period"] == 5, rl)
            ok("free: the custom ruleset holds the two Pro rules and the xmlrpc block (3 of Free's 5)", refs(ch, C) == ["block_wp_probe_paths", "challenge_author_enumeration", "block_xmlrpc"], refs(ch, C))
            xr = ch[C]["after"]["rules"][2]
            ok("free: the xmlrpc rule is a block on the path /xmlrpc.php and nothing wider", xr["action"] == "block" and xr["expression"] == 'http.request.uri.path eq "/xmlrpc.php"', xr)
        for tier_in, name in (("pro", "pro (pro, business, enterprise)"),):
            rc, ch, txt = plan(d, dict(zone, TF_VAR_saas_zone_plan=tier_in))
            ok("%s: the plan succeeds" % name, rc == 0 and ch is not None, txt)
            if ch is not None:
                ok("%s: today's three rulesets, the route and the record" % name, all(a in ch for a in (M, C, R, "cloudflare_workers_route.saas_dispatch[0]", "cloudflare_dns_record.saas_fallback[0]")), sorted(ch))
                ok("%s: the managed ruleset runs efb7b8c9... with the wordpress category" % name, ch[M]["after"]["rules"][0]["action_parameters"]["id"] == "efb7b8c949ac4650a09736fc376e9aee" and ch[M]["after"]["rules"][0]["action_parameters"]["overrides"]["categories"][0]["category"] == "wordpress", ch[M]["after"]["rules"])
                ok("%s: the custom ruleset holds today's two rules, no xmlrpc block" % name, refs(ch, C) == ["block_wp_probe_paths", "challenge_author_enumeration"], refs(ch, C))
                rls = ch[R]["after"]["rules"]
                ok("%s: the rate limit holds today's two rules: wp-login challenge 5 per 60 s, xmlrpc block 30 per 60 s for 600 s" % name,
                   [r["ref"] for r in rls] == ["challenge_wp_login", "block_xmlrpc_burst"]
                   and [(r["action"], r["ratelimit"]["period"], r["ratelimit"]["requests_per_period"], r["ratelimit"]["mitigation_timeout"]) for r in rls] == [("managed_challenge", 60, 5, 60), ("block", 60, 30, 600)]
                   and all(r["ratelimit"]["characteristics"] == ["ip.src", "cf.colo.id"] and "http.request.method" in r["expression"] for r in rls), rls)
        for label, env in [("an empty plan", {"TF_VAR_saas_zone_plan": ""}), ("no plan variable", {}), ("an unknown plan", {"TF_VAR_saas_zone_plan": "lite"}), ("business (up.sh maps it to pro; terraform takes only free or pro)", {"TF_VAR_saas_zone_plan": "business"})]:
            rc, ch, txt = plan(d, dict(zone, **env))
            ok("%s on a SaaS zone does not plan (nothing is guessed)" % label, rc != 0 and ch is None, (rc, txt))
        rc, ch, txt = plan(d, dict(zone, TF_VAR_saas_zone_plan="free", TF_VAR_saas_zone_id=""))
        ok("no SaaS zone: no WAF, route or record resource whatever the plan says", rc == 0 and ch is not None and not [a for a in ch if "waf" in a or "saas" in a], (rc, txt))
        # N4 (#1970): the Free rule counts per client AND colo; dropping ip.src would count per colo for everyone
        rc, ch, txt = plan(d, dict(zone, TF_VAR_saas_zone_plan="free"))
        ok("free: the rate-limit rule counts by ip.src AND cf.colo.id (a per-colo counter would block every client)",
           rc == 0 and ch is not None and ch[R]["after"]["rules"][0]["ratelimit"]["characteristics"] == ["ip.src", "cf.colo.id"], txt)

        # B1 (#1970): down.sh runs terraform destroy, which REFRESHES (no -refresh=false), with the zone set and no plan. A state that
        # holds the seven resources, a stub that answers every read with 200.
        def schema_state(dd, plan_zone=Z):
            sc = json.loads(tf_run(dd, ["providers", "schema", "-json"]).stdout)["provider_schemas"]["registry.terraform.io/cloudflare/cloudflare"]["resource_schemas"]

            def res(t, n, attrs, idx=True):
                a = {k: None for k in sc[t]["block"]["attributes"]}
                a.update(attrs)
                inst = {"schema_version": sc[t]["version"], "attributes": a, "sensitive_attributes": []}
                if idx:
                    inst["index_key"] = 0
                return {"mode": "managed", "type": t, "name": n, "provider": 'provider["registry.terraform.io/cloudflare/cloudflare"]', "instances": [inst]}
            rs = [res("cloudflare_workers_for_platforms_dispatch_namespace", "wfp", {"id": "wp-wfp", "account_id": ACC, "name": "wp-wfp", "namespace_name": "wp-wfp"}, False),
                  res("cloudflare_workers_kv_namespace", "sites", {"id": "kv1", "account_id": ACC, "title": "wp-wfp-sites"}, False),
                  res("cloudflare_workers_route", "saas_dispatch", {"id": "r1", "zone_id": plan_zone, "pattern": "*/*", "script": "wp-dispatch"}),
                  res("cloudflare_dns_record", "saas_fallback", {"id": "rec1", "zone_id": plan_zone, "name": FB, "type": "AAAA", "content": "100::", "proxied": True, "ttl": 1}),
                  res("cloudflare_ruleset", "waf_managed", {"id": "m1", "zone_id": plan_zone, "name": "WFP SaaS home managed WAF", "kind": "zone", "phase": "http_request_firewall_managed"}),
                  res("cloudflare_ruleset", "waf_custom", {"id": "c1", "zone_id": plan_zone, "name": "WFP SaaS home custom WAF", "kind": "zone", "phase": "http_request_firewall_custom"}),
                  res("cloudflare_ruleset", "waf_ratelimit", {"id": "l1", "zone_id": plan_zone, "name": "WFP SaaS home rate limits", "kind": "zone", "phase": "http_ratelimit"})]
            with open(os.path.join(dd, "terraform.tfstate"), "w") as f:
                json.dump({"version": 4, "terraform_version": "1.17.1", "serial": 1, "lineage": "00000000-0000-0000-0000-000000001970", "outputs": {}, "resources": rs}, f)
        dd = os.path.join(T, "shared-destroy")
        shutil.copytree(d, dd, ignore=shutil.ignore_patterns("*.tfstate*", "p.tfplan"))
        schema_state(dd)
        answer["code"], answer["body"] = 200, json.dumps({"success": True, "errors": [], "messages": [], "result": {}}).encode()
        del reqs[:]
        base = ["plan", "-destroy", "-input=false", "-no-color", "-var", "namespace=wp-wfp"]
        pc = tf_run(dd, base, dict(zone, TF_VAR_saas_zone_plan="pro"))
        reads = sorted(set(r for r in reqs if r.startswith("GET ")))
        ok("B1 control: destroy WITH refresh, plan pro: rc 0, 7 to destroy, and the refresh read the 5 zone and account resources (the stub is asked)",
           pc.returncode == 0 and "7 to destroy" in pc.stdout and len(reads) >= 5, (pc.returncode, pc.stdout[-300:], pc.stderr[-300:], reads))
        pn = tf_run(dd, base, dict(zone))
        ok("B1: destroy WITH refresh, the zone set and NO plan variable (the call down.sh makes): rc 0, 7 to destroy, no Invalid index",
           pn.returncode == 0 and "7 to destroy" in pn.stdout and "Invalid index" not in pn.stdout + pn.stderr, (pn.returncode, pn.stdout[-300:], pn.stderr[-400:]))

# ---- 4. the guard names the cause of a delete, and says so on Free to Pro (N2, #1970)
print("== 4. shared_plan.py guard: downgrade and upgrade")


def guard_run(changes):
    gp = os.path.join(T, "plan.json")
    with open(gp, "w") as f:
        json.dump({"resource_changes": changes}, f)
    p = subprocess.run([sys.executable, "-I", PLANPY, "guard", gp], capture_output=True, text=True)
    return p.returncode, p.stdout, p.stderr


def chg(addr, actions, before=None, after=None):
    return {"address": addr, "change": {"actions": actions, "before": before, "after": after}}


def rules(*refs_):
    return {"rules": [{"ref": r} for r in refs_]}


rc, out, err = guard_run([chg("cloudflare_ruleset.waf_managed[0]", ["delete"]), chg("cloudflare_ruleset.waf_custom[0]", ["update"])])
ok("Pro state read as Free (only the managed ruleset would go): exit 2 naming the real cause, the tier went down, and the README section",
   rc == 2 and "went DOWN" in err and "waf_managed[0]" in err and "Moving a zone from Pro to Free" in err and "inputs are missing" not in err, (rc, err))
rc, out, err = guard_run([chg("cloudflare_ruleset.waf_managed[0]", ["delete"]), chg("cloudflare_workers_route.saas_dispatch[0]", ["delete"])])
ok("the managed ruleset AND the route would go (the SaaS inputs are missing): the old cause is named, not a downgrade", rc == 2 and "inputs are missing" in err and "went DOWN" not in err, (rc, err))
rc, out, err = guard_run([chg("cloudflare_ruleset.waf_managed[0]", ["create"]),
                          chg("cloudflare_ruleset.waf_custom[0]", ["update"], rules("block_wp_probe_paths", "challenge_author_enumeration", "block_xmlrpc"), rules("block_wp_probe_paths", "challenge_author_enumeration"))])
ok("Free state read as Pro: the guard passes (exit 0) and prints that block_xmlrpc is replaced by the flood limit", rc == 0 and "block_xmlrpc rule is replaced by the xmlrpc flood limit" in out, (rc, out, err))
rc, out, err = guard_run([chg("cloudflare_ruleset.waf_managed[0]", ["create"]), chg("cloudflare_ruleset.waf_custom[0]", ["create"])])
ok("a fresh Pro install: exit 0 and NO Free-to-Pro line", rc == 0 and out == "", (rc, out, err))

# ---- 5. shared_apply passes the tier as -var (N1, #1970)
print("== 5. shared_apply passes the tier as -var")
tlog = os.path.join(T, "tf-args.log")
shim = os.path.join(T, "shim")
os.makedirs(shim)
tf_shim = os.path.abspath(os.path.join(shim, "terraform"))
with open(tf_shim, "w") as f:
    f.write('#!/bin/sh\nprintf \'%s\\n\' "$*" >> "@L@"\ncase "$1" in plan) for a in "$@"; do case "$a" in -out=*) : > "${a#-out=}" ;; esac; done ;; show) echo \'{"resource_changes":[]}\' ;; esac\nexit 0\n'.replace("@L@", tlog))
os.chmod(tf_shim, 0o755)


def apply_args(env):
    open(tlog, "w").close()
    e = dict(BASE_ENV, ACCOUNT_ID=ACC, WAF_TEST_TF_SHIM=tf_shim)
    e.update(env)
    # A bare terraform call must fail here without reaching the real binary.
    script = '''
. "$0"
terraform() { echo "section 5 used bare terraform" >&2; return 97; }
tfr() { shift; "$WAF_TEST_TF_SHIM" "$@"; }
shared_apply wp-wfp
'''
    p = subprocess.run(["bash", "-c", script, LIB], env=e, capture_output=True, text=True)
    with open(tlog) as f:
        calls = f.read().splitlines()
    out = "rc=%s\n%s%s" % (p.returncode, p.stdout, p.stderr)
    ok("section 5: the Terraform shim recorded a call", bool(calls), out)
    return out, [line for line in calls if line.startswith("plan")]


out, pl = apply_args({"TF_VAR_saas_zone_plan": "free"})
ok("TF_VAR_saas_zone_plan=free: the plan call carries -var saas_zone_plan=free (a tfvars file or TF_CLI_ARGS_plan cannot beat it)", "rc=0" in out and len(pl) == 1 and "-var saas_zone_plan=free" in pl[0], (out, pl))
out, pl = apply_args({})
ok("no tier set (no SaaS zone): no saas_zone_plan -var at all", "rc=0" in out and len(pl) == 1 and "saas_zone_plan" not in pl[0], (out, pl))

srv.shutdown()
shutil.rmtree(T, ignore_errors=True)
print("all passed" if fails == 0 else "%d failed" % fails)
sys.exit(1 if fails else 0)
