#!/usr/bin/env bash
# #1793: deploy.sh retries the data-plane apply only for the Hyperdrive origin-connect failure. A name clash (2017) and an
# auth error (10000) stop at once with their message; the connect failure is retried, then given up at the bound.
# Offline: tf is a stub that writes a chosen apply log. The real apply_with_retry and apply_retryable run.
#   bash deploy/tests/apply-retry-test.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/apply-retry-test.XXXXXX"); trap 'rm -rf "${T:?}"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
. "$ROOT/deploy/lib/apply-retry.sh"
CONNECT='Error: failed to create Hyperdrive config: Hyperdrive failed to connect to the origin database (vtgate connection error: no endpoints available)'
CLASH='Error: failed to make request
{ "code": 2017, "message": "A Hyperdrive config with the given name already exists" }'
AUTH='Error: failed to make request
{ "code": 10000, "message": "Authentication error" }'
OTHER='Error: something else broke in the plan'
BOTH='{ "code": 2017, "message": "A Hyperdrive config with the given name already exists" } unable to connect'
# tf: succeed on try $OK_ON (0: never), else write $LOGTEXT and fail. Counts the attempts.
tf() { local n; n=$(cat "$T/n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$T/n"
  if [ "${OK_ON:-0}" -gt 0 ] && [ "$n" -ge "$OK_ON" ]; then echo applied; return 0; fi
  printf '%s\n' "$LOGTEXT"; return 1; }
run() { # run <variant> <ok_on> <log text>: prints "rc attempts"
  : > "$T/n"; rm -f "$T/log"
  ( VARIANT=$1 OK_ON=$2 LOGTEXT=$3 APPLY_TRIES=5 APPLY_RETRY_S=0; export VARIANT OK_ON LOGTEXT
    apply_with_retry "$T" sites/x.tfvars "$T/log" > "$T/out" 2> "$T/err" ); echo "$? $(cat "$T/n")"
}
r=$(run a 0 "$CLASH");   ok "2017 name clash: stops at once, 1 attempt ($r)" "$([ "$r" = "1 1" ] && echo 1 || echo 0)"
ok "2017: the real message is shown, with the hint to delete the old config" "$(grep -q 'already exists' "$T/out" && grep -q 'delete the old one first' "$T/err" && echo 1 || echo 0)"
r=$(run a 0 "$AUTH");    ok "10000 auth error: stops at once, 1 attempt ($r)" "$([ "$r" = "1 1" ] && echo 1 || echo 0)"
ok "10000: the real message is shown, no wait text" "$(grep -q 'Authentication error' "$T/out" && ! grep -q 'not ready yet' "$T/out" && echo 1 || echo 0)"
r=$(run a 0 "$OTHER");   ok "an unknown apply error: stops at once, 1 attempt ($r)" "$([ "$r" = "1 1" ] && echo 1 || echo 0)"
r=$(run a 0 "$BOTH");    ok "a permanent code wins over connect wording: 1 attempt ($r)" "$([ "$r" = "1 1" ] && echo 1 || echo 0)"
r=$(run a 3 "$CONNECT"); ok "the origin-connect failure is retried, then succeeds on try 3 ($r)" "$([ "$r" = "0 3" ] && echo 1 || echo 0)"
ok "the retry says the database is not ready" "$(grep -q 'database not ready yet' "$T/out" && echo 1 || echo 0)"
r=$(run a 0 "$CONNECT"); ok "a connect failure that never clears is bounded: exactly APPLY_TRIES attempts, rc 1 ($r)" "$([ "$r" = "1 5" ] && echo 1 || echo 0)"
r=$(run b-dosql 0 "$CONNECT"); ok "a variant other than a never retries ($r)" "$([ "$r" = "1 1" ] && echo 1 || echo 0)"
r=$(run a 1 "$CONNECT"); ok "success on the first try: rc 0, 1 attempt ($r)" "$([ "$r" = "0 1" ] && echo 1 || echo 0)"
# the instrument: apply_retryable says yes to the connect failure, so the refusals above are real refusals
printf '%s\n' "$CONNECT" > "$T/c.log"; apply_retryable "$T/c.log"; ok "positive control: apply_retryable accepts the connect failure" "$([ $? = 0 ] && echo 1 || echo 0)"
: > "$T/e.log"; apply_retryable "$T/e.log"; ok "an empty log is not retried" "$([ $? != 0 ] && echo 1 || echo 0)"
ok "deploy.sh applies through apply_with_retry (no inline retry loop is left)" "$(grep -q 'apply_with_retry "\$TF"' "$ROOT/deploy/deploy.sh" && ! grep -q 'database not ready yet' "$ROOT/deploy/deploy.sh" && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "apply-retry-test: all ok" || { echo "apply-retry-test: $fails failed"; exit 1; }
