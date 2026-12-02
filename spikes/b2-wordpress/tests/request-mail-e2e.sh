#!/bin/bash
# #1633: a request's mail is decided after its last failure point. On WordPress in local workerd (dosql-local, the local
# send_email binding, no Cloudflare site), with the frame-close seam (fault-inject.mjs: FAULT_INJECT set, spike token,
# x-pf-fault: sql-fail and x-pf-fault-end: on, the throwaway/local measurement rule):
#   1. a password reset (wp_mail in a request) that SUCCEEDS sends its mail exactly once, and holds nothing;
#   2. the same request with its frame close forced to fail answers a failure, sends 0 mails, and logs one email-held
#      event (why frame-close).
# Red before #1633: case 2 SENT the mail (one email-sent, no email-held) on a request the client was told had failed.
#   tests/request-mail-e2e.sh   (in spikes/b2-wordpress, after prepare.sh and build.sh)
set -u
cd "$(dirname "$0")/.." || exit 1
export PORT=${PORT:-8792} DEV_ENV=${DEV_ENV:-dosql-local}
B=http://localhost:$PORT; PW=${ADMIN_PASSWORD:-local-spike-password}; TOK=${SPIKE_TOKEN:-local-spike-token}
STATE=$(mktemp -d "${TMPDIR:-/tmp}/request-mail.XXXXXX"); export PERSIST_TO=$STATE
trap './run.sh --stop > /dev/null 2>&1; rm -rf "$STATE"' EXIT
DEV_LOCAL=1 DEV_LOG_LEVEL=log DEV_VARS="PHP_RECYCLE:off FAULT_INJECT:sql-fail REQUEST_FRAMES:on MAIL_FROM:wordpress@skyphusion.org CRON_INTERVAL_MS:3600000" ./run.sh _ping > /dev/null || { echo "request-mail: wrangler dev did not start"; tail -20 dev.log; exit 1; }
curl -sf -m 300 -H "x-spike-token: $TOK" -H "x-admin-email: pf1633-test@skyphusion.org" -X POST -H "x-admin-password: $PW" "$B/_install" > /dev/null || { echo "request-mail: /_install failed"; exit 1; }
curl -s -m 60 -o /dev/null "$B/"
B=$B TOK=$TOK python3 -I - <<'PY'
import os, re, sys, time, urllib.parse, urllib.request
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
print("%d failing case(s)" % len(fails))
sys.exit(1 if fails else 0)
PY
