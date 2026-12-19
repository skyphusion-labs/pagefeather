#!/bin/bash
# #3092 review: retry_bounded (deploy/lib/retry.sh) refuses a count or a delay that is not a plain integer in range, and never loops
# past its bound. A typo in TF_INIT_TRIES used to make the "attempt >= tries" test fail every loop: a persistent failure retried forever.
#   bash deploy/tests/retry-bounded-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1${3:+ :: $3}"; fails=$((fails + 1)); fi; }
# shellcheck source=../lib/retry.sh
. "$ROOT/deploy/lib/retry.sh"
export RETRY_SLEEP=true
# The runaway guard lives in the callee, so a loop that never ends is cut at 50 calls (a subshell's variables are not seen here: count in a file).
CNT=$(mktemp "${TMPDIR:-/tmp}/rb.XXXXXX"); trap 'rm -f "$CNT"' EXIT
cmd_fail() { n=$(($(cat "$CNT") + 1)); echo "$n" > "$CNT"; [ "$n" -lt 50 ] || exit 99; return 7; }
cmd_flaky6() { n=$(($(cat "$CNT") + 1)); echo "$n" > "$CNT"; [ "$n" -lt 50 ] || exit 99; [ "$n" -ge 6 ]; }
run() { echo 0 > "$CNT"; ( retry_bounded "$1" "$2" "$3" ) >/dev/null 2>&1; RC=$?; CALLS=$(cat "$CNT"); }

run 4 0 cmd_fail
ok "valid: a failing command stops after exactly 4 calls, rc 7" "$([ "$RC" = 7 ] && [ "$CALLS" = 4 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
run 4 0 cmd_flaky6
ok "valid: a command that works on call 6 is NOT reached with 4 tries (rc 6 is the last status)" "$([ "$RC" != 0 ] && [ "$CALLS" = 4 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
for bad in typo "" -1 1.5 0 7 99 "4 5" 00 04 08 010 007; do
  run "$bad" 0 cmd_flaky6
  ok "tries='$bad' is refused: rc 2 and the command never runs" "$([ "$RC" = 2 ] && [ "$CALLS" = 0 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
done
for bad in typo "" -1 21 1.5 00 05 08 010 0000; do
  run 4 "$bad" cmd_fail
  ok "delay='$bad' is refused: rc 2 and the command never runs" "$([ "$RC" = 2 ] && [ "$CALLS" = 0 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
done
# Bash reads a leading zero as octal: 08 aborts the arithmetic, 010 is 8. They are refused, a plain 0 delay is not.
run 4 0 cmd_fail
ok "a plain 0 delay is accepted" "$([ "$RC" = 7 ] && [ "$CALLS" = 4 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
run 6 0 cmd_flaky6
ok "the top of the range (6 tries) is accepted and the sixth call passes" "$([ "$RC" = 0 ] && [ "$CALLS" = 6 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
echo "$fails failed"
[ "$fails" = 0 ]
