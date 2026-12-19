#!/bin/bash
# Mutation run of the shopdemo AI Search scripts (TM-SM1218 A1, N9, N10, N8 path G; CR fleet-chezmoi#2879 A1): each guard is
# broken in a COPY of deploy/ai-search and deploy/lib, the copy is proved to differ from the original (the old text occurs
# exactly once, so the edit LOADED), and the matching offline test run against the copy must go RED. The original is run
# before and after and must be green. Exit 0 only when every mutant is killed. CI runs it; do not run it on a laptop.
#   deploy/wfp/tests/shopdemo-ai-search-mutations.sh
#   MUT_APPLY_ONLY=1 deploy/wfp/tests/shopdemo-ai-search-mutations.sh   checks only that every edit loads (cheap; no test run)
#   deploy/wfp/tests/shopdemo-ai-search-mutations.sh main [i/n]    the guards of N6, N9, N10 and the gateway script
#   deploy/wfp/tests/shopdemo-ai-search-mutations.sh close [i/n]   the guards of window-close (#3113)
#   deploy/wfp/tests/shopdemo-ai-search-mutations.sh check-shards <main|close> <n>   the n shards are disjoint, together every
#       mutant of the group once, and ci.yml runs each (no test run; a CI line of its own)
#   CI runs the groups as shards, one par_run line each, each with its own 900 s limit (two lines for the two groups passed it,
#   twice: ci-rest-b). A mutant run stops at its first red case (SHOPDEMO_FAILFAST); the originals run every case.
#   No argument runs both groups (for a reader; not on a laptop).
#   search = shopdemo-ai-search.sh  (tested by shopdemo-ai-search-test.sh)
#   gw     = shopdemo-ai-gateway.sh (tested by shopdemo-ai-gateway-test.sh)
# shellcheck disable=SC2016,SC2015,SC2181
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/shopdemo-mut.XXXXXX")
trap 'rm -rf "$T"' EXIT
JOBS=${MUT_JOBS:-4}
GROUP=${1:-all}
# An optional shard "i/n" (1 <= i <= n): the group's mutants in file order, mutant k (from 0) belongs to shard (k mod n) + 1, so
# the shards are disjoint and their union is the whole group. `check-shards <group> <n>` proves that on the real list.
SHARD=${2:-}
SHARD_I=1; SHARD_N=1
if [ -n "$SHARD" ] && [ "$GROUP" != check-shards ]; then
  case "$SHARD" in [1-9]*/[1-9]*) SHARD_I=${SHARD%/*}; SHARD_N=${SHARD#*/} ;; *) echo "usage: $0 [main | close] [i/n]" >&2; exit 2 ;; esac
  case "$SHARD_I$SHARD_N" in *[!0-9]*) echo "usage: $0 [main | close] [i/n]" >&2; exit 2 ;; esac
  if [ "$SHARD_I" -gt "$SHARD_N" ]; then echo "shard $SHARD: i is more than n" >&2; exit 2; fi
fi
if [ "$GROUP" = check-shards ]; then
  # check-shards <group> <n>: list the group whole, then every shard i/n; the shards must be disjoint and together the whole
  # list, each mutant exactly once. Needs no test run. Exit 0 only when that holds and the list is not empty.
  g=${2:-}; sn=${3:-}
  case "$g" in main | close) ;; *) echo "usage: $0 check-shards <main | close> <n>" >&2; exit 2 ;; esac
  case "$sn" in '' | *[!0-9]* | 0) echo "usage: $0 check-shards <main | close> <n>" >&2; exit 2 ;; esac
  whole=$(MUT_LIST=1 bash "$0" "$g") || { echo "FAIL check-shards: the list of $g failed"; exit 1; }
  [ -n "$whole" ] || { echo "FAIL check-shards: the list of $g is empty"; exit 1; }
  got=""
  si=1
  while [ "$si" -le "$sn" ]; do
    part=$(MUT_LIST=1 bash "$0" "$g" "$si/$sn") || { echo "FAIL check-shards: shard $si/$sn failed"; exit 1; }
    echo "shard $si/$sn: $(printf '%s\n' "$part" | grep -c .) mutant(s)"
    # ... and ci.yml runs this shard, once (a shard that no CI line runs is a set of mutants nobody kills).
    if [ "$(grep -c -E "^ *bash deploy/wfp/tests/shopdemo-ai-search-mutations\.sh $g $si/$sn\$" "$ROOT/.github/workflows/ci.yml")" != 1 ]; then
      echo "FAIL check-shards: .github/workflows/ci.yml does not run shard $g $si/$sn exactly once"; exit 1
    fi
    got="$got
$part"
    si=$((si + 1))
  done
  if [ "$(grep -c -E "^ *bash deploy/wfp/tests/shopdemo-ai-search-mutations\.sh $g " "$ROOT/.github/workflows/ci.yml")" != "$sn" ]; then
    echo "FAIL check-shards: .github/workflows/ci.yml runs $g with another number of lines than the $sn shards"; exit 1
  fi
  if [ "$(printf '%s\n' "$got" | grep . | sort)" = "$(printf '%s\n' "$whole" | sort)" ]; then
    echo "PASS check-shards: $g in $sn shards is every one of its $(printf '%s\n' "$whole" | grep -c .) mutants exactly once"
    exit 0
  fi
  echo "FAIL check-shards: the union of the $sn shards of $g is not the whole list exactly once"
  exit 1
fi
case "$GROUP" in main | close | all) ;; *) echo "usage: $0 [main | close | check-shards] [i/n]" >&2; exit 2 ;; esac
# The originals run the half of the search test the group's mutants run (main: before the window-close section; close: the
# window-close cases). The full suite is its own line in CI.
case "$GROUP" in main) SLICE=base ;; close) SLICE=close ;; *) SLICE= ;; esac
# MUT_APPLY_ONLY (and MUT_LIST) run no test at all, the originals included: the header says "cheap; no test run".
if [ -z "${MUT_LIST:-}" ] && [ -z "${MUT_APPLY_ONLY:-}" ]; then
SHOPDEMO_ONLY=$SLICE "$HERE/shopdemo-ai-search-test.sh" > "$T/before1" 2>&1 || { echo "FAIL the search test is not green before the mutations"; tail -5 "$T/before1"; exit 1; }
if [ "$GROUP" != close ]; then
"$HERE/shopdemo-ai-gateway-test.sh" > "$T/before2" 2>&1 || { echo "FAIL the gateway test is not green before the mutations"; tail -5 "$T/before2"; exit 1; }
fi
echo "PASS the originals are green before the mutations"
fi
KMAIN=0; KCLOSE=0
n=0; bad=0; running=0
NAMES=()
one() { # one <index> <which> <name> <old> <new>: runs in the background; writes $T/res.<index>
  local i=$1 which=$2 name=$3 old=$4 new=$5
  local tree=$T/m$i
  mkdir -p "$tree/deploy"
  cp -R "$ROOT/deploy/ai-search" "$tree/deploy/ai-search"
  cp -R "$ROOT/deploy/lib" "$tree/deploy/lib"
  local file=shopdemo-ai-search.sh test=shopdemo-ai-search-test.sh var=SHOPDEMO_SCRIPT
  if [ "$which" = gw ]; then file=shopdemo-ai-gateway.sh; test=shopdemo-ai-gateway-test.sh; var=SHOPDEMO_GW_SCRIPT; fi
  if ! python3 -I - "$ROOT/deploy/ai-search/$file" "$tree/deploy/ai-search/$file" "$old" "$new" << 'PY'
import sys
src, dst, old, new = sys.argv[1:5]
s = open(src).read()
if s.count(old) != 1:
    raise SystemExit(1)
open(dst, "w").write(s.replace(old, new))
PY
  then echo "FAIL $name: the mutation did not apply (the text to break is not in $file exactly once)" > "$T/res.$i"; echo 1 > "$T/bad.$i"; return; fi
  if cmp -s "$ROOT/deploy/ai-search/$file" "$tree/deploy/ai-search/$file"; then echo "FAIL $name: the copy equals the original" > "$T/res.$i"; echo 1 > "$T/bad.$i"; return; fi
  if [ -n "${MUT_APPLY_ONLY:-}" ]; then echo "PASS $name: applies (MUT_APPLY_ONLY, tests not run)" > "$T/res.$i"; echo 0 > "$T/bad.$i"; rm -rf "$tree"; return; fi
  env "$var=$tree/deploy/ai-search/$file" SHOPDEMO_FAILFAST=1 ${MUT_ONLY:+SHOPDEMO_ONLY=$MUT_ONLY} "$HERE/$test" > "$T/out.$i" 2>&1
  if [ $? != 0 ]; then echo "PASS $name: red ($(grep -c 'FAIL' "$T/out.$i") failure line(s))" > "$T/res.$i"; echo 0 > "$T/bad.$i"
  else echo "FAIL $name: the suite stayed GREEN on the mutant" > "$T/res.$i"; echo 1 > "$T/bad.$i"; fi
  rm -rf "$tree"
}
mutate() { # mutate <which> <name> <old> <new>
  # A mutant belongs to the group "close" when its test half is the window-close one, else to "main".
  local g=main
  [ "${MUT_ONLY:-}" = close ] && g=close
  if [ "$GROUP" != all ] && [ "$GROUP" != "$g" ]; then return 0; fi
  local k
  if [ "$g" = close ]; then k=$KCLOSE; KCLOSE=$((KCLOSE + 1)); else k=$KMAIN; KMAIN=$((KMAIN + 1)); fi
  if [ $((k % SHARD_N)) -ne $((SHARD_I - 1)) ]; then return 0; fi
  if [ -n "${MUT_LIST:-}" ]; then printf '%s %s %s\n' "$g" "$k" "$2"; return 0; fi
  n=$((n + 1))
  NAMES+=("$n")
  one "$n" "$1" "$2" "$3" "$4" &
  running=$((running + 1))
  if [ "$running" -ge "$JOBS" ]; then wait; running=0; fi
}

# A mutant runs only the half of the search test that can kill it (MUT_ONLY, see SHOPDEMO_ONLY in the test): the cases before
# the window-close section for the guards of N6, N9 and N10, the window-close cases for the guards of #3113. The full test runs
# before and after (above and below). Without this the run passed the 900 s limit of par_run (ci-rest-b).
MUT_ONLY=base
# ---- shopdemo-ai-search.sh: the read-back (N9)
mutate search "status accepts chat on (the normal read-back)" '    if state("chat_completions_endpoint") != "off":
        bad.append("chat is not off")' '    if False:
        bad.append("chat is not off")'
mutate search "the chat read-back accepts chat off" '    if state("chat_completions_endpoint") != "on":' '    if False:'
mutate search "the chat read-back does not check the chat limit" '    if rl != {"requests": int(chat_req), "period_ms": int(chat_period), "technique": "sliding"}:' '    if False:'
mutate search "the normal read-back does not check the search limit" '    if rl != {"requests": 60, "period_ms": 60000, "technique": "sliding"}:' '    if False:'
mutate search "no read-back checks MCP" 'if state("mcp") != "off":
    bad.append("mcp is not off")' 'if False:
    bad.append("mcp is not off")'
mutate search "no read-back checks the cache" 'if r.get("cache") is not False:
    bad.append("cache is not off")' 'if False:
    bad.append("cache is not off")'
mutate search "no read-back checks the model" 'if r.get("ai_search_model") != ai_model:
    bad.append("ai_search_model is' 'if False:
    bad.append("ai_search_model is'
mutate search "no read-back checks the gateway id" 'if r.get("ai_gateway_id") != gateway_id:
    bad.append("ai_gateway_id is' 'if False:
    bad.append("ai_gateway_id is'
mutate search "the read-back does not check the instance id" 'if r.get("id") != want_id:' 'if False:'
mutate search "the read-back does not check the wanted enabled" 'if want and str(p.get("enabled")).lower() != want:' 'if False:'
# ---- shopdemo-ai-search.sh: the file contract and the constants
mutate search "the file may pin another model" 'if d.get("ai_search_model") != ai_model:' 'if False:'
mutate search "the file may pin another gateway id" 'if d.get("ai_gateway_id") != gateway_id:' 'if False:'
mutate search "the file may turn chat on" 'if (p.get("chat_completions_endpoint") or {}).get("disabled") is not True:' 'if False:'
mutate search "the file may turn MCP on" 'if (p.get("mcp") or {}).get("disabled") is not True:' 'if False:'
mutate search "the file may hold another rate limit" 'if p.get("rate_limit") != {"requests": 60, "period_ms": 60000, "technique": "sliding"}:' 'if False:'
mutate search "the account check is gone" 'if [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] && [ "$CLOUDFLARE_ACCOUNT_ID" != "$PIN_ACCOUNT" ]; then' 'if false; then'
mutate search "the chat period constant is 60000" 'CHAT_PERIOD_MS=3600000' 'CHAT_PERIOD_MS=60000'
mutate search "the chat request constant is 600" 'CHAT_REQUESTS=60
' 'CHAT_REQUESTS=600
'
mutate search "the close-by constant is 120 minutes" 'CHAT_CLOSE_MINUTES=15' 'CHAT_CLOSE_MINUTES=120'
mutate search "the model constant is another model" 'AI_MODEL=@cf/meta/llama-3.1-8b-instruct-fp8-fast' 'AI_MODEL=@cf/meta/llama-3.3-70b-instruct-fp8-fast'
mutate search "the account constant is the wiped 32ce account" 'PIN_ACCOUNT=fabcb25d9c7eb087110ec474a03e50d2' 'PIN_ACCOUNT=32ce15b8adb82f5a85b67d6c46b28177'
mutate search "the origin constant is https://ggc.sh" 'ORIGIN=https://shopdemo.ggc.sh' 'ORIGIN=https://ggc.sh'
mutate search "the instance id constant is ggc-sh" 'INSTANCE_ID=shopdemo
' 'INSTANCE_ID=ggc-sh
'
mutate search "an existing instance that is not the demo one may be updated" 'sys.exit(0 if r.get("id") == sys.argv[2] and r.get("source") == sys.argv[3] else 1)' 'sys.exit(0)'
mutate search "the gateway constant is another gateway" 'GATEWAY_ID=shopdemo-sm1218' 'GATEWAY_ID=shopdemo-other'
# ---- shopdemo-ai-search.sh: the chat window body and flow
mutate search "the chat body also turns MCP on (a fourth leaf)" '    p["chat_completions_endpoint"]["disabled"] = False
' '    p["chat_completions_endpoint"]["disabled"] = False
    p["mcp"]["disabled"] = False
'
mutate search "the chat body does not turn chat on" '    p["chat_completions_endpoint"]["disabled"] = False' '    p["chat_completions_endpoint"]["disabled"] = True'
mutate search "the chat body does not enable the endpoint" '    p["enabled"] = True
    p["chat_completions_endpoint"]' '    p["chat_completions_endpoint"]'
mutate search "the chat body keeps the search limit" '    p["rate_limit"] = {"requests": int(chat_req), "period_ms": int(chat_period), "technique": "sliding"}' '    pass'
mutate search "the chat body drops the cache pin (cache on)" '    p["enabled"] = True
    p["chat_completions_endpoint"]' '    d["cache"] = True
    p["enabled"] = True
    p["chat_completions_endpoint"]'
mutate search "window-open-chat sends the plain open body" 'contract putchat > "$T/body"' 'contract put true > "$T/body"'
mutate search "window-open-chat reads back with the normal profile" 'report "$want" "$profile"' 'report "$want"'
mutate search "a failed open does not warn" '[ "$want" = true ] && put_open=1' ':'
mutate search "a non-200 with success true passes" '  if [ "$CODE" = 200 ] && success; then return 0; fi' '  if [ "$CODE" = 200 ] || success; then return 0; fi'
mutate search "an answer with success false passes" '  if [ "$CODE" = 200 ] && success; then return 0; fi' '  if [ "$CODE" = 200 ]; then return 0; fi'
MUT_ONLY=
# ---- shopdemo-ai-gateway.sh (N8 path G, N10)
mutate gw "the account check is gone" 'if [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] && [ "$CLOUDFLARE_ACCOUNT_ID" != "$PIN_ACCOUNT" ]; then' 'if false; then'
mutate gw "the account constant is the wiped 32ce account" 'PIN_ACCOUNT=fabcb25d9c7eb087110ec474a03e50d2' 'PIN_ACCOUNT=32ce15b8adb82f5a85b67d6c46b28177'
mutate gw "the gateway constant is the ggc-sh gateway" 'GATEWAY_ID=shopdemo-sm1218' 'GATEWAY_ID=ggc-sh'
mutate gw "the file may pin another gateway" 'if d.get("ai_gateway_id") != sys.argv[2]:' 'if False:'
mutate gw "the file may pin another model" 'if d.get("ai_search_model") != sys.argv[3]:' 'if False:'
mutate gw "the policy model is not read back" '    if res.get("models") != [model] or res.get("providers") != [provider]:' '    if False:'
mutate gw "the cap is not read back" '    if a.get("amount") != float(usd) and a.get("amount") != int(usd):' '    if False:'
mutate gw "the period is not read back" '    if a.get("period") != period:' '    if False:'
mutate gw "the technique is not read back" '    if a.get("technique") != tech:' '    if False:'
mutate gw "the action type is not read back" '    if a.get("type") != "limit":' '    if False:'
mutate gw "a disabled policy passes" '    if p.get("enabled") is not True:' '    if False:'
mutate gw "the actor is not read back" '    if p.get("actor") != actor:' '    if False:'
mutate gw "the condition is not read back" '    if p.get("condition") != "true":' '    if False:'
mutate gw "the policy name is not read back" '    if p.get("name") != name:' '    if False:'
mutate gw "a second policy passes" 'if len(rows) != 1:' 'if len(rows) < 1:'
mutate gw "other action settings pass" '    if extra or a.get("window"):' '    if False:'
mutate gw "a truncated policy list passes" '    sys.exit("shopdemo-ai-gateway: read-back refused: the policy list is truncated (%d of %d)" % (len(rows), info["total_count"]))' '    pass'
mutate gw "a truncated gateway list passes" '    sys.exit("shopdemo-ai-gateway: the gateway list is truncated (%d of %d); not a complete read" % (len(rows), info["total_count"]))' '    pass'
mutate gw "the gateway body sends authentication false" '"authentication":true}' '"authentication":false}'
mutate gw "a gateway without authentication passes" 'if r.get("authentication") is not True:' 'if False:'
mutate gw "teardown treats any non-200 first GET as absent" '    if [ "$CODE" = 404 ]; then
      echo "gateway $GATEWAY_ID is already absent (404)"' '    if [ "$CODE" != 200 ]; then
      echo "gateway $GATEWAY_ID is already absent (404)"'
mutate gw "usage never says the cap is blind" '    print("cap_effective: NO (requests counted' '    print("cap_effective: yes (requests counted'
mutate gw "usage accepts an answer without total_requests" 'isinstance(r.get("total_requests"), (int, float)) or not isinstance(r.get("total_cost"), (int, float)):' 'isinstance(r.get("total_cost"), (int, float)):'
mutate gw "usage reads requests from the wrong key" 'r.get("total_requests")' 'r.get("requests")'
mutate gw "usage calls zero requests measured" 'if r["total_requests"] == 0:' 'if False:'
mutate gw "a cached gateway passes" 'if r.get("cache_ttl") not in (None, 0):' 'if False:'
mutate gw "another gateway id in the answer passes" 'if r.get("id") != sys.argv[2]:' 'if False:'
mutate gw "apply writes a policy even when one exists" 'if [ "$n" = 0 ]; then' 'if true; then'
mutate gw "apply creates the gateway whatever the GET said" '    if [ "$CODE" = 404 ]; then
      printf' '    if true; then
      printf'
mutate gw "teardown does not read back the policies" '    [ "$left" = 0 ] || die' '    true || die'
mutate gw "teardown does not read back 404" '    [ "$CODE" = 404 ] || die "teardown: the gateway read-back' '    true || die "teardown: the gateway read-back'
mutate gw "the policy provider constant is openai" 'POLICY_PROVIDER=workers-ai' 'POLICY_PROVIDER=openai'
mutate gw "the cap constant is 20 dollars" 'CAP_USD=2
' 'CAP_USD=20
'
mutate gw "the period constant is hourly" 'CAP_PERIOD=daily' 'CAP_PERIOD=hourly'
mutate gw "the gateway body turns the cache on" '"cache_ttl":null' '"cache_ttl":3600'
mutate gw "the policy body is disabled" '"condition":"true","enabled":true' '"condition":"true","enabled":false'
mutate gw "a non-200 with success true passes" '  if [ "$CODE" = 200 ] && success; then return 0; fi' '  if [ "$CODE" = 200 ] || success; then return 0; fi'
mutate gw "an answer with success false passes" '  if [ "$CODE" = 200 ] && success; then return 0; fi' '  if [ "$CODE" = 200 ]; then return 0; fi'
MUT_ONLY=close
# ---- shopdemo-ai-search.sh: window-close waits for the GET and probes the live endpoint (#3113)
mutate search "window-close polls no longer than the first read" '    if [ "$waited" -ge "$CLOSE_POLL_MAX_S" ]; then return 1; fi
    echo "window-close: the read-back does not agree' '    if true; then return 1; fi
    echo "window-close: the read-back does not agree'
mutate search "window-close takes any GET answer as agreeing" '    elif report false "" > "$T/rep" 2> "$T/why"; then' '    elif true; then'
mutate search "window-close never sends the second PUT" '        call PUT "$url" "$T/body"
        need200 "window-close (second PUT)"
' ''
mutate search "window-close passes when two PUTs never agree" '        if ! poll_closed; then
          cat "$T/why" >&2
          echo "shopdemo-ai-search: WARNING the window may still be OPEN' '        if false; then
          cat "$T/why" >&2
          echo "shopdemo-ai-search: WARNING the window may still be OPEN'
mutate search "window-close exits 0 when two PUTs never agree" '          exit 1
        fi
        echo "shopdemo-ai-search: WARNING the close needed a second PUT" >&2' '          exit 0
        fi
        echo "shopdemo-ai-search: WARNING the close needed a second PUT" >&2'
mutate search "window-close does not probe the live endpoint" '      if ! probe_closed /chat/completions chat || ! probe_closed /search search; then' '      if false; then'
mutate search "window-close passes on a live probe that answers 200" '      200) echo "a stranger POST to the public $label URL answered HTTP 200" > "$T/why" ;;' '      200) return 0 ;;'
mutate search "window-close passes on a probe that never completed" '      000) echo "the live probe did not complete (the $label URL)" > "$T/why" ;;' '      000) return 0 ;;'
mutate search "the live probe is not retried" '    if [ "$waited" -ge "$CLOSE_POLL_MAX_S" ]; then return 1; fi
    echo "window-close: the live endpoint' '    if true; then return 1; fi
    echo "window-close: the live endpoint'
mutate search "the live probe sends the token" 'pc=$(curl -q -s -m 20 -X POST' 'pc=$(CF_CURL_TOKEN=$SHOPDEMO_AI_SEARCH_TOKEN cf_curl -s -m 20 -X POST'
mutate search "the chat probe goes to the search path" '! probe_closed /chat/completions chat' '! probe_closed /search chat'
mutate search "the search probe is not run (the #3116 defect)" ' || ! probe_closed /search search; then' '; then'
mutate search "the search probe goes to the chat path" '! probe_closed /search search' '! probe_closed /chat/completions search'
mutate search "the search probe result is ignored" '|| ! probe_closed /search search; then' '|| { probe_closed /search search || true; false; }; then'
mutate search "the endpoint id goes into the URL unchecked" 're.fullmatch(r"[A-Za-z0-9-]{1,64}", v)' 're.fullmatch(r".*", v)'
mutate search "a missing endpoint id is probed anyway" '  if [ -z "$epid" ]; then' '  if false; then'
mutate search "the poll step is 0 s" 'CLOSE_POLL_S=15' 'CLOSE_POLL_S=0'
mutate search "the poll lasts 0 s" 'CLOSE_POLL_MAX_S=300' 'CLOSE_POLL_MAX_S=0'
mutate search "the live probe takes any code but 200 as closed (the review B1 defect)" '      404) echo "live probe:' '      [1-5][0-9][0-9]) echo "live probe:'
mutate search "the live probe takes the first answer, whatever it is" '    case "$pc" in
      000)' '    return 0
    case "$pc" in
      000)'
mutate search "the live probe takes any 4xx as closed" '      404) echo "live probe:' '      4[0-9][0-9]) echo "live probe:'
mutate search "the live probe takes a 5xx as closed" '      404) echo "live probe:' '      404 | 5[0-9][0-9]) echo "live probe:'
mutate search "the live probe takes a 429 as closed" '      404) echo "live probe:' '      404 | 429) echo "live probe:'
mutate search "a close that failed does not say the endpoint may still be OPEN (the trap)" '  if [ "$close_open" = 1 ]; then' '  if false; then'
mutate search "the trap reads the status again: silent after a TERM or HUP (the review B2 defect)" 'finish() {
  if [ "$put_open" = 1 ]; then
    echo "shopdemo-ai-search: the endpoint can be ON: run window-close, then status" >&2
  fi
  if [ "$close_open" = 1 ]; then' 'finish() {
  local rc=$?
  if [ "$put_open" = 1 ] && [ "$rc" -ne 0 ]; then
    echo "shopdemo-ai-search: the endpoint can be ON: run window-close, then status" >&2
  fi
  if [ "$close_open" = 1 ] && [ "$rc" -ne 0 ]; then'
mutate search "the close flag is never set (a failed first PUT is silent)" '    if [ "$cmd" = window-close ]; then close_open=1; fi
' ''
mutate search "the close flag is cleared before the live probes (the early clear)" '      if ! probe_closed /chat/completions chat || ! probe_closed /search search; then' '      close_open=0
      if ! probe_closed /chat/completions chat || ! probe_closed /search search; then'
mutate search "the close flag is cleared between the chat probe and the /search probe" '      if ! probe_closed /chat/completions chat || ! probe_closed /search search; then' '      if ! probe_closed /chat/completions chat || { close_open=0; ! probe_closed /search search; }; then'
mutate search "the close flag is cleared when the GET agrees" '      echo "$cmd: read-back"
      cat "$T/rep"' '      close_open=0
      echo "$cmd: read-back"
      cat "$T/rep"'
mutate search "the close flag is cleared by a second PUT that answers 200" '        need200 "window-close (second PUT)"
' '        need200 "window-close (second PUT)"
        close_open=0
'
mutate search "a failing sleep is ignored (the #3117 defect)" 'nap() { sleep "$1" || {' 'nap() { sleep "$1" || true || {'
mutate search "a failing sleep stops the script with exit 0" 'the wait cannot be kept, so the script stops here" >&2; exit 1; }; }' 'the wait cannot be kept, so the script stops here" >&2; exit 0; }; }'
mutate search "a failed GET during the poll counts as agreeing" '    if [ "$CODE" != 200 ] || ! success; then
      echo "read-back GET: HTTP $CODE, not a usable answer" > "$T/why"
    elif' '    if false; then
      echo "read-back GET: HTTP $CODE, not a usable answer" > "$T/why"
    elif'
if [ -n "${MUT_LIST:-}" ]; then exit 0; fi
wait
for i in "${NAMES[@]}"; do
  cat "$T/res.$i"
  bad=$((bad + $(cat "$T/bad.$i")))
done
# The after run is a guard on the original tree (mutants run in copies); one shard of a group runs it, so shards do not repeat it.
if [ "$SHARD_I" != 1 ] || [ -n "${MUT_APPLY_ONLY:-}" ]; then echo "$n mutants, $bad problem(s)"; exit "$bad"; fi
SHOPDEMO_ONLY=$SLICE "$HERE/shopdemo-ai-search-test.sh" > "$T/after1" 2>&1 && { [ "$GROUP" = close ] || "$HERE/shopdemo-ai-gateway-test.sh" > "$T/after2" 2>&1; } && echo "PASS the originals are green after the mutations" || { echo "FAIL the originals are not green after the mutations"; bad=$((bad + 1)); }
echo "$n mutants, $bad problem(s)"
exit "$bad"
