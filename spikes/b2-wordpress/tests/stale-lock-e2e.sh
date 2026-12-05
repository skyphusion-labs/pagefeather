#!/bin/bash
# #1060, REVISED by #1571 (the lead's rulings on R1584-ERNST, 2026-12-01). The old contract: a stuck head sheds the queue (503 or 429, x-php-lock: shed,
# why stuck) and no second runtime ever boots. #1571 REVERSES that for a run that is truly stuck (it is ENDED; tests/php-lock-release-e2e.sh holds
# that: the shed, the end, the next request served). What this test holds now is the other half of the new contract, the one #1060 was really about:
# a SLOW run that is WORKING is never ended and never has a second runtime booted beside it.
#   1. A holds the PHP lock on ONE outbound call to a local server that answers 200 after 12 s. The lock bounds are shortened to
#      PHP_LOCK_STALE_MS 6000 and PHP_LOCK_STALL_MS 3000, so the call outlives BOTH (the old rule would have ended it at 6 s);
#   2. B, C and D queue behind A. An outbound call in flight is progress until its own timeout, so none of them is shed as stuck and none ends A;
#   3. A answers 200 with its call's answer; B, C and D answer 200 after it; no `stuck` line, no `run-ended`, and NO new runtime boots.
#   tests/stale-lock-e2e.sh   (in spikes/b2-wordpress, after prepare.sh and build.sh; saves and restores build/)
set -u
cd "$(dirname "$0")/.." || exit 1
export PORT=${PORT:-8787} DEV_ENV=${DEV_ENV:-dosql-local}
B=http://localhost:$PORT; PW=${ADMIN_PASSWORD:-local-spike-password}; TOK=${SPIKE_TOKEN:-local-spike-token}
STATE=$(mktemp -d "${TMPDIR:-/tmp}/stale-lock.XXXXXX"); export PERSIST_TO=$STATE/db
[ -d build ] || { echo "stale-lock: no build/ (run build.sh first)"; exit 1; }
cp -a build "$STATE/build.saved" || { echo "stale-lock: could not save build/"; exit 1; }
HANG_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
# A local server that answers HTTP 200 after 12 s (a slow call that WORKS).
python3 -I -c '
import sys, time, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        time.sleep(12)
        self.send_response(200); self.send_header("content-length", "2"); self.end_headers(); self.wfile.write(b"ok")
    def log_message(self, *a): pass
s = ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H)
threading.Timer(float(sys.argv[2]), s.shutdown).start()
s.serve_forever()
' "$HANG_PORT" 120 &
HANG=$!
trap 'kill $HANG 2>/dev/null; ./run.sh --stop > /dev/null 2>&1; rm -rf build && mv "$STATE/build.saved" build || echo "stale-lock: build/ was NOT restored"; rm -rf "$STATE"' EXIT
IMPORT_CONTENT="$PWD/tests/fixtures/stale-lock" IMPORT_MU_PLUGINS=pf1060-hang.php ./build.sh > "$STATE/build.log" 2>&1 || { echo "stale-lock: build failed"; tail -5 "$STATE/build.log"; exit 1; }
DEV_LOCAL=1 DEV_LOG_LEVEL=log DEV_VARS="HTTP_ALLOW_HOSTS:127.0.0.1 PHP_LOCK_STALE_MS:6000 PHP_LOCK_STALL_MS:3000" ./run.sh _ping > /dev/null || { echo "stale-lock: wrangler dev did not start"; tail -20 dev.log; exit 1; }
curl -q -sf -m 300 -H "x-spike-token: $TOK" -X POST -H "x-admin-password: $PW" "$B/_install" > /dev/null || { echo "stale-lock: /_install failed"; exit 1; }
curl -q -s -m 60 -o /dev/null -H "x-spike-token: $TOK" "$B/?pf1060=ok" # the runtime is booted and warm
boots0=$(grep -c '"m":"boot"' dev.log)
OUT=$STATE/out; mkdir -p "$OUT"
probe() { curl -q -s -m 200 -o "$OUT/$1.body" -D "$OUT/$1.hdr" -w '%{http_code} %{time_total}' -H "x-spike-token: $TOK" "$B/$2" > "$OUT/$1.st"; }
probe A "?pf1060=hang&port=$HANG_PORT" &
sleep 2
for n in B C D; do probe $n "?pf1060=ok&n=$n" & sleep 1; done
for n in A B C D; do while [ ! -s "$OUT/$n.st" ]; do sleep 1; done; done
boots1=$(grep -c '"m":"boot"' dev.log)
fails=0
read -r code t < "$OUT/A.st"
echo "stale-lock: A (one outbound call that answers after 12 s, past both bounds): $code after ${t}s"
grep -q '"hang":"done","error":null' "$OUT/A.body" && [ "$code" = 200 ] || { echo "stale-lock: FAIL A was ended or its call failed (status $code, body: $(head -c 120 "$OUT/A.body"))"; fails=1; }
for n in B C D; do
  read -r code t < "$OUT/$n.st"
  echo "stale-lock: $n queued behind the slow run: $code after ${t}s"
  [ "$code" = 200 ] || { echo "stale-lock: FAIL $n did not answer 200 (status $code): a slow run that works must not shed or end the queue"; fails=1; }
done
echo "stale-lock: new boots while A ran: $((boots1 - boots0))"
[ "$((boots1 - boots0))" = 0 ] || { echo "stale-lock: FAIL a second runtime booted beside the live one"; fails=1; }
if grep -q '"why":"stuck"' dev.log || grep -q '"event":"run-ended"' dev.log; then echo "stale-lock: FAIL the lock called a working run stuck or ended it"; fails=1; fi
[ "$fails" = 0 ] || { echo "stale-lock: FAIL"; exit 1; }
echo "stale-lock: ok: a slow outbound call that works was not ended, nothing was shed, and no second runtime booted"
