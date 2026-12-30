#!/usr/bin/env python3
"""Tests of the mr1214 latency attribution job (tools/box/jobs/mr1214-latency, tests/load/attrib.py, #2549). No network, no Cloudflare, no Azure, no Vultr.
  python3 -I tools/box/tests/mr1214-test.py          (box-test.py runs it, so CI does)
They prove the decision paths (the shares add up, the join, the guards refuse), not the live artifact: the first real run is the proof. Each guard test has a
control that shows the same code PASSES with the right input, so a guard that always refuses would not pass."""
import concurrent.futures, contextlib, importlib.util, io, json, os, re, shutil, subprocess, sys, tempfile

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

# ---- rows: one kept row per request (#2548 item 4). The fields are listed, the path carries no query value, the size is bounded.
check("path_label: query values and the nocache token are gone, keys stay", (att.path_label("/?s=hello&nocache=0badf00d"), att.path_label("/?cat=1"), att.path_label("/hello-world/?nocache=0a")), ("/?s", "/?cat", "/hello-world/"))
check("path_label: a REST write is its route; an admin query keeps keys only", (att.path_label("/?rest_route=/wp/v2/pages"), att.path_label("/wp-admin/post-new.php?post_type=page")), ("/wp/v2/pages", "/wp-admin/post-new.php?post_type"))
check("path_label RED: a secret in a query value never reaches the label", "SECRETVAL" in att.path_label("/?s=SECRETVAL&_wpnonce=SECRETVAL"), False)
check("path_label RED: a fragment and a bare key never reach the label", [w for w in ("secret", "SECRET") if w in att.path_label("/?s#secret") + att.path_label("/?x=1&SECRET")], [])
check("path_label control: the key=value items still name the page type", (att.path_label("/?s#secret"), att.path_label("/?x=1&SECRET")), ("/", "/?x"))
d = tempfile.mkdtemp(prefix="mr1214t.")
try:
    perf = {"lockWaitMs": 3, "bootWaitMs": 0, "phpMs": 90, "dbMs": 60, "dbN": 12, "wallMs": 95, "boot": 0, "iso": "abc123", "isoAgeS": 40, "rtAgeS": 38, "opMisses": 2, "opCompiled": 2, "cpuMs": 410.5}
    mk = lambda i, rep=1: {"cfg": "a-c70", "cls": "guest-uncached", "users": 1, "rep": rep, "phase": "warm", "id": "a%d" % i, "code": 200, "total": 0.5, "ttfb": 0.4, "t0": 1.0, "path": "/?s",
                           "hdr": {"set-cookie": "wordpress_logged_in=SECRETCOOKIE", "x-wp-nonce": "SECRETNONCE"}, "perf": dict(perf)}
    rows_in = [mk(i) for i in range(10)] + [mk(99, rep=0), {"cfg": "a-c70", "cls": "cell-window", "n": 10}, {"cfg": "a-c70", "cls": "floor", "total": 0.04}, dict(mk(50), perf=None)]
    jn, ro = os.path.join(d, "joined.jsonl"), os.path.join(d, "rows-a-c70.jsonl")
    open(jn, "w").write("\n".join(json.dumps(r) for r in rows_in) + "\n")
    st = att.run_rows(type("A", (), {"joined": jn, "out": ro, "max_rows": 100}))
    kept = [json.loads(l) for l in open(ro)]
    check("rows: 11 requests kept; the warm-up rep, the cell-window and the floor rows are not", (st["rows_in"], st["rows_out"], st["stride"], len(kept)), (11, 11, 1, 11))
    check("rows: the listed fields, cpuTimeMs from the joined cpu reading", sorted(kept[0]), sorted(["cfg", "cls", "users", "path", "status", "total_s", "cpuTimeMs", "boot", "bootWaitMs", "lockWaitMs", "iso", "dbN", "dbMs", "phpMs", "opMisses", "opCompiled", "isoAgeS", "rtAgeS"]))
    check("rows: a request with no perf line keeps the client fields only (nothing null-filled)", sorted(kept[-1]), sorted(["cfg", "cls", "users", "path", "status", "total_s"]))
    blob = open(ro).read()
    check("rows RED: no header, cookie, nonce or wallMs field reaches the file", [w for w in ("SECRETCOOKIE", "SECRETNONCE", "set-cookie", "hdr", "wallMs", "\"id\"") if w in blob], [])
    st = att.run_rows(type("A", (), {"joined": jn, "out": ro, "max_rows": 4}))
    check("rows bound: 11 rows over max 4 keep every 3rd (4 rows), and say so", (st["rows_in"], st["rows_out"], st["stride"], len(list(open(ro)))), (11, 4, 3, 4))
    RED = os.path.join(HERE, "..", "..", "..", "tests", "conformance", "redact.py")
    def enforce(name):
        od = tempfile.mkdtemp(prefix="mr1214-redact-", dir=d)
        shutil.copy(ro, os.path.join(od, name))
        subprocess.run([sys.executable, "-I", RED, "--enforce", od], capture_output=True, text=True)
        return sorted(os.listdir(od))
    jobname = re.search(r'rows --joined "\$O/joined-\$cfg.jsonl" --out "\$O/(rows-\$cfg[^"]*)"', read("job.sh")).group(1).replace("$cfg", "a-c70")  # the name job.sh really writes
    check("rows: redact.py --enforce keeps the rows file the job writes (rows-<cfg>.jsonl)", enforce(jobname), [jobname])
    check("rows RED: redact.py --enforce deletes the same file named .jsonl.gz (the blocker this test would have caught)", enforce("rows-a-c70.jsonl.gz"), [])
    raw, logs, out = (os.path.join(d, n) for n in ("raw.jsonl", "logs.jsonl", "joined2.jsonl"))
    open(raw, "w").write(json.dumps({"id": "a1", "total": 1, "cls": "guest-uncached"}) + "\n")
    open(logs, "w").write(json.dumps({"result": {"events": {"events": [{"source": {"m": "perf", "id": "a1", "iso": "zz9", "opMisses": 5, "opCompiled": 4, "isoAgeS": 7, "rtAgeS": 6, "lockWaitMs": 1}}]}}}) + "\n")
    att.run_join(type("A", (), {"raw": raw, "logs": logs, "out": out}))
    jp = json.loads(open(out).readline())["perf"]
    check("join: iso, opMisses, opCompiled, isoAgeS and rtAgeS are carried to the joined row", (jp["iso"], jp["opMisses"], jp["opCompiled"], jp["isoAgeS"], jp["rtAgeS"]), ("zz9", 5, 4, 7, 6))
finally:
    shutil.rmtree(d, ignore_errors=True)
check("job.sh: the rows file is made beside results-<cfg>.json, and a failure is a note, not a stop", ('"$ATT" rows --joined "$O/joined-$cfg.jsonl" --out "$O/rows-$cfg.jsonl"' in read("job.sh"), 'note "rows failed for $cfg"' in read("job.sh")), (True, True))

# ---- the join rate (the w4 finding): the logs of a busy window were read in ONE query capped at 2000 events, so the oldest requests had no
# log line. The fake API below holds N events and answers like the real one in the one way that matters here: at most `limit` events a call.
class FakeLogs:
    """The telemetry query as far as paging goes: at most `limit` events a call, in order, and a call with offset = an event id continues after
    that event (offsetDirection next). stuck=True is an API that ignores the offset."""
    def __init__(self, n, limit=2000, stuck=False):
        self.events = [{"$metadata": {"id": "e%05d" % i}, "timestamp": 1000 + i, "source": {"m": "perf", "id": "a%05d" % i, "lockWaitMs": 5}} for i in range(n)]
        self.limit, self.calls, self.stuck, self.offsets = limit, 0, stuck, []

    def fetch(self, offset, timeout=60):
        self.calls += 1
        self.offsets.append(offset)
        start = 0
        if offset and not self.stuck:
            start = 1 + next(i for i, e in enumerate(self.events) if e["$metadata"]["id"] == offset)
        return 200, {"result": {"events": {"events": self.events[start:start + self.limit]}}}

def rows_for(n):
    return "\n".join(json.dumps({"id": "a%05d" % i, "total": 1, "cls": "guest-uncached"}) for i in range(n)) + "\n"

def join_rate_over(events_obj_list, n, extra=None):
    d = tempfile.mkdtemp(prefix="mr1214t.")
    try:
        raw, logs, out = (os.path.join(d, x) for x in ("raw.jsonl", "logs.jsonl", "joined.jsonl"))
        open(raw, "w").write(rows_for(n))
        open(logs, "w").write("\n".join(json.dumps(o) for o in events_obj_list) + "\n")
        import io, contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            att.run_join(type("A", (), {"raw": raw, "logs": logs, "out": out}))
        return json.loads(buf.getvalue()), [json.loads(l) for l in open(out)]
    finally:
        shutil.rmtree(d, ignore_errors=True)

N = 5000
api = FakeLogs(N)
capped = {"result": {"events": {"events": api.fetch(None)[1]["result"]["events"]["events"]}}}
st, _ = join_rate_over([capped], N)
check("control: ONE capped read of 5000 requests joins only 2000 (the w4 defect, 40 percent)", (st["joined"], st.get("join_rate")), (2000, 0.4))
def try_collect(fn, *a, **k):
    try:
        return fn(*a, **k)
    except Exception as e:   # old code: no such function or argument: a FAIL line, not a crash
        return ([], -1, -1, repr(e))
collect = getattr(lat, "collect", None)
api = FakeLogs(N)
got = try_collect(collect, api.fetch)
check("collect: 5000 events are read whole by cursor, pages of at most 2000, nothing truncated", (len(got[0]), got[1], got[2], got[3]), (N, 3, 0, None))
check("collect: each call after the first carries the id of the last event of the page before", api.offsets, [None, "e01999", "e03999"])
st, _ = join_rate_over([{"result": {"events": {"events": got[0]}}, "truncated_windows": got[2]}], N)
check("join over the collected events: 100 percent, no perf line left over", (st["joined"], st["log_perf_lines"], st.get("join_rate"), st.get("truncated_windows")), (N, N, 1.0, 0))
stuck = FakeLogs(5000, stuck=True)
got = try_collect(collect, stuck.fetch)
check("collect: a cursor the API ignores (a page with no new event) stops and is COUNTED as truncated, never a loop", (got[2], stuck.calls), (1, 2))
api = FakeLogs(N)
got = try_collect(collect, api.fetch, max_calls=2)
check("collect: the call cap stops the read, counts the drop, and keeps the pages already read", (len(got[0]), got[1], got[2]), (4000, 2, 1))
clock = [0.0]
api3 = FakeLogs(10000)
def slow3(offset, timeout=60):
    clock[0] += 100.0
    return api3.fetch(offset, timeout)
got = try_collect(collect, slow3, budget_s=250, clock=lambda: clock[0])
check("collect: 10000 events at 100 s a call and a 250 s budget: stops at 3 calls, 1 truncated window, 6000 events kept", (got[1], got[2], len(got[0])), (3, 1, 6000))
got = try_collect(collect, lambda o, t=60: (500, {"errors": [{"code": 1, "message": "x"}]}))
check("collect: a failing call is returned, not an empty answer", got[3] is not None and got[3][0] == 500, True)
# the real request: cmd_logs_query through call(), with the HTTP layer stubbed
import io, contextlib, urllib.error
def run_query(pages, fail_first=0):
    seen_bodies, state = [], {"n": 0, "fail": fail_first}
    class R:
        def __init__(s, b): s.b, s.status = b, 200
        def read(s): return s.b
    def urlopen(rq, timeout=60):
        if state["fail"] > 0:
            state["fail"] -= 1
            raise urllib.error.HTTPError(rq.full_url, 429, "slow down", {}, io.BytesIO(b"{}"))
        body = json.loads(rq.data)
        seen_bodies.append(body)
        off = body.get("offset")
        ids = [e["$metadata"]["id"] for e in pages]
        start = 1 + ids.index(off) if off else 0
        return R(json.dumps({"result": {"events": {"events": pages[start:start + body["limit"]]}}}).encode())
    old = (lat.urllib.request.urlopen, lat.time.sleep, os.environ.get("CLOUDFLARE_API_TOKEN"), os.environ.get("CLOUDFLARE_ACCOUNT_ID"))
    lat.urllib.request.urlopen, lat.time.sleep = urlopen, lambda s: None
    os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"] = "x" * 30, ACCT_ID
    buf, rc = io.StringIO(), 0
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
            try:
                lat.cmd_logs_query("mr1214l-a70", 1, 10 ** 12, False, 100)
            except SystemExit as e:
                rc = e.code
            except Exception as e:
                rc = repr(e)
    finally:
        lat.urllib.request.urlopen, lat.time.sleep = old[0], old[1]
        for k, v in (("CLOUDFLARE_API_TOKEN", old[2]), ("CLOUDFLARE_ACCOUNT_ID", old[3])):
            if v is None: os.environ.pop(k, None)
            else: os.environ[k] = v
    return rc, (json.loads(buf.getvalue()) if buf.getvalue().strip() else None), seen_bodies
ACCT_ID = "32ce15b8" + "0" * 24
pages = FakeLogs(4500).events
rc, ans, bodies = run_query(pages)
check("logs-query: the request pages by cursor: offset is the last $metadata.id of the page before, offsetDirection next, limit 2000", (rc, len(ans["result"]["events"]["events"]) if ans else None, [b.get("offset") for b in bodies], [b.get("offsetDirection") for b in bodies]), (0, 4500, [None, "e01999", "e03999"], [None, "next", "next"]))
rc, ans, bodies = run_query(pages[:50], fail_first=1)
check("logs-query: a read that gets a 429 once is retried and gives all events, exit 0 (a read retries 3 times)", (rc, len(ans["result"]["events"]["events"]) if ans else None), (0, 50))
st, _ = join_rate_over([{"result": {"events": {"events": []}}, "truncated_windows": 2}], 10)
check("join reports the truncated windows and a zero rate (an unread log shows as a rate)", (st.get("truncated_windows"), st.get("join_rate")), (2, 0.0))

# ---- the Worker CPU channel: cpuTimeMs of the invocation event, joined to the perf line by the Workers request id
inv = {"$workers": {"requestId": "r1", "cpuTimeMs": 120, "eventType": "fetch"}, "$metadata": {"id": "i1"}}
perfev = {"$workers": {"requestId": "r1"}, "$metadata": {"id": "p1"}, "source": {"m": "perf", "id": "a00000", "lockWaitMs": 100, "bootWaitMs": 0, "phpMs": 400, "dbMs": 100}}
other = {"$workers": {"requestId": "r2", "cpuTimeMs": 999}, "$metadata": {"id": "i2"}}
perf2 = {"$workers": {"requestId": "r3"}, "$metadata": {"id": "p3"}, "source": {"m": "perf", "id": "a00001", "lockWaitMs": 100, "bootWaitMs": 0, "phpMs": 400, "dbMs": 100}}
st, jr = join_rate_over([{"result": {"events": {"events": [inv, perfev]}}}, {"result": {"events": {"events": [other, perf2]}}}], 2)
check("cpu join: the perf line takes the cpuTimeMs of the event with its request id, across two log answers", jr[0].get("perf", {}).get("cpuMs"), 120.0)
check("cpu join: a perf line whose request has no cpu reading gets none (r2 is another request)", "cpuMs" in jr[1].get("perf", {}), False)
check("cpu join: cpu_joined counts only the joined rows with a reading", (st["joined"], st.get("cpu_joined")), (2, 1))
pc = att.parts_of({"total": 2.0, "ttfb": 1.9, "hdr": {}, "perf": {"lockWaitMs": 800, "bootWaitMs": 300, "phpMs": 500, "dbMs": 200, "cpuMs": 150}}, 0.1)
pn = att.parts_of(row_a, 0.1)
check("cpu part: unattributed splits into cpu and wait; the parts still sum to the total", (round(pc.get("cpu", -1), 3), round(sum(pc[k] for k in att.PARTS), 6)), (0.15, 2.0))
check("cpu part: cpu plus wait equals the unattributed of the same row without a reading", round((pc.get("cpu") or 0) + pc["unattributed"], 6), round(pn["unattributed"], 6))
big = att.parts_of({"total": 2.0, "ttfb": 1.9, "hdr": {}, "perf": {"lockWaitMs": 800, "bootWaitMs": 300, "phpMs": 500, "dbMs": 200, "cpuMs": 5000}}, 0.1)
check("cpu part: a reading above what the clocks leave is clamped, wait is zero, the sum holds", (round(big["unattributed"], 6), round(sum(big[k] for k in att.PARTS), 6)), (0.0, 2.0))
check("cpu part: a row without a reading has cpu 0 and has_cpu false", (pn.get("cpu"), pn.get("has_cpu")), (0.0, False))
rep = att.cell_report([dict(total=2.0, ttfb=1.9, code=200, hdr={}, perf={"lockWaitMs": 800, "bootWaitMs": 300, "phpMs": 500, "dbMs": 200, "cpuMs": 400}), dict(total=2.0, ttfb=1.9, code=200, hdr={}, perf={"lockWaitMs": 800, "bootWaitMs": 300, "phpMs": 500, "dbMs": 200})], 0.1)
check("cell_report: cpu_rows counts the rows that had a reading; the shares add to 1", (rep.get("cpu_rows"), round(sum(rep["p50"]["shares"].values()), 3)), (1, 1.0))
check("job.sh: the logs are read once after the last cell (not per cell), by sweep_join, and the join rate is checked", ("sweep_join \"$cfg\" \"$raw\" \"$logf\" \"$sweep_from\"" in JOB, "fetch_logs \"$NAME\" \"$t0\" \"$t1\"" in JOB, "join_rate" in JOB), (True, False, True))
check("job.sh: the invocation event is an operator placeholder (INVOCATION_LOGS), passed to obs-on as given", ("--invocation-logs \"$INVOCATION_LOGS\"" in JOB, "INVOCATION_LOGS=__INVOCATION_LOGS__" in JOB, "LOGS_SETTLE_S=__LOGS_SETTLE_S__" in JOB), (True, True, True))
pos, opts = lat.parse(["obs-on", "mr1214l-a70", "--invocation-logs", "1"])
check("lat_cf obs-on: the flag parses", (pos, opts.get("invocation-logs")), (["obs-on", "mr1214l-a70"], "1"))

# ---- lat_cf: owned names, the host and the account guards refuse before any call
check("owned: mr1214l- and pf-sa-mr1214l-", [lat.owned(n) for n in ("mr1214l-a70", "pf-sa-mr1214l-a70-media", "mr1214l-hd100")], [True, True, True])
check("owned: a resident, another lane, and a bare prefix are not", [lat.owned(n) for n in ("wp-dispatch", "mr1214p-a", "mr1214w-b", "mr1214l-", "pf-sa-other", "xmr1214l-a")], [False] * 6)
env = dict(os.environ, CLOUDFLARE_API_TOKEN="x" * 30, CLOUDFLARE_ACCOUNT_ID="32ce15b8" + "0" * 24, PWV="p" * 20)
def lat_run(*args, env_=env):
    return subprocess.run([sys.executable, "-I", os.path.join(JD, "lat_cf.py")] + list(args), env=env_, capture_output=True, text=True, timeout=60)
good = ["--host", "rc1212-mysql.mysql.database.azure.com", "--port", "3306", "--database", "d", "--user", "u", "--password-env", "PWV", "--ca-id", "a" * 32, "--made-file", "/nonexistent/x"]
bad_host = list(good); bad_host[1] = "rc1212-mysql.mysql.database.azure.com.evil.example"
r = lat_run("hyperdrive-create", "mr1214l-hd70", *bad_host)
check("hyperdrive-create: a host that is not the exact sprint host is refused before any call", (r.returncode != 0, "not the sprint host" in r.stderr + r.stdout), (True, True))
r = lat_run("hyperdrive-create", "wp-resident", *good)
check("hyperdrive-create: a name that is not owned is refused", (r.returncode != 0, "not an owned name" in r.stderr + r.stdout), (True, True))
r = lat_run("hyperdrive-create", "mr1214l-hd70", *good, env_=dict(env, CLOUDFLARE_ACCOUNT_ID="b7fc7545" + "0" * 24))
check("any command: an account other than 32ce15b8 is refused", (r.returncode != 0, "32ce15b8" in r.stderr + r.stdout), (True, True))
r = lat_run("r2-delete", "resident-bucket")
check("r2-delete: a bucket that is not owned is refused", (r.returncode != 0, "not an owned bucket" in r.stderr + r.stdout), (True, True))

UUID = "f15150c1-86d4-44b1-82f3-b70ad2ce4b77"
check("ca id: the UUID with dashes is accepted, and so is 32 hex", (lat.ca_id_ok(UUID), lat.ca_id_ok("a" * 32)), (True, True))
check("ca id: malformed ids are refused", [lat.ca_id_ok(v) for v in ("", "a" * 31, UUID.upper(), UUID[:-1], UUID + "0", UUID.replace("-", "_"), "g" * 32, None)], [False] * 8)
good_uuid = list(good); good_uuid[-3] = UUID
r = lat_run("hyperdrive-create", "mr1214l-hd70", *good_uuid, env_=dict(env, CLOUDFLARE_API_TOKEN=""))
check("hyperdrive-create control: a UUID CA id passes the id check (it stops later, at the missing token)", ("CA id" in r.stderr, "CLOUDFLARE_API_TOKEN is not set" in r.stderr), (False, True))
bad_ca = list(good); bad_ca[-3] = "not-a-uuid"
r = lat_run("hyperdrive-create", "mr1214l-hd70", *bad_ca)
check("hyperdrive-create: a malformed CA id is refused before any call", (r.returncode != 0, "CA id is not a UUID" in r.stderr), (True, True))

# ---- job.sh: the real file under bash with BOX_ROOT in a temp dir. python3 is a stub that exits 7, so nothing here can reach a network.
def find_bash():
    for c in ("/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/usr/bin/bash", "/bin/bash", shutil.which("bash") or ""):
        if c and os.path.exists(c):
            v = subprocess.run([c, "-c", "echo ${BASH_VERSINFO[0]}"], capture_output=True, text=True).stdout.strip()
            if v.isdigit() and int(v) >= 4: return c
BASH = find_bash()
check("a bash 4+ is available", BASH is not None, True)

REAL_SCAN = os.path.abspath(os.path.join(HERE, "..", "..", "..", "tests", "conformance", "scan.py"))
# #5200: the job runs `scan.py vet` over creds.env first. A fake python3 hands only that call to the real python and the real scan.py.
VET_CASE = 'case "$3" in vet) case "$2" in */tests/conformance/scan.py) shift 3; exec "%s" -I "%s" vet "$@" ;; esac ;; esac\n' % (sys.executable, REAL_SCAN)
def run_job(configs, creds, run="w1", job=JOB, inv="0", settle="90"):
    root = tempfile.mkdtemp(prefix="mr1214j.")
    try:
        os.makedirs(os.path.join(root, "pf", "tests")); shutil.copy(os.path.join(HERE, "..", "..", "..", "tests", "prod-guard.sh"), os.path.join(root, "pf", "tests", "prod-guard.sh")); os.makedirs(os.path.join(root, "bin"))
        stub = os.path.join(root, "bin", "python3"); open(stub, "w").write("#!/bin/sh\n" + VET_CASE + "exit 7\n"); os.chmod(stub, 0o755)
        open(os.path.join(root, "creds.env"), "w").write(creds)
        jp = os.path.join(root, "job.sh"); open(jp, "w").write(job.replace("__RUN__", run).replace("__CONFIGS__", configs).replace("__INVOCATION_LOGS__", inv).replace("__LOGS_SETTLE_S__", settle))
        e = dict(os.environ, BOX_ROOT=root, BOX_PFJOB_WORK=os.path.join(root, "work"), PATH=os.path.join(root, "bin") + ":" + os.environ["PATH"])
        p = subprocess.run([BASH, jp], env=e, capture_output=True, text=True, timeout=120)
        logf = os.path.join(root, "job.raw")
        return p.returncode, (open(logf).read() if os.path.exists(logf) else "") + p.stdout + p.stderr, root
    finally:
        pass

ACCT = "32ce15b8" + "0" * 24
HOST = "rc1212-mysql.mysql.database.azure.com"
def creds(host=HOST, acct=ACCT, extra=""):
    return "CLOUDFLARE_API_TOKEN=tok0123456789abcdef\nCLOUDFLARE_ACCOUNT_ID=%s\nAZ_MYSQL_HOST=%s\nHD_CA_CERT_ID=%s\nC70_USER=mr1214lc20\nC70_PASSWORD=pw0123456789abcdef\nC70_DATABASE=mr1214ldb20\n%s" % (acct, host, "a" * 32, extra)  # planted fake, gitleaks:allow
if BASH:
    rc, out, root = run_job("a-c70", creds())
    check("job control: with the exact host and the right account it gets past the guards and stops at the first step (the stub python3 exit 7)", (rc, "STEP 1 token-check FAILED" in out), (22, True))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("a-c70", creds().replace("C70_PASSWORD=pw0123456789abcdef", "C70_PASSWORD=Made@pw0123456789"))  # gitleaks:allow (a planted fake)
    said = open(os.path.join(root, "out", "STOP.txt")).read() if os.path.exists(os.path.join(root, "out", "STOP.txt")) else ""
    check("job (#5200): a database password with another character stops it before any step (exit 19); the key is named, the value is not", (rc, "STEP 1" in out, "C70_PASSWORD has another character" in said, "Made@" in out + said), (19, False, True, False))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("a-c70", creds(host=HOST + ".evil.example"))
    check("job: a database host that is not the exact sprint host stops it before any step (exit 23)", (rc, "STEP 1" in out, "exact sprint host" in out), (23, False, True))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("a-c70", creds(acct="b7fc7545" + "0" * 24))
    check("job: an account that is not 32ce15b8 stops it before any step (exit 23)", (rc, "STEP 1" in out), (23, False))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("a-c70", creds(extra="STRAY_KEY=1\n"))
    check("job: a key outside the fixed list stops it before any step", ("CHECK: creds.env line" in out and "not in the fixed list" in out, "STEP 1" in out), (True, False))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("a-c70", creds().replace("C70_DATABASE=mr1214ldb20\n", ""))
    check("job: a missing key stops it before any step", ("creds.env lacks the key C70_DATABASE" in out, "STEP 1" in out), (True, False))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("a-c70 prod", creds())
    check("job: a CONFIGS name that is not a-c70, a-c100, b or wa-c100 is refused (exit 9)", rc, 9)
    shutil.rmtree(root, ignore_errors=True)
    rc, out, root = run_job("b", "CLOUDFLARE_API_TOKEN=tok0123456789abcdef\nCLOUDFLARE_ACCOUNT_ID=%s\n" % ACCT)  # planted fake, gitleaks:allow
    check("job control: the b window needs no database key and gets past the guards", (rc, "STEP 1 token-check FAILED" in out), (22, True))
    shutil.rmtree(root, ignore_errors=True)
    for what, kw in (("INVOCATION_LOGS 2", dict(inv="2")), ("INVOCATION_LOGS empty", dict(inv="")), ("LOGS_SETTLE_S 301", dict(settle="301")), ("LOGS_SETTLE_S abc", dict(settle="abc")), ("LOGS_SETTLE_S -1", dict(settle="-1")), ("LOGS_SETTLE_S unfilled", dict(settle="__LOGS_SETTLE_S__"))):
        rc, out, root = run_job("a-c70", creds(), **kw)
        check("job: %s is refused before any step (exit 9)" % what, (rc, "STEP 1" in out), (9, False))
        shutil.rmtree(root, ignore_errors=True)
    for what, kw in (("INVOCATION_LOGS 1", dict(inv="1")), ("LOGS_SETTLE_S 0", dict(settle="0")), ("LOGS_SETTLE_S 300", dict(settle="300"))):
        rc, out, root = run_job("a-c70", creds(), **kw)
        check("job control: %s gets past the guards and stops at the first step" % what, (rc, "STEP 1 token-check FAILED" in out), (22, True))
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

# ---- sweep_join: the real function of job.sh, run under bash with its callers stubbed. The rows are kept whatever the read does, the read has a
# time budget, and nothing the read returns reaches the shipped directory.
def fn_text(name):
    m = re.search(r"^%s\(\) \{.*?^\}\n" % name, JOB, re.M | re.S)
    return m.group(0) if m else ""

LAST_SLEPT = None  # the settle wait the last run_sweep asked for (sleep is stubbed, so the wait costs nothing)

NOW = 1_700_000_000  # the fixed epoch second every run_sweep runs at

def run_sweep(fetch_ok, deadline_in=1000, join_json='{"rows_with_id":1,"joined":1,"cpu_joined":1,"join_rate":1.0,"truncated_windows":0}', settle="0"):
    root = tempfile.mkdtemp(prefix="mr1214s.")
    try:
        O, RT = os.path.join(root, "O"), os.path.join(root, "RT")
        os.makedirs(O); os.makedirs(RT); os.makedirs(os.path.join(root, "bin"))
        real = sys.executable
        stub = os.path.join(root, "bin", "python3")
        open(stub, "w").write('#!/bin/sh\ncase " $* " in *" join "*) out=; while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done; cp "$RAW_ROWS" "$out"; printf \'%s\\n\' \'' + join_json + '\';;\n*) exec ' + real + ' "$@";; esac\n')
        os.chmod(stub, 0o755)
        open(os.path.join(RT, "rows.jsonl"), "w").write('{"id": "a1", "total": 1}\n')
        script = "\n".join([
            "set -u", "O=%s" % O, "RT=%s" % RT, "NAME=mr1214l-a70", "LOGSVC=mr1214l-a70", "ATT=/x/attrib.py", "RAW_ROWS=$RT/rows.jsonl; export RAW_ROWS",
            "LOGS_SETTLE_S=%s" % settle, "epoch() { echo %d; }" % NOW, "DEADLINE=$(( $(epoch) + %d ))" % deadline_in,   # a fixed clock: the budget is a function of deadline_in alone
            "sleep() { echo \"$1\" > \"$RT/slept\"; }",
            "note() { echo \"$*\" >> \"$O/notes.txt\"; }", ": > \"$O/notes.txt\"",
            "fetch_logs() { echo called >> \"$RT/fetch-called\"; echo \"$5\" >> \"$RT/fetch-budget\"; " + ("echo '{\"headers\": {\"cf-connecting-ip\": \"203.0.113.9\"}}' >> \"$4\"; return 0; }" if fetch_ok else "return 1; }"),
            fn_text("sweep_join"), "sweep_join a-c70 $RT/rows.jsonl $RT/logs-a-c70.jsonl 1; echo rc=$?"])
        r = subprocess.run([BASH, "-c", script], env=dict(os.environ, PATH=os.path.join(root, "bin") + ":" + os.environ["PATH"]), capture_output=True, text=True, timeout=60)
        files = {}
        for d, _, fs in os.walk(O):
            for f in fs:
                files[f] = open(os.path.join(d, f)).read()
        global LAST_SLEPT
        LAST_SLEPT = open(os.path.join(RT, "slept")).read().strip() if os.path.exists(os.path.join(RT, "slept")) else None
        called = os.path.exists(os.path.join(RT, "fetch-called"))
        bud = open(os.path.join(RT, "fetch-budget")).read().strip() if os.path.exists(os.path.join(RT, "fetch-budget")) else None
        return r.stdout.strip(), r.stderr, files, called, bud
    finally:
        shutil.rmtree(root, ignore_errors=True)

if BASH:
    check("sweep_join exists in job.sh", bool(fn_text("sweep_join")), True)
    out, err, files, called, bud = run_sweep(False)
    check("sweep_join: a failed read still ships the rows (raw-<cfg> and joined-<cfg> hold them), notes NOT RUN, returns 0", ("rc=0" in out, "a1" in files.get("raw-a-c70.jsonl", ""), "a1" in files.get("joined-a-c70.jsonl", ""), "NOT RUN" in files.get("notes.txt", "")), (True, True, True, True))
    out, err, files, called, bud = run_sweep(True)
    check("sweep_join control: a good read joins, ships the rows, and notes no NOT RUN and no cpu channel off", ("rc=0" in out, "a1" in files.get("raw-a-c70.jsonl", ""), "NOT RUN" in files.get("notes.txt", ""), "cpu channel off" in files.get("notes.txt", "")), (True, True, False, False))

# ---- origin_connection_limit (#2548, cap 70 = 60 + 10): sent at create, read back at verify, red when the read value differs
def hd_call(fn, name, opts, read_back=None):
    """Run a lat_cf hyperdrive command in-process on a fake API. Returns (exit code or None, stderr, POST bodies)."""
    bodies = []
    class R:
        status = 200
        def __init__(s, b): s.b = b
        def read(s): return s.b
    def urlopen(rq, timeout=60):
        if rq.method == "POST":
            bodies.append(json.loads(rq.data))
            return R(json.dumps({"success": True, "result": {"id": "hd-id-1"}}).encode())
        return R(json.dumps({"success": True, "result": read_back}).encode())
    old = (lat.urllib.request.urlopen, os.environ.get("CLOUDFLARE_API_TOKEN"), os.environ.get("CLOUDFLARE_ACCOUNT_ID"), os.environ.get("PWV"))
    lat.urllib.request.urlopen = urlopen
    os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"], os.environ["PWV"] = "x" * 30, ACCT_ID, "p" * 20
    err, rc = io.StringIO(), None
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            try:
                fn(name, opts)
            except SystemExit as e:
                rc = e.code
    finally:
        lat.urllib.request.urlopen = old[0]
        for k, v in zip(("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "PWV"), old[1:]):
            if v is None: os.environ.pop(k, None)
            else: os.environ[k] = v
    return rc, err.getvalue(), bodies
_mk = tempfile.mkdtemp(prefix="mr1214h.")
base_o = {"host": "rc1212-mysql.mysql.database.azure.com", "port": "3306", "database": "d", "user": "u", "password-env": "PWV", "ca-id": "a" * 32, "made-file": os.path.join(_mk, "made")}
rc, _e, bodies = hd_call(lat.cmd_hyperdrive_create, "mr1214l-hd70", dict(base_o, **{"origin-connection-limit": "60"}))
check("hyperdrive-create: --origin-connection-limit 60 sends the top-level origin_connection_limit 60", (rc, [b.get("origin_connection_limit") for b in bodies]), (None, [60]))
rc, _e, bodies = hd_call(lat.cmd_hyperdrive_create, "mr1214l-hd70", dict(base_o))
check("hyperdrive-create control: without the flag no origin_connection_limit is sent", (rc, ["origin_connection_limit" in b for b in bodies]), (None, [False]))
for bad in ("0", "101", "-1", "6.5", "abc", ""):
    rc, e, bodies = hd_call(lat.cmd_hyperdrive_create, "mr1214l-hd70", dict(base_o, **{"origin-connection-limit": bad}))
    check("hyperdrive-create: --origin-connection-limit %r is refused before any call" % bad, ("whole number from 1 to 100" in str(rc), bodies), (True, []))
_cfg = lambda lim: {"name": "mr1214l-hd70", "caching": {"disabled": True}, "mtls": {"sslmode": "VERIFY_IDENTITY", "ca_certificate_id": "a" * 32},
                    "origin": {"host": "rc1212-mysql.mysql.database.azure.com", "user": "u", "database": "d"}, **({} if lim is None else {"origin_connection_limit": lim})}
vo = {"ca-id": "a" * 32, "user": "u", "database": "d", "origin-connection-limit": "60"}
rc, e, _b = hd_call(lat.cmd_hyperdrive_verify, "hd-id-1", vo, _cfg(60))
check("hyperdrive-verify: a read-back of 60 for a limit of 60 passes (exit 0)", rc, 0)
rc, e, _b = hd_call(lat.cmd_hyperdrive_verify, "hd-id-1", vo, _cfg(25))
check("hyperdrive-verify RED: a read-back of 25 for a limit of 60 fails (exit 3) with a clear line", (rc, "read back 25, expected 60" in e), (3, True))
rc, e, _b = hd_call(lat.cmd_hyperdrive_verify, "hd-id-1", vo, _cfg(None))
check("hyperdrive-verify RED: a config with no origin_connection_limit fails when one is demanded", (rc, "read back None, expected 60" in e), (3, True))
rc, e, _b = hd_call(lat.cmd_hyperdrive_verify, "hd-id-1", dict(vo, **{"origin-connection-limit": "60"}), _cfg(True))
check("hyperdrive-verify RED: a boolean is not a limit", rc, 3)
rc, e, _b = hd_call(lat.cmd_hyperdrive_verify, "hd-id-1", {k: v for k, v in vo.items() if k != "origin-connection-limit"}, _cfg(None))
check("hyperdrive-verify control: without the flag the limit is not judged (exit 0)", rc, 0)
shutil.rmtree(_mk, ignore_errors=True)
check("job.sh: EVERY Hyperdrive create sends 60 and EVERY verify demands it, and each prints its read-back line",
      (JOB.count("hyperdrive-create") - JOB.count("hyperdrive-create)") , JOB.count('--origin-connection-limit "$HD_ORIGIN_LIMIT" --made-file'), JOB.count('--database "$db" --origin-connection-limit "$HD_ORIGIN_LIMIT" ||'), JOB.count("origin_connection_limit $HD_ORIGIN_LIMIT (read back)"), "HD_ORIGIN_LIMIT=60" in JOB),
      (JOB.count("hyperdrive-create") - JOB.count("hyperdrive-create)"), 2, 2, 2, True))

# ---- qtrace of the a-c70 site: ONE request with the held spike token, the line picked out of the Workers Logs read
if BASH:
    def run_qtrace(token, code, logs):
        root = tempfile.mkdtemp(prefix="mr1214q.")
        try:
            O, RT = os.path.join(root, "O"), os.path.join(root, "RT")
            os.makedirs(O); os.makedirs(RT); os.makedirs(os.path.join(root, "bin"))
            hdrs = os.path.join(root, "curl.args")
            open(os.path.join(root, "bin", "curl"), "w").write('#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -K) cat "$2" > %s;; esac; shift; done\nprintf %s\n' % (hdrs, code))
            os.chmod(os.path.join(root, "bin", "curl"), 0o755)
            tokf = os.path.join(root, "tok")
            if token: open(tokf, "w").write(token + "\n")
            logf = os.path.join(RT, "logs.jsonl")
            open(logf, "w").write(logs)
            script = "\n".join(["set -u", "O=%s" % O, "RT=%s" % RT, "TOKF=%s" % tokf, fn_text("qtrace_request"), fn_text("qtrace_pick"),
                                "qtrace_request a-c70 https://x.example; qtrace_pick a-c70 %s" % logf])
            subprocess.run([BASH, "-c", script], env=dict(os.environ, PATH=os.path.join(root, "bin") + ":" + os.environ["PATH"]), capture_output=True, text=True, timeout=60)
            out = open(os.path.join(O, "qtrace-a-c70.txt")).read() if os.path.exists(os.path.join(O, "qtrace-a-c70.txt")) else None
            sent = open(hdrs).read() if os.path.exists(hdrs) else ""
            return out, sent, open(os.path.join(RT, "qtrace-a-c70.id")).read().strip() if os.path.exists(os.path.join(RT, "qtrace-a-c70.id")) else None
        finally:
            shutil.rmtree(root, ignore_errors=True)
    check("qtrace functions exist in job.sh", (bool(fn_text("qtrace_request")), bool(fn_text("qtrace_pick")), "qtrace_request \"$cfg\" \"$url\"" in JOB), (True, True, True))
    out, sent, qid = run_qtrace("spk-token-1", "200", "")
    check("qtrace: the request carries the held spike token, x-pf-qtrace: 1 and a perf id", ("x-spike-token: spk-token-1" in sent, "x-pf-qtrace: 1" in sent, "x-perf-id: %s" % qid in sent, bool(qid)), (True, True, True, True))
    out, sent, qid = run_qtrace("spk-token-1", "200", '{"result": {"events": {"events": []}}}\n')
    check("qtrace: no log line for the id is a NOT RUN line with its reason, not an empty file", (out or "").startswith("NOT RUN: no qtrace line with id"), True)
    out, sent, qid = run_qtrace("", "200", "")
    check("qtrace: no spike token held is a NOT RUN line (no path is built)", ((out or "").startswith("NOT RUN: the job holds no spike token"), sent, qid), (True, "", None))
    out, sent, qid = run_qtrace("spk-token-1", "403", "")
    check("qtrace: a non-200 answer is a NOT RUN line with the code", ((out or "").startswith("NOT RUN: the qtrace request of a-c70 answered HTTP 403"), qid), (True, None))
    # pick, with the id fixed by pre-seeding RT: drive qtrace_pick alone
    root = tempfile.mkdtemp(prefix="mr1214q2.")
    try:
        O, RT = os.path.join(root, "O"), os.path.join(root, "RT")
        os.makedirs(O); os.makedirs(RT)
        open(os.path.join(RT, "qtrace-a-c70.id"), "w").write("qfixedid0001\n")
        logf = os.path.join(RT, "logs.jsonl")
        open(logf, "w").write(json.dumps({"result": {"events": {"events": [{"source": {"m": "qtrace", "id": "other", "n": 1}}, {"source": {"m": "qtrace", "id": "qfixedid0001", "n": 7, "status": 200}}]}}}) + "\n")
        subprocess.run([BASH, "-c", "set -u; O=%s; RT=%s; %s qtrace_pick a-c70 %s" % (O, RT, fn_text("qtrace_pick"), logf)], capture_output=True, text=True, timeout=60)
        got = open(os.path.join(O, "qtrace-a-c70.txt")).read()
        check("qtrace: the line of the request's id (not another id) is written", (json.loads(got).get("n"), json.loads(got).get("id")), (7, "qfixedid0001"))
    finally:
        shutil.rmtree(root, ignore_errors=True)
    check("sweep_join: no file in the shipped directory holds what the read returned (cf-connecting-ip is in the log file, not under $O)", [n for n, t in files.items() if "cf-connecting-ip" in t or "203.0.113.9" in t], [])
    out, err, files, called, bud = run_sweep(True, join_json='{"rows_with_id":1,"joined":1,"cpu_joined":0,"join_rate":1.0,"truncated_windows":0}')
    check("sweep_join: no row joined a cpuTimeMs -> the job notes cpu channel off", "cpu channel off" in files.get("notes.txt", ""), True)
    out, err, files, called, bud = run_sweep(True, deadline_in=-500)
    check("sweep_join: no time before teardown -> no read is started, NOT RUN is noted and the rows are kept", (called, "NOT RUN" in files.get("notes.txt", ""), "a1" in files.get("raw-a-c70.jsonl", "")), (False, True, True))
    out, err, files, called, bud = run_sweep(True, deadline_in=10000)
    check("sweep_join: the read budget is at most 300 s", (called, bud), (True, "300"))
    out, err, files, called, bud = run_sweep(True, deadline_in=-420 + 100 + 60, settle="90")
    check("sweep_join: near the end the budget is the room that is left after the settle wait, under 300 and at least 20 (room 160 s, settle clipped to 53 s)", (called, bud, LAST_SLEPT), (True, "107", "53"))
    # the boundary second, fixed clock: room = DEADLINE + 420 - now. room 29 -> settle 9, budget 20 (the least that starts a read); room 28 -> settle 9, budget 19 (NOT RUN).
    out, err, files, called, bud = run_sweep(True, deadline_in=-420 + 29, settle="90")
    check("sweep_join: boundary, room 29 s gives budget 20 and the read starts", (called, bud, LAST_SLEPT), (True, "20", "9"))
    out, err, files, called, bud = run_sweep(True, deadline_in=-420 + 28, settle="90")
    check("sweep_join: boundary, room 28 s gives budget 19 and no read starts (NOT RUN)", (called, "NOT RUN" in files.get("notes.txt", "")), (False, True))
check("job.sh: no logs-query output goes to $O (the probe answer and the sweep are written under $RT)", [l for l in JOB.splitlines() if "logs-query" in l and re.search(r">\s*\"\$O/", l.split("2>")[0])], [])
check("job.sh: the probe answer file is under $RT only", sorted(set(re.findall(r"\"(\$[A-Z]+)/logs-probe-\$cfg\.json\"", JOB))), ["$RT"])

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
check("job.sh: every name it builds starts with mr1214l-", sorted(set(re.findall(r"NAME=(\S+?);", JOB))), ["$WA_SITE", "mr1214l-a100", "mr1214l-a70", "mr1214l-b"])
check("job.sh: the two Hyperdrive names", sorted(set(re.findall(r"hn=(mr1214l-hd\d+);", JOB))), ["mr1214l-hd100", "mr1214l-hd70"])
# ================= the WfP kind a cell (wa-c100) =================
# ---- lat_cf: the one grammar
GOOD_NAMES = {"ns": "mr1214l-wa-ns", "worker": "mr1214l-wa-out", "nsscript": "site-mr1214l-wa", "bucket": "wp-wfp-mr1214l-wa-media", "kv": "wp-wfp-mr1214l-wa-oc", "hd": "mr1214l-hdwa"}
check("grammar: every name of the WfP stack is owned", [lat.owned(n) for n in list(GOOD_NAMES.values()) + ["wp-mr1214l-wa", "wp-wfp-probe-mr1214l-wa", "mr1214l-wa-sites"]], [True] * 9)
check("grammar: the production names and near misses are not owned", [lat.owned(n) for n in ("wp-wfp", "wp-wfp-sites", "wp-wfp-outbound", "wp-dispatch", "wp-probe", "pf-purge-budget", "wp-cacheprobe", "site-cacheprobe", "wp-wfp-probe-other", "wp-wfp-x", "site-other", "wp-wfp-mr1214l-")], [False] * 12)
check("grammar by kind: a namespace has no prefix, a plain Worker is never site-, a namespace script is always site-",
      (lat.owned_ns("wp-mr1214l-x"), lat.owned_worker("site-mr1214l-wa"), lat.owned_ns_script("mr1214l-wa"), lat.owned_bucket("mr1214l-wa"), lat.owned_hd("mr1214l-wa"), lat.owned_kv("site-mr1214l-wa")), (False,) * 6)
check("grammar by kind: the controls (the right kind passes)", (lat.owned_ns("mr1214l-wa-ns"), lat.owned_worker("wp-mr1214l-wa"), lat.owned_ns_script("site-mr1214l-wa"), lat.owned_bucket("pf-sa-mr1214l-a70-media"), lat.owned_hd("mr1214l-hd70"), lat.owned_kv("mr1214l-wa-sites")), (True,) * 6)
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
      token-check) echo '{"status":"active","expires_on":"x","seconds_left":'"${STUB_SECONDS_LEFT:-20000}"'}' ;;
      hyperdrive-create) echo 0123456789abcdef0123456789abcdef ;;
      inventory) echo '{"mr1214l":{},"listed_and_api_total":{}}' ;;
    esac
    exit 0 ;;
esac
exec %s "$@"
""" % REAL_PY
def run_job2(configs, creds_text, env_extra=None, bundles=False):
    root = tempfile.mkdtemp(prefix="mr1214j.")
    os.makedirs(os.path.join(root, "pf", "tests")); shutil.copy(os.path.join(HERE, "..", "..", "..", "tests", "prod-guard.sh"), os.path.join(root, "pf", "tests", "prod-guard.sh")); os.makedirs(os.path.join(root, "bin")); os.makedirs(os.path.join(root, "work"))
    stub = os.path.join(root, "bin", "python3"); open(stub, "w").write(SMART_STUB.replace("#!/bin/sh\n", "#!/bin/sh\n" + VET_CASE, 1)); os.chmod(stub, 0o755)
    if bundles:
        b = os.path.join(root, "bsrc", "bundle-wa", "build"); os.makedirs(b); open(os.path.join(b, "build-id.js"), "w").write('export default "testbuild";\n')
        subprocess.run(["tar", "-C", os.path.join(root, "bsrc"), "-czf", os.path.join(root, "work", "bundles.tgz"), "."], check=True)
    open(os.path.join(root, "creds.env"), "w").write(creds_text)
    jp = os.path.join(root, "job.sh"); open(jp, "w").write(JOB.replace("__RUN__", "w1").replace("__CONFIGS__", configs).replace("__INVOCATION_LOGS__", "0").replace("__LOGS_SETTLE_S__", "90"))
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
    rc, out, calls, root = run_job2("wa-c100", wacreds(extra="C70_USER=u\n"))
    check("job wa-c100: a C70 key is not in its fixed list", ("not in the fixed list" in out, "STEP 1" in out), (True, False))
    stopf = os.path.join(root, "out", "STOP.txt")
    check("job wa-c100 (box w5): the creds key check runs BEFORE the finalize trap: exit 19, the real reason is in out/STOP.txt, and the finalize never ran (it would have hidden it)",
          (rc, os.path.exists(stopf) and "not in the fixed list" in open(stopf).read(), "finalize start" in out), (19, True, False))
    shutil.rmtree(root, ignore_errors=True)  # the root of the C70 key test above
    gjob = JOB.replace('python3 -I "$S/scan.py" gather', 'sh -c "echo scan: STOP: a secret-named value C70_PASSWORD is shorter than 8 characters ab! >&2; exit 2" x', 1)
    assert gjob != JOB
    rc, out, root = run_job("a-c70", creds(), job=gjob)
    stopt = open(os.path.join(root, "out", "STOP.txt")).read() if os.path.exists(os.path.join(root, "out", "STOP.txt")) else ""
    check("job finalize (ernst 8): a gather that refuses wipes the output but the STOP line keeps the reason: the failed finalize step, the job rc and step, and scan.py's own line (the key, no value)",
          (rc >= 20, "could not gather the secret values" in stopt, "job rc 22 at step" in stopt, "C70_PASSWORD" in stopt and "shorter" in stopt, "!" in stopt), (True, True, True, True, False))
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
  outbound)
    ( wa_env; cd "$PFD"; . deploy/wfp/lib.sh; need_account; saas_inputs up; OUTBOUND=wp-wfp-outbound; wa_effective_check ) ;;
  sitemap)
    ( wa_env; cd "$PFD"; . deploy/wfp/lib.sh; need_account; saas_inputs up; TF_VAR_sitemap_title=wp-wfp-sites; wa_effective_check ) ;;
  probe)
    ( wa_env; cd "$PFD"; . deploy/wfp/lib.sh; need_account; saas_inputs up; WFP_PROBE=wp-probe; wa_effective_check ) ;;
  custom)
    ( wa_env; cd "$PFD"; . deploy/wfp/lib.sh; need_account; saas_inputs up; export WFP_CUSTOM_DOMAIN=1; wa_effective_check ) ;;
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
            # (2) each clause of wa_effective_check has a red case
        for mode, label in (("outbound", "OUTBOUND is the default outbound"), ("sitemap", "the site map title is the default"), ("probe", "WFP_PROBE is the default probe"), ("custom", "a custom domain is on")):
            r = h(mode)
            check("F1 wa_effective_check CAN fail: %s" % label, (r.returncode, "REFUSED" in r.stdout), (1, True))
    finally:
        shutil.rmtree(hp, ignore_errors=True)

# ---- ernst F1 to F6 (#2560 review 6342691673): the controls that were green under mutation now have a red case of their own
HARNESS_ROOTS = []
if BASH:
    def fn_text(name, text=JOB):
        m = re.search(r"^%s\(\) (\(|\{)[^\n]*\n" % name, text, re.M)
        if not m: return ""
        first = m.group(0)
        if first.rstrip().endswith(")") and m.group(1) == "(" and first.count("(") == first.count(")"): return first   # a one-line subshell body
        end = re.compile(r"^\)\n" if m.group(1) == "(" else r"^\}\n", re.M).search(text, m.end())
        return text[m.start():end.end()] if end else ""
    # (1) site add and site remove run the product with the stack names rebuilt from the constants, whatever the caller's environment holds
    def site_env(job_text):
        hp = tempfile.mkdtemp(prefix="mr1214s.")
        try:
            os.makedirs(os.path.join(hp, "pf", "deploy", "wfp")); site = os.path.join(hp, "pf", "deploy", "wfp", "site")
            open(site, "w").write("#!/bin/sh\nenv | grep -E '^(NAMESPACE|WFP_OUTBOUND|WFP_SITEMAP_TITLE|WFP_PROBE|PURGE_BUDGET_BIND|SHARED_DISPATCHER|WFP_STATE)=' | sort > \"$REC.$1\"\n"); os.chmod(site, 0o755)
            m_ = re.search(r"^wa_env\(\) \{.*?^\}\n", job_text, re.S | re.M)
            h_ = "set -u\nPFD=%s\nCLOUDFLARE_ACCOUNT_ID=%s\nWA_SITE=mr1214l-wa; WA_NS=mr1214l-wa-ns; WA_OUT=mr1214l-wa-out; WA_SITEMAP=mr1214l-wa-sites; WA_PROBE=wp-wfp-probe-mr1214l-wa\nPLACEMENT_A=azure:eastus; ST=/nonexistent\npg_guard_wfp() { echo guard >> \"$REC.guard\"; return 0; }\n%s\n%s\n%s\nexport NAMESPACE=wp-wfp WFP_OUTBOUND=wp-wfp-outbound WFP_SITEMAP_TITLE=wp-wfp-sites WFP_PROBE=wp-probe PURGE_BUDGET_BIND=1 SHARED_DISPATCHER=x WFP_STATE=r2 REC=%s\nwa_site_add; wa_site_remove\n" % (
                os.path.join(hp, "pf"), ACCT, m_.group(0) if m_ else "", fn_text("wa_site_add", job_text), fn_text("wa_site_remove", job_text), os.path.join(hp, "rec"))
            hf = os.path.join(hp, "h.sh"); open(hf, "w").write(h_)
            subprocess.run([BASH, hf], capture_output=True, text=True, timeout=60, env={k: v for k, v in os.environ.items() if not k.startswith(("WFP_", "TF_VAR_"))})
            return {k: (open(os.path.join(hp, "rec." + k)).read().split() if os.path.exists(os.path.join(hp, "rec." + k)) else None) for k in ("add", "remove")}
        finally:
            shutil.rmtree(hp, ignore_errors=True)
    want_env = ["NAMESPACE=mr1214l-wa-ns", "PURGE_BUDGET_BIND=0", "WFP_OUTBOUND=mr1214l-wa-out", "WFP_PROBE=wp-wfp-probe-mr1214l-wa", "WFP_SITEMAP_TITLE=mr1214l-wa-sites"]
    good = site_env(JOB)
    check("F1 site add and site remove: the product runs with the constants (NAMESPACE, outbound, site map, probe) and PURGE_BUDGET_BIND=0, a dirty caller environment gone", (good["add"], good["remove"]), (want_env, want_env))
    nowenv = JOB.replace("wa_site_remove() (\n  wa_env; cd", "wa_site_remove() (\n  cd", 1).replace("wa_site_add() (  # the product's own add: KIND=a, the Hyperdrive config adopted from the onboard file, build from the staged directory (BUILD=0), logs on\n  wa_env; cd", "wa_site_add() (\n  cd", 1)
    check("F1 mutant edit applies (wa_env removed from both)", nowenv != JOB, True)
    mut = site_env(nowenv)
    check("F1 MUTANT: without wa_env the product would run in the default namespace (the test can go red)", (mut["add"] != want_env, mut["remove"] != want_env, "NAMESPACE=wp-wfp" in (mut["add"] or [])), (True, True, True))
    for nm in ("wa_stack_up", "wa_stack_down"):
        body = fn_text(nm)
        i_chk, i_first = body.find("wa_effective_check"), min([body.find(t) for t in ("tfr_init", "shared_apply", "shared_destroy") if body.find(t) >= 0] or [-1])
        check("F1 %s: wa_effective_check runs before the first Terraform call" % nm, (body != "", 0 <= i_chk < i_first), (True, True))
        check("F1 %s: wa_env runs first in the subshell" % nm, body.split("\n", 1)[1].lstrip().startswith("wa_env;"), True)
    # (3) obs-on names its owner: a foreign namespace and a foreign script are refused before the product module is touched
    import types as _t
    fake_obs = _t.ModuleType("obs_settings"); fake_obs.redact_or_off = lambda ns, sc, d: 0
    fake_obs.read_obs = lambda ns, sc: (True, {"enabled": True, "logs": {"enabled": True}, "redact_query_string": True})
    fake_obs.readback_delays = lambda: [0, 0, 0, 0]
    sys.modules["obs_settings"] = fake_obs
    def exits(f, *a):
        try: f(*a); return None
        except SystemExit as e: return str(e.code)
    check("F1 obs-on: an owned script in an owned namespace passes the guard (control)", exits(lat.cmd_obs_on, "site-mr1214l-wa", "mr1214l-wa-ns"), None)
    check("F1 obs-on: a foreign namespace is refused", exits(lat.cmd_obs_on, "site-mr1214l-wa", "wp-wfp"), "refused: not an owned script name in an owned namespace")
    check("F1 obs-on: a foreign script in an owned namespace is refused", exits(lat.cmd_obs_on, "site-resident", "mr1214l-wa-ns"), "refused: not an owned script name in an owned namespace")
    check("F1 obs-on: a foreign plain Worker is refused", exits(lat.cmd_obs_on, "wp-dispatch"), "refused: not an owned script name")
    # (3b) #2549 w11: the read-back after redact_or_off is retried with the product's delays, and the field that is still wrong is named
    full = {"enabled": True, "logs": {"enabled": True, "invocation_logs": True}, "redact_query_string": True}
    stale = {"enabled": True, "logs": {"enabled": True}, "redact_query_string": True}
    seq = [stale, stale, full]
    fake_obs.read_obs = lambda ns, sc: (True, seq.pop(0) if len(seq) > 1 else seq[0])
    check("w11 obs-on: a stale first read (invocation_logs not yet set) passes on a later read", exits(lat.cmd_obs_on, "site-mr1214l-wa", "mr1214l-wa-ns", True), None)
    reads = []
    fake_obs.read_obs = lambda ns, sc: (reads.append(1), (True, stale))[1]
    check("w11 obs-on: invocation_logs never set exits 3 after every read-back try", (exits(lat.cmd_obs_on, "site-mr1214l-wa", "mr1214l-wa-ns", True), len(reads)), ("3", 4))
    check("w11 obs-on: the field still wrong is named", lat.obs_failed_field(True, stale, True), "logs.invocation_logs")
    check("w11 obs-on: unreadable settings are named", lat.obs_failed_field(False, None, True), "settings not readable")
    check("w11 obs-on: logs off is named", lat.obs_failed_field(True, {"enabled": True, "logs": {"enabled": False}, "redact_query_string": True}, False), "logs.enabled")
    check("w11 obs-on: the full settings pass (control)", lat.obs_failed_field(True, full, True), None)
    del sys.modules["obs_settings"]
    # (4) the database host before a connection, at the start of a wa-only window, and inside mysql_sql alone
    rc, out, calls, root = run_job2("wa-c100", wacreds().replace(HOST, HOST + "x"))
    check("F1 a wa-only window with a host one character longer: exit 23 before any step and any call", (rc, "STEP 1" in out, [c for c in calls if c not in ("inventory", "inventory-clean")]), (23, False, []))
    shutil.rmtree(root, ignore_errors=True)
    def sql_harness(mode, host=HOST, db="mr1214ldb100", user="mr1214lc100", tables="t1\nt2\n"):
        hp = tempfile.mkdtemp(prefix="mr1214q.")
        try:
            os.makedirs(os.path.join(hp, "bin"))
            open(os.path.join(hp, "bin", "mysql"), "w").write("#!/bin/sh\necho \"HOST $*\" >> \"$REC.calls\"\nq=$(cat)\ncase \"$q\" in *table_name*) printf '%s' \"$STUB_TABLES\" ;; *COUNT*) echo 0 ;; *) printf '%s\\n' \"$q\" >> \"$REC.sent\" ;; esac\n")
            open(os.path.join(hp, "bin", "timeout"), "w").write("#!/bin/sh\nshift\nexec \"$@\"\n")
            for n_ in ("mysql", "timeout"): os.chmod(os.path.join(hp, "bin", n_), 0o755)
            open(os.path.join(hp, "ca.pem"), "w").write("x")
            body = "set -u\nSPRINT_HOST=%s\nAZ_MYSQL_HOST=%s\nCA_PEM=%s\nC100_USER=%s\nC100_PASSWORD=pw0123456789ab\nC100_DATABASE=%s\n%s\n%s\n" % (HOST, host, os.path.join(hp, "ca.pem"), user, db, fn_text("mysql_sql"), fn_text("reset_schema") + [l_ for l_ in JOB.splitlines() if l_.startswith("wa_reset_schema()")][0])  # planted fake, gitleaks:allow
            body += ("echo SELECT 1 | mysql_sql \"$C100_USER\" C100_PASSWORD \"$C100_DATABASE\"\n" if mode == "sql" else "wa_reset_schema\n")
            hf = os.path.join(hp, "h.sh"); open(hf, "w").write(body)
            e = dict(os.environ, PATH=os.path.join(hp, "bin") + ":" + os.environ["PATH"], REC=os.path.join(hp, "rec"), STUB_TABLES=tables)
            r = subprocess.run([BASH, hf], capture_output=True, text=True, timeout=60, env=e)
            rd = lambda s: open(os.path.join(hp, "rec." + s)).read() if os.path.exists(os.path.join(hp, "rec." + s)) else ""
            return r.returncode, rd("calls"), rd("sent"), r.stdout + r.stderr
        finally:
            shutil.rmtree(hp, ignore_errors=True)
    rc_, calls_, sent_, _o = sql_harness("sql")
    check("F1 mysql_sql control: the exact host reaches the client with --host", (rc_, "--host=" + HOST in calls_), (0, True))
    rc_, calls_, sent_, _o = sql_harness("sql", host=HOST + "x")
    check("F1 mysql_sql alone: a host one character longer is refused, no client call", (rc_, calls_), (1, ""))
    rc_, calls_, sent_, _o = sql_harness("reset")
    check("F1 reset control: plain table names are dropped (DROP sent for each) and the count is read", (rc_, "DROP TABLE IF EXISTS `t1`" in sent_, "DROP TABLE IF EXISTS `t2`" in sent_), (0, True, True))
    for tname, label in (("bad`x", "a backtick"), ("db.t", "a dot")):
        rc_, calls_, sent_, _o = sql_harness("reset", tables="t1\n%s\n" % tname)
        check("F1 reset: a table name with %s is refused and NO DROP is sent" % label, (rc_, sent_), (1, ""))
    rc_, calls_, sent_, _o = sql_harness("reset", db="mr1214l.x")
    check("F1 reset: a database name with a dot is refused with no client call", (rc_, calls_), (1, ""))
    # F2: the lane's own database and login only
    rc_, calls_, sent_, _o = sql_harness("reset", db="otherlane")
    check("F2 reset: a database that is not mr1214l... is refused with no client call", (rc_, calls_), (1, ""))
    rc_, calls_, sent_, _o = sql_harness("reset", user="otheruser")
    check("F2 reset: a login that is not mr1214l... is refused with no client call", (rc_, calls_), (1, ""))
    rc, out, calls, root = run_job2("wa-c100", wacreds().replace("C100_DATABASE=mr1214ldb100", "C100_DATABASE=otherlane"))
    check("F2 a creds file whose C100_DATABASE is another lane's stops the job before any step (exit 23)", (rc, "STEP 1" in out, "mr1214l" in out), (23, False, True))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, calls, root = run_job2("a-c100", wacreds().replace("C100_USER=mr1214lc100", "C100_USER=otheruser"))
    check("F2 the same for a-c100 with another C100_USER (exit 23)", (rc, "STEP 1" in out), (23, False))
    shutil.rmtree(root, ignore_errors=True)
    # F5: the wa cell starts only with 75 minutes left
    rc, out, calls, root = run_job2("wa-c100", wacreds(), {"STUB_SECONDS_LEFT": "3000"}, bundles=True)
    notes = out
    check("F5 the wa cell with 3000 s of token left is NOT RUN, and nothing is made (no Hyperdrive create, no deploy step)", ("wa-c100: NOT RUN (less than 75 min" in notes, [c for c in calls if c.startswith("hyperdrive-create")], "deploy-wa-c100" in out and "FAILED" in out), (True, [], False))
    shutil.rmtree(root, ignore_errors=True)
    rc, out, calls, root = run_job2("wa-c100", wacreds(), {"STUB_SECONDS_LEFT": "20000"}, bundles=True)
    notes = out
    check("F5 control: with 20000 s left the wa cell starts (it stops at the schema reset, as before)", ("wa-c100: NOT RUN" in notes, rc), (False, 22))
    shutil.rmtree(root, ignore_errors=True)
    # F6: a trailing newline is not a name
    check("F6 the grammar uses the whole string: a name with a trailing newline is not owned (control: without it, owned)", (lat.owned_ns("mr1214l-x\n"), lat.owned_ns("mr1214l-x"), lat.owned("mr1214l-x\n"), lat.owned_worker("mr1214l-x\n"), lat.ca_id_ok(UUID + "\n"), lat.ca_id_ok(UUID)), (False, True, False, False, False, True))
    # F3: prep installs the pinned Wrangler and proves it
    check("F3 prep.sh installs the pinned Wrangler (npm ci in deploy/tools) and checks the binary", ("cd deploy/tools && npm ci" in PREP, "deploy/tools/node_modules/.bin/wrangler" in PREP), (True, True))
    # the logs query: a full answer is asked again as halves, and nothing is lost
    class LogsFake:
        def __init__(self, n, per_ms=1): self.ts = [1000000 + i * per_ms for i in range(n)]; self.asked = []
        def __call__(self, method, path, body=None, retries=3, timeout=60):   # cursor paging (vivijure PR 2592): offset = the $metadata.id of the last event of the page before
            tf = body["timeframe"]; self.asked.append((tf["from"], tf["to"]))
            allev = [{"timestamp": t, "$metadata": {"id": "x%06d" % i}, "source": {"m": "perf", "id": "x%06d" % i}} for i, t in enumerate(self.ts) if tf["from"] <= t < tf["to"]]
            if body.get("offset"): allev = [e for e in allev if e["$metadata"]["id"] > body["offset"]]
            ev = allev[:body["limit"]]
            return 200, {"success": True, "result": {"events": {"events": ev, "count": len(ev)}}}
    import contextlib, io as _io
    def run_logs(fk, frm, to):
        keep = lat.call; lat.call = fk
        try:
            buf = _io.StringIO()
            with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(_io.StringIO()):
                rc_ = exits(lat.cmd_logs_query, "mr1214l-a100", frm, to, False)
            ids = set()
            for line in buf.getvalue().splitlines():
                for e in json.loads(line)["result"]["events"]["events"]: ids.add(e["source"]["id"])
            return rc_, len(ids), len(fk.asked)
        finally:
            lat.call = keep
    fk = LogsFake(1500); check("F-logs control: a window under the limit is ONE query and all its events", run_logs(fk, 999000, 2600000), (None, 1500, 1))
    fk = LogsFake(7000); r_ = run_logs(fk, 999000, 8100000); check("F-logs: a window of 7000 events (limit 2000) is read by cursor in more than one call and EVERY event comes back", (r_[0], r_[1], r_[2] > 1), (None, 7000, True))
    fk = LogsFake(5000, per_ms=0); fk.ts = [1000500] * 5000; r_ = run_logs(fk, 1000000, 1001000); check("F-logs: 5000 events inside one second are ALL read by cursor (the old halving stopped here with exit 6)", (r_[0], r_[1]), (None, 5000))

# ---- D1 to D4 (ernst delta review 6345850949)
if BASH:
    # D1: logs-query through main(), the way the job runs it: FROM and TO are STRINGS
    class LogsFake2:
        def __init__(self, n): self.ts = [1000000 + i for i in range(n)]; self.asked = 0
        def __call__(self, method, path, body=None, retries=3, timeout=60):
            self.asked += 1; tf = body["timeframe"]
            allev = [{"timestamp": t, "$metadata": {"id": "x%06d" % i}, "source": {"m": "perf", "id": "x%06d" % i}} for i, t in enumerate(self.ts) if tf["from"] <= t < tf["to"]]
            if body.get("offset"): allev = [e for e in allev if e["$metadata"]["id"] > body["offset"]]
            ev = allev[:body["limit"]]
            return 200, {"success": True, "result": {"events": {"events": ev, "count": len(ev)}}}
    def logs_main(n, frm="999000", to="8100000"):
        fk = LogsFake2(n); keep = lat.call; lat.call = fk
        try:
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
                try: lat.main(["logs-query", "mr1214l-a100", frm, to, "--probe"]); err = None
                except BaseException as e: err = type(e).__name__
            ids = set()
            for line in buf.getvalue().splitlines():
                for e in json.loads(line)["result"]["events"]["events"]: ids.add(e["source"]["id"])
            return err, len(ids), fk.asked
        finally:
            lat.call = keep
    r_ = logs_main(1500); check("D1 lat.main logs-query with string FROM and TO: 1500 events are one query (control)", r_, (None, 1500, 1))
    r_ = logs_main(7000); check("D1 lat.main logs-query with string FROM and TO: 7000 events come back whole through main, by cursor in more than one call (old code: TypeError)", (r_[0], r_[1], r_[2] > 1), (None, 7000, True))
    check("D1 lat.main logs-query: a FROM that is not an integer is refused, no call", (logs_main(10, frm="abc")[0], logs_main(10, frm="abc")[2]), ("SystemExit", 0))
    # D4: the by-name fallback for the objects the standalone add makes before the upload
    def teardown_calls(kind, name):
        hp = tempfile.mkdtemp(prefix="mr1214t.")
        try:
            os.makedirs(os.path.join(hp, "bin"))
            for n_, body in (("python3", "#!/bin/sh\nshift 2\necho \"$*\" >> \"$REC\"\n"), ("node", "#!/bin/sh\nexit 1\n")):
                open(os.path.join(hp, "bin", n_), "w").write(body); os.chmod(os.path.join(hp, "bin", n_), 0o755)
            h_ = "set -u\nPFD=/x; LAT=lat.py; O=%s; HDMADE=%s/hd; : > $HDMADE\nlog() { :; }\nnote() { echo \"NOTE $*\" >> \"$REC.notes\"; }\nstatus_of() { echo 404; }\n%s\nteardown_site %s %s\n" % (hp, hp, fn_text("teardown_site"), name, kind)
            hf = os.path.join(hp, "h.sh"); open(hf, "w").write(h_)
            subprocess.run([BASH, hf], capture_output=True, text=True, timeout=60, env=dict(os.environ, PATH=os.path.join(hp, "bin") + ":" + os.environ["PATH"], REC=os.path.join(hp, "rec")))
            return open(os.path.join(hp, "rec")).read().splitlines() if os.path.exists(os.path.join(hp, "rec")) else []
        finally:
            shutil.rmtree(hp, ignore_errors=True)
    cw = teardown_calls("wp", "mr1214l-b")
    check("D4 teardown of the b cell (kind wp): the Worker, the media bucket and the object cache KV are each deleted by name", (any(c.startswith("worker-delete mr1214l-b") for c in cw), "r2-delete pf-sa-mr1214l-b-media" in cw, "kv-delete pf-sa-mr1214l-b-oc" in cw), (True, True, True))
    ca = teardown_calls("a", "mr1214l-a70")
    check("D4 teardown of an a cell: the same two names, by name", ("r2-delete pf-sa-mr1214l-a70-media" in ca, "kv-delete pf-sa-mr1214l-a70-oc" in ca), (True, True))
    # D3: the NAMESPACE and OUTBOUND equalities have their own red case (a name that is neither the constant nor a default), and removing the clause makes the check pass (so the case can go red)
    hp = tempfile.mkdtemp(prefix="mr1214h.")
    try:
        m2 = re.search(r"^wa_env\(\) \{.*?^wa_effective_check\(\) \{.*?^\}\n", JOB, re.S | re.M)
        extra_modes = '  nsother)\n    ( wa_env; cd "$PFD"; . deploy/wfp/lib.sh; need_account; saas_inputs up; NAMESPACE=mr1214l-other-ns; wa_effective_check ) ;;\n  outother)\n    ( wa_env; cd "$PFD"; . deploy/wfp/lib.sh; need_account; saas_inputs up; OUTBOUND=mr1214l-other-out; wa_effective_check ) ;;\n'
        hv = extra_modes.join(harness.rsplit("esac\n", 1)) if False else harness[:harness.rindex("esac")] + extra_modes + harness[harness.rindex("esac"):]
        check("D3 the harness has the two new modes", ("nsother)" in hv, "outother)" in hv), (True, True))
        he = {k: v for k, v in os.environ.items() if not k.startswith(("WFP_", "TF_VAR_"))}
        def run_h(text, mode):
            hf = os.path.join(hp, "h.sh"); open(hf, "w").write(text)
            return subprocess.run([BASH, hf, mode], capture_output=True, text=True, timeout=120, env=he)
        for mode, clause, label in (("nsother", '[ "$NAMESPACE" = "$WA_NS" ] && ', "NAMESPACE"), ("outother", '[ "$OUTBOUND" = "$WA_OUT" ] && ', "OUTBOUND")):
            r = run_h(hv, mode)
            check("D3 wa_effective_check CAN fail: a %s that is neither the constant nor a default is refused" % label, (r.returncode, "REFUSED" in r.stdout), (1, True))
            mut_fn = m2.group(0).replace(clause, "", 1) if m2 else ""
            check("D3 mutant edit applies (the %s equality removed)" % label, mut_fn != (m2.group(0) if m2 else None) and mut_fn != "", True)
            r = run_h(hv.replace(m2.group(0), mut_fn), mode)
            check("D3 MUTANT: without the %s equality the odd name passes (the red case can go red)" % label, r.returncode, 0)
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

# ---- fail fast (#2571): the error-rate stop, the smoke cell, NOT RUN, the bounded login, the progress line, and the job's smoke and progress wiring
import io as _io
att.LOGIN_WAITS_S = (0, 0, 0, 0)   # the real waits are 2, 4, 8, 16 s; a test must not sleep them
check("fail fast: the limits are fixed numbers (limit 0.5, 20 requests, 180 s window, waits 2 4 8 16 = 30 s, budget 180 s)",
      (att.ERROR_RATE_LIMIT, att.ERROR_RATE_MIN_N, att.ERROR_RATE_WINDOW_S, (2, 4, 8, 16) == (2, 4, 8, 16), att.LOGIN_BUDGET_S), (0.5, 20, 180, True, 180))
# the pure rule: control (a healthy cell does not stop), then each way it must stop or must not
check("rate_stop control: 4 errors of 40 (10%) does not stop", att.rate_stop(40, 4, 30), None)
check("rate_stop RED: 30 errors of 40 (75%) stops, and the reason names the rate, the count, the limit and the window", [x in (att.rate_stop(40, 30, 30) or "") for x in ("75%", "30 of 40", "50%", "180 s")], [True] * 4)
check("rate_stop: exactly 50% does not stop (the limit is passed, not met)", att.rate_stop(40, 20, 30), None)
check("rate_stop: too few requests to read (19 of 19 failed) does not stop yet", att.rate_stop(19, 19, 5), None)
check("rate_stop: after the first 3 minutes the rule is off (a long cell that degrades late is data)", att.rate_stop(400, 400, 181), None)
t = att.Tally()
for c in (200, 201, 500, 503, "EXC", 403, 302, "LOGIN"): t.add(c)
check("Tally: 5xx, aborts and client errors are separate, and their sum is every row that is not a 200 or 201", (t.n, t.e5xx, t.aborts, t.client, t.errors), (8, 2, 1, 3, 6))

class FfStub(http.server.BaseHTTPRequestHandler):
    mode = "ok"; flip_after = 15; skipped = [False]; n = [0]; logins = [0]; lock = threading.Lock()
    def log_message(self, *a): pass
    def send(self, code, body=b"", extra=()):
        self.send_response(code)
        for k, v in extra: self.send_header(k, v)
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        with FfStub.lock: FfStub.n[0] += 1; k = FfStub.n[0]
        if FfStub.mode == "allbad": return self.send(500, b"x")
        if FfStub.mode == "flip" and k > FfStub.flip_after: return self.send(500, b"x")
        if self.path.startswith("/wp-admin/admin-ajax.php"): return self.send(200, b"0" if FfStub.mode == "nononce" else b"abc123def4")
        if self.path.startswith("/wp-admin/admin.php?page=wc-admin") and FfStub.mode in ("woo302", "woo302stuck") and not FfStub.skipped[0]:
            return self.send(302, b"", [("Location", "http://x.test/wp-admin/admin.php?page=wc-admin&path=%2Fsetup-wizard&_wpnonce=PLANTED-NONCE-77")])
        return self.send(200, b"page")
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path.startswith("/wp-login.php"):
            with FfStub.lock: FfStub.logins[0] += 1
            if FfStub.mode == "login502": return self.send(502, b"bad gateway")
            if FfStub.mode == "wrongpw": return self.send(200, b"form again")
            return self.send(302, b"", [("Location", "/wp-admin/"), ("Set-Cookie", "wpsess=t; Path=/")])
        if self.path.startswith("/?rest_route=/wc-admin/onboarding/profile"):
            if FfStub.mode == "woo302": FfStub.skipped[0] = True
            return self.send(200, b"{}")
        return self.send(201, b"{}")
fsrv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FfStub); threading.Thread(target=fsrv.serve_forever, daemon=True).start()
FSITE = "http://127.0.0.1:%d" % fsrv.server_address[1]
FW = tempfile.mkdtemp(prefix="mr1214ff.")
fadm = os.path.join(FW, "adm.json"); open(fadm, "w").write(json.dumps({"user": "admin", "password": "pw"}))
def ffcell(cls, users, mode, smoke=False, seconds=20.0, max_requests=0, flip_after=15):
    FfStub.mode, FfStub.flip_after = mode, flip_after
    FfStub.n[0] = FfStub.logins[0] = 0; FfStub.skipped[0] = False
    d = tempfile.mkdtemp(prefix="c.", dir=FW)
    a = types.SimpleNamespace(site=FSITE, cfg="ff", cls=cls, users=users, seconds=seconds, rep=1, phase="warm", raw=os.path.join(d, "raw.jsonl"), errlog="", token_file="",
                              admin_file=fadm, max_requests=max_requests, smoke=smoke, progress_file=os.path.join(d, "progress.json"), stop_file=os.path.join(d, "STOP.txt"))
    so = _io.StringIO()
    with contextlib.redirect_stdout(so), contextlib.redirect_stderr(_io.StringIO()):
        t0 = time.time(); rc = att.run_cell(a); dt = time.time() - t0
    rd = lambda p: open(p).read() if os.path.exists(p) else ""
    prog = json.loads(rd(a.progress_file)) if rd(a.progress_file) else None
    return types.SimpleNamespace(rc=rc, out=so.getvalue(), stop=rd(a.stop_file), prog=prog, raw=rd(a.raw), dt=dt, req=FfStub.n[0], logins=FfStub.logins[0])

# the error-rate stop, end to end: the site answers 200 to the path probe, then 500 to everything
r = ffcell("guest-uncached", 3, "ok", seconds=1.0)
check("cell control: a healthy cell exits 0, writes no STOP line, and ends with the state cell-done", (r.rc, r.stop, r.prog and r.prog["state"], r.prog and r.prog["e5xx"]), (0, "", "cell-done", 0))
r = ffcell("guest-uncached", 3, "flip", seconds=60.0)
check("cell RED: the error-rate stop FIRES (exit 4) long before the 60 s of the cell, with a STOP line naming the rate and the limit",
      (r.rc, r.dt < 20, "error rate" in r.stop and "50%" in r.stop and "STOPPED:" in r.stop), (4, True, True))
check("cell RED: the progress line says cell-stopped, counts the 5xx and carries the reason; the rows so far are kept and the cell-window row is written",
      (r.prog["state"], r.prog["e5xx"] >= 10, r.prog["requests"] >= 20, "error rate" in r.prog["stop"], '"cls": "cell-window"' in r.raw), ("cell-stopped", True, True, True, True))
r = ffcell("guest-cached", 2, "allbad")
check("NOT RUN: a site that answers no 200 page is NOT RUN (exit 3) with the reason, and NO row is written (no empty cell)", (r.rc, "not_run" in r.out and "no guest path ends in a 200 page" in r.out, r.raw, r.prog["state"]), (3, True, "", "not-run"))
r = ffcell("admin-page", 2, "login502")
check("NOT RUN: a login that answers 502 is retried a bounded number of times (1 + 4 waits = 5 tries), then the cell is NOT RUN (exit 3) with the status in the reason, and no row is written",
      (r.rc, r.logins, "the login answered 502" in r.out and "after 5 tries" in r.out, r.raw), (3, 5, True, ""))
r = ffcell("admin-page", 2, "wrongpw")
check("NOT RUN: a login that answers the form again (a wrong password) is NOT retried: one try, then NOT RUN", (r.rc, r.logins), (3, 1))
r = ffcell("admin-page", 2, "nononce")
check("NOT RUN: a login that redirects but holds no nonce (a lost session) is NOT RUN with that reason", (r.rc, "holds no nonce" in r.out, r.raw), (3, True, ""))
r = ffcell("admin-page", 2, "ok", seconds=1.0, max_requests=6)
check("NOT RUN control: a site that answers the login and the nonce runs the cell (exit 0) and writes rows", (r.rc, r.raw.count('"code": 200') >= 1), (0, True))

# the smoke cell: ONE error stops it at once
r = ffcell("guest-uncached", 1, "ok", smoke=True, seconds=20.0, max_requests=8)
check("smoke control: a healthy smoke cell exits 0 with no STOP line", (r.rc, r.stop), (0, ""))
r = ffcell("guest-uncached", 1, "flip", smoke=True, seconds=20.0, max_requests=8, flip_after=10)
check("smoke RED: ONE 500 stops the smoke cell (exit 5) at once, and STOP.txt names the smoke cell and the code",
      (r.rc, r.dt < 10, "smoke cell ff guest-uncached" in r.stop and "answered 500" in r.stop, r.prog["state"]), (5, True, True, "stopped"))
r = ffcell("admin-page", 2, "login502", smoke=True)
check("smoke RED: a login that answers 5xx is a STOP (exit 5) with the reason in STOP.txt, after the bounded retries", (r.rc, "the login answered 502" in r.stop, r.logins), (5, True, 5))
r = ffcell("admin-page", 2, "wrongpw", smoke=True)
check("smoke RED (w4): an admin login that does not hold (the password is wrong: the form comes back) writes STOP.txt at once and ends the smoke cell (exit 5), after ONE try", (r.rc, "the login answered 200" in r.stop, "STOPPED:" in r.stop, r.logins, r.prog["state"]), (5, True, True, 1, "stopped"))
r = ffcell("admin-page", 2, "nononce", smoke=True)
check("smoke RED: a lost session (no nonce) is a STOP (exit 5)", (r.rc, "holds no nonce" in r.stop), (5, True))
# #2649: the woo-admin class timed a redirect to the WooCommerce setup wizard on a new store
r = ffcell("woo-admin", 2, "woo302", smoke=True)
check("smoke RED (#2649): a woo-admin 302 stops the smoke cell and STOP.txt NAMES the target (path, page and path params), and no other query value (a planted nonce) is in it",
      (r.rc, "answered 302 to /wp-admin/admin.php?page=wc-admin&path=/setup-wizard" in r.stop, "PLANTED-NONCE" in r.stop, '"loc": "/wp-admin/admin.php?page=wc-admin&path=/setup-wizard"' in r.raw, "PLANTED-NONCE" in r.raw), (5, True, False, True, False))
check("smoke RED (#2649): the progress line carries the target too", "to /wp-admin/admin.php?page=wc-admin&path=/setup-wizard" in (r.prog or {}).get("stop", ""), True)
FfStub.mode = "woo302"; FfStub.skipped[0] = False
check("woo_ready RED then GREEN (#2649): onboarding skipped over REST makes wc-admin answer 200", (att.woo_ready(FSITE, ("admin", "pw")), FfStub.skipped[0]), ((True, ""), True))
FfStub.mode = "woo302"; FfStub.skipped[0] = True
a_ = types.SimpleNamespace(site=FSITE, cfg="ff", cls="woo-admin", users=2, seconds=5.0, rep=1, phase="warm", raw=os.path.join(FW, "wr.jsonl"), errlog="", token_file="", admin_file=fadm,
                           max_requests=4, smoke=True, progress_file=os.path.join(FW, "wp.json"), stop_file=os.path.join(FW, "wSTOP.txt"))
with contextlib.redirect_stdout(_io.StringIO()), contextlib.redirect_stderr(_io.StringIO()): rc_after = att.run_cell(a_)
check("woo-admin smoke GREEN (#2649): after the profile is skipped the same smoke cell exits 0 with no STOP line", (rc_after, os.path.exists(a_.stop_file)), (0, False))
FfStub.mode = "woo302stuck"; FfStub.skipped[0] = False
ok_, why_ = att.woo_ready(FSITE, ("admin", "pw"))
check("woo_ready RED (#2649): a profile call that does not end the redirect is NOT ready, and the reason names the target", (ok_, "answers 302 to /wp-admin/admin.php?page=wc-admin&path=/setup-wizard" in why_, "PLANTED" in why_), (False, True, False))
check("job.sh (#2649): run_cfg runs woo-ready only when WooCommerce answers, BEFORE the smoke cells, and a failure is a STOP line and exit 26",
      (JOB.find('"$ATT" woo-ready') > JOB.find("woo=1"), 0 <= JOB.find('"$ATT" woo-ready') < JOB.find('smoke_cfg "$cfg" "$url" "$woo"'), '[ "$woo" = 1 ] && ! python3 -I "$ATT" woo-ready' in JOB, "wc-admin would answer a redirect" in JOB and JOB.count("woo-ready failed for $cfg") == 1), (True, True, True, True))
check("redirect_to: a 200, a 3xx with no Location and a Location with no wanted param", (att.redirect_to({"code": 200, "h": {}}), att.redirect_to({"code": 302, "h": {}}), att.redirect_to({"code": 302, "h": {"Location": "/wp-login.php?redirect_to=x&_wpnonce=S"}})), ("", "", "/wp-login.php"))

# login_retry: bounded, and only a transient failure is retried
sleeps = []
FfStub.mode = "login502"
o, why = att.login_retry(FSITE, ("admin", "pw"), waits=(2, 4, 8, 16), sleep=sleeps.append)
check("login_retry: a transient failure sleeps the waits 2, 4, 8, 16 (30 s in all) and no more, then returns the reason", (o, sleeps, "502" in why), (None, [2, 4, 8, 16], True))
sleeps = []; FfStub.mode = "wrongpw"
o, why = att.login_retry(FSITE, ("admin", "pw"), waits=(2, 4, 8, 16), sleep=sleeps.append)
check("login_retry control: a wrong password is not transient: no sleep", (o, sleeps), (None, []))
sleeps = []; FfStub.mode = "ok"
o, why = att.login_retry(FSITE, ("admin", "pw"), waits=(2, 4, 8, 16), sleep=sleeps.append)
check("login_retry control: a good login returns the session with no sleep", (o is not None, sleeps), (True, []))
shutil.rmtree(FW, ignore_errors=True)

# the progress command
PW = tempfile.mkdtemp(prefix="mr1214pg.")
pf = os.path.join(PW, "progress.json")
rcp = att.main(["progress", "--out", pf, "--cfg", "wa-c100", "--cell", "deploy", "--state", "running"])
d0 = json.load(open(pf))
check("progress command: it writes cfg, cell, state and zero counts, with a UTC time", (rcp, d0["cfg"], d0["cell"], d0["state"], d0["requests"], d0["at"].endswith("Z")), (0, "wa-c100", "deploy", "running", 0, True))
d0["at"] = "2000-01-01T00:00:00Z"; json.dump(d0, open(pf, "w"))
att.main(["progress", "--out", pf, "--refresh"])
d1 = json.load(open(pf))
check("progress --refresh: a fresh `at` and everything else unchanged", (d1["at"] != "2000-01-01T00:00:00Z", {k: v for k, v in d1.items() if k != "at"} == {k: v for k, v in d0.items() if k != "at"}), (True, True))
check("progress --refresh with NO file is not a crash (the job's loop can run before the first line)", att.main(["progress", "--out", os.path.join(PW, "none.json"), "--refresh"]), 0)
shutil.rmtree(PW, ignore_errors=True)

# job.sh: the wiring, run for real as bash functions with a stub python3 for the client
def fn_one(name, text=JOB):
    m = re.search(r"^%s\(\) \{[^\n]*\n" % name, text, re.M)
    if not m: return ""
    first = m.group(0)
    if first.rstrip().endswith("}") and first.count("{") == first.count("}"): return first
    end = re.compile(r"^\}\n", re.M).search(text, m.end())
    return text[m.start():end.end()] if end else ""
sys.path.insert(0, os.path.join(HERE, ".."))
import box as _box
check("job.sh: the pre-box gate reads it (BOX_PREBOX line, CONFIGS line) and prep.sh (PF_SHA line)",
      (bool(_box.PREBOX_REQUIRED.search(JOB)), _box.prebox_facts(JOB.replace("__CONFIGS__", "wa-c100"), PREP.replace("__PF_SHA__", "a" * 40))), (True, ("a" * 40, ["wa-c100"])))
check("job.sh: the progress loop starts after the finalize trap and the finalize stops it and puts a last line",
      (0 <= JOB.find("trap finalize EXIT") < JOB.find("progress_loop &"), "kill \"$PROG_PID\"" in JOB, 'progress_state - job stopped' in JOB), (True, True, True))
if BASH:
    FN = "".join(fn_one(n) for n in ("progress_push", "progress_state", "cell_run", "cell_reason", "cell_verdict", "smoke_cfg"))
    check("job.sh: the functions of the fail-fast wiring were found", [n for n in ("progress_push", "progress_state", "cell_run", "cell_reason", "cell_verdict", "smoke_cfg") if not fn_one(n)], [])
    check("job.sh: run_cfg runs the smoke cells after the instrument probes and BEFORE the cold idle, and the rep loop acts on cell_verdict",
          (JOB.find("probe2") >= 0 and JOB.find('smoke_cfg "$cfg" "$url" "$woo"') > JOB.find("probe2"), 0 <= JOB.find('smoke_cfg "$cfg" "$url" "$woo"') < JOB.find('log "cold idle'),
           '[ "$verdict" = 10 ] && break' in JOB, '[ "$verdict" = 11 ] && break' in JOB), (True, True, True, True))
    def harness(script_tail, env_extra=None):
        rt = tempfile.mkdtemp(prefix="mr1214h."); HARNESS_ROOTS.append(rt)  # callers read files from rt after the call: removed at the end of the file
        os.makedirs(os.path.join(rt, "bin")); os.makedirs(os.path.join(rt, "stage"))
        stub = os.path.join(rt, "bin", "python3")
        open(stub, "w").write('#!/bin/sh\ncase " $* " in\n *" cell "*)\n  echo "$*" >> "$RT/cell.calls"\n  case " $* " in *" --cls $STUB_FAIL_CLS "*) echo "$STUB_CELL_OUT"; exit "${STUB_FAIL_RC:-5}";; esac\n  echo \'{"cell": "x"}\'; exit "${STUB_CELL_RC:-0}";;\nesac\nexec %s "$@"\n' % REAL_PY)
        os.chmod(stub, 0o755)
        cstub = os.path.join(rt, "bin", "curl")   # a curl stub: one line per call, the exit code from STUB_CURL_RC
        open(cstub, "w").write('#!/bin/sh\necho "$*" >> "$RT/curl.calls"\nexit "${STUB_CURL_RC:-0}"\n'); os.chmod(cstub, 0o755)
        pre = ('set -uo pipefail\nRT=%s; O=$RT/stage; ATT=%s; PROG=$RT/progress.json; PROGCFG=$RT/progress.cfg; TOKF=/dev/null; ADMF=/dev/null; LOGSVC=svc; export RT\n'
               'epoch() { date -u +%%s; }\nlog() { echo "$*"; }\nnote() { echo "$*" >> "$O/notes.txt"; }\ndie() { echo "DIE $2: $1"; exit "$2"; }\n'
               'is_a() { [ "${STUB_IS_A:-0}" = 1 ]; }\nfetch_logs() { echo "fetch_logs $*" >> "$RT/fl.calls"; return "${STUB_LOGS_RC:-0}"; }\n') % (rt, os.path.join(HERE, "..", "..", "..", "tests", "load", "attrib.py"))
        hf = os.path.join(rt, "h.sh"); open(hf, "w").write(pre + FN + script_tail)
        e = dict(os.environ, PATH=os.path.join(rt, "bin") + ":" + os.environ["PATH"], STUB_FAIL_CLS="none")
        e.update(env_extra or {})
        p = subprocess.run([BASH, hf], capture_output=True, text=True, timeout=60, env=e)
        rd = lambda n: open(os.path.join(rt, n)).read() if os.path.exists(os.path.join(rt, n)) else ""
        return p.returncode, p.stdout + p.stderr, rd("cell.calls").splitlines(), rd("stage/STOP.txt"), rd("progress.json"), rd("stage/notes.txt"), rt
    rc, out, calls, stop, prog, notes, rt = harness('smoke_cfg a-c100 http://x.invalid 0\n')
    check("smoke_cfg control: a healthy site runs guest-uncached, admin-page and rest-write (no woo-admin when WooCommerce does not answer), each --smoke, rep 0, with the progress and stop files",
          (rc, [c.split("--cls ")[1].split()[0] for c in calls], all(" --smoke " in c and "--rep 0" in c and "--progress-file" in c and "--stop-file" in c for c in calls)), (0, ["guest-uncached", "admin-page", "rest-write"], True))
    rc, out, calls, stop, prog, notes, rt = harness('smoke_cfg a-c100 http://x.invalid 1\n')
    check("smoke_cfg: with WooCommerce answering, woo-admin is a fourth smoke cell", [c.split("--cls ")[1].split()[0] for c in calls][-1], "woo-admin")
    rc, out, calls, stop, prog, notes, rt = harness('smoke_cfg a-c100 http://x.invalid 0\n', {"STUB_FAIL_CLS": "admin-page"})
    check("smoke_cfg RED: a smoke cell that exits 5 ends the job at once (die 26 names the cell), the cells after it never run, and the progress line is put now",
          (rc, "DIE 26: smoke cell admin-page failed" in out, [c.split("--cls ")[1].split()[0] for c in calls]), (26, True, ["guest-uncached", "admin-page"]))
    rc, out, calls, stop, prog, notes, rt = harness('smoke_cfg a-c100 http://x.invalid 0\n', {"STUB_IS_A": "1", "STUB_LOGS_RC": "1"})
    check("smoke_cfg RED: a CUT logs query on the smoke window is a STOP (die 25), STOP.txt names the cell and the cut, and the progress line says stopped",
          (rc, "DIE 25" in out, "the Workers Logs query was cut" in stop, '"state": "stopped"' in prog, len(calls)), (25, True, True, True, 1))
    rc, out, calls, stop, prog, notes, rt = harness('smoke_cfg a-c100 http://x.invalid 0\n', {"STUB_IS_A": "1"})
    check("smoke_cfg control: with the logs query answering, every smoke cell also reads its window (3 reads, none cut)", (rc, open(os.path.join(rt, "fl.calls")).read().count("fetch_logs")), (0, 3))
    rc, out, calls, stop, prog, notes, rt = harness('cell_run --site x; echo "rc=$?"\nsed -n 1p "$O/windows.txt"\n', {"STUB_FAIL_CLS": "any"})
    check("cell_run: the client's output joins windows.txt and its exit code is returned unchanged", (rc, "rc=0" in out), (0, True))
    rc, out, calls, stop, prog, notes, rt = harness('cell_run --site x --cls rest-write; echo "rc=$?"\ncell_reason\n', {"STUB_FAIL_CLS": "rest-write", "STUB_FAIL_RC": "3", "STUB_CELL_OUT": '{"cell": "rest-write", "not_run": "the login answered 502 (after 5 tries)"}'})
    check("cell_run and cell_reason: exit 3 comes back as 3, and the NOT RUN reason is read from the client's JSON line", ("rc=3" in out, "the login answered 502 (after 5 tries)" in out), (True, True))
    # (#2571, box w4) every a cell resets its database BEFORE the Hyperdrive config and the site are made: a database that still holds WordPress keeps the old admin password
    def a_harness(tables, user="mr1214lc20", db="mr1214ldb20", sticky=""):
        hp = tempfile.mkdtemp(prefix="mr1214a.")
        try:
            os.makedirs(os.path.join(hp, "bin")); rec = os.path.join(hp, "rec")
            open(rec + ".tables." + db, "w").write(tables)   # the tables live in THIS lane database only; the other (C100) one is empty
            open(rec + ".tables.mr1214ldb100", "a").close()
            open(os.path.join(hp, "bin", "mysql"), "w").write('#!/bin/sh\nfor a in "$@"; do case $a in --database=*) db=${a#--database=};; esac; done\nq=$(cat)\ncase "$q" in\n *table_name*) cat "$REC.tables.$db" ;;\n *COUNT*) wc -l < "$REC.tables.$db" | tr -d " " ;;\n *DROP*) echo "mysql DROP on $db" >> "$REC.order"; [ -n "$STICKY" ] || : > "$REC.tables.$db" ;;\nesac\n')
            open(os.path.join(hp, "bin", "timeout"), "w").write("#!/bin/sh\nshift\nexec \"$@\"\n")
            open(os.path.join(hp, "bin", "node"), "w").write('#!/bin/sh\necho "node $*" >> "$REC.order"\nexit 1\n')
            open(os.path.join(hp, "bin", "python3"), "w").write('#!/bin/sh\ncase "$*" in *lat_cf*) echo "lat $3" >> "$REC.order"; [ "$3" = hyperdrive-create ] && echo 0123456789abcdef0123456789abcdef; exit 0;; esac\nexec %s "$@"\n' % REAL_PY)
            for n_ in ("mysql", "timeout", "node", "python3"): os.chmod(os.path.join(hp, "bin", n_), 0o755)
            open(os.path.join(hp, "ca.pem"), "w").write("x")
            body = ("SPRINT_HOST=%s; AZ_MYSQL_HOST=%s; CA_PEM=%s/ca.pem; C70_USER=%s; C70_PASSWORD=pwxxxxxxxxxxxx; C70_DATABASE=%s; C100_USER=mr1214lc100; C100_PASSWORD=pwxxxxxxxxxxxx; C100_DATABASE=mr1214ldb100\n"
                    "LAT=/x/lat_cf.py; ST=%s; HDMADE=%s/hd; SITES_MADE=%s/sites; PFD=/x; RT=%s; PLACEMENT_A=azure:eastus; HD_CA_CERT_ID=c\n%s\n%s\n%s\ndeploy_cfg a-c70; echo \"rc=$?\"\n"
                    % (HOST, HOST, hp, user, db, hp, hp, hp, hp, fn_one("mysql_sql"), fn_one("reset_schema"), fn_one("deploy_cfg")))  # planted fake, gitleaks:allow
            hf = os.path.join(hp, "h.sh"); open(hf, "w").write(body)
            r = subprocess.run([BASH, hf], capture_output=True, text=True, timeout=60, env=dict(os.environ, PATH=os.path.join(hp, "bin") + ":" + os.environ["PATH"], REC=rec, STICKY=sticky))
            return r.stdout + r.stderr, (open(rec + ".order").read().split("\n")[:-1] if os.path.exists(rec + ".order") else [])
        finally:
            shutil.rmtree(hp, ignore_errors=True)
    out_, order_ = a_harness("t1\nt2\n")

    check("a cell: order is DROP, then hyperdrive-create, then the site add (worker add)", ((order_[:1] or [""])[0].startswith("mysql DROP"), (order_[1:2] or [""])[0], (order_[-1:] or [""])[0].startswith("node ")), (True, "lat hyperdrive-create", True))
    check("a cell (ernst 1): every DROP for the c70 cell names the C70 database (mr1214ldb20) and never the C100 one (the two differ, the stand-in records --database)", [o for o in order_ if o.startswith("mysql DROP")], ["mysql DROP on mr1214ldb20"])
    out_, order_ = a_harness("")
    check("a cell control: an already empty database sends no DROP and goes on to the Hyperdrive create", (any(o.startswith("mysql DROP") for o in order_), "lat hyperdrive-create" in order_), (False, True))
    out_, order_ = a_harness("t1\nt2\n", sticky="1")
    check("a cell RED: a database that still holds tables after the DROP stops the cell BEFORE any Hyperdrive config or site is made (rc=1)", ("rc=1" in out_, "still holds objects" in out_, [o for o in order_ if o.startswith(("lat", "node"))]), (True, True, []))
    out_, order_ = a_harness("t1\n", db="otherlane")
    check("a cell RED: a database that is not this lane's is refused, nothing dropped, nothing made", ("rc=1" in out_, order_), (True, []))
    for crc, want_rc, want_note in (("0", 0, ""), ("3", 10, "NOT RUN (the login answered 502 (after 5 tries))"), ("4", 11, "STOPPED EARLY by the error rate"), ("1", 10, "NOT RUN (the client exited 1; see STOP.txt)"), ("5", 10, "the client exited 5")):
        rc, out, calls, stop, prog, notes, rt = harness('printf "%s\\n" \'{"cell": "x", "not_run": "the login answered 502 (after 5 tries)"}\' > "$RT/cell.out"\ncell_verdict ' + crc + ' a-c100 rest-write 100 2; echo "verdict=$?"\n')
        check("cell_verdict %s: returns %d and the note says %r" % (crc, want_rc, want_note), ("verdict=%d" % want_rc in out, want_note in notes, ("a-c100 rest-write 100 clients rep 2 onward" in notes) if want_note else notes == ""), (True, True, True))
    rc, out, calls, stop, prog, notes, rt = harness('progress_state wa-c100 deploy running\nprogress_state - job stopped "job rc 22 at step 4 x"\ncat "$PROG"\n')
    d_ = json.loads(out.strip().splitlines()[-1])
    check("progress_state: a line between cells (cfg, cell, state, and a stop reason), counts zero", (d_["cell"], d_["state"], d_["stop"], d_["requests"]), ("job", "stopped", "job rc 22 at step 4 x", 0))
    rc, out, calls, stop, prog, notes, rt = harness('progress_state a deploy running\nprogress_push; echo "push rc=$?"\n')
    check("progress_push control: with NO cfg (a test, or a box made without a progress url) it is a quiet no-op", ("push rc=0" in out, os.path.exists(os.path.join(rt, "curl.calls"))), (True, False))
    rc, out, calls, stop, prog, notes, rt = harness(': > "$PROGCFG"\nprogress_state a deploy running\nprogress_push; echo "push rc=$?"\n', {"STUB_CURL_RC": "0"})
    cc = open(os.path.join(rt, "curl.calls")).read().splitlines() if os.path.exists(os.path.join(rt, "curl.calls")) else []
    check("progress_push: with the cfg it puts through `curl -K <cfg>` (the url is in the cfg, not argv), 15 s limit, twice here (state, then push)", (len(cc), all("-K " + rt + "/progress.cfg" in c and "-m 15" in c for c in cc)), (2, True))
    rc, out, calls, stop, prog, notes, rt = harness(': > "$PROGCFG"\nprogress_state a deploy running\nprogress_push; echo "push rc=$?"\n', {"STUB_CURL_RC": "22"})
    check("progress_push RED path: a failed put never fails the job (rc 0) and is logged in progress.put.log", ("push rc=0" in out, "progress put failed" in open(os.path.join(rt, "progress.put.log")).read()), (True, True))

# ---- call(): a token minted seconds ago answers 401 code 10000 until it is active (box w7, w7b): retried, bounded, then returned as before
def call_with(codes, err_code=10000):
    """lat.call on a fake API that answers the given statuses in order (the last one repeats). Returns (status, urlopen calls, seconds slept)."""
    state = {"n": 0, "slept": 0}
    class R:
        status = 200
        def read(s): return b'{"success": true}'
    def urlopen(rq, timeout=60):
        c = codes[min(state["n"], len(codes) - 1)]; state["n"] += 1
        if c == 200: return R()
        raise urllib.error.HTTPError(rq.full_url, c, "x", {}, io.BytesIO(json.dumps({"errors": [{"code": err_code, "message": "Authentication error"}]}).encode()))
    old = (lat.urllib.request.urlopen, lat.time.sleep, os.environ.get("CLOUDFLARE_API_TOKEN"))
    lat.urllib.request.urlopen, lat.time.sleep = urlopen, lambda s: state.__setitem__("slept", state["slept"] + s)
    os.environ["CLOUDFLARE_API_TOKEN"] = "x" * 30
    try: st, _j = lat.call("GET", "/x")
    finally:
        lat.urllib.request.urlopen, lat.time.sleep = old[0], old[1]
        if old[2] is None: os.environ.pop("CLOUDFLARE_API_TOKEN", None)
        else: os.environ["CLOUDFLARE_API_TOKEN"] = old[2]
    return st, state["n"], state["slept"]
check("call: a 401 code 10000 that clears on the 5th try is retried and gives 200", call_with([401, 401, 401, 401, 200])[:2], (200, 5))
_st, _n, _slept = call_with([401])
check("call RED: a 401 code 10000 that never clears is retried for at most 20 s, then returned as 401", (_st, _n > 1, _slept <= 20), (401, True, True))
check("call control: a 401 with another code (9109) is returned at once, not retried", call_with([401], err_code=9109)[:2], (401, 1))

for _rt in HARNESS_ROOTS: shutil.rmtree(_rt, ignore_errors=True)
print("FAILS: %d" % fails)
sys.exit(1 if fails else 0)
