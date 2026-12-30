#!/usr/bin/env python3
"""Offline tests of pc_deploy_row.py (S2-ONE): the row of a plugin whose deploy failed and rolled back. A fake Workers observability API on 127.0.0.1;
no live call, no token. The reply shapes are the ones measured live on 2026-12-03 for pc1202a (s2d: an event row with $metadata.error "Worker exceeded memory
limit."), not a recording of a new run.
    python3 -I tests/plugins/pc_deploy_row_test.py
Every guard has a MUTANT (one edit in a copy of the tree) that must turn this file RED; skipped inside a mutant run (PC_NO_MUTANTS)."""
import http.server, io, json, os, shutil, subprocess, sys, tempfile, threading, contextlib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, HERE)
import pc_deploy_row as D  # noqa: E402
import pc_lib as P  # noqa: E402

fails = 0
def check(name, got, want):
    global fails
    if got == want:
        print("  ok   " + name)
    else:
        print("  FAIL %s: got %r, want %r" % (name, got, want))
        fails += 1

class State:
    replies = []          # one reply (dict or ("raw", status)) per query call; the last repeats
    calls = 0
    auth = []
    bodies = []

def ev(err=None, msg=None, outcome=None):
    md = {"type": "cf-worker"}
    if err: md["error"] = err
    if msg: md["message"] = msg
    r = {"$metadata": md, "timestamp": 1796314941934}
    if outcome: r["$workers"] = {"outcome": outcome}
    return r

def reply(rows):
    return {"success": True, "result": {"events": {"events": rows}}}

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        State.bodies.append(self.rfile.read(n).decode())
        State.auth.append(self.headers.get("Authorization"))
        r = State.replies[min(State.calls, len(State.replies) - 1)]
        State.calls += 1
        if isinstance(r, tuple):
            self.send_response(r[1]); self.end_headers(); self.wfile.write(b"{}"); return
        b = json.dumps(r).encode()
        self.send_response(200); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b)

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
PORT = srv.server_address[1]
T = tempfile.mkdtemp(prefix="pcdr-")
BID = "0123456789ab-e187d5fa1-cd936e8d3-wooprimed"
TOK = "tok-" + "x" * 30
ENVB = {"PC_ACCOUNT_ID": "a" * 32, "PC_SERVICE": "site-pc1202a", "PC_LOG_TOKEN": TOK, "PC_ALLOW_LOCAL": "1", "PC_API_BASE": "http://127.0.0.1:%d" % PORT, "PC_DEPLOY_ROW_WAIT": "0"}

def run(replies, tier="a", slug="classic-editor", build=BID, env=None, wait=None, sleeps=None):
    State.replies, State.calls, State.auth, State.bodies = replies, 0, [], []
    out = os.path.join(T, "rows-%d.jsonl" % len(os.listdir(T)))
    e = dict(ENVB, **(env or {}))
    if wait is not None: e["PC_DEPLOY_ROW_WAIT"] = str(wait)
    clock = [1000.0]
    def now(): return clock[0]
    def sleep(s):
        clock[0] += s
        if sleeps is not None: sleeps.append(s)
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        rc = D.main(["--slug", slug, "--tier", tier, "--build-id", build, "--since-ms", "1796314900000", "--out", out], env=e, now=now, sleep=sleep)
    rows = [json.loads(l) for l in open(out)] if os.path.exists(out) else []
    return rc, rows, err.getvalue()

MEM = reply([ev(), ev(err="Worker exceeded memory limit.", msg="Worker exceeded memory limit.")])
rc, rows, err = run([MEM])
check("a memory error in the site's own Worker log gives breaks, cause memory", (rc, [(r["verdict"], r["cause"]) for r in rows]), (0, [("breaks", "memory")]))
r = rows[0]
check("  the row has exactly the published columns and validates against the pin (version 1.7.0, group top)", (sorted(r) == sorted(P.ROW_COLUMNS), r["version"], r["group"], r["feature"], r["events"]), (True, "1.7.0", "top", "not-run", {}))
check("  no error text leaves in the row", "memory limit" in json.dumps(r), False)
check("  the token went only in the Authorization header, never in a body", (State.auth[0], any(TOK in b for b in State.bodies)), ("Bearer " + TOK, False))
rc, rows, _ = run([reply([ev(), ev()])])
check("a log read in full with no memory error gives cause deploy", (rc, [r["cause"] for r in rows]), (0, ["deploy"]))
rc, rows, _ = run([reply([ev(err="Uncaught exception in the Worker")])])
check("  another error is `deploy`, never `memory`", [r["cause"] for r in rows], ["deploy"])
rc, rows, _ = run([reply([ev(msg="out of memory while rendering the cart"), ev(msg="Worker exceeded memory limit.")])])
check("S3: a console line (`$metadata.message`) of the site's code that says out of memory is NOT evidence: cause deploy", [r["cause"] for r in rows], ["deploy"])
rc, rows, _ = run([reply([ev(), ev(outcome="exceededMemory")])])
check("S3: the platform's own outcome exceededMemory (`$workers.outcome`) is memory", [r["cause"] for r in rows], ["memory"])
rc, rows, _ = run([reply([ev(outcome="ok"), ev(outcome="exception")])])
check("  another outcome is `deploy`", [r["cause"] for r in rows], ["deploy"])
rc, rows, _ = run([reply([])])
check("S4: a log read in full with NO row at all is `not classified`, never `deploy` (root sent requests in the window)", (rc, [r["cause"] for r in rows]), (0, ["not classified"]))
sl = []
rc, rows, _ = run([reply([]), reply([]), reply([ev()])], wait=60, sleeps=sl)
check("  an empty log is polled to the end of the wait: rows that show later are read (`deploy`, more than one call)", ([r["cause"] for r in rows], State.calls > 1), (["deploy"], True))
for nm, rep in (("a failed call", ("raw", 500)), ("a reply of another shape", {"success": True, "result": {"events": "x"}}), ("the row limit", reply([ev() for _ in range(1000)]))):
    rc, rows, _ = run([rep])
    check("an unreadable log (%s) is `not classified`, never `deploy`" % nm, (rc, [r["cause"] for r in rows]), (0, ["not classified"]))
sl = []
rc, rows, _ = run([reply([ev()]), reply([ev()]), MEM], wait=60, sleeps=sl)
check("the log lags: a memory error that shows on the 3rd poll is still found", ([r["cause"] for r in rows], State.calls, len(sl)), (["memory"], 3, 2))
sl = []
rc, rows, _ = run([reply([ev()])], wait=30, sleeps=sl)
check("  a quiet log is polled until the wait ends, then `deploy`", ([r["cause"] for r in rows], sum(sl) >= 30), (["deploy"], True))
for nm, kw in (("a tier that is not a tier", dict(tier="c")), ("a service that is not a pc1202 site Worker", dict(env={"PC_SERVICE": "site-prod"})),
               ("a slug that is not in the list", dict(slug="not-a-plugin")), ("a build id that is not one", dict(build="x")), ("no log token", dict(env={"PC_LOG_TOKEN": ""}))):
    try:
        rc, rows, _ = run([MEM], **kw)
    except SystemExit as e:          # argparse refuses an unknown --tier choice
        rc, rows = e.code, []
    check("refused with nothing written: " + nm, (rc != 0, rows), (True, []))
run([MEM])
check("the window of the read starts at --since-ms (not earlier rows)", json.loads(State.bodies[0])["timeframe"]["from"], 1796314900000)
check("`deploy` is a cause class the row validator accepts", "deploy" in P.CAUSES, True)

MUTANTS = (
    ("memory-never", "a memory error is not recognised", "tests/plugins/pc_deploy_row.py", 'MEMORY_RE = re.compile(r"(?i)(exceeded (its )?memory limit|out of memory)")', 'MEMORY_RE = re.compile(r"(?!)")'),
    ("unread-is-deploy", "an unreadable log is called `deploy`", "tests/plugins/pc_deploy_row.py", '        except Unread:\n            return "not classified"', '        except Unread:\n            return "deploy"'),
    ("no-poll", "the log is read once and a quiet read ends the wait", "tests/plugins/pc_deploy_row.py", '        if now() >= end:\n', '        if True:\n'),
    ("window-ignored", "the read starts at 0, not at --since-ms", "tests/plugins/pc_deploy_row.py", 'api.query(body)\n    if res is None:', 'api.query(dict(body, timeframe={"from": 0, "to": t1}))\n    if res is None:'),
    ("service-unchecked", "any service name is accepted", "tests/plugins/pc_deploy_row.py", 'or not svc.startswith("site-pc1202")', 'or False'),
    ("message-read", "S3: a console line is read as an error text again", "tests/plugins/pc_deploy_row.py", 'v = md.get("error") if isinstance(md, dict) else None', 'v = (md.get("error") or md.get("message")) if isinstance(md, dict) else None'),
    ("outcome-ignored", "S3: the platform outcome exceededMemory is not read", "tests/plugins/pc_deploy_row.py", ' or "exceededMemory" in outcomes:', ' or False:'),
    ("empty-is-deploy", "S4: a log with no row is called `deploy`", "tests/plugins/pc_deploy_row.py", 'return "deploy" if n > 0 else "not classified"', 'return "deploy"'),
    ("cause-from-text", "the error text goes into the row", "tests/plugins/pc_deploy_row.py", '"feature": "not-run", "events": {}}', '"feature": "not-run", "events": {}, "text": cause}'),
)
# A mutation suite runs in GitHub CI only (#5046): the step passes --mutants, and tests/ci/ci_split.py pins that. A mutant copy gets no flag.
if "--mutants" not in sys.argv[1:]:
    if not os.environ.get("PC_NO_MUTANTS"):
        print("mutants: left out %d (CI passes --mutants)" % len(MUTANTS))
else:
    import concurrent.futures
    def run_copy(name, edit):
        root = tempfile.mkdtemp(prefix="pcdrmut-")
        try:
            shutil.copytree(os.path.join(ROOT, "tests"), root + "/tests", ignore=shutil.ignore_patterns("__pycache__", "results"))
            os.makedirs(root + "/deploy")
            shutil.copytree(os.path.join(ROOT, "deploy", "doctor-lib"), root + "/deploy/doctor-lib", ignore=shutil.ignore_patterns("__pycache__"))
            os.makedirs(root + "/deploy/lib")  # #2078: facts.py imports cf_retry from ../lib
            shutil.copy(os.path.join(ROOT, "deploy", "lib", "cf_retry.py"), root + "/deploy/lib/")
            rel, old, new = edit
            p = os.path.join(root, rel); s = open(p).read()
            if s.count(old) != 1:
                return name, "NOT LOADED", "edit text occurs %d times" % s.count(old)
            open(p, "w").write(s.replace(old, new))
            pr = subprocess.run([sys.executable, "-I", root + "/tests/plugins/pc_deploy_row_test.py"], env=dict(os.environ, PC_NO_MUTANTS="1"), capture_output=True, text=True, timeout=300)
            return name, ("RED" if pr.returncode != 0 else "GREEN"), ([l for l in (pr.stdout + pr.stderr).splitlines() if "FAIL" in l or "Error" in l] or [""])[0][:110]
        finally:
            shutil.rmtree(root, ignore_errors=True)
    with concurrent.futures.ThreadPoolExecutor(4) as ex:
        res = list(ex.map(lambda m: run_copy(m[0], m[2:]), MUTANTS))
    for (n, d_, *_), (_, verdict, info) in zip(MUTANTS, res):
        print("  MUTANT %-18s %-56s %s %s" % (n, d_, "RED" if verdict == "RED" else "STAYED GREEN" if verdict == "GREEN" else verdict, info))
        check("mutation: %s (%s) goes RED" % (n, d_), verdict, "RED")
    print("mutants: ran %d of %d in the list" % (len(res), len(MUTANTS)))
    check("mutation: every mutant of the list ran", len(res), len(MUTANTS))
shutil.rmtree(T, ignore_errors=True)
print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)
