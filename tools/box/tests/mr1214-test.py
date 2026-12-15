#!/usr/bin/env python3
"""Tests of the mr1214 latency attribution job (tools/box/jobs/mr1214-latency, tests/load/attrib.py, #2549). No network, no Cloudflare, no Azure, no Vultr.
  python3 -I tools/box/tests/mr1214-test.py          (box-test.py runs it, so CI does)
They prove the decision paths (the shares add up, the join, the guards refuse), not the live artifact: the first real run is the proof. Each guard test has a
control that shows the same code PASSES with the right input, so a guard that always refuses would not pass."""
import concurrent.futures, importlib.util, json, os, re, shutil, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
JD = os.path.join(HERE, "..", "jobs", "mr1214-latency")
fails = 0


def check(name, got, want):
    global fails
    if got == want:
        print("PASS " + name)
    else:
        print("FAIL %s: got [%s], want [%s]" % (name, got, want)); fails += 1


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    return m


att = load("attrib", os.path.join(HERE, "..", "..", "..", "tests", "load", "attrib.py"))
lat = load("lat_cf", os.path.join(JD, "lat_cf.py"))
read = lambda n: open(os.path.join(JD, n)).read()
JOB, PREP, UNT = read("job.sh"), read("prep.sh"), read("untrusted.sh")

# ---- attrib: Server-Timing, parts, bands
st = att.server_timing('object;dur=900, inbox;dur=20, queue;dur=600;desc="ahead 3", in;dur=850, outbox;dur=30, boot;dur=0;desc="boot 0", php;dur=200;desc="x", db;dur=50;desc="9 statements"')
check("server-timing: queue, ahead, db", (st["queue"], st["ahead"], st["db"]), (600.0, 3, 50.0))
row_b = {"total": 1.2, "ttfb": 1.1, "hdr": {"server-timing": 'object;dur=900, inbox;dur=20, queue;dur=600;desc="ahead 3", in;dur=850, outbox;dur=30, boot;dur=0, php;dur=200, db;dur=50'}}
p = att.parts_of(row_b, 0.1)
check("b row: source", p["source"], "b-st")
check("b row: parts sum to the total", round(sum(p[k] for k in att.PARTS), 6), 1.2)
check("b row: php excludes db", round(p["php"], 3), 0.15)
check("b row: hop is object minus in", round(p["hop"], 3), 0.05)
row_a = {"total": 2.0, "ttfb": 1.9, "hdr": {}, "perf": {"lockWaitMs": 800, "bootWaitMs": 300, "phpMs": 500, "dbMs": 200}}
p = att.parts_of(row_a, 0.1)
check("a row: source", p["source"], "a-log")
check("a row: parts sum to the total", round(sum(p[k] for k in att.PARTS), 6), 2.0)
check("a row: queue is lockWaitMs", p["queue"], 0.8)
row_over = {"total": 1.0, "ttfb": 1.0, "hdr": {}, "perf": {"lockWaitMs": 900, "bootWaitMs": 900, "phpMs": 0, "dbMs": 0}}
p = att.parts_of(row_over, 0.1)
check("a row whose parts exceed the total: unattributed is never negative, and over is reported", (p["unattributed"] >= 0, p["over"] > 0), (True, True))
p = att.parts_of({"total": 0.3, "ttfb": 0.25, "hdr": {}}, 0.1)
check("a row with no timing source: source none, the server time is unattributed", (p["source"], round(p["unattributed"], 3)), ("none", 0.15))
rows = []
for i in range(100):
    t = 1.0 + i / 100.0
    rows.append(dict(att.parts_of({"total": t, "ttfb": t, "hdr": {}, "perf": {"lockWaitMs": 500, "bootWaitMs": 0, "phpMs": 300, "dbMs": 100}}, 0.1), total=t))
b = att.band(rows, 40, 60)
check("band: the shares add to 1", round(sum(b["shares"].values()), 3), 1.0)
check("pctl nearest rank", (att.pctl([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), att.pctl([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)), (5, 10))
rep = att.cell_report([dict(r_, code=200, hdr={}, ttfb=r_["total"]) for r_ in [{"total": 0.5}] * 3], 0.1)
check("cell_report: counts and status", (rep["n"], rep["errors"], rep["status"]), (3, 0, {"200": 3}))
rep = att.cell_report([{"total": 0.5, "ttfb": 0.5, "code": 200, "hdr": {}}, {"total": 0.1, "ttfb": 0.1, "code": 500, "hdr": {}}, {"total": 0.0, "ttfb": None, "code": "EXC", "hdr": {}}], 0.1)
check("cell_report: errors are counted by status and kept out of the shares", (rep["ok"], rep["errors"], rep["status"].get("500"), rep["status"].get("EXC")), (1, 2, 1, 1))

# ---- the join: a perf line anywhere in a logs answer, as a dict or as a JSON string; a row with no line stays unjoined
answer = {"result": {"events": {"events": [{"source": {"m": "perf", "id": "a1", "lockWaitMs": 7}}, {"message": json.dumps({"m": "perf", "id": "a2", "lockWaitMs": 9})}, {"source": {"m": "other", "id": "a3"}}]}}}
found = {x["id"] for x in att.perf_lines(answer)}
check("perf_lines finds a dict line and a string line, not another event", found, {"a1", "a2"})
d = tempfile.mkdtemp(prefix="mr1214t.")
try:
    raw, logs, out = (os.path.join(d, n) for n in ("raw.jsonl", "logs.jsonl", "joined.jsonl"))
    open(raw, "w").write("\n".join(json.dumps(r) for r in [{"id": "a1", "total": 1, "cls": "guest-uncached"}, {"id": "zz", "total": 1}, {"total": 1}]) + "\n")
    open(logs, "w").write(json.dumps(answer) + "\n")
    att.run_join(type("A", (), {"raw": raw, "logs": logs, "out": out}))
    j = [json.loads(l) for l in open(out)]
    check("join: the row with a matching id has perf, the others do not", ("perf" in j[0], "perf" in j[1], "perf" in j[2]), (True, False, False))
    check("join: lockWaitMs carried", j[0]["perf"]["lockWaitMs"], 7)
finally:
    shutil.rmtree(d, ignore_errors=True)

# ---- lat_cf: owned names, the host and the account guards refuse before any call
check("owned: mr1214l- and pf-sa-mr1214l-", [lat.owned(n) for n in ("mr1214l-a20", "pf-sa-mr1214l-a20-media", "mr1214l-hd100")], [True, True, True])
check("owned: a resident, another lane, and a bare prefix are not", [lat.owned(n) for n in ("wp-dispatch", "mr1214p-a", "mr1214w-b", "mr1214l-", "pf-sa-other", "xmr1214l-a")], [False] * 6)
env = dict(os.environ, CLOUDFLARE_API_TOKEN="x" * 30, CLOUDFLARE_ACCOUNT_ID="32ce15b8" + "0" * 24, PWV="p" * 20)
def lat_run(*args, env_=env):
    return subprocess.run([sys.executable, "-I", os.path.join(JD, "lat_cf.py")] + list(args), env=env_, capture_output=True, text=True, timeout=60)
good = ["--host", "rc1212-mysql.mysql.database.azure.com", "--port", "3306", "--database", "d", "--user", "u", "--password-env", "PWV", "--ca-id", "a" * 32, "--made-file", "/nonexistent/x"]
bad_host = list(good); bad_host[1] = "rc1212-mysql.mysql.database.azure.com.evil.example"
r = lat_run("hyperdrive-create", "mr1214l-hd20", *bad_host)
check("hyperdrive-create: a host that is not the exact sprint host is refused before any call", (r.returncode != 0, "not the sprint host" in r.stderr + r.stdout), (True, True))
r = lat_run("hyperdrive-create", "wp-resident", *good)
check("hyperdrive-create: a name that is not owned is refused", (r.returncode != 0, "not an owned name" in r.stderr + r.stdout), (True, True))
r = lat_run("hyperdrive-create", "mr1214l-hd20", *good, env_=dict(env, CLOUDFLARE_ACCOUNT_ID="b7fc7545" + "0" * 24))
check("any command: an account other than 32ce15b8 is refused", (r.returncode != 0, "32ce15b8" in r.stderr + r.stdout), (True, True))
r = lat_run("r2-delete", "resident-bucket")
check("r2-delete: a bucket that is not owned is refused", (r.returncode != 0, "not an owned bucket" in r.stderr + r.stdout), (True, True))

UUID = "f15150c1-86d4-44b1-82f3-b70ad2ce4b77"
check("ca id: the UUID with dashes is accepted, and so is 32 hex", (lat.ca_id_ok(UUID), lat.ca_id_ok("a" * 32)), (True, True))
check("ca id: malformed ids are refused", [lat.ca_id_ok(v) for v in ("", "a" * 31, UUID.upper(), UUID[:-1], UUID + "0", UUID.replace("-", "_"), "g" * 32, None)], [False] * 8)
good_uuid = list(good); good_uuid[-3] = UUID
r = lat_run("hyperdrive-create", "mr1214l-hd20", *good_uuid, env_=dict(env, CLOUDFLARE_API_TOKEN=""))
check("hyperdrive-create control: a UUID CA id passes the id check (it stops later, at the missing token)", ("CA id" in r.stderr, "CLOUDFLARE_API_TOKEN is not set" in r.stderr), (False, True))
bad_ca = list(good); bad_ca[-3] = "not-a-uuid"
r = lat_run("hyperdrive-create", "mr1214l-hd20", *bad_ca)
check("hyperdrive-create: a malformed CA id is refused before any call", (r.returncode != 0, "CA id is not a UUID" in r.stderr), (True, True))

# ---- job.sh: the real file under bash with BOX_ROOT in a temp dir. python3 is a stub that exits 7, so nothing here can reach a network.
def find_bash():
    for c in ("/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/usr/bin/bash", "/bin/bash", shutil.which("bash") or ""):
        if c and os.path.exists(c):
            v = subprocess.run([c, "-c", "echo ${BASH_VERSINFO[0]}"], capture_output=True, text=True).stdout.strip()
            if v.isdigit() and int(v) >= 4: return c
BASH = find_bash()
check("a bash 4+ is available", BASH is not None, True)

def run_job(configs, creds, run="w1", job=JOB):
    root = tempfile.mkdtemp(prefix="mr1214j.")
    try:
        os.makedirs(os.path.join(root, "pf")); os.makedirs(os.path.join(root, "bin"))
        stub = os.path.join(root, "bin", "python3"); open(stub, "w").write("#!/bin/sh\nexit 7\n"); os.chmod(stub, 0o755)
        open(os.path.join(root, "creds.env"), "w").write(creds)
        jp = os.path.join(root, "job.sh"); open(jp, "w").write(job.replace("__RUN__", run).replace("__CONFIGS__", configs))
        e = dict(os.environ, BOX_ROOT=root, BOX_PFJOB_WORK=os.path.join(root, "work"), PATH=os.path.join(root, "bin") + ":" + os.environ["PATH"])
        p = subprocess.run([BASH, jp], env=e, capture_output=True, text=True, timeout=120)
        logf = os.path.join(root, "job.raw")
        return p.returncode, (open(logf).read() if os.path.exists(logf) else "") + p.stdout + p.stderr, root
    finally:
        pass

ACCT = "32ce15b8" + "0" * 24
HOST = "rc1212-mysql.mysql.database.azure.com"
def creds(host=HOST, acct=ACCT, extra=""):
    return "CLOUDFLARE_API_TOKEN=tok0123456789abcdef\nCLOUDFLARE_ACCOUNT_ID=%s\nAZ_MYSQL_HOST=%s\nHD_CA_CERT_ID=%s\nC20_USER=mr1214lc20\nC20_PASSWORD=pw0123456789abcdef\nC20_DATABASE=mr1214ldb20\n%s" % (acct, host, "a" * 32, extra)  # planted fake, gitleaks:allow
if BASH:
    rc, out, root = run_job("a-c20", creds())
    check("job control: with the exact host and the right account it gets past the guards and stops at the first step (the stub python3 exit 7)", (rc, "STEP 1 token-check FAILED" in out), (22, True))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("a-c20", creds(host=HOST + ".evil.example"))
    check("job: a database host that is not the exact sprint host stops it before any step (exit 23)", (rc, "STEP 1" in out, "exact sprint host" in out), (23, False, True))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("a-c20", creds(acct="b7fc7545" + "0" * 24))
    check("job: an account that is not 32ce15b8 stops it before any step (exit 23)", (rc, "STEP 1" in out), (23, False))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("a-c20", creds(extra="STRAY_KEY=1\n"))
    check("job: a key outside the fixed list stops it before any step", ("CHECK: creds.env line" in out and "not in the fixed list" in out, "STEP 1" in out), (True, False))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("a-c20", creds().replace("C20_DATABASE=mr1214ldb20\n", ""))
    check("job: a missing key stops it before any step", ("creds.env lacks the key C20_DATABASE" in out, "STEP 1" in out), (True, False))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("a-c20 prod", creds())
    check("job: a CONFIGS name that is not a-c20, a-c100 or b is refused (exit 9)", rc, 9)
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("b", "CLOUDFLARE_API_TOKEN=tok0123456789abcdef\nCLOUDFLARE_ACCOUNT_ID=%s\n" % ACCT)  # planted fake, gitleaks:allow
    check("job control: the b window needs no database key and gets past the guards", (rc, "STEP 1 token-check FAILED" in out), (22, True))
    shutil.rmtree(root, ignore_errors=True)
    ph_root = tempfile.mkdtemp(prefix="mr1214j.")
    try:
        r = subprocess.run([BASH, os.path.join(JD, "job.sh")], capture_output=True, text=True, timeout=30, env=dict(os.environ, BOX_ROOT=ph_root))
    finally:
        shutil.rmtree(ph_root, ignore_errors=True)
    check("job: the unfilled __RUN__ placeholder is refused (exit 9)", r.returncode, 9)
    r = subprocess.run([BASH, os.path.join(JD, "prep.sh")], capture_output=True, text=True, timeout=30)
    check("prep: the unfilled __PF_SHA__ placeholder is refused (exit 9)", r.returncode, 9)
    r = subprocess.run([BASH, os.path.join(JD, "untrusted.sh")], capture_output=True, text=True, timeout=30)
    check("untrusted: the unfilled placeholders are refused (exit 9)", r.returncode, 9)

# ---- the client against a stub WordPress: the guest paths end in a 200 (no 301 timed), and 100 simultaneous logins of ONE user lose sessions
# unless the client logs in one at a time. The stub redirects the way WordPress does and keeps a user's sessions in ONE list that a login reads,
# waits on and writes back (the usermeta race), so a concurrent login loses a token.
import http.server, threading, types
class WpStub(http.server.BaseHTTPRequestHandler):
    sessions = []; guard = threading.Lock(); n = [0]
    REDIR = {"/?p=1": "/hello/", "/?page_id=2": "/about/", "/?cat=1": "/category/x/", "/?feed=rss2": "/feed/"}
    def log_message(self, *a): pass
    def send(self, code, body=b"", extra=()):
        self.send_response(code)
        for k, v in extra: self.send_header(k, v)
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def tok(self):
        for c in (self.headers.get("Cookie") or "").split(";"):
            if c.strip().startswith("wpsess="): return c.strip()[7:]
        return None
    def do_GET(self):
        key = re.sub(r"[&?]nocache=[0-9a-f]+", "", self.path)   # WordPress redirects whatever the cache-buster says
        if key in self.REDIR: return self.send(301, b"", [("Location", self.REDIR[key])])
        if self.path.startswith("/wp-admin/admin-ajax.php"):
            ok = self.tok() in WpStub.sessions
            return self.send(200, b"abc123def4" if ok else b"0")
        if self.path.startswith("/wp-admin/"):
            return self.send(200, b"admin") if self.tok() in WpStub.sessions else self.send(302, b"", [("Location", "/wp-login.php")])
        return self.send(200, b"page")
    def do_POST(self):
        ln = int(self.headers.get("Content-Length") or 0); self.rfile.read(ln)
        if self.path.startswith("/wp-login.php"):
            with WpStub.guard: WpStub.n[0] += 1; t = "t%d" % WpStub.n[0]
            cur = list(WpStub.sessions); time.sleep(0.05); WpStub.sessions = cur + [t]   # read, wait, write back: a concurrent login is lost
            return self.send(302, b"", [("Location", "/wp-admin/"), ("Set-Cookie", "wpsess=%s; Path=/" % t)])
        return self.send(201, b"{}") if (self.tok() in WpStub.sessions and self.headers.get("X-WP-Nonce") == "abc123def4") else self.send(403, b"{}")
import time
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), WpStub); threading.Thread(target=srv.serve_forever, daemon=True).start()
SITE = "http://127.0.0.1:%d" % srv.server_address[1]
W = tempfile.mkdtemp(); admf = os.path.join(W, "adm.json"); open(admf, "w").write(json.dumps({"user": "admin", "password": "pw"}))
def cellargs(cls, users, raw, **kw):
    return types.SimpleNamespace(site=SITE, cfg="stub", cls=cls, users=users, seconds=2.0, rep=1, phase="warm", raw=raw, errlog="", token_file="", admin_file=admf, max_requests=kw.get("max_requests", 0))
def codes(raw): return sorted(set(str(json.loads(l)["code"]) for l in open(raw) if json.loads(l).get("cls") != "cell-window"))
check("stub control: the old guest paths DO answer 301 (so a 301 in a cell would show)", sorted(set(att.req(att.opener(), SITE, p)["code"] for p in att.PLAIN_PATHS)), [200, 301])
check("resolve_paths: every kept path is a 200 page and none is a redirect", sorted(att.resolve_paths(SITE, att.PLAIN_PATHS)), ["/", "/?s=hello", "/about/", "/category/x/", "/feed/", "/hello/"])
raw = os.path.join(W, "g.jsonl"); att.run_cell(cellargs("guest-cached", 3, raw, max_requests=60))
check("guest-cached cell: every timed row is a 200 (no 301)", codes(raw), ["200"])
raw = os.path.join(W, "gu.jsonl"); att.run_cell(cellargs("guest-uncached", 3, raw, max_requests=60))
check("guest-uncached cell: every timed row is a 200 (no 301)", codes(raw), ["200"])
check("cell_report: a 301 or a 302 is an error, never a timed row", (att.cell_report([{"code": 301, "total": 0.1, "ttfb": 0.1, "hdr": {}}, {"code": 302, "total": 0.1, "ttfb": 0.1, "hdr": {}}, {"code": 200, "total": 0.1, "ttfb": 0.1, "hdr": {}}], 0.0)["errors"]), 2)
# the race: the same 12 logins at once lose sessions (control), one at a time lose none
WpStub.sessions = []
with concurrent.futures.ThreadPoolExecutor(12) as ex: conc = list(ex.map(lambda _: att.login(SITE, "admin", "pw"), range(12)))
lost = sum(1 for o in conc if o is None or not att.nonce_holds(SITE, o))
check("stub control: 12 simultaneous logins of one user lose sessions (the failure the client must avoid)", lost > 0, True)
WpStub.sessions = []
ses = att.login_all(SITE, ("admin", "pw"), 12)
check("login_all: 12 sessions, none lost", (len(ses), sum(1 for o in ses if o is None)), (12, 0))
WpStub.sessions = []
raw = os.path.join(W, "rw.jsonl"); att.run_cell(cellargs("rest-write", 12, raw, max_requests=48))
check("rest-write cell at 12 clients: every row is a 201 (no 403 from a lost session)", codes(raw), ["201"])
WpStub.sessions = []
raw = os.path.join(W, "ap.jsonl"); att.run_cell(cellargs("admin-page", 12, raw, max_requests=48))
check("admin-page cell at 12 clients: every row is a 200 (no redirect to the login)", codes(raw), ["200"])
check("session_ok: the nonce 0 and an empty nonce are not a session", (att.session_ok(types.SimpleNamespace(nonce="0")), att.session_ok(types.SimpleNamespace(nonce="")), att.session_ok(types.SimpleNamespace(nonce="abc123def4"))), (False, False, True))
# the worker part closes the Worker's own time outside boot and php; a row without wallMs keeps it at zero
pw = att.parts_of({"total": 2.0, "ttfb": 1.9, "hdr": {}, "perf": {"lockWaitMs": 100, "bootWaitMs": 200, "phpMs": 800, "dbMs": 300, "wallMs": 1200}}, 0.1)
check("a row with wallMs: worker is wall minus boot minus php", round(pw["worker"], 3), 0.2)
check("a row with wallMs: the parts still sum to the total", round(sum(pw[k] for k in att.PARTS), 6), 2.0)
check("a row without wallMs: worker is zero", att.parts_of(row_a, 0.1)["worker"], 0.0)
shutil.rmtree(W, ignore_errors=True)

# ---- text rules over the files of the job
ALL = {"job.sh": JOB, "prep.sh": PREP, "untrusted.sh": UNT, "lat_cf.py": read("lat_cf.py"), "attrib.py": open(os.path.join(HERE, "..", "..", "..", "tests", "load", "attrib.py")).read()}
live = "pf-" + "mysql-test"
check("no file names the live database server", [n for n, t in ALL.items() if live in t or "mysql%2Dtest" in t.lower()], [])
check("no file touches another lane prefix or a zone", [n for n, t in ALL.items() if re.search(r"mr1214[pw]-|ZONE_ID|zone_id", t)], [])
check("no em or en dash in any file", [n for n, t in ALL.items() if chr(0x2014) in t or chr(0x2013) in t], [])
check("the job never passes a secret on a command line: no password or token variable in a curl or node argv", [n for n, t in ALL.items() if re.search(r"--password[= ]\\$|-p\\$\\{?[A-Z]", t)], [])
check("job.sh: every name it builds starts with mr1214l-", sorted(set(re.findall(r"NAME=(\S+?);", JOB))), ["mr1214l-a100", "mr1214l-a20", "mr1214l-b"])
check("job.sh: the two Hyperdrive names", sorted(set(re.findall(r"hn=(mr1214l-hd\d+);", JOB))), ["mr1214l-hd100", "mr1214l-hd20"])
print("FAILS: %d" % fails)
sys.exit(1 if fails else 0)
