#!/bin/bash
# Test of deploy/doctor --check (deploy/doctor-lib/site-check.sh, pagefeather#1723) against a FAKE curl and a FAKE python3.
#   deploy/doctor-lib/tests/site-check-test.sh [site-check.sh to test]
# The fakes sit first on PATH. The fake curl logs its argument list and the config it read on stdin, and answers per
# scenario (FAKE_SCN). The fake python3 logs its argument list and runs the real one. The worlds:
#   good            every check passes                          -> exit 0
#   failures2       operator / answers x-d1-failures 2          -> red
#   bypass2         the second guest GET is BYPASS              -> red
#   notable         OBJECT_CACHE_VERSIONS on, no table, no fail-safe header -> red (before #1720)
#   notable_hdr     the same, with x-oc-versions: no-table      -> exit 0 and a WARN (after #1720)
#   tableincomplete table true, complete false (with the header)-> red (before and after #1720)
#   nohdr           no x-d1-failures header                      -> red (fail closed)
#   s500, redirect, timeout, badjson                            -> red (fail closed)
# The token rules (ernst-psi1205 on pagefeather#1725, #1723 MUST 1 to 5) are asserted on the logs of every run.
# Needs bash, python3. Exits 0 only when every case holds. A mutation of each guard is run by site-check-mutations.sh.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
SUT=${1:-$HERE/../site-check.sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/site-check-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
REAL_PY=$(command -v python3)
fails=0
check() { if [ "$2" = "$3" ]; then printf '%s\n' "PASS $1"; else printf '%s\n' "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); [ -z "${SITE_CHECK_FAILFAST:-}" ] || exit 1; fi; } # SITE_CHECK_FAILFAST: a mutant run (#1847) is red at its first failing case
has() { grep -qF -- "$2" "$3" && echo yes || echo no; } # has <label> <fixed text> <file>

mkdir -p "$T/bin"
cat > "$T/bin/curl" << 'FAKE'
#!/bin/bash
# fake curl: logs, answers by scenario. Only the options site-check.sh uses.
printf '%s\n' "$*" >> "$FAKE_DIR/curl.args"
env >> "$FAKE_DIR/curl.env"
[ "${1:-}" = -q ] || echo "$*" >> "$FAKE_DIR/curl.noq"
ESC=$(printf '\033')
hf=""; of=""; fmt=""; kcfg=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -K) kcfg=$2; shift 2 ;;
    -m|-A|-b|-c|-H|-e) shift 2 ;;
    -D) hf=$2; shift 2 ;;
    -o) of=$2; shift 2 ;;
    -w) fmt=$2; shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
op=0
if [ "$kcfg" = - ]; then op=1; cat > "$FAKE_DIR/curl.stdin.$$"; cat "$FAKE_DIR/curl.stdin.$$" >> "$FAKE_DIR/curl.stdins"; rm -f "$FAKE_DIR/curl.stdin.$$"; fi
path=${url#*://}; path=/${path#*/}
printf '%s %s\n' "$([ "$op" = 1 ] && echo op || echo guest)" "$path" >> "$FAKE_DIR/curl.reqs"
code=200; hdrs=""; body=""
n=0
if [ "$op" = 0 ]; then
  key=$(printf '%s' "$path" | tr -c 'A-Za-z0-9' _)
  n=$(cat "$FAKE_DIR/n.$key" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_DIR/n.$key"
fi
case "$path" in
  /wp-json/wc/store/v1/products*)
    body='[{"id":7,"permalink":"https://evil.example/product/hoodie/"}]'
    [ "$FAKE_SCN" = oddstore ] && body='[null]'
    [ "$FAKE_SCN" = opproduct ] && body='[{"id":7,"permalink":"https://shop.example/_install"}]'
    [ -n "${FAKE_PERMA:-}" ] && body='[{"id":7,"permalink":"https://shop.example'"$FAKE_PERMA"'"}]' ;;
  /_cron-build)
    case "$FAKE_SCN" in
      unprimed) body='{"worker":"abc","cron":"old-wooprimed"}' ;;
      build-missing) body='{"cron":"old-wooprimed"}' ;;
      *) body='{"worker":"abc-wooprimed","cron":"old"}' ;;
    esac ;;
  /_build) body='{"build":"abc-wooprimed","alarmBuild":"old"}' ;;
  /_ocversions)
    case "$FAKE_SCN" in
      notable|notable_hdr) body='{"ok":true,"table":false,"triggers":[],"versions":null,"complete":false,"objectCacheVersions":"on"}' ;;
      oldset_off|oldset_on) f=off; [ "$FAKE_SCN" = oldset_on ] && f=on
        body='{"ok":true,"table":true,"triggers":["wp_skyph_v_options_ad","wp_skyph_v_options_ai","wp_skyph_v_options_au"],"versions":{"options":7},"stale":["wp_skyph_v_options_ai"],"complete":false,"objectCacheVersions":"'$f'"}' ;;
      orphan_off) body='{"ok":true,"table":false,"triggers":["wp_skyph_v_options_ai"],"versions":null,"complete":false,"objectCacheVersions":"off"}' ;;
      inert_on) body='{"ok":true,"table":true,"inert":true,"triggers":[],"versions":{},"complete":false,"objectCacheVersions":"on"}' ;;
      inert_off) body='{"ok":true,"table":true,"inert":true,"triggers":[],"versions":{},"complete":false,"objectCacheVersions":"off"}' ;;
      notable_off) body='{"ok":true,"table":false,"triggers":[],"versions":null,"complete":false,"objectCacheVersions":"off"}' ;;
      notable_unk) body='{"ok":true,"table":false,"triggers":[],"versions":null,"complete":false}' ;;
      notable_badflag) body='{"ok":true,"table":false,"triggers":[],"versions":null,"complete":false,"objectCacheVersions":"maybe"}' ;;
      tableincomplete) body='{"ok":true,"table":true,"triggers":["a"],"versions":{"posts":1},"complete":false,"objectCacheVersions":"on"}' ;;
      badjson) body='<html>not json' ;;
      *) body='{"ok":true,"table":true,"triggers":["a","b","c"],"versions":{"posts":1},"complete":true}' ;;
    esac ;;
  *)
    if [ "$op" = 1 ]; then
      hdrs="x-d1-failures: 0"
      case "$FAKE_SCN" in
        failures2) [ "$path" = / ] && hdrs="x-d1-failures: 2
x-d1-first-failure: Table 'ggc.wp_skyph_cache_versions' doesn't exist (errno 1146)$ESC[31m | SELECT grp, v FROM wp_skyph_cache_versions WHERE site = 'customer-secret-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" ;;
        nohdr) [ "$path" = / ] && hdrs="" ;;
        s500) [ "$path" = / ] && code=500 ;;
        redirect) [ "$path" = / ] && { code=301; hdrs="location: https://other.example/shop"; } ;;
        notable_hdr) hdrs="x-d1-failures: 0
x-oc-versions: no-table" ;;
        ctl) [ "$path" = / ] && hdrs="x-d1-failures: x$ESC[31mRED" ;;
        ctlredirect) [ "$path" = / ] && { code=301; hdrs="location: https://oth${ESC}[2Jer.example/shop"; } ;;
      esac
    else
      st=${FAKE_PRE:-MISS}; [ "$n" -ge "${FAKE_HIT_AT:-2}" ] && st=${FAKE_POST:-HIT}
      [ "$FAKE_SCN" = bypass2 ] && st=BYPASS
      [ "$FAKE_SCN" = ctl ] && st="BYPASS$ESC[1;31m"
      hdrs="cf-cache-status: $st
cache-control: private, no-store"
      [ "$FAKE_SCN" = ctl ] && hdrs="$hdrs$ESC[2Jx"
    fi
esac
[ -n "$hf" ] && printf 'HTTP/2 %s\r\n%s\r\n\r\n' "$code" "$(printf '%s' "$hdrs" | sed 's/$/\r/')" > "$hf"
[ -n "$of" ] && printf '%s' "$body" > "$of"
[ "$FAKE_SCN" = ocv403 ] && [ "$path" = /_ocversions ] && code=403
# Plain permalinks (FAKE_PLAIN=1): /shop/ is a correct 404, the archive and the product answer. Pretty permalinks: the query paths are 404.
if [ -n "${FAKE_PLAIN:-}" ]; then [ "$path" = /shop/ ] && code=404; else
  case "$path" in "/?post_type=product"|"/?product="*) code=404 ;; esac
fi
[ "$fmt" = '%{http_code}' ] && printf '%s' "$code"
# a timeout: curl answers what it had (a 200 and good headers) and exits 28; only the exit status says it failed
[ "$FAKE_SCN" = timeout ] && [ "$op" = 1 ] && exit 28
exit 0
FAKE
cat > "$T/bin/python3" << 'FAKE'
#!/bin/bash
printf '%s\n' "$*" >> "$FAKE_DIR/python.args"
env >> "$FAKE_DIR/python.env"
exec "$REAL_PY" "$@"
FAKE
cat > "$T/bin/sleep" << 'FAKE'
#!/bin/bash
# fake sleep: logs the call, waits no time (a wait costs no real seconds here)
printf '%s\n' "$*" >> "${FAKE_DIR:-/dev/null}/sleep.log"
# a re-read loop with no end (a mutant with no cap) must die, not hang the run: stop the check after 100 waits
[ "$(wc -l < "${FAKE_DIR:-/dev/null}/sleep.log")" -le 100 ] || kill "$PPID"
FAKE
chmod 755 "$T/bin/curl" "$T/bin/python3" "$T/bin/sleep"

TOK="tok1723test${RANDOM}${RANDOM}"
# run <scenario> [env assignments...]: stdout+stderr in $T/out, exit code in $rc, logs fresh.
run() {
  local scn=$1; shift
  export FAKE_DIR="$T/fake.$scn"
  rm -rf "$FAKE_DIR"; mkdir -p "$FAKE_DIR"
  : > "$FAKE_DIR/curl.args"; : > "$FAKE_DIR/python.args"; : > "$FAKE_DIR/curl.env"; : > "$FAKE_DIR/python.env"; : > "$FAKE_DIR/curl.noq"; : > "$FAKE_DIR/curl.stdins"; : > "$FAKE_DIR/curl.reqs"
  env -u CI -u GITHUB_ACTIONS FAKE_SCN="$scn" FAKE_DIR="$FAKE_DIR" REAL_PY="$REAL_PY" PATH="$T/bin:$PATH" SITE_CHECK_SETTLE_S=0 \
    SPIKE_TOKEN="$TOK" CHECK_KIND=a "$@" /bin/bash "$SUT" https://shop.example > "$T/out.$scn" 2>&1
  rc=$?
}
# The rules that hold in EVERY world.
rules() { # <scn>
  local d="$T/fake.$1" o="$T/out.$1"
  check "$1: the token is in no curl argument" "$(has x "$TOK" "$d/curl.args")" no
  check "$1: the token is in no python3 argument" "$(has x "$TOK" "$d/python.args")" no
  check "$1: the token is not in the output" "$(has x "$TOK" "$o")" no
  check "$1: no curl call follows a redirect (no -L, no --location)" "$(grep -Eq -- '(^| )(-L|--location|-[A-Za-z]*L[A-Za-z]*)( |$)' "$d/curl.args" && echo yes || echo no)" no
  check "$1: the token went to curl on stdin (-K -)" "$(has x "x-spike-token: $TOK" "$d/curl.stdins")" yes
  check "$1: every operator request carried -K -, no guest request did (guest requests carry no token)" "$(awk '/^op /{o++} END{print o+0}' "$d/curl.reqs")/$(grep -c -- '-K -' "$d/curl.args")" "$(awk '/^op /{o++} END{print o+0}' "$d/curl.reqs")/$(awk '/^op /{o++} END{print o+0}' "$d/curl.reqs")"
  check "$1: every curl call starts with -q (the caller's curl config is ignored)" "$([ -s "$d/curl.noq" ] && echo no || echo yes)/$([ -s "$d/curl.args" ] && echo calls || echo none)" yes/calls
  check "$1: the token is in the environment of no curl child" "$(has x "$TOK" "$d/curl.env")" no
  check "$1: the token is in the environment of no python3 child" "$(has x "$TOK" "$d/python.env")" no
  check "$1: SPIKE_TOKEN is not set in any child (unset ran)" "$(grep -c '^SPIKE_TOKEN=' "$d/curl.env" "$d/python.env" | awk -F: '{s+=$2} END {print s+0}')" 0
  check "$1: the environment of every curl call was recorded (the instrument can see)" "$(grep -c '^FAKE_SCN=' "$d/curl.env")" "$(wc -l < "$d/curl.args" | tr -d ' ')"
  check "$1: no guest or operator request carries a cookie or a header option (-b -c -H -e --cookie --header)" "$(grep -Eq -- '(^| )(-b|-c|-H|-e|--cookie|--cookie-jar|--header|--referer)( |$)' "$d/curl.args" && echo yes || echo no)" no
  check "$1: no request went to another host" "$(grep -c 'other.example\|evil.example' "$d/curl.args")" 0
}

run unprimed; rules unprimed
check "unprimed Worker fails even when cron is primed" "$rc/$(has x 'WOO_ACTIVE=1' "$T/out.unprimed")" "1/yes"
run build-missing
check "missing worker build fails closed" "$rc/$(has x 'cannot verify the build id' "$T/out.build-missing")" "1/yes"
run b-dosql CHECK_KIND=b-dosql
check "b-dosql uses the operator build route" "$rc/$(has x 'op /_build' "$T/fake.b-dosql/curl.reqs")" "0/yes"
run woo-off WOO_ACTIVE=0
check "no build request with WooCommerce checks disabled" "$rc/$(grep -Ec '^op /_(cron-)?build$' "$T/fake.woo-off/curl.reqs")" "0/0"

run good; rules good
check "good: exit 0" "$rc" 0
check "good: names a pass" "$(has x 'site check: passed' "$T/out.good")" yes
check "good: the product page came from the Store API, as a path on the named origin" "$(has x 'guest GET /product/hoodie/: second answer cf-cache-status HIT' "$T/out.good")" yes
check "good: a guest page was fetched twice (first, then the second)" "$(grep -c '^guest /shop/$' "$T/fake.good/curl.reqs")" 2

caller_locale=$(locale -a | awk 'tolower($0) ~ /utf-?8/ { print; exit }')
if [ -n "$caller_locale" ]; then
  run locale "LC_ALL=$caller_locale"
  check "UTF-8 caller: the checker uses the C locale for product validation" "$rc/$(grep -qx 'LC_ALL=C' "$T/fake.locale/python.env" && echo yes || echo no)" "0/yes"
fi

# pagefeather#1960: a MISS or EXPIRED second answer is re-read until HIT or the cap (SITE_CHECK_HIT_WAIT_S, step SITE_CHECK_HIT_STEP_S).
# UPDATING, STALE and REVALIDATED are served from the edge cache: a pass, no re-read (PAGE_CACHE_TTL 120 s, the measured cause).
reads() { grep -c '^guest /$' "$T/fake.$1/curl.reqs"; }
W30="SITE_CHECK_HIT_WAIT_S=30 SITE_CHECK_HIT_STEP_S=3"
run good FAKE_HIT_AT=3 $W30; rules good
check "hitwait MISS, MISS, HIT: exit 0, three guest reads of /, the PASS says how long" "$rc/$(reads good)/$(has x 'guest GET /: second answer cf-cache-status HIT after 3 s' "$T/out.good")" "0/3/yes"
run good FAKE_PRE=expired FAKE_HIT_AT=3 $W30
check "hitwait EXPIRED (lower case), then HIT: exit 0" "$rc" 0
run good FAKE_HIT_AT=999 SITE_CHECK_HIT_WAIT_S=9 SITE_CHECK_HIT_STEP_S=3; rules good
check "hitwait MISS through the cap: red with the old text, 5 reads of /" "$rc/$(has x 'second answer is not a HIT (cf-cache-status [MISS]' "$T/out.good")/$(reads good)" "1/yes/5"
run bypass2 $W30; rules bypass2
check "hitwait BYPASS: red at once, exactly two reads of /, no wait" "$rc/$(reads bypass2)/$(cat "$T/fake.bypass2/sleep.log" 2>/dev/null | wc -l | tr -d ' ')" "1/2/0"
run good FAKE_PRE=DYNAMIC FAKE_POST=DYNAMIC $W30
check "hitwait DYNAMIC: red at once, two reads of /" "$rc/$(reads good)" "1/2"
run good FAKE_PRE=- FAKE_POST=- $W30
check "hitwait a status the check does not know: red at once, two reads of /" "$rc/$(reads good)" "1/2"
run good FAKE_HIT_AT=3 SITE_CHECK_HIT_WAIT_S=0
check "hitwait 0: the old one-read behaviour, red on the MISS, two reads of /" "$rc/$(reads good)" "1/2"
for st in UPDATING STALE REVALIDATED updating; do
  run good FAKE_PRE=$st FAKE_HIT_AT=999 $W30
  check "$st on the second answer: exit 0, two reads of /, the PASS names the status" "$rc/$(reads good)/$(has x "second answer cf-cache-status $(printf %s $st | tr a-z A-Z) (served from the edge cache)" "$T/out.good")" "0/2/yes"
done
run good FAKE_PRE=MISS FAKE_HIT_AT=3 FAKE_POST=UPDATING $W30
check "hitwait MISS, then UPDATING: exit 0, three reads, the PASS names UPDATING and the wait" "$rc/$(reads good)/$(has x 'cf-cache-status UPDATING (served from the edge cache) after 3 s' "$T/out.good")" "0/3/yes"
for bad in SITE_CHECK_HIT_WAIT_S=x SITE_CHECK_HIT_WAIT_S=-1 SITE_CHECK_HIT_STEP_S=0 SITE_CHECK_HIT_STEP_S=a; do
  run good "$bad"; check "[$bad] is refused (exit 2)" "$rc" 2
done

run failures2; rules failures2
check "failures2: red" "$rc" 1
check "failures2: names x-d1-failures 2" "$(has x 'x-d1-failures is 2' "$T/out.failures2")" yes
check "failures2: prints the error number" "$(has x 'errno 1146' "$T/out.failures2")" yes
check "failures2: no ESC byte in the output (the first failure held one)" "$(grep -c "$(printf '\033')" "$T/out.failures2")" 0
check "failures2: the first failure is cut to 120 characters" "$(grep 'first failure' "$T/out.failures2" | grep -c 'AAAAAAAAAAAAAAAAAAAA')" 0
check "failures2: says the line can hold site data" "$(has x 'can hold site data' "$T/out.failures2")" yes
run failures2 CI=true; rules failures2
check "failures2 under CI: red" "$rc" 1
check "failures2 under CI: the first failure is withheld" "$(has x 'withheld' "$T/out.failures2")" yes
check "failures2 under CI: no SQL text in the output" "$(has x 'SELECT grp' "$T/out.failures2")" no
run failures2 GITHUB_ACTIONS=true; rules failures2
check "failures2 under GITHUB_ACTIONS alone (CI unset): the first failure is withheld, no SQL text" "$(has x 'withheld' "$T/out.failures2")/$(has x 'SELECT grp' "$T/out.failures2")" yes/no
run failures2 CI=true GITHUB_ACTIONS=; rules failures2
check "failures2 under CI alone (GITHUB_ACTIONS empty): the first failure is withheld, no SQL text" "$(has x 'withheld' "$T/out.failures2")/$(has x 'SELECT grp' "$T/out.failures2")" yes/no
run failures2 CI= GITHUB_ACTIONS=; rules failures2
check "failures2 with neither set: the first failure is printed" "$(has x 'withheld' "$T/out.failures2")/$(has x 'errno 1146' "$T/out.failures2")" no/yes

run bypass2; rules bypass2
check "bypass2: red" "$rc" 1
check "bypass2: names the status" "$(has x 'cf-cache-status [BYPASS]' "$T/out.bypass2")" yes

run notable; rules notable
check "notable: red (versions on, no table, no fail-safe header)" "$rc" 1
run notable OBJECT_CACHE_VERSIONS=0; rules notable
check "notable with OBJECT_CACHE_VERSIONS=0: not red" "$rc" 0

# pagefeather#5067: a trigger with no table is red whatever the flag says; a table alone with no row follows the flag.
run oldset_off; rules oldset_off
check "5067 old triggers, flag off: passed with a WARN" "$rc/$(has x 'old triggers, not used while the flag is off' "$T/out.oldset_off")" 0/yes
run oldset_on; rules oldset_on
check "5067 old triggers, flag on: red" "$rc" 1
run orphan_off; rules orphan_off
check "5067 a trigger with no table, flag off: red, and says option writes fail" "$rc/$(has x 'every option write fails' "$T/out.orphan_off")" 1/yes
run inert_off; rules inert_off
check "5067 the table alone, flag off: passed" "$rc" 0
run inert_on; rules inert_on
check "5067 the table alone, flag on: exit 0 and a WARN" "$rc/$(has x 'no row and no trigger' "$T/out.inert_on")" 0/yes
run inert_on VERSIONS_REQUIRED=1; rules inert_on
check "5067 the table alone, flag on, VERSIONS_REQUIRED=1: red, and says to run the update again" "$rc/$(has x 'Run the update again' "$T/out.inert_on")" 1/yes
run notable_hdr; rules notable_hdr
check "notable_hdr: exit 0 (the fail-safe)" "$rc" 0
check "notable_hdr: a WARN says options stay per request" "$(has x 'WARN  /_ocversions' "$T/out.notable_hdr")" yes
# pagefeather#2377: the FAIL is opt-in (VERSIONS_REQUIRED=1, set by deploy/wfp/site post_check), never global. A standalone run
# (unset, empty, 0) keeps the WARN above; required turns the inert or failed install into a FAIL that names the fix.
for vr in "" 0; do
  run notable_hdr VERSIONS_REQUIRED=$vr; rules notable_hdr
  check "notable_hdr, VERSIONS_REQUIRED=[$vr]: still a WARN, exit 0 (a standalone check keeps it)" "$rc/$(has x 'WARN  /_ocversions' "$T/out.notable_hdr")" 0/yes
done
run notable_hdr VERSIONS_REQUIRED=1; rules notable_hdr
check "notable_hdr, VERSIONS_REQUIRED=1: red (exit 1), a FAIL that says the table is a failed or inert install" "$rc/$(has x 'FAIL  /_ocversions' "$T/out.notable_hdr")/$(has x 'failed or inert install' "$T/out.notable_hdr")" 1/yes/yes
check "notable_hdr, VERSIONS_REQUIRED=1: the FAIL names the way out (OBJECT_CACHE_VERSIONS=0)" "$(has x 'Set OBJECT_CACHE_VERSIONS=0 and run the update again' "$T/out.notable_hdr")" yes
run notable_hdr VERSIONS_REQUIRED=1 OBJECT_CACHE_VERSIONS=0; rules notable_hdr
check "notable_hdr, VERSIONS_REQUIRED=1 with OBJECT_CACHE_VERSIONS=0: not red (versions off is a choice, not an inert install)" "$rc" 0
run good VERSIONS_REQUIRED=1; rules good
check "good, VERSIONS_REQUIRED=1: a complete table still passes" "$rc" 0
run good VERSIONS_REQUIRED=2
check "VERSIONS_REQUIRED=2: refused (exit 2)" "$rc" 2

# pagefeather#1840: with OBJECT_CACHE_VERSIONS unset the doctor reads the site's own setting (objectCacheVersions in the
# /_ocversions answer) and has no default. An operator value still wins. A setting it cannot read is "could not check", never a pass.
run notable_off; rules notable_off
check "notable_off: the site says versions off, OBJECT_CACHE_VERSIONS unset: passed (PlanetScale site)" "$rc/$(has x 'site check: passed' "$T/out.notable_off")/$(has x 'the site has OBJECT_CACHE_VERSIONS off' "$T/out.notable_off")" 0/yes/yes
run notable_off OBJECT_CACHE_VERSIONS=1; rules notable_off
check "notable_off with OBJECT_CACHE_VERSIONS=1: the operator value wins, red" "$rc" 1
run notable; rules notable
check "notable (site says on), unset: red and names the site's setting" "$rc/$(has x 'the site has OBJECT_CACHE_VERSIONS on' "$T/out.notable")" 1/yes
run notable_unk; rules notable_unk
check "notable_unk (no setting in the answer), unset: red, could not check, never passed" "$rc/$(has x 'could not check' "$T/out.notable_unk")/$(has x 'site check: passed' "$T/out.notable_unk")" 1/yes/no
run notable_badflag; rules notable_badflag
check "notable_badflag (a value that is neither on nor off), unset: red, could not check" "$rc/$(has x 'could not check' "$T/out.notable_badflag")/$(has x 'site check: passed' "$T/out.notable_badflag")" 1/yes/no
run notable_unk OBJECT_CACHE_VERSIONS=0; rules notable_unk
check "notable_unk with OBJECT_CACHE_VERSIONS=0: the operator value wins, passed" "$rc" 0
run ocv403; rules ocv403
check "ocv403 (the setting cannot be read), unset: red, could not check, never passed" "$rc/$(has x 'could not check' "$T/out.ocv403")/$(has x 'site check: passed' "$T/out.ocv403")" 1/yes/no
run badjson; check "badjson: says could not check" "$(has x 'could not check' "$T/out.badjson")" yes

run tableincomplete; rules tableincomplete
check "tableincomplete: red" "$rc" 1
check "tableincomplete: names table true, complete false" "$(has x 'table true, complete false' "$T/out.tableincomplete")" yes
run tableincomplete OBJECT_CACHE_VERSIONS=0; rules tableincomplete
check "tableincomplete with the flag off: still red (a bad state either way)" "$rc" 1

run nohdr; rules nohdr
check "nohdr: red (fail closed on a missing header)" "$rc" 1
run s500; rules s500
check "s500: red (fail closed on a non-200)" "$rc" 1
run redirect; rules redirect
check "redirect: red" "$rc" 1
check "redirect: names the Location host" "$(has x 'other.example' "$T/out.redirect")" yes
run timeout; rules timeout
check "timeout: red (fail closed)" "$rc" 1
run badjson; rules badjson
check "badjson: red (the body does not parse)" "$rc" 1

# a product permalink path that starts with /_ is an operator path: never requested
run opproduct; rules opproduct
check "opproduct: exit 0, a WARN, and /_install was never requested" "$rc/$(has x 'not a plain product path' "$T/out.opproduct")/$(grep -c '_install' "$T/fake.opproduct/curl.reqs")" "0/yes/0"
# the stricter product-path rule: each form is a JSON string (FAKE_PERMA); the marker zq says which requests are the product's
for pp in '/a/../_zq' '/./_zq' '/%2e%2e/_zq' '//_zq' '/%5Fzq' '/a//zq' '/a/./zq' '/zq/..' '/zq/.' '/a%20zq' '/a\\_zq' '/a\tzq' '/_zq'; do
  run opperma "FAKE_PERMA=$pp"; rules opperma
  check "product path [$pp]: exit 0, a WARN, no request carried it" "$rc/$(has x "WARN  product page" "$T/out.opperma")/$(grep -c 'zq' "$T/fake.opperma/curl.reqs")" "0/yes/0"
done
run opperma 'FAKE_PERMA=/product/a.b_zq/'; rules opperma
check "product path [/product/a.b_zq/]: a plain path is requested" "$rc/$(grep -c '^op /product/a.b_zq/$' "$T/fake.opperma/curl.reqs")" "0/1"
pp=$(python3 -c 'print("/product/" + "zq" * 101)')
run opperma "FAKE_PERMA=$pp"; rules opperma
check "a product path over 200 characters is never requested" "$rc/$(has x 'WARN  product page' "$T/out.opperma")/$(grep -c 'zq' "$T/fake.opperma/curl.reqs")" "0/yes/0"
run opperma 'FAKE_PERMA=/product/zq\n'
check "a product permalink ending in LF is never requested" "$rc/$(has x 'WARN  product page' "$T/out.opperma")/$(grep -c 'zq' "$T/fake.opperma/curl.reqs")" "0/yes/0"
run oddstore
check "a valid Store API list with an unusable first product warns" "$rc/$(has x 'WARN  product page' "$T/out.oddstore")" "0/yes"
# pagefeather#1799: the shop and product paths follow the permalink mode the product permalink shows.
# plain mode: the query-form permalink, /shop/ is a 404 on this fake, the archive and /?product=<slug> are the paths
run plain 'FAKE_PLAIN=1' 'FAKE_PERMA=/?product=edge-mug-1794219179'; rules plain
check "plain mode: exit 0 (a plain store goes green)" "$rc" 0
check "plain mode: the operator asked for the archive and the product, never /shop/" "$(grep -c '^op /?post_type=product$' "$T/fake.plain/curl.reqs")/$(grep -c '^op /?product=edge-mug-1794219179$' "$T/fake.plain/curl.reqs")/$(grep -c '/shop/' "$T/fake.plain/curl.reqs")" "1/1/0"
check "plain mode: guest HIT on the second answer for the archive and the product" "$(has x 'guest GET /?post_type=product: second answer cf-cache-status HIT' "$T/out.plain")/$(has x 'guest GET /?product=edge-mug-1794219179: second answer cf-cache-status HIT' "$T/out.plain")" yes/yes
# pretty mode: unchanged (/shop/ and the path; the query paths are 404 on this fake and are never asked for)
run pretty 'FAKE_PERMA=/product/hoodie/'; rules pretty
check "pretty mode: exit 0, /shop/ and the product path asked, no query path asked" "$rc/$(grep -c '^op /shop/$' "$T/fake.pretty/curl.reqs")/$(grep -c '^op /product/hoodie/$' "$T/fake.pretty/curl.reqs")/$(grep -c "^[a-z]* /?" "$T/fake.pretty/curl.reqs")" "0/1/1/0"
# a query that is not exactly /?product=<slug>: refused with a WARN, never requested (token or guest), and the shop is still the archive
for q in '/?product=x&rest_route=/x' '/?product=../x' '/?product=x/y' '/?product=x%2fy' '/?product=x#z' '/?product=X' '/?product=-x' '/?product=' '/?product=a=b' '/?page_id=1' '/?p=7' '/?product=x&product=y' '/index.php?product=x' '/a/?product=x' '/?post_type=product' '/?product=x\n'; do
  run qloose "FAKE_PLAIN=1" "FAKE_PERMA=$q"; rules qloose
  check "query permalink [$q]: exit 0, a WARN, no request carried it (only the archive and /)" "$rc/$(has x 'WARN  product page' "$T/out.qloose")/$(grep -v '^[a-z]* \(/\|/?post_type=product\|/wp-json/wc/store/v1/products?per_page=1\|/_ocversions\|/_cron-build\)$' "$T/fake.qloose/curl.reqs" | wc -l | tr -d ' ')" "0/yes/0"
done
# a slug of 200 characters is requested, 201 is not
s200=$(printf 'a%.0s' $(seq 1 200)); s201=${s200}a
run qlen "FAKE_PLAIN=1" "FAKE_PERMA=/?product=$s200"; check "slug of 200 characters: requested" "$rc/$(grep -c "^op /?product=$s200\$" "$T/fake.qlen/curl.reqs")" "0/1"
run qlen "FAKE_PLAIN=1" "FAKE_PERMA=/?product=$s201"; check "slug of 201 characters: refused, not requested" "$rc/$(grep -c "product=$s201" "$T/fake.qlen/curl.reqs")" "0/0"
# reply values are printed as printable ASCII: no ESC byte reaches the output
ESCB=$(printf '\033')
run ctl; rules ctl
check "ctl: red, and no ESC byte in the output" "$rc/$(grep -c "$ESCB" "$T/out.ctl")" "1/0"
check "ctl: the printable part is still named" "$(has x 'cf-cache-status [BYPASS[1;31m]' "$T/out.ctl")/$(has x 'is [x[31mRED], not a number' "$T/out.ctl")" yes/yes
run ctlredirect; rules ctlredirect
check "ctlredirect: red, no ESC byte, the host is named without it" "$rc/$(grep -c "$ESCB" "$T/out.ctlredirect")/$(has x 'host [oth[2Jer.example]' "$T/out.ctlredirect")" "1/0/yes"
run good CHECK_KIND=b-dosql; check "b-dosql: no /_ocversions read, exit 0" "$rc/$(grep -c '_ocversions' "$T/fake.good/curl.reqs")" "0/0"
run good WOO_ACTIVE=0; check "WOO_ACTIVE=0: only / is checked" "$(grep -c '^op ' "$T/fake.good/curl.reqs")" 2
check "WOO_ACTIVE=0: exit 0" "$rc" 0

# usage and the token's own guards
env -u SPIKE_TOKEN PATH="$T/bin:$PATH" /bin/bash "$SUT" https://shop.example >/dev/null 2>&1; check "no SPIKE_TOKEN: exit 2" "$?" 2
SPIKE_TOKEN='a"b' PATH="$T/bin:$PATH" /bin/bash "$SUT" https://shop.example >/dev/null 2>&1; check "a token with a quote is refused (exit 2)" "$?" 2
SPIKE_TOKEN="$TOK" PATH="$T/bin:$PATH" /bin/bash "$SUT" https://shop.example/path >/dev/null 2>&1; check "an origin with a path is refused (exit 2)" "$?" 2
# http:// sends the token in clear text: refused unless the host is exactly localhost or 127.0.0.1
for o in http://shop.example http://localhost.evil.example http://127.0.0.1.evil.example:8787; do
  SPIKE_TOKEN="$TOK" PATH="$T/bin:$PATH" /bin/bash "$SUT" "$o" >/dev/null 2>&1; check "an http origin [$o] is refused (exit 2)" "$?" 2
done
for o in http://127.0.0.1:8787 http://localhost http://localhost:8787 https://shop.example; do
  run good; env FAKE_SCN=good FAKE_DIR="$T/fake.good" REAL_PY="$REAL_PY" PATH="$T/bin:$PATH" SITE_CHECK_SETTLE_S=0 SPIKE_TOKEN="$TOK" CHECK_KIND=b-dosql WOO_ACTIVE=0 /bin/bash "$SUT" "$o" >/dev/null 2>&1; check "the origin [$o] is accepted (exit 0)" "$?" 0
done
# the doctor entry point routes --check
export FAKE_DIR="$T/fake.good" FAKE_SCN=good REAL_PY
SPIKE_TOKEN="$TOK" CHECK_KIND=a PATH="$T/bin:$PATH" SITE_CHECK_SETTLE_S=0 /bin/bash "$HERE/../../doctor" --check https://shop.example >/dev/null 2>&1; check "deploy/doctor --check routes to the check (exit 0)" "$?" 0
# no temp dir left behind
check "no pf-sitecheck dir is left in TMPDIR" "$(ls -d "${TMPDIR:-/tmp}"/pf-sitecheck.* 2>/dev/null | wc -l | tr -d ' ')" 0

printf '%s\n' "$fails failing case(s)"
exit "$fails"
