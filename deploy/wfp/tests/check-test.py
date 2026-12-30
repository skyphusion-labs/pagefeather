#!/usr/bin/env python3
# Offline test of deploy/wfp/check.py helpers (issue #138): the phase-aware
# origin, site_wait_cap, and front_get's Custom Domain propagation retry. No
# network: front_get is driven with a stub req.
import importlib.util, json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
CHECK = os.path.join(HERE, "..", "check.py")


def load(phase_b, subdomain="wfp-test.example.com", sub="sub123"):
    os.environ["CLOUDFLARE_ACCOUNT_ID"] = "acc"
    os.environ["CLOUDFLARE_API_TOKEN"] = "tok"
    os.environ["SUB"] = sub
    os.environ["WFP_SUBDOMAIN"] = subdomain
    os.environ["WFP_CUSTOM_DOMAIN"] = "1" if phase_b else "0"
    for k in ("SITE_WAIT", "SITE_WAIT_STEP"):
        os.environ.pop(k, None)
    spec = importlib.util.spec_from_file_location("wfpcheck_%s" % phase_b, CHECK)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)  # main() is guarded, so nothing runs on import
    return m


fails = 0


def eq(name, got, want):
    global fails
    if got == want:
        print("PASS", name)
    else:
        print("FAIL %s: got %r want %r" % (name, got, want)); fails += 1


# origin and the wait cap, per phase.
a = load(False)
eq("origin phase A is workers.dev", a.origin("blog"), "https://wp-blog.sub123.workers.dev")
eq("site_wait_cap phase A", a.site_wait_cap(), 300)
a.RECORDED_HOSTS.update({"blog": "blog.example.com", "two": ""})
eq("#5141 the recorded hostname wins", a.origin("blog"), "https://blog.example.com")
eq("#5141 no recorded hostname: computed", a.origin("two"), "https://wp-two.sub123.workers.dev")
b = load(True)
eq("origin phase B is the Custom Domain", b.origin("blog"), "https://blog.wfp-test.example.com")
eq("site_wait_cap phase B first deploy", b.site_wait_cap(), 1800)
os.environ["SITE_WAIT"] = "42"
eq("site_wait_cap SITE_WAIT overrides", b.site_wait_cap(), 42)
os.environ.pop("SITE_WAIT", None)

# front_get: phase B waits out a transient not-deployed, then returns 200.
b2 = load(True)
calls = {"n": 0}
def transient(url, *a, **k):
    calls["n"] += 1
    if calls["n"] < 3:
        return 404, {"x-wfp-error": "not-deployed"}, "not deployed"
    return 200, {}, "<title>ok</title>"
b2.req = transient
os.environ["SITE_WAIT"] = "30"; os.environ["SITE_WAIT_STEP"] = "0"
st, _, _ = b2.front_get("https://blog.wfp-test.example.com")
eq("front_get phase B waits out propagation then 200", st, 200)
eq("front_get phase B actually retried", calls["n"] >= 3, True)

# front_get: phase A does not retry (returns the first read).
a2 = load(False)
callsA = {"n": 0}
def once404(url, *a, **k):
    callsA["n"] += 1
    return 404, {"x-wfp-error": "not-deployed"}, "x"
a2.req = once404
st, _, _ = a2.front_get("https://wp-blog.sub123.workers.dev")
eq("front_get phase A returns the first read", st, 404)
eq("front_get phase A did not retry", callsA["n"], 1)

# front_get: a persistent transient in phase B is returned as the real failure
# after the cap (so a genuinely broken deploy is not masked forever).
b3 = load(True)
callsP = {"n": 0}
def persist(url, *a, **k):
    callsP["n"] += 1
    return 404, {"x-wfp-error": "no-site"}, "x"
b3.req = persist
os.environ["SITE_WAIT"] = "0"; os.environ["SITE_WAIT_STEP"] = "0"
st, _, _ = b3.front_get("https://blog.wfp-test.example.com")
eq("front_get phase B gives up after the cap", st, 404)
for k in ("SITE_WAIT", "SITE_WAIT_STEP"):
    os.environ.pop(k, None)


# #1932: check 3 (the stale-entry probe) waits out propagation. On a fresh account the probe answered 404 with NO
# x-wfp-error for a short while, and a single read failed up.sh. probe_get reads again until the answer is the expected
# one (404 not-deployed) or the cap (PROBE_WAIT, default 90 s) ends; then the last answer is judged as it is.
def probe_load():
    for k in ("PROBE_WAIT", "PROBE_WAIT_STEP"):
        os.environ.pop(k, None)
    return load(False)
p1 = probe_load()
eq("probe wait cap defaults to 90 s", p1.probe_wait_cap(), 90)
pc = {"n": 0}
def fresh_account(url, *a, **k):  # no header twice, a 0 once, then the real answer
    pc["n"] += 1
    if pc["n"] == 1:
        return 0, {}, "tls"
    if pc["n"] < 4:
        return 404, {}, "not found"
    return 404, {"x-wfp-error": "not-deployed"}, "not deployed"
p1.req = fresh_account
os.environ["PROBE_WAIT"] = "30"; os.environ["PROBE_WAIT_STEP"] = "0"
st, h, _ = p1.probe_get("https://wp-probe.sub123.workers.dev/")
eq("probe_get waits out a 404 with no x-wfp-error and a status 0, then reads 404 not-deployed", (st, h.get("x-wfp-error"), pc["n"]), (404, "not-deployed", 4))
p2 = probe_load(); c2 = {"n": 0}
def good(url, *a, **k):
    c2["n"] += 1
    return 404, {"x-wfp-error": "not-deployed"}, "x"
p2.req = good
st, h, _ = p2.probe_get("https://wp-probe.sub123.workers.dev/")
eq("probe_get does not retry the expected answer (1 read)", c2["n"], 1)
# A wrong answer that is not a propagation answer is a real failure: returned at once, no waiting.
for label, ans in [("200", (200, {}, "ok")), ("404 with another x-wfp-error", (404, {"x-wfp-error": "no-site"}, "x")), ("403", (403, {}, "x"))]:
    p3 = probe_load(); c3 = {"n": 0}
    def wrong(url, _a=ans, _c=c3, *a, **k):
        _c["n"] += 1
        return _a
    p3.req = wrong
    os.environ["PROBE_WAIT"] = "30"; os.environ["PROBE_WAIT_STEP"] = "0"
    st, h, _ = p3.probe_get("https://wp-probe.sub123.workers.dev/")
    eq("probe_get returns a %s at once (a real wrong answer is not waited on)" % label, (st, c3["n"]), (ans[0], 1))
# A propagation answer that never clears is judged after the cap, not forever.
p4 = probe_load(); c4 = {"n": 0}
def never(url, *a, **k):
    c4["n"] += 1
    return 404, {}, "x"
p4.req = never
os.environ["PROBE_WAIT"] = "0"; os.environ["PROBE_WAIT_STEP"] = "0"
st, h, _ = p4.probe_get("https://wp-probe.sub123.workers.dev/")
eq("probe_get gives up after the cap and returns the last answer", (st, h.get("x-wfp-error")), (404, None))
# main() uses it: check 3 reads through probe_get (the one read of the old code is gone).
src = open(CHECK).read()
eq("check 3 in main() reads through probe_get", "probe_get(" in src.split("# 3. The stale entry")[1].split("# 4.")[0], True)
for k in ("PROBE_WAIT", "PROBE_WAIT_STEP"):
    os.environ.pop(k, None)

# #1933: a plain up.sh leaves the clone clean. check.py used to write results/day1-<time>.json INSIDE the clone (untracked), and
# site update then refused the dirty tree. By default the record goes to a private temp file (mkstemp, 0600); RESULTS_DIR=<dir>
# keeps it in that directory (an operator who wants a research record in deploy/wfp/results asks for it). main() runs here
# against a stub req and a check that fails: the record is written either way. The committed day1 files are not touched.
import subprocess, tempfile as _tf
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
RES = os.path.join(REPO, "deploy", "wfp", "results")
def run_main(extra_env, request=None):
    sfile = _tf.NamedTemporaryFile("w", suffix=".jsonl", delete=False)
    sfile.write('{"site": "blog", "admin_password": "p", "spike_token": "t"}\n'); sfile.close()
    os.environ.update({"SITES_FILE": sfile.name, "NAMESPACE": "wp-wfp", "KV_ID": "kv1", "CACHE_PROBE": "0"})
    for k in ("RESULTS_DIR",):
        os.environ.pop(k, None)
    os.environ.update(extra_env)
    m = load(False)
    m.req = request or (lambda url, *a, **k: (200, {}, "{}"))
    old_sleep = m.time.sleep; m.time.sleep = lambda s: None
    buf = io.StringIO(); old = sys.stdout; sys.stdout = buf
    try:
        m.main(); code = 0
    except SystemExit as e:
        code = e.code
    finally:
        sys.stdout = old; m.time.sleep = old_sleep
    os.unlink(sfile.name)
    line = [l for l in buf.getvalue().splitlines() if l.startswith("results: ")]
    return code, (line[0][len("results: "):] if line else None)
def porcelain():
    r = subprocess.run(["git", "-C", REPO, "status", "--porcelain", "--", "deploy/wfp/results"], capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None
import io
before = porcelain()
code, path = run_main({})
eq("#1933 default: main ran and wrote a record (exit 1 from the stub's failed checks)", (code, bool(path)), (1, True))
eq("#1933 default: the record is outside the clone", bool(path) and not os.path.abspath(path).startswith(REPO + os.sep), True)
eq("#1933 default: the record exists and holds the JSON", bool(path) and os.path.isfile(path) and '"namespace"' in open(path).read(), True)
eq("#1933 default: git status --porcelain of deploy/wfp/results is as before (clean, nothing untracked)", porcelain(), before)
eq("#1933 default: the temp record is private (mode 0600)", bool(path) and os.path.isfile(path) and (os.stat(path).st_mode & 0o777) == 0o600, True)
if path and os.path.isfile(path) and not os.path.abspath(path).startswith(REPO + os.sep):
    os.unlink(path)
elif path and os.path.isfile(path):
    os.unlink(path)  # red phase only: the record the old code wrote into the clone
rd = _tf.mkdtemp(prefix="check-test-results-")
code, path = run_main({"RESULTS_DIR": rd})
eq("#1933 RESULTS_DIR keeps the record in that directory as day1-<time>.json", bool(path) and os.path.dirname(os.path.abspath(path)) == os.path.abspath(rd) and os.path.basename(path).startswith("day1-") and path.endswith(".json"), True)
for f in os.listdir(rd):
    os.unlink(os.path.join(rd, f))
os.rmdir(rd)
for k in ("SITES_FILE", "NAMESPACE", "KV_ID", "CACHE_PROBE", "RESULTS_DIR"):
    os.environ.pop(k, None)

# #2226: only the configured probe shares the dispatcher's script hash and answers on its hostname.
def probe_stack_request(url, *args, **kwargs):
    if url.endswith("/workers/scripts"):
        return 200, {}, json.dumps({"result": [
            {"id": "wp-blog", "etag": "stack"},
            {"id": "wp-wfp-probe-fixture", "etag": "stack"},
            {"id": "wp-probe", "etag": "other-stack"},
        ]})
    if url == "https://wp-wfp-probe-fixture.sub123.workers.dev/":
        return 404, {"x-wfp-error": "not-deployed"}, ""
    if url == "https://wp-probe.sub123.workers.dev/":
        return 404, {"x-wfp-error": "no-site"}, ""
    return 200, {}, "{}"


_, path = run_main({"WFP_PROBE": "wp-wfp-probe-fixture"}, probe_stack_request)
with open(path) as result_file:
    result = json.load(result_file)
os.unlink(path)
os.environ.pop("WFP_PROBE", None)
eq("check 1 compares the configured probe's script hash", result["dispatcher_etags"],
   {"wp-blog": "stack", "wp-wfp-probe-fixture": "stack"})
eq("check 3 visits the configured probe's hostname", result["probe"],
   {"status": 404, "x_wfp_error": "not-deployed"})
eq("both configured probe checks pass", [failure for failure in result["failed"] if failure.startswith(("1 ", "3 "))], [])

# #1889 D3: no default subdomain. check.py sends each site's admin password and spike token to https://<site>.<WFP_SUBDOMAIN>,
# so phase B with an empty or invalid value exits 2 BEFORE the first request; phase A needs none.
import io, tempfile
sf = tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False)
sf.write('{"site": "blog", "admin_password": "p", "spike_token": "t"}\n'); sf.close()
os.environ["SITES_FILE"] = sf.name; os.environ["NAMESPACE"] = "wp-wfp"; os.environ["KV_ID"] = "kv1"
import urllib.request
net = {"n": 0}
def count(*a, **k):
    net["n"] += 1
    raise AssertionError("a request was made")
urllib.request.OpenerDirector.open = count
urllib.request.urlopen = count
for label, val in [("empty", ""), ("a scheme", "https://sites.example.com"), ("a slash", "sites.example.com/x"), ("a trailing dot", "sites.example.com."), ("a space", "sites example.com"), ("upper case", "Sites.Example.com")]:
    m = load(True, subdomain=val)
    err = io.StringIO(); old = sys.stderr; sys.stderr = err
    try:
        m.main(); code = None
    except SystemExit as e:
        code = e.code
    except AssertionError:
        code = "request"
    finally:
        sys.stderr = old
    eq("D3 phase B with WFP_SUBDOMAIN %s: exit 2, no request" % label, (code, net["n"], "WFP_SUBDOMAIN" in err.getvalue()), (2, 0, True))
os.environ.pop("WFP_SUBDOMAIN", None)
spec = importlib.util.spec_from_file_location("wfpcheck_unset", CHECK); mu = importlib.util.module_from_spec(spec)
os.environ["WFP_CUSTOM_DOMAIN"] = "1"; spec.loader.exec_module(mu)
eq("D3 with WFP_SUBDOMAIN not in the environment at all, the value is empty (no skyphusion default)", mu.WFP_SUBDOMAIN, "")
eq("D3 phase A needs no subdomain", load(False, subdomain="").subdomain_error(), None)
os.unlink(sf.name)

print("all passed" if not fails else "%d failed" % fails)
sys.exit(1 if fails else 0)
