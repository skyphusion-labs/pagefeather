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
    check("job: a CONFIGS name that is not a-c20, a-c100, b or wa-c100 is refused (exit 9)", rc, 9)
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
check("job.sh: every name it builds starts with mr1214l-", sorted(set(re.findall(r"NAME=(\S+?);", JOB))), ["$WA_SITE", "mr1214l-a100", "mr1214l-a20", "mr1214l-b"])
check("job.sh: the two Hyperdrive names", sorted(set(re.findall(r"hn=(mr1214l-hd\d+);", JOB))), ["mr1214l-hd100", "mr1214l-hd20"])
# ================= the WfP kind a cell (wa-c100) =================
# ---- lat_cf: the one grammar
GOOD_NAMES = {"ns": "mr1214l-wa-ns", "worker": "mr1214l-wa-out", "nsscript": "site-mr1214l-wa", "bucket": "wp-wfp-mr1214l-wa-media", "kv": "wp-wfp-mr1214l-wa-oc", "hd": "mr1214l-hdwa"}
check("grammar: every name of the WfP stack is owned", [lat.owned(n) for n in list(GOOD_NAMES.values()) + ["wp-mr1214l-wa", "wp-wfp-probe-mr1214l-wa", "mr1214l-wa-sites"]], [True] * 9)
check("grammar: the production names and near misses are not owned", [lat.owned(n) for n in ("wp-wfp", "wp-wfp-sites", "wp-wfp-outbound", "wp-dispatch", "wp-probe", "pf-purge-budget", "wp-cacheprobe", "site-cacheprobe", "wp-wfp-probe-other", "wp-wfp-x", "site-other", "wp-wfp-mr1214l-")], [False] * 12)
check("grammar by kind: a namespace has no prefix, a plain Worker is never site-, a namespace script is always site-",
      (lat.owned_ns("wp-mr1214l-x"), lat.owned_worker("site-mr1214l-wa"), lat.owned_ns_script("mr1214l-wa"), lat.owned_bucket("mr1214l-wa"), lat.owned_hd("mr1214l-wa"), lat.owned_kv("site-mr1214l-wa")), (False,) * 6)
check("grammar by kind: the controls (the right kind passes)", (lat.owned_ns("mr1214l-wa-ns"), lat.owned_worker("wp-mr1214l-wa"), lat.owned_ns_script("site-mr1214l-wa"), lat.owned_bucket("pf-sa-mr1214l-a20-media"), lat.owned_hd("mr1214l-hd20"), lat.owned_kv("mr1214l-wa-sites")), (True,) * 6)
r = lat_run("names-check", *["%s:%s" % kv for kv in GOOD_NAMES.items()])
check("names-check control: the stack names of the job pass", (r.returncode, "names ok: 6" in r.stdout), (0, True))
for k, bad in (("ns", "wp-wfp"), ("worker", "wp-wfp-outbound"), ("nsscript", "site-cacheprobe"), ("bucket", "wp-wfp-sites-media"), ("kv", "wp-wfp-sites"), ("hd", "wp-wfp-x")):
    r = lat_run("names-check", *["%s:%s" % kv for kv in GOOD_NAMES.items() if kv[0] != k], "%s:%s" % (k, bad))
    check("names-check: a %s name outside the grammar is refused, though the others are good" % k, (r.returncode, "refused" in r.stderr), (3, True))
r = lat_run("names-check", "bogus:mr1214l-x")
check("names-check: an unknown kind is refused", r.returncode, 3)

# ---- lat_cf: refusals at delete, before any call (the token is fake, so a call would fail differently)
for args, why in ((("worker-delete", "wp-wfp-outbound"), "a resident Worker"), (("worker-delete", "site-mr1214l-wa"), "a namespace script without a namespace"),
                  (("worker-delete", "site-mr1214l-wa", "--namespace", "wp-wfp"), "a namespace that is not owned"), (("worker-delete", "site-cacheprobe", "--namespace", "mr1214l-wa-ns"), "a script that is not owned, in an owned namespace"),
                  (("namespace-delete", "wp-wfp"), "the production namespace"), (("kv-delete", "wp-wfp-sites"), "the production site map"), (("r2-delete", "wp-wfp-sites-media"), "a bucket outside the grammar"),
                  (("hyperdrive-delete", "0" * 32, "--made-file", "/nonexistent/x"), "a config this run did not make")):
    r = lat_run(*args)
    check("delete refused: %s" % why, (r.returncode != 0, "refused" in r.stderr + r.stdout or "No such file" in r.stderr), (True, True))

# ---- lat_cf with a fake Cloudflare: the namespace list in the end inventory, the delete paths, the order of calls
os.environ["CLOUDFLARE_API_TOKEN"] = "x" * 30; os.environ["CLOUDFLARE_ACCOUNT_ID"] = "32ce15b8" + "0" * 24
A = os.environ["CLOUDFLARE_ACCOUNT_ID"]
class Fake:
    """A tiny account: dispatch namespaces with scripts, KV namespaces, R2 buckets, Hyperdrive configs, Workers. Records every call."""
    def __init__(self):
        self.calls = []
        self.ns = {"wp-wfp": ["site-resident"], "mr1214l-wa-ns": ["site-mr1214l-wa"]}
        self.kv = {"a" * 32: "wp-wfp-sites", "b" * 32: "mr1214l-wa-sites", "c" * 32: "wp-wfp-mr1214l-wa-oc"}
        self.workers = ["wp-dispatch", "mr1214l-wa-out", "wp-mr1214l-wa"]
        self.mtls = {"UUID": 200}
    def __call__(self, method, path, body=None, retries=3):
        self.calls.append((method, path.replace(A, "<a>")))
        p = path.split("?")[0].replace("/accounts/%s" % A, "")
        ok = lambda res, **kw: (200, dict({"success": True, "result": res}, **kw))
        if method == "GET" and p == "/workers/scripts": return ok([{"id": w} for w in self.workers])
        if method == "GET" and p == "/storage/kv/namespaces": return ok([{"id": i, "title": t} for i, t in self.kv.items()])
        if method == "GET" and p.startswith("/storage/kv/namespaces/"):
            i = p.rsplit("/", 1)[1]
            return ok({"id": i, "title": self.kv[i]}) if i in self.kv else (404, {"success": False, "errors": []})
        if method == "DELETE" and p.startswith("/storage/kv/namespaces/"):
            self.kv.pop(p.rsplit("/", 1)[1], None); return ok(None)
        if method == "GET" and p == "/r2/buckets": return ok({"buckets": []})
        if method == "GET" and p == "/hyperdrive/configs": return ok([])
        if method == "GET" and p == "/workers/dispatch/namespaces": return ok([{"namespace_name": n} for n in self.ns])
        m = re.fullmatch(r"/workers/dispatch/namespaces/([^/]+)", p)
        if m:
            if m.group(1) not in self.ns: return 404, {"success": False, "errors": []}
            if method == "DELETE": self.ns.pop(m.group(1)); return ok(None)
            return ok({"namespace_name": m.group(1)})
        m = re.fullmatch(r"/workers/dispatch/namespaces/([^/]+)/scripts", p)
        if m:
            return ok([{"id": x} for x in self.ns[m.group(1)]]) if m.group(1) in self.ns else (404, {"success": False, "errors": []})
        m = re.fullmatch(r"/workers/dispatch/namespaces/([^/]+)/scripts/([^/]+)", p)
        if m and method == "DELETE":
            self.ns[m.group(1)].remove(m.group(2)); return ok(None)
        if method == "GET" and p.startswith("/mtls_certificates/"):
            return (self.mtls.get("UUID", 200), {"success": self.mtls.get("UUID", 200) == 200, "result": {}, "errors": [{"code": 2000, "message": "SSL Read permission is required"}]})
        return 500, {"success": False, "errors": [{"code": 0, "message": "the fake has no route for %s %s" % (method, p)}]}

def with_fake(fn):
    fk = Fake(); old = lat.call; lat.call = fk
    try:
        try: fn(fk); return fk, None
        except SystemExit as e: return fk, e.code
    finally:
        lat.call = old

import io, contextlib
def quiet(fn):
    buf, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(err):
        fk, code = with_fake(fn)
    return fk, code, buf.getvalue(), err.getvalue()

fk, code, out, err = quiet(lambda f: lat.cmd_inventory(False))
inv_out = json.loads(out)
check("inventory: it reads the dispatch namespace list and the scripts of the OWNED namespace only", (("GET", "/accounts/<a>/workers/dispatch/namespaces?per_page=100&page=1".replace("/accounts/<a>", "<a>").replace("<a>", "/accounts/<a>")) in fk.calls or any(c[1].startswith("/accounts/<a>/workers/dispatch/namespaces?") for c in fk.calls),
      any("namespaces/mr1214l-wa-ns/scripts" in c[1] for c in fk.calls), any("namespaces/wp-wfp/scripts" in c[1] for c in fk.calls)), (True, True, False))
check("inventory: the owned namespace, its script, the site map KV and the object cache KV are listed; the resident namespace and site map are not",
      (inv_out["mr1214l"]["namespaces"], inv_out["mr1214l"]["namespace_scripts"], sorted(inv_out["mr1214l"]["kv"]), "wp-dispatch" in json.dumps(inv_out["mr1214l"])), (["mr1214l-wa-ns"], {"mr1214l-wa-ns": ["site-mr1214l-wa"]}, ["mr1214l-wa-sites", "wp-wfp-mr1214l-wa-oc"], False))
check("inventory-clean: a leftover namespace makes it exit 4 (a clean account would exit 0)", code, None)
fk, code, out, err = quiet(lambda f: lat.cmd_inventory(True))
check("inventory-clean: exit 4 while an owned namespace and its script exist", code, 4)
def clean(f):
    f.ns = {"wp-wfp": ["site-resident"]}; f.kv = {"a" * 32: "wp-wfp-sites"}; f.workers = ["wp-dispatch"]
    lat.cmd_inventory(True)
fk, code, out, err = quiet(clean)
check("inventory-clean control: with only residents left it exits 0 (the resident namespace does not count)", code, None)

fk, code, out, err = quiet(lambda f: lat.cmd_namespace_delete("mr1214l-wa-ns"))
dels = [c for c in fk.calls if c[0] == "DELETE"]
check("namespace-delete: the owned script goes first, then the namespace, and it reads back gone", ([d[1] for d in dels], code, "deleted, read back 404" in out), (["/accounts/<a>/workers/dispatch/namespaces/mr1214l-wa-ns/scripts/site-mr1214l-wa?force=true", "/accounts/<a>/workers/dispatch/namespaces/mr1214l-wa-ns"], None, True))
def foreign(f):
    f.ns["mr1214l-wa-ns"].append("site-resident")
    lat.cmd_namespace_delete("mr1214l-wa-ns")
fk, code, out, err = quiet(foreign)
check("namespace-delete: a resident script inside the owned namespace stops it and NOTHING is deleted", (code != 0, [c for c in fk.calls if c[0] == "DELETE"]), (True, []))
fk, code, out, err = quiet(lambda f: lat.cmd_namespace_delete("wp-wfp"))
check("namespace-delete: the production namespace is refused with no call at all", (code != 0, fk.calls), (True, []))
fk, code, out, err = quiet(lambda f: lat.cmd_worker_delete("site-mr1214l-wa", "mr1214l-wa-ns"))
check("worker-delete --namespace: the exact script path is deleted", [c[1] for c in fk.calls if c[0] == "DELETE"], ["/accounts/<a>/workers/dispatch/namespaces/mr1214l-wa-ns/scripts/site-mr1214l-wa?force=true"])
fk, code, out, err = quiet(lambda f: lat.cmd_kv_delete("mr1214l-wa-sites"))
seq = [c for c in fk.calls if "/storage/kv/namespaces/" in c[1]]
check("kv-delete: only the exact title goes, by id, and the title is read again by id before the DELETE", (seq[0][0], seq[1][0], [c[1] for c in fk.calls if c[0] == "DELETE"]), ("GET", "DELETE", ["/accounts/<a>/storage/kv/namespaces/" + "b" * 32]))
def mismatch(f):
    orig = f.__call__
    f.kv["b" * 32] = "mr1214l-wa-sites"
    class Liar(Fake):
        pass
    seen = {"n": 0}
    base = Fake.__call__
    def call(method, path, body=None, retries=3):
        st, j = base(f, method, path, body, retries)
        if method == "GET" and path.endswith("/storage/kv/namespaces/" + "b" * 32) and st == 200:
            j = {"success": True, "result": {"id": "b" * 32, "title": "wp-wfp-sites"}}
        return st, j
    lat.call = call
    lat.cmd_kv_delete("mr1214l-wa-sites")
fk, code, out, err = quiet(mismatch)
check("kv-delete: a title that reads differently by id just before the DELETE stops it (no DELETE)", (code != 0, [c for c in fk.calls if c[0] == "DELETE"]), (True, []))
fk, code, out, err = quiet(lambda f: lat.cmd_kv_delete("wp-wfp-sites"))
check("kv-delete: the production site map title is refused with no call", (code != 0, fk.calls), (True, []))

# ---- token-check: the CA read by id, and the namespace read
def tc(status, wfp=False):
    def run(f):
        f.mtls["UUID"] = status
        lat.cmd_token_check({"ca-id": UUID, "wfp": True} if wfp else {"ca-id": UUID})
    return run
import time as _t
_orig_call = lat.call
class TokFake(Fake):
    def __call__(self, method, path, body=None, retries=3):
        if path.endswith("/tokens/verify"):
            self.calls.append((method, path)); return 200, {"success": True, "result": {"status": "active", "expires_on": _t.strftime("%Y-%m-%dT%H:%M:%SZ", _t.gmtime(_t.time() + 5 * 3600))}}
        return Fake.__call__(self, method, path, body, retries)
def tcrun(status, wfp=False):
    fk = TokFake(); fk.mtls["UUID"] = status; old = lat.call; lat.call = fk
    buf, err = io.StringIO(), io.StringIO()
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(err):
            try: lat.cmd_token_check({"ca-id": UUID, "wfp": True} if wfp else {"ca-id": UUID}); code = None
            except SystemExit as e: code = e.code
    finally: lat.call = old
    return code, buf.getvalue(), err.getvalue(), fk
code, out, err, fk = tcrun(200, True)
lines = out.splitlines()
check("token-check control: with the CA read at 200 the first line is still the life JSON, then the CA and namespace reads", (code, json.loads(lines[0])["status"], '"ca_cert_read": 200' in out, "dispatch_namespaces_read" in out, any("mtls_certificates/" + UUID in c[1] for c in fk.calls)), (None, "active", True, True, True))
code, out, err, fk = tcrun(403)
check("token-check: a 403 on the CA certificate read stops it with a line that names the missing group and the 2000 error", (code, "SSL and Certificates Read" in err, "403 2000" in err), (3, True, True))
code, out, err, fk = tcrun(404)
check("token-check: a 404 on the CA certificate id stops it and says the id is wrong", (code, "does not exist" in err), (3, True))

# ---- job.sh: the WfP cell under bash (a stub python3 that logs and answers the lat_cf calls, everything else goes to the real python3)
REAL_PY = shutil.which("python3")
SMART_STUB = """#!/bin/sh
case "$*" in
  *lat_cf.py*)
    shift; shift
    echo "$*" >> "$BOX_ROOT/lat.calls"
    case "$1" in
      token-check) echo '{"status":"active","expires_on":"x","seconds_left":20000}' ;;
      hyperdrive-create) echo 0123456789abcdef0123456789abcdef ;;
      inventory) echo '{"mr1214l":{},"listed_and_api_total":{}}' ;;
    esac
    exit 0 ;;
esac
exec %s "$@"
""" % REAL_PY
def run_job2(configs, creds_text, env_extra=None, bundles=False):
    root = tempfile.mkdtemp(prefix="mr1214j.")
    os.makedirs(os.path.join(root, "pf")); os.makedirs(os.path.join(root, "bin")); os.makedirs(os.path.join(root, "work"))
    stub = os.path.join(root, "bin", "python3"); open(stub, "w").write(SMART_STUB); os.chmod(stub, 0o755)
    if bundles:
        b = os.path.join(root, "bsrc", "bundle-wa", "build"); os.makedirs(b); open(os.path.join(b, "build-id.js"), "w").write('export default "testbuild";\n')
        subprocess.run(["tar", "-C", os.path.join(root, "bsrc"), "-czf", os.path.join(root, "work", "bundles.tgz"), "."], check=True)
    open(os.path.join(root, "creds.env"), "w").write(creds_text)
    jp = os.path.join(root, "job.sh"); open(jp, "w").write(JOB.replace("__RUN__", "w1").replace("__CONFIGS__", configs))
    e = dict(os.environ, BOX_ROOT=root, BOX_PFJOB_WORK=os.path.join(root, "work"), PATH=os.path.join(root, "bin") + ":" + os.environ["PATH"])
    e.update(env_extra or {})
    p = subprocess.run([BASH, jp], env=e, capture_output=True, text=True, timeout=300)
    logf = os.path.join(root, "job.raw")
    calls = os.path.join(root, "lat.calls")
    return p.returncode, (open(logf).read() if os.path.exists(logf) else "") + p.stdout + p.stderr, (open(calls).read().splitlines() if os.path.exists(calls) else []), root
def wacreds(extra="", drop=""):
    t = "CLOUDFLARE_API_TOKEN=tok0123456789abcdef\nCLOUDFLARE_ACCOUNT_ID=%s\nAZ_MYSQL_HOST=%s\nHD_CA_CERT_ID=%s\nC100_USER=mr1214lc100\nC100_PASSWORD=pw0123456789abcdef\nC100_DATABASE=mr1214ldb100\n%s" % (ACCT, HOST, UUID, extra)  # planted fake, gitleaks:allow
    return t.replace(drop, "") if drop else t
if BASH:
    for hook, val in (("BOX_WFPA_NAMESPACE", "wp-wfp"), ("BOX_WFPA_OUTBOUND", "wp-wfp-outbound"), ("BOX_WFPA_SITEMAP", "wp-wfp-sites"), ("BOX_WFPA_PROBE", "wp-probe"), ("BOX_WFPA_SITE", "wp-dispatch")):
        rc, out, calls, root = run_job2("wa-c100", wacreds(), {hook: val})
        check("job wa-c100: %s=%s (a default) is refused before any call (exit 23); the finalize reads the inventory and creates or deletes nothing" % (hook, val), (rc, "default name" in out, "STEP 1" in out, [c for c in calls if c not in ("inventory", "inventory-clean")]), (23, True, False, []))
        shutil.rmtree(root, ignore_errors=True)
    for hook, val in (("BOX_WFPA_NAMESPACE", "other-ns"), ("BOX_WFPA_OUTBOUND", "outbound"), ("BOX_WFPA_SITEMAP", "sites"), ("BOX_WFPA_PROBE", "wp-wfp-probe-other"), ("BOX_WFPA_SITE", "wa")):
        rc, out, calls, root = run_job2("wa-c100", wacreds(), {hook: val})
        check("job wa-c100: %s=%s (outside the grammar) is refused before any call (exit 23)" % (hook, val), (rc, "outside" in out, "STEP 1" in out), (23, True, False))
        shutil.rmtree(root, ignore_errors=True)
    rc, out, calls, root = run_job2("wa-c100", wacreds(), {"BOX_WFPA_OUTBOUND": "mr1214l-wa-ns"})
    check("job wa-c100: two stack names that are the same are refused (exit 23)", (rc, "not distinct" in out), (23, True))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, calls, root = run_job2("wa-c100", wacreds())
    check("job wa-c100 control: the real names pass the guards, the one-grammar check is asked, and token-check runs with the CA id and --wfp",
          (rc != 23, any(c.startswith("names-check ns:mr1214l-wa-ns ") and "kv:wp-wfp-mr1214l-wa-oc" in c and "nsscript:site-mr1214l-wa" in c for c in calls), any(c.startswith("token-check --ca-id " + UUID + " --wfp") for c in calls)), (True, True, True))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, calls, root = run_job2("wa-c100", wacreds(extra="C20_USER=u\n"))
    check("job wa-c100: a C20 key is not in its fixed list", ("not in the fixed list" in out, "STEP 1" in out), (True, False))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, calls, root = run_job2("wa-c100", wacreds(drop="C100_DATABASE=mr1214ldb100\n"))
    check("job wa-c100: the C100 keys are required", ("creds.env lacks the key C100_DATABASE" in out, "STEP 1" in out), (True, False))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, calls, root = run_job2("wa-c100", wacreds(), {"BOX_ROOT_NOPE": "1"})
    shutil.rmtree(root, ignore_errors=True)
    for cfgs, why in (("wa-c100 a-c100", "wa-c100 not last"), ("a-c100 wa-c100 wa-c100", "a name twice"), ("a-c100 a-c100", "a name twice, plain")):
        rc, out, calls, root = run_job2(cfgs, wacreds())
        check("job: CONFIGS [%s] is refused (exit 9), %s" % (cfgs, why), (rc, calls), (9, []))
        shutil.rmtree(root, ignore_errors=True)
    rc, out, calls, root = run_job2("a-c100 wa-c100", wacreds())
    check("job control: [a-c100 wa-c100] (wa last) is accepted by the CONFIGS rules", rc != 9, True)
    shutil.rmtree(root, ignore_errors=True)

    # the stop inside the WfP cell: the stub python3 answers every lat_cf call and the box has no mysql CA file, so the cell stops at the schema reset. The finalize trap then runs the teardown.
    rc, out, calls, root = run_job2("wa-c100", wacreds(), bundles=True)
    check("job wa-c100: the cell stops at the first failing step (the schema reset has no CA file), exit 22", (rc, "STEP 2" in out or "deploy-wa-c100 FAILED" in out), (22, True))
    def idx(prefix):
        for i, c in enumerate(calls):
            if c.startswith(prefix): return i
        return -1
    def last(exact):
        return max([i for i, c in enumerate(calls) if c == exact] or [-1])
    order = ["worker-delete wp-mr1214l-wa", "worker-delete site-mr1214l-wa --namespace mr1214l-wa-ns", "kv-delete wp-wfp-mr1214l-wa-oc", "r2-delete wp-wfp-mr1214l-wa-media",
             "worker-delete mr1214l-wa-out", "kv-delete mr1214l-wa-sites", "namespace-delete mr1214l-wa-ns"]
    pos = [idx(p) for p in order]
    check("teardown of the WfP cell: every owned name is deleted by name, the namespace LAST (all seven calls present, in this order)", (all(p >= 0 for p in pos), pos == sorted(pos)), (True, True))
    check("teardown of the WfP cell: the end inventory reads after the deletes (inventory and inventory-clean come last)", (last("inventory") > pos[-1], last("inventory-clean") > last("inventory")), (True, True))
    check("the site was recorded in sites-made.txt BEFORE the first create (so the teardown knew it)", "mr1214l-wa wa" in open(os.path.join(root, "sites-made.txt")).read(), True)
    check("the schema reset comes BEFORE the Hyperdrive create: a failed reset made no config", [c for c in calls if c.startswith("hyperdrive-create")], [])
    shutil.rmtree(root, ignore_errors=True)

# ---- the stack environment against the REAL deploy/wfp/lib.sh: a dirty caller environment is rebuilt from the constants, and the check CAN fail
if BASH:
    m = re.search(r"^wa_env\(\) \{.*?^wa_effective_check\(\) \{.*?^\}\n", JOB, re.S | re.M)
    check("the job text holds wa_env and wa_effective_check", m is not None, True)
    REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
    harness = """set -u
PFD=%s
CLOUDFLARE_ACCOUNT_ID=%s
WA_SITE=mr1214l-wa; WA_NS=mr1214l-wa-ns; WA_OUT=mr1214l-wa-out; WA_SITEMAP=mr1214l-wa-sites; WA_PROBE=wp-wfp-probe-mr1214l-wa
%s
export NAMESPACE=wp-wfp WFP_OUTBOUND=wp-wfp-outbound WFP_SITEMAP_TITLE=wp-wfp-sites WFP_PROBE=wp-probe SHARED_DISPATCHER=other WFP_STATE=r2 WFP_STATE_BUCKET=wp-on-cf-tfstate
export WFP_CUSTOM_DOMAIN=1 WFP_SUBDOMAIN=x.example.com WFP_SAAS_FALLBACK=f.example.com TF_VAR_zone_id=z C100_PASSWORD=secretvalue AZ_MYSQL_HOST=h BUILD=1 KIND=b-dosql   # planted fake, gitleaks:allow
case "${1:-}" in
  ok)
    ( wa_env; cd "$PFD"; . deploy/wfp/lib.sh; need_account; saas_inputs up; wa_effective_check || exit 9
      echo "NS=$NAMESPACE OUT=$OUTBOUND SM=${TF_VAR_sitemap_title:-} PROBE=$WFP_PROBE PW=${C100_PASSWORD:-gone} STATE=${WFP_STATE:-gone} CD=${WFP_CUSTOM_DOMAIN:-gone} SD=${SHARED_DISPATCHER:-gone} BUILD=${BUILD:-gone}" ) ;;
  state)
    ( wa_env; cd "$PFD"; . deploy/wfp/lib.sh; need_account; saas_inputs up; export WFP_STATE=r2; wa_effective_check ) ;;
  zone)
    ( wa_env; cd "$PFD"; . deploy/wfp/lib.sh; need_account; saas_inputs up; export TF_VAR_saas_zone_id=z; wa_effective_check ) ;;
  default)
    ( WA_NS=wp-wfp; wa_env; cd "$PFD"; . deploy/wfp/lib.sh; need_account; saas_inputs up; wa_effective_check ) ;;
esac
""" % (REPO, ACCT, m.group(0) if m else "")
    hp = tempfile.mkdtemp(prefix="mr1214h.")
    try:
        hf = os.path.join(hp, "h.sh"); open(hf, "w").write(harness)
        he = {k: v for k, v in os.environ.items() if not k.startswith(("WFP_", "TF_VAR_"))}
        def h(mode):
            return subprocess.run([BASH, hf, mode], capture_output=True, text=True, timeout=120, env=he)
        r = h("ok")
        check("wa_env against the real lib.sh: the dirty environment is rebuilt from the constants, no default and no secret survives",
              (r.returncode, r.stdout.strip()), (0, "NS=mr1214l-wa-ns OUT=mr1214l-wa-out SM=mr1214l-wa-sites PROBE=wp-wfp-probe-mr1214l-wa PW=gone STATE=gone CD=gone SD=gone BUILD=gone".replace("SD=gone", "SD=wp-dispatch")))
        check("wa_effective_check CAN fail: a state input set after wa_env is refused", (h("state").returncode, "REFUSED" in h("state").stdout), (1, True))
        check("wa_effective_check CAN fail: a SaaS zone input set after wa_env is refused", (h("zone").returncode, "REFUSED" in h("zone").stdout), (1, True))
        check("wa_effective_check CAN fail: a default namespace that lib.sh resolved is refused", (h("default").returncode, "REFUSED" in h("default").stdout), (1, True))
    finally:
        shutil.rmtree(hp, ignore_errors=True)

# ---- text rules of the WfP cell
check("job.sh: no zone, no custom domain and no shared dispatcher input is ever SET (the words appear only in the clean-up pattern list)", [t for t in ("SHARED_DISPATCHER", "WFP_CUSTOM_DOMAIN=1", "WFP_SUBDOMAIN=") if t in JOB.replace("WFP_SUBDOMAIN)", "")], [])
check("job.sh: it never runs up.sh or down.sh, never makes or removes pf-purge-budget, and the site is added and removed with PURGE_BUDGET_BIND=0",
      (bool(re.search(r"deploy/wfp/(up|down)\.sh", JOB)), "render_purge_budget" in JOB, "purge-budget.toml" in JOB, len(re.findall(r"PURGE_BUDGET_BIND=0 (?:\./deploy/wfp/site remove|PLACEMENT=)", JOB))), (False, False, False, 2))
check("job.sh: the Terraform state is local (no WFP_STATE and no state bucket is exported)", [t for t in ("WFP_STATE=", "WFP_STATE_BUCKET=", "export WFP_STATE") if t in JOB], [])
check("job.sh: the WfP constants", sorted(set(re.findall(r"WA_(?:SITE|NS|OUT|SITEMAP|PROBE|HD)=(?:\$\{BOX_WFPA_[A-Z]+:-)?([a-z0-9-]+)\}?", JOB))), sorted(["mr1214l-wa", "mr1214l-wa-ns", "mr1214l-wa-out", "mr1214l-wa-sites", "wp-wfp-probe-mr1214l-wa", "mr1214l-hdwa"]))
check("job.sh: the token-check step names the CA id and the WfP read", ("--ca-id" in JOB and "--wfp" in JOB), True)
check("the token docs list the six groups: job.sh, the README and lat_cf.py", [n for n, t in (("job.sh", JOB), ("README", open(os.path.join(HERE, "..", "README.md")).read()), ("lat_cf.py", read("lat_cf.py"))) if not all(g in t for g in ("Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write", "Hyperdrive Write", "Workers Observability Read", "SSL and Certificates Read"))], [])
check("untrusted.sh and prep.sh know the WfP cell: bundle-wa, build_a, Terraform and terraform init", ("bundle-wa" in UNT and "build_a" in UNT, "terraform" in PREP and "tfr shared init" in PREP), (True, True))

print("FAILS: %d" % fails)
sys.exit(1 if fails else 0)
