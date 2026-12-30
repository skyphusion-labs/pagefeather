#!/usr/bin/env python3
"""#1908: down.sh must not destroy the SaaS home with no confirmation. Offline: a terraform shim serves CRAFTED state JSON
(`terraform show -json`), logs every call, and a stub API counts every request. No terraform binary, no account, no secrets.

  python3 -I deploy/wfp/tests/down-guard-test.py

Each refusal row asserts exit 2, every resource that would go named, and that NOTHING ran after the guard: the only
terraform calls are init and show, and the API saw zero requests (so no site removal, no Worker delete, no destroy).
Each pass row asserts down.sh got past the guard (it reaches the probe step). The mutants (guard removed; confirm read from
WFP_SAAS_ZONE_ID; an unreadable state that passes) go red here; see the PR for the run.
"""
import atexit
import http.server
import importlib.util
import json
import os
import shutil
import select
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid

# The site lock is written under HOME (#5089): two test runs must not share it. Set before any environment is built from it.
os.environ["HOME"] = tempfile.mkdtemp(prefix="pf-test-home.")
atexit.register(shutil.rmtree, os.environ["HOME"], True)

HERE = os.path.dirname(os.path.abspath(__file__))
WFP = os.path.normpath(os.path.join(HERE, ".."))
_spec = importlib.util.spec_from_file_location("wr_stub", os.path.join(HERE, "wr_stub.py"))
wr_stub = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(wr_stub)
BASE_PATH = os.environ.get("PATH", "/usr/bin:/bin")
Z1 = "0123456789abcdef0123456789abcdef"
Z2 = "fedcba9876543210fedcba9876543210"
ACC = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
fails = 0
hits = {}


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-700:] + ")") if detail else ""))
        fails += 1


class Stub(http.server.BaseHTTPRequestHandler):
    def _any(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        _, run_id, path = self.path.split("/", 2)
        case_hits = hits.get(run_id)
        if case_hits is not None:
            case_hits.append(self.command + " /" + path)
        if self.path.endswith("/workers/subdomain"):
            code, body = 200, b'{"success":true,"errors":[],"messages":[],"result":{"subdomain":"sub"}}'
        else:
            code, body = 404, b'{"success":false,"errors":[],"result":null}'
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = _any

    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stub)
threading.Thread(target=srv.serve_forever, daemon=True).start()
API = "http://127.0.0.1:%d" % srv.server_address[1]
T = tempfile.mkdtemp(prefix="down-guard-test.")
bindir = os.path.join(T, "bin"); os.makedirs(bindir)
# #2671: down.sh runs from a MIRROR of deploy/ in which deploy/wr, wrangler and npx are a stub, never from the real tree, so the
# `wrangler delete --name wp-probe --force` it starts right after its probe line is the stub and not an installed Wrangler.
MIRROR = wr_stub.make_mirror(T)
DOWN = os.path.join(MIRROR["wfp"], "down.sh")
calls = os.path.join(T, "tf.log")
statef = os.path.join(T, "state.json")
with open(os.path.join(bindir, "terraform"), "w") as f:
    f.write('''#!/bin/sh
printf '%s\\n' "$*" >> "@CALLS@"
case "$*" in
  init*) exit 0 ;;
  "show -json") if [ -n "$SHOW_FAIL" ]; then echo "Error: state is locked" >&2; exit 1; fi; cat "@STATE@" ;;
  "output -raw kv_namespace_id") printf kv1 ;;
  "output -raw hostname") printf recorded.example.org ;;
  "output -raw data_hold") printf 'Error: Output "data_hold" not found\\n' >&2; exit 1 ;;
  "state list") exit 0 ;; # #4921: an unreadable state list now stops site.sh down
  "workspace select"*|"workspace list") exit 0 ;;
  destroy*) exit 0 ;; # #1976: down.sh destroys the SaaS route first when the state holds it
  *) exit 1 ;;
esac
'''.replace("@CALLS@", calls).replace("@STATE@", statef))
os.chmod(os.path.join(bindir, "terraform"), 0o755)


def res(addr, zone=None, mode="managed"):
    v = {"zone_id": zone} if zone else {"account_id": ACC}
    return {"mode": mode, "address": addr, "values": v}


BASE = [res("cloudflare_workers_for_platforms_dispatch_namespace.wfp"), res("cloudflare_workers_kv_namespace.sites")]
SAAS1 = [res("cloudflare_workers_route.saas_dispatch[0]", Z1), res("cloudflare_dns_record.saas_fallback[0]", Z1),
         res("cloudflare_ruleset.waf_managed[0]", Z1), res("cloudflare_ruleset.waf_custom[0]", Z1), res("cloudflare_ruleset.waf_ratelimit[0]", Z1),
         res("cloudflare_custom_hostname_fallback_origin.saas[0]", Z1)] # #1975: the zone fallback origin is listed and confirmed like the rest


def state(resources, child=None):
    rm = {"resources": resources}
    if child:
        rm["child_modules"] = [{"address": "module.x", "resources": child}]
    return json.dumps({"format_version": "1.0", "values": {"root_module": rm}})


def run(raw, env=None, sites="one", show_fail=False, kill_on=None, timeout=25, command=None):
    """Run down.sh. Returns (rc, output, terraform calls, API hits). With kill_on it stops the run at that line."""
    with open(statef, "w") as f:
        f.write(raw)
    open(calls, "w").close()
    run_id = uuid.uuid4().hex
    case_hits = hits[run_id] = []
    e = {"PATH": MIRROR["bin"] + ":" + bindir + ":" + BASE_PATH, "HOME": os.environ.get("HOME", "/tmp"), "TMPDIR": os.environ.get("TMPDIR", "/tmp"), "WFP_API": f"{API}/{run_id}",
         "WFP_STATE": "local", "CLOUDFLARE_API_TOKEN": "t", "ACCOUNT_ID": ACC, "BUILD": "0", "GONE_WAIT_S": "1", "SITES": sites}
    e.update(MIRROR["env"])
    if show_fail:
        e["SHOW_FAIL"] = "1"
    e.update(env or {})
    wr_stub.require_only_stub(MIRROR, e)  # red, before anything starts, when a real Wrangler could run
    deadline = time.monotonic() + timeout
    output = bytearray()
    marker = kill_on.encode() if kill_on else None
    try:
        with subprocess.Popen(command or ["bash", DOWN], env=e,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              cwd=MIRROR["wfp"], start_new_session=True) as p:
            try:
                while (remaining := deadline - time.monotonic()) > 0:
                    ready, _, _ = select.select([p.stdout], [], [], remaining)
                    if not ready:
                        break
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
                # #2671: the whole process group goes, whether or not down.sh is still running: a child it started (the Wrangler
                # call, a terraform shim) outlives it otherwise, and then has the run's parent PID 1.
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
    finally:
        # A request already in a server thread belongs to this case alone.
        hits.pop(run_id)
    return p.returncode, output.decode(errors="replace"), open(calls).read().splitlines(), list(case_hits)


def refused(label, raw, env=None, show_fail=False, names=(), want=None):
    rc, out, tf, h = run(raw, env, show_fail=show_fail)
    only_guard = all(c.startswith("init") or c == "show -json" for c in tf)
    ok("%s: exit 2, nothing ran after the guard (terraform calls %s, API requests %d)" % (label, tf, len(h)),
       rc == 2 and only_guard and not h and all(n in out for n in names) and (want is None or want in out) and "Traceback" not in out, (rc, tf, h, out))


def passes(label, raw, env=None):
    rc, out, tf, h = run(raw, env, sites="", kill_on="probe wp-probe")
    ok(label + ": down.sh gets past the guard to the probe step", "probe wp-probe" in out and "REFUSED" not in out and "Traceback" not in out, (rc, out))


FIVE = [r["address"] for r in SAAS1]
late = os.path.join(T, "late-child")
command = [sys.executable, "-c", """
import os, pathlib, sys, time
if os.fork() == 0:
    time.sleep(0.5)
    pathlib.Path(sys.argv[1]).touch()
    sys.exit(0)
os.write(1, b'earlier output\\nprobe wp-probe\\n')
time.sleep(5)
""", late]
_, out, _, _ = run(state(BASE), kill_on="probe wp-probe", timeout=1, command=command)
time.sleep(0.6)
ok("#2561 marker in a burst stops the whole process group", "probe wp-probe" in out and not os.path.exists(late), out)
print("== #1908 saas_down_guard, on crafted states")
passes("state of only the namespace and the site map, no confirm", state(BASE))
passes("an empty state document (nothing in it)", json.dumps({"format_version": "1.0"}))
refused("SaaS resources, no confirm", state(BASE + SAAS1), names=FIVE, want="WFP_SAAS_DOWN=" + Z1)
refused("SaaS resources, confirm empty", state(BASE + SAAS1), {"WFP_SAAS_DOWN": ""}, names=FIVE)
refused("SaaS resources, confirm is another zone's id", state(BASE + SAAS1), {"WFP_SAAS_DOWN": Z2}, names=FIVE)
refused("SaaS resources, confirm is junk", state(BASE + SAAS1), {"WFP_SAAS_DOWN": "yes"}, names=FIVE)
refused("SaaS resources, the INPUT WFP_SAAS_ZONE_ID is set but the confirm is not (inputs are not the confirm)", state(BASE + SAAS1),
        {"WFP_SAAS_ZONE_ID": Z1, "WFP_SAAS_FALLBACK": "f.example.com"}, names=FIVE)
refused("SaaS resources, WFP_SAAS_ZONE_ID right but WFP_SAAS_DOWN wrong (the confirm is not compared to the input)", state(BASE + SAAS1),
        {"WFP_SAAS_ZONE_ID": Z1, "WFP_SAAS_DOWN": Z2}, names=FIVE)
passes("SaaS resources, WFP_SAAS_DOWN is the zone id in the state, no SaaS inputs set", state(BASE + SAAS1), {"WFP_SAAS_DOWN": Z1})
refused("SaaS resources in a child module, no confirm", state(BASE, child=SAAS1), names=FIVE)
# the allow list: a type nobody listed (here an Access app, account scoped) still needs the confirm; the confirm is the account id
ACCESS = [res("cloudflare_zero_trust_access_application.wp_admin[0]"), res("cloudflare_future_thing.x")]
refused("resources with no zone id (Access app, a type the guard has never heard of), no confirm", state(BASE + ACCESS),
        names=["cloudflare_zero_trust_access_application.wp_admin[0]", "cloudflare_future_thing.x"], want="WFP_SAAS_DOWN=" + ACC)
refused("resources with no zone id, a zone id as the confirm", state(BASE + ACCESS), {"WFP_SAAS_DOWN": Z1}, names=["cloudflare_future_thing.x"])
passes("resources with no zone id, WFP_SAAS_DOWN is the account id", state(BASE + ACCESS), {"WFP_SAAS_DOWN": ACC})
TWO = SAAS1 + [res("cloudflare_ruleset.other[0]", Z2)]
refused("two zones in the state, one named", state(BASE + TWO), {"WFP_SAAS_DOWN": Z1}, names=FIVE + ["cloudflare_ruleset.other[0]"], want=Z2)
passes("two zones in the state, both named", state(BASE + TWO), {"WFP_SAAS_DOWN": Z2 + "," + Z1})
passes("a data source in the state is not destroyed and needs no confirm", state(BASE + [res("data.cloudflare_zone.z", Z1, mode="data")]))
print("== unreadable state stops before any site is removed")
refused("terraform show fails", state(BASE), show_fail=True, want="could not be read")
refused("terraform show prints garbage", "not json {", want="could not be read")
refused("terraform show prints nothing", "", want="could not be read")
refused("terraform show prints JSON that is not a state document", json.dumps({"resources": []}), want="could not be read")
refused("the unreadable state is refused even with a confirm set", "not json {", {"WFP_SAAS_DOWN": Z1}, want="could not be read")
print("== an allow list, not a deny match; a malformed state is a message, never a traceback")
def raw_state(resources):
    return json.dumps({"format_version": "1.0", "values": {"root_module": {"resources": resources}}})
# a resource whose mode is not the word "managed" is NOT skipped: only a data source (never destroyed) is
refused("a resource with no mode field", raw_state([{"address": "cloudflare_ruleset.waf[0]", "values": {"zone_id": Z1}}]), names=["cloudflare_ruleset.waf[0]"])
refused("a resource with the mode MANAGED in capitals", raw_state([{"mode": "MANAGED", "address": "cloudflare_ruleset.waf[0]", "values": {"zone_id": Z1}}]), names=["cloudflare_ruleset.waf[0]"])
refused("a resource with a mode terraform may add later", raw_state([{"mode": "ephemeral", "address": "cloudflare_ruleset.waf[0]", "values": {"zone_id": Z1}}]), names=["cloudflare_ruleset.waf[0]"])
refused("a resource whose mode is null", raw_state([{"mode": None, "address": "cloudflare_ruleset.waf[0]", "values": {"zone_id": Z1}}]), names=["cloudflare_ruleset.waf[0]"])
refused("the allowed address under a mode that is not managed (only a data source is skipped)",
        raw_state([{"mode": None, "address": "cloudflare_workers_kv_namespace.sites", "values": {}}]), names=["cloudflare_workers_kv_namespace.sites"])
for label, bad in [("no address", {"mode": "managed", "values": {"zone_id": Z1}}), ("a null address", {"mode": "managed", "address": None, "values": {}}),
                   ("a number address", {"mode": "managed", "address": 5, "values": {}}), ("a list address", {"mode": "managed", "address": ["a"], "values": {}}),
                   ("an empty address", {"mode": "managed", "address": "", "values": {}}), ("a resource that is not an object", "cloudflare_ruleset.x"),
                   ("a zone_id that is a number", {"mode": "managed", "address": "a.b", "values": {"zone_id": 5}}),
                   ("a zone_id that is a list", {"mode": "managed", "address": "a.b", "values": {"zone_id": [Z1]}}),
                   ("a zone_id that is empty", {"mode": "managed", "address": "a.b", "values": {"zone_id": ""}}),
                   ("values that is a list", {"mode": "managed", "address": "a.b", "values": [Z1]}),
                   ("values that is a string", {"mode": "managed", "address": "a.b", "values": Z1})]:
    refused("state with " + label, raw_state(BASE + [bad]), want="could not be read")
    refused("state with " + label + ", a confirm set", raw_state(BASE + [bad]), {"WFP_SAAS_DOWN": Z1 + "," + ACC}, want="could not be read")
refused("resources that is not a list", json.dumps({"format_version": "1.0", "values": {"root_module": {"resources": {"a": 1}}}}), want="could not be read")
refused("child_modules that is not a list", json.dumps({"format_version": "1.0", "values": {"root_module": {"child_modules": "x"}}}), want="could not be read")
refused("values that is not an object", json.dumps({"format_version": "1.0", "values": [1]}), want="could not be read")
refused("two resources with one address (names only, no traceback)", raw_state(BASE + [res("cloudflare_ruleset.dup[0]", Z1), res("cloudflare_ruleset.dup[0]", Z1)]), names=["cloudflare_ruleset.dup[0]"])
passes("a null values on an allowed resource", raw_state([{"mode": "managed", "address": "cloudflare_workers_kv_namespace.sites", "values": None}]))
passes("a data source with no address is skipped like any data source", raw_state(BASE + [{"mode": "data", "address": "data.cloudflare_zone.z"}]))
print("== the account confirm comes from the STATE; the format and root_module are checked")
ACCB = "acc-b"
APP_B = [{"mode": "managed", "address": "cloudflare_zero_trust_access_application.wp_admin[0]", "values": {"account_id": ACCB}}]
refused("an Access app in account B, ACCOUNT_ID is A, the confirm is A (the input is not the source)", raw_state(BASE + APP_B), {"WFP_SAAS_DOWN": ACC},
        names=["cloudflare_zero_trust_access_application.wp_admin[0]"], want="WFP_SAAS_DOWN=" + ACCB)
passes("an Access app in account B, the confirm is B (ACCOUNT_ID is A)", raw_state(BASE + APP_B), {"WFP_SAAS_DOWN": ACCB})
refused("an extra resource that holds neither a zone id nor an account id: refused even with a confirm of the input account",
        raw_state(BASE + [{"mode": "managed", "address": "cloudflare_future_thing.y", "values": {}}]), {"WFP_SAAS_DOWN": ACC}, names=["cloudflare_future_thing.y"], want="neither a zone id nor an account id")
refused("an extra resource with null values: refused, no input fallback",
        raw_state(BASE + [{"mode": "managed", "address": "cloudflare_future_thing.y", "values": None}]), {"WFP_SAAS_DOWN": ACC}, names=["cloudflare_future_thing.y"])
refused("an extra resource whose account_id is a number is unreadable", raw_state(BASE + [{"mode": "managed", "address": "a.b", "values": {"account_id": 7}}]), {"WFP_SAAS_DOWN": ACC}, want="could not be read")
refused("two accounts in the state, one named", raw_state(BASE + APP_B + [res("cloudflare_future_thing.x")]), {"WFP_SAAS_DOWN": ACCB}, want=ACC)
passes("two accounts in the state, both named", raw_state(BASE + APP_B + [res("cloudflare_future_thing.x")]), {"WFP_SAAS_DOWN": ACC + "," + ACCB})
for label, doc in [("format_version 2.0 with resources under another key", {"format_version": "2.0", "state": {"resources": [{"address": "x.y"}]}, "values": {"other_root": {"resources": [{"mode": "managed", "address": "cloudflare_ruleset.x[0]", "values": {"zone_id": Z1}}]}}}),
                   ("format_version 2.0 with a normal body", {"format_version": "2.0", "values": {"root_module": {"resources": BASE + SAAS1}}}),
                   ("format_version a number", {"format_version": 1.0, "values": {"root_module": {"resources": BASE}}}),
                   ("format_version null", {"format_version": None}), ("format_version empty", {"format_version": ""}),
                   ("format_version 10.0 (the prefix is 1. with the dot)", {"format_version": "10.0"}), ("format_version 1 (no dot)", {"format_version": "1"})]:
    refused("state: " + label, json.dumps(doc), want="could not be read")
    refused("state: " + label + ", a confirm set", json.dumps(doc), {"WFP_SAAS_DOWN": Z1 + "," + ACC}, want="could not be read")
for rm in ([], 0, False, "", None, "x", 5):
    doc = {"format_version": "1.0", "values": {"root_module": rm}}
    refused("root_module is %r" % (rm,), json.dumps(doc), want="could not be read")
passes("a missing values key is an empty state (terraform 1.17 prints only format_version)", json.dumps({"format_version": "1.0"}))
passes("format_version 1.2 and a normal body", json.dumps({"format_version": "1.2", "values": {"root_module": {"resources": BASE}}}))
passes("values with no root_module key", json.dumps({"format_version": "1.0", "values": {}}))
# the control: the same harness DOES see a site removal and a destroy attempt when the guard lets the run through
rc, out, tf, h = run(state(BASE), sites="one", kill_on="site one")
ok("control: with a passing state and SITES=one the counters DO see work after the guard (terraform %s, API %d)" % (tf, len(h)),
   len([c for c in tf if not c.startswith("init") and c != "show -json"]) >= 1, (rc, tf, h, out))
shutil.rmtree(T, ignore_errors=True)
print("all passed" if fails == 0 else "%d failed" % fails)
sys.exit(1 if fails else 0)
