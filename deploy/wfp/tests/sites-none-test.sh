#!/usr/bin/env bash
# #1934: SITES=none makes the shared pieces and no site; the default still makes "one two".
# The REAL up.sh runs from a temp directory next to a stand-in lib.sh (every function records its call), a
# stand-in site.sh and bindings.py, and a stand-in terraform. Offline, no account, no token.
#   deploy/wfp/tests/sites-none-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
UPSH="$HERE/../up.sh"
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/sites-none-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/w/gen" "$T/w/terraform/site" "$T/bin" "$T/app"
cp "$UPSH" "$T/w/up.sh"
cat > "$T/w/lib.sh" <<'LIB'
WFP=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$WFP; APP=$WFP/../app; GEN=$WFP/gen; NAMESPACE=wp-test; OUTBOUND=wp-wfp-outbound; PURGE_BUDGET_SCRIPT=pf-purge-budget; WFP_PROBE=${WFP_PROBE:-wp-probe}
need_account() { :; }; need_phase_b() { :; }; saas_inputs() { :; }; saas_summary() { :; }
valid_site() { [[ "$1" =~ ^[a-z0-9]+$ ]]; }
obs_refuse_full() { :; }; fault_inject_var() { :; }; conformance_var() { :; }; remote_pack_defaults() { :; }
build_lock() { echo "BUILD_LOCK" >> "$WFP/calls"; }
build_dosql() { echo "BUILD_DOSQL" >> "$WFP/calls"; }; log() { echo "== $*"; }; tfr() { case "$2" in output) echo kv1 ;; workspace) (cd "$WFP/terraform/site" && unset TF_WORKSPACE && terraform "${@:2}" >/dev/null) ;; esac; }; tfr_init() { :; }  # #2085: init goes through tfr_init
saas_zone_check() { echo "ZONE_CHECK" >> "$WFP/calls"; } # #1904: the real one is tested in saas-belongs-test.py
report_logpush_jobs() { echo "LOGPUSH_CHECK" >> "$WFP/calls"; }
shared_apply() { echo "SHARED_APPLY" >> "$WFP/calls"; }
subdomain() { echo sub; }; render_outbound() { :; }; wrangler_deploy() { :; }
purge_budget_present() { echo yes; }; render_purge_budget() { :; }; api_code() { echo 200; }
render_dispatcher() { :; }; render_cacheprobe() { :; }; bindings_args() { for a in "$@"; do echo "$a"; done; }
site_host() { echo "wp-$1.$2.workers.dev"; }
staged_cache_check() { echo "CACHE_CHECK" >> "$WFP/calls"; [ "${CACHE_RC:-0}" = 0 ] || return "$CACHE_RC"; }
LIB
printf 'engine_build_check() { :; }\n' > "$T/app/engine.sh"
printf '#!/bin/sh\necho "site $*" >> "$(dirname "$0")/calls"\n' > "$T/w/site.sh"
printf 'import sys\nopen(__import__("os").path.join(__import__("os").path.dirname(__file__), "calls"), "a").write("bindings %%s\\n" %% sys.argv[1:])\n' > "$T/w/bindings.py"
# #1959: a stand-in terraform that fails `workspace select` in a directory with no .terraform, as the real one does ("Required plugins are not installed")
cat > "$T/bin/terraform" <<TF
#!/bin/sh
echo "terraform \$*" >> "$T/w/calls"
if [ "\$1 \$2" = "workspace select" ] && [ ! -d .terraform ]; then echo "Error: Required plugins are not installed (this directory was never initialized)" >&2; exit 1; fi
# as terraform does: no select while TF_WORKSPACE is set (#5159)
if [ "\$1 \$2" = "workspace select" ] && [ -n "\${TF_WORKSPACE:-}" ]; then echo "Error: The selected workspace is currently overridden" >&2; exit 1; fi
exit 0
TF
chmod +x "$T/w/site.sh" "$T/bin/terraform" "$T/w/up.sh"
run() { # run <VAR=value...>: output and calls
  rm -f "$T/w/calls"
  # terraform/site is initialized only on a clone that made a site before; SITES=none runs on a fresh one (#1959)
  case " $* " in *" SITES=none "*) rm -rf "$T/w/terraform/site/.terraform" ;; *) mkdir -p "$T/w/terraform/site/.terraform" ;; esac
  OUT=$(env -i PATH="$T/bin:$PATH" HOME="${HOME:-/tmp}" TMPDIR="${TMPDIR:-/tmp}" CLOUDFLARE_API_TOKEN=test BUILD=0 CHECK=0 CACHE_PROBE=0 "$@" bash "$T/w/up.sh" 2>&1); RC=$?
  CALLS=$(cat "$T/w/calls" 2>/dev/null || true)
}
run
ok "default: exit 0 (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
ok "default: site.sh up one, then two" "$([ "$(printf '%s\n' "$CALLS" | grep '^site ')" = "$(printf 'site up one\nsite up two')" ] && echo 1 || echo 0)"
ok "default: terraform workspace select default still runs with sites (#1959)" "$(printf '%s\n' "$CALLS" | grep -q '^terraform workspace select default$' && echo 1 || echo 0)"
ok "default: the staged OPcache is checked before the shared apply (#5225)" "$([ "$(printf '%s\n' "$CALLS" | grep -E '^(CACHE_CHECK|SHARED_APPLY)$')" = "$(printf 'CACHE_CHECK\nSHARED_APPLY')" ] && echo 1 || echo 0)"
run TF_WORKSPACE=one
ok "a TF_WORKSPACE in the environment does not stop up.sh at the bindings audit (#5159) (rc $RC)" "$([ "$RC" = 0 ] && printf '%s\n' "$CALLS" | grep -q '^bindings' && echo 1 || echo 0)"
run CACHE_RC=2
ok "a staged OPcache that is not usable: exit 2, no shared apply, no site (rc $RC)" "$([ "$RC" = 2 ] && ! printf '%s\n' "$CALLS" | grep -qE '^(SHARED_APPLY|site )' && grep -q 'REFUSED before any change' <<<"$OUT" && echo 1 || echo 0)"
run SITES=none CACHE_RC=2
ok "SITES=none: the staged OPcache is not checked, no site uploads it (rc $RC)" "$([ "$RC" = 0 ] && ! printf '%s\n' "$CALLS" | grep -q '^CACHE_CHECK' && echo 1 || echo 0)"
run SITES=
ok "SITES empty: the old default, one two" "$([ "$(printf '%s\n' "$CALLS" | grep -c '^site up')" = 2 ] && echo 1 || echo 0)"
run SITES=none
ok "SITES=none: exit 0 (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
ok "SITES=none: Logpush is checked before the shared apply" "$([ "$(printf '%s\n' "$CALLS" | grep -E '^(LOGPUSH_CHECK|SHARED_APPLY)$')" = "$(printf 'LOGPUSH_CHECK\nSHARED_APPLY')" ] && echo 1 || echo 0)"
ok "SITES=none: the shared pieces are made" "$(printf '%s\n' "$CALLS" | grep -q SHARED_APPLY && echo 1 || echo 0)"
ok "SITES=none: the SaaS zone check still runs, and before the shared pieces are made (#1904)" "$([ "$(printf '%s\n' "$CALLS" | grep -nE '^(ZONE_CHECK|SHARED_APPLY)$' | tr '\n' ' ' | sed 's/[0-9]*://g')" = 'ZONE_CHECK SHARED_APPLY ' ] && echo 1 || echo 0)"
ok "SITES=none, terraform/site never initialized: no terraform workspace select runs (#1959)" "$(printf '%s\n' "$CALLS" | grep -q 'terraform workspace select' && echo 0 || echo 1)"
ok "SITES=none: no build lock and no build (#5157)" "$(printf '%s\n' "$CALLS" | grep -qE '^BUILD_(LOCK|DOSQL)$' && echo 0 || echo 1)"
ok "SITES=none: no site.sh call" "$(printf '%s\n' "$CALLS" | grep -q '^site ' && echo 0 || echo 1)"
ok "SITES=none: bindings.py is not run with no site (it prints usage and exits 1)" "$(printf '%s\n' "$CALLS" | grep -q '^bindings' && echo 0 || echo 1)"
ok "SITES=none: no site named none" "$(printf '%s\n' "$OUT" | grep -q 'wp-none' && echo 0 || echo 1)"
run BUILD=1 SITES=pf9x
ok "a run with sites takes the build lock before the build (#5157)" "$([ "$(printf '%s\n' "$CALLS" | grep -E '^BUILD_(LOCK|DOSQL)$')" = "$(printf 'BUILD_LOCK\nBUILD_DOSQL')" ] && echo 1 || echo 0)"
run SITES=pf9x
ok "SITES=pf9x: that one site only" "$([ "$(printf '%s\n' "$CALLS" | grep '^site ')" = "site up pf9x" ] && echo 1 || echo 0)"
run SITES=none CHECK=1
ok "SITES=none CHECK=1: check.py is skipped with a line saying so (no site to check)" "$([ "$RC" = 0 ] && printf '%s\n' "$OUT" | grep -q 'check.py: skipped' && echo 1 || echo 0)"
# #1950: exercise the production report with accounts and zones on a fake API.
z=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
out=$(env -i PATH="$PATH" HOME="${HOME:-/tmp}" ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa WFP_ZONE_ID="$z" TF_VAR_saas_zone_id="$z" WFP_CUSTOM_DOMAIN=1 bash -ec '
  . "$1"
  api() {
    [ "${CF_RETRY_TRIES:-}" = 1 ] || return 9
    case "$API $*" in
      */accounts/*" GET /logpush/jobs --connect-timeout 3 -m 5")
        printf "HTTP call: account\n" >&3
        printf "%s\n200" "{\"success\":true,\"result\":[{\"destination_conf\":\"fixture-private-destination\"}]}" ;;
      */client/v4" GET /zones/$WFP_ZONE_ID/logpush/jobs --connect-timeout 3 -m 5")
        printf "HTTP call: zone\n" >&3
        printf "%s\n403" "{\"success\":false,\"errors\":[]}" ;;
      *) return 9 ;;
    esac
  }
  report_logpush_jobs
' _ "$HERE/../lib.sh" 3>"$T/logpush-calls" 2>&1); rc=$?
ok "Logpush reports existing jobs and an unreadable zone without blocking deploy" "$([ "$rc" = 0 ] && grep -q 'account lists 1 job' <<<"$out" && grep -q "could not be listed for zone $z" <<<"$out" && echo 1 || echo 0)"
ok "Logpush checks the shared zone only once and omits the job destination" "$([ "$(cat "$T/logpush-calls")" = "$(printf 'HTTP call: account\nHTTP call: zone')" ] && ! grep -q 'fixture-private-destination' <<<"$out" && echo 1 || echo 0)"
echo "$fails failing case(s)"
[ "$fails" = 0 ]
