#!/bin/bash
# pagefeather#4317: the load steps against one direct MySQL test site, on a throwaway box (tools/box).
#
# Before `box.py create`, replace __PF_SHA__ with a full 40-hex pagefeather commit and read the line back:
#   sed 's/^PF_SHA=__PF_SHA__$/PF_SHA=<40 hex>/' tools/mysql-live/load-job.sh > <scratch>/job.sh && grep -n '^PF_SHA=' <scratch>/job.sh
# The creds file (box.py release) has exactly: B=https://<name>.<subdomain>.workers.dev  ADMIN_PASSWORD=...  SPIKE_TOKEN=...
#   export BOX_OUTPUTS="out.tgz STOP.txt?"
#
# Order: activate WooCommerce and read it back, then cached-sbjs, cached and nocache, each at 1 and 100 users for 60 s,
# with the client CPU of every second. It writes products and orders into the site: test sites only.
# Exit: 9 bad PF_SHA or creds; 10 tools; 12 clone; 13 activation; 14 read back; 22 a step failed or every request of a
# step failed; 23 the secret scan found a secret or did not work (nothing is shipped). What was measured before a stop
# still ships, but only after a scan that answered "nothing found".
# ADMIN_PASSWORD and SPIKE_TOKEN may hold only A-Z a-z 0-9 . _ ~ - (the generated ones are hex). No such value has an
# escaped or URL-encoded second form. The scan misses derived values such as base64 and hashes.
set -uo pipefail
export LC_ALL=C
umask 077
PF_SHA=__PF_SHA__
RT=${BOX_ROOT:-/root}
OUT=$RT/out; ST=$RT/stage; SRC=$RT/pagefeather; PATTERNS=$RT/patterns
REPO=${PF_REPO_URL:-https://github.com/skyphusion-labs/pagefeather.git}
export HOME=$RT DEBIAN_FRONTEND=noninteractive TZ=UTC
mkdir -p "$OUT" "$ST"; : > "$PATTERNS"
VMSTAT_PID=

stop() { echo "$2" > "$OUT/STOP.txt"; echo "stop $1: $2"; exit "$1"; }

finish() {
  local rc=$?
  [ -z "$VMSTAT_PID" ] || kill "$VMSTAT_PID" 2>/dev/null
  # With no patterns the job stopped before it measured anything, and there is nothing to ship.
  if [ -s "$PATTERNS" ]; then scan_and_ship; elif [ "$rc" -eq 0 ]; then withhold "missing scan patterns"; fi
  rm -f "$PATTERNS"
  exit "$rc"
}

withhold() { echo "$1; nothing shipped" >> "$OUT/STOP.txt"; echo "$1; nothing shipped"; rc=23; }

# Ships only when grep answers exactly 1, "nothing found". 0 is a match, anything else is a scan that did not work.
scan_and_ship() {
  local found
  # The positive control: the pattern file must find itself, or the scan proves nothing.
  grep -qF -f "$PATTERNS" "$PATTERNS"; found=$?
  [ "$found" = 0 ] || { withhold "the secret scan could not find its own values (grep exit $found)"; return; }
  grep -rqF -f "$PATTERNS" "$ST"; found=$?
  case $found in
    1) tar -czf "$OUT/out.tgz" -C "$ST" . || rc=22 ;;
    0) withhold "a secret is in the output" ;;
    *) withhold "the secret scan failed (grep exit $found)" ;;
  esac
}
trap finish EXIT

[[ $PF_SHA =~ ^[0-9a-f]{40}$ ]] || stop 9 "PF_SHA is not a full commit"
B='' ADMIN_PASSWORD='' SPIKE_TOKEN=''
while IFS='=' read -r key value || [ -n "$key" ]; do
  case $key in B) B=$value ;; ADMIN_PASSWORD) ADMIN_PASSWORD=$value ;; SPIKE_TOKEN) SPIKE_TOKEN=$value ;; esac
done < "$RT/creds.env"
# The admin password and the token go only to a workers.dev site.
[[ $B =~ ^https://[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$ ]] || stop 9 "B is not an https workers.dev site without a path"
[ -n "$ADMIN_PASSWORD" ] && [ -n "$SPIKE_TOKEN" ] || stop 9 "ADMIN_PASSWORD or SPIKE_TOKEN is empty"
SAFE='^[A-Za-z0-9._~-]+$'
[[ $ADMIN_PASSWORD =~ $SAFE ]] || stop 9 "ADMIN_PASSWORD has a character outside A-Za-z0-9._~-"
[[ $SPIKE_TOKEN =~ $SAFE ]] || stop 9 "SPIKE_TOKEN has a character outside A-Za-z0-9._~-"
printf '%s\n%s\n' "$ADMIN_PASSWORD" "$SPIKE_TOKEN" > "$PATTERNS"

for tool in git python3 curl vmstat; do
  command -v "$tool" >/dev/null && continue
  { apt-get update -qq && apt-get install -y -qq git python3 curl procps >/dev/null; } || stop 10 "the tools could not be installed"
  break
done
{ git clone -q "$REPO" "$SRC" && git -C "$SRC" checkout -q --detach "$PF_SHA"; } || stop 12 "clone or checkout failed"
[ "$(git -C "$SRC" rev-parse HEAD)" = "$PF_SHA" ] || stop 12 "the checkout is not PF_SHA"

# The same call and the same two answers as activate_woocommerce in deploy/install.sh.
active=0
for attempt in 1 2 3 4; do
  answer=$(curl -q -s -m 300 -X POST -K <(printf 'header = "x-spike-token: %s"\n' "$SPIKE_TOKEN") "$B/_activate?plugin=woocommerce/woocommerce.php")
  if grep -q '\\"active\\":true' <<<"$answer" && grep -q '\\"installed\\":true' <<<"$answer"; then active=1; break; fi
  echo "activation attempt $attempt did not report active and installed"
  sleep "$((attempt * ${ACT_PAUSE_S:-3}))"
done
[ "$active" = 1 ] || stop 13 "WooCommerce activation did not report active and installed"
# A separate read back: the Store API answers only when the plugin runs.
code=$(curl -q -s -m 120 -o /dev/null -w '%{http_code}' "$B/?rest_route=/wc/store/v1/products&per_page=1")
[ "$code" = 200 ] || stop 14 "the WooCommerce Store API read back answered $code, not 200"
echo "woocommerce active, Store API 200 at $(date -u +%FT%TZ)" > "$ST/activation.txt"

vmstat -n -t 1 > "$ST/vmstat.log" & VMSTAT_PID=$!
export B ADMIN_PASSWORD
setup=1
for mode in cached-sbjs cached nocache; do
  for level in 1 100; do
    step=$mode-$level
    echo "step $step start $(date -u +%FT%TZ)" >> "$ST/times.txt"
    env LOAD_MODE="$mode" LEVELS="$level" SECONDS="${STEP_SECONDS:-60}" WOO=1 SETUP="$setup" ERRLOG="$ST/errlog-$step.jsonl" \
      timeout -k 60 1200 python3 -I "$SRC/tests/load/load.py" > "$ST/load-$step.jsonl" 2> "$ST/load-$step.err"
    rc=$?
    setup=0
    echo "step $step end $(date -u +%FT%TZ) rc $rc" >> "$ST/times.txt"
    : >> "$ST/errlog-$step.jsonl"
    # The records are made after each step, so a later stop keeps them.
    rm -f "$ST/errors.jsonl"
    python3 -I "$SRC/tools/mysql-live/records.py" client --vmstat "$ST/vmstat.log" --out "$ST/errors.jsonl" "$ST"/errlog-*.jsonl \
      || stop 22 "the failed request records could not be written"
    [ "$rc" = 0 ] || stop 22 "step $step exited $rc"
    tail -1 "$ST/load-$step.jsonl" | python3 -I -c 'import json,sys; s=json.load(sys.stdin)["steps"]; sys.exit(0 if s and all(x["requests"] > x["errors"] for x in s) else 1)' \
      || stop 22 "step $step: no request succeeded, or the step has no readable result"
  done
done
echo "done"
