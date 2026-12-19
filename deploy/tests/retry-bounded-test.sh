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
# retry_limit_words <seconds>: the words that put a per-try limit in front of a command. `timeout N` or `gtimeout N`; under CI with
# neither, rc 2 and no words (CI never runs an unbounded try); off CI with neither, a warning on stderr and no words; a bad value, rc 2.
# PATH holds only symlinks to the tools the function needs, so timeout and gtimeout are hidden unless a stub is put there.
NT=$(mktemp -d "${TMPDIR:-/tmp}/rb-nt.XXXXXX"); trap 'rm -f "$CNT"; rm -rf "$NT"' EXIT
for tool in cat; do src=$(command -v "$tool") && ln -sf "$src" "$NT/$tool"; done
mkdir -p "$NT/none" "$NT/t" "$NT/g"; cp -P "$NT"/cat "$NT/none/" 2>/dev/null; cp -P "$NT"/cat "$NT/t/"; cp -P "$NT"/cat "$NT/g/"
printf '#!/bin/bash\nexec "$@"\n' > "$NT/t/timeout"; cp "$NT/t/timeout" "$NT/g/gtimeout"; chmod +x "$NT/t/timeout" "$NT/g/gtimeout"
BASH_BIN=$(command -v bash); ENV_BIN=$(command -v env)
lw() { # lw <path dir> <env words> -- <value>: sets RC, OUT (stdout) and ERR (stderr)
  local d=$1 e=$2 v=$3
  OUT=$("$ENV_BIN" -u CI $e PATH="$NT/$d" "$BASH_BIN" -c ". '$ROOT/deploy/lib/retry.sh'; retry_limit_words '$v'" 2>"$NT/err"); RC=$?; ERR=$(cat "$NT/err")
}
lw t "" 180
ok "timeout on PATH: prints 'timeout 180', rc 0" "$([ "$RC" = 0 ] && [ "$OUT" = "timeout 180" ] && echo 1 || echo 0)" "rc=$RC out=$OUT"
lw g "" 90
ok "only gtimeout on PATH: prints 'gtimeout 90', rc 0" "$([ "$RC" = 0 ] && [ "$OUT" = "gtimeout 90" ] && echo 1 || echo 0)" "rc=$RC out=$OUT"
lw t "CI=true" 180
ok "timeout on PATH under CI: still fine" "$([ "$RC" = 0 ] && [ "$OUT" = "timeout 180" ] && echo 1 || echo 0)" "rc=$RC out=$OUT"
lw none "CI=true" 180
ok "neither command under CI=true: refused, rc 2, no words" "$([ "$RC" = 2 ] && [ -z "$OUT" ] && echo 1 || echo 0)" "rc=$RC out=$OUT err=$ERR"
lw none "" 180
ok "neither command off CI: rc 0, no words, one warning" "$([ "$RC" = 0 ] && [ -z "$OUT" ] && [ "$(printf '%s\n' "$ERR" | grep -c 'no timeout')" = 1 ] && echo 1 || echo 0)" "rc=$RC out=$OUT err=$ERR"
for bad in typo "" -1 29 901 0180 1.5; do
  lw t "" "$bad"
  ok "limit '$bad' is refused: rc 2, no words" "$([ "$RC" = 2 ] && [ -z "$OUT" ] && echo 1 || echo 0)" "rc=$RC out=$OUT"
done
# A real limit, where a timeout command exists (CI has one; macOS has none, so this is a loud SKIP there, not a pass).
if command -v timeout >/dev/null 2>&1 || command -v gtimeout >/dev/null 2>&1; then
  TO=$(command -v timeout || command -v gtimeout)
  echo 0 > "$CNT"
  S0=$(date +%s); ( retry_bounded 2 0 "$TO" 1 bash -c "n=\$(( \$(cat '$CNT') + 1 )); echo \$n > '$CNT'; sleep 20" ) >/dev/null 2>&1; RC=$?; EL=$(( $(date +%s) - S0 ))
  ok "a stalled try is cut at the limit and retried: rc 124 after exactly 2 tries in under 10 s (took $EL s)" "$([ "$RC" = 124 ] && [ "$(cat "$CNT")" = 2 ] && [ "$EL" -lt 10 ] && echo 1 || echo 0)" "rc=$RC calls=$(cat "$CNT")"
else
  echo "SKIP the real-timeout stall check: no timeout or gtimeout on this machine (CI has one and runs it)"
fi
echo "$fails failed"
[ "$fails" = 0 ]
