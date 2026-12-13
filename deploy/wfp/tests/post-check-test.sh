#!/bin/bash
# Test of the REAL post_check body of deploy/wfp/site (psi1205, pagefeather#1723; ernst-psi1205-pc review of #1735, items 1 and 3).
#   deploy/wfp/tests/post-check-test.sh [site script to test]
# post_check is cut out of the script by its first and last line and run, not replaced: under /bin/bash (3.2 on macOS, the
# shebang) and under every other bash on PATH of a different version (5 in CI). A fake deploy/doctor records its argument
# list and its environment. It judges: the token is in the environment of the check and in NO argument; the three values the
# check gets (kind, WOO_ACTIVE, OBJECT_CACHE_VERSIONS); POST_CHECK=0 skips and says so; the check's exit status is returned.
# The old form (a case inside $( )) is a syntax error on bash 3.2 and goes red here on the Mac; bash 5 reads it correctly,
# so CI alone cannot see it (the mutation script says so when it has no bash 3.x).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
SUT=${1:-$HERE/../site}
T=$(mktemp -d "${TMPDIR:-/tmp}/post-check-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
fails=0
check() { if [ "$2" = "$3" ]; then printf '%s\n' "PASS $1"; else printf '%s\n' "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }

BODY=$(awk '/^post_check\(\) \{$/ {p = 1} p {print} p && /^\}$/ {exit}' "$SUT")
check "the post_check body was found in the script (first line, last line)" "$(printf '%s\n' "$BODY" | sed -n '1p;$p' | tr '\n' ' ')" "post_check() { } "

mkdir -p "$T/root/deploy"
cat > "$T/root/deploy/doctor" << 'FAKE'
#!/bin/bash
printf '%s\n' "$*" >> "$FAKE_DIR/doctor.args"
env >> "$FAKE_DIR/doctor.env"
exit "${FAKE_RC:-0}"
FAKE
chmod 755 "$T/root/deploy/doctor"

# The bashes: /bin/bash, then each other bash on PATH, one per version string.
BASHES=""; SEEN=" "
for b in /bin/bash $(type -ap bash 2>/dev/null); do
  [ -x "$b" ] || continue
  v=$("$b" -c 'echo "$BASH_VERSION"') || continue
  case "$SEEN" in *" $v "*) continue ;; esac
  SEEN="$SEEN$v "; BASHES="$BASHES $b"
done
echo "bash versions under test:$SEEN"
TOK="tok1723hook${RANDOM}${RANDOM}"
n=0
# run <bash> [env assignments...]: post_check https://shop.example b-dosql "$TOK"; output in $T/out, status in $rc.
run() {
  local b=$1; shift
  n=$((n + 1)); FAKE_DIR="$T/f$n"; mkdir -p "$FAKE_DIR"; : > "$FAKE_DIR/doctor.args"; : > "$FAKE_DIR/doctor.env"
  env -u WOO_ACTIVE -u POST_CHECK -u OBJECT_CACHE_VERSIONS ROOT="$T/root" FAKE_DIR="$FAKE_DIR" TOKV="$TOK" "$@" \
    "$b" -c "set -u
$BODY
post_check https://shop.example b-dosql \"\$TOKV\"" > "$T/out" 2>&1
  rc=$?
}
line() { grep -cx -- "$1" "$FAKE_DIR/doctor.env"; } # line <exact env line> -> 0 or 1
for b in $BASHES; do
  v=$("$b" -c 'echo "${BASH_VERSINFO[0]}"')
  L="bash $v"
  run "$b"
  check "$L: the real post_check ran (no syntax error), the check was called once" "$rc/$(wc -l < "$FAKE_DIR/doctor.args" | tr -d ' ')/$(grep -c 'syntax error' "$T/out")" "0/1/0"
  check "$L: the check got --check and the origin" "$(cat "$FAKE_DIR/doctor.args")" "--check https://shop.example"
  check "$L: the token is NOT in the arguments" "$(grep -cF -- "$TOK" "$FAKE_DIR/doctor.args")" 0
  check "$L: the token IS in the environment of the check, as SPIKE_TOKEN" "$(line "SPIKE_TOKEN=$TOK")" 1
  check "$L: the token is not in the output" "$(grep -cF -- "$TOK" "$T/out")" 0
  check "$L: CHECK_KIND is the kind passed" "$(line CHECK_KIND=b-dosql)" 1
  check "$L: WOO_ACTIVE unset gives an empty WOO_ACTIVE" "$(line WOO_ACTIVE=)" 1
  check "$L: OBJECT_CACHE_VERSIONS unset reaches the check as empty, never as 1 (#1840: the doctor then reads the site's own setting)" "$(line OBJECT_CACHE_VERSIONS=)/$(line OBJECT_CACHE_VERSIONS=1)" "1/0"
  run "$b" WOO_ACTIVE=1; check "$L: WOO_ACTIVE=1 reaches the check as 1" "$rc/$(line WOO_ACTIVE=1)" "0/1"
  run "$b" WOO_ACTIVE=0; check "$L: WOO_ACTIVE=0 reaches the check as 0" "$rc/$(line WOO_ACTIVE=0)" "0/1"
  run "$b" WOO_ACTIVE=junk; check "$L: WOO_ACTIVE=junk reaches the check as empty" "$rc/$(line WOO_ACTIVE=)/$(line WOO_ACTIVE=junk)" "0/1/0"
  check "$L: #2377: the check is told VERSIONS_REQUIRED=1 (this door installs the table, so none is red)" "$(line VERSIONS_REQUIRED=1)" 1
  run "$b" OBJECT_CACHE_VERSIONS=0; check "$L: OBJECT_CACHE_VERSIONS=0 reaches the check as 0" "$(line OBJECT_CACHE_VERSIONS=0)" 1
  run "$b" POST_CHECK=0
  check "$L: POST_CHECK=0 skips the check, says so, and succeeds" "$rc/$(wc -l < "$FAKE_DIR/doctor.args" | tr -d ' ')/$(grep -c 'SKIPPED (POST_CHECK=0)' "$T/out")" "0/0/1"
  run "$b" FAKE_RC=1; check "$L: a red check makes post_check return 1" "$rc" 1
done
check "at least one bash ran the real function" "$([ "$n" -gt 0 ] && echo yes || echo no)" yes
printf '%s\n' "$fails failing case(s)"
exit "$fails"
