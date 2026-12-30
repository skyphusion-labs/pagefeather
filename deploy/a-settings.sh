# shellcheck shell=bash
# The #394 admin fixes for approach A (VARIANT=a: PHP in the Worker, MySQL through Hyperdrive),
# sourced by deploy/deploy.sh. Every setting is off unless it is set, EXCEPT OPCACHE_A, OPCACHE_REMOTE and
# SITE_REMOTE: deploy.sh turns those on by default (#1020, a_remote_pack_defaults in deploy/lib/remote-packs.sh); 0
# opts out of each. The runtime half is already in runtime/index.js, which
# index-a.js wraps: only the build and the Wrangler config were missing. Test:
# deploy/tests/a-settings-test.sh.
#
#   OPCACHE_A=1       prime A's OPcache on the D1 build, the way opcache-a.sh does (#218): no Docker,
#                     no local MySQL; an empty or unreadable cache fails the deploy (a_opcache_count,
#                     from #625 by rollins-sb1114l). Unset or 0 keeps today's path: a Docker MariaDB
#                     when Docker runs, else no priming (every new runtime compiles PHP first).
#   OPCACHE_REMOTE=1  #563: every OPcache file leaves the bundle, as packs under /_pf/ that PHP
#                     fetches when it opens a file (opcache-remote.py). Needs OPCACHE_A=1, which
#                     records the file trace the packs are ordered by (trace-filter.py).
#   SITE_REMOTE=1     #569: site.zip leaves the bundle too (site-remote.py). Needs OPCACHE_REMOTE=1.
#   RECYCLE_WASM_MIB  #602: the PHP runtime recycle line, an integer from 64 to 240 (MiB). Unset
#                     keeps index.js's 100. With the lean engine use 140: at 100 its editor pages
#                     end between the line and the isolate replacement point and stack a second
#                     memory (#598: 20 of 70 at 100, 0 of 280 at 140, on b-dosql pf582t).
#   PHP_MEMORY_REUSE  on or unset: a recycled PHP runtime hands its memory to the next boot (#598, #705).
#   BOOT_GATE         on or unset: a boot that would stack past the budget answers a known 503. Only WITH
#                     PHP_MEMORY_REUSE=on: alone it refuses every reboot until GC (the 503 storm), so it is refused.
# #666, the measured approach-A site. The object cache (L2 in the site's own OC_KV namespace) and lazy MEMFS
# nodes are always rendered, from the ONE source the provisioning path uses (aVars, through
# deploy/provision/a-vars-toml.mjs); deploy/tests/a-render-test.sh diffs the render against the bench config.
#   A_CLIENT          lean (default: index-a-lean.js, the hand-rolled MySQL client every #296 run and
#                     wp-a-lean measured, #218) or mysql2 (index-a.js, what deploy.sh deployed before #666).
#   PHP_OVERFLOW      0 (the DEFAULT since #1277: Conrad, 2026-11-21; it was 1, #1119) or 1 (the opt-in): a queued
#                     PHP request moves to a Durable Object pool instead of waiting behind a long run in its isolate
#                     (#646, docs/research/approach-a-overflow.md); renders the PhpRuntime binding and its migration. Off
#                     because the pool's objects run far from the database (#1277: about 3x per query, a net loss of
#                     about 2 s per moved request at the median). Unset or empty is 0. The DO tiers are unchanged.
#                     always (#714, a MEASUREMENT arm): EVERY eligible request moves, so a Worker isolate never
#                     boots PHP for a shopper request (measured locally: about 65 MiB less per front isolate at
#                     peak). Renders PHP_OVERFLOW = "always" and the same pool. Every query then runs from an
#                     object (26 ms p50 against 8 ms from the placed Worker), so it is not a default.
#   PHP_OVERFLOW_POOL 1 to 128 (default 32, the measured default, #646). Needs overflow on (not 0). The runtime
#                     (overflow.mjs) takes 1 to 128; it ran 129 to 256 as 32, so those are refused here (#714).
#   A_CRON            1 (the default since #1165) or 0 (the explicit opt-out). #855: a Workers Cron Trigger and a named PhpRuntime id cron for WP-Cron and Action Scheduler on
#                     Hyperdrive approach A. Unset leaves today's render (no trigger, no DO for cron). PHP_OVERFLOW=on
#                     already renders PHP_RUNTIME; A_CRON=1 without overflow adds that binding and migration.
#                     #1165: on by default because nothing else runs Action Scheduler or WP-Cron on approach A
#                     (DISABLE_WP_CRON; php/action-scheduler-alarm-only.php refuses the async runner; php/woo-edge.php
#                     defers every WooCommerce order email to Action Scheduler): without it no order email was sent and no
#                     scheduled post published. Unset or empty is the default. The DO tiers are unchanged.
#                     #1152: after a deploy the cron object can keep the previous build for minutes. Each Cron Trigger
#                     tick carries the Worker's build; a cron object on another build resets itself at the start of its
#                     next leg (at most once per 10 min). deploy.sh then reads /_cron-build for CRON_VERSION_WAIT_S
#                     (default 600, above the 5 min idle cap) and WARNS, naming both builds, if it has not moved (deploy/lib/cron-version.sh).
#   PHP_OVERFLOW_MAX_HELD off, or 1 to 1000 (#714, #717): the most overflowed requests one Worker isolate holds in
#                     flight. Unset renders nothing: the code default, NO cap (#714 measured a cap of 16 losing 479
#                     requests to save 2). A number caps; off: no cap. Needs PHP_OVERFLOW=1.
#   PHP_OVERFLOW_DEPTH 0 to 50 (#1119): how many requests must already WAIT on a busy isolate before the next one
#                     moves to the pool. Unset renders nothing: the code default 1, under which the first request
#                     behind a long run waits (measured on cf759hx, 2026-11-20). 0 moves that first waiter too. Needs
#                     PHP_OVERFLOW=1 or always.
#   MEM_LEDGER        on or unset: a MEASUREMENT flag (the isolate memory ledger on every request, and the
#                     overflow-held line, #714). Never a default; a deploy without it turns it off.
#   OBJECT_CACHE_VERSIONS 1 (default since #296 step 3) or 0: options in the cross-isolate cache under an exact version (#668, #686),
#                     through aVars. Exact only on a Hyperdrive config that does not cache queries (#650): deploy.sh's
#                     Terraform makes it with caching disabled, and a-render-test.sh holds that line.
#   OBJECT_CACHE_SEQLOCK  REMOVED (skyphusion-labs/pagefeather#2307). Unset or 0 is accepted; any other value refuses the deploy and says so.
#   OBJECT_CACHE_L2   0 (default, #1078) or 1: the object cache's KV L2. Off: on Hyperdrive a cold KV read (95 to 125 ms) costs
#                     more than the query it saves (about 12 ms), and an options write makes every options key cold.
#   WOO_HPOS_CACHE    on (default since #296 step 3; unset is on) or off: WooCommerce's HPOS Data Caching (#697), through
#                     aVars. On approach A its cache (group orders_data) lives for one request only. off leaves WooCommerce's
#                     own setting.
#   PHP_ENGINE (every variant, #771): lean (the default, pinned in runtime/engine.lock) or npm.
#   PF_ENGINE_JS and PF_ENGINE_WASM (every variant): another engine's loader and wasm for
#                     prepare.sh, for example the lean-trim artifact of the pagefeather-engine
#                     workflow (#592). Both or neither.

# shellcheck source=lib/memory-reuse.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/lib/memory-reuse.sh" # #603: one rule with deploy/wfp/lib.sh
# shellcheck source=SCRIPTDIR/db-query-timeout.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/db-query-timeout.sh" # #1364: DB_QUERY_TIMEOUT_MS
# shellcheck source=SCRIPTDIR/lib/lazy-arena.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/lib/lazy-arena.sh" # hb1202 #1607: LAZY_ARENA, the opt-out
# shellcheck source=SCRIPTDIR/lib/remote-packs.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/lib/remote-packs.sh" # #598: the b-dosql packs, one rule with deploy/wfp/lib.sh

# a_settings_check <variant>: exit status 2 and the reason on stderr when a setting is wrong.
a_settings_check() {
  local variant=$1 v
  # skyphusion-labs/pagefeather#2307: the seqlock cache signal was removed. A deploy that still asks for it stops, on every variant; the flag is never ignored in silence.
  case "${OBJECT_CACHE_SEQLOCK:-0}" in 0) ;; *) echo "OBJECT_CACHE_SEQLOCK was removed (skyphusion-labs/pagefeather#2307): the seqlock cache signal no longer exists. Unset it (0 is accepted)." >&2; return 2 ;; esac
  if [ "$variant" != a ] && [ "$variant" != b-dosql ]; then
    # #598: the packs are b-dosql's too (on by default there, deploy/lib/remote-packs.sh); b-do and c1 have none.
    for v in OPCACHE_REMOTE SITE_REMOTE; do
      [ -z "${!v:-}" ] || { echo "$v is for variant a or b-dosql only" >&2; return 2; }
    done
  fi
  if [ "$variant" != a ]; then
    for v in OPCACHE_A A_CLIENT A_CRON PHP_OVERFLOW PHP_OVERFLOW_POOL PHP_OVERFLOW_MAX_HELD PHP_OVERFLOW_DEPTH MEM_LEDGER OBJECT_CACHE_VERSIONS WOO_HPOS_CACHE OBJECT_CACHE_L2 DB_QUERY_TIMEOUT_MS; do
      [ -z "${!v:-}" ] || { echo "$v is for variant a only (deploy/wfp has its own settings for b-dosql)" >&2; return 2; }
    done
  fi
  # hb1202 #1607: the arena opt-out is an engine setting (variants a, b-dosql, b-do); c1 runs no PHP runtime.
  if [ "$variant" = c1 ] && [ -n "${LAZY_ARENA:-}" ]; then echo "LAZY_ARENA is for variant a, b-dosql or b-do only" >&2; return 2; fi
  lazy_arena_check || return 2
  # #1364: the per-query bound. Unset keeps the engine's 30 s. A bad value stops the deploy.
  if [ "$variant" = a ]; then db_query_timeout_check || return 2; fi
  # #1022: the recycle line and memory reuse are engine settings, so b-dosql and b-do take them too, through the
  # same rules deploy/wfp uses (lib/memory-reuse.sh). c1 runs no PHP runtime, so it refuses them.
  if [ "$variant" != a ] && [ "$variant" != b-dosql ] && [ "$variant" != b-do ]; then
    for v in RECYCLE_WASM_MIB PHP_MEMORY_REUSE BOOT_GATE; do
      [ -z "${!v:-}" ] || { echo "$v is for variant a, b-dosql or b-do only" >&2; return 2; }
    done
  fi
  case "${A_CRON:-1}" in 0|1) ;; *) echo "A_CRON must be 0 or 1, not ${A_CRON}" >&2; return 2 ;; esac
  case "${OPCACHE_A:-0}" in 0|1) ;; *) echo "OPCACHE_A must be 0 or 1, not ${OPCACHE_A}" >&2; return 2 ;; esac
  case "${OPCACHE_REMOTE:-0}" in 0|1) ;; *) echo "OPCACHE_REMOTE must be 0 or 1, not ${OPCACHE_REMOTE}" >&2; return 2 ;; esac
  case "${SITE_REMOTE:-0}" in 0|1) ;; *) echo "SITE_REMOTE must be 0 or 1, not ${SITE_REMOTE}" >&2; return 2 ;; esac
  if [ "${SITE_REMOTE:-0}" = 1 ] && [ "${OPCACHE_REMOTE:-0}" != 1 ]; then
    echo "SITE_REMOTE=1 needs OPCACHE_REMOTE=1 (the same open hook and fetch budget; OPcache off cannot fit it)" >&2; return 2
  fi
  if [ "$variant" = a ] && [ "${OPCACHE_REMOTE:-0}" = 1 ] && [ "${OPCACHE_A:-0}" != 1 ]; then
    echo "OPCACHE_REMOTE=1 on variant a needs OPCACHE_A=1 (the D1 priming records the file trace the packs follow)" >&2; return 2
  fi
  v=${RECYCLE_WASM_MIB:-}
  if [ -n "$v" ] && { ! [[ "$v" =~ ^[0-9]{2,3}$ ]] || [ "$((10#$v))" -lt 64 ] || [ "$((10#$v))" -gt 240 ]; }; then
    echo "RECYCLE_WASM_MIB must be an integer from 64 to 240, not ${v}" >&2; return 2
  fi
  memory_reuse_check || return 2   # #603: the one rule (deploy/lib/memory-reuse.sh)
  # #724 review, finding 7: not on variant a until measured. The drain and the offer run in timers and continuations
  # of the recycling Worker request, which workerd may cancel at that request's end; b-dosql (one object) is the target.
  if [ "$variant" = a ] && { [ -n "${PHP_MEMORY_REUSE:-}" ] || [ -n "${BOOT_GATE:-}" ]; }; then
    echo "PHP_MEMORY_REUSE is not supported on variant a yet (#724): render it for a b-dosql site with deploy/wfp" >&2; return 2
  fi
  case "${A_CLIENT:-lean}" in lean|mysql2) ;; *) echo "A_CLIENT must be lean or mysql2, not ${A_CLIENT}" >&2; return 2 ;; esac
  case "${PHP_OVERFLOW:-0}" in 0|1|always) ;; *) echo "PHP_OVERFLOW must be 0, 1 or always, not ${PHP_OVERFLOW}" >&2; return 2 ;; esac
  case "${OBJECT_CACHE_VERSIONS:-0}" in 0|1) ;; *) echo "OBJECT_CACHE_VERSIONS must be 0 or 1, not ${OBJECT_CACHE_VERSIONS}" >&2; return 2 ;; esac
  case "${WOO_HPOS_CACHE:-}" in ''|on|off) ;; *) echo "WOO_HPOS_CACHE must be on, off or unset, not ${WOO_HPOS_CACHE}" >&2; return 2 ;; esac
  case "${OBJECT_CACHE_L2:-0}" in 0|1) ;; *) echo "OBJECT_CACHE_L2 must be 0 or 1, not ${OBJECT_CACHE_L2}" >&2; return 2 ;; esac
  v=${PHP_OVERFLOW_POOL:-}
  if [ -n "$v" ] && ! a_overflow_on; then
    echo "PHP_OVERFLOW_POOL needs PHP_OVERFLOW=1 or always" >&2; return 2
  fi
  if [ -n "$v" ] && { ! [[ "$v" =~ ^[0-9]{1,3}$ ]] || [ "$((10#$v))" -lt 1 ] || [ "$((10#$v))" -gt 128 ]; }; then
    echo "PHP_OVERFLOW_POOL must be an integer from 1 to 128, not ${v}" >&2; return 2
  fi
  v=${PHP_OVERFLOW_MAX_HELD:-}
  if [ -n "$v" ] && ! a_overflow_on; then
    echo "PHP_OVERFLOW_MAX_HELD needs PHP_OVERFLOW=1 or always" >&2; return 2
  fi
  if [ -n "$v" ] && [ "$v" != off ] && { ! [[ "$v" =~ ^[0-9]{1,4}$ ]] || [ "$((10#$v))" -lt 1 ] || [ "$((10#$v))" -gt 1000 ]; }; then
    echo "PHP_OVERFLOW_MAX_HELD must be off or an integer from 1 to 1000, not ${v}" >&2; return 2
  fi
  v=${PHP_OVERFLOW_DEPTH:-}
  if [ -n "$v" ] && ! a_overflow_on; then
    echo "PHP_OVERFLOW_DEPTH needs PHP_OVERFLOW=1 or always" >&2; return 2
  fi
  if [ -n "$v" ] && { ! [[ "$v" =~ ^[0-9]{1,2}$ ]] || [ "$((10#$v))" -gt 50 ]; }; then
    echo "PHP_OVERFLOW_DEPTH must be an integer from 0 to 50, not ${v}" >&2; return 2
  fi
  case "${MEM_LEDGER:-}" in ''|on) ;; *) echo "MEM_LEDGER must be on or unset, not ${MEM_LEDGER}" >&2; return 2 ;; esac
  if [ -n "${PF_ENGINE_JS:-}" ] || [ -n "${PF_ENGINE_WASM:-}" ]; then
    [ -n "${PF_ENGINE_JS:-}" ] && [ -n "${PF_ENGINE_WASM:-}" ] || { echo "PF_ENGINE_JS and PF_ENGINE_WASM: set both or neither" >&2; return 2; }
    [ -s "$PF_ENGINE_JS" ] || { echo "PF_ENGINE_JS is not a file with content: $PF_ENGINE_JS" >&2; return 2; }
    [ -s "$PF_ENGINE_WASM" ] || { echo "PF_ENGINE_WASM is not a file with content: $PF_ENGINE_WASM" >&2; return 2; }
  fi
  return 0
}

# a_opcache_count <opcache.zip>: how many compiled scripts the primed cache holds. An empty or
# unreadable cache is a failure, never a deploy (#625, rollins-sb1114l).
a_opcache_count() {
  local n
  n=$(python3 -I -c 'import sys, zipfile; print(len([i for i in zipfile.ZipFile(sys.argv[1]).infolist() if not i.is_dir()]))' "$1" 2>/dev/null) \
    || { echo "OPCACHE_A=1: $1 is not a readable zip" >&2; return 1; }
  [ "$n" -gt 0 ] || { echo "OPCACHE_A=1: $1 holds 0 compiled scripts" >&2; return 1; }
  echo "  OPcache primed for approach A: $n compiled scripts"
}

# dosql_mem_vars (#1022): the recycle line and memory reuse [vars] lines for b-dosql and b-do (nothing when
# neither is set, so the defaults are unchanged). a_settings_check validated both first.
dosql_mem_vars() {
  [ -z "${RECYCLE_WASM_MIB:-}" ] || echo "RECYCLE_WASM_MIB = \"$((10#$RECYCLE_WASM_MIB))\""
  memory_reuse_lines
  return 0
}

# a_vars: the [vars] lines of these settings (nothing when none is set).
a_vars() {
  [ "${OPCACHE_REMOTE:-0}" != 1 ] || echo 'OPCACHE_REMOTE = "on"'
  [ "${SITE_REMOTE:-0}" != 1 ] || echo 'SITE_REMOTE = "on"'
  [ -z "${RECYCLE_WASM_MIB:-}" ] || echo "RECYCLE_WASM_MIB = \"$((10#$RECYCLE_WASM_MIB))\""
  [ "${MEM_LEDGER:-}" != on ] || echo 'MEM_LEDGER = "on"' # #714: a measurement flag, only when set
  memory_reuse_lines
  return 0
}

# _ocv_call <site url> <token> <GET|POST> <status|install> <timeout s> (pagefeather#2377): one /_ocversions call. The body is on
# stdout and the status is 0 ONLY for HTTP 200: a 3xx (a redirect is never followed, so the token goes nowhere else), an HTML
# page or any other code is a failure, never read as "not complete" (that would go on to POST and say "installed").
# --proto allows https only; plain http only for localhost and 127.0.0.1 (a local wrangler dev), as deploy/doctor --check does.
# The token reaches curl through -K (a process substitution), never argv, and no line here prints it.
# Status 2 (pagefeather#4070): the answer can pass on its own, so the caller may try again: 403, 404 (not our "approach A only"),
# 5xx, or a failure before the request was sent. While a new Worker spreads, Cloudflare's edge mixes 404 "error code: 1042" and empty 500 answers with
# good ones. Status 3: the request was (or may have been) sent and no whole answer came back (a timeout, a dropped connection),
# so the server may still be working. Status 1: final.
_ocv_call() {
  local url=$1 tok=$2 method=$3 op=$4 t=$5 proto r code body rc=0
  local https_re='^https://[A-Za-z0-9.-]+(:[0-9]+)?$' http_re='^http://(localhost|127\.0\.0\.1)(:[0-9]+)?$'
  if [[ $url =~ $https_re ]]; then proto='=https'
  elif [[ $url =~ $http_re ]]; then proto='=http'
  else echo "versions table: the site url must be https://host[:port] (http:// is for localhost and 127.0.0.1 only); the token is never sent in clear text" >&2; return 1
  fi
  r=$(curl -q -s --proto "$proto" -m "$t" -X "$method" -K <(printf 'header = "x-spike-token: %s"\n' "$tok") -w '\n%{http_code}' "$url/_ocversions?op=$op") || rc=$?
  if [ "$rc" != 0 ]; then
    echo "versions table: $op: no answer within ${t}s (or a connection failure; exit status $rc)" >&2
    case "$rc" in 5|6|7|35|60) return 2 ;; esac # DNS, connect or TLS: the request was never sent
    return 3
  fi
  code=${r##*$'\n'}; body=${r%$'\n'*}
  if [ "$code" = 200 ]; then printf '%s' "$body"; return 0; fi
  echo "versions table: $op answered HTTP $code, not 200 (a redirect is never followed)" >&2
  case "$code" in
    404) [ "$body" = 'approach A only' ] || return 2 ;;
    403|5[0-9][0-9]) return 2 ;;
  esac
  return 1
}
# _ocv_status <site url> <token> <wait s> <interval s>: the status read, tried again for up to <wait s> while the answer can
# pass on its own (_ocv_call 2 or 3). A read changes nothing, so a repeat is safe.
_ocv_status() {
  local url=$1 tok=$2 wait=$3 iv=$4 end=$((SECONDS + $3)) rc
  while :; do
    rc=0; _ocv_call "$url" "$tok" GET status 60 || rc=$?
    [ "$rc" -ge 2 ] || return "$rc"
    [ $((SECONDS + iv)) -le "$end" ] || return 1
    echo "versions table: status: trying again in ${iv}s (for up to ${wait}s)" >&2
    sleep "$iv"
  done
}
# _ocv_complete <status body>: 0 complete, 1 a JSON object that is not complete, 3 not a JSON object (an HTML page, a cut-off body),
# 4 complete says a build that does not report trigger bodies (no list `stale`, #5067), so it cannot judge them.
_ocv_complete() {
  python3 -I -c 'import json, sys
try:
    d = json.loads(sys.argv[1])
except Exception:
    sys.exit(3)
sys.exit(3 if not isinstance(d, dict) else 1 if d.get("complete") is not True else 0 if isinstance(d.get("stale"), list) else 4)' "$1" 2>/dev/null
}

_ocv_old_build() {
  echo "versions table: the site answers with a build that does not report trigger bodies (the previous build, or an older bundle), so the triggers are not judged; the deploy stops. Run it again (#5067)" >&2
}

# a_ocv_install <site url> <spike token> (#734): the options versions table for OBJECT_CACHE_VERSIONS=on, which no
# deploy installed before. A status read first: a complete table is NEVER re-installed (install re-makes the
# triggers, with the version row away until the last one exists, #5067). A set with an old trigger body is not complete. Otherwise install, then read back. A provider
# that cannot make triggers answers versioned false: the var is then on but inert (safe; options stay per request),
# said loudly. A failed read or install stops the deploy: the default's state would be unknown. No token is printed.
# #2377: the token is checked for the curl-config charset first; every call goes through _ocv_call (https only, 200 only);
# an answer that is not a JSON object fails closed. A client timeout on the install leaves the server work running: a rerun
# reads the status first, so a table that finished meanwhile is complete and gets no second POST.
# #4070: an answer that can pass on its own is tried again for up to A_OCV_WAIT_S (default 120, at most 600; 0 is one try) every
# A_OCV_INTERVAL_S (default 5), as install.sh does for /_install. The status is read before every second POST, so a complete table
# is still never re-installed; after a POST with no whole answer (a timeout, a dropped connection) there is NO second POST at all, only status reads until the wait ends.
# A_OCV_INSTALL_TIMEOUT_S (whole seconds, default 120) is the install's client timeout; the tests shorten it.
a_ocv_install() {
  local url=$1 tok=$2 st out rc end="" old="" posted=0 t=${A_OCV_INSTALL_TIMEOUT_S:-120} wait=${A_OCV_WAIT_S:-120} iv=${A_OCV_INTERVAL_S:-5}
  case "$t" in ""|*[!0-9]*|0) t=120 ;; esac
  [[ $wait =~ ^(0|[1-9][0-9]{0,2})$ ]] && [ "$wait" -le 600 ] || wait=120
  [[ $iv =~ ^[1-9][0-9]?$ ]] && [ "$iv" -le 60 ] || iv=5
  case "$tok" in
    ""|*[!A-Za-z0-9._~+/=-]*) echo "versions table: the token is empty or holds a character outside A-Za-z0-9._~+/=- ; refused (it goes into a curl config)" >&2; return 1 ;;
  esac
  while :; do
    st=$(_ocv_status "$url" "$tok" "$wait" "$iv") \
      || { echo "versions table: the status read failed; OBJECT_CACHE_VERSIONS is on and its state is unknown, so the deploy stops (#734)" >&2; return 1; }
    rc=0; _ocv_complete "$st" || rc=$?
    if [ "$rc" = 0 ]; then
      if [ "$posted" = 0 ]; then echo "  versions table: already complete"; else echo "  versions table: installed, complete"; fi
      return 0
    fi
    if [ "$rc" = 4 ]; then # the previous build still answers: read again within the wait time, never judge by it
      [ -n "$old" ] || old=$((SECONDS + wait))
      if [ $((SECONDS + iv)) -gt "$old" ]; then _ocv_old_build; return 1; fi
      sleep "$iv"; continue
    fi
    if [ "$rc" = 3 ]; then echo "versions table: the status answer is not a JSON object (a proxy page or a cut-off body); the deploy stops (#2377)" >&2; return 1; fi
    if [ "$posted" != 3 ]; then # 3: a POST got no whole answer and may still run on the server
      posted=0; out=$(_ocv_call "$url" "$tok" POST install "$t") || posted=$?
      [ "$posted" != 0 ] || break
      [ -n "$end" ] && [ "$posted" != 3 ] || end=$((SECONDS + wait))
    fi
    if [ "$posted" = 1 ] || [ $((SECONDS + iv)) -gt "$end" ]; then
      echo "versions table: the install failed; the deploy stops (#734). A rerun reads the status first and does not install a table that finished meanwhile" >&2; return 1
    fi
    sleep "$iv"
  done
  if python3 -I -c 'import json, sys; sys.exit(0 if json.loads(sys.argv[1]).get("versioned") is False else 1)' "$out" 2>/dev/null; then
    # #5067: a trigger with no table makes every option write fail: that is a failure, not an inert state.
    rc=0; st=$(_ocv_status "$url" "$tok" "$wait" "$iv") || rc=3
    [ "$rc" != 0 ] || _ocv_complete "$st" || rc=$?
    if [ "$rc" = 3 ]; then
      echo "versions table: the install made no triggers and the read-back failed, so the state is not known; run the deploy again (#5067)" >&2; return 1
    fi
    if python3 -I -c 'import json, sys; d = json.loads(sys.argv[1]); sys.exit(0 if d.get("table") is False and d.get("triggers") else 1)' "$st" 2>/dev/null; then
      echo "versions table: triggers are there and the table is not, so option writes fail; run the deploy again (#5067)" >&2; return 1
    fi
    if python3 -I -c 'import json, sys; sys.exit(0 if json.loads(sys.argv[1]).get("busy") is True else 1)' "$out" 2>/dev/null; then
      echo "  WARNING: OBJECT_CACHE_VERSIONS is on but INERT on this site: a long transaction held the table, so the triggers were not made. Options stay per request (safe). Run the deploy again."
      return 0
    fi
    echo "  WARNING: OBJECT_CACHE_VERSIONS is on but INERT on this site: $(python3 -I -c 'import json, sys; print(str(json.loads(sys.argv[1]).get("reason", ""))[:200])' "$out"). Options stay per request (safe). Deploy with OBJECT_CACHE_VERSIONS=0 to make that explicit."
    return 0
  fi
  old=""
  while :; do
    st=$(_ocv_status "$url" "$tok" "$wait" "$iv") || st='{}'
    rc=0; _ocv_complete "$st" || rc=$?
    [ "$rc" = 4 ] || break
    [ -n "$old" ] || old=$((SECONDS + wait))
    if [ $((SECONDS + iv)) -gt "$old" ]; then _ocv_old_build; return 1; fi
    sleep "$iv"
  done
  if [ "$rc" = 0 ]; then
    echo "  versions table: installed, complete"; return 0
  fi
  echo "versions table: installed, but the read-back is not complete; the deploy stops (#734)" >&2; return 1
}

# a_assets_first: the [assets] line a remote build needs. Without /_pf/ first the asset router
# would serve the packs, the site's PHP source and its compiled PHP, to anyone (#412).
a_assets_first() {
  [ "${OPCACHE_REMOTE:-0}" != 1 ] || echo 'run_worker_first = ["/_pf/*"]'
  return 0
}

# a_main: the Worker entry (A_CLIENT): the lean MySQL client by default (#218, #666), mysql2 when asked.
a_main() {
  if [ "${A_CLIENT:-lean}" = mysql2 ]; then echo index-a.js; else echo index-a-lean.js; fi
}

# a_overflow_on: PHP_OVERFLOW is 1 or always (#714), the two settings that render the pool. Unset or empty is 0: OFF by
# default for approach A since #1277 (Conrad, 2026-11-21; it was on, #1119). 1 is the opt-in.
a_overflow_on() {
  case "${PHP_OVERFLOW:-0}" in 1|always) return 0 ;; esac
  return 1
}
# a_overflow_vars and a_overflow_bindings: PHP_OVERFLOW=1 (#646) or always (#714), the [vars] lines, then the
# PhpRuntime pool with its migration. Nothing when it is off.
a_overflow_vars() {
  a_overflow_on || return 0
  if [ "${PHP_OVERFLOW:-0}" = always ]; then echo 'PHP_OVERFLOW = "always"'; else echo 'PHP_OVERFLOW = "on"'; fi
  echo "PHP_OVERFLOW_POOL = \"$((10#${PHP_OVERFLOW_POOL:-32}))\""
  # #714: unset renders nothing (the code default, no cap); off or a number renders it.
  case "${PHP_OVERFLOW_MAX_HELD:-}" in '') ;; off) echo 'PHP_OVERFLOW_MAX_HELD = "off"' ;; *) echo "PHP_OVERFLOW_MAX_HELD = \"$((10#$PHP_OVERFLOW_MAX_HELD))\"" ;; esac
  # #1119: unset renders nothing (the code default, depth 1); a number renders it.
  [ -z "${PHP_OVERFLOW_DEPTH:-}" ] || echo "PHP_OVERFLOW_DEPTH = \"$((10#$PHP_OVERFLOW_DEPTH))\""
}
a_overflow_bindings() {
  a_overflow_on || return 0
  echo '[[durable_objects.bindings]]'; echo 'name = "PHP_RUNTIME"'; echo 'class_name = "PhpRuntime"'
  echo '[[migrations]]'; echo 'tag = "v1"'; echo 'new_sqlite_classes = ["PhpRuntime"]'
}

# a_cron_on: A_CRON (#855) is on unless it is 0 (#1165: the default; it passed live acceptance, #855 check C).
a_cron_on() {
  [ "${A_CRON:-1}" = 1 ]
}
# a_cron_vars, a_cron_triggers, a_cron_bindings: render the cron driver. Bindings are skipped when PHP_OVERFLOW
# is on (the pool binding is the same PhpRuntime class).
a_cron_vars() {
  a_cron_on || return 0
  echo 'A_CRON = "on"'
}
a_cron_triggers() {
  # #1186: with the cron OFF, an explicit EMPTY list. Wrangler keeps an existing schedule when the config has no [triggers]
  # block, so a cron-off deploy used to leave the minute trigger, and the cron object kept running (cf759hl, 2026-11-21).
  a_cron_on || { cron_triggers_none; return 0; }
  local sched="${A_CRON_CRON:-* * * * *}"
  echo '[triggers]'
  echo "crons = [\"$sched\"]"
}
# cron_triggers_none: the [triggers] block that clears every Cron Trigger (#1186). The DO tiers render it too: they never
# use one, and a site moved off approach A must not keep its schedule.
cron_triggers_none() {
  echo '[triggers]'
  echo 'crons = []'
}
a_cron_bindings() {
  a_cron_on || return 0
  a_overflow_on && return 0
  echo '[[durable_objects.bindings]]'; echo 'name = "PHP_RUNTIME"'; echo 'class_name = "PhpRuntime"'
  echo '[[migrations]]'; echo 'tag = "v1"'; echo 'new_sqlite_classes = ["PhpRuntime"]'
}

# a_build_primed (#1319): the primed approach A build, run from $APP after prepare.sh: deploy.sh OPCACHE_A=1 and
# deploy/wfp kind a (lib.sh build_a). Moved out of deploy.sh unchanged, so the two cannot drift.
a_build_primed() {
  # #394: prime on the D1 build, the way opcache-a.sh does (#218): the same WordPress, WooCommerce
  # and mu-plugins, no Docker and no local MySQL. TRACE=1 also records the file trace the remote
  # packs follow, cut to the files A's zips hold (trace-filter.py). No pipe: a pipe would take
  # tail's status and ship a half-built tree.
  ALOG=$(mktemp)
  TRACE=${OPCACHE_REMOTE:-0} WOO_ACTIVE=$WOO_ACTIVE ./opcache-a.sh > "$ALOG" 2>&1 || { echo "opcache-a.sh failed:"; tail -25 "$ALOG"; rm -f "$ALOG"; return 1; }
  grep -E '^port [0-9]+$|approach-A opcache.zip|trace-filter:' "$ALOG" || true
  rm -f "$ALOG"
  a_opcache_count build/opcache.zip || return 1
  # #563, #569: after the last build.sh (it clears build/public), as deploy/wfp's build_dosql does.
  if [ "${OPCACHE_REMOTE:-0}" = 1 ]; then
    python3 -I opcache-remote.py build/opcache.zip build/file-trace.json build/build-id.js || return 1
  fi
  if [ "${SITE_REMOTE:-0}" = 1 ]; then
    python3 -I site-remote.py build/site.zip build/file-trace.json build/build-id.js || return 1
  fi
}
