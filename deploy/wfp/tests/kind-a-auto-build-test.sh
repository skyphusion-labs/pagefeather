#!/usr/bin/env bash
# #1931: `KIND=a site add` right after up.sh (which leaves a b-dosql build) builds approach A instead of refusing with
# "not an approach A build; run with BUILD=1". The refusal stays for an explicit BUILD=0, and a build that is already
# approach A is not rebuilt. Offline: the real a_build_check (lib.sh) and a_build_default (kind-a.sh) over a made
# $APP/build/build-id.js; the wiring in deploy/wfp/site is read.
#   deploy/wfp/tests/kind-a-auto-build-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
WFP=$(cd "$HERE/.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/kind-a-auto-build-test.XXXXXX"); trap 'rm -rf "$T"' EXIT
export APP=$T/app; mkdir -p "$APP/build"
eval "$(awk '/^a_build_check\(\)/,/^}/' "$WFP/lib.sh")"
# shellcheck disable=SC1091
. "$WFP/kind-a.sh"
setid() { printf 'export default "%s";\n' "$1" > "$APP/build/build-id.js"; }
# decide <label> <KIND-site-kind> <BUILD or "unset"> -> prints "BUILD=<value|unset> rc=<a_build_check rc> said=<1|0>"
decide() {
  local kind=$1 b=$2 out
  out=$( SITE_KIND=$kind; if [ "$b" = unset ]; then unset BUILD; else BUILD=$b; fi
    a_build_default > "$T/msg" 2>&1; msg=$(cat "$T/msg")
    said=0; printf '%s' "$msg" | grep -q 'approach A' && said=1
    echo "BUILD=${BUILD-unset} said=$said" )
  printf '%s' "$out"
}
setid "20261208-abc1234-dosql-wooprimed"
ok "b-dosql build, BUILD unset: it builds approach A (BUILD=1) and says so" "$([ "$(decide a unset)" = "BUILD=1 said=1" ] && echo 1 || echo 0)"
ok "b-dosql build, BUILD empty: the same" "$([ "$(decide a '')" = "BUILD=1 said=1" ] && echo 1 || echo 0)"
ok "b-dosql build, BUILD=0 (explicit): left at 0, so the refusal stands" "$([ "$(decide a 0)" = "BUILD=0 said=0" ] && echo 1 || echo 0)"
ok "b-dosql build, BUILD=1: left at 1" "$([ "$(decide a 1)" = "BUILD=1 said=0" ] && echo 1 || echo 0)"
ok "b-dosql build, KIND b-dosql: BUILD untouched (a b-dosql add never builds approach A)" "$([ "$(decide b-dosql unset)" = "BUILD=unset said=0" ] && echo 1 || echo 0)"
ok "no build at all, BUILD unset: it builds" "$(rm -f "$APP/build/build-id.js"; [ "$(decide a unset)" = "BUILD=1 said=1" ] && echo 1 || echo 0)"
setid "20261208-abc1234-a-primed"
ok "approach A build present, BUILD unset: not rebuilt" "$([ "$(decide a unset)" = "BUILD=unset said=0" ] && echo 1 || echo 0)"
# The refusal itself is kept: the real a_build_check still returns 2 on a b-dosql build.
setid "20261208-abc1234-dosql"
a_build_check >/dev/null 2>&1; rc=$?
ok "a_build_check still refuses a b-dosql build (rc $rc): BUILD=0 keeps the refusal" "$([ "$rc" = 2 ] && echo 1 || echo 0)"
# The wiring in site add: the default is set in the kind a branch, before build_a and before a_build_check.
SITE=$WFP/site
ln_def=$(grep -n '^    a_build_default$' "$SITE" | head -1 | cut -d: -f1)
ln_build=$(grep -n 'build_a && rm -f' "$SITE" | head -1 | cut -d: -f1)
ln_chk=$(grep -n '^    a_build_check || exit 2' "$SITE" | head -1 | cut -d: -f1)
ok "site add: a_build_default before build_a before a_build_check (${ln_def:-none} < ${ln_build:-none} < ${ln_chk:-none})" "$([ -n "$ln_def" ] && [ -n "$ln_build" ] && [ -n "$ln_chk" ] && [ "$ln_def" -lt "$ln_build" ] && [ "$ln_build" -lt "$ln_chk" ] && echo 1 || echo 0)"
# The stale marker: build_a does not clear build/opcache.log (build.sh leaves it), so after up.sh and an approach A add
# a b-dosql add (BUILD unset) or a BUILD=0 update would take the approach A build for a b-dosql build. site add removes
# the marker right after build_a, so both refuse ("b-dosql is not built", "not a b-dosql build").
ok "site add: build_a is followed by removing the stale build/opcache.log" "$(grep -qE 'build_a && rm -f "\$APP/build/opcache.log"' "$SITE" && echo 1 || echo 0)"
echo "$fails failing case(s)"
[ "$fails" = 0 ]
