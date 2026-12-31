#!/usr/bin/env bash
# #1976: with a SaaS zone set, wp-dispatch exists BEFORE the */* route is made (Cloudflare answers HTTP 400, code 10019, to a route
# for a Worker that does not exist), in phase A too, and it is never deployed twice. down.sh removes the route, then the Worker,
# reads the Worker back gone, then the rest. Offline: the REAL up.sh and down.sh run from a temp directory next to a stand-in
# lib.sh whose functions record their call in order (as sites-none-test.sh does), a stand-in terraform and wrangler. No account.
#   deploy/wfp/tests/saas-dispatcher-order-test.sh
# The route is made by the full shared apply (the one with no -target). Mutants, run in this test on a COPY of up.sh and down.sh,
# must each go red: the dispatcher deployed after the full apply, the stage-1 apply removed, the dispatcher deployed twice, the
# route destroyed after the dispatcher is deleted, the dispatcher not removed on down.
set -u
MU=0; [ "${1:-}" != --mutants ] || MU=1; nm=0   # #5050: the mutants run only with --mutants, which CI passes
HERE=$(cd "$(dirname "$0")" && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/saas-dispatcher-order-test.XXXXXX")
trap 'rm -rf "$T"' EXIT

setup() { # setup <dir> <up.sh> <down.sh>
  local w=$1
  mkdir -p "$w/gen" "$w/terraform/site" "$w/bin" "$w/app" "$w/root/deploy"
  cp "$2" "$w/up.sh"; cp "$3" "$w/down.sh"
  cat > "$w/lib.sh" <<'LIB'
WFP=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$WFP/root; APP=$WFP/app; GEN=$WFP/gen; NAMESPACE=wp-test; OUTBOUND=wp-wfp-outbound; PURGE_BUDGET_SCRIPT=pf-purge-budget; WFP_PROBE=${WFP_PROBE:-wp-probe}; SHARED_DISPATCHER=wp-dispatch
ev() { echo "$*" >> "$WFP/events"; }
need_account() { :; }; need_phase_b() { :; }; saas_inputs() { :; }; saas_summary() { :; }; saas_zone_check() { :; }; saas_down_guard() { :; }
report_logpush_jobs() { :; }
valid_site() { [[ "$1" =~ ^[a-z0-9]+$ ]]; }; list_sites() { :; }
obs_refuse_full() { :; }; fault_inject_var() { :; }; conformance_var() { :; }; remote_pack_defaults() { :; }
build_lock() { :; }; build_dosql() { :; }; log() { echo "== $*"; }
tfr() { case "$*" in "site output -json") terraform output -json; return ;; esac; case "$2" in output) echo kv1 ;; destroy) ev "destroy $*" ;; esac; }
tfr_init() { :; }  # #2085: init goes through tfr_init (deploy/lib/tf-init.sh); this test stubs Terraform
shared_state_addrs() { [ -z "${FAKE_STATE_FAIL:-}" ] || return 1; printf '%s' "${FAKE_STATE:-}"; }
shared_settle_moves() { ev "settle"; [ -z "${FAKE_STATE_FAIL:-}" ]; }
shared_dispatcher_owner() { echo "owner-stub"; case "${FAKE_OWNER:-unread}" in ours) return 0 ;; other) return 1 ;; *) return 2 ;; esac; }
shared_destroy() { ev "destroy -var namespace=$NAMESPACE${*:+ $*}"; } # #1983: the real one (bounded retry of code 1039) is tested in down-saas-teardown-test.py
shared_namespace_check() { ev "nscheck"; [ -z "${FAKE_NS_MISMATCH:-}" ]; } # #1983 B1: the real one is tested in down-saas-teardown-test.py
shared_apply() { shift; if [ $# -gt 0 ]; then ev "apply-stage1 $*"; else ev "apply-full-with-route"; fi; }
subdomain() { echo sub; }; render_outbound() { :; }; render_shared_dispatcher() { :; }
wrangler_deploy() { shift 2; ev "deploy $*"; }
purge_budget_present() { echo yes; }; render_purge_budget() { :; }; api_code() { case "$*" in *"/workers/scripts/wp-dispatch"*) if [ -n "${FAKE_DISP_CODE:-}" ]; then echo "$FAKE_DISP_CODE"; elif [ -n "${FAKE_DISP:-}" ]; then echo 200; else echo 404; fi ;; *) echo 200 ;; esac; }; api() { :; }
render_dispatcher() { :; }; render_cacheprobe() { :; }; bindings_args() { printf '%s\n' "$@"; } # one line for each site, as the real one (#4927)
WFP_SUBDOMAIN=
terraform() {
  case "$1" in output) echo '{"admin_password":{"value":"fixture"},"spike_token":{"value":"fixture"}}' ;; esac
}
staged_cache_check() { :; }
site_host() { echo "wp-$1.$2.workers.dev"; }
gone() { ev "gone $1"; }; ns_gone() { :; }
LIB
  printf 'engine_build_check() { :; }\n' > "$w/app/engine.sh"
  printf '#!/bin/sh\necho "site $*" >> "%s/events"\n' "$w" > "$w/site.sh"
  printf '#!/bin/sh\necho "wr $*" >> "%s/events"\n' "$w" > "$w/root/deploy/wr"
  : > "$w/bindings.py"
  cat > "$w/check.py" <<'PYTEST'
import os
from pathlib import Path
with Path(__file__).with_name("events").open("a") as events:
    print("check probe", os.environ.get("WFP_PROBE", ""), file=events)
PYTEST
  chmod +x "$w/site.sh" "$w/root/deploy/wr" "$w/up.sh" "$w/down.sh"
}
runup() { # runup <dir> <VAR=value...>: EVENTS, RC
  local w=$1; shift
  rm -f "$w/events"
  OUT=$(env -i PATH="$PATH" HOME="${HOME:-/tmp}" TMPDIR="${TMPDIR:-/tmp}" CLOUDFLARE_API_TOKEN=test BUILD=0 CHECK=0 CACHE_PROBE=0 SITES=none "$@" bash "$w/up.sh" 2>&1); RC=$?
  EVENTS=$(cat "$w/events" 2>/dev/null || true)
}
rundown() {
  local w=$1; shift
  rm -f "$w/events"
  OUT=$(env -i PATH="$PATH" HOME="${HOME:-/tmp}" TMPDIR="${TMPDIR:-/tmp}" CLOUDFLARE_API_TOKEN=test SITES="${SITES-}" "$@" bash "$w/down.sh" 2>&1); RC=$?
  EVENTS=$(cat "$w/events" 2>/dev/null || true)
}
line() { printf '%s\n' "$EVENTS" | grep -n -m1 -- "$1" | cut -d: -f1; } # first line number of an event, empty when absent
count() { printf '%s\n' "$EVENTS" | grep -c -- "$1" || true; }
before() { local a b; a=$(line "$1"); b=$(line "$2"); [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ] && echo 1 || echo 0; }

# the checks, as functions so the mutants run the SAME ones
check_up_saas() { # phase A, SaaS zone set
  local z=0123456789abcdef0123456789abcdef
  runup "$1" TF_VAR_saas_zone_id=$z
  ok "SaaS, phase A: up exits 0 (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
  ok "SaaS, phase A: stage 1 targets only the namespace and the site map" "$(printf '%s\n' "$EVENTS" | grep -q '^apply-stage1 -target=cloudflare_workers_for_platforms_dispatch_namespace.wfp -target=cloudflare_workers_kv_namespace.sites$' && echo 1 || echo 0)"
  ok "SaaS, phase A: stage 1, then the outbound Worker, then wp-dispatch, then the full apply that makes the route" \
     "$([ "$(before apply-stage1 'deploy --config outbound.toml')$(before 'deploy --config outbound.toml' 'deploy --config wp-dispatch.toml')$(before 'deploy --config wp-dispatch.toml' apply-full-with-route)" = 111 ] && echo 1 || echo 0)"
  ok "SaaS, phase A: wp-dispatch is deployed exactly once" "$([ "$(count 'deploy --config wp-dispatch.toml')" = 1 ] && echo 1 || echo 0)"
  ok "SaaS, phase A: the outbound Worker is deployed exactly once" "$([ "$(count 'deploy --config outbound.toml')" = 1 ] && echo 1 || echo 0)"
}
check_up_saas_b() { # phase B and a SaaS zone: once, before the route
  runup "$1" TF_VAR_saas_zone_id=0123456789abcdef0123456789abcdef WFP_CUSTOM_DOMAIN=1
  ok "SaaS + phase B: exit 0 (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
  ok "SaaS + phase B: wp-dispatch is deployed exactly ONCE (not twice)" "$([ "$(count 'deploy --config wp-dispatch.toml')" = 1 ] && echo 1 || echo 0)"
  ok "SaaS + phase B: that one deploy is before the route" "$(before 'deploy --config wp-dispatch.toml' apply-full-with-route)"
}
check_up_plain() {
  runup "$1"
  ok "no SaaS zone: one apply with no -target, no stage 1, no dispatcher (phase A)" "$([ "$(count apply-stage1)" = 0 ] && [ "$(count apply-full)" = 1 ] && [ "$(count 'wp-dispatch')" = 0 ] && echo 1 || echo 0)"
  runup "$1" WFP_CUSTOM_DOMAIN=1
  ok "no SaaS zone, phase B: the dispatcher is deployed once, after the apply, as before" "$([ "$(count 'deploy --config wp-dispatch.toml')" = 1 ] && [ "$(count apply-stage1)" = 0 ] && [ "$(before apply-full 'deploy --config wp-dispatch.toml')" = 1 ] && echo 1 || echo 0)"
}
check_down() {
  rundown "$1" FAKE_STATE=$'cloudflare_workers_route.saas_dispatch[0]\ncloudflare_ruleset.waf_custom[0]\n'
  ok "down with the SaaS route in the state: exit 0 (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
  ok "down: the route is destroyed first (a targeted destroy), then wp-dispatch is deleted, then read back gone" \
     "$([ "$(before 'destroy.*-target=cloudflare_workers_route.saas_dispatch' 'wr delete --name wp-dispatch')$(before 'wr delete --name wp-dispatch' 'gone shared dispatcher wp-dispatch')" = 11 ] && echo 1 || echo 0)"
  ok "down: the dispatcher Worker is removed BEFORE the rest of the stack is destroyed" "$(before 'wr delete --name wp-dispatch' 'destroy.*-var namespace=wp-test$')"
  rundown "$1"
  ok "down with no SaaS route in the state and phase A: the dispatcher is not touched" "$([ "$(count wp-dispatch)" = 0 ] && [ "$(count 'target=')" = 0 ] && echo 1 || echo 0)"
}

NSKV=$'cloudflare_workers_for_platforms_dispatch_namespace.wfp\ncloudflare_workers_kv_namespace.sites\n'
check_up_oldstate() { # #1976 B1: the namespace and the site map are already in the state (a rerun, or a pre-#1889 state): no -target stage
  runup "$1" TF_VAR_saas_zone_id=0123456789abcdef0123456789abcdef FAKE_STATE="$NSKV"
  ok "state holds the namespace and the site map: exit 0, NO stage 1 (a -target call fails on a pre-#1889 state) (rc $RC)" "$([ "$RC" = 0 ] && [ "$(count apply-stage1)" = 0 ] && echo 1 || echo 0)"
  ok "state already holds them: the outbound Worker, wp-dispatch (once) and then the full apply, in that order" \
     "$([ "$(before 'deploy --config outbound.toml' 'deploy --config wp-dispatch.toml')$(before 'deploy --config wp-dispatch.toml' apply-full-with-route)" = 11 ] && [ "$(count 'deploy --config wp-dispatch.toml')" = 1 ] && echo 1 || echo 0)"
  runup "$1" TF_VAR_saas_zone_id=0123456789abcdef0123456789abcdef FAKE_STATE_FAIL=1
  ok "an unreadable state: up exits 2 before any write (no apply, no deploy)" "$([ "$RC" = 2 ] && [ -z "$EVENTS" ] && echo 1 || echo 0)"
}
check_down_state() { # #1976 B1, N1, N2
  rundown "$1" SITES=one FAKE_STATE=$'cloudflare_workers_route.saas_dispatch[0]\n'
  ok "down: the moves are settled BEFORE the first site and before any destroy" "$([ "$(before settle 'site down one')$(before settle 'destroy')" = 11 ] && echo 1 || echo 0)"
  rundown "$1" SITES=one FAKE_STATE=$'cloudflare_workers_route.saas_dispatch[0]\n'
  ok "down: the namespace check (#1983 B1) runs BEFORE the moves are settled and before the first site" "$([ "$(before nscheck settle)$(before nscheck 'site down one')" = 11 ] && echo 1 || echo 0)"
  rundown "$1" SITES=one FAKE_NS_MISMATCH=1 FAKE_STATE=$'cloudflare_workers_route.saas_dispatch[0]\n'
  ok "down with NAMESPACE not the state's namespace (B1): exit 2 and NOTHING ran (no settle, no site, no delete, no destroy) (rc $RC)" \
     "$([ "$RC" = 2 ] && [ "$(count settle)" = 0 ] && [ "$(count 'site down')" = 0 ] && [ "$(count 'wr delete')" = 0 ] && [ "$(count destroy)" = 0 ] && echo 1 || echo 0)"
  rundown "$1" SITES=one FAKE_STATE_FAIL=1
  ok "down, state unreadable (N1): exit 2 and NOTHING ran (no site, no delete, no destroy), not read as no route (rc $RC)" "$([ "$RC" = 2 ] && [ "$(count 'site down')" = 0 ] && [ "$(count destroy)" = 0 ] && [ "$(count 'wr delete')" = 0 ] && echo 1 || echo 0)"
  # N2 and B2: the rerun path deletes wp-dispatch only when it is THIS deployment's
  rundown "$1" FAKE_STATE= FAKE_DISP=1 FAKE_OWNER=ours
  ok "down rerun after a partial down, phase A, the Worker is bound to this namespace or site map (N2 a): it is deleted and read back gone" \
     "$([ "$RC" = 0 ] && [ "$(before 'wr delete --name wp-dispatch' 'gone shared dispatcher wp-dispatch')" = 1 ] && [ "$(count 'destroy.*-target')" = 0 ] && echo 1 || echo 0)"
  rundown "$1" FAKE_STATE=$'cloudflare_dns_record.saas_fallback[0]\n' FAKE_DISP=1 FAKE_OWNER=other
  ok "down rerun, the state still holds SaaS zone resources: it is this deployment's, deleted and read back gone (no owner read needed)" \
     "$([ "$(before 'wr delete --name wp-dispatch' 'gone shared dispatcher wp-dispatch')" = 1 ] && echo 1 || echo 0)"
  rundown "$1" FAKE_STATE= FAKE_DISP=1 FAKE_OWNER=other
  ok "B2: wp-dispatch is bound to ANOTHER namespace (a live SaaS deployment's): it is LEFT, named, never deleted (rc $RC)" \
     "$([ "$RC" = 0 ] && [ "$(count 'wr delete --name wp-dispatch')" = 0 ] && printf '%s\n' "$OUT" | grep -q 'KEPT: wp-dispatch is another deployment' && echo 1 || echo 0)"
  rundown "$1" FAKE_STATE= FAKE_DISP=1 FAKE_OWNER=unread
  ok "B2: its bindings cannot be read: it is LEFT with a line saying why, never deleted" \
     "$([ "$(count 'wr delete --name wp-dispatch')" = 0 ] && printf '%s\n' "$OUT" | grep -q 'could not be shown to be this deployment' && echo 1 || echo 0)"
  rundown "$1" FAKE_STATE= FAKE_DISP_CODE=500 FAKE_OWNER=ours
  ok "B2: GET answers HTTP 500 (not 200): it is LEFT, never read as a reason to delete" \
     "$([ "$(count 'wr delete --name wp-dispatch')" = 0 ] && printf '%s\n' "$OUT" | grep -q 'answered HTTP 500' && echo 1 || echo 0)"
}

mkdir -p "$T/real"; setup "$T/real" "$HERE/../up.sh" "$HERE/../down.sh"
echo "== the real up.sh and down.sh"
check_up_saas "$T/real"; check_up_saas_b "$T/real"; check_up_plain "$T/real"; check_down "$T/real"; check_up_oldstate "$T/real"; check_down_state "$T/real"

# ---- mutants: each edits a COPY and must make at least one of the same checks fail
mutant() { # mutant <name> <file up|down> <python edit expression on s>
  nm=$((nm+1)); [ "$MU" = 1 ] || return 0
  local name=$1 which=$2 expr=$3 w="$T/mut-$1" before=$fails
  mkdir -p "$w"
  python3 - "$HERE/../$which.sh" "$w/src.sh" "$expr" <<'PY'
import sys
s = open(sys.argv[1]).read()
t = eval(sys.argv[3])
assert t != s, "the mutant did not change the file"
open(sys.argv[2], "w").write(t)
PY
  [ -f "$w/src.sh" ] || { echo "  FAIL mutant $name did not build"; fails=$((fails + 1)); return; }
  if [ "$which" = up ]; then setup "$w" "$w/src.sh" "$HERE/../down.sh"; else setup "$w" "$HERE/../up.sh" "$w/src.sh"; fi
  local f0=$fails
  { check_up_saas "$w"; check_up_saas_b "$w"; check_up_plain "$w"; check_down "$w"; check_up_oldstate "$w"; check_down_state "$w"; } > "$w/out.txt"
  local nf=$((fails - f0)); fails=$f0 # the mutant's own failures are the EXPECTED result, not this test's
  if [ "$nf" -gt 0 ]; then echo "  ok   mutant $name: RED ($nf check(s) failed)"; else echo "  FAIL mutant $name: stayed GREEN"; fails=$((fails + 1)); fi
}
runup "$T/real" CHECK=1 SITES=one WFP_PROBE=wp-wfp-probe-fixture
ok "up passes the named probe to check.py" "$([ "$RC" = 0 ] && [ "$(count '^check probe wp-wfp-probe-fixture$')" = 1 ] && echo 1 || echo 0)"
ok "up deploys the named probe" "$([ "$RC" = 0 ] && [ "$(count 'deploy --config wp-wfp-probe-fixture.toml')" = 1 ] && echo 1 || echo 0)"
ok "up passes the default probe name to check.py" "$(
  runup "$T/real" CHECK=1 SITES=one
  [ "$RC" = 0 ] && [ "$(count '^check probe wp-probe$')" = 1 ] && echo 1 || echo 0
)"
rundown "$T/real" WFP_PROBE=wp-wfp-probe-fixture
ok "down deletes and reads back the named probe" "$([ "$RC" = 0 ] && [ "$(count 'wr delete --name wp-wfp-probe-fixture --force')" = 1 ] && [ "$(count 'gone dispatcher wp-wfp-probe-fixture')" = 1 ] && echo 1 || echo 0)"

echo "== mutants"
# 1: the dispatcher deployed only after the full apply (the pre-fix order): drop the early call
mutant dispatcher-after-route up 's.replace("  deploy_shared_dispatcher; DISPATCHER_DONE=1\n", "", 1).replace("[ \"${WFP_CUSTOM_DOMAIN:-0}\" = 1 ] && [ \"$DISPATCHER_DONE\" != 1 ]", "[ -n \"${TF_VAR_saas_zone_id:-}\" ] || [ \"${WFP_CUSTOM_DOMAIN:-0}\" = 1 ]")'
# 2: no stage 1: the single apply makes the route with no dispatcher in place
mutant no-stage-1 up 's.replace("  shared_apply \"$NAMESPACE\" -target=cloudflare_workers_for_platforms_dispatch_namespace.wfp -target=cloudflare_workers_kv_namespace.sites || exit $?\n", "", 1)'
# 3: phase B deploys it again
mutant deployed-twice up 's.replace("[ \"$DISPATCHER_DONE\" != 1 ]", "true", 1)'
# 4: the stage-1 targets widened: the route is made in stage 1 too (no -target at all)
mutant stage-1-untargeted up 's.replace(" -target=cloudflare_workers_for_platforms_dispatch_namespace.wfp -target=cloudflare_workers_kv_namespace.sites", "", 1)'
# 5: down never removes the dispatcher for the SaaS home
mutant down-keeps-dispatcher down 's.replace("if [ \"$DISP_DELETE\" = 1 ]; then\n  log", "if false; then\n  log", 1)'
# 6: down skips the route-first destroy: the Worker goes while the route still points at it
mutant down-route-not-first down 's.replace("-target=cloudflare_workers_route.saas_dispatch", "-target=cloudflare_dns_record.saas_fallback", 1)'

# 7: stage 1 always runs (the d8e3fbfd behavior: it fails on a pre-#1889 state)
mutant stage-1-always up 's.replace("kv_namespace.sites\x27 <<<\"$STATE_ADDRS\"; then", "kv_namespace.nope\x27 <<<\"$STATE_ADDRS\"; then", 1)'
# 8: down does not settle the moves first
mutant down-no-settle down 's.replace("shared_settle_moves || {", "true || {", 1)'
# 9: an unreadable state reads as "no route" (N1)
mutant down-state-fail-reads-none down 's.replace("STATE_ADDRS=$(shared_state_addrs) || { echo \"the shared state could not be read: nothing was removed\" >&2; exit 2; }", "STATE_ADDRS=$(shared_state_addrs) || STATE_ADDRS=", 1).replace("shared_settle_moves || {", "shared_settle_moves || true || {", 1)'
# 10: a rerun after a partial down leaves the Worker behind (N2)
mutant down-rerun-leaves-worker down 's.replace("0) DISP_DELETE=1; echo", "0) DISP_DELETE=0; echo", 1)'
# 11 (B2): a Worker bound to ANOTHER namespace is deleted on the rerun path
mutant down-deletes-other-deployment down 's.replace("1) echo \"  KEPT: $SHARED_DISPATCHER is another", "1) DISP_DELETE=1; echo \"  KEPT: $SHARED_DISPATCHER is another", 1)'
# 12 (B2): unreadable bindings read as ours
mutant down-unreadable-as-ours down 's.replace("*) echo \"  KEPT: $SHARED_DISPATCHER could not", "*) DISP_DELETE=1; echo \"  KEPT: $SHARED_DISPATCHER could not", 1)'
# 13 (B2): a non-200 answer read as a reason to delete
mutant down-non-200-deletes down 's.replace("elif [ \"$DISP_CODE\" != 404 ]; then\n    echo", "elif [ \"$DISP_CODE\" != 404 ]; then\n    DISP_DELETE=1; echo", 1)'
# 14 (#1983 B1): down does not compare NAMESPACE with the state's namespace before the first removal
mutant down-no-namespace-check down 's.replace("shared_namespace_check || exit 2\n", "", 1)'
if [ "$MU" = 1 ]; then echo "mutants: ran $nm of $nm in the list"; else echo "mutants: left out $nm (run with --mutants)"; fi
echo "$fails failing case(s)"
[ "$fails" = 0 ]
