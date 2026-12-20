#!/bin/bash
# #3386: the footprint verdicts and the two site greps that read a part list must not depend on a pipe.
# `printf '%s\n' "$x" | grep -q ...` under pipefail: grep -q stops at the first line that settles it, printf is
# then writing to a closed pipe and dies of SIGPIPE (141), and the pipeline status is 141. footprint_absent
# negates that status, so "a part is still there" read as "every part is absent" (a remove said "nothing to
# remove", or "every part is gone", with parts left). Whether printf writes the whole text before grep stops
# depends on how the shell flushes; bash on Linux writes a line at a time, so a loaded runner hit it (the flakes of
# site-orphan-entry-test.sh orph4 and search-403-test.sh s6).
# This test makes it certain, not a race: the text is larger than a pipe buffer, so printf is always still writing
# when grep stops. Offline; no API. The functions are cut from the real files, so the test runs the shipped text.
#   deploy/wfp/tests/footprint-pipe-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
LIB=$HERE/../lib.sh
SITE=$HERE/../site
T=$(mktemp -d "${TMPDIR:-/tmp}/footprint-pipe-test.XXXXXX"); trap 'rm -rf "${T:?}"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1${3:+  ($3)}"; fails=$((fails + 1)); fi; }
# fn <file> <name>: the text of one function, from "name()" to its closing brace (a one-line function is one line).
fn() { awk -v n="$2" '$0 ~ "^" n "\\(\\)" { print; if ($0 ~ /}[^}]*$/ && $0 !~ /{ *$/) exit; p = 1; next } p { print } p && /^}/ { exit }' "$1"; }
{ fn "$LIB" footprint_absent; fn "$LIB" footprint_present; fn "$SITE" has_ws; fn "$SITE" search_downgrade; } > "$T/fns.sh"
for f in footprint_absent footprint_present has_ws search_downgrade; do
  grep -q "^$f()" "$T/fns.sh" || { echo "FAIL could not cut $f from the shipped files"; exit 1; }
done
# 70000 lines, 700 KB: ten times the 64 KB a pipe holds on Linux (16 KB on macOS).
many() { yes "$1" | head -n 70000; }
run() { # run <label> <want rc> <function and args...>: runs it as site does, set -euo pipefail
  local label=$1 want=$2 rc=0; shift 2
  ( set -euo pipefail; . "$T/fns.sh"; list_sites() { cat "$T/sites"; }; search_on() { return 1; }; "$@" ) > "$T/out" 2>"$T/err" || rc=$?
  ok "$label: exit $want" "$([ "$rc" = "$want" ] && echo 1 || echo 0)" "got $rc"
}
absent_first_present=$(printf 'dispatcher yes\n'; many 'bucket no')
absent_mid_present=$(many 'bucket no' | head -n 35000; printf 'entry yes\n'; many 'bucket no' | head -n 35000)
all_absent=$(many 'bucket no')
run "footprint_absent: a part still there on the FIRST line, 700 KB follow" 1 footprint_absent "$absent_first_present"
run "footprint_absent: a part still there in the MIDDLE of 700 KB" 1 footprint_absent "$absent_mid_present"
run "footprint_absent: 700 KB of absent parts" 0 footprint_absent "$all_absent"
present_first_gone=$(printf 'dispatcher no\n'; many 'bucket yes')
all_present=$(many 'bucket yes')
run "footprint_present: a part gone on the FIRST line, 700 KB follow" 1 footprint_present "$present_first_gone"
run "footprint_present: 700 KB of present parts" 0 footprint_present "$all_present"
{ echo wanted; many other; } > "$T/sites"
run "has_ws: the site is the FIRST of 70000 names" 0 has_ws wanted
{ many other; echo wanted; } > "$T/sites"
run "has_ws: the site is the LAST of 70000 names" 0 has_ws wanted
many other > "$T/sites"
run "has_ws: the site is not in 70000 names" 1 has_ws wanted
# search_downgrade drops the one "search unknown 403" line (search is off, so the stand-in search_on says no).
big403=$(printf 'search unknown 403\n'; many 'bucket no')
( set -euo pipefail; . "$T/fns.sh"; search_on() { return 1; }; search_downgrade s1 "$big403" ) > "$T/out" 2>"$T/err"; rc=$?
ok "search_downgrade: the 403 line on the FIRST line is dropped from 700 KB" "$([ "$rc" = 0 ] && ! grep -qx 'search unknown 403' "$T/out" && [ "$(wc -l < "$T/out" | tr -d ' ')" = 70000 ] && echo 1 || echo 0)" "rc=$rc lines=$(wc -l < "$T/out" | tr -d ' ')"
# The unchecked-search line in "site remove" is not in a function; no pipe may feed that grep either.
ok "site: the 'search unknown 403' greps read a here-string, not a pipe" "$(! grep -nE "printf .*\| *grep -qx 'search unknown 403'" "$SITE" >/dev/null && echo 1 || echo 0)" "$(grep -nE "printf .*\| *grep -qx 'search unknown 403'" "$SITE")"
echo "footprint-pipe-test: $fails failing"
exit "$fails"
