#!/bin/bash
# bd1201 (#1571): a PHP run that makes no progress is ENDED by the lock, and the site serves again without a redeploy.
# End to end on the real object (workerd). The stall seam (fault-inject.mjs) makes a request's second statement wait for a bridge
# answer that never comes. The lock bounds are shortened (PHP_LOCK_STALE_MS 4000, PHP_LOCK_STALL_MS 2000). The oracle is the DATABASE.
#   1. a control write lands.
#   2. T1: a request writes h1, then stalls before h2.
#   3. R2: a request that arrives behind it is shed (503) once the head is stuck, and the run is ENDED (run-ended logged).
#   4. R3: the next request answers 200 within a stated time of R2's answer (the lock is free, a fresh runtime): "serves again".
#   5. the ended run is released late: its statement is REFUSED (late-statement-refused) and T1 answers the write-loss 500,
#      never a 2xx.
#   6. the database: h1 (written before the stall) is rolled back, h2 never landed, the control and R3's write are kept.
set -u
cd "$(dirname "$0")/.." || exit 1
export PORT=${PORT:-8801} DEV_ENV=${DEV_ENV:-dosql-local}
B=http://localhost:$PORT; PW=${ADMIN_PASSWORD:-local-spike-password}; TOK=${SPIKE_TOKEN:-local-spike-token}
STATE=$(mktemp -d "${TMPDIR:-/tmp}/php-lock-release.XXXXXX"); export PERSIST_TO=$STATE/db
[ -d build ] || { echo "php-lock-release: no build/ (run build.sh first)"; exit 1; }
cp -a build "$STATE/build.saved" || { echo "php-lock-release: could not save build/"; exit 1; }
trap './run.sh --stop > /dev/null 2>&1; rm -rf build && mv "$STATE/build.saved" build || echo "php-lock-release: build/ was NOT restored"; rm -rf "$STATE"' EXIT
IMPORT_CONTENT="$PWD/tests/fixtures/write-truth" IMPORT_MU_PLUGINS="pf-wt-test.php" ./build.sh > "$STATE/build.log" 2>&1 || { echo "php-lock-release: build.sh failed"; tail -5 "$STATE/build.log"; exit 1; }
DEV_LOCAL=1 DEV_LOG_LEVEL=log DEV_VARS="PHP_RECYCLE:off FAULT_INJECT:sql-fail REQUEST_FRAMES:on CRON_INTERVAL_MS:5000 CRON_IDLE_GATE:off PHP_LOCK_STALE_MS:4000 PHP_LOCK_STALL_MS:2000" ./run.sh _ping > /dev/null || { echo "php-lock-release: wrangler dev did not start"; tail -20 dev.log; exit 1; }
curl -q -sf -H "x-spike-token: $TOK" -X POST -H "x-admin-password: $PW" "$B/_install" > /dev/null || { echo "php-lock-release: /_install failed"; exit 1; }
export B TOK
python3 -I -u - <<'PY'
import json, os, sys, threading, time, urllib.request, urllib.error
B, TOK = os.environ["B"], os.environ["TOK"]
def get(path, h, timeout=300, method="GET"):
    r = urllib.request.Request(B + path, headers={"x-spike-token": TOK, **h}, method=method)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as x: return x.status, {k.lower(): v for k, v in x.headers.items()}, x.read().decode("utf8", "replace")
    except urllib.error.HTTPError as e: return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read().decode("utf8", "replace")
def logs(needle):
    out = []
    if os.path.exists("dev.log"):
        for l in open("dev.log", errors="replace"):
            if needle in l: out.append(l)
    return out
def until(cond, secs):
    t0 = time.time()
    while time.time() - t0 < secs:
        if cond(): return True
        time.sleep(0.25)
    return cond()
n = [0]
def req(op, k="k", v="v", seam=None, timeout=300, oc_off=True):
    n[0] += 1
    h = {"x-pf-wt": op, "x-pf-k": k, "x-pf-v": v}
    if oc_off: h["x-oc-off"] = "1"  # the cron schedule must NOT bypass the object cache (case F of #1582, R1584B finding 2)
    if seam: h.update({"x-pf-fault": "sql-fail", **seam})
    return get("/?lk=%d" % n[0], h, timeout)
def value(k):
    st, _, b = req("get", k)
    return b.strip() if st == 200 else "(get answered %s)" % st
def stalls(): return len([l for l in logs('"fault-inject"') if '"at":"stall"' in l])
fails = []
def check(name, cond, detail=""):
    print(("  ok   " if cond else "  FAIL ") + name + (("  (" + detail + ")") if detail else "")); cond or fails.append(name)
st, _, _ = req("setup"); check("setup: the fixture table exists", st == 200, str(st))
st, _, _ = req("put", "control", "1"); check("1. the control write lands", st == 200 and value("control") == "v=1")

result = {}
def t1():
    t0 = time.time()
    result["t1"] = (*req("twowrites", seam={"x-pf-fault-stall": "'h2'"}, timeout=240), time.time() - t0)
th = threading.Thread(target=t1); th.start()
stalled = until(lambda: any('"at":"stall"' in l for l in logs('"fault-inject"')), 30)
check("2. T1: the second statement STALLED (the fault fired: a run with no progress)", stalled)

t0 = time.time()
st, h, _ = req("get", "control", timeout=120)
shed_s = time.time() - t0
check("3. R2: shed with a retryable answer (Retry-After) once the head is stuck, not left waiting", st in (429, 503) and bool(h.get("retry-after")) and shed_s < 15, "%s retry-after %s after %.1f s" % (st, h.get("retry-after"), shed_s))
check("3. and the run was ENDED (run-ended logged, stuck-released logged)", until(lambda: len(logs('"event":"run-ended"')) >= 1 and len(logs('"event":"stuck-released"')) >= 1, 8))

t0 = time.time()
st, h, _ = req("put", "after", "written", timeout=60)
serve_s = time.time() - t0
check("4. R3: the site serves again: 200 within 10 s of the release, no redeploy", st == 200 and serve_s <= 10, "%s in %.1f s" % (st, serve_s))
check("4. and R3's write landed", value("after") == "v=written", value("after"))

# 5. The guards of the NEW run. While the lock is free again, R3b starts a request that holds an OPEN frame (it wrote m1, then stalls at m2).
#    Then the ended run T1 is released: it must be refused (a statement and a plain bridge message), answer the write-loss 500, and its
#    end must not touch R3b's frame or runtime. R3b is released last and must complete with BOTH rows kept.
def t3():
    # R3b arrives while T1 is still suspended: its arrival releases T1 (needle h2), so T1's tail runs while R3b is mid-run.
    result["t3"] = req("txn2", seam={"x-pf-fault-stall": "'txnb'", "x-pf-fault-stall-ms": "1500", "x-pf-fault-stall-release": "1", "x-pf-fault-stall-release-needle": "'h2'"}, timeout=120)
th3 = threading.Thread(target=t3); th3.start()
check("5. R3b (a new run) holds an open frame: it stalled at its second write", until(lambda: len([l for l in logs('"fault-inject"') if '"at":"stall"' in l]) >= 2, 15))
th.join(60)
t1s = result.get("t1")
check("5. T1 never answers a 2xx (the write-loss 500)", bool(t1s) and t1s[0] >= 500 or (bool(t1s) and t1s[0] == 429), str(t1s[:2]) if t1s else "no answer")
th3.join(60)
t3s = result.get("t3")
check("5. R3b completes 200: the ended run's tail did not close or roll back ITS frame, or drop its runtime", bool(t3s) and t3s[0] == 200, str(t3s[:2]) if t3s else "no answer")
check("5. the ended run's late statement was REFUSED (fence)", until(lambda: len(logs('"event":"late-statement-refused"')) >= 1, 8))
check("5. the ended run's plain bridge message after the end was REFUSED (no mem-mark line)", len([l for l in logs('"k":"pf1571late"')]) == 0)
time.sleep(3)
check("6. the oracle: h1 (written before the stall) is rolled back", value("h1") == "v=", value("h1"))
check("6. the oracle: h2 never landed", value("h2") == "v=", value("h2"))
check("6. the oracle: h3 (the ended run's write AFTER the end) never landed", value("h3") == "v=", value("h3"))
check("6. the oracle: R3b's rows are KEPT (txna inside its PHP transaction, and txnb): the new run was untouched", value("txna") == "v=written" and value("txnb") == "v=written", value("txna") + " " + value("txnb"))
check("6. the oracle: the control and R3's write are kept; the late end did not undo them", value("control") == "v=1" and value("after") == "v=written")
# 7. An ended CRON LEG touches nothing of the next run (R1584-ERNST finding 4). The leg stalls at its write (the stall seam is armed with the
#    schedule request and consumed by the leg's first REPLACE); a request that queues behind it is shed and the leg is ENDED; then a killed GET
#    that writes (it also releases the leg) must get the write-loss 500, g1 + 1, never be retried onto its kept part (g1 1 -> 3).
LEGNEEDLE = "REPLACE INTO `wp_pf_wt`"
def schedule_stall():
    # Check the schedule in the same request. A later PHP request could take the shed response.
    status, _, body = req("cronsched", seam={"x-pf-fault-stall": LEGNEEDLE}, oc_off=False)
    if status != 200 or body.strip() != "scheduled=1":
        raise RuntimeError("could not schedule the cron stall (HTTP %s)" % status)

def release_stall(needle):
    status, _, body = get("/_purgestate", {
        "x-pf-fault": "sql-fail", "x-pf-fault-stall-release": "1",
        "x-pf-fault-stall-release-needle": needle,
    }, timeout=15, method="POST")
    if status != 200 or json.loads(body).get("released") != 1:
        raise RuntimeError("could not release the stall for %r (HTTP %s)" % (needle, status))

def cron_run():
    status, _, body = get("/_purgestate", {}, timeout=15)
    if status != 200:
        raise RuntimeError("could not read the cron run record (HTTP %s)" % status)
    return json.loads(body)["cronRun"] or {}

def cron_finished(started_at):
    marker = json.dumps({"m": "cron", "deferred": "ended", "startedAt": started_at}, separators=(",", ":"))
    return bool(logs(marker))

st, _, _ = req("getwrites"); g1 = lambda: value("g1")
before = g1()
e0 = len(logs('"event":"run-ended"')); s0 = len([l for l in logs('"fault-inject"') if '"at":"stall"' in l])
schedule_stall()
check("7. the cron leg STALLED at its write (the fault fired)", until(lambda: len([l for l in logs('"fault-inject"') if '"at":"stall"' in l]) > s0, 150))
st, h, _ = req("get", "control", timeout=60)
check("7. a request queued behind the stalled leg is shed (stuck)", st in (429, 503), str(st))
check("7. the stalled LEG was ended (run-ended)", until(lambda: len(logs('"event":"run-ended"')) > e0, 10))
st, h, _ = req("getwrites", seam={"x-pf-fault-kill": "after-handle", "x-pf-fault-stall-release": "1"}, timeout=60)
after = value("g1")
check("7. the killed GET that writes: the write-loss 500, not retried (the ended leg did not close its frame)", st == 500 and bool(h.get("x-write-loss")) and not h.get("x-isolate-retry"), "%s %s %s" % (st, h.get("x-write-loss"), h.get("x-isolate-retry")))
check("7. the oracle: its kept part ran once (g1 + 1), never twice", after == "v=%d" % (int(before[2:]) + 1), "%s -> %s" % (before, after))
# 8. (R1584B finding 1) An ended cron leg that resumes while R holds a PHP transaction must not roll it back.
# Keep the leg stalled until the lock sheds a waiter. Release the leg when R stalls after writing txna.
# Keep R suspended until the alarm records that the ended leg has finished, then verify both rows.
req("put", "txna", "none"); req("put", "txnb", "none")
s0 = stalls(); e0 = len(logs('"event":"run-ended"'))
schedule_stall()
check("8. the cron leg stalled", until(lambda: stalls() > s0, 150))
st, _, _ = req("get", "control", timeout=60)
check("8. a request queued behind it is shed and the leg is ended", st in (429, 503) and until(lambda: len(logs('"event":"run-ended"')) > e0, 8), str(st))
leg_started = cron_run()["startedAt"]
rr = {}
txnb_needle = "'txnb'"
def run_r(): rr["r"] = req("txn2", seam={"x-pf-fault-stall": txnb_needle}, timeout=120)
s1 = stalls(); thr = threading.Thread(target=run_r); thr.start()
r_stalled = until(lambda: stalls() > s1, 20)
check("8. R is mid-transaction (stalled at txnb)", r_stalled)
if r_stalled:
    try:
        release_stall(LEGNEEDLE)
        check("8. the ended cron leg finished while R held the transaction",
              until(lambda: cron_finished(leg_started), 15) and thr.is_alive())
    finally:
        release_stall(txnb_needle)
thr.join(100)
check("8. R answers 200", bool(rr.get("r")) and rr["r"][0] == 200, str(rr.get("r", ("none",))[0]))
check("8. the oracle: R's transaction was NOT rolled back: txna AND txnb are kept", value("txna") == "v=written" and value("txnb") == "v=written", value("txna") + " " + value("txnb"))

# 9. (R1584B, mutant c1) An ended leg must not judge the NEW run's failures. While the ended leg is suspended, a new request has a PLATFORM failure
#    recorded; when the leg resumes it must log no write-loss of its own (kind cron) and drop nothing of the new run.
s0 = stalls(); e0 = len(logs('"event":"run-ended"')); k0 = len(logs('"kind":"cron"'))
schedule_stall()
check("9. the cron leg stalled again", until(lambda: stalls() > s0, 150))
req("get", "control", timeout=60)
check("9. and was ended", until(lambda: len(logs('"event":"run-ended"')) > e0, 8))
leg_started = cron_run()["startedAt"]
st, _, _ = req("put", "cc1", "written", seam={"x-pf-fault-sql": "'cc1'", "x-pf-fault-sql-kind": "storage"})
check("9. the new request had a platform failure (not a 2xx)", st >= 400, str(st))
release_stall(LEGNEEDLE)
check("9. the ended cron leg finished after the new failure", until(lambda: cron_finished(leg_started), 15))
check("9. the ended leg logged NO write-loss of kind cron for the new run's failure", len(logs('"kind":"cron"')) == k0, "%d -> %d" % (k0, len(logs('"kind":"cron"'))))
print("php-lock-release: %d failing" % len(fails))
sys.exit(1 if fails else 0)
PY
