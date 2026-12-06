#!/bin/bash
# Mutation run of deploy/doctor-lib/site-check.sh (pagefeather#1723): each guard is broken in a COPY, the copy is
# proved to differ from the original (the edit LOADED), and site-check-test.sh run against it must go RED. The
# original is run before and after and must be green (restored). Exit 0 only when every mutant is killed.
#   deploy/doctor-lib/tests/site-check-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$HERE/../site-check.sh
T=$(mktemp -d "${TMPDIR:-/tmp}/site-check-mut.XXXXXX")
trap 'rm -rf "$T"' EXIT
bad=0
base() { /bin/bash "$HERE/site-check-test.sh" "$SRC" > "$T/base.$1" 2>&1; }
base before; rc=$?
if [ "$rc" != 0 ]; then echo "FAIL the original is not green before the mutations"; tail -5 "$T/base.before"; exit 1; fi
echo "PASS the original is green before the mutations"
n=0
mutate() { # <name> <old> <new> [<old2> <new2> ...]: python3 replaces exactly one occurrence of each old text
  n=$((n + 1))
  local f=$T/m$n.sh name=$1
  shift
  python3 -I - "$SRC" "$f" "$@" << 'PY' || { echo "FAIL $name: the mutation did not apply (the text to break is not in site-check.sh once)"; bad=$((bad + 1)); return; }
import sys
src, dst = sys.argv[1:3]
rest = sys.argv[3:]
s = open(src).read()
for old, new in zip(rest[0::2], rest[1::2]):
    if s.count(old) != 1:
        raise SystemExit(1)
    s = s.replace(old, new)
open(dst, "w").write(s)
PY
  if cmp -s "$SRC" "$f"; then echo "FAIL $name: the copy equals the original (the edit did not load)"; bad=$((bad + 1)); return; fi
  /bin/bash "$HERE/site-check-test.sh" "$f" > "$T/out.$n" 2>&1
  if [ $? != 0 ]; then echo "PASS $name: red ($(grep -c '^FAIL' "$T/out.$n") case(s))"; else echo "FAIL $name: the suite stayed GREEN on the mutant"; bad=$((bad + 1)); fi
}
# The -H flag is assembled here so this file does not hold the literal that deploy/tests/curl-argv-test.sh scans for.
DASH=-
mutate "token on argv (-H)" "printf 'header = \"x-spike-token: %s\"\\n' \"\$TOK\" | curl -q -s -K - -m" "curl -q -s ${DASH}H \"x-spike-token: \$TOK\" -m"
mutate "operator follows redirects (-L)" 'curl -q -s -K - -m' 'curl -q -s -L -K - -m'
mutate "failures other than 0 pass" 'if [ "$f" != 0 ]; then' 'if [ "$f" = never ]; then'
mutate "a missing x-d1-failures header passes" 'if ! f=$(hdr x-d1-failures); then fail' 'f=$(hdr x-d1-failures || echo 0); if false; then fail'
mutate "a non-200 operator answer passes" 'if [ "$code" != 200 ]; then why_not_200 "operator GET $1" "$code"; return; fi' 'if false; then why_not_200 "operator GET $1" "$code"; return; fi'
mutate "a timeout passes" '"$ORIGIN$2") || code=000
  else' '"$ORIGIN$2") || code=200
  else'
mutate "a guest request carries the token" 'code=$(curl -q -s -m "$T"' 'code=$(printf '"'"'header = "x-spike-token: %s"\n'"'"' "$TOK" | curl -q -s -K - -m "$T"'
mutate "any second guest answer passes (no HIT needed)" 'HIT) pass "guest GET' '*) pass "guest GET'
mutate "table true, complete false passes" 'TF) fail' 'TF) warn'
mutate "no table passes without the fail-safe header" 'else fail "/_ocversions: OBJECT_CACHE_VERSIONS is on and the table is incomplete (table false)' 'else warn "/_ocversions: OBJECT_CACHE_VERSIONS is on and the table is incomplete (table false)'
mutate "an unparsed /_ocversions body passes" 'bad) fail' 'bad) pass'
mutate "the first failure is not cut to 120 characters" ' | cut -c1-120)"' ')"'
mutate "the first failure is printed under CI" 'if [ -n "${CI:-}${GITHUB_ACTIONS:-}" ]; then' 'if false; then'
mutate "the token is passed to python3" ')'"'"' < "$W/b") || st=bad' ')'"'"' "$TOK" < "$W/b") || st=bad'
mutate "the operator curl drops -q" 'curl -q -s -K - -m' 'curl -s -K - -m'
mutate "the guest curl drops -q" 'curl -q -s -m "$T"' 'curl -s -m "$T"'
mutate "TOK is exported to every child" '
unset SPIKE_TOKEN
' '
unset SPIKE_TOKEN; export TOK
'
mutate "SPIKE_TOKEN is not unset (children inherit it)" '
unset SPIKE_TOKEN
' '
'
mutate "a guest request carries a cookie (-b)" 'curl -q -s -m "$T"' 'curl -q -s -b "a=b" -m "$T"'
mutate "an http:// origin is accepted for any host" 'localhost|127.0.0.1) ;;' '*) ;;'
mutate "a product path that starts with /_ is requested" 'case "$product" in /_*) ppbad=1' 'case "$product" in /_never) ppbad=1'
mutate "a product path with an empty segment (//) is requested" 'in *//*) ppbad=1' 'in *//never*) ppbad=1'
mutate "a product path with a . segment is requested" 'in */.|*/./*) ppbad=1' 'in */.never) ppbad=1'
mutate "a product path with a .. segment is requested" 'in */..|*/../*) ppbad=1' 'in */..never) ppbad=1'
mutate "a product path with a % is requested" 'in *%*) ppbad=1' 'in *%never*) ppbad=1'
mutate "the path charset admits a backslash or a control character" '[A-Za-z0-9._~%/-]*)?$' '[^?#]*)?$'
mutate "only CI withholds the first failure, not GITHUB_ACTIONS" '"${CI:-}${GITHUB_ACTIONS:-}"' '"${CI:-}"'
mutate "only GITHUB_ACTIONS withholds the first failure, not CI" '"${CI:-}${GITHUB_ACTIONS:-}"' '"${GITHUB_ACTIONS:-}"'
mutate "the Location host is printed raw" 'host=$(san "$loc" |' 'host=$(printf '"'"'%s'"'"' "$loc" |'
mutate "cache-control is printed raw" '$(san "${cc:-absent}")' '${cc:-absent}'
mutate "x-d1-failures is printed raw" '[$(san "$f")], not a number' '[$f], not a number'
mutate "the first failure is printed raw" 'first=$(san "$first")' 'first=$first'
# pagefeather#1799: the permalink mode picks the shop and product paths; the query form is exactly /?product=<slug>
mutate "plain mode keeps the hardcoded /shop/" 'if [ "$mode" = Q ]; then shop="/?post_type=product"; fi' 'if false; then shop="/?post_type=product"; fi'
mutate "pretty mode asks for the plain archive" 'shop=/shop/
' 'shop="/?post_type=product"
'
mutate "any query permalink is requested (both slug layers loose)" 're.fullmatch(r"/\?product=[a-z0-9][a-z0-9-]{0,199}", h.group(1))' 're.match(r"/\?", h.group(1))' 'case "$slug" in ""|-*|*[!a-z0-9-]*) qbad=1 ;; esac' ':' '[ "$product" = "/?product=$slug" ] || qbad=1' ':' '[ "${#slug}" -le 200 ] || qbad=1' ':'
# The shell slug check and the python3 slug check are two layers of one rule: removing ONE leaves the suite green by design,
# so the mutants break both layers together.
mutate "a too-long slug is requested (python3 and shell length)" '{0,199}' '{0,1999}' '[ "${#slug}" -le 200 ] || qbad=1' ':'
base after; rc=$?
if [ "$rc" != 0 ]; then echo "FAIL the original is not green after the mutations (restore)"; bad=$((bad + 1)); else echo "PASS the original is green after the mutations (restored)"; fi
echo "$n mutants, $bad problem(s)"
exit "$bad"
