#!/bin/bash
# #3294 (Part of #1572) on local workerd: POST /_evict must not leave a retired PHP runtime resident beside the next boot,
# must answer 200, and must never reset the object under a live PHP run.
#   tests/evict-stack-e2e.sh   (in runtime, after prepare.sh and build.sh)
# dosql-local (PHP in the object, as on a site), PHP_RECYCLE off, PHP_MEMORY_REUSE and BOOT_GATE unset (the shipped default).
# ctx.abort() resets the OBJECT, not the isolate: the next request runs in the same isolate with the same module state. Before
# the fix /_evict dropped the runtime first, so its WebAssembly.Memory stayed resident (V8 runs no major GC in time, #598) and
# the next boot grew a second one beside it: memLive 2, retiredMem 1. Live, on a 128 MiB isolate, that is the memory reset on
# the first PHP page after an evict (measured on teststrummer, #3294). wrangler dev does not enforce the limit, so this checks
# the invariant (the ledger), not the death.
#   1. idle:  a page, POST /_evict (must answer 200), then a page with the ledger: 200, memLive 1, retiredMem 0.
#   2. busy:  a page stalls inside the PHP lock (the stall seam, 8 s); POST /_evict while it holds the lock must answer 409 at once
#             (never reset the object under the run: that strands the lock for 60 s and sheds the next request); the stalled page
#             then answers 200, a second POST /_evict answers 200, and the next page answers 200 with memLive 1.
#   3. control: POST /_evict with x-pf-evict-drop: 1 (the probes' opt-in: the old drop) must leave the retired memory beside the
#             next boot (memLive 2, retiredMem 1). If it does not, the ledger cannot see the stacking here, and arms 1 and 2 prove
#             nothing: exit 2 (could not measure).
set -u
cd "$(dirname "$0")/.." || exit 1
export DEV_ENV=${DEV_ENV:-dosql-local}
# shellcheck source=port.sh
. ./port.sh
TOK=${SPIKE_TOKEN:-local-spike-token}; PW=${ADMIN_PASSWORD:-local-spike-password}
ST=(-H "x-spike-token: $TOK")
STATE=$(mktemp -d "${TMPDIR:-/tmp}/evict-stack.XXXXXX"); export PERSIST_TO=$STATE/db
trap './run.sh --stop > /dev/null 2>&1; rm -rf "$STATE"' EXIT
DEV_LOCAL=1 DEV_LOG_LEVEL=log DEV_VARS="PHP_RECYCLE:off FAULT_INJECT:sql-fail CRON_IDLE_GATE:off" ./run.sh _ping > /dev/null || { echo "evict-stack: wrangler dev did not start"; tail -20 dev.log; exit 1; }
server_port || exit 1
B=http://localhost:$PORT
curl -q -sf -m 300 "${ST[@]}" -X POST -H "x-admin-password: $PW" "$B/_install" > /dev/null || { echo "evict-stack: /_install failed"; exit 1; }
fails=0
fail() { echo "evict-stack: FAIL $*"; fails=1; }
# req <name> [curl args...]: status in $STATE/<name>.st, headers in <name>.hdr
req() { local n=$1; shift; curl -q -s -m 120 -o "$STATE/$n.body" -D "$STATE/$n.hdr" -w '%{http_code}' "$@" > "$STATE/$n.st"; }
# ledger <name>: the runtimes of the ledger in that response's x-perf, as "memLive retiredMem retiredMemMiB"
ledger() {
  python3 -I - "$STATE/$1.hdr" <<'PY'
import json, sys
hdr = {}
for line in open(sys.argv[1], errors="replace"):
    if ":" in line:
        k, v = line.split(":", 1); hdr[k.strip().lower()] = v.strip()
rt = ((json.loads(hdr.get("x-perf", "{}") or "{}").get("mem") or {}).get("runtimes") or {})
print(rt.get("memLive", "none"), rt.get("retiredMem", "none"), rt.get("retiredMemMiB", "none"))
PY
}
# check_after <name> <label>: that page answered 200 with ONE live memory and nothing retired
check_after() {
  local code; code=$(cat "$STATE/$1.st"); read -r live retired mib <<< "$(ledger "$1")"
  echo "evict-stack: $2: status $code, memLive $live, retiredMem $retired ($mib MiB)"
  [ "$live" = none ] && { fail "$2: no ledger in x-perf (this check cannot see the runtimes)"; return; }
  [ "$code" = 200 ] || fail "$2: answered $code, not 200"
  { [ "$live" = 1 ] && [ "$retired" = 0 ]; } || fail "VIOLATION $2: the page booted beside a retired runtime still resident (memLive $live, retiredMem $retired, $mib MiB)"
}

# 1. idle evict
req p0 "$B/wp-login.php"; [ "$(cat "$STATE/p0.st")" = 200 ] || { echo "evict-stack: wp-login.php answered $(cat "$STATE/p0.st")"; exit 1; }
req e1 "${ST[@]}" -X POST "$B/_evict"
echo "evict-stack: idle POST /_evict: $(cat "$STATE/e1.st") $(head -c 200 "$STATE/e1.body")"
[ "$(cat "$STATE/e1.st")" = 200 ] || fail "idle POST /_evict answered $(cat "$STATE/e1.st"), not 200 (the evict takes effect, so the answer must say so)"
sleep 2
req p1 "${ST[@]}" -H 'x-mem-ledger: 1' "$B/wp-login.php"
check_after p1 "1. the first page after an idle evict"

# 2. busy evict: a page stalls on its first wp_options statement for 8 s, inside the PHP lock
s0=$(grep -c '"at":"stall"' dev.log)
req a "${ST[@]}" -H 'x-pf-fault: sql-fail' -H 'x-pf-fault-stall: wp_options' -H 'x-pf-fault-stall-ms: 8000' "$B/wp-login.php?busy=1" &
APID=$!
for _ in $(seq 1 60); do [ "$(grep -c '"at":"stall"' dev.log)" -gt "$s0" ] && break; sleep 0.5; done
if [ "$(grep -c '"at":"stall"' dev.log)" -gt "$s0" ]; then
  t0=$(date +%s)
  req e2 "${ST[@]}" -X POST "$B/_evict"
  t1=$(date +%s)
  echo "evict-stack: busy POST /_evict: $(cat "$STATE/e2.st") after $((t1 - t0)) s: $(head -c 200 "$STATE/e2.body")"
  [ "$(cat "$STATE/e2.st")" = 409 ] || fail "busy POST /_evict answered $(cat "$STATE/e2.st"), not 409: it reset the object under a live PHP run"
  [ $((t1 - t0)) -le 3 ] || fail "busy POST /_evict took $((t1 - t0)) s: the refusal must be immediate"
  wait "$APID"
  echo "evict-stack: the stalled page: $(cat "$STATE/a.st")"
  [ "$(cat "$STATE/a.st")" = 200 ] || fail "the page that held the lock answered $(cat "$STATE/a.st"), not 200 (the evict killed it)"
  req e3 "${ST[@]}" -X POST "$B/_evict"
  echo "evict-stack: POST /_evict once the run ended: $(cat "$STATE/e3.st")"
  [ "$(cat "$STATE/e3.st")" = 200 ] || fail "POST /_evict after the run ended answered $(cat "$STATE/e3.st"), not 200"
  sleep 2
  t0=$(date +%s)
  req p2 "${ST[@]}" -H 'x-mem-ledger: 1' "$B/wp-login.php"
  t1=$(date +%s)
  [ $((t1 - t0)) -le 30 ] || fail "the page after the busy evict took $((t1 - t0)) s (a stranded lock)"
  check_after p2 "2. the first page after the busy evict"
else
  wait "$APID"
  fail "the stall seam did not fire: the busy arm could not run (this is not a pass)"
fi
# 3. the positive control: the opt-in drop must show the stacking that arms 1 and 2 must not
req e4 "${ST[@]}" -H 'x-pf-evict-drop: 1' -X POST "$B/_evict"
echo "evict-stack: POST /_evict with x-pf-evict-drop: $(cat "$STATE/e4.st") $(head -c 200 "$STATE/e4.body")"
[ "$(cat "$STATE/e4.st")" = 200 ] || fail "POST /_evict with x-pf-evict-drop answered $(cat "$STATE/e4.st"), not 200"
grep -q '"runtime":"dropped"' "$STATE/e4.body" || fail "POST /_evict with x-pf-evict-drop did not say the runtime was dropped"
sleep 2
req p3 "${ST[@]}" -H 'x-mem-ledger: 1' "$B/wp-login.php"
read -r live retired mib <<< "$(ledger p3)"
echo "evict-stack: 3. control, the first page after the opt-in drop: status $(cat "$STATE/p3.st"), memLive $live, retiredMem $retired ($mib MiB)"
[ "$fails" = 0 ] || { echo "evict-stack: FAIL"; exit 1; }
{ [ "$live" = 2 ] && [ "$retired" = 1 ]; } || { echo "evict-stack: could not measure: the opt-in drop left memLive $live, retiredMem $retired, so this ledger does not see a retired memory here"; exit 2; }
echo "evict-stack: ok: /_evict answers 200, leaves ONE live memory for the next page, and refuses (409) under a live PHP run (the control drop showed the stacking)"
