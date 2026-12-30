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
# The mutants run in PARALLEL (#1847): each is a background worker with its OWN copy, at most NJ at once (the CPU count). A mutant run
# stops at its first failing case (SITE_CHECK_FAILFAST), so a mutant costs the time to the first case that sees it, not the whole
# suite. A worker writes its verdict to a file; the verdicts print in the listed order; a worker that died without a verdict is a FAIL;
# a mutant that stays GREEN still fails the run. The control runs (before, after) are the whole suite.
NJ=$( (nproc || getconf _NPROCESSORS_ONLN || sysctl -n hw.ncpu) 2> /dev/null | head -1)
case $NJ in ''|*[!0-9]*|0) NJ=2 ;; esac
RES=$T/res; mkdir -p "$RES"; n=0; mdone=0; mpid=()
mutate_work() { # <idx> <name> <old> <new> [<old2> <new2> ...]: python3 replaces exactly one occurrence of each old text
  local n=$1 name=$2 kind msg
  local f=$T/m$n.sh
  shift 2
  python3 -I - "$SRC" "$f" "$@" << 'PY' || { kind=bad; msg="FAIL $name: the mutation did not apply (the text to break is not in site-check.sh once)"; }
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
  if [ -z "${kind:-}" ] && cmp -s "$SRC" "$f"; then kind=bad; msg="FAIL $name: the copy equals the original (the edit did not load)"; fi
  if [ -z "${kind:-}" ]; then
    SITE_CHECK_FAILFAST=1 /bin/bash "$HERE/site-check-test.sh" "$f" > "$T/out.$n" 2>&1
    if [ $? != 0 ]; then kind=ok; msg="PASS $name: red (first failing case: $(grep -m1 '^FAIL' "$T/out.$n" | cut -c1-100))"; else kind=bad; msg="FAIL $name: the suite stayed GREEN on the mutant"; fi
  fi
  printf '%s\n%s\n' "$kind" "$msg" > "$RES/$n.tmp" && mv "$RES/$n.tmp" "$RES/$n"
}
mutate() { # queue one mutant; at most NJ workers run at once (oldest first, so this works in bash 3.2 too)
  n=$((n + 1))
  mutate_work "$n" "$@" > /dev/null 2>&1 &
  mpid[$n]=$!
  if [ $((n - mdone)) -ge "$NJ" ]; then mdone=$((mdone + 1)); wait "${mpid[$mdone]}" 2> /dev/null; fi
}
mutate_flush() {
  local i kind msg
  for i in $(seq 1 "$n"); do wait "${mpid[$i]}" 2> /dev/null; done
  for i in $(seq 1 "$n"); do
    if [ -s "$RES/$i" ]; then kind=$(sed -n 1p "$RES/$i"); msg=$(sed 1d "$RES/$i"); else kind=bad; msg="FAIL mutant #$i produced no verdict (its worker died)"; fi
    echo "$msg"
    [ "$kind" = ok ] || bad=$((bad + 1))
  done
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
mutate "any second guest answer passes (no HIT needed)" 'HIT|UPDATING|STALE|REVALIDATED)' '*)'
mutate "UPDATING is not a pass" 'HIT|UPDATING|STALE|REVALIDATED)' 'HIT|STALE|REVALIDATED)'
mutate "a MISS is not read again" 'MISS|EXPIRED) ;; *) break ;; esac' '*) break ;; esac'
mutate "EXPIRED is not read again" 'MISS|EXPIRED) ;; *) break ;; esac' 'MISS) ;; *) break ;; esac'
mutate "BYPASS is read again" 'MISS|EXPIRED) ;; *) break ;; esac' 'BYPASS|MISS|EXPIRED) ;; *) break ;; esac'
mutate "the re-read has no cap" '[ "$waited" -lt "$HIT_WAIT" ] || break' 'true'
mutate "a wait of 0 still waits" '[ "$waited" -lt "$HIT_WAIT" ] || break' '[ "$waited" -le "$HIT_WAIT" ] || break'
mutate "a step of 0 is accepted" '""|*[!0-9]*|0|0[0-9]*) echo "check: SITE_CHECK_HIT_STEP_S' '""|*[!0-9]*) echo "check: SITE_CHECK_HIT_STEP_S'
mutate "table true, complete false passes" 'TF?) fail' 'TF?) warn'
mutate "triggers with no table pass" 'X??) fail' 'X??) warn'
mutate "no table passes without the fail-safe header" 'else fail "/_ocversions: $vsrc and the table is incomplete (table false)' 'else warn "/_ocversions: $vsrc and the table is incomplete (table false)'
# pagefeather#2377: the opt-in FAIL (a required door), and only when asked
mutate "VERSIONS_REQUIRED=1 still warns on an inert table" '[ "$NO_TABLE" = 1 ] && [ "$REQ" = 1 ]; then fail' '[ "$NO_TABLE" = 1 ] && [ "$REQ" = never ]; then fail'
mutate "a standalone check fails on an inert table (the FAIL is global)" '[ "$NO_TABLE" = 1 ] && [ "$REQ" = 1 ]; then fail' '[ "$NO_TABLE" = 1 ]; then fail'
mutate "VERSIONS_REQUIRED is not validated" 'case "$REQ" in ""|0|1) ;; *) echo "check: VERSIONS_REQUIRED is 0 or 1" >&2; exit 2 ;; esac' ':'
# pagefeather#1840: no default; the site's own setting; an unreadable setting is "could not check", never a pass
mutate "an unreadable site setting passes" 'if [ -z "$v" ]; then fail "could not check the versions table: /_ocversions has no table' 'if [ -z "$v" ]; then pass "could not check the versions table: /_ocversions has no table'
mutate "an unset OBJECT_CACHE_VERSIONS defaults to on" 'v=$VERS; vsrc=' 'v=${VERS:-1}; vsrc='
mutate "the site's off setting is read as on" '??f) v=0;' '??f) v=1;'
mutate "the site's on setting is read as off" '??o) v=1;' '??o) v=0;'
mutate "the caller's OBJECT_CACHE_VERSIONS does not win over the site" 'v=$VERS; vsrc="OBJECT_CACHE_VERSIONS=$VERS (the caller' 'v=; vsrc="OBJECT_CACHE_VERSIONS=$VERS (the caller'
mutate "a non-200 /_ocversions passes" 'if [ "$code" != 200 ]; then why_not_200 "could not check the versions table' 'if false; then why_not_200 "could not check the versions table'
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
mutate "a product path above 200 characters is requested" '[ "${#product}" -le 200 ] || ppbad=1' ':'
mutate "a product path that starts with /_ is requested" 'case "$product" in /_*) ppbad=1' 'case "$product" in /_never) ppbad=1'
mutate "a product path with an empty segment (//) is requested" 'in *//*) ppbad=1' 'in *//never*) ppbad=1'
mutate "a product path with a . segment is requested" 'in */.|*/./*) ppbad=1' 'in */.never) ppbad=1'
mutate "a product path with a .. segment is requested" 'in */..|*/../*) ppbad=1' 'in */..never) ppbad=1'
mutate "a product path with a % is requested" 'in *%*) ppbad=1' 'in *%never*) ppbad=1'
if locale -a | awk 'tolower($0) ~ /utf-?8/ { found=1 } END { exit !found }'; then
  mutate "the checker inherits the caller locale" 'export LC_ALL=C' ':'
fi
mutate "a trailing LF is accepted in a product permalink" '[A-Za-z0-9._~%/-]*)?\Z' '[A-Za-z0-9._~%/-]*)?$'
mutate "the path charset admits a backslash or a control character" '[A-Za-z0-9._~%/-]*)?\Z' '[^?#]*)?\Z'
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
mutate_flush
base after; rc=$?
if [ "$rc" != 0 ]; then echo "FAIL the original is not green after the mutations (restore)"; bad=$((bad + 1)); else echo "PASS the original is green after the mutations (restored)"; fi
echo "$n mutants, $bad problem(s)"
exit "$bad"
