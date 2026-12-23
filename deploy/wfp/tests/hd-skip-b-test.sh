#!/usr/bin/env bash
# #1590: site remove on a b-dosql site must not need Hyperdrive Read (the documented deploy token has none).
# A stub api() answers the Hyperdrive list with the status in LIST_CODE. A skip happens ONLY for a site whose
# workspace is known b-dosql (SITE_B_KNOWN=1) AND a 403; kind a, an unknown kind (no workspace), a 5xx and a
# readable list all still read and fail closed.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
WFP="$ROOT/deploy/wfp" # kind-a.sh sources ../lib/grants-guard.sh by $WFP, as under lib.sh
# shellcheck source=../kind-a.sh
. "$WFP/kind-a.sh"
LIST_CODE=403; WRITES=0
api() {
  if [ "$1" = DELETE ]; then WRITES=$((WRITES+1)); printf '{"success":true}\n200'; return 0; fi
  if [ "$LIST_CODE" = 200 ]; then printf '{"success":true,"result":[],"result_info":{"total_pages":1}}\n200'; else printf '{}\n%s' "$LIST_CODE"; fi
}
api_code() { api "$@" | tail -1; }
unset SITE_B_KNOWN
hd_delete shop >/dev/null 2>&1; rc=$?
ok "kind unknown or a, 403: hd_delete FAILS closed (rc $rc)" "$([ "$rc" != 0 ] && echo 1 || echo 0)"
SITE_B_KNOWN=1
out=$(hd_delete shop 2>&1); rc=$?
ok "b-dosql known, 403: hd_delete passes and says it did not read (rc $rc)" "$([ "$rc" = 0 ] && grep -q 'not read' <<<"$out" && echo 1 || echo 0)"
ok "b-dosql known, 403: no write was sent" "$([ "$WRITES" = 0 ] && echo 1 || echo 0)"
LIST_CODE=500
hd_delete shop >/dev/null 2>&1; rc=$?
ok "b-dosql known, 500: still FAILS closed (rc $rc)" "$([ "$rc" != 0 ] && echo 1 || echo 0)"
LIST_CODE=200
out=$(hd_delete shop 2>&1); rc=$?
ok "b-dosql known, list readable: it is read (rc $rc)" "$([ "$rc" = 0 ] && grep -q ': none' <<<"$out" && echo 1 || echo 0)"
hd_skip_b; rc=$?
ok "readable list is never skipped (rc $rc)" "$([ "$rc" != 0 ] && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "hd-skip-b: all checks pass" || echo "hd-skip-b: $fails failing check(s)"
exit $((fails > 0))
