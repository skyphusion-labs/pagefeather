#!/bin/bash
# bd1201 (#1575 exit item 2; #1576 to #1581): NO 2xx FOLLOWS A WRITE THAT WAS NOT KEPT, end to end on the real object (workerd).
# The oracle is the DATABASE after a new isolate (a restart of workerd on the same state, or the next request's recovery),
# never the response. Each case first proves its fault FIRED (a log line of the seam), then judges the answer and the rows.
#   A  #1576  the frame close fails after PHP answered            -> not a 2xx; the row is gone after a restart
#   B  #1577  the PHP COMMIT fails (WooCommerce ignores it)       -> not a 2xx; the row is gone
#   C  #1578  a statement fails with a platform text the object did not know (storage reset, internal error, an
#             unseen text)                                        -> not a 2xx; the row is gone. A SQLite statement error stays 200 (wpdb's path)
#   D  #1579  a write SQLite refuses (too big)                    -> a non-retryable 500 naming the refusal; the row is gone
#   E  #1580  a GET that writes, killed after its commit point    -> not retried onto the kept part: the counter is 2, not 3
#   F  #1581  a statement fails inside a cron leg                 -> a counted write-loss event (kind cron); the leg is rolled back
#             whole and the event runs again: it is not lost and not marked done over a lost write
# Needs the build (prepare.sh, build.sh): it builds again WITH the fixture and puts the build back on exit.
set -u
cd "$(dirname "$0")/.." || exit 1
export PORT=${PORT:-8799} DEV_ENV=${DEV_ENV:-dosql-local}
B=http://localhost:$PORT; PW=${ADMIN_PASSWORD:-local-spike-password}; TOK=${SPIKE_TOKEN:-local-spike-token}
STATE=$(mktemp -d "${TMPDIR:-/tmp}/write-truth.XXXXXX"); export PERSIST_TO=$STATE/db
[ -d build ] || { echo "write-truth: no build/ (run build.sh first)"; exit 1; }
cp -a build "$STATE/build.saved" || { echo "write-truth: could not save build/"; exit 1; }
trap './run.sh --stop > /dev/null 2>&1; rm -rf build && mv "$STATE/build.saved" build || echo "write-truth: build/ was NOT restored"; rm -rf "$STATE"' EXIT
IMPORT_CONTENT="$PWD/tests/fixtures/write-truth" IMPORT_MU_PLUGINS="pf-wt-test.php" ./build.sh > "$STATE/build.log" 2>&1 || { echo "write-truth: build.sh failed"; tail -5 "$STATE/build.log"; exit 1; }
VARS="PHP_RECYCLE:off FAULT_INJECT:sql-fail REQUEST_FRAMES:on CRON_INTERVAL_MS:5000"
start() { DEV_LOCAL=1 DEV_LOG_LEVEL=log DEV_VARS="$VARS" ./run.sh _ping > /dev/null || { echo "write-truth: wrangler dev did not start"; tail -20 dev.log; exit 1; }; }
start
curl -sf -H "x-spike-token: $TOK" -X POST -H "x-admin-password: $PW" "$B/_install" > /dev/null || { echo "write-truth: /_install failed"; exit 1; }
export B TOK VARS ONLY=${ONLY:-ABCDEF}
python3 -I - <<'PY'
import json, os, subprocess, sys, time, urllib.request, urllib.error
B, TOK = os.environ["B"], os.environ["TOK"]
def get(path, h, method="GET"):
    r = urllib.request.Request(B + path, headers={"x-spike-token": TOK, **h}, method=method)
    try:
        with urllib.request.urlopen(r, timeout=300) as x: return x.status, {k.lower(): v for k, v in x.headers.items()}, x.read().decode("utf8", "replace")
    except urllib.error.HTTPError as e: return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read().decode("utf8", "replace")
def logs(needle):
    out = []
    if os.path.exists("dev.log"):
        for l in open("dev.log", errors="replace"):
            if needle in l: out.append(l)
    return out
n = [0]
def req(op, k="k", v="v", seam=None, extra=None):
    n[0] += 1
    h = {"x-pf-wt": op, "x-pf-k": k, "x-pf-v": v, "x-oc-off": "1"}
    if seam: h.update({"x-pf-fault": "sql-fail", **seam})
    if extra: h.update(extra)
    return get("/?wt=%d" % n[0], h)
def value(k):
    st, _, b = req("get", k)
    return b.strip() if st == 200 else "(get answered %s)" % st
def restart():
    subprocess.run(["./run.sh", "--stop"], capture_output=True)
    r = subprocess.run(["bash", "-c", "DEV_LOCAL=1 DEV_LOG_LEVEL=log DEV_VARS=\"$VARS\" ./run.sh _ping"], capture_output=True)
    return r.returncode == 0
fails = []
def check(name, cond, detail=""):
    print(("  ok   " if cond else "  FAIL ") + name + (("  (" + detail + ")") if detail else "")); cond or fails.append(name)
def fired(needle, before, name):
    after = len(logs(needle)); t0 = time.time()
    while after <= before and time.time() - t0 < 8: time.sleep(0.5); after = len(logs(needle))  # dev.log may lag the response
    check(name + ": the fault FIRED (%s)" % needle.strip('"'), after > before, "%d -> %d" % (before, after))
    return after
def not2xx(st): return st >= 400
def want(c): return c in os.environ.get('ONLY', 'ABCDEF')
st, _, _ = req("setup"); check("setup: the fixture table exists", st == 200, str(st))
SQL = {"x-pf-fault-sql": "wp_pf_wt"}

# A (#1576): the frame close fails
b0 = len(logs('"endFailed"'))
st, h, _ = req("put", "closea", "written", {"x-pf-fault-sql": "zzz-no-match", "x-pf-fault-end": "on"})
fired('"endFailed"', b0, "A")
check("A: the answer is not a 2xx (PHP's 2xx must not go out over a frame that stays open)", not2xx(st), "%s %s" % (st, h.get("x-write-loss")))
check("A: and it says so (x-write-loss, x-platform-error)", bool(h.get("x-write-loss")) and h.get("x-platform-error") == "internal", str((h.get("x-write-loss"), h.get("x-platform-error"))))
ok = restart()
check("A: workerd restarted on the same state (a new isolate)", ok)
v = value("closea")
check("A: the oracle: after the new isolate the row is NOT there", v == "v=", v)

# B (#1577): the PHP COMMIT fails
b0 = len(logs('"fault-inject"'))
st, h, _ = req("commit", "commitb", "written", {**SQL, "x-pf-fault-sql": "txn:commit"})
fired('"fault-inject"', b0, "B")
check("B: the answer is not a 2xx (a failed COMMIT is a failed request)", not2xx(st), "%s %s" % (st, h.get("x-write-loss")))
v = value("commitb")
check("B: the oracle: the row is NOT there", v == "v=", v)

# C (#1578): a platform text the object did not know, and a SQLite statement error that must stay 200
for kind, expect_fail in (("storage", True), ("internal", True), ("unknown", True), ("other", False)):
    b0 = len(logs('"fault-inject"'))
    st, h, _ = req("put", "cls" + kind, "written", {**SQL, "x-pf-fault-sql-kind": kind})
    fired('"fault-inject"', b0, "C %s" % kind)
    if expect_fail: check("C %s: the answer is not a 2xx" % kind, not2xx(st), "%s" % st)
    else: check("C %s: a SQLite statement error keeps wpdb's answer (200): the classifier does not fail everything closed" % kind, st == 200, "%s" % st)
    v = value("cls" + kind)
    check("C %s: the oracle: the row is NOT there" % kind, v == "v=", v)

# D (#1579): a refused write
b0 = len(logs('"fault-inject"'))
st, h, _ = req("put", "refd", "written", {**SQL, "x-pf-fault-sql-kind": "refused"})
fired('"fault-inject"', b0, "D")
check("D: a non-retryable 500 naming the refusal (x-sql-refused, no Retry-After)", st == 500 and h.get("x-sql-refused") == "too-big" and not h.get("retry-after"), "%s %s %s" % (st, h.get("x-sql-refused"), h.get("retry-after")))
v = value("refd")
check("D: the oracle: the row is NOT there", v == "v=", v)

# E (#1580): a GET that writes, killed after its commit point, is not retried onto the kept part
st, _, _ = req("getwrites"); check("E: one plain run: g1 = 1", value("g1") == "v=1", value("g1"))
r0 = len(logs('"isolate-reset-retry"')) + len(logs('"retry-gate"'))
st, h, _ = req("getwrites", seam={"x-pf-fault-kill": "after-handle"})
after = len(logs('"isolate-reset-retry"')) + len(logs('"retry-gate"')); t0 = time.time()
while after <= r0 and time.time() - t0 < 8: time.sleep(0.5); after = len(logs('"isolate-reset-retry"')) + len(logs('"retry-gate"'))
check("E: the fault FIRED (a reset reached the Worker's retry decision)", after > r0, "%d -> %d" % (r0, after))
g1 = value("g1")
print("  E: the killed GET answered %s; g1 after = %s" % (st, g1))
check("E: the oracle: g1 is 2 (the kept part ran once), never 3 (the retry repeated it)", g1 == "v=2", g1)

# F (#1581): a statement fails inside a cron leg
c0 = len(logs('"fault-inject"')); w0 = len(logs('"kind":"cron"'))
# One request schedules the event AND arms the failure for the next cron leg (the armed statement outlives its request), so no leg can run in between.
st, _, _ = req("cronsched", seam={"x-pf-fault-sql": "wp_pf_wt", "x-pf-fault-sql-cron": "on"}); check("F: the cron event is scheduled", st == 200)
t0 = time.time()
while len(logs('"fault-inject"')) <= c0 and time.time() - t0 < 150: time.sleep(1)
fired('"fault-inject"', c0, "F")
time.sleep(3)
w1 = len(logs('"kind":"cron"'))
check("F: a counted write-loss event of kind cron is logged for the leg", w1 > w0, "%d -> %d" % (w0, w1))
t0 = time.time(); s = ""
while time.time() - t0 < 40:
    _, _, s = req("cronstate")
    if "ran=ran" in s: break
    time.sleep(2)
check("F: the oracle: the event was NOT lost and NOT marked done over the lost write: it ran again (ran=ran)", "ran=ran" in s, s.strip())
print("write-truth: %d failing" % len(fails))
sys.exit(1 if fails else 0)
PY
