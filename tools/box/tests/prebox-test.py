#!/usr/bin/env python3
"""Tests of the fail-fast tools of tools/box (#2571): the pre-box check (prebox.py), the create gate `status` progress line and `wait` (box.py), and the chain (chain.py).
  python3 -I tools/box/tests/prebox-test.py          (box-test.py runs it, so CI does; it needs nothing outside tools/box)
No network, no Cloudflare, no Vultr, no Azure: lat_cf.py, the mint and delete commands, box.py's R2 and `az` are stand-ins written to a temp dir. They prove the
decision paths (what each step does with a pass and with a refusal), never the live call: the first real run is the proof. Every guard has a control that PASSES
on the same input shape, so a guard that always refuses would not pass, and each red case is shown to fail under a mutation (box-test.py MUTANTS P-*)."""
import contextlib, io, json, os, shutil, stat, subprocess, sys, tempfile, time, types

HERE = os.path.dirname(os.path.abspath(__file__))
BOXDIR = os.path.join(HERE, "..")
sys.path.insert(0, BOXDIR)
fails = 0
TEMPS = []


def check(name, got, want):
    global fails
    if got == want:
        print("PASS " + name)
    else:
        print("FAIL %s: got [%s], want [%s]" % (name, got, want)); fails += 1


def tmp():
    d = tempfile.mkdtemp(prefix="prebox-test."); TEMPS.append(d); return d


import box, chain, prebox  # noqa: E402
REAL_JOB = os.path.join(BOXDIR, "jobs", "mr1214-latency", "job.sh")
SCAN = os.path.join(BOXDIR, "..", "..", "tests", "conformance", "scan.py")

SHA = "0123456789abcdef0123456789abcdef01234567"
SHA2 = "fedcba9876543210fedcba9876543210fedcba98"
JOB_REQ = '#!/bin/bash\n# BOX_PREBOX: required\nRUN=w5\nCONFIGS="wa-c100"\n'
JOB_PLAIN = '#!/bin/bash\nRUN=x\nCONFIGS="wa-c100"\n'
PREP = "#!/bin/bash\nset -e\nPF_SHA=%s\n" % SHA
NOW = 1_800_000_000

# ---- 1. the create gate: box.prebox_error
def marker_dir(**kw):
    d = tmp()
    doc = dict(run="mr1214l-w5", sha=SHA, configs=["wa-c100"], at=NOW - 60, inventory="clean")
    doc.update(kw)
    if doc.get("_none"): return d
    json.dump({k: v for k, v in doc.items() if k != "_none"}, open(os.path.join(d, box.PREBOX_MARKER), "w"))
    return d

def err(d, job=JOB_REQ, prep=PREP, run="mr1214l-w5"):
    return box.prebox_error(job, prep, run, d, now=NOW)

check("gate control: a fresh marker of the same run, sha and configs lets create through", err(marker_dir()), None)
check("gate: a job without the BOX_PREBOX line is not gated (the other jobs keep working)", err(tmp(), job=JOB_PLAIN), None)
check("gate RED: no marker refuses create", "is missing" in (err(tmp()) or ""), True)
check("gate RED: a stale marker (31 min) refuses create", "min old" in (err(marker_dir(at=NOW - 31 * 60)) or ""), True)
check("gate control: a marker 29 min old passes", err(marker_dir(at=NOW - 29 * 60)), None)
check("gate RED: a marker for another sha refuses create", "another PF_SHA" in (err(marker_dir(sha=SHA2)) or ""), True)
check("gate RED: a marker for another run refuses create", "is for run" in (err(marker_dir(run="mr1214l-w4")) or ""), True)
check("gate RED: a marker for other configs refuses create", "other CONFIGS" in (err(marker_dir(configs=["a-c100"])) or ""), True)
check("gate RED: a marker dated in the future refuses create", "future" in (err(marker_dir(at=NOW + 3600)) or ""), True)
check("gate RED: an unreadable marker refuses create", "unreadable" in (err(_unreadable := (lambda d: (open(os.path.join(d, box.PREBOX_MARKER), "w").write("{nope"), d)[1])(tmp())) or ""), True)
check("gate RED: a prep with no PF_SHA line refuses create (nothing to bind the marker to)", "no PF_SHA" in (err(marker_dir(), prep="#!/bin/bash\n") or ""), True)
check("gate RED: a job with no CONFIGS line refuses create", "CONFIGS" in (err(marker_dir(), job="# BOX_PREBOX: required\n") or ""), True)

# ---- 2. create through box.py main: the gate runs before any call (the R2 endpoint below is a closed port)
def create_cli(job_text, prep_text, state, extra=(), run="mr1214l-w5"):
    d = tmp()
    j, p, u = (os.path.join(d, n) for n in ("job.sh", "prep.sh", "untrusted.sh"))
    open(j, "w").write(job_text); open(p, "w").write(prep_text); open(u, "w").write("true\n")
    env = {k: v for k, v in os.environ.items() if not k.startswith("BOX_")}
    env.update(BOX_STATE_DIR=state, BOX_R2_KEY_WAIT_S="0", BOX_R2_ENDPOINT="http://127.0.0.1:9", BOX_R2_BUCKET="b", BOX_R2_KEY_ID="k" * 8, BOX_R2_SECRET="s" * 16, VULTR_API_KEY="v" * 16, BOX_OUTPUTS="out.tgz")
    p = subprocess.run([sys.executable, "-I", os.path.join(BOXDIR, "box.py"), "create", run, j, "--creds-late", "--untrusted", u, "--prep", p] + list(extra),
                       env=env, capture_output=True, text=True, timeout=60)
    return p.returncode, p.stderr

rc, e = create_cli(JOB_REQ, PREP, marker_dir(_none=True))
check("create RED: no marker, exit 2, the reason names the missing marker, and nothing was created", (rc, "pre-box check refused" in e, "Nothing was created" in e), (2, True, True))
rc, e = create_cli(JOB_REQ, PREP, marker_dir(at=int(time.time()) - 31 * 60))
check("create RED: a stale marker, exit 2", (rc, "min old" in e), (2, True))
rc, e = create_cli(JOB_REQ, PREP, marker_dir(at=int(time.time()) - 60))
check("create control: a fresh marker passes the gate (the next stop is the unreachable R2, exit 3, not the gate)", (rc, "pre-box" in e), (3, False))
sd = marker_dir(_none=True)
rc, e = create_cli(JOB_REQ, PREP, sd, ("--no-prebox",))
check("create: --no-prebox without a reason is refused (exit 2)", (rc, "needs a reason" in e), (2, True))
rc, e = create_cli(JOB_REQ, PREP, sd, ("--no-prebox", "w4 box is live, marker is from the earlier skip-inventory pass"))
log = os.path.join(sd, "prebox-bypass.log")
check("create: --no-prebox WITH a reason is loud on stderr, logged to prebox-bypass.log with the reason, and passes the gate (exit 3 at the unreachable R2)",
      (rc, "PREBOX BYPASSED" in e, os.path.exists(log) and "earlier skip-inventory" in open(log).read()), (3, True, True))

# ---- 2b. create asks R2 for a progress.json url, and the user-data it builds holds the progress.cfg (create through main, with R2, Vultr and the probe stood in)
class RecS3:
    def presign(self, method, key, exp): return "https://r2.test/%s?X-Amz-Signature=x" % key
    def head(self, key, timeout=0): return 404
cap = {}
_bu, _cr, _pr, _es = box.build_userdata, box.create, box.results_probe_error, box._env_s3
def _spy(*a, **k):
    cap["puts"] = a[1]; cap["ud"] = _bu(*a, **k); return cap["ud"]
box.build_userdata, box.create, box.results_probe_error, box._env_s3 = _spy, (lambda *a, **k: {"instance": "i-1", "firewall": "f-1"}), (lambda st, key: None), (lambda: RecS3())
_d = tmp(); _j = os.path.join(_d, "job.sh"); _u = os.path.join(_d, "u.sh"); open(_j, "w").write(JOB_PLAIN); open(_u, "w").write("true\n")
_saved = {k: os.environ.get(k) for k in ("BOX_STATE_DIR", "BOX_R2_SECRET", "VULTR_API_KEY", "BOX_OUTPUTS")}
os.environ.update(BOX_STATE_DIR=tmp(), BOX_R2_SECRET="s" * 16, VULTR_API_KEY="v" * 16); os.environ.pop("BOX_OUTPUTS", None)
_o = io.StringIO()
with contextlib.redirect_stdout(_o):
    _rc = box.main(["box.py", "create", "w9", _j, "--creds-late", "--untrusted", _u])
box.build_userdata, box.create, box.results_probe_error, box._env_s3 = _bu, _cr, _pr, _es
for k, v in _saved.items():
    if v is None: os.environ.pop(k, None)
    else: os.environ[k] = v
check("create through main: a progress.json put url is asked for (key box/w9/progress.json) and the user-data makes /root/progress.cfg from it",
      (_rc, "box/w9/progress.json" in cap.get("puts", {}).get("progress.json", ""), "/root/progress.cfg" in cap.get("ud", "")), (0, True, True))

# ---- 3. `status` prints a progress line and never crashes on a missing or odd object
class FakeSt:
    def __init__(self, code, body=b""): self.code, self.body = code, body
    def get(self, key): return self.code, self.body
good = json.dumps({"state": "running", "cfg": "wa-c100", "cell": "rest-write", "elapsed_s": 61, "requests": 400, "e5xx": 3, "aborts": 1, "client_errors": 0, "stop": "", "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(NOW - 20))}).encode()
l = box.progress_line(FakeSt(200, good), "box/x", now=NOW)
check("status progress line: the fields, and the age from `at`", ("state=running" in l, "cell=rest-write" in l, "elapsed=61s" in l, "requests=400" in l, "5xx=3" in l, "aborts=1" in l, "client_errors=0" in l, "age=20s" in l), (True,) * 8)
check("status RED: a MISSING progress object (404) is a line, not a crash", box.progress_line(FakeSt(404), "box/x"), "progress none (no progress.json yet)")
check("status RED: an unreadable object (HTTP 0, 500, not JSON, a JSON list) is a line, not a crash",
      [box.progress_line(FakeSt(c, b), "box/x").split(" (")[0] for c, b in ((0, b""), (500, b""), (200, b"<html>"), (200, b"[1]"))], ["progress unreadable"] * 4)
l = box.progress_line(FakeSt(200, json.dumps({"state": "stopped\x1b[31m", "stop": "rate\nline", "at": "yesterday"}).encode()), "box/x", now=NOW)
check("status: control characters from the box are not printed, a bad `at` reads age=unknown, a stop reason shows", ("\x1b" in l, "\n" in l, "age=unknown" in l, "stop=rate?line" in l), (False, False, True, True))
class CodeSt:  # the status command itself, through main, with an S3 that answers 404 to the progress object and 404 to every marker
    def head(self, k): return 404
    def get(self, k): return 404, b""
out = io.StringIO()
saved_env, saved_cls = box._env_s3, None
box._env_s3 = lambda: CodeSt()
os.environ["BOX_STATE_DIR"] = tmp()
with contextlib.redirect_stdout(out):
    rc = box.main(["box.py", "status", "mr1214l-w5"])
del os.environ["BOX_STATE_DIR"]; box._env_s3 = saved_env
check("status through main: exit 0, every marker line, then the `progress none` line", (rc, out.getvalue().splitlines()[-1]), (0, "progress none (no progress.json yet)"))

# ---- 3b. `wait` (#3142): exit 0 on `done`, 1 on `FAILED`, 3 on timeout, one final line, markers read as `status` reads them (HEAD 200), never text
class Clock:  # a fake clock: sleep moves it, so no test waits
    def __init__(self): self.t, self.slept = 1000.0, []
    def now(self): return self.t
    def sleep(self, s): self.slept.append(s); self.t += s
class WaitSt:  # HEAD answers per marker from a script (a list: one answer per poll, the last repeats), 404 for a marker with no script
    def __init__(self, **script): self.script, self.n, self.heads = script, {}, []
    def head(self, k):
        m = k.rsplit("/", 1)[1]; self.heads.append(m)
        seq = self.script.get(m.replace("-", "_"), [404]); i = self.n.get(m, 0); self.n[m] = i + 1
        return seq[min(i, len(seq) - 1)]
def wait_via(st, timeout=100, interval=10):
    ck = Clock(); rc, line = box.wait_run(st, "box/w1", timeout, interval, sleep=ck.sleep, clock=ck.now); return rc, line, ck
rc, line, ck = wait_via(WaitSt(done=[404, 404, 200]))
check("wait control: `done` appears on the third poll: exit 0, one line `wait w1: done`, two sleeps of the interval", (rc, line, ck.slept), (0, "wait w1: done", [10, 10]))
rc, line, ck = wait_via(WaitSt(FAILED=[404, 200]))
check("wait: `FAILED` appears on the second poll: exit 1 and the line `wait w1: FAILED`", (rc, line, ck.slept), (1, "wait w1: FAILED", [10]))
rc, line, ck = wait_via(WaitSt(done=[200], FAILED=[200]))
check("wait: both markers there: FAILED wins (exit 1), a box that failed is never read as done", (rc, line), (1, "wait w1: FAILED"))
rc, line, ck = wait_via(WaitSt(), timeout=100, interval=30)
check("wait RED: neither marker ever comes: exit 3, `timeout`, the last status of each marker is in the line, and the clock ran to the limit but not past it",
      (rc, line.startswith("wait w1: timeout after 100s"), "done=404 FAILED=404" in line, sum(ck.slept)), (3, True, True, 90))
rc, line, ck = wait_via(WaitSt(), timeout=0)
check("wait: --timeout 0 is one look, then exit 3 with no sleep", (rc, ck.slept), (3, []))
rc, line, ck = wait_via(WaitSt(done=[0]), timeout=0)
check("wait RED (the lead's trap, 2026-12-19): the marker that is not there (`done False`, HEAD not 200) does NOT end the wait: timeout, not done", (rc, "timeout" in line), (3, True))
rc, line, ck = wait_via(WaitSt(done=[403, 500, 0, 404], FAILED=[403, 500, 0, 404]), timeout=30, interval=10)
check("wait RED (the lead's trap): `done False` and `FAILED False` on every poll (HEAD 403, 500, 0, 404) never end the wait early: it polls to the limit, exit 3, and the line shows the real last status",
      (rc, len(ck.slept), "done=404 FAILED=404" in line), (3, 3, True))
rc, line, ck = wait_via(WaitSt(done=[404, 404, 404, 404, 200]), timeout=30, interval=10)
check("wait RED: a `done` that arrives after the limit is a timeout (exit 3), not done", (rc, "timeout" in line), (3, True))
rc, line, ck = wait_via(WaitSt(done=[404, 404, 404, 200]), timeout=30, interval=10)
check("wait control: a `done` that arrives at the last poll of the limit is done (exit 0)", (rc, line), (0, "wait w1: done"))
st_ = WaitSt(done=[200]); wait_via(st_)
check("wait reads the markers only: HEADs of FAILED and done, nothing else (no get, no put, no delete on this store)", sorted(set(st_.heads)), ["FAILED", "done"])
class WaitMain:  # the command through main: markers by name, the store answers HEAD only
    def __init__(self, got): self.got = got
    def head(self, k): return 200 if k.rsplit("/", 1)[1] in self.got else 404
def run_wait(got, *args):
    out, err = io.StringIO(), io.StringIO()
    box._env_s3 = lambda: WaitMain(got); os.environ["BOX_STATE_DIR"] = tmp()
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = box.main(["box.py", "wait", "mr1214l-w5"] + list(args))
    finally:
        del os.environ["BOX_STATE_DIR"]; box._env_s3 = saved_env
    return rc, out.getvalue(), err.getvalue()
rc, o, e = run_wait({"started", "done"}, "--timeout", "5", "--interval", "1")
check("wait through main: `done` is there: exit 0, exactly one stdout line `wait mr1214l-w5: done`, nothing on stderr", (rc, o, e), (0, "wait mr1214l-w5: done\n", ""))
rc, o, e = run_wait({"started", "FAILED"}, "--timeout", "5", "--interval", "1")
check("wait through main: `FAILED` is there: exit 1, one line", (rc, o), (1, "wait mr1214l-w5: FAILED\n"))
rc, o, e = run_wait({"started", "build-done"}, "--timeout", "0")
check("wait through main RED: only started and build-done are there: exit 3, one `timeout` line (a marker name that merely contains `done` is not `done`)", (rc, len(o.splitlines()), o.startswith("wait mr1214l-w5: timeout")), (3, 1, True))
for bad in (("--timeout",), ("--timeout", "x"), ("--timeout", "-1"), ("--timeout", "0", "--interval", "0"), ("--bogus", "1"), ("--timeout", "5", "extra")):
    rc, o, e = run_wait({"done"}, *bad)
    check("wait RED: the bad argument %r is refused (exit 2), nothing is polled, nothing on stdout" % (bad,), (rc, o, "refused" in e), (2, "", True))

# ---- 4. the user-data holds the progress url in a root-only curl -K file, nowhere else
puts = {n: "https://r2.example/%s?X-Amz-Signature=sig%s" % (n, n) for n in ("started", "build-done", "creds-read", "done", "FAILED", "box.log", "progress.json", "out/out.tgz")}
ud = box.build_userdata("#!/bin/bash\ntrue\n", puts, "https://r2.example/creds?X-Amz-Signature=g", ["s" * 16], late=True, untrusted="true\n", outputs=("out.tgz",))
lines = [l for l in ud.splitlines() if "progress" in l]
check("user-data: progress.cfg is made root-only (0600) and holds the progress.json url and the file to upload", (any("chmod 600 /root/progress.cfg" in l for l in lines), any("sigprogress.json" in l and ">> /root/progress.cfg" in l for l in lines), any("upload-file" in l for l in lines)), (True, True, True))
check("user-data: the progress url is in no curl argv and no variable (only the printf into the cfg)", [l for l in ud.splitlines() if "sigprogress.json" in l and ">> /root/progress.cfg" not in l and not l.startswith("declare -A PUT=")], [])
check("user-data: finish removes progress.cfg", "/root/progress.cfg /root/creds2.env" in ud, True)
ud2 = box.build_userdata("#!/bin/bash\ntrue\n", {k: v for k, v in puts.items() if k != "progress.json"}, None, ["s" * 16], outputs=("out.tgz",))
check("user-data control: a box made without a progress url has no progress.cfg", "progress.cfg" in ud2.replace("rm -f /root/creds.env /root/creds.env.part /root/get.cfg /root/progress.cfg", ""), False)

# ---- 5. prebox.py with stand-ins
LAT_STUB = r'''#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
log = os.path.join(os.environ["STUB_DIR"], "lat.calls")
open(log, "a").write(" ".join(a) + "\n")
fail = os.environ.get("STUB_FAIL", "")
c = a[0]
if c == fail:
    print("stub: %s refused" % c, file=sys.stderr); sys.exit(3)
if c == "token-check":
    ca = a[a.index("--ca-id") + 1] if "--ca-id" in a else ""
    if os.environ.get("STUB_CA_STRICT") and len(ca) != 36:
        print("stub: the CA id is not a UUID", file=sys.stderr); sys.exit(3)
    print(json.dumps({"status": "active", "seconds_left": 500}))
elif c == "hyperdrive-create":
    print("0123456789abcdef0123456789abcdef")
elif c == "hyperdrive-verify":
    print(json.dumps({"ok": True}))
elif c == "inventory":
    print("{}")
'''
MINT_STUB = r'''#!/usr/bin/env python3
import json, os, sys
d = os.environ["STUB_DIR"]
open(os.path.join(d, "mint.calls"), "a").write(" ".join(sys.argv[1:]) + "\n")
name = sys.argv[1]
fd = os.open(os.path.join(os.environ["PREBOX_TOKEN_DIR"], name + ".cf"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600); os.write(fd, b"tok-" + b"x" * 20); os.close(fd)
import time
j = {"minted": "a" * 32, "groups": sorted(["Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write", "Hyperdrive Write", "Workers Observability Read", "Account: SSL and Certificates Read"]),
     "expires": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 600)), "account": "32ce15b8adb82f5a85b67d6c46b28177"}
mode = os.environ.get("STUB_MINT_MODE", "")
if mode == "nogroups": del j["groups"]
if mode == "fivegroups": j["groups"] = j["groups"][:5]
if mode == "noexpires": del j["expires"]
if mode == "longlife": j["expires"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 7200))
if mode == "noaccount": del j["account"]
print(json.dumps(j))
'''
DEL_STUB = r'''#!/usr/bin/env python3
import os, sys
open(os.path.join(os.environ["STUB_DIR"], "del.calls"), "a").write(sys.argv[1] + "\n")
sys.exit(1 if os.environ.get("STUB_DEL_FAIL") else 0)
'''
UUID = "0123abcd-4567-89ab-cdef-0123456789ab"
BASE = "CLOUDFLARE_ACCOUNT_ID=32ce15b8adb82f5a85b67d6c46b28177\nAZ_MYSQL_HOST=rc1212-mysql.mysql.database.azure.com\nHD_CA_CERT_ID=%s\nC100_USER=u100\nC100_PASSWORD=pw100pw100pw100\nC100_DATABASE=db100\nC70_USER=u20\nC70_PASSWORD=pw20pw20pw20\nC70_DATABASE=db20\n"  # planted fakes, gitleaks:allow

def pre(configs="wa-c100", base=None, env_extra=None, args_extra=(), keep=None):
    s = keep or tmp()
    for n, t in (("lat_cf.py", LAT_STUB), ("mint.py", MINT_STUB), ("del.py", DEL_STUB)):
        open(os.path.join(s, n), "w").write(t)
    os.makedirs(os.path.join(s, "tok"), exist_ok=True)
    open(os.path.join(s, "base.env"), "w").write(BASE % UUID if base is None else base)
    open(os.path.join(s, "prep.sh"), "w").write(PREP)
    state = os.path.join(s, "state")
    env = {k: v for k, v in os.environ.items() if not k.startswith(("BOX_", "PREBOX_", "STUB_"))}
    env.update(STUB_DIR=s, PREBOX_BASE_ENV=os.path.join(s, "base.env"), PREBOX_TOKEN_DIR=os.path.join(s, "tok"), BOX_STATE_DIR=state,
               PREBOX_MINT_CMD="%s -I %s" % (sys.executable, os.path.join(s, "mint.py")), PREBOX_DEL_CMD="%s -I %s" % (sys.executable, os.path.join(s, "del.py")))
    env.update(env_extra or {})
    p = subprocess.run([sys.executable, "-I", os.path.join(BOXDIR, "prebox.py"), "mr1214l-w5", "--configs", configs, "--prep", os.path.join(s, "prep.sh"),
                        "--lat", os.path.join(s, "lat_cf.py")] + list(args_extra), env=env, capture_output=True, text=True, timeout=120)
    rd = lambda n: open(os.path.join(s, n)).read().splitlines() if os.path.exists(os.path.join(s, n)) else []
    mk = os.path.join(state, box.PREBOX_MARKER)
    return p.returncode, p.stdout + p.stderr, rd("lat.calls"), rd("mint.calls"), rd("del.calls"), (json.load(open(mk)) if os.path.exists(mk) else None), s

rc, out, lat, mint, dele, mk, s = pre()
check("prebox control (wa-c100): exit 0, PREBOX OK, the marker holds run, sha, configs and a UTC time",
      (rc, "PREBOX OK" in out, mk and (mk["run"], mk["sha"], mk["configs"], mk["inventory"]), mk and mk["at_utc"].endswith("Z")), (0, True, ("mr1214l-w5", SHA, ["wa-c100"], "clean"), True))
check("prebox control: the calls are token-check (with the CA id and --wfp for a wa cell), create, verify, delete, inventory-clean, in that order",
      [c.split()[0] for c in lat], ["token-check", "hyperdrive-create", "hyperdrive-verify", "hyperdrive-delete", "inventory-clean"])
check("prebox control: token-check carries --ca-id <the id> and --wfp", (UUID in lat[0], "--wfp" in lat[0]), (True, True))
check("prebox control: the token was minted for 10 min (0.17 h) under the label name, deleted by id, and its file is gone",
      (mint, dele, os.listdir(os.path.join(s, "tok"))), (["mr1214l-pbw5 0.17"], ["a" * 32], []))
check("prebox control: the password is passed by env NAME (--password-env C100_PASSWORD), never as an argument", ("--password-env C100_PASSWORD" in lat[1], "pw100pw100" in " ".join(lat)), (True, False))
check("prebox control: hyperdrive-create and hyperdrive-verify both carry --origin-connection-limit 60 (the product default, #2597)", ("--origin-connection-limit 60" in lat[1], "--origin-connection-limit 60" in lat[2]), (True, True))
rc, out, lat, mint, dele, mk, s = pre(configs="a-c70 a-c100")
check("prebox: a-c70 and a-c100 make two Hyperdrive creates (c70, c100) and no --wfp", ([c.split()[0] for c in lat].count("hyperdrive-create"), any("--wfp" in c for c in lat)), (2, False))

# red: the CA id in w2's 32-hex form fails the pre-box before a token is even minted (the local check), and with a stand-in that accepts anything, so only the local check can fail it
rc, out, lat, mint, dele, mk, s = pre(base=(BASE % UUID).replace(UUID, UUID.replace("-", "")))
check("prebox RED: a 32-hex CA id fails the pre-box (exit 3, PREBOX FAIL names local-check), no token minted, no call made, no marker", (rc, "PREBOX FAIL: local-check" in out, "32 hex" in out, mint, lat, mk), (3, True, True, [], [], None))
# red: with the id in the right form but a Cloudflare that refuses the CA read (a token without the SSL group answers this), token-check fails it, and the token is still deleted
rc, out, lat, mint, dele, mk, s = pre(env_extra={"STUB_FAIL": "token-check"})
check("prebox RED: a refused token-check (a token without the SSL group) fails the pre-box, the token is still deleted, no marker", (rc, "PREBOX FAIL: token-check" in out, dele, mk, [c.split()[0] for c in lat]), (3, True, ["a" * 32], None, ["token-check"]))
rc, out, lat, mint, dele, mk, s = pre(env_extra={"STUB_FAIL": "hyperdrive-create"})
check("prebox RED: a refused Hyperdrive create fails the pre-box and names the database", (rc, "PREBOX FAIL: hyperdrive-create c100" in out, dele, mk), (3, True, ["a" * 32], None))
rc, out, lat, mint, dele, mk, s = pre(env_extra={"STUB_FAIL": "hyperdrive-verify"})
check("prebox RED: a failed verify fails it, and the config is STILL deleted (none left behind)", (rc, "PREBOX FAIL: hyperdrive-verify c100" in out, [c.split()[0] for c in lat][-2:], mk), (3, True, ["hyperdrive-verify", "hyperdrive-delete"], None))
rc, out, lat, mint, dele, mk, s = pre(env_extra={"STUB_FAIL": "inventory-clean"})
check("prebox RED: owned names left on the account fail the pre-box", (rc, "PREBOX FAIL: inventory-clean" in out, mk), (3, True, None))
rc, out, lat, mint, dele, mk, s = pre(args_extra=("--skip-inventory",))
check("prebox: --skip-inventory says so, makes no inventory call, and the marker records `skipped`", (rc, "SKIPPED" in out, [c for c in lat if c.startswith("inventory")], mk and mk["inventory"]), (0, True, [], "skipped"))
rc, out, lat, mint, dele, mk, s = pre(env_extra={"STUB_DEL_FAIL": "1"})
check("prebox RED: every check passes but the token delete is not confirmed: the pre-box FAILS (a live token is not a pass), no marker", (rc, "token-delete" in out, "NOT confirmed" in out, mk), (3, True, True, None))
# a failed run removes the marker an earlier pass left
s0 = tmp()
rc, *_ , s0 = pre(keep=s0)
mk0 = os.path.join(s0, "state", box.PREBOX_MARKER)
existed = os.path.exists(mk0)
rc, out, *_ = pre(keep=s0, env_extra={"STUB_FAIL": "token-check"})
check("prebox: a failed run leaves NO marker, an earlier pass included", (existed, os.path.exists(mk0)), (True, False))
rc, out, lat, mint, dele, mk, s = pre(configs="a-c70 wa-c100 zz")
check("prebox RED: an unknown config name is refused locally", (rc, "local-check" in out, mint), (3, True, []))

# ---- 5b. the creds file the box gets (box w5): only the keys the job WANTs, judged by the job's OWN creds_keys_ok and the finalize's scan.py gather
base_text = BASE % UUID
src_whole = {l.split("=", 1)[0]: l.split("=", 1)[1] for l in base_text.splitlines()}
src_whole["CLOUDFLARE_API_TOKEN"] = "dummy" + "x" * 30
want = prebox.job_want(REAL_JOB, ["wa-c100"])
check("job WANT for wa-c100 is read out of job.sh: the token, the account, the host, the CA id and the C100 keys, and no C70 key", sorted(want),
      sorted("CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID AZ_MYSQL_HOST HD_CA_CERT_ID C100_USER C100_PASSWORD C100_DATABASE".split()))
check("job WANT for a-c70 a-c100: both key sets", sorted(prebox.job_want(REAL_JOB, ["a-c70", "a-c100"])) == sorted("CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID AZ_MYSQL_HOST HD_CA_CERT_ID C70_USER C70_PASSWORD C70_DATABASE C100_USER C100_PASSWORD C100_DATABASE".split()), True)
good_text = prebox.creds_text(want, src_whole)
check("creds_text control: the file holds exactly the WANT keys (no C70 key although the base env has them) and the job's creds_keys_ok accepts it",
      ([l.split("=")[0] for l in good_text.splitlines()] == want, "C70_" in good_text, prebox.creds_keys_message(REAL_JOB, ["wa-c100"], good_text)), (True, False, None))
whole = "".join("%s=%s\n" % kv for kv in src_whole.items())
msg = prebox.creds_keys_message(REAL_JOB, ["wa-c100"], whole)
check("creds RED (box w5): the WHOLE base env (it holds C70_* keys) for CONFIGS=wa-c100 is refused by the job's own creds_keys_ok: a key that is not in the fixed list", msg is not None and "not in the fixed list" in msg, True)
try:
    prebox.creds_text(want, dict(src_whole, C100_DATABASE=""))
    got = None
except prebox.Fail as e:
    got = str(e)
check("creds_text RED: a wanted key the base env lacks is named", got is not None and "C100_DATABASE" in got, True)
check("gather control: the finalize's scan.py gather call accepts the would-be creds", prebox.gather_check(REAL_JOB, good_text, SCAN), None)
try:
    prebox.gather_check(REAL_JOB, good_text.replace("CLOUDFLARE_API_TOKEN=", "SOME_OTHER_NAME="), SCAN)
    got = None
except prebox.Fail as e:
    got = str(e)
check("gather RED (box w5): without CLOUDFLARE_API_TOKEN in the environment the finalize's gather refuses, and the check says so", got is not None and "scan.py gather refuses" in got, True)
# through the CLI: the w5 shape (a base env with C70_* AND C100_* keys, CONFIGS=wa-c100) passes the offline creds check, because the file holds only the wanted keys
rc, out, *_ = pre()
check("prebox control (w5 shape): a base env with C70 keys and CONFIGS=wa-c100 passes the creds check", (rc, "creds-check" in out), (0, False))
# and ONLY the gather can fail: a job whose finalize needs a name that is not in its WANT list
jd = tmp(); jt = open(REAL_JOB).read().replace("--need CLOUDFLARE_API_TOKEN", "--need NOPE_KEY", 1); open(os.path.join(jd, "job.sh"), "w").write(jt)
rc, out, lat, mint, dele, mk, s = pre(args_extra=("--job", os.path.join(jd, "job.sh")))
check("prebox RED: a creds file the job's finalize gather would refuse fails the pre-box at creds-check, before any token is minted", (rc, "PREBOX FAIL: creds-check" in out, "scan.py gather refuses" in out, mint, mk), (3, True, True, [], None))


jt3 = open(REAL_JOB).read().replace('[ -r "$f" ] || { echo "creds.env cannot be read"; return 1; }', 'echo "creds.env: a refusal planted by the test"; return 1', 1); open(os.path.join(jd, "job3.sh"), "w").write(jt3)
rc, out, lat, mint, dele, mk, s = pre(args_extra=("--job", os.path.join(jd, "job3.sh")))
check("prebox RED: the job's OWN creds_keys_ok refusing the would-be file fails creds-check (its message shown), before any token is minted", (rc, "PREBOX FAIL: creds-check" in out, "planted by the test" in out, mint), (3, True, True, []))

# ---- 6. chain.py with stand-ins: stops at the FIRST failed step and names it
def kind(argv):
    """What a recorded call is: az, MINT, DEL, box.py:<sub>, or the script name (prebox.py)."""
    if argv[0] in ("az", "MINT", "DEL"):
        return argv[0]
    p = os.path.basename(argv[2])
    return "box.py:" + argv[3] if p == "box.py" else p


class Deps:
    def __init__(self, script=None, groups=None, expires=None):
        self.calls, self.t, self.says, self.script = [], 1000.0, [], script or {}
        self.groups = groups; self.expires = expires; self.account = "32ce15b8adb82f5a85b67d6c46b28177"
        self.polls = {}
    def now(self): return self.t
    def sleep(self, s): self.t += s
    def say(self, l): self.says.append(l)
    def instance_ip(self, i): return self.script.get("ip", "203.0.113.7")
    def run(self, argv, env=None):
        self.calls.append(argv)
        tag = kind(argv)
        if tag.startswith("box.py:status"):
            n = self.polls[argv[4]] = self.polls.get(argv[4], 0) + 1
            return self.script.get("status:" + argv[4], lambda n: (0, "build-done True\ndone True\nFAILED False\nprogress none (no progress.json yet)\n"))(n)
        if tag in self.script:
            r = self.script[tag]
            return r(argv) if callable(r) else r
        if tag == "az" and "list" in argv:   # the old box's rule read back: a count, 0 once gone; az_list_rc models "az could not answer"
            if "az_list_rc" in self.script: return self.script["az_list_rc"], ""
            return 0, ("1" if self.script.get("old_rule_stays") else "0") + "\n"
        if tag == "az" and "show" in argv:
            return 0, self.script.get("ip", "203.0.113.7") + "\n"
        if tag == "MINT":
            j = json.dumps({"minted": "b" * 32, "expires": self.expires, "groups": sorted(chain.WANT_GROUPS) if self.groups is None else self.groups, "account": self.account}) + "\n"
            return 0, j + self.script.get("mint_tail", "")
        return 0, "ok\n"

def chain_args(td, old=True, **kw):
    sr = os.path.join(td, "state"); os.makedirs(os.path.join(sr, "mr1214l-w5")); json.dump({"instance": "inst-1"}, open(os.path.join(sr, "mr1214l-w5", "ids.json"), "w"))
    base = os.path.join(td, "base.env"); open(base, "w").write(BASE % UUID)
    os.makedirs(os.path.join(td, "tok"), exist_ok=True); open(os.path.join(td, "tok", "mr1214l-w5-cf.cf"), "w").write("tokentokentokentoken\n")
    os.environ.update(PREBOX_BASE_ENV=base, PREBOX_TOKEN_DIR=os.path.join(td, "tok"), PREBOX_MINT_CMD="MINT", PREBOX_DEL_CMD="DEL")
    a = chain.parse(["--new", "mr1214l-w5", "--job", REAL_JOB, "--untrusted", "u.sh", "--prep", "p.sh", "--configs", "wa-c100", "--state-root", sr, "--poll-s", "10", "--out-dir", os.path.join(td, "out"), "--az-rg", "rg", "--az-server", "srv"]
                    + (["--old", "mr1214l-w4", "--old-token-id", "c" * 32] if old else []))
    a.update(kw); return a

def fresh_expires(delta=3600): return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(1000.0 + delta))
def fetch_ok(td):
    def f(argv):
        os.makedirs(argv[5], exist_ok=True); open(os.path.join(argv[5], "out_out.tgz"), "w").write("x"); return 0, "out/out.tgz 200\n"
    return f
def order(d): return [kind(c).replace("box.py:", "") for c in d.calls]

td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:fetch"] = fetch_ok(td)
seen = {}
def rel(argv): seen["text"] = open(argv[-1]).read(); return 0, "release ok\n"
d.script["box.py:release"] = rel
check("chain: --old-cap-s defaults to 18000 s (5 h), past a four-cell latency job's about 4 h 20 m, and is still settable", (chain_args(tmp())["old_cap_s"], chain.parse(["--new", "n", "--job", "j", "--untrusted", "u", "--prep", "p", "--configs", "wa-c100", "--old-cap-s", "99"])["old_cap_s"]), (18000, 99))
rc = chain.run_chain(chain_args(td), d)
check("chain release (box w5): the creds file it puts holds ONLY the WANT keys for wa-c100 (no C70 key from the base env) and the token, and passes the job's creds_keys_ok",
      (sorted(l.split("=")[0] for l in seen["text"].splitlines()), prebox.creds_keys_message(REAL_JOB, ["wa-c100"], seen["text"])),
      (sorted("CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID AZ_MYSQL_HOST HD_CA_CERT_ID C100_USER C100_PASSWORD C100_DATABASE".split()), None))
check("chain control: every step runs once, in order, and ends CHAIN OK", (rc, order(d)[0], [o for o in order(d) if o not in ("status",)], d.says[-1].startswith("CHAIN OK")),
      (0, "create", ["create", "az", "az", "fetch", "destroy", "az", "az", "DEL", "prebox.py", "MINT", "release"], True))
td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:fetch"] = (1, "fetch failed\n")
try:
    chain.run_chain(chain_args(td), d); got = None
except chain.Stop as e:
    got = e.step
check("chain RED: a failed fetch stops at old-fetch, and destroy, the pre-box, the mint and the release never ran", (got, [o for o in order(d) if o in ("destroy", "prebox.py", "MINT", "release", "DEL")]), ("old-fetch", []))
td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:fetch"] = (0, "out/out.tgz 404\n")
try:
    chain.run_chain(chain_args(td), d); got = None
except chain.Stop as e:
    got = e.step
check("chain RED: a fetch that exits 0 but leaves no out.tgz stops at old-fetch (the artifact is read, not the exit code)", got, "old-fetch")
td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:create"] = (2, "refused\n")
try:
    chain.run_chain(chain_args(td), d); got = None
except chain.Stop as e:
    got = e.step
check("chain RED: a refused create (the pre-box gate) is the FIRST stop and nothing else ran", (got, order(d)), ("create", ["create"]))
td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:fetch"] = fetch_ok(td); d.script["prebox.py"] = (3, "PREBOX FAIL: token-check\n")
try:
    chain.run_chain(chain_args(td), d); got = None
except chain.Stop as e:
    got = e.step
check("chain RED: a failed pre-box stops at prebox, before any token is minted or released", (got, [o for o in order(d) if o in ("MINT", "release")]), ("prebox", []))
td = tmp(); d = Deps(groups=["Workers Scripts Write"], expires=fresh_expires()); d.script["box.py:fetch"] = fetch_ok(td)
try:
    chain.run_chain(chain_args(td), d); got = None
except chain.Stop as e:
    got = e.step
check("chain RED: a token with the wrong groups stops at `mint policy`, the token is deleted, nothing is released", (got, order(d).count("DEL"), "release" in order(d)), ("mint policy", 2, False))
td = tmp(); d = Deps(expires=fresh_expires(7 * 3600)); d.script["box.py:fetch"] = fetch_ok(td)
try:
    chain.run_chain(chain_args(td), d); got = None
except chain.Stop as e:
    got = e.step
check("chain RED: a token that lives over 6 h 10 min stops at `mint policy`", got, "mint policy")

# ---- ernst review of #2579: the mint, the release stop, the old rule
def run_stop(d, td):
    try:
        chain.run_chain(chain_args(td), d); return None
    except chain.Stop as e:
        return e
tokfile = lambda td: os.path.join(td, "tok", "mr1214l-w5-cf.cf")
td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:fetch"] = fetch_ok(td); d.script["mint_tail"] = "WARNING: something on stderr after the JSON line\n"
e = run_stop(d, td)
check("chain mint (ernst 2a): a stderr warning AFTER the JSON line does not hide the token id: the chain goes on and ends OK", (e, d.says[-1].startswith("CHAIN OK")), (None, True))
td = tmp(); d = Deps(groups=["Workers Scripts Write"], expires=fresh_expires()); d.script["box.py:fetch"] = fetch_ok(td); d.script["mint_tail"] = "WARNING: after\n"; d.script["DEL"] = lambda argv: (1, "no\n") if argv[-1] == "b" * 32 else (0, "ok\n")
e = run_stop(d, td)
check("chain mint RED (ernst 2a,2b): wrong groups + a warning line + a delete that exits 1: the stop line names the token id and says it is NOT confirmed deleted (LIVE)",
      (e.step, "b" * 32 in e.why, "NOT confirmed deleted" in e.why), ("mint policy", True, True))
check("chain mint RED (ernst 2c): no token file is left on disk after a mint stop", os.path.exists(tokfile(td)), False)
td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:fetch"] = fetch_ok(td); d.script["MINT"] = (0, "no json here\n")
e = run_stop(d, td)
check("chain mint RED (ernst 2c): a mint that prints no token id stops at mint and leaves no token file", (e.step, os.path.exists(tokfile(td))), ("mint", False))
td = tmp(); d = Deps(expires=fresh_expires()); d.account = "0" * 32; d.script["box.py:fetch"] = fetch_ok(td)
e = run_stop(d, td)
check("chain mint RED (ernst 4): a token on ANOTHER account stops at mint policy and is deleted", (getattr(e, "step", None), "account" in getattr(e, "why", ""), "deleted" in getattr(e, "why", "") and "NOT" not in getattr(e, "why", "")), ("mint policy", True, True))
td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:fetch"] = fetch_ok(td); d.script["box.py:release"] = (1, "release failed\\n")
e = run_stop(d, td)
check("chain release RED (ernst 6): a release that fails deletes the token (DEL ran after release) and the stop line names its id", (e.step, "b" * 32 in e.why, "deleted" in e.why, order(d)[-1]), ("release", True, True, "DEL"))
check("chain release RED (ernst 6): no token file after a release stop", os.path.exists(tokfile(td)), False)
td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:fetch"] = fetch_ok(td)
e = run_stop(d, td)
rules = [c for c in d.calls if c and c[0] == "az" and ("delete" in c or "list" in c)]
check("chain old rule (ernst 7): after destroy the old box's Azure rule is deleted by its name and read back gone", ([("delete" in c) for c in rules], [c[c.index("--rule-name") + 1] for c in rules if "delete" in c], order(d).index("destroy") < order(d).index("az", order(d).index("destroy"))),
      ([True, False], ["mr1214l-w4"], True))
td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:fetch"] = fetch_ok(td); d.script["old_rule_stays"] = True
e = run_stop(d, td)
check("chain old rule RED (ernst 7): a rule that still reads back after the delete stops at old-destroy, before the old token delete", (getattr(e, "step", None), [o for o in order(d) if o in ("DEL", "MINT")]), ("old-destroy", []))
td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:fetch"] = fetch_ok(td); d.script["az_list_rc"] = 1
e = run_stop(d, td)
check("chain old rule RED (ernst 7): an az read back that cannot answer (exit 1) is not gone: it stops at old-destroy", (getattr(e, "step", None), [o for o in order(d) if o in ("DEL", "MINT")]), ("old-destroy", []))

# the pre-box on the REAL values and on the mint output (ernst 3, 4, 5)
for label, kw, want_step in (
    ("a password shorter than the secret minimum", dict(base=(BASE % UUID).replace("pw100pw100pw100", "abc")), "creds-check"),
    ("a password with a character outside the set", dict(base=(BASE % UUID).replace("pw100pw100pw100", "ab!cdefghijklmnop")), "creds-check"),
    ("another account's id", dict(base=(BASE % UUID).replace("32ce15b8adb82f5a85b67d6c46b28177", "0" * 32)), "local-check"),
    ("a mint output with no groups", dict(env_extra={"STUB_MINT_MODE": "nogroups"}), "mint"),
    ("a mint output with five groups", dict(env_extra={"STUB_MINT_MODE": "fivegroups"}), "mint"),
    ("a mint output with no expires", dict(env_extra={"STUB_MINT_MODE": "noexpires"}), "mint"),
    ("a mint output with an expiry two hours away (the pre-box token is 10 minutes)", dict(env_extra={"STUB_MINT_MODE": "longlife"}), "mint"),
    ("a mint output with no account", dict(env_extra={"STUB_MINT_MODE": "noaccount"}), "mint")):
    rc, out, lat, mint, dele, mk, s = pre(**kw)
    check("prebox RED (ernst 3/4/5): %s fails at %s, with no marker, and no value is printed" % (label, want_step),
          (rc, "PREBOX FAIL: %s" % want_step in out, "abc" not in out.replace("PREBOX", "") or label != "a password shorter than the secret minimum", "ab!cdef" in out, mk), (3, True, True, False, None))
    if want_step == "mint":
        check("prebox RED (ernst 5): %s: the token that was made is deleted" % label, dele, ["a" * 32])
td = tmp(); d = Deps(expires=fresh_expires()); d.script["box.py:fetch"] = fetch_ok(td); d.script["status:mr1214l-w5"] = lambda n: (0, "build-done False\nFAILED True\nprogress none\n")
try:
    chain.run_chain(chain_args(td), d); got = None
except chain.Stop as e:
    got = (e.step, "reads FAILED" in e.why)
check("chain RED: the new box FAILED in its build stops at new-build AT ONCE (the reason is FAILED, no poll was slept, not the cap), before the old box is touched",
      (got, d.t, [o for o in order(d) if o in ("fetch", "destroy")]), (("new-build", True), 1000.0, []))
td = tmp(); d = Deps(expires=fresh_expires()); d.script["status:mr1214l-w5"] = lambda n: (0, "build-done False\nFAILED False\n")
try:
    chain.run_chain(chain_args(td, build_cap_s=100), d); got = None
except chain.Stop as e:
    got = (e.step, d.t > 1000 + 100)
check("chain RED: a build that never ends hits the cap and stops at new-build", got, ("new-build", True))
td = tmp(); d = Deps(expires=fresh_expires()); d.script["ip"] = "0.0.0.0"
try:
    chain.run_chain(chain_args(td), d); got = None
except chain.Stop as e:
    got = e.step
check("chain RED: an unassigned IP (0.0.0.0) stops at azure-rule", got, "azure-rule")
td = tmp(); d = Deps(expires=fresh_expires())
rc = chain.run_chain(chain_args(td, old=False), d)
check("chain: without --old the old-box steps are skipped, and the rest runs", (rc, [o for o in order(d) if o in ("fetch", "destroy")], sum(1 for s_ in d.says if "skipped" in s_)), (0, [], 4))
out = io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
    rcm = chain.main(["--new", "x"])
check("chain: missing arguments print the usage and exit 2", rcm, 2)

for t in TEMPS: shutil.rmtree(t, ignore_errors=True)
print("FAILS: %d" % fails)
sys.exit(1 if fails else 0)
