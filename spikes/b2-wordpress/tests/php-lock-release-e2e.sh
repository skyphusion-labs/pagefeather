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
DEV_LOCAL=1 DEV_LOG_LEVEL=log DEV_VARS="PHP_RECYCLE:off FAULT_INJECT:sql-fail REQUEST_FRAMES:on CRON_INTERVAL_MS:600000 PHP_LOCK_STALE_MS:4000 PHP_LOCK_STALL_MS:2000" ./run.sh _ping > /dev/null || { echo "php-lock-release: wrangler dev did not start"; tail -20 dev.log; exit 1; }
curl -sf -H "x-spike-token: $TOK" -X POST -H "x-admin-password: $PW" "$B/_install" > /dev/null || { echo "php-lock-release: /_install failed"; exit 1; }
export B TOK
python3 -I - <<'PY'
import os, sys, threading, time, urllib.request, urllib.error
B, TOK = os.environ["B"], os.environ["TOK"]
def get(path, h, timeout=300):
    r = urllib.request.Request(B + path, headers={"x-spike-token": TOK, **h})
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
def req(op, k="k", v="v", seam=None, timeout=300):
    n[0] += 1
    h = {"x-pf-wt": op, "x-pf-k": k, "x-pf-v": v, "x-oc-off": "1"}
    if seam: h.update({"x-pf-fault": "sql-fail", **seam})
    return get("/?lk=%d" % n[0], h, timeout)
def value(k):
    st, _, b = req("get", k)
    return b.strip() if st == 200 else "(get answered %s)" % st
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

st, _, _ = req("get", "control", seam={"x-pf-fault-stall-release": "1"})
check("5. the ended run is released late (a request settles its stalled statement)", st == 200, str(st))
th.join(60)
check("5. the ended run's late statement was REFUSED, never executed", until(lambda: len(logs('"event":"late-statement-refused"')) >= 1, 8))
t1s = result.get("t1")
check("5. T1 answers the write-loss 500, never a 2xx", bool(t1s) and t1s[0] == 500 and bool(t1s[1].get("x-write-loss")), str(t1s[:2]) if t1s else "no answer")

time.sleep(3)
check("6. the oracle: h1 (written before the stall) is rolled back", value("h1") == "v=", value("h1"))
check("6. the oracle: h2 never landed", value("h2") == "v=", value("h2"))
check("6. the oracle: the control and R3's write are kept; the late end did not undo them", value("control") == "v=1" and value("after") == "v=written")
print("php-lock-release: %d failing" % len(fails))
sys.exit(1 if fails else 0)
PY
