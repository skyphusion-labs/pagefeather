#!/usr/bin/env bash
# mr1214 #2548 (threat model MUST 12): pf-purge-budget is an account singleton the LEAD deploys; a conformance box makes its shared pieces with
# up.sh (SITES=none) and removes them with down.sh and must never create or remove it. The REAL up.sh and down.sh run from a temp tree next to a
# stand-in lib.sh (every call is recorded), a stand-in wr and a stand-in binders.py. Offline, no account, no token.
#   deploy/wfp/tests/purge-resident-test.sh
# Also pinned: up.sh with SITES=none builds nothing (a box has no build yet); down.sh with CACHE_PROBE=0 removes no cache probe (those names are
# account-wide). Each guard has a MUTANT run: the same file with that one guard removed, and the matching check must go red.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/purge-resident-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
mutate() {  # mutate <src> <dst> <old> <new>: ONE edit, which must apply (a mutant that did not load proves nothing)
  python3 -I - "$1" "$2" "$3" "$4" <<'PY' || { echo "  FAIL the mutant edit did not apply: $3"; fails=$((fails + 1)); }
import sys
s = open(sys.argv[1]).read()
if s.count(sys.argv[3]) != 1:
    sys.exit(1)
open(sys.argv[2], "w").write(s.replace(sys.argv[3], sys.argv[4]))
PY
}

# ---- a tree: T/<name>/deploy/{wr,wfp/{lib.sh,site.sh,up.sh,down.sh},purge-budget/binders.py}, T/<name>/app/engine.sh
mktree() {  # mktree <name> <up.sh> <down.sh>
  local d=$T/$1
  mkdir -p "$d/deploy/wfp/gen" "$d/deploy/wfp/terraform/site" "$d/deploy/purge-budget" "$d/app" "$d/bin"
  printf '#!/bin/sh\nexit 0\n' > "$d/bin/terraform"; chmod +x "$d/bin/terraform"
  cp "$2" "$d/deploy/wfp/up.sh"; cp "$3" "$d/deploy/wfp/down.sh"; chmod +x "$d/deploy/wfp/up.sh" "$d/deploy/wfp/down.sh"
  cat > "$d/deploy/wfp/lib.sh" <<'LIB'
WFP=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$(cd "$WFP/../.." && pwd -P); APP=$ROOT/app; GEN=$WFP/gen; NAMESPACE=mr1214w-b01; OUTBOUND=wp-wfp-mr1214w-b01; WFP_PROBE=wp-wfp-probe-mr1214w-b01; SHARED_DISPATCHER=wp-dispatch
PURGE_BUDGET_SCRIPT=pf-purge-budget
calls() { echo "$*" >> "$ROOT/calls"; }
need_account() { :; }; need_phase_b() { :; }; saas_inputs() { :; }; saas_summary() { :; }; saas_zone_check() { :; }; report_logpush_jobs() { :; }
valid_site() { [[ "$1" =~ ^[a-z0-9]+$ ]]; }
obs_refuse_full() { :; }; fault_inject_var() { :; }; conformance_var() { :; }; remote_pack_defaults() { :; }
build_lock() { calls BUILD_LOCK; }
staged_cache_check() { :; }
build_dosql() { calls BUILD_DOSQL; }; log() { echo "== $*"; }
tfr() { case "$2" in output) echo kv1 ;; esac; }; tfr_init() { :; }
shared_apply() { calls SHARED_APPLY; }; subdomain() { echo sub; }; render_outbound() { :; }
wrangler_deploy() { calls "WRANGLER_DEPLOY $*"; }
purge_budget_present() { cat "$ROOT/budget.answer"; }; render_purge_budget() { calls RENDER_PURGE_BUDGET; echo yes > "$ROOT/budget.answer"; }; api_code() { echo 200; }
api() { calls "API $*"; }; gone() { calls "GONE $1"; }; ns_gone() { calls "NS_GONE $1"; }
render_dispatcher() { :; }; render_cacheprobe() { :; }; bindings_args() { :; }; site_host() { echo "wp-$1.$2.workers.dev"; }
list_sites() { :; }; saas_down_guard() { :; }; shared_namespace_check() { :; }; shared_settle_moves() { :; }; shared_state_addrs() { :; }
shared_destroy() { calls SHARED_DESTROY; }; shared_dispatcher_owner() { echo "not ours"; return 1; }
LIB
  printf 'engine_build_check() { echo ENGINE_CHECK >> "$1/../calls"; }\n' > "$d/app/engine.sh"
  printf '#!/bin/sh\nexit 0\n' > "$d/deploy/wfp/site.sh"; chmod +x "$d/deploy/wfp/site.sh"
  printf '#!/bin/bash\necho "WR $*" >> "%s/calls"\n' "$d" > "$d/deploy/wr"; chmod +x "$d/deploy/wr"
  printf 'import sys\nprint("nothing binds it")\nsys.exit(0)\n' > "$d/deploy/purge-budget/binders.py"   # exit 0: NOTHING binds the budget, so the old down.sh removes it
  printf 'import sys\nsys.exit(0)\n' > "$d/deploy/wfp/bindings.py"; printf 'import sys\nsys.exit(0)\n' > "$d/deploy/wfp/check.py"
}
runit() {  # runit <tree> <up|down> <budget answer> [VAR=val ...]: OUT, RC, CALLS
  local d=$T/$1 which=$2 ans=$3; shift 3
  rm -f "$d/calls"; printf '%s\n' "$ans" > "$d/budget.answer"
  OUT=$(env -i PATH="$d/bin:$PATH" HOME="${HOME:-/tmp}" TMPDIR="${TMPDIR:-/tmp}" CLOUDFLARE_API_TOKEN=test "$@" bash "$d/deploy/wfp/$which.sh" 2>&1); RC=$?
  CALLS=$(cat "$d/calls" 2>/dev/null || true)
}
has() { printf '%s\n' "$CALLS" | grep -q "$1"; }

mktree real "$HERE/../up.sh" "$HERE/../down.sh"
echo "== up.sh: the purge budget is a resident (PURGE_BUDGET_RESIDENT=1)"
runit real up yes SITES=none BUILD=0 CHECK=0 CACHE_PROBE=0 PURGE_BUDGET_RESIDENT=1
ok "UP1: present: exit 0 and the budget is left as it is (nothing deployed for it)" "$([ "$RC" = 0 ] && printf '%s\n' "$OUT" | grep -q 'present: left as it is' && ! has RENDER_PURGE_BUDGET && echo 1 || echo 0)"
ok "UP2: SITES=none builds nothing and runs no engine check (a box has no build yet)" "$(! has BUILD_DOSQL && ! has ENGINE_CHECK && echo 1 || echo 0)"
runit real up no SITES=none BUILD=0 CHECK=0 CACHE_PROBE=0 PURGE_BUDGET_RESIDENT=1
ok "UP3: absent: exit 1, the line names pf-purge-budget and the lead, and it was NOT rendered or deployed" "$([ "$RC" = 1 ] && printf '%s\n' "$OUT" | grep -q 'pf-purge-budget is absent and PURGE_BUDGET_RESIDENT=1' && ! has RENDER_PURGE_BUDGET && ! has 'purge-budget.toml' && echo 1 || echo 0)"
runit real up no SITES=none BUILD=0 CHECK=0 CACHE_PROBE=0
ok "UP4: control, no resident flag: absent is deployed (the product's own default is unchanged)" "$([ "$RC" = 0 ] && has RENDER_PURGE_BUDGET && has 'purge-budget.toml' && echo 1 || echo 0)"
runit real up yes CHECK=0 CACHE_PROBE=0
ok "UP5: control, the default sites (one two): the build and the engine check still run" "$(has BUILD_DOSQL && has ENGINE_CHECK && echo 1 || echo 0)"
mutate "$HERE/../up.sh" "$T/up-m1.sh" '    [ "${PURGE_BUDGET_RESIDENT:-0}" != 1 ] || {' '    [ "${PURGE_BUDGET_RESIDENT:-0}" != 99 ] || {'
mktree m1 "$T/up-m1.sh" "$HERE/../down.sh"; runit m1 up no SITES=none BUILD=0 CHECK=0 CACHE_PROBE=0 PURGE_BUDGET_RESIDENT=1
ok "MUTANT the resident guard removed: UP3 goes red (the budget is deployed by a box)" "$(has RENDER_PURGE_BUDGET && echo 1 || echo 0)"
mutate "$HERE/../up.sh" "$T/up-m2.sh" 'if [ -n "$SITES" ]; then
  build_lock || exit $?' 'if true; then
  build_lock || exit $?'
mktree m2 "$T/up-m2.sh" "$HERE/../down.sh"; runit m2 up yes SITES=none BUILD=0 CHECK=0 CACHE_PROBE=0 PURGE_BUDGET_RESIDENT=1
ok "MUTANT the build skip removed: UP2 goes red (the engine check runs with no site)" "$(has ENGINE_CHECK && echo 1 || echo 0)"

echo "== down.sh: the purge budget is never removed by a box, bound or not"
runit real down yes SITES='' CACHE_PROBE=0 PURGE_BUDGET_RESIDENT=1
ok "DN1: nothing binds it, resident: exit 0, KEPT is printed, and no wr delete names pf-purge-budget" "$([ "$RC" = 0 ] && printf '%s\n' "$OUT" | grep -q 'KEPT: PURGE_BUDGET_RESIDENT=1' && ! has 'WR delete --name pf-purge-budget' && echo 1 || echo 0)"
ok "DN2: CACHE_PROBE=0 removes no cache probe (the account-wide wp-cacheprobe names are not this box's)" "$(! has 'wp-cacheprobe' && ! has 'site-cacheprobe' && echo 1 || echo 0)"
ok "DN3: the box's own names are removed: the probe, the outbound Worker, the shared pieces" "$(has 'WR delete --name wp-wfp-probe-mr1214w-b01' && has 'WR delete --name wp-wfp-mr1214w-b01' && has SHARED_DESTROY && echo 1 || echo 0)"
runit real down yes SITES=''
ok "DN4: control, no resident flag and nothing binds it: the budget IS removed (the product's own default is unchanged), and the cache probe too" "$([ "$RC" = 0 ] && has 'WR delete --name pf-purge-budget' && has 'WR delete --name wp-cacheprobe' && echo 1 || echo 0)"
mutate "$HERE/../down.sh" "$T/down-m1.sh" 'if [ "${PURGE_BUDGET_RESIDENT:-0}" = 1 ]; then' 'if [ "${PURGE_BUDGET_RESIDENT:-0}" = 99 ]; then'
mktree m3 "$HERE/../up.sh" "$T/down-m1.sh"; runit m3 down yes SITES='' CACHE_PROBE=0 PURGE_BUDGET_RESIDENT=1
ok "MUTANT the resident guard removed: DN1 goes red (a box removes the lead's pf-purge-budget)" "$(has 'WR delete --name pf-purge-budget' && echo 1 || echo 0)"
mutate "$HERE/../down.sh" "$T/down-m2.sh" 'if [ "${CACHE_PROBE:-1}" = 1 ]; then' 'if true; then'
mktree m4 "$HERE/../up.sh" "$T/down-m2.sh"; runit m4 down yes SITES='' CACHE_PROBE=0 PURGE_BUDGET_RESIDENT=1
ok "MUTANT the CACHE_PROBE switch removed: DN2 goes red (the account-wide cache probe names are deleted)" "$(has 'wp-cacheprobe' && echo 1 || echo 0)"
echo "$fails failing case(s)"; [ "$fails" = 0 ]
