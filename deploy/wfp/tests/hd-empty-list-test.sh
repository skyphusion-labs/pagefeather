#!/usr/bin/env bash
# #1939: an account with no Hyperdrive configs answers the list with total_pages 0 (measured live 2026-12-08):
#   {"success":true,"result":[],"result_info":{"total_pages":0}}
# hd_configs takes that ONLY on page 1 with result == []; every other unread page still fails closed (#1323).
# Offline: api() is stubbed. The last site removed (kind a and b-dosql) must finish.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
WFP="$ROOT/deploy/wfp" # kind-a.sh sources ../lib/grants-guard.sh by $WFP, as under lib.sh
# shellcheck source=../kind-a.sh
. "$WFP/kind-a.sh"
BODY1='{"success":true,"result":[],"result_info":{"total_pages":0}}'; BODY2=$BODY1; CODE=200
api() {
  if [ "$1" = DELETE ]; then printf '{"success":true}\n200'; return 0; fi
  case "$2" in *page=2*) printf '%s\n%s' "$BODY2" "$CODE" ;; *) printf '%s\n%s' "$BODY1" "$CODE" ;; esac
}
api_code() { api "$@" | tail -1; }
unset SITE_B_KNOWN
out=$(hd_configs 2>&1); rc=$?
ok "an empty account (total_pages 0, result []): hd_configs prints nothing, exit 0 (rc $rc)" "$([ "$rc" = 0 ] && [ -z "$out" ] && echo 1 || echo 0)"
out=$(hd_delete shop 2>&1); rc=$?
ok "kind a: the last site's hd_delete finishes (rc $rc)" "$([ "$rc" = 0 ] && grep -q 'none' <<<"$out" && echo 1 || echo 0)"
SITE_B_KNOWN=1; out=$(hd_delete shop 2>&1); rc=$?
ok "b-dosql known: hd_delete finishes (rc $rc)" "$([ "$rc" = 0 ] && echo 1 || echo 0)"
unset SITE_B_KNOWN
BODY1='{"success":true,"result":[{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","name":"x"}],"result_info":{"total_pages":0}}'
hd_configs >/dev/null 2>&1; rc=$?
ok "total_pages 0 with a non-empty result: fails closed (rc $rc)" "$([ "$rc" != 0 ] && echo 1 || echo 0)"
BODY1='{"success":true,"result":[{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","name":"x"}],"result_info":{"total_pages":2}}'
BODY2='{"success":true,"result":[],"result_info":{"total_pages":0}}'
hd_configs >/dev/null 2>&1; rc=$?
ok "total_pages 0 on page 2: fails closed (rc $rc)" "$([ "$rc" != 0 ] && echo 1 || echo 0)"
BODY1='{"success":true,"result":[],"result_info":{}}'
hd_configs >/dev/null 2>&1; rc=$?
ok "result_info with no total_pages on an empty page 1 still reads as one page, exit 0 (as before) (rc $rc)" "$([ "$rc" = 0 ] && echo 1 || echo 0)"
BODY1='{"success":false,"result":[],"result_info":{"total_pages":0}}'
hd_configs >/dev/null 2>&1; rc=$?
ok "success false with total_pages 0: fails closed (rc $rc)" "$([ "$rc" != 0 ] && echo 1 || echo 0)"
BODY1='{"success":true,"result":[],"result_info":{"total_pages":0}}'; CODE=500
hd_configs >/dev/null 2>&1; rc=$?
ok "HTTP 500: fails closed (rc $rc)" "$([ "$rc" != 0 ] && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "hd-empty-list-test: all ok" || { echo "hd-empty-list-test: $fails failed"; exit 1; }
