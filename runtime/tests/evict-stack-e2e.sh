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
#   1. idle:  a page, POST /_evict (must answer 200), the drain's abort (why idle), then a page with the ledger: 200, memLive 1,
#             retiredMem 0.
#   2. busy:  a page stalls inside the PHP lock (the stall seam, 6 s). POST /_evict while it holds the lock must answer 200 at once
#             (no 409 hold, REVIEW-3312-ERNST F3) and DRAIN: a page that arrives now answers the retryable 503 (x-pf-evicting) and
#             runs no PHP (F2); a second POST /_evict answers 200 (already draining); the stalled page answers 200 (never reset under
#             its run); only then the abort (why idle); /_evict answers 200 again; the next page answers 200 with memLive 1.
#   3. bound (run last): a page stalls past the drain bound (14 s > 10 s). POST /_evict answers 200 and the drain aborts at the bound anyway
#             (why bound, logged); /_evict answers 200 again after that abort, and a page answers 200 within the stuck-run bound.
#   4. control: POST /_evict with x-pf-evict-drop: 1 (the probes' opt-in: the old drop, now at the abort) must leave the retired
#             memory beside the next boot (memLive 2, retiredMem 1). If it does not, the ledger cannot see the stacking here, and
#             arms 1 and 2 prove nothing: exit 2 (could not measure).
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

# aborts: the drain's aborts so far; wait_abort <count before> <why>: wait (up to 20 s) for the next one, and check its why
aborts() { grep -c '"m":"evict-abort"' dev.log || true; }
wait_abort() {
  local n=$1 why=$2
  for _ in $(seq 1 80); do [ "$(aborts)" -gt "$n" ] && break; sleep 0.25; done
  local line; line=$(grep '"m":"evict-abort"' dev.log | tail -1)
  [ "$(aborts)" -gt "$n" ] || { fail "no drain abort within 20 s (want why $why)"; return; }
  echo "evict-stack: abort: $(printf %s "$line" | grep -o '{"m":"evict-abort"[^}]*}')"
  printf %s "$line" | grep -q "\"why\":\"$why\"" || fail "the drain aborted, but not why $why"
}
# stall <name> <ms>: start a page that stalls on its first wp_options statement, inside the PHP lock; wait until it is stalled
stall() {
  local s0; s0=$(grep -c '"at":"stall"' dev.log || true)
  req "$1" "${ST[@]}" -H 'x-pf-fault: sql-fail' -H 'x-pf-fault-stall: wp_options' -H "x-pf-fault-stall-ms: $2" "$B/wp-login.php?$1=1" &
  SPID=$!
  for _ in $(seq 1 60); do [ "$(grep -c '"at":"stall"' dev.log || true)" -gt "$s0" ] && return 0; sleep 0.5; done
  return 1
}

# 1. idle evict
req p0 "$B/wp-login.php"; [ "$(cat "$STATE/p0.st")" = 200 ] || { echo "evict-stack: wp-login.php answered $(cat "$STATE/p0.st")"; exit 1; }
n=$(aborts)
req e1 "${ST[@]}" -X POST "$B/_evict"
echo "evict-stack: idle POST /_evict: $(cat "$STATE/e1.st") $(head -c 200 "$STATE/e1.body")"
[ "$(cat "$STATE/e1.st")" = 200 ] || fail "idle POST /_evict answered $(cat "$STATE/e1.st"), not 200 (the evict takes effect, so the answer must say so)"
wait_abort "$n" idle
req p1 "${ST[@]}" -H 'x-mem-ledger: 1' "$B/wp-login.php"
check_after p1 "1. the first page after an idle evict"

# 2. busy evict: the drain
if stall a 6000; then
  APID=$SPID; n=$(aborts)
  t0=$(date +%s)
  req e2 "${ST[@]}" -X POST "$B/_evict"
  t1=$(date +%s)
  echo "evict-stack: busy POST /_evict: $(cat "$STATE/e2.st") after $((t1 - t0)) s: $(head -c 200 "$STATE/e2.body")"
  [ "$(cat "$STATE/e2.st")" = 200 ] || fail "busy POST /_evict answered $(cat "$STATE/e2.st"), not 200 (the drain answers at once)"
  [ $((t1 - t0)) -le 3 ] || fail "busy POST /_evict took $((t1 - t0)) s: the answer must be immediate"
  grep -q '"running":1' "$STATE/e2.body" || fail "busy POST /_evict did not see the running PHP run"
  # a request between the answer and the abort: refused, no PHP
  r0=$(grep -c '"m":"evict-refused"' dev.log || true)
  req d "$B/wp-login.php?during=1"
  echo "evict-stack: a page during the drain: $(cat "$STATE/d.st"), $(grep -i '^x-pf-evicting\|^retry-after' "$STATE/d.hdr" | tr -d '\r' | tr '\n' ' ')"
  [ "$(cat "$STATE/d.st")" = 503 ] || fail "a page during the drain answered $(cat "$STATE/d.st"), not the retryable 503"
  grep -qi '^x-pf-evicting: 1' "$STATE/d.hdr" || fail "the 503 during the drain is not the drain refusal (no x-pf-evicting)"
  grep -qi '^retry-after: 1' "$STATE/d.hdr" || fail "the drain refusal has no retry-after"
  [ "$(grep -c '"m":"evict-refused"' dev.log || true)" -gt "$r0" ] || fail "the object logged no evict-refused (the 503 came from elsewhere)"
  [ "$(aborts)" = "$n" ] || fail "the drain aborted while the stalled run held the lock"
  req e2b "${ST[@]}" -X POST "$B/_evict"
  echo "evict-stack: a second POST /_evict during the drain: $(cat "$STATE/e2b.st") $(head -c 120 "$STATE/e2b.body")"
  { [ "$(cat "$STATE/e2b.st")" = 200 ] && grep -q '"already":true' "$STATE/e2b.body"; } || fail "a second POST /_evict during the drain did not answer 200 already-draining"
  wait "$APID"
  echo "evict-stack: the stalled page: $(cat "$STATE/a.st")"
  [ "$(cat "$STATE/a.st")" = 200 ] || fail "the page that held the lock answered $(cat "$STATE/a.st"), not 200 (the evict killed it)"
  wait_abort "$n" idle
  [ "$(aborts)" = $((n + 1)) ] || fail "the drain aborted more than once ($(aborts) - $n)"
  n=$(aborts)
  req e3 "${ST[@]}" -X POST "$B/_evict"
  echo "evict-stack: POST /_evict after the busy arm: $(cat "$STATE/e3.st")"
  [ "$(cat "$STATE/e3.st")" = 200 ] || fail "POST /_evict after the busy arm answered $(cat "$STATE/e3.st"), not 200"
  wait_abort "$n" idle
  t0=$(date +%s)
  req p2 "${ST[@]}" -H 'x-mem-ledger: 1' "$B/wp-login.php"
  t1=$(date +%s)
  [ $((t1 - t0)) -le 30 ] || fail "the page after the busy evict took $((t1 - t0)) s (a stranded lock)"
  check_after p2 "2. the first page after the busy evict"
else
  wait "$SPID"
  fail "the stall seam did not fire: the busy arm could not run (this is not a pass)"
fi

# 4. the positive control: the opt-in drop must show the stacking that arms 1 and 2 must not
n=$(aborts)
req e4 "${ST[@]}" -H 'x-pf-evict-drop: 1' -X POST "$B/_evict"
echo "evict-stack: POST /_evict with x-pf-evict-drop: $(cat "$STATE/e4.st") $(head -c 200 "$STATE/e4.body")"
[ "$(cat "$STATE/e4.st")" = 200 ] || fail "POST /_evict with x-pf-evict-drop answered $(cat "$STATE/e4.st"), not 200"
grep -q '"runtime":"dropped"' "$STATE/e4.body" || fail "POST /_evict with x-pf-evict-drop did not say the runtime was dropped"
wait_abort "$n" idle
req p3 "${ST[@]}" -H 'x-mem-ledger: 1' "$B/wp-login.php"
read -r live retired mib <<< "$(ledger p3)"
echo "evict-stack: 4. control, the first page after the opt-in drop: status $(cat "$STATE/p3.st"), memLive $live, retiredMem $retired ($mib MiB)"

# 3 runs last: the run it ends leaves its runtime retired (abandonRun), which would show in the control's ledger.
# 3. the bound: a run that does not end within it cannot hold the evict
if stall b 14000; then
  BPID=$SPID; n=$(aborts)
  t0=$(date +%s)
  req e5 "${ST[@]}" -X POST "$B/_evict"
  echo "evict-stack: POST /_evict under a 14 s run: $(cat "$STATE/e5.st")"
  [ "$(cat "$STATE/e5.st")" = 200 ] || fail "POST /_evict under a long run answered $(cat "$STATE/e5.st"), not 200"
  for _ in $(seq 1 60); do [ "$(aborts)" -gt "$n" ] && break; sleep 0.25; done
  t1=$(date +%s)
  wait_abort "$n" bound
  echo "evict-stack: the bound abort came $((t1 - t0)) s after the evict"
  { [ $((t1 - t0)) -ge 9 ] && [ $((t1 - t0)) -le 13 ]; } || fail "the bound abort came $((t1 - t0)) s after the evict, not about 10 s"
  wait "$BPID"
  echo "evict-stack: the run aborted at the bound answered: $(cat "$STATE/b.st")"
  n=$(aborts)
  req e6 "${ST[@]}" -X POST "$B/_evict"
  echo "evict-stack: POST /_evict after an abort under a run: $(cat "$STATE/e6.st") $(head -c 200 "$STATE/e6.body")"
  [ "$(cat "$STATE/e6.st")" = 200 ] || fail "POST /_evict after an abort under a run answered $(cat "$STATE/e6.st"), not 200"
  for _ in $(seq 1 60); do [ "$(aborts)" -gt "$n" ] && break; sleep 0.25; done
  grep '"m":"evict-abort"' dev.log | tail -1 | grep -o '{"m":"evict-abort"[^}]*}' || true
  t0=$(date +%s)
  for _ in $(seq 1 15); do req p4 "$B/wp-login.php?after-bound=1"; [ "$(cat "$STATE/p4.st")" = 200 ] && break; sleep 5; done
  t1=$(date +%s)
  echo "evict-stack: a page after the bound abort: $(cat "$STATE/p4.st") after $((t1 - t0)) s"
  [ "$(cat "$STATE/p4.st")" = 200 ] || fail "no page answered 200 within 75 s after the bound abort"
else
  wait "$SPID"
  fail "the stall seam did not fire: the bound arm could not run (this is not a pass)"
fi

[ "$fails" = 0 ] || { echo "evict-stack: FAIL"; exit 1; }
{ [ "$live" = 2 ] && [ "$retired" = 1 ]; } || { echo "evict-stack: could not measure: the opt-in drop left memLive $live, retiredMem $retired, so this ledger does not see a retired memory here"; exit 2; }
echo "evict-stack: ok: /_evict answers 200 and drains (new pages 503 retryable, no PHP), aborts only when idle or at the bound, leaves ONE live memory for the next page (the control drop showed the stacking)"
