#!/bin/bash
# #1633: a request's mail is decided after its last failure point. On WordPress in local workerd (dosql-local, the local
# send_email binding, no Cloudflare site), with the frame-close seam (fault-inject.mjs: FAULT_INJECT set, spike token,
# x-pf-fault: sql-fail and x-pf-fault-end: on, the throwaway/local measurement rule):
#   1. a password reset (wp_mail in a request) that SUCCEEDS sends its mail exactly once, and holds nothing;
#   2. the same request with its frame close forced to fail answers a failure, sends 0 mails, and logs one email-held
#      event (why frame-close); and a cron drain afterwards (/_runcron) still sends 0 (the held mail is GONE from the list);
#   3. (RV-1642) run A calls wp_mail and STALLS on its next write (the stall seam), the lock ENDS it (run-ended): its mail is held
#      where it is ended (one email-held, why run-ended) and /_runcron sends 0. Then run B calls wp_mail and stalls at its own next
#      write; A is released late (its tail refused). B's mail must still be sent exactly once (the late settle of A did not clear it).
# Red before #1633: case 2 SENT the mail (one email-sent, no email-held) on a request the client was told had failed.
#   tests/request-mail-e2e.sh   (in runtime, after prepare.sh and build.sh)
set -u
cd "$(dirname "$0")/.." || exit 1
export PORT=${PORT:-8792} DEV_ENV=${DEV_ENV:-dosql-local}
B=http://localhost:$PORT; PW=${ADMIN_PASSWORD:-local-spike-password}; TOK=${SPIKE_TOKEN:-local-spike-token}
STATE=$(mktemp -d "${TMPDIR:-/tmp}/request-mail.XXXXXX"); export PERSIST_TO=$STATE/db
[ -d build ] || { echo "request-mail: no build/ (run build.sh first)"; exit 1; }
cp -a build "$STATE/build.saved" || { echo "request-mail: could not save build/"; exit 1; }
trap './run.sh --stop > /dev/null 2>&1; rm -rf build && mv "$STATE/build.saved" build || echo "request-mail: build/ was NOT restored"; rm -rf "$STATE"' EXIT
IMPORT_CONTENT="$PWD/tests/fixtures/request-mail" IMPORT_MU_PLUGINS="pf1633-mail.php" ./build.sh > "$STATE/build.log" 2>&1 || { echo "request-mail: build.sh failed"; tail -5 "$STATE/build.log"; exit 1; }
DEV_LOCAL=1 DEV_LOG_LEVEL=log DEV_VARS="PHP_RECYCLE:off FAULT_INJECT:sql-fail REQUEST_FRAMES:on MAIL_FROM:wordpress@skyphusion.org CRON_INTERVAL_MS:3600000 CRON_IDLE_GATE:off PHP_LOCK_STALE_MS:4000 PHP_LOCK_STALL_MS:2000" ./run.sh _ping > /dev/null || { echo "request-mail: wrangler dev did not start"; tail -20 dev.log; exit 1; }
curl -q -sf -m 300 -H "x-spike-token: $TOK" -H "x-admin-email: pf1633-test@skyphusion.org" -X POST -H "x-admin-password: $PW" "$B/_install" > /dev/null || { echo "request-mail: /_install failed"; exit 1; }
curl -q -s -m 60 -o /dev/null "$B/"
B=$B TOK=$TOK python3 -I - <<'PY'
import os, re, sys, threading, time, urllib.parse, urllib.request
B = os.environ["B"]; TOK = os.environ["TOK"]
fails = []
def check(name, cond):
    print("  %-4s %s" % ("ok" if cond else "FAIL", name)); cond or fails.append(name)
def log():
    try: return open("dev.log", errors="replace").read()
    except Exception: return ""
def count(needle): return len(re.findall(needle, log()))
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k): return None
op = urllib.request.build_opener(NoRedirect)
def get(path, timeout=60):
    try:
        x = op.open(urllib.request.Request(B + path, headers={"x-spike-token": TOK}), timeout=timeout); return x.status
    except urllib.error.HTTPError as e: return e.code
def reset(seam):
    h = {"Content-Type": "application/x-www-form-urlencoded", "x-spike-token": TOK}
    if seam: h.update({"x-pf-fault": "sql-fail", "x-pf-fault-end": "on"})
    r = urllib.request.Request(B + "/wp-login.php?action=lostpassword", data=urllib.parse.urlencode({"user_login": "admin"}).encode(), headers=h, method="POST")
    try:
        x = op.open(r, timeout=180); return x.status, dict(x.headers)
    except urllib.error.HTTPError as e: return e.code, dict(e.headers)
def settle(needle, want, secs=20):
    t0 = time.time()
    while time.time() - t0 < secs and count(needle) < want: time.sleep(1)
    time.sleep(4)  # a send that should NOT happen has time to show
    return count(needle)
sent0, held0 = count(r'"m":"email-sent"'), count(r'"m":"email-held"')
st, _ = reset(False)
sent = settle(r'"m":"email-sent"', sent0 + 1) - sent0; held = count(r'"m":"email-held"') - held0
print("  case 1 (success): status %s, sent %d, held %d" % (st, sent, held))
check("case 1: the request succeeded (302 to the confirm page)", st == 302)
check("case 1: the mail went exactly once", sent == 1)
check("case 1: nothing was held", held == 0)
sent0, held0 = count(r'"m":"email-sent"'), count(r'"m":"email-held"')
st, h = reset(True)
sent = settle(r'"m":"email-sent"', sent0 + 1) - sent0; held = count(r'"m":"email-held"') - held0
fired = "frame close, injected" in log() or "injected0002" in log()
print("  case 2 (frame close forced to fail): status %s, sent %d, held %d, seam fired %s" % (st, sent, held, fired))
check("case 2: the fault fired (the injected frame-close text is in the log)", fired)
check("case 2: the client got a failure (500)", st == 500)
check("case 2: 0 mails were sent", sent == 0)
check("case 2: exactly one email-held event", held == 1)
check("case 2: the held event says why (frame-close)", bool(re.search(r'"m":"email-held"[^\n]*"why":"frame-close"', log())))
# RV-1642 B2: a cron drain after the hold must find nothing to send. A hold that left the mail in the list would send it here.
sent0 = count(r'"m":"email-sent"')
get("/_runcron", timeout=180)
time.sleep(5)
check("case 2: a cron drain (/_runcron) after the hold sends 0 (the held mail is gone from the list)", count(r'"m":"email-sent"') - sent0 == 0)

# case 3 (RV-1642 B1): the lock ENDS a run that called wp_mail; its mail is held there, and its late settle must not touch B's mail.
def mailreq(tag, seam, res, key, timeout=240):
    h = {"x-spike-token": TOK, **seam}
    r = urllib.request.Request(B + "/?pf1633=mail&tag=" + tag, headers=h)
    try:
        x = op.open(r, timeout=timeout); res[key] = (x.status, x.read().decode("utf8", "replace"))
    except urllib.error.HTTPError as e: res[key] = (e.code, e.read().decode("utf8", "replace"))
    except Exception as e: res[key] = (0, str(e))
    res[key + "_done"] = time.time()
def stalls(): return len(re.findall(r'"fault-inject"[^\n]*"at":"stall"', log()))
# The interleave is read from the ORDER of the server's own lines, not from when A's client got its answer (#4951: that answer
# waits for the /_frame probe, which queues behind B for the PHP lock). B's stall line: B is mid-run with its mail queued. A's
# late settle (its late statement refused, epoch 1, and its "released") must come after that line and before B's "released".
# The two "released" lines are told apart by how long the run took: A stalls for 16000 ms, B for 9000 ms.
def releases(lines, lo, hi):
    out = []
    for i, l in enumerate(lines):
        m = re.search(r'"event":"released","ranMs":(\d+)', l)
        if m and lo <= int(m.group(1)) < hi: out.append(i)
    return out
def a_released(lines): return releases(lines, 15000, 10**9)
def interleaved(lines):
    stall = [i for i, l in enumerate(lines) if '"fault-inject"' in l and '"at":"stall"' in l]
    refused = [i for i, l in enumerate(lines) if '"event":"late-statement-refused","epoch":1}' in l]
    a_end, b_end = a_released(lines), releases(lines, 9000, 15000)
    if len(stall) < 2 or not (refused and a_end and b_end): return False
    return stall[1] < refused[0] < b_end[0] and stall[1] < a_end[0] < b_end[0]
res = {}
mark = len(log())
sent0, held0, ended0, s0 = count(r'"m":"email-sent"'), count(r'"m":"email-held"'), count(r'"event":"run-ended"'), stalls()
ta = threading.Thread(target=mailreq, args=("a", {"x-pf-fault": "sql-fail", "x-pf-fault-stall": "pf1633_after_a", "x-pf-fault-stall-ms": "16000"}, res, "a"))
ta.start()
check("case 3: A stalled after its wp_mail (the fault fired)", (lambda: [time.sleep(0.25) for _ in range(120) if stalls() <= s0] and stalls() > s0)())
try:
    urllib.request.urlopen(urllib.request.Request(B + "/?pf1633=ping", headers={"x-spike-token": TOK}), timeout=60)
except urllib.error.HTTPError: pass
t0 = time.time()
while time.time() - t0 < 20 and count(r'"event":"run-ended"') <= ended0: time.sleep(0.5)
check("case 3: the lock ENDED A (run-ended logged)", count(r'"event":"run-ended"') > ended0)
time.sleep(1)
heldA = count(r'"m":"email-held"') - held0
check("case 3: A's mail was held where A was ended: one email-held (why run-ended)", heldA == 1 and bool(re.search(r'"m":"email-held"[^\n]*"why":"run-ended"', log())))
get("/_runcron", timeout=180)
time.sleep(5)
check("case 3: a cron drain after A was ended sends 0 (A's mail is not sent)", count(r'"m":"email-sent"') - sent0 == 0)
# B calls wp_mail and stalls at its own next write (9 s). A's stalled statement resumes on its own 16 s after it stalled, so A's late
# settle (RunEnded) runs while B is mid-run with its mail queued: the interleave of RV-1642 B1.
res["b_start"] = time.time()
tb = threading.Thread(target=mailreq, args=("b", {"x-pf-fault": "sql-fail", "x-pf-fault-stall": "pf1633_after_b", "x-pf-fault-stall-ms": "9000"}, res, "b"))
tb.start(); tb.join(120); ta.join(60)
time.sleep(5)
print("  case 3: A answered %s, B answered %s" % (res.get("a", ("none",))[0], res.get("b", ("none",))[0]))
lines = log()[mark:].splitlines()
happened = interleaved(lines)
check("case 3: the interleave happened: A settled late while B was mid-run (B stalled, then A's late settle, then B ended)", happened)
# The control for that check, on this run's own lines: A's late settle moved after B's end, or before B's stall, must not pass.
late = [i for i, l in enumerate(lines) if '"event":"late-statement-refused"' in l or i in a_released(lines)]
moved = [lines[i] for i in late]; rest = [l for i, l in enumerate(lines) if i not in late]
check("case 3: control: A settling after B's end does not count as the interleave", happened and not interleaved(rest + moved))
check("case 3: control: A settling before B started does not count as the interleave", happened and not interleaved(moved + rest))
print("  case 3: A answered %.1f s and B %.1f s after B started" % (res.get("a_done", 0) - res["b_start"], res.get("b_done", 0) - res["b_start"]))
check("case 3: A did not answer a 2xx (it was ended)", res.get("a", (0,))[0] >= 400 or res.get("a", (0,))[0] == 0)
check("case 3: B answered 200", res.get("b", (0,))[0] == 200)
check("case 3: B's mail was sent exactly once (A's late settle did not clear it)", count(r'"m":"email-sent"') - sent0 == 1)
check("case 3: still exactly one email-held in all (A's, from abandonRun; none for B)", count(r'"m":"email-held"') - held0 == 1)
print("%d failing case(s)" % len(fails))
sys.exit(1 if fails else 0)
PY
