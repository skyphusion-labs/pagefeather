#!/bin/bash
# #1521: OPERATOR_DATA_ROUTES is on, off or unset; anything else is refused before any step; it renders and is recorded.
#   deploy/tests/operator-data-routes-test.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
chk() { env -i PATH="$PATH" "$@" bash -c '. "'"$ROOT"'/deploy/lib/operator-data-routes.sh"; operator_data_routes_check'; }
vars() { env -i PATH="$PATH" "$@" bash -c '. "'"$ROOT"'/deploy/lib/operator-data-routes.sh"; operator_data_routes_vars'; }
chk; rc=$?; ok "unset passes (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"
chk OPERATOR_DATA_ROUTES=on; rc=$?; ok "on passes (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"
chk OPERATOR_DATA_ROUTES=off; rc=$?; ok "off passes (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"
for v in OFF Off no 0 false yes; do
  err=$(chk OPERATOR_DATA_ROUTES=$v 2>&1 >/dev/null); rc=$?
  ok "$v is refused and names the setting (rc $rc)" "$([ $rc = 2 ] && grep -q 'OPERATOR_DATA_ROUTES must be on, off or unset' <<<"$err" && echo 1 || echo 0)"
done
ok "unset renders nothing" "$([ -z "$(vars)" ] && echo 1 || echo 0)"
ok "off renders the var" "$([ "$(vars OPERATOR_DATA_ROUTES=off)" = 'OPERATOR_DATA_ROUTES = "off"' ] && echo 1 || echo 0)"
ok "on renders the var" "$([ "$(vars OPERATOR_DATA_ROUTES=on)" = 'OPERATOR_DATA_ROUTES = "on"' ] && echo 1 || echo 0)"
# shellcheck source=../lib/recorded-inputs.sh
. "$ROOT/deploy/lib/recorded-inputs.sh"
ok "RECORDED_INPUTS contains OPERATOR_DATA_ROUTES" "$(grep -qw OPERATOR_DATA_ROUTES <<<"$RECORDED_INPUTS" && echo 1 || echo 0)"
ok "deploy.sh checks before any later step" "$(grep -q 'operator_data_routes_check || exit 2' "$ROOT/deploy/deploy.sh" && echo 1 || echo 0)"
ok "render-conf.sh writes the var" "$(grep -q 'operator_data_routes_vars' "$ROOT/deploy/render-conf.sh" && echo 1 || echo 0)"
# D1 (ernst): the var is only ever on or off, never a raw value from the operator's shell.
raw=$(vars 'OPERATOR_DATA_ROUTES=x"
[[r2_buckets]]' 2>&1)
ok "an odd value never prints raw (output has no quote, newline or x): fail closed to off" "$([ "$raw" = 'OPERATOR_DATA_ROUTES = "off"' ] && echo 1 || echo 0)"
# D1: deploy/wfp (kind a and b-dosql) does not carry the setting: render_user refuses it before rendering.
WFP="$ROOT/deploy/wfp"
for kind in a b-dosql; do
  wout=$(OPERATOR_DATA_ROUTES=off SITE_KIND=$kind bash -c '. "'"$WFP"'/lib.sh" >/dev/null 2>&1; render_user one https://wp-one.example.workers.dev' 2>&1 >/dev/null); wrc=$?
  ok "deploy/wfp $kind render_user refuses OPERATOR_DATA_ROUTES (rc $wrc)" "$([ $wrc = 2 ] && grep -q 'OPERATOR_DATA_ROUTES is not supported on deploy/wfp' <<<"$wout" && echo 1 || echo 0)"
done
[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
echo "all passed"
