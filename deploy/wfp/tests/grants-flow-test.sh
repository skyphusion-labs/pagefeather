#!/usr/bin/env bash
# #1545: kind_a_grants_check fails CLOSED, and site.sh / site wire it in the right order. Offline: a stub curl
# answers from $STUB_CODE / $STUB_BODY and counts its calls. Security surface: the refusal paths must go red.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
WFP=$(cd "$HERE/.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
# shellcheck source=../kind-a.sh
. "$WFP/kind-a.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export GRANTS_RETRY_S=0 MYSQL_DATABASE=pfa_bw1129s CALLS="$T/calls"
curl() { # the stub: writes STUB_BODY to the -o file, prints STUB_CODE, never prints the token from stdin
  local o="" h="" a; while [ $# -gt 0 ]; do case "$1" in -o) o=$2; shift ;; -D) h=$2; shift ;; esac; shift; done
  cat >/dev/null; echo x >> "$CALLS"
  [ -z "$h" ] || printf 'HTTP/2 %s\r\nx-wfp-error: %s\r\n\r\n' "$STUB_CODE" "${STUB_ERR:-}" > "$h"
  printf '%s' "$STUB_BODY" > "$o"; printf '%s' "$STUB_CODE"
}
GOOD='{"grants":["GRANT USAGE ON *.* TO `u`@`%`","GRANT ALL PRIVILEGES ON `pfa_bw1129s`.* TO `u`@`%`"],"database":"pfa_bw1129s"}'
WIDE='{"grants":["GRANT USAGE ON *.* TO `u`@`%`","GRANT ALL PRIVILEGES ON `pfa_bw1129s`.* TO `u`@`%`","GRANT SELECT ON `pfa_bw1129x`.* TO `u`@`%`"],"database":"pfa_bw1129s"}'
chk() { : > "$CALLS"; STUB_CODE=$1 STUB_BODY=$2 kind_a_grants_check https://x.example tok >/dev/null 2>&1; echo $?; }
ok "200 and a clean answer passes" "$([ "$(chk 200 "$GOOD")" = 0 ] && echo 1 || echo 0)"
ok "200 and a second schema is refused" "$([ "$(chk 200 "$WIDE")" = 1 ] && echo 1 || echo 0)"
ok "409 (the #1478 refusal) is refused, one try" "$([ "$(chk 409 "bulk MySQL import")" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 1 ] && echo 1 || echo 0)"
ok "404 is refused, one try" "$([ "$(chk 404 "")" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 1 ] && echo 1 || echo 0)"
ok "403 is refused, one try" "$([ "$(chk 403 forbidden)" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 1 ] && echo 1 || echo 0)"
ok "200 with a body that is not JSON is refused" "$([ "$(chk 200 "<html>")" = 1 ] && echo 1 || echo 0)"
ok "a timeout (000) is retried 3 times, then refused" "$([ "$(chk 000 "")" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 3 ] && echo 1 || echo 0)"
ok "a 502 is retried 3 times, then refused" "$([ "$(chk 502 "")" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 3 ] && echo 1 || echo 0)"

# D2 diagnostic: a non-200 logs the status, the x-wfp-error header and the body head (printable, 200 bytes), and never the token.
# shellcheck disable=SC2069  # stderr only is the point
diag() { STUB_CODE=$1 STUB_BODY=$2 STUB_ERR=${3:-} kind_a_grants_check https://x.example SECRETTOKEN123 2>&1 >/dev/null; }
d=$(diag 404 "No site at this address." no-site)
ok "diagnostic: logs the HTTP status" "$(printf '%s' "$d" | grep -q 'answered HTTP 404' && echo 1 || echo 0)"
ok "diagnostic: logs the x-wfp-error header" "$(printf '%s' "$d" | grep -q 'x-wfp-error: no-site' && echo 1 || echo 0)"
ok "diagnostic: logs the body head" "$(printf '%s' "$d" | grep -q 'body: No site at this address' && echo 1 || echo 0)"
ok "diagnostic: never logs the token" "$(printf '%s' "$d" | grep -q SECRETTOKEN123 && echo 0 || echo 1)"
big=$(printf 'A%.0s' $(seq 1 300))
d=$(diag 404 "$(printf 'x\001y\033z')$big")
ok "diagnostic: control bytes are stripped, body capped at 200" "$([ "$(printf '%s' "$d" | grep 'body:' | sed 's/.*body: //' | wc -c | tr -d ' ')" -le 202 ] && ! printf '%s' "$d" | grep -q "$(printf '\033')" && echo 1 || echo 0)"
d=$(diag 200 "$GOOD"); ok "diagnostic: silent on a 200" "$([ -z "$d" ] && echo 1 || echo 0)"
GRANTS_READ_FAILED=9; chk 404 "" >/dev/null; : > "$CALLS"
STUB_CODE=404 STUB_BODY="" kind_a_grants_check https://x.example tok >/dev/null 2>&1; ok "a non-200 sets GRANTS_READ_FAILED=1" "$([ "$GRANTS_READ_FAILED" = 1 ] && echo 1 || echo 0)"
STUB_CODE=200 STUB_BODY="$WIDE" kind_a_grants_check https://x.example tok >/dev/null 2>&1; ok "a reach-beyond 200 leaves GRANTS_READ_FAILED=0" "$([ "$GRANTS_READ_FAILED" = 0 ] && echo 1 || echo 0)"
ok "site.sh: could-not-read exits 43; site removes and says what failed" "$(grep -q 'exit 43' "$WFP/site.sh" && grep -q 'could not read the grants' "$WFP/site" && echo 1 || echo 0)"

# Wiring: the check runs after wait_site and BEFORE the install; a refusal exits 42; add then removes and exits 2.
SH="$WFP/site.sh"
w=$(grep -n '^  wait_site "\$ORIGIN"' "$SH" | head -1 | cut -d: -f1)
g=$(grep -n 'kind_a_grants_check "\$ORIGIN"' "$SH" | head -1 | cut -d: -f1)
i=$(grep -n 'install_wordpress "\$ORIGIN"' "$SH" | head -1 | cut -d: -f1)
ok "site.sh: wait_site, then the grants check, then the install" "$([ -n "$w" ] && [ -n "$g" ] && [ -n "$i" ] && [ "$w" -lt "$g" ] && [ "$g" -lt "$i" ] && echo 1 || echo 0)"
ok "site.sh: a refusal exits 42" "$(grep -c 'REFUSED (the grants guard, #1545); nothing was installed" >&2; exit 42' "$SH" | grep -qx 1 && echo 1 || echo 0)"
ok "site add: exit 42 runs the remove, then exits 2" "$(grep -F -c '"$WFP/site" remove "$s"' "$WFP/site" | grep -qx 1 && grep -F -c '[ "$rc" = 42 ]' "$WFP/site" | grep -qx 1 && echo 1 || echo 0)"
ok "sqlImportRefusal: grants=1 is the ONLY /_sqlimport variant exempt from the 409 (behavioural)" "$(node "$HERE/sqlimport-grants-exempt-test.mjs" >/dev/null 2>&1 && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "grants-flow-test: all ok" || { echo "grants-flow-test: $fails failed"; exit 1; }
