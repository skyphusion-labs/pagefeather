#!/bin/bash
# Mutation run of the post_check body of deploy/wfp/site (pagefeather#1723): each guard is broken in a COPY, the copy is proved
# to differ from the original (the edit LOADED), and post-check-test.sh run against it must go RED. The original is run before
# and after and must be green. Exit 0 only when every mutant is killed.
#   deploy/wfp/tests/post-check-mutations.sh
# The "old case form" mutant is a syntax error only on bash 3.x. Where no bash 3.x exists (CI runs bash 5) it is SKIPPED, loudly:
# it is the one mutant that CI cannot kill, and the Mac run is where it is proved.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$HERE/../site
T=$(mktemp -d "${TMPDIR:-/tmp}/post-check-mut.XXXXXX")
trap 'rm -rf "$T"' EXIT
bad=0; n=0
"$HERE/post-check-test.sh" "$SRC" > "$T/before" 2>&1 || { echo "FAIL the original is not green before the mutations"; tail -5 "$T/before"; exit 1; }
echo "PASS the original is green before the mutations"
have3=no; for b in /bin/bash $(type -ap bash 2>/dev/null); do [ -x "$b" ] && [ "$("$b" -c 'echo "${BASH_VERSINFO[0]}"')" -le 3 ] && have3=yes; done
mutate() { # <name> <old> <new> [needs3]: python3 replaces exactly one occurrence
  n=$((n + 1))
  if [ "${4:-}" = needs3 ] && [ "$have3" = no ]; then echo "SKIP $1: no bash 3.x here (CI); proved on macOS /bin/bash"; return; fi
  local f=$T/site$n
  python3 -I - "$SRC" "$f" "$2" "$3" << 'PY' || { echo "FAIL $1: the mutation did not apply (the text to break is not in deploy/wfp/site once)"; bad=$((bad + 1)); return; }
import sys
src, dst, old, new = sys.argv[1:5]
s = open(src).read()
if s.count(old) != 1:
    raise SystemExit(1)
open(dst, "w").write(s.replace(old, new))
PY
  if cmp -s "$SRC" "$f"; then echo "FAIL $1: the copy equals the original (the edit did not load)"; bad=$((bad + 1)); return; fi
  "$HERE/post-check-test.sh" "$f" > "$T/out.$n" 2>&1
  if [ $? != 0 ]; then echo "PASS $1: red ($(grep -c '^FAIL' "$T/out.$n") case(s))"; else echo "FAIL $1: the suite stayed GREEN on the mutant"; bad=$((bad + 1)); fi
}
mutate "the old form: a case inside \$( ) (bash 3.2 syntax error)" '  if [ "${WOO_ACTIVE:-}" = 0 ] || [ "${WOO_ACTIVE:-}" = 1 ]; then woo=$WOO_ACTIVE; fi
' '  woo="$(case "${WOO_ACTIVE:-}" in 0|1) echo "$WOO_ACTIVE" ;; esac)"
' needs3
mutate "the token goes on the argument list" '--check "$1"
}' '--check "$1" "$3"
}'
mutate "the token is not in the environment of the check" 'SPIKE_TOKEN=$3 CHECK_KIND=$2' 'CHECK_KIND=$2'
mutate "any WOO_ACTIVE value is passed on" 'then woo=$WOO_ACTIVE; fi' 'then :; fi; woo=${WOO_ACTIVE:-}'
mutate "POST_CHECK=0 does not skip" '"${POST_CHECK:-1}" = 0 ]' '"${POST_CHECK:-1}" = never ]'
mutate "a red check is swallowed" '--check "$1"
}' '--check "$1" || return 0
}'
mutate "the check is not told the table is required (#2377)" ' VERSIONS_REQUIRED=1 ' ' '
mutate "the kind is not passed" 'CHECK_KIND=$2 ' ''
"$HERE/post-check-test.sh" "$SRC" > "$T/after" 2>&1 && echo "PASS the original is green after the mutations (restored)" || { echo "FAIL the original is not green after the mutations"; bad=$((bad + 1)); }
echo "$n mutants, $bad problem(s)"
exit "$bad"
