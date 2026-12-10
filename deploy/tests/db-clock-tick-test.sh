#!/usr/bin/env bash
# pq1210 (#2099, TM-PQ1210-2): DB_CLOCK_TICK, the database clock-tick timing mode's deploy gate (deploy/db-clock-tick.sh).
# on needs variant a, THROWAWAY=1 and a named site that is not live (deploy/live-sites/<name>.env or deploy/wfp/live-sites/<name>);
# a nameless run is refused; anything but on, off or unset is refused. deploy/deploy.sh refuses before any step. render_conf
# renders the line for deploy.sh only: the WfP emitter (RENDER_WFP=1) never renders it, and the one-click lint does not allow it.
# Never recorded: a deploy without it renders nothing.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/db-clock-tick-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
# shellcheck source=SCRIPTDIR/lib.sh
. "$ROOT/deploy/tests/lib.sh"
FENCE="$T/fence"; fence_dir "$FENCE"
chk() { local v=$1 n=$2; shift 2; env -i PATH="$PATH" ROOT="$ROOT" "$@" bash -c ". '$ROOT/deploy/db-clock-tick.sh' && db_clock_tick_check '$v' '$n'" 2> "$T/chk.err"; }
line() { env -i PATH="$PATH" ROOT="$ROOT" "$@" bash -c ". '$ROOT/deploy/db-clock-tick.sh' && db_clock_tick_line"; }

echo "1. the one rule (deploy/db-clock-tick.sh)"
chk a pq9x; ok "unset: allowed, renders nothing" "$([ $? = 0 ] && [ -z "$(line)" ] && echo 1 || echo 0)"
chk a pq9x DB_CLOCK_TICK=on THROWAWAY=1; ok "on with THROWAWAY=1 on a named throwaway, variant a: allowed" "$([ $? = 0 ] && echo 1 || echo 0)"
ok "  and it renders DB_CLOCK_TICK = \"on\"" "$([ "$(line DB_CLOCK_TICK=on THROWAWAY=1)" = 'DB_CLOCK_TICK = "on"' ] && echo 1 || echo 0)"
chk a pq9x DB_CLOCK_TICK=on; ok "no THROWAWAY: refused (rc 2), named" "$([ $? = 2 ] && grep -q 'DB_CLOCK_TICK=on needs THROWAWAY=1' "$T/chk.err" && echo 1 || echo 0)"
chk a pq9x DB_CLOCK_TICK=on THROWAWAY=0; ok "THROWAWAY=0: refused" "$([ $? = 2 ] && echo 1 || echo 0)"
chk a '' DB_CLOCK_TICK=on THROWAWAY=1; ok "no site name: refused (cannot be checked)" "$([ $? = 2 ] && grep -q "needs the site's name" "$T/chk.err" && echo 1 || echo 0)"
chk a zarapo DB_CLOCK_TICK=on THROWAWAY=1; ok "a deploy/live-sites/<name>.env site: refused even with THROWAWAY=1" "$([ $? = 2 ] && grep -q 'zarapo is a live site (deploy/live-sites/zarapo.env)' "$T/chk.err" && echo 1 || echo 0)"
chk a ggc DB_CLOCK_TICK=on THROWAWAY=1; ok "a deploy/wfp/live-sites/<name> site (ggc): refused even with THROWAWAY=1" "$([ $? = 2 ] && grep -q 'ggc is a live site (deploy/wfp/live-sites/ggc)' "$T/chk.err" && echo 1 || echo 0)"
chk a ZaRaPo DB_CLOCK_TICK=on THROWAWAY=1; ok "mixed-case standalone live site is refused and names its marker" "$([ $? = 2 ] && grep -Fq 'ZaRaPo is a live site (deploy/live-sites/zarapo.env)' "$T/chk.err" && echo 1 || echo 0)"
chk a GgC DB_CLOCK_TICK=on THROWAWAY=1; ok "mixed-case WfP live site is refused and names its marker" "$([ $? = 2 ] && grep -Fq 'GgC is a live site (deploy/wfp/live-sites/ggc)' "$T/chk.err" && echo 1 || echo 0)"
for v in b-dosql b-do c1 ''; do chk "$v" pq9x DB_CLOCK_TICK=on THROWAWAY=1; ok "variant '$v': refused (the MySQL path is approach A)" "$([ $? = 2 ] && grep -q 'is for variant a' "$T/chk.err" && echo 1 || echo 0)"; done
chk a ggc DB_CLOCK_TICK=off; ok "off is allowed anywhere (it is the default)" "$([ $? = 0 ] && echo 1 || echo 0)"
for bad in 1 yes ON On true 0 ' on' 'on '; do chk a pq9x DB_CLOCK_TICK="$bad" THROWAWAY=1; ok "DB_CLOCK_TICK='$bad': refused" "$([ $? = 2 ] && grep -q 'must be on, off or unset' "$T/chk.err" && echo 1 || echo 0)"; done

echo "2. deploy/deploy.sh refuses before any step"
refuse "DB_CLOCK_TICK=on needs THROWAWAY=1" VARIANT=a DB_CLOCK_TICK=on
refuse "DB_CLOCK_TICK must be on, off or unset" VARIANT=a DB_CLOCK_TICK=1 THROWAWAY=1
refuse "DB_CLOCK_TICK=on is for variant a" VARIANT=b-dosql DB_CLOCK_TICK=on THROWAWAY=1
refuse "ggc-test is a live site" VARIANT=a DB_CLOCK_TICK=on THROWAWAY=1 NAME=ggc-test
refuse "zarapo is a live site" VARIANT=a DB_CLOCK_TICK=on THROWAWAY=1 NAME=zarapo
ok "deploy.sh sources the rule and checks it" "$(grep -q 'db_clock_tick_check "\$VARIANT" "\${NAME:-}" || exit 2' "$ROOT/deploy/deploy.sh" && echo 1 || echo 0)"

echo "3. render_conf: deploy.sh renders the line; a deploy without it renders nothing (so it is never recorded); the WfP emitter never renders it"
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
render "$T/on.toml" DB_CLOCK_TICK=on THROWAWAY=1; rc=$?
ok "on, throwaway: rendered (rc $rc), exactly one DB_CLOCK_TICK line, value on" "$([ $rc = 0 ] && [ "$(grep -c '^DB_CLOCK_TICK' "$T/on.toml")" = 1 ] && grep -qx 'DB_CLOCK_TICK = "on"' "$T/on.toml" && echo 1 || echo 0)"
render "$T/none.toml" THROWAWAY=1; rc=$?
ok "unset: rendered (rc $rc), no DB_CLOCK_TICK line (the next deploy without it is off)" "$([ $rc = 0 ] && ! grep -q DB_CLOCK_TICK "$T/none.toml" && echo 1 || echo 0)"
render "$T/off.toml" DB_CLOCK_TICK=off; rc=$?
ok "off: rendered (rc $rc), the line says off" "$([ $rc = 0 ] && grep -qx 'DB_CLOCK_TICK = "off"' "$T/off.toml" && echo 1 || echo 0)"
render "$T/bad.toml" DB_CLOCK_TICK=on; rc=$?
ok "on without THROWAWAY: render_conf itself refuses (rc $rc), no line" "$([ $rc = 2 ] && ! grep -q DB_CLOCK_TICK "$T/bad.toml" && echo 1 || echo 0)"
render "$T/wfp.toml" DB_CLOCK_TICK=on THROWAWAY=1 RENDER_WFP=1 RENDER_SCRIPT=site-pq9x; rc=$?
ok "the WfP emitter (RENDER_WFP=1) with DB_CLOCK_TICK=on: refused (rc $rc), no line" "$([ $rc = 2 ] && ! grep -q DB_CLOCK_TICK "$T/wfp.toml" && grep -q 'never a WfP site' "$T/render.err" && echo 1 || echo 0)"
render "$T/wfp0.toml" RENDER_WFP=1 RENDER_SCRIPT=site-pq9x; rc=$?
ok "the WfP emitter with the var unset: rendered (rc $rc), no DB_CLOCK_TICK line" "$([ $rc = 0 ] && ! grep -q DB_CLOCK_TICK "$T/wfp0.toml" && echo 1 || echo 0)"
ok "deploy/wfp/lib.sh has no path to the var (it names neither the var nor the rule file)" "$(! grep -rqE 'DB_CLOCK_TICK|db-clock-tick|db_clock_tick' "$ROOT/deploy/wfp/lib.sh" "$ROOT/deploy/wfp/site_settings.py" "$ROOT/deploy/wfp/up.sh" "$ROOT/deploy/wfp/site.sh" && echo 1 || echo 0)"
ok "the one-click and reference lint does not allow the var (ALLOWED_VARS)" "$(! grep -q DB_CLOCK_TICK "$ROOT/deploy/provision/wrangler-toml.mjs" && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "db-clock-tick-test: all ok" || { echo "db-clock-tick-test: $fails FAIL"; exit 1; }
