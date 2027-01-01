#!/usr/bin/env python3
"""#1889: no skyphusion default on the up.sh path. Offline, no account, no secrets.

  python3 -I deploy/wfp/tests/saas-zone-test.py

1. saas_inputs (A2, A4): unset, empty and blank are OFF; 31 hex, upper case, a bad hostname, and a zone without its
   hostname (or the reverse) are exit 2 naming the value, on up. On down only the format is checked (E2).
2. need_phase_b (D1, D2): WFP_CUSTOM_DOMAIN=1 needs a valid WFP_SUBDOMAIN and WFP_ZONE_ID.
3. Real terraform on a crafted state (needs terraform; under CI a missing terraform is a FAILURE, locally a loud SKIP):
   B3 the five moved blocks (no create, no delete, five previous_address), with a control that goes red when a
   ruleset's name drifts (a replace); A2 at the Terraform level; B1 shared_apply refuses any delete and applies the plan file,
   with a control that applies when the guard is removed; E2 a destroy plan with both inputs unset validates.
   3b (#1911) each guard arm through shared_apply on crafted plan JSON, zero applies: replace, unreadable, no resource_changes,
   resource_changes null, a change that is null; and the replace arm on a REAL drifted plan in section 3.
4. D1: up.sh, site add, site.sh up and the kind a preflight refuse phase B with no WFP_SUBDOMAIN before any API
   request or Terraform call; a control run shows the same counters see a request and a terraform call.
5. D4: site.sh down of a phase B site with WFP_SUBDOMAIN unset reaches the recorded hostname.
6. B2: reference.env puts its SaaS values in a CHILD process.
"""
import atexit
import http.server
import importlib.util
import json
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

# The site lock is written under HOME (#5089): two test runs must not share it. Set before any environment is built from it.
os.environ["HOME"] = tempfile.mkdtemp(prefix="pf-test-home.")
atexit.register(shutil.rmtree, os.environ["HOME"], True)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # python3 -I drops the script directory
from tf_init_retry import INIT_TIMEOUT_S, base_env, init_ok  # noqa: E402  (#3084)

HERE = os.path.dirname(os.path.abspath(__file__))
WFP = os.path.normpath(os.path.join(HERE, ".."))
LIB = os.path.join(WFP, "lib.sh")
TFSRC = os.path.join(WFP, "terraform", "shared")
REFENV = os.path.join(WFP, "reference.env")
IN_CI = bool(os.environ.get("CI"))
BASE_ENV = base_env()

fails = 0


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-600:] + ")") if detail else ""))
        fails += 1


def bash(script, env=None, args=(), timeout=120):
    e = dict(BASE_ENV)
    e.update(env or {})
    p = subprocess.run(["bash", "-c", script] + list(args), env=e, capture_output=True, text=True, timeout=timeout)
    return p.returncode, p.stdout, p.stderr


Z = "0123456789abcdef0123456789abcdef"
F = "fallback.zone.example"

# ---- 1. saas_inputs
PROBE = '. "$0"; saas_inputs %s; rc=$?; echo "rc=$rc z=${TF_VAR_saas_zone_id-UNSET} f=${TF_VAR_saas_fallback_hostname-UNSET}"'


def inputs(mode, env):
    rc, out, err = bash(PROBE % mode, env, [LIB])
    m = re.search(r"rc=(\d+) z=(\S*) f=(\S*)", out)
    return (int(m.group(1)), m.group(2), m.group(3), err) if m else (None, None, None, out + err)


print("== 1. saas_inputs")
for label, env, want in [
    ("both unset is off", {}, (0, "UNSET", "UNSET", "")),
    ("both empty is off", {"WFP_SAAS_ZONE_ID": "", "WFP_SAAS_FALLBACK": ""}, (0, "UNSET", "UNSET", "")),
    ("both blank is off (A2)", {"WFP_SAAS_ZONE_ID": " ", "WFP_SAAS_FALLBACK": "  "}, (0, "UNSET", "UNSET", "")),
    ("a valid pair is exported", {"WFP_SAAS_ZONE_ID": Z, "WFP_SAAS_FALLBACK": F}, (0, Z, F, "")),
    ("a TF_VAR the caller made is dropped when no WFP_ name is set", {"TF_VAR_saas_zone_id": Z, "TF_VAR_saas_fallback_hostname": F}, (0, "UNSET", "UNSET", "")),
    ("zone without fallback is exit 2 naming the fallback (A4)", {"WFP_SAAS_ZONE_ID": Z}, (2, "UNSET", "UNSET", "WFP_SAAS_FALLBACK")),
    ("zone with a blank fallback is exit 2 naming the fallback (A4)", {"WFP_SAAS_ZONE_ID": Z, "WFP_SAAS_FALLBACK": " "}, (2, "UNSET", "UNSET", "WFP_SAAS_FALLBACK")),
    ("fallback without zone is exit 2 naming the zone (A4)", {"WFP_SAAS_FALLBACK": F}, (2, "UNSET", "UNSET", "WFP_SAAS_ZONE_ID")),
    ("31 hex is exit 2 (A2)", {"WFP_SAAS_ZONE_ID": Z[:31], "WFP_SAAS_FALLBACK": F}, (2, "UNSET", "UNSET", "WFP_SAAS_ZONE_ID is not a zone id")),
    ("33 hex is exit 2", {"WFP_SAAS_ZONE_ID": Z + "a", "WFP_SAAS_FALLBACK": F}, (2, "UNSET", "UNSET", "WFP_SAAS_ZONE_ID is not a zone id")),
    ("upper case hex is exit 2 (A2)", {"WFP_SAAS_ZONE_ID": Z.upper(), "WFP_SAAS_FALLBACK": F}, (2, "UNSET", "UNSET", "WFP_SAAS_ZONE_ID is not a zone id")),
    ("a padded zone is exit 2", {"WFP_SAAS_ZONE_ID": " " + Z, "WFP_SAAS_FALLBACK": F}, (2, "UNSET", "UNSET", "WFP_SAAS_ZONE_ID is not a zone id")),
    ("a fallback with a scheme is exit 2", {"WFP_SAAS_ZONE_ID": Z, "WFP_SAAS_FALLBACK": "https://" + F}, (2, "UNSET", "UNSET", "WFP_SAAS_FALLBACK is not")),
    ("a fallback with a trailing dot is exit 2", {"WFP_SAAS_ZONE_ID": Z, "WFP_SAAS_FALLBACK": F + "."}, (2, "UNSET", "UNSET", "WFP_SAAS_FALLBACK is not")),
    ("an upper case fallback is exit 2", {"WFP_SAAS_ZONE_ID": Z, "WFP_SAAS_FALLBACK": F.upper()}, (2, "UNSET", "UNSET", "WFP_SAAS_FALLBACK is not")),
]:
    got = inputs("up", env)
    ok("up: " + label, got[:3] == want[:3] and want[3] in got[3], got)
for label, env, want in [
    ("down: both unset passes (E2)", {}, (0, "UNSET", "UNSET", "")),
    ("down: a zone alone passes (a destroy needs no fallback)", {"WFP_SAAS_ZONE_ID": Z}, (0, Z, "UNSET", "")),
    ("down: a bad zone is still exit 2", {"WFP_SAAS_ZONE_ID": Z[:31]}, (2, "UNSET", "UNSET", "WFP_SAAS_ZONE_ID is not a zone id")),
]:
    got = inputs("down", env)
    ok(label, got[:3] == want[:3] and want[3] in got[3], got)

# ---- 2. need_phase_b
print("== 2. need_phase_b")
NP = '. "$0"; need_phase_b; echo "rc=$?"'
for label, env, want_rc, want_txt in [
    ("flag unset: nothing needed", {}, 0, ""),
    ("flag 0: nothing needed", {"WFP_CUSTOM_DOMAIN": "0"}, 0, ""),
    ("flag 1, no subdomain: exit 2 naming WFP_SUBDOMAIN (D1)", {"WFP_CUSTOM_DOMAIN": "1", "WFP_ZONE_ID": Z}, 2, "needs WFP_SUBDOMAIN"),
    ("flag 1, blank subdomain: exit 2", {"WFP_CUSTOM_DOMAIN": "1", "WFP_ZONE_ID": Z, "WFP_SUBDOMAIN": " "}, 2, "WFP_SUBDOMAIN is not"),
    ("flag 1, no zone: exit 2 naming WFP_ZONE_ID (D1)", {"WFP_CUSTOM_DOMAIN": "1", "WFP_SUBDOMAIN": "sites.example.com"}, 2, "needs WFP_ZONE_ID"),
    ("flag 1, a bad zone: exit 2", {"WFP_CUSTOM_DOMAIN": "1", "WFP_SUBDOMAIN": "sites.example.com", "WFP_ZONE_ID": Z[:31]}, 2, "WFP_ZONE_ID is not a zone id"),
    ("flag 1, a valid pair passes", {"WFP_CUSTOM_DOMAIN": "1", "WFP_SUBDOMAIN": "sites.example.com", "WFP_ZONE_ID": Z}, 0, ""),
] + [
    ("flag 1, subdomain [%s]: exit 2 (D2)" % bad, {"WFP_CUSTOM_DOMAIN": "1", "WFP_ZONE_ID": Z, "WFP_SUBDOMAIN": bad}, 2, "WFP_SUBDOMAIN is not")
    for bad in ("https://sites.example.com", "sites.example.com/x", "sites.example.com.", ".sites.example.com", "sites example.com", "Sites.Example.com", "localhost", "-a.example.com", "a..example.com")
]:
    rc, out, err = bash(NP, env, [LIB])
    ok(label, "rc=%d" % want_rc in out and want_txt in err, out + err)

# ---- 6. B2 reference.env, in a CHILD process
print("== 6. reference.env (B2)")
rc, out, err = bash('. "$0"; bash -c \'printf "%s|%s|%s|%s|%s" "$ACCOUNT_ID" "$WFP_ZONE_ID" "$WFP_SUBDOMAIN" "$WFP_SAAS_ZONE_ID" "$WFP_SAAS_FALLBACK"\'', {}, [REFENV])
parts = out.split("|")
ok("reference.env: all five values reach a child process", rc == 0 and len(parts) == 5 and all(parts), out + err)
REF_ACCOUNT, REF_ZONE, REF_SUB, REF_SAAS, REF_FALLBACK = parts if len(parts) == 5 else ("",) * 5
ok("reference.env: the SaaS pair passes saas_inputs up in the child", bash('. "$0"; . "%s"; saas_inputs up && bash -c \'printf "%%s %%s" "$TF_VAR_saas_zone_id" "$TF_VAR_saas_fallback_hostname"\'' % LIB, {}, [REFENV])[1] == REF_SAAS + " " + REF_FALLBACK)
rc, out, err = bash('. "$0"; . "%s"; need_phase_b; echo rc=$?' % LIB, {"WFP_CUSTOM_DOMAIN": "1"}, [REFENV])
ok("reference.env: phase B passes need_phase_b", "rc=0" in out, out + err)

# ---- 3. real terraform on a crafted state
print("== 3. terraform on a crafted state")
TF = shutil.which("terraform")
T = tempfile.mkdtemp(prefix="saas-zone-test.")


class Stub(http.server.BaseHTTPRequestHandler):
    """Every request. The provider's ruleset dry run PUTs here (CLOUDFLARE_BASE_URL); a 405 is a warning, not a plan error."""
    log = []
    mode = "api"

    def _any(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        Stub.log.append(self.command + " " + self.path)
        if self.path.endswith("/workers/subdomain"):
            code, body = 200, {"success": True, "errors": [], "messages": [], "result": {"subdomain": "sub"}}
        elif self.path.endswith("/workers/scripts/wp-dispatch"):  # #1976: down.sh reads the dispatcher; absent is 404
            code, body = 404, {"success": False, "errors": [{"code": 10007, "message": "not found"}], "messages": [], "result": None}
        else:
            code, body = 405, {"success": False, "errors": [{"code": 10405, "message": "stub"}], "messages": [], "result": None}
        b = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    do_GET = do_PUT = do_POST = do_DELETE = do_PATCH = _any

    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stub)
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = "http://127.0.0.1:%d" % srv.server_address[1]
TFENV = {"CLOUDFLARE_API_TOKEN": "0" * 40, "CLOUDFLARE_BASE_URL": BASE + "/client/v4", "TF_IN_AUTOMATION": "1",
         "TF_PLUGIN_CACHE_DIR": os.path.join(T, "plugcache"), "TF_CLI_ARGS_init": "-backend=false",
         # #2071: terraform's registry timeout and retries, so a slow registry does not fail the init (ci.yml sets them for the job).
         "TF_REGISTRY_CLIENT_TIMEOUT": os.environ.get("TF_REGISTRY_CLIENT_TIMEOUT", "60"), "TF_REGISTRY_DISCOVERY_RETRY": os.environ.get("TF_REGISTRY_DISCOVERY_RETRY", "6"), "TF_PROVIDER_DOWNLOAD_RETRY": os.environ.get("TF_PROVIDER_DOWNLOAD_RETRY", "6")}
os.makedirs(TFENV["TF_PLUGIN_CACHE_DIR"], exist_ok=True)


def tf_dir(name, mutate=None):
    d = os.path.join(T, name)
    shutil.copytree(TFSRC, d, ignore=shutil.ignore_patterns(".terraform", "*.tfstate*", "backend_override.tf", ".terraform.lock.hcl"))
    if mutate:
        mutate(d)
    return d


def tf_init(d, name):
    p = init_ok(ok, name, lambda: subprocess.run([TF, "init", "-input=false", "-no-color"], cwd=d, env=dict(BASE_ENV, **TFENV), capture_output=True, text=True, timeout=INIT_TIMEOUT_S))
    return p.returncode == 0, p.stdout + p.stderr


SCHEMA = {}


def write_state(d, zone=None, fallback=None, saas=True, account="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"):
    """A state like the reference's: the namespace and the site map, and (saas) the five SaaS resources at the
    UN-INDEXED addresses a state made before the count holds. Every schema attribute is present (null unless set)."""
    if not SCHEMA:
        p = subprocess.run([TF, "providers", "schema", "-json"], cwd=d, env=dict(BASE_ENV, **TFENV), capture_output=True, text=True)
        SCHEMA.update(json.loads(p.stdout)["provider_schemas"]["registry.terraform.io/cloudflare/cloudflare"]["resource_schemas"])

    def res(t, n, attrs):
        a = {k: None for k in SCHEMA[t]["block"]["attributes"]}
        a.update(attrs)
        return {"mode": "managed", "type": t, "name": n, "provider": 'provider["registry.terraform.io/cloudflare/cloudflare"]',
                "instances": [{"schema_version": SCHEMA[t]["version"], "attributes": a, "sensitive_attributes": []}]}
    rs = [res("cloudflare_workers_for_platforms_dispatch_namespace", "wfp", {"id": "wp-wfp", "account_id": account, "name": "wp-wfp", "namespace_name": "wp-wfp"}),
          res("cloudflare_workers_kv_namespace", "sites", {"id": "kv-fake-1", "account_id": account, "title": "wp-wfp-sites"})]
    if saas:
        rs += [res("cloudflare_workers_route", "saas_dispatch", {"id": "route-fake", "zone_id": zone, "pattern": "*/*", "script": "wp-dispatch"}),
               res("cloudflare_dns_record", "saas_fallback", {"id": "rec-fake", "zone_id": zone, "name": fallback, "type": "AAAA", "content": "100::", "proxied": True, "ttl": 1}),
               res("cloudflare_ruleset", "waf_managed", {"id": "rs-m-fake", "zone_id": zone, "name": "WFP SaaS home managed WAF", "kind": "zone", "phase": "http_request_firewall_managed"}),
               res("cloudflare_ruleset", "waf_custom", {"id": "rs-c-fake", "zone_id": zone, "name": "WFP SaaS home custom WAF", "kind": "zone", "phase": "http_request_firewall_custom"}),
               res("cloudflare_ruleset", "waf_ratelimit", {"id": "rs-l-fake", "zone_id": zone, "name": "WFP SaaS home rate limits", "kind": "zone", "phase": "http_ratelimit"})]
    st = {"version": 4, "terraform_version": "1.17.1", "serial": 1, "lineage": "00000000-0000-0000-0000-000000001889", "outputs": {}, "resources": rs}
    with open(os.path.join(d, "terraform.tfstate"), "w") as f:
        json.dump(st, f)


def plan_json(d, env, extra=()):
    """plan -refresh=false to a file, then show -json: (rc, [resource_changes], text)."""
    e = dict(BASE_ENV, **TFENV)
    e.update(env)
    p = subprocess.run([TF, "plan", "-refresh=false", "-input=false", "-no-color", "-out=p.tfplan"] + list(extra), cwd=d, env=e, capture_output=True, text=True)
    if p.returncode != 0:
        return p.returncode, None, p.stdout + p.stderr
    s = subprocess.run([TF, "show", "-json", "p.tfplan"], cwd=d, env=e, capture_output=True, text=True)
    return 0, json.loads(s.stdout)["resource_changes"], p.stdout


OLD = ["cloudflare_workers_route.saas_dispatch", "cloudflare_dns_record.saas_fallback", "cloudflare_ruleset.waf_managed",
       "cloudflare_ruleset.waf_custom", "cloudflare_ruleset.waf_ratelimit"]

if TF is None and not IN_CI:
    print("SKIP section 3 LOUDLY: terraform is not on PATH (CI installs it and treats a missing one as a failure); run it locally before a push")
elif TF is None:
    ok("terraform is on PATH under CI (section 3 needs it)", False)
else:
    d0 = tf_dir("main")
    good, log = tf_init(d0, "terraform init of the shared root (the provider downloads here; CI must reach it)")
    if good:
        write_state(d0, REF_SAAS, REF_FALLBACK, True, REF_ACCOUNT)
        # B3: the reference state (zone and hostname of reference.env, taken through the real saas_inputs) plans with
        # no create and no delete and five previous_address.
        env_sh = '. "%s"; . "%s"; need_account; saas_inputs up || exit 2; env | grep "^TF_VAR_"' % (REFENV, LIB)
        rc, out, err = bash(env_sh)
        tfv = dict(l.split("=", 1) for l in out.splitlines() if l.startswith("TF_VAR_"))
        tfv["TF_VAR_saas_zone_plan"] = "pro"  # #1899: up.sh sets it from the zone's plan; the reference state holds all three rulesets
        ok("the reference env gives the three TF_VARs (account, zone, fallback)", rc == 0 and set(tfv) >= {"TF_VAR_account_id", "TF_VAR_saas_zone_id", "TF_VAR_saas_fallback_hostname"}, out + err)
        rc, ch, txt = plan_json(d0, tfv)
        ok("B3: the reference state plans (rc 0)", rc == 0 and ch is not None, txt)
        if ch is not None:
            acts = {c["address"]: c["change"]["actions"] for c in ch}
            # #1975: the one create is the zone fallback origin, new in this stack and absent from an older state
            FO = "cloudflare_custom_hostname_fallback_origin.saas[0]"
            bad = {a: x for a, x in acts.items() if ("create" in x and a != FO) or "delete" in x}
            ok("B3: no create (but the new fallback origin, #1975) and no delete anywhere in the reference plan", not bad and acts.get(FO) == ["create"], (bad, acts.get(FO)))
            prev = sorted((c["previous_address"], c["address"]) for c in ch if c.get("previous_address"))
            ok("B3: exactly five previous_address, each moved to [0]", prev == sorted((o, o + "[0]") for o in OLD), prev)
            ok("B3: the five are the ones the state holds (the plan sees all seven, and the new origin)", len(acts) == 8, sorted(acts))

        # B3 control: the instrument CAN see a create and a delete. A live ruleset whose name drifts from the state is
        # replaced (delete, create), and the same check reads it. (Removing a moved block is NOT red: Terraform
        # implies the move from a plain address to [0] when count is added, and still reports previous_address;
        # the explicit blocks state the contract and survive a change in that behaviour.)
        def rename_custom(d):
            p = os.path.join(d, "waf.tf")
            s = open(p).read()
            s2 = s.replace('name    = "WFP SaaS home custom WAF"', 'name    = "WFP SaaS home custom WAF drifted"')
            assert s2 != s
            open(p, "w").write(s2)
        dm = tf_dir("drift", rename_custom)
        good2, log2 = tf_init(dm, "terraform init of the drifted-ruleset copy")
        write_state(dm, REF_SAAS, REF_FALLBACK, True, REF_ACCOUNT)
        rc, ch2, txt = plan_json(dm, tfv) if good2 else (1, None, log2)
        bad2 = sorted(c["address"] + str(c["change"]["actions"]) for c in (ch2 or []) if ("create" in c["change"]["actions"] and c["address"] != FO) or "delete" in c["change"]["actions"])
        ok("B3 control: a drifted ruleset name makes the same check see a delete and a create", len(bad2) == 1 and "waf_custom[0]" in bad2[0], bad2 or txt)

        # A2 at the Terraform level: the 32-hex gate and the validations (lib.sh keeps blank out before it gets here).
        write_state(d0, saas=False, account="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        base = {"TF_VAR_account_id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}

        def tfplan(extra):
            e = dict(base); e.update(extra)
            return plan_json(d0, e)
        rc, ch, txt = tfplan({})
        names = sorted(c["address"] for c in ch) if ch is not None else []
        ok("A2: no input: the plan holds no SaaS-zone resource and no change", rc == 0 and not [n for n in names if "saas" in n or "waf" in n] and all(c["change"]["actions"] == ["no-op"] for c in ch), txt)
        rc, ch, txt = tfplan({"TF_VAR_saas_zone_id": ""})
        ok("A2: an empty zone is OFF at the Terraform level", rc == 0 and ch is not None and not [c for c in ch if "saas" in c["address"] or "waf" in c["address"]], txt)
        for bad in (" ", Z[:31], Z.upper(), Z + "0"):
            rc, ch, txt = tfplan({"TF_VAR_saas_zone_id": bad, "TF_VAR_saas_fallback_hostname": F})
            ok("A2: Terraform itself refuses a zone of [%s]" % bad, rc != 0 and "saas_zone_id" in txt, txt)
        rc, ch, txt = tfplan({"TF_VAR_saas_zone_id": Z})
        ok("A4: a zone with no fallback hostname is refused by Terraform too (precondition)", rc != 0 and "saas_fallback_hostname" in txt, txt)
        rc, ch, txt = tfplan({"TF_VAR_saas_fallback_hostname": "Bad Host"})
        ok("A2: a bad fallback hostname is refused by Terraform", rc != 0 and "saas_fallback_hostname" in txt, txt)
        rc, ch, txt = tfplan({"TF_VAR_saas_zone_id": Z, "TF_VAR_saas_fallback_hostname": F, "TF_VAR_saas_zone_plan": "pro"})
        adds = sorted(c["address"] for c in (ch or []) if c["change"]["actions"] == ["create"])
        ok("A2: a valid pair on a state without them creates the five at [0], and the zone fallback origin (#1975)", rc == 0 and adds == sorted([o + "[0]" for o in OLD] + ["cloudflare_custom_hostname_fallback_origin.saas[0]"]), adds or txt)

        # E2: a destroy of a stack with no SaaS resources validates with both inputs unset.
        rc, ch, txt = plan_json(d0, base, ["-destroy"])
        ok("E2: terraform plan -destroy with both inputs unset validates on a state with no SaaS resources", rc == 0 and ch is not None and all(c["change"]["actions"] == ["delete"] for c in ch) and len(ch) == 2, txt)

        # B1: shared_apply (lib.sh) with a terraform shim that logs each subcommand and never applies for real.
        bin_dir = os.path.join(T, "bin"); os.makedirs(bin_dir, exist_ok=True)
        calls = os.path.join(T, "tf-calls.log")
        with open(os.path.join(bin_dir, "terraform"), "w") as f:
            f.write('#!/bin/bash\necho "$1" >> "%s"\ncase "$1" in\n  apply) if [ -s "${@: -1}" ]; then echo "apply-plan-file-exists" >> "%s"; fi; exit 0 ;;\n  plan) shift; exec "%s" plan -refresh=false "$@" ;;\n  *) exec "%s" "$@" ;;\nesac\n' % (calls, calls, TF, TF))
        os.chmod(os.path.join(bin_dir, "terraform"), 0o755)
        # a python3 shim for the MUTATION only: it turns shared_plan.py guard into a pass (the guard removed).
        mut_dir = os.path.join(T, "mut"); os.makedirs(mut_dir, exist_ok=True)
        real_py = shutil.which("python3")
        with open(os.path.join(mut_dir, "python3"), "w") as f:
            f.write('#!/bin/bash\ncase "$*" in *shared_plan.py\\ guard*) exit 0 ;; esac\nexec "%s" "$@"\n' % real_py)
        os.chmod(os.path.join(mut_dir, "python3"), 0o755)
        SA = '. "%s"; tfr() { local r=$1; shift; (cd "%s" && terraform "$@"); }; shared_apply wp-wfp; echo "rc=$?"'

        def shared_apply(d, env, guard_removed=False):
            open(calls, "w").close()
            e = {"PATH": bin_dir + ":" + (mut_dir + ":" if guard_removed else "") + BASE_ENV["PATH"], "TF_VAR_account_id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
            e.update(TFENV); e.update(env)
            rc, out, err = bash(SA % (LIB, d), e)
            c = open(calls).read().split()
            return int(re.search(r"rc=(\d+)", out).group(1)), c.count("apply"), "apply-plan-file-exists" in c, out + err

        write_state(d0, REF_SAAS, REF_FALLBACK, True, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        rc, applies, planfile, txt = shared_apply(d0, {})
        listed = [a for a in OLD if a + "[0]" in txt]
        ok("B1: SaaS resources in the state and the input unset: exit 2, zero applies, all five addresses listed", rc == 2 and applies == 0 and len(listed) == 5 and "never deletes" in txt, (rc, applies, txt))
        rc, applies, planfile, txt = shared_apply(d0, {}, guard_removed=True)
        ok("B1 control: with the guard removed the same run APPLIES (so the check above can go red)", rc == 0 and applies == 1, (rc, applies, txt))
        # #1911 replace arm: a REAL plan of a drifted ruleset name holds actions ["delete","create"]. The guard refuses it
        # through shared_apply, and the shim sees zero applies. (The B1 row above is a plain delete; this is the replace.)
        if good2:
            rc, applies, planfile, txt = shared_apply(dm, tfv)
            ok("#1911 replace arm: a real plan with a [delete, create] refuses (exit 2), names the ruleset, ZERO applies",
               rc == 2 and applies == 0 and "waf_custom[0]" in txt and "never deletes" in txt, (rc, applies, txt))
            rc, applies, planfile, txt = shared_apply(dm, tfv, guard_removed=True)
            ok("#1911 replace arm control: with the guard removed the same drifted run APPLIES (the zero above can go red)", rc == 0 and applies == 1, (rc, applies, txt))
        rc, applies, planfile, txt = shared_apply(d0, {"TF_VAR_saas_zone_id": REF_SAAS, "TF_VAR_saas_fallback_hostname": REF_FALLBACK, "TF_VAR_saas_zone_plan": "pro"})
        ok("B1: the same state with the inputs set applies, once, THE PLAN FILE", rc == 0 and applies == 1 and planfile, (rc, applies, planfile, txt))
        write_state(d0, saas=False, account="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        rc, applies, planfile, txt = shared_apply(d0, {})
        ok("B1: a state with no SaaS resources and no input (a stranger) applies", rc == 0 and applies == 1 and planfile, (rc, applies, txt))
shutil.rmtree(T, ignore_errors=True)
T = None

# ---- 3b. #1911: shared_apply and shared_plan.py guard on CRAFTED plan JSON. A shim terraform serves the plan JSON
# (no terraform binary needed); every call is logged. Each row asserts the exit code AND zero `apply` calls.
print("== 3b. #1911: guard arms through shared_apply, zero applies")
T3 = tempfile.mkdtemp(prefix="saas-zone-test3.")
bin3 = os.path.join(T3, "bin"); os.makedirs(bin3)
calls3 = os.path.join(T3, "tf-calls.log")
pj = os.path.join(T3, "plan.json")
with open(os.path.join(bin3, "terraform"), "w") as f:
    f.write('''#!/bin/bash
echo "$1" >> "@CALLS@"
case "$1" in
  plan) for a in "$@"; do case "$a" in -out=*) : > "${a#-out=}" ;; esac; done; exit 0 ;;
  show) cat "@PJ@"; exit 0 ;;
  apply) exit 0 ;;
  *) exit 0 ;;
esac
'''.replace("@CALLS@", calls3).replace("@PJ@", pj))
os.chmod(os.path.join(bin3, "terraform"), 0o755)
SA3 = '. "%s"; tfr() { local r=$1; shift; terraform "$@"; }; shared_apply wp-wfp; echo "rc=$?"'


def crafted(raw):
    """Serve RAW as `terraform show -json` and run shared_apply: (rc, applies, text)."""
    open(calls3, "w").close()
    with open(pj, "w") as f:
        f.write(raw)
    rc, out, err = bash(SA3 % LIB, {"PATH": bin3 + ":" + BASE_ENV["PATH"]})
    return int(re.search(r"rc=(\d+)", out).group(1)), open(calls3).read().split().count("apply"), out + err


def rc_chg(addr, actions):
    return {"address": addr, "change": {"actions": actions}}


for label, raw, want_rc, want_txt in [
    ("a plan file that is not JSON (unreadable): exit 1, never a pass", "this is not json {", 1, "could not be read"),
    ("an empty plan file: exit 1", "", 1, "could not be read"),
    ("plan JSON without resource_changes: exit 1, never a pass", json.dumps({"format_version": "1.2"}), 1, "could not be read"),
    ("plan JSON with resource_changes null: exit 2 (explicit refusal)", json.dumps({"resource_changes": None}), 2, "no resource_changes list"),
    ("plan JSON with resource_changes an object: exit 2", json.dumps({"resource_changes": {}}), 2, "no resource_changes list"),
    ("a resource change whose change is null: exit 2 naming it", json.dumps({"resource_changes": [rc_chg("a.b", ["no-op"]), {"address": "x.y", "change": None}]}), 2, "x.y"),
    ("a resource change with no actions list: exit 2", json.dumps({"resource_changes": [{"address": "x.z", "change": {}}]}), 2, "x.z"),
    ("a resource change that is not an object: exit 2", json.dumps({"resource_changes": ["x"]}), 2, "no readable actions"),
    ("a plain delete: exit 2 naming it", json.dumps({"resource_changes": [rc_chg("a.keep", ["no-op"]), rc_chg("a.gone", ["delete"])]}), 2, "a.gone"),
    ("a replace [delete, create]: exit 2 naming it", json.dumps({"resource_changes": [rc_chg("a.repl", ["delete", "create"])]}), 2, "a.repl"),
    ("a replace [create, delete]: exit 2 naming it", json.dumps({"resource_changes": [rc_chg("a.repl2", ["create", "delete"])]}), 2, "a.repl2"),
]:
    rc, applies, txt = crafted(raw)
    ok("#1911 " + label + ", ZERO applies", rc == want_rc and applies == 0 and want_txt in txt, (rc, applies, txt))
# Allow list (ernst, review of #1921): only no-op, create, read and update pass. Everything else is exit 2 and named.
for label, acts in [("an empty actions list", []), ("DELETE in capitals", ["DELETE"]), ("a null action", [None]), ("a nested list [[delete]]", [["delete"]]),
                    ("an object action", [{"delete": True}]), ("the word destroy", ["destroy"]), ("the word forget", ["forget"]),
                    ("an unknown word", ["frobnicate"]), ("a string, not a list", "delete"), ("a number action", [1]),
                    ("an allowed word beside delete", ["update", "delete"]), ("a padded word", [" create"]), ("an allowed word in capitals", ["CREATE"])]:
    rc, applies, txt = crafted(json.dumps({"resource_changes": [rc_chg("a.ok", ["no-op"]), rc_chg("a.bad", acts)]}))
    ok("#1911 allow list: %s: exit 2, a.bad named, ZERO applies" % label, rc == 2 and applies == 0 and "a.bad" in txt and "Traceback" not in txt, (rc, applies, txt))
for label, c in [("a delete with no address", {"change": {"actions": ["delete"]}}), ("a delete with a null address", {"address": None, "change": {"actions": ["delete"]}}),
                 ("a delete with a number address", {"address": 5, "change": {"actions": ["delete"]}}), ("a delete with a list address", {"address": ["x"], "change": {"actions": ["delete"]}}),
                 ("a delete with an object address", {"address": {"a": 1}, "change": {"actions": ["delete", "create"]}}), ("a delete with an empty address", {"address": "", "change": {"actions": ["delete"]}}),
                 ("a harmless change with no address", {"change": {"actions": ["no-op"]}}), ("a harmless change with a number address", {"address": 7, "change": {"actions": ["update"]}})]:
    rc, applies, txt = crafted(json.dumps({"resource_changes": [rc_chg("a.ok", ["no-op"]), c]}))
    ok("#1911 address: %s: exit 2 with a message, no traceback, ZERO applies" % label, rc == 2 and applies == 0 and "Traceback" not in txt and "REFUSED" in txt, (rc, applies, txt))
for label, raw in [
    ("control: a no-op plan applies once (the zero above can go red)", json.dumps({"resource_changes": [rc_chg("a.b", ["no-op"])]})),
    ("control: read applies once", json.dumps({"resource_changes": [rc_chg("a.r", ["read"])]})),
    ("control: create and update only applies once", json.dumps({"resource_changes": [rc_chg("a.c", ["create"]), rc_chg("a.u", ["update"])]})),
    ("control: an empty resource_changes list applies once", json.dumps({"resource_changes": []})),
]:
    rc, applies, txt = crafted(raw)
    ok("#1911 " + label, rc == 0 and applies == 1, (rc, applies, txt))
rc = subprocess.run([sys.executable, "-I", os.path.join(WFP, "shared_plan.py"), "guard", os.path.join(T3, "no-such-file.json")], capture_output=True, text=True)
ok("#1911 guard on a path that does not exist (OSError): exit 1", rc.returncode == 1 and "could not be read" in rc.stderr, (rc.returncode, rc.stderr))
shutil.rmtree(T3, ignore_errors=True)

# ---- 4. D1, 5. D4 with stand-ins
print("== 4. D1: refused before any request or terraform call")
srv2 = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stub)
threading.Thread(target=srv2.serve_forever, daemon=True).start()
API = "http://127.0.0.1:%d" % srv2.server_address[1]
T2 = tempfile.mkdtemp(prefix="saas-zone-test2.")
bin2 = os.path.join(T2, "bin"); os.makedirs(bin2)
calls2 = os.path.join(T2, "tf.log")
with open(os.path.join(bin2, "terraform"), "w") as f:
    f.write('''#!/bin/sh
printf '%s\\n' "$*" >> "@CALLS@"
case "$*" in
  init*) exit 0 ;;
  "show -json") printf '{"format_version":"1.0","values":{"root_module":{"resources":[{"mode":"managed","address":"cloudflare_workers_kv_namespace.sites","values":{}}]}}}' ;;
  "output -raw kv_namespace_id") printf kv1 ;;
  "output -json") echo '{"kv_namespace_id":{"value":"kv1"}}' ;;
  "output -raw hostname") printf recorded.example.org ;;
  "output -raw data_hold") printf 'Error: Output "data_hold" not found\\n' >&2; exit 1 ;;
  "workspace select"*|"workspace list") exit 0 ;;
  "state list") printf 'cloudflare_workers_custom_domain.site[0]\\n' ;;
  "state show -no-color cloudflare_workers_custom_domain.site[0]") printf '    zone_id = "@Z@"\\n' ;;
  *) exit 1 ;;
esac
'''.replace("@CALLS@", calls2).replace("@Z@", Z))
os.chmod(os.path.join(bin2, "terraform"), 0o755)
# #2671: the scripts run from a MIRROR of deploy/ whose deploy/wr, wrangler and npx are a stub (wr_stub.py), never from the real tree.
_spec = importlib.util.spec_from_file_location("wr_stub", os.path.join(HERE, "wr_stub.py"))
wr_stub = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(wr_stub)
MIRROR = wr_stub.make_mirror(T2)
CMDS = {
    "up.sh": ["bash", os.path.join(WFP, "up.sh")],
    "site add": ["bash", os.path.join(WFP, "site"), "add", "one"],
    "site.sh up": ["bash", os.path.join(WFP, "site.sh"), "up", "one"],
}


def run_cmd(cmd, env, kill_on=None, timeout=25):
    open(calls2, "w").close()
    del Stub.log[:]
    cmd = [MIRROR["wfp"] + a[len(WFP):] if a.startswith(WFP + os.sep) else a for a in cmd]
    e = {"PATH": MIRROR["bin"] + ":" + bin2 + ":" + BASE_ENV["PATH"], "HOME": BASE_ENV["HOME"], "TMPDIR": BASE_ENV["TMPDIR"], "WFP_API": API, "WFP_STATE": "local",
         "CLOUDFLARE_API_TOKEN": "t", "ACCOUNT_ID": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "BUILD": "0", "GONE_WAIT_S": "1",
         "PF_TF_PLUGIN_CACHE": "off"}
    e.update(MIRROR["env"])
    e.update(env)
    wr_stub.require_only_stub(MIRROR, e)  # red, before anything starts, when a real Wrangler could run
    marker = kill_on.encode() if kill_on else None
    deadline = time.monotonic() + timeout
    output = bytearray()
    with subprocess.Popen(cmd, env=e, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          cwd=MIRROR["wfp"], start_new_session=True) as p:
        try:
            while (remaining := deadline - time.monotonic()) > 0:
                ready, _, _ = select.select([p.stdout], [], [], remaining)
                if not ready:
                    break
                # Read the same pipe select watches. readline() can hold later lines
                # in Python's buffer while select waits for more bytes from the child.
                chunk = os.read(p.stdout.fileno(), 4096)
                if not chunk:
                    p.wait(timeout=max(0, deadline - time.monotonic()))
                    break
                output.extend(chunk)
                if marker and marker in output:
                    break
        except subprocess.TimeoutExpired:
            pass
        finally:
            # #2671: the whole process group, whether or not the script is still running; what it started must not outlive the run
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    out = output.decode(errors="replace")
    return p.returncode, out, len(Stub.log), len(open(calls2).read().split("\n")) - 1


# One write can put the marker in Python's buffer even after the pipe stops
# being readable. Keep the child alive after the write to exercise that case.
_, out, _, _ = run_cmd(
    [sys.executable, "-c", "import os, time; os.write(1, b'sites: none\\n\\nprobe wp-probe\\n'); time.sleep(5)"],
    {}, kill_on="probe wp-probe", timeout=2,
)
ok("#2524: a marker in a burst of child output is read before the deadline", "probe wp-probe" in out, out)

B = {"WFP_CUSTOM_DOMAIN": "1"}
for name, cmd in CMDS.items():
    for label, extra, want in [("no WFP_SUBDOMAIN", {"WFP_ZONE_ID": Z}, "needs WFP_SUBDOMAIN"), ("no WFP_ZONE_ID", {"WFP_SUBDOMAIN": "sites.example.com"}, "needs WFP_ZONE_ID"),
                               ("a bad WFP_SUBDOMAIN", {"WFP_SUBDOMAIN": "https://x.example.com", "WFP_ZONE_ID": Z}, "WFP_SUBDOMAIN is not")]:
        env = dict(B); env.update(extra)
        rc, out, reqs, tfc = run_cmd(cmd, env)
        ok("D1 %s with %s: exit 2, naming it, API requests %d, terraform calls %d" % (name, label, reqs, tfc), rc == 2 and want in out and reqs == 0 and tfc == 0, out)
# the control: the same counters DO see a terraform call when the values are valid (site add reaches shared init)
rc, out, reqs, tfc = run_cmd(CMDS["site add"], dict(B, WFP_SUBDOMAIN="sites.example.com", WFP_ZONE_ID=Z))
ok("D1 control: with valid values site add passes the check and the counter sees a terraform call (%d)" % tfc, "needs WFP_SUB" not in out and tfc >= 1, out)
# the kind a preflight
KA = '. "$0"; ADOPT_HD_ID=%s MYSQL_HOST=h.example MYSQL_DATABASE=shop MYSQL_USER=u PLACEMENT=aws:us-east-1 ALLOW_KIND_A_CUSTOM_DOMAIN=1 WFP_CUSTOM_DOMAIN=1 %s a_inputs_check; echo "rc=$?"'
rc, out, err = bash(KA % ("0" * 32, "WFP_ZONE_ID=" + Z), {"ACCOUNT_ID": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, [LIB])
ok("D1 kind a preflight (kind-a.sh a_inputs_check), phase B with no WFP_SUBDOMAIN: exit 2 naming it", "rc=2" in out and "needs WFP_SUBDOMAIN" in err, out + err)
rc, out, err = bash(KA % ("0" * 32, "WFP_ZONE_ID=" + Z + " WFP_SUBDOMAIN=sites.example.com"), {"ACCOUNT_ID": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, [LIB])
ok("D1 kind a preflight control: with both values the preflight passes", "rc=0" in out, out + err)
# up.sh also checks the SaaS pair before any request or terraform call (A4)
rc, out, reqs, tfc = run_cmd(CMDS["up.sh"], {"WFP_SAAS_ZONE_ID": Z})
ok("A4 up.sh with a zone and no fallback: exit 2 naming WFP_SAAS_FALLBACK, API requests %d, terraform calls %d" % (reqs, tfc), rc == 2 and "WFP_SAAS_FALLBACK" in out and reqs == 0 and tfc == 0, out)
rc, out, reqs, tfc = run_cmd(CMDS["up.sh"], {"WFP_SAAS_ZONE_ID": Z[:31], "WFP_SAAS_FALLBACK": F})
ok("A2 up.sh with a 31 hex zone: exit 2 naming WFP_SAAS_ZONE_ID, API requests %d, terraform calls %d" % (reqs, tfc), rc == 2 and "WFP_SAAS_ZONE_ID is not" in out and reqs == 0 and tfc == 0, out)
rc, out, reqs, tfc = run_cmd(CMDS["up.sh"], {"ACCOUNT_ID": ""})
ok("up.sh with no ACCOUNT_ID: exit 2 naming it", rc == 2 and "ACCOUNT_ID" in out and reqs == 0 and tfc == 0, out)

print("== 5. D4 and E2: a teardown needs neither value")
rc, out, reqs, tfc = run_cmd(["bash", os.path.join(WFP, "site.sh"), "down", "one"], {"WFP_CUSTOM_DOMAIN": "1"}, kill_on="detach the Custom Domain")
ok("D4 site.sh down, phase B, WFP_SUBDOMAIN and WFP_ZONE_ID unset: it is not refused and reaches the RECORDED hostname", "needs WFP_SUB" not in out and "detach the Custom Domain recorded.example.org first" in out, out)
rc, out, reqs, tfc = run_cmd(["bash", os.path.join(WFP, "down.sh")], {"SITES": ""}, kill_on="probe wp-probe")
ok("E2 down.sh with both SaaS inputs unset passes validation and reaches the shared stack", "WFP_SAAS" not in out and "sites: none" in out and "probe wp-probe" in out, out)
rc, out, reqs, tfc = run_cmd(["bash", os.path.join(WFP, "down.sh")], {"SITES": "", "WFP_SAAS_ZONE_ID": Z}, kill_on="probe wp-probe")
ok("E2 down.sh with a zone and no fallback passes validation (a destroy needs only the state; the pair rule is up's, A4)", "WFP_SAAS_FALLBACK" not in out and "probe wp-probe" in out, out)
rc, out, reqs, tfc = run_cmd(["bash", os.path.join(WFP, "down.sh")], {"SITES": "", "WFP_SAAS_ZONE_ID": Z[:31]})
ok("E2 control: down.sh with a malformed zone is still exit 2 before any terraform call", rc == 2 and "WFP_SAAS_ZONE_ID is not" in out and tfc == 0, out)
shutil.rmtree(T2, ignore_errors=True)

print("all passed" if fails == 0 else "%d failed" % fails)
sys.exit(1 if fails else 0)
