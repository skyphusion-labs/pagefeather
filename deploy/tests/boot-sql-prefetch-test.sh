#!/usr/bin/env bash
# bq1211 (#2246, TM-BQ1211 P10): BOOT_SQL_PREFETCH, the boot statement prefetch's deploy gate (deploy/boot-sql-prefetch.sh).
# on needs variant a and THROWAWAY=1; anything but on, off or unset is refused (value never printed). off and unset render
# nothing. deploy/deploy.sh refuses before any step. render_conf renders the line for deploy.sh only: the WfP emitter
# (RENDER_WFP=1) never renders it, and the one-click lint does not allow it. Never recorded: a deploy without it renders nothing.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/boot-sql-prefetch-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
# shellcheck source=SCRIPTDIR/lib.sh
. "$ROOT/deploy/tests/lib.sh"
FENCE="$T/fence"; fence_dir "$FENCE"
chk() { local v=$1; shift; env -i PATH="$PATH" ROOT="$ROOT" "$@" bash -c ". '$ROOT/deploy/boot-sql-prefetch.sh' && boot_sql_prefetch_check '$v' pq9x" 2> "$T/chk.err"; }
line() { env -i PATH="$PATH" ROOT="$ROOT" "$@" bash -c ". '$ROOT/deploy/boot-sql-prefetch.sh' && boot_sql_prefetch_line"; }

echo "1. the one rule (deploy/boot-sql-prefetch.sh)"
chk a; ok "unset: allowed, renders nothing" "$([ $? = 0 ] && [ -z "$(line)" ] && echo 1 || echo 0)"
chk a BOOT_SQL_PREFETCH=on THROWAWAY=1; ok "on with THROWAWAY=1, variant a: allowed" "$([ $? = 0 ] && echo 1 || echo 0)"
ok "  and it renders BOOT_SQL_PREFETCH = \"on\"" "$([ "$(line BOOT_SQL_PREFETCH=on THROWAWAY=1)" = 'BOOT_SQL_PREFETCH = "on"' ] && echo 1 || echo 0)"
chk a BOOT_SQL_PREFETCH=on; ok "no THROWAWAY: refused (rc 2), named" "$([ $? = 2 ] && grep -q 'BOOT_SQL_PREFETCH=on needs THROWAWAY=1' "$T/chk.err" && echo 1 || echo 0)"
chk a BOOT_SQL_PREFETCH=on THROWAWAY=0; ok "THROWAWAY=0: refused" "$([ $? = 2 ] && echo 1 || echo 0)"
chk a BOOT_SQL_PREFETCH=on THROWAWAY=true; ok "THROWAWAY=true: refused (exactly 1)" "$([ $? = 2 ] && echo 1 || echo 0)"
for v in b-dosql b-do c1 ''; do chk "$v" BOOT_SQL_PREFETCH=on THROWAWAY=1; ok "variant '$v': refused (the MySQL path is approach A)" "$([ $? = 2 ] && grep -q 'is for variant a' "$T/chk.err" && echo 1 || echo 0)"; done
chk b-dosql BOOT_SQL_PREFETCH=off; ok "off is allowed on any variant (it is the default)" "$([ $? = 0 ] && echo 1 || echo 0)"
ok "off renders nothing" "$([ -z "$(line BOOT_SQL_PREFETCH=off THROWAWAY=1)" ] && echo 1 || echo 0)"
for bad in 1 yes ON On true 0 ' on' 'on ' SECRETVALUE; do chk a BOOT_SQL_PREFETCH="$bad" THROWAWAY=1; ok "BOOT_SQL_PREFETCH='$bad': refused" "$([ $? = 2 ] && grep -q 'must be on, off or unset' "$T/chk.err" && echo 1 || echo 0)"; done
chk a BOOT_SQL_PREFETCH=SECRETVALUE THROWAWAY=1; ok "a bad value is never printed" "$([ $? = 2 ] && ! grep -q SECRETVALUE "$T/chk.err" && echo 1 || echo 0)"

for live in woocap ggc; do
  BOOT_SQL_PREFETCH=on THROWAWAY=1 bash -c ". '$ROOT/deploy/boot-sql-prefetch.sh' && boot_sql_prefetch_check a '$live'" 2>"$T/chk.err"
  ok "live marker for $live refuses prefetch" "$([ $? = 2 ] && grep -q 'live site' "$T/chk.err" && echo 1 || echo 0)"
done

echo "2. deploy/deploy.sh refuses before any step"
refuse "BOOT_SQL_PREFETCH=on needs THROWAWAY=1" VARIANT=a BOOT_SQL_PREFETCH=on
refuse "BOOT_SQL_PREFETCH must be on, off or unset" VARIANT=a BOOT_SQL_PREFETCH=1 THROWAWAY=1
refuse "BOOT_SQL_PREFETCH=on is for variant a" VARIANT=b-dosql BOOT_SQL_PREFETCH=on THROWAWAY=1
ok "deploy.sh sources the rule and checks it" "$(grep -q 'boot_sql_prefetch_check "\$VARIANT" "\${NAME:-}" || exit 2' "$ROOT/deploy/deploy.sh" && echo 1 || echo 0)"

echo "3. render_conf: deploy.sh renders the line for on only; off and unset render nothing; the WfP emitter never renders it"
APP="$ROOT/runtime"
COMPAT=$(sed -n 's/^compatibility_date = "\(.*\)"/\1/p' "$APP/wrangler.toml" | head -1)
render() { # render <out> [VAR=value ...]: render_conf for site pq9x, variant a
  local dst=$1; shift
  # shellcheck disable=SC2016
  env -i PATH="$PATH" HOME="$T" ROOT="$ROOT" APP="$APP" COMPAT="$COMPAT" NAME=pq9x VARIANT=a LOCATION=wnam \
    SITE_ORIGIN=https://pq9x.example.workers.dev BUCKET=MEDIA_BUCKET AI=0 PLACEMENT=aws:us-west-2 OBSERVABILITY=full "$@" bash -c '
      set -e
      . "$ROOT/deploy/a-settings.sh"; . "$ROOT/deploy/observability.sh"; . "$ROOT/deploy/render-conf.sh"
      out() { case "$1" in hyperdrive_id) echo HYPERDRIVE_ID ;; oc_kv_id) echo OC_KV_ID ;; *) echo "out: no stub for $1" >&2; return 1 ;; esac; }
      a_settings_check "$VARIANT"
      cd "$APP" && render_conf' > "$dst" 2> "$T/render.err"
}
render "$T/on.toml" BOOT_SQL_PREFETCH=on THROWAWAY=1; rc=$?
ok "on, throwaway: rendered (rc $rc), exactly one BOOT_SQL_PREFETCH line, value on" "$([ $rc = 0 ] && [ "$(grep -c '^BOOT_SQL_PREFETCH' "$T/on.toml")" = 1 ] && grep -qx 'BOOT_SQL_PREFETCH = "on"' "$T/on.toml" && echo 1 || echo 0)"
render "$T/none.toml" THROWAWAY=1; rc=$?
ok "unset: rendered (rc $rc), no BOOT_SQL_PREFETCH line (the next deploy without it is off)" "$([ $rc = 0 ] && ! grep -q BOOT_SQL_PREFETCH "$T/none.toml" && echo 1 || echo 0)"
render "$T/off.toml" BOOT_SQL_PREFETCH=off THROWAWAY=1; rc=$?
ok "off: rendered (rc $rc), no BOOT_SQL_PREFETCH line" "$([ $rc = 0 ] && ! grep -q BOOT_SQL_PREFETCH "$T/off.toml" && echo 1 || echo 0)"
render "$T/bad.toml" BOOT_SQL_PREFETCH=on; rc=$?
ok "on without THROWAWAY: render_conf itself refuses (rc $rc), no line" "$([ $rc = 2 ] && ! grep -q BOOT_SQL_PREFETCH "$T/bad.toml" && echo 1 || echo 0)"
render "$T/live.toml" NAME=ggc BOOT_SQL_PREFETCH=on THROWAWAY=1; rc=$?
ok "a live marker blocks the renderer" "$([ $rc = 2 ] && grep -q 'live site' "$T/render.err" && ! grep -q BOOT_SQL_PREFETCH "$T/live.toml" && echo 1 || echo 0)"
render "$T/junk.toml" BOOT_SQL_PREFETCH=1 THROWAWAY=1; rc=$?
ok "a bad value: render_conf itself refuses (rc $rc), no line" "$([ $rc = 2 ] && ! grep -q BOOT_SQL_PREFETCH "$T/junk.toml" && echo 1 || echo 0)"
render "$T/wfp.toml" BOOT_SQL_PREFETCH=on THROWAWAY=1 RENDER_WFP=1 RENDER_SCRIPT=site-pq9x; rc=$?
ok "the WfP emitter (RENDER_WFP=1) with BOOT_SQL_PREFETCH=on: refused (rc $rc), no line" "$([ $rc = 2 ] && ! grep -q BOOT_SQL_PREFETCH "$T/wfp.toml" && grep -q 'never a WfP site' "$T/render.err" && echo 1 || echo 0)"
render "$T/wfp0.toml" RENDER_WFP=1 RENDER_SCRIPT=site-pq9x; rc=$?
ok "the WfP emitter with the var unset: rendered (rc $rc), no BOOT_SQL_PREFETCH line" "$([ $rc = 0 ] && ! grep -q BOOT_SQL_PREFETCH "$T/wfp0.toml" && echo 1 || echo 0)"
ok "deploy/wfp has no path to the var" "$(! grep -rqE 'BOOT_SQL_PREFETCH|boot-sql-prefetch|boot_sql_prefetch' "$ROOT/deploy/wfp/lib.sh" "$ROOT/deploy/wfp/site_settings.py" "$ROOT/deploy/wfp/up.sh" "$ROOT/deploy/wfp/site.sh" && echo 1 || echo 0)"
ok "the one-click and reference lint does not allow the var (ALLOWED_VARS)" "$(! grep -q BOOT_SQL_PREFETCH "$ROOT/deploy/provision/wrangler-toml.mjs" && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "boot-sql-prefetch-test: all ok" || { echo "boot-sql-prefetch-test: $fails FAIL"; exit 1; }
