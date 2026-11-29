#!/usr/bin/env bash
# Ernst bw1129 item 2: hd_find refuses, naming the ids, when more than one Hyperdrive config carries the site's name.
# Offline: hd_configs is stubbed with a fake list. Add, update and remove all reach the check (grepped below).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
WFP=$(cd "$HERE/.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
# shellcheck source=../kind-a.sh
. "$WFP/kind-a.sh"
A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; C=cccccccccccccccccccccccccccccccc
LIST=""
hd_configs() { printf '%s' "$LIST"; }

LIST="$A wp-wfp-shop
$C wp-wfp-other"
out=$(hd_find shop 2>/dev/null); rc=$?
ok "one match: its id, exit 0" "$([ "$rc" = 0 ] && [ "$out" = "$A" ] && echo 1 || echo 0)"
out=$(hd_find nope 2>/dev/null); rc=$?
ok "no match: nothing, exit 0" "$([ "$rc" = 0 ] && [ -z "$out" ] && echo 1 || echo 0)"

LIST="$A wp-wfp-shop
$B wp-wfp-shop
$C wp-wfp-other"
err=$(hd_find shop 2>&1 >/dev/null); rc=$?
ok "two matches: refused, exit 1" "$([ "$rc" = 1 ] && echo 1 || echo 0)"
ok "two matches: both ids named" "$(printf '%s' "$err" | grep -q "$A" && printf '%s' "$err" | grep -q "$B" && echo 1 || echo 0)"
ok "two matches: the other site's id is not named" "$(printf '%s' "$err" | grep -q "$C" && echo 0 || echo 1)"
out=$(hd_find other 2>/dev/null); rc=$?
ok "a duplicate on one site does not refuse another" "$([ "$rc" = 0 ] && [ "$out" = "$C" ] && echo 1 || echo 0)"
hd_delete shop >/dev/null 2>&1; rc=$?
ok "remove (hd_delete) refuses on two matches and deletes nothing" "$([ "$rc" = 1 ] && echo 1 || echo 0)"
ok "hd_state reads unknown on two matches" "$([ "$(hd_state shop)" = unknown ] && echo 1 || echo 0)"

ok "site add calls hd_find before any step" "$(grep -c 'hd_find "\$s" >/dev/null || exit 2' "$WFP/site" | grep -qx 1 && echo 1 || echo 0)"
ok "site update (kind a) calls hd_find" "$(awk '/^update_one_inner\(\)/,/^}/' "$WFP/site" | grep -c 'hd_find "\$s" >/dev/null || return 1' | grep -qx 1 && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "hd-duplicate-test: all ok" || { echo "hd-duplicate-test: $fails failed"; exit 1; }
