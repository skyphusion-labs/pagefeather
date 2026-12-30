#!/bin/bash
# bd1201 (#1575 exit item 2; #1576 to #1581): NO 2xx FOLLOWS A WRITE THAT WAS NOT KEPT, end to end on the real object (workerd).
# The oracle is the DATABASE after a new isolate (a restart of workerd on the same state, or the next request's recovery),
# never the response. Each case first proves its fault FIRED (a log line of the seam), then judges the answer and the rows.
#   A  #1576  the frame close fails after PHP answered            -> not a 2xx; the row is gone after a restart
#   A2 #3990  the same, and the object lives on                -> the next request rolls it back, and does not keep it
#   A3 #4164  the same, in a table that references itself      -> the rollback succeeds, and the object answers again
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
curl -q -sf -H "x-spike-token: $TOK" -X POST -H "x-admin-password: $PW" "$B/_install" > /dev/null || { echo "write-truth: /_install failed"; exit 1; }
export B TOK VARS
python3 -I - <<'PY'
import http.client, json, os, subprocess, sys, time, urllib.request, urllib.error
B, TOK = os.environ["B"], os.environ["TOK"]
STEP, PASSED = ["start"], ["none"]  # where the script is, for a request that gets no answer (#5006)
def at(name): STEP[0] = name
def no_answer(method, path, h, err, secs):
    # #5006: name the step and show the server's log since its last start (run.sh empties dev.log at each start). The request is NOT
    # sent again: it may have written.
    print("  FAIL NO ANSWER at step %s (last check passed: %s): %s %s (x-pf-wt: %s) after %.0f s: %r" % (STEP[0], PASSED[0], method, path, h.get("x-pf-wt"), secs, err))
    print("write-truth: dev.log since the last restart:")
    if os.path.exists("dev.log"): sys.stdout.write(open("dev.log", errors="replace").read())
    sys.exit(1)
def get(path, h, method="GET"):
    r = urllib.request.Request(B + path, headers={"x-spike-token": TOK, **h}, method=method)
    t0 = time.time()
    try:
        try:
            with urllib.request.urlopen(r, timeout=300) as x: return x.status, {k.lower(): v for k, v in x.headers.items()}, x.read().decode("utf8", "replace")
        except urllib.error.HTTPError as e: return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read().decode("utf8", "replace")
    except (OSError, http.client.HTTPException) as e: no_answer(method, path, h, e, time.time() - t0)
def ready():
    # One answered read, in a bounded wait, after a start. /_ping reads nothing and writes nothing, so it can be sent again.
    t0 = time.time()
    while time.time() - t0 < 60:
        try:
            with urllib.request.urlopen(urllib.request.Request(B + "/_ping", headers={"x-spike-token": TOK}), timeout=5) as x:
                if x.status == 200: return True
        except (OSError, http.client.HTTPException): pass
        time.sleep(0.5)
    return False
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
def req(op, k="k", v="v", seam=None, extra=None, method="GET"):
    n[0] += 1
    h = {"x-pf-wt": op, "x-pf-k": k, "x-pf-v": v, "x-oc-off": "1"}
    if seam: h.update({"x-pf-fault": "sql-fail", **seam})
    if extra: h.update(extra)
    h = {k: v for k, v in h.items() if v is not None}  # None drops a default header (F needs the object cache ON)
    return get("/?wt=%d" % n[0], h, method)
def value(k):
    st, _, b = req("get", k)
    return b.strip() if st == 200 else "(get answered %s)" % st
def restart():
    subprocess.run(["./run.sh", "--stop"], capture_output=True)
    r = subprocess.run(["bash", "-c", "DEV_LOCAL=1 DEV_LOG_LEVEL=log DEV_VARS=\"$VARS\" ./run.sh _ping"], capture_output=True)
    return r.returncode == 0 and ready()
fails = []
def check(name, cond, detail=""):
    print(("  ok   " if cond else "  FAIL ") + name + (("  (" + detail + ")") if detail else "")); cond or fails.append(name)
    if cond: PASSED[0] = name
def fired(needle, before, name):
    after = len(logs(needle)); t0 = time.time()
    while after <= before and time.time() - t0 < 8: time.sleep(0.5); after = len(logs(needle))  # dev.log may lag the response
    check(name + ": the fault FIRED (%s)" % needle.strip('"'), after > before, "%d -> %d" % (before, after))
    return after
def not2xx(st): return st >= 400
at("setup")
st, _, _ = req("setup"); check("setup: the fixture table exists", st == 200, str(st))
SQL = {"x-pf-fault-sql": "wp_pf_wt"}

at("A")
# A (#1576): the frame close fails
st, _, _ = req("put", "closeprior", "before"); check("A (#4162): a row is stored before the failure", st == 200 and value("closeprior") == "v=before", str(st))
b0 = len(logs('"endFailed"'))
st, _, _ = req("put", "closeprior", "failed", {"x-pf-fault-sql": "zzz-no-match", "x-pf-fault-end": "on"})
fired('"endFailed"', b0, "A (#4162)")
check("A (#4162): the REPLACE over that row is answered as failed", not2xx(st), str(st))
check("A (#4162): workerd restarted on the same state (a new isolate)", restart())
v = value("closeprior")
check("A (#4162): the oracle: the rollback of a REPLACE restores the row it displaced", v == "v=before", v)
b0 = len(logs('"endFailed"'))
st, h, _ = req("put", "closea", "written", {"x-pf-fault-sql": "zzz-no-match", "x-pf-fault-end": "on"})
fired('"endFailed"', b0, "A")
check("A: the answer is not a 2xx (PHP's 2xx must not go out over a frame that stays open)", not2xx(st), "%s %s" % (st, h.get("x-write-loss")))
check("A: and it says so (x-write-loss, x-platform-error)", bool(h.get("x-write-loss")) and h.get("x-platform-error") == "internal", str((h.get("x-write-loss"), h.get("x-platform-error"))))
ok = restart()
check("A: workerd restarted on the same state (a new isolate)", ok)
v = value("closea")
check("A: the oracle: after the new isolate the row is NOT there", v == "v=", v)

at("A2")
# A2 (#3990): the frame close fails and the object LIVES ON. The next request writes another row and closes well: it must not keep the
# failed write with its own frame. No restart before the oracle.
st, _, _ = req("put", "closelive", "before"); check("A2: the first value is stored", st == 200 and value("closelive") == "v=before", str(st))
b0 = len(logs('"endFailed"')); r0 = len(logs('"recovered":true'))
st, h, _ = req("put", "closelive", "failed", {"x-pf-fault-sql": "zzz-no-match", "x-pf-fault-end": "on"})
fired('"endFailed"', b0, "A2")
check("A2: the answer is not a 2xx", not2xx(st), "%s %s" % (st, h.get("x-write-loss")))
st, _, _ = req("put", "closenext", "written"); check("A2: the next request in the same object writes and answers 200", st == 200, str(st))
check("A2: and its recovery rolled the failed request back first", until(lambda: len(logs('"recovered":true')) > r0, 8), "%d -> %d" % (r0, len(logs('"recovered":true'))))
v = value("closelive")
check("A2: the oracle: the failed write is NOT there, the value before it is", v == "v=before", v)
v = value("closenext")
check("A2: the oracle: the next request's own write is kept", v == "v=written", v)

at("A3")
# A3 (#4164): the failed request wrote a child row before its parent, in one INSERT. Its rollback deletes the parent while the child is
# still there, and a check at that moment refuses it: the frame stays stranded and every later request is a 503.
def text(op, v="v"):
    st, _, b = req(op, "k", v)
    return b.strip() if st == 200 else "(%s answered %s)" % (op, st)
v = text("fksetup"); check("A3: the table that references itself exists", v == "fksetup" and text("fkget") == "ids=", v)
v = text("fkbad"); check("A3: the instrument: the foreign key is enforced", v == "bad=false", v)
text("fkput", "10"); v = text("fkget"); check("A3: the instrument: the INSERT works when nothing fails", v == "ids=11,12", v)
b0 = len(logs('"endFailed"')); r0 = len(logs('"recovered":true'))
st, h, _ = req("fkput", "k", "20", {"x-pf-fault-sql": "zzz-no-match", "x-pf-fault-end": "on"})
fired('"endFailed"', b0, "A3")
check("A3: the answer is not a 2xx", not2xx(st), "%s %s" % (st, h.get("x-write-loss")))
v = text("fkget"); check("A3: the oracle: the next request answers, and the failed rows are NOT there", v == "ids=11,12", v)
check("A3: and its recovery rolled the failed request back", until(lambda: len(logs('"recovered":true')) > r0, 8), "%d -> %d" % (r0, len(logs('"recovered":true'))))
v = text("fkbad"); check("A3: the foreign key is still enforced after the rollback", v == "bad=false", v)

at("B")
# B (#1577): the PHP COMMIT fails
b0 = len(logs('"fault-inject"'))
st, h, _ = req("commit", "commitb", "written", {**SQL, "x-pf-fault-sql": "txn:commit"})
fired('"fault-inject"', b0, "B")
check("B: the answer is not a 2xx (a failed COMMIT is a failed request)", not2xx(st), "%s %s" % (st, h.get("x-write-loss")))
check("B: and it carries x-write-loss (the lost-write answer, not just any 5xx)", bool(h.get("x-write-loss")), str(h.get("x-write-loss")))
v = value("commitb")
check("B: the oracle: the row is NOT there", v == "v=", v)

at("C")
# C (#1578): a platform text the object did not know, and a SQLite statement error that must stay 200
for kind, expect_fail in (("storage", True), ("internal", True), ("unknown", True), ("other", False)):
    b0 = len(logs('"fault-inject"'))
    st, h, _ = req("put", "cls" + kind, "written", {**SQL, "x-pf-fault-sql-kind": kind})
    fired('"fault-inject"', b0, "C %s" % kind)
    if expect_fail: check("C %s: the answer is not a 2xx" % kind, not2xx(st), "%s" % st)
    else: check("C %s: a SQLite statement error keeps wpdb's answer (200): the classifier does not fail everything closed" % kind, st == 200, "%s" % st)
    v = value("cls" + kind)
    check("C %s: the oracle: the row is NOT there" % kind, v == "v=", v)

# C2 (#1578 review): ROLLBACK TO SAVEPOINT on a missing name is MySQL error 1305 too: deterministic, the request is NOT failed.
st, h, _ = req("savepoint", "svp", "written")
check("C savepoint: a missing SAVEPOINT keeps wpdb's answer (200), no false write-loss", st == 200 and not h.get("x-write-loss"), "%s %s" % (st, h.get("x-write-loss")))
v = value("svp")
check("C savepoint: and the write after it landed", v == "v=written", v)

at("D")
# D (#1579): a refused write
b0 = len(logs('"fault-inject"'))
st, h, _ = req("put", "refd", "written", {**SQL, "x-pf-fault-sql-kind": "refused"})
fired('"fault-inject"', b0, "D")
check("D: a non-retryable 500 naming the refusal (x-sql-refused, no Retry-After)", st == 500 and h.get("x-sql-refused") == "too-big" and not h.get("retry-after"), "%s %s %s" % (st, h.get("x-sql-refused"), h.get("retry-after")))
v = value("refd")
check("D: the oracle: the row is NOT there", v == "v=", v)

at("E")
# E (#1580): a GET that writes, killed after its commit point, is never repeated and never told "try again"
def logs_n(*needles): return sum(len(logs(x)) for x in needles)
def g1(): 
    s = value("g1"); return int(s[2:]) if s[2:].isdigit() else -1
st, _, _ = req("getwrites"); check("E: one plain run: g1 = 1", value("g1") == "v=1", value("g1"))
for name, seam in (("memory", {"x-pf-fault-kill": "after-handle"}), ("internal", {"x-pf-fault-kill": "after-handle-internal"})):
    r0 = logs_n('"isolate-reset-retry"', '"retry-gate"', '"platform-internal"'); before = g1()
    st, h, _ = req("getwrites", seam=seam)
    t0 = time.time()
    while logs_n('"isolate-reset-retry"', '"retry-gate"', '"platform-internal"') <= r0 and time.time() - t0 < 8: time.sleep(0.5)
    check("E %s: the fault FIRED (the Worker's retry decision ran)" % name, logs_n('"isolate-reset-retry"', '"retry-gate"', '"platform-internal"') > r0)
    check("E %s: the answer is not a 2xx and is the write-loss 500, not the 503 'try again'" % name, st == 500 and bool(h.get("x-write-loss")) and not h.get("retry-after"), "%s %s %s" % (st, h.get("x-write-loss"), h.get("retry-after")))
    a1 = g1()
    check("E %s: the oracle: the kept part ran once (g1 + 1), never twice" % name, a1 == before + 1, "%d -> %d" % (before, a1))
# E4 a POST killed after its commit point: never retried (RETRY_METHODS holds only the safe methods)
before = g1()
st, h, _ = req("getwrites", seam={"x-pf-fault-kill": "after-handle"}, method="POST")
check("E POST: the answer is the write-loss 500", st == 500 and bool(h.get("x-write-loss")), "%s %s" % (st, h.get("x-write-loss")))
a1 = g1()
check("E POST: the oracle: the kept part ran once, the POST was not retried", a1 == before + 1, "%d -> %d" % (before, a1))
# E4b a POST that wrote NOTHING, killed: still never retried (a POST may have run in part; the frame gate would not catch this one)
st, h, _ = req("get", "g1", seam={"x-pf-fault-kill": "after-handle"}, method="POST")
check("E POST read-only: not retried: the write-loss 500, no x-isolate-retry", st == 500 and bool(h.get("x-write-loss")) and not h.get("x-isolate-retry"), "%s %s %s" % (st, h.get("x-write-loss"), h.get("x-isolate-retry")))
# E5 a GET that wrote NOTHING, killed: no frame, so the retry is allowed and answers 200 (the retry arm of the gate)
r0 = logs_n('"retry-gate"')
st, h, _ = req("get", "g1", seam={"x-pf-fault-kill": "after-handle"})
check("E read: a killed GET that wrote nothing is retried, and answers 200", st == 200 and h.get("x-isolate-retry") == "1", "%s %s" % (st, h.get("x-isolate-retry")))
t0 = time.time()
while time.time() - t0 < 10 and not (logs_n('"retry-gate"') > r0 and any('"retry":true' in l for l in logs('"retry-gate"')[r0:])): time.sleep(0.5)  # dev.log may lag the response
check("E read: and the gate probed first (retry-gate, retry true)", logs_n('"retry-gate"') > r0 and any('"retry":true' in l for l in logs('"retry-gate"')[r0:]))
# E6 a second death after a permitted retry: the gate probes again; nothing was kept, so the 503 'try again' is allowed
r0 = logs_n('"retry-gate"')
st, h, _ = req("get", "g1", seam={"x-pf-fault-kill": "after-handle", "x-pf-fault-kill-count": "2"})
check("E second death: a read killed twice answers the 503 (nothing kept)", st == 503, "%s" % st)
t0 = time.time()
while logs_n('"retry-gate"') - r0 < 2 and time.time() - t0 < 10: time.sleep(0.5)  # dev.log may lag the response
check("E second death: the gate probed on BOTH deaths", logs_n('"retry-gate"') - r0 >= 2, "%d probes" % (logs_n('"retry-gate"') - r0))

at("F")
# F (#1581): a statement fails inside a cron leg
NEEDLE = "REPLACE INTO `wp_pf_wt`"  # only the cron hook writes while F waits; the verifying reads contain no REPLACE
c0 = len(logs('"fault-inject"')); w0 = len(logs('"kind":"cron"'))
# One request schedules the event AND arms the failure for the next cron leg (the armed statement outlives its request).
# The cron cache is NOT bypassed (no x-oc-off) and the schedule is read back, so a leg that ran before it cannot write a stale
# `cron` option over it unseen (ernst, R1582): retry the schedule until the database holds it.
scheduled = False
for attempt in range(5):
    st, _, _ = req("cronsched", seam={"x-pf-fault-sql": NEEDLE, "x-pf-fault-sql-cron": "on"}, extra={"x-oc-off": None})
    _, _, s = req("cronstate")
    if "scheduled=1" in s: scheduled = True; break
    time.sleep(1)
check("F: the cron event is scheduled (read back from the database)", st == 200 and scheduled, s.strip())
t0 = time.time()
while len(logs('"fault-inject"')) <= c0 and time.time() - t0 < 150: time.sleep(1)
fired('"fault-inject"', c0, "F")
time.sleep(3)
w1 = len(logs('"kind":"cron"'))
check("F: a counted write-loss event of kind cron is logged for the leg", w1 > w0, "%d -> %d" % (w0, w1))
t0 = time.time(); s = ""
while time.time() - t0 < 60:
    _, _, s = req("cronstate")
    if "ran=ran" in s: break
    time.sleep(2)
check("F: the oracle: the event was NOT lost and NOT marked done over the lost write: it ran again (ran=ran)", "ran=ran" in s, s.strip())

at("G")
# G (#1581, ernst R1582B finding 1): a request that queues behind a cron leg keeps ITS OWN frame. The leg's frame is armed, judged and
# closed inside the PHP lock; outside it, the request armed first and the leg's close then closed the request's frame, so a killed GET
# that writes was retried onto its kept part (g1 1 -> 3). The slow leg makes outbound requests (they yield, so a request can enter).
def leg_marks(): return len(logs('"hook":"pf_wt_cron"'))
def leg_dones(): return len(logs('"m":"cron","done"'))
def queued_behind_leg(name, cron_fault):
    req("put", "slowleg", "1")
    ok = False
    for attempt in range(3):
        before = g1()
        m0 = leg_marks(); d0 = leg_dones()
        seam = {"x-pf-fault-sql": NEEDLE, "x-pf-fault-sql-cron": "on"} if cron_fault else None
        for a in range(5):
            req("cronsched", seam=seam, extra={"x-oc-off": None})
            if "scheduled=1" in req("cronstate")[2]: break
            time.sleep(1)
        t0 = time.time()
        while leg_marks() <= m0 and time.time() - t0 < 150: time.sleep(0.03)
        sent_in_leg = leg_dones() == d0  # the leg's done line has not been logged yet: the request is sent DURING the leg
        st, h, _ = req("getwrites", seam={"x-pf-fault-kill": "after-handle"})
        after = g1()
        if sent_in_leg: ok = True; break
        print("  (%s: the leg finished before the request was sent; trying again)" % name)
    req("put", "slowleg", "0")
    check("G %s: the request was sent while the leg ran (the race the review measured)" % name, ok)
    check("G %s: the killed GET that writes is NOT told to try again and NOT repeated: the write-loss 500" % name, st == 500 and bool(h.get("x-write-loss")) and not h.get("x-isolate-retry"), "%s %s %s" % (st, h.get("x-write-loss"), h.get("x-isolate-retry")))
    check("G %s: the oracle: its kept part ran once (g1 + 1), never twice" % name, after == before + 1, "%d -> %d" % (before, after))
    if not cron_fault:
        # A clean leg's own work must be KEPT (its frame closed inside the lock): a later request's recovery must not undo it.
        req("get", "k"); req("get", "k")
        s = ""
        t1 = time.time()
        while time.time() - t1 < 60:
            _, _, s = req("cronstate")
            if "ran=ran" in s: break
            time.sleep(2)
        check("G %s: the oracle: the clean leg's own write is kept after later requests (its frame was closed, not left open)" % name, "ran=ran" in s, s.strip())
queued_behind_leg("lossy leg", True)
queued_behind_leg("clean leg", False)

at("I")
# I (#1589, ernst R1582C): the leg's frame close is TESTED. A clean leg, NO request after it, then a restart: recovery must not undo the finished
# leg. (With the close removed the leg's frame stays open in storage and the next isolate's recovery undoes the leg's own write: ran= is empty.)
req("put", "cron", "none")  # the oracle row starts at a value only the leg's own write can change
i_m0 = leg_marks(); i_d0 = leg_dones()
req("cronsched", extra={"x-oc-off": None})
check("I: a clean leg ran the event", until(lambda: leg_marks() > i_m0 and leg_dones() > i_d0, 150))
time.sleep(1)
# The new isolate must not run the event AGAIN before the read (an undone leg would be re-run by the next leg and look kept): the restart
# sets the cron interval to 10 minutes, so the alarm already stored finds no leg due.
subprocess.run(["./run.sh", "--stop"], capture_output=True)
quiet = os.environ["VARS"].replace("CRON_INTERVAL_MS:5000", "CRON_INTERVAL_MS:600000")
r_ok = subprocess.run(["bash", "-c", "DEV_LOCAL=1 DEV_LOG_LEVEL=log DEV_VARS=\"" + quiet + "\" ./run.sh _ping"], capture_output=True).returncode == 0 and ready()
check("I: workerd restarted with NO request after the leg (a new isolate, cron quiet)", r_ok)
_, _, s = req("cronstate")
check("I: the oracle: the finished leg's write is KEPT after the restart (its frame was closed)", "ran=ran" in s, s.strip())

assert restart()  # back to the short cron interval for H

at("H")
# H (#1581, ernst R1582B finding 2): a leg that lost a write is left UNFINISHED, so it counts as a death and the leg after two in a row
# BACKS OFF (2 minutes here) instead of rolling back every tick. Last case: it silences cron for the rest of the run.
w0 = len(logs('"kind":"cron"')); b0 = len(logs('"skipped":"backoff"'))
SEAM_CRON = {"x-pf-fault-sql": NEEDLE, "x-pf-fault-sql-cron": "on"}
for a in range(5):
    req("cronsched", seam=SEAM_CRON, extra={"x-oc-off": None})
    if "scheduled=1" in req("cronstate")[2]: break
    time.sleep(1)
until(lambda: len(logs('"kind":"cron"')) >= w0 + 1, 150)
req("get", "k", seam=SEAM_CRON)  # arm the failure again for the NEXT leg
check("H: two lossy legs in a row (the fault fired twice)", until(lambda: len(logs('"kind":"cron"')) >= w0 + 2, 60), "%d -> %d" % (w0, len(logs('"kind":"cron"'))))
check("H: the third leg BACKS OFF (skipped: backoff, deaths 2): a leg that fails every time does not roll back every tick", until(lambda: len(logs('"skipped":"backoff"')) > b0, 60), "%d -> %d" % (b0, len(logs('"skipped":"backoff"'))))
print("write-truth: %d failing" % len(fails))
sys.exit(1 if fails else 0)
PY
