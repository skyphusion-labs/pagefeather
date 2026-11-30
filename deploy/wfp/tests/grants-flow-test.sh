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
  local o="" a; while [ $# -gt 0 ]; do case "$1" in -o) o=$2; shift ;; esac; shift; done
  cat >/dev/null; echo x >> "$CALLS"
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

# Wiring: the check runs after wait_site and BEFORE the install; a refusal exits 42; add then removes and exits 2.
SH="$WFP/site.sh"
w=$(grep -n '^  wait_site "\$ORIGIN"' "$SH" | head -1 | cut -d: -f1)
g=$(grep -n 'kind_a_grants_check "\$ORIGIN"' "$SH" | head -1 | cut -d: -f1)
i=$(grep -n 'install_wordpress "\$ORIGIN"' "$SH" | head -1 | cut -d: -f1)
ok "site.sh: wait_site, then the grants check, then the install" "$([ -n "$w" ] && [ -n "$g" ] && [ -n "$i" ] && [ "$w" -lt "$g" ] && [ "$g" -lt "$i" ] && echo 1 || echo 0)"
ok "site.sh: a refusal exits 42" "$(grep -c 'REFUSED (the grants guard, #1545); nothing was installed" >&2; exit 42' "$SH" | grep -qx 1 && echo 1 || echo 0)"
ok "site add: exit 42 runs the remove, then exits 2" "$(grep -F -c '"$WFP/site" remove "$s"' "$WFP/site" | grep -qx 1 && grep -F -c '[ "$rc" = 42 ]' "$WFP/site" | grep -qx 1 && echo 1 || echo 0)"
ok "index.js: grants=1 is the ONLY /_sqlimport variant exempt from the 409" "$(grep -F -c "env.DB_IN_DO !== 'on' && !(req.method === 'GET' && url.searchParams.get('grants') === '1')" "$WFP/../../spikes/b2-wordpress/index.js" | grep -qx 1 && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "grants-flow-test: all ok" || { echo "grants-flow-test: $fails failed"; exit 1; }
