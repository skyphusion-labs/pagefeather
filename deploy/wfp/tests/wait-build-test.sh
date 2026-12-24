#!/bin/bash
# Test of wait_build in deploy/wfp/lib.sh (issue #35 slice 5) against fake-build.py.
#   deploy/wfp/tests/wait-build-test.sh [another lib.sh]
# BUILD_WAIT 20 where the build must go live (a slow runner must not fail it), 4 for never; BUILD_EVICT_AFTER 1,
# BUILD_POLL_S 0.3. Cases:
#   flip-2       0  a re-upload flips /_build: no evict needed
#   evict-only   0  flips only after /_evict: wait_build calls it, then flips
#   evict-twice  0  the object comes back on the old build after the first /_evict: wait_build calls it again (#4105)
#   slow-boot    0  no build id while the new build boots: /_evict is NOT called again (#4105)
#   never        1  never flips: fails at BUILD_WAIT, last "old"
# Exits 0 only when every case gives what it must.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
LIB=${1:-$HERE/../lib.sh}
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# shellcheck disable=SC1090
. "$LIB"
fails=0
run() ( # run <mode> [BUILD_WAIT]: prints "<rc> <output>"
  rm -f "$T/port"
  python3 -I "$HERE/fake-build.py" "$T/port" "$1" >/dev/null 2>&1 & local pid=$!
  trap 'kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null' EXIT
  for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
  local out rc
  out=$(BUILD_WAIT=${2:-20} BUILD_EVICT_AFTER=1 BUILD_POLL_S=0.3 wait_build "http://127.0.0.1:$(cat "$T/port")" t new 2>&1); rc=$?
  echo "$rc|$out"
)
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
r=$(run flip-2);     ok "flip-2 -> 0 (${r#*|})"     "$([ "${r%%|*}" = 0 ] && echo 1 || echo 0)"
r=$(run evict-only); ok "evict-only -> 0, evict called (${r#*|})" "$([ "${r%%|*}" = 0 ] && printf '%s' "$r" | grep -q "calling /_evict" && echo 1 || echo 0)"
evicts() { printf '%s' "$1" | grep -c 'calling /_evict' || true; }
r=$(run evict-twice); ok "evict-twice -> 0, evict called twice (${r#*|})" "$([ "${r%%|*}" = 0 ] && [ "$(evicts "$r")" = 2 ] && echo 1 || echo 0)"
r=$(run slow-boot); ok "slow-boot -> 0, evict called once (${r#*|})" "$([ "${r%%|*}" = 0 ] && [ "$(evicts "$r")" = 1 ] && echo 1 || echo 0)"
# The default wait outlasts several evicts (#4105): one evict at 20 s and a limit of 60 s lost a good upload.
ok "the default BUILD_WAIT is 180 s in every place" "$(grep -q 'BUILD_WAIT:-180}' "$LIB" && ! grep 'BUILD_WAIT:-' "$LIB" | sed 's/BUILD_WAIT:-180}//g' | grep -q 'BUILD_WAIT:-' && echo 1 || echo 0)"
r=$(run never 4);      ok "never -> 1, last old (${r#*|})" "$([ "${r%%|*}" = 1 ] && printf '%s' "$r" | grep -q "did not go live" && echo 1 || echo 0)"
# The last evict leaves one interval before the limit (#4110): here the first, at 2 s, but none at 4 s of 5.
out=$(curl_cfg() { case "$*" in (*_build*) echo '{"build":"old"}' ;; esac; }; BUILD_WAIT=5 BUILD_EVICT_AFTER=2 BUILD_POLL_S=0.2 wait_build http://x.test t new 2>&1); rc=$?
ok "no evict without time left for it (rc $rc)" "$([ "$rc" = 1 ] && [ "$(evicts "$out")" = 1 ] && echo 1 || echo 0)"
out=$(curl_cfg() { case "$*" in (*_build*) echo '{"build":"old"}' ;; esac; }; BUILD_WAIT=0 BUILD_EVICT_AFTER=0 wait_build http://x.test t new 2>&1); rc=$?
ok "no evict in the pass that gives up (rc $rc)" "$([ "$rc" = 1 ] && [ "$(evicts "$out")" = 0 ] && echo 1 || echo 0)"
# Use a stub for DNS and connection failures so the tests do not depend on a resolver.
for probe in wait_build kind_a_wait_build; do
  for curl_code in 5 6 7; do
    out=$(curl_cfg() { return "$curl_code"; }; BUILD_WAIT=0 BUILD_EVICT_AFTER=0 "$probe" https://site.example.test fixture new 2>&1)
    rc=$?
    ok "$probe reports curl exit $curl_code as an unreachable build (rc $rc)" "$([ "$rc" = 4 ] && printf '%s' "$out" | grep -q 'could not reach' && ! printf '%s' "$out" | grep -q 'calling /_evict' && echo 1 || echo 0)"
  done
done
echo "$fails failing case(s)"
exit $fails
