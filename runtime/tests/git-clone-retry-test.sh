#!/bin/bash
# #3084: the CI fetches from github.com have a bounded retry.
#   bash runtime/tests/git-clone-retry-test.sh
# Offline. A stub `git` on PATH fails the first N `git clone` calls the way a dropped connection does (and leaves a half-made
# directory), then runs the real git against a local repository. Cases:
#   - two failures, then success: rc 0, three clones, the files are in <dest>, no half-made directory is left;
#   - a failure on every try: rc not 0 after exactly the allowed tries (never masked), <dest> absent, nothing left;
#   - the bounds: one try means one clone; a bad or out-of-range bound is refused with no clone at all; an existing <dest> is refused;
#   - the wiring: ci.yml and runtime/build.sh clone through git_clone_retry; the curl fetches of github.com files carry --retry.
# Runs under bash 3.2 (macOS /bin/bash) and bash 5.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1${3:+ :: $3}"; fails=$((fails + 1)); fi; }

T=$(mktemp -d "${TMPDIR:-/tmp}/git-clone-retry-test.XXXXXX") || exit 2
trap 'rm -rf "$T"' EXIT
REAL_GIT=$(command -v git)
mkdir -p "$T/src" "$T/stub"
( cd "$T/src" && "$REAL_GIT" init -q . && echo hello > f.txt && "$REAL_GIT" add f.txt \
  && "$REAL_GIT" -c user.name=t -c user.email=t@example.org -c core.hooksPath=/dev/null commit -q -m one ) || { echo "FAIL cannot make the source repo"; exit 2; }
cat > "$T/stub/git" <<STUB
#!/bin/bash
# Fails the first \$STUB_FAIL clone calls (a half-made target, a timeout message); otherwise the real git.
case " \$* " in *" clone "*) echo "\$*" >> "\${STUB_ARGV:-/dev/null}" ;; esac
if [ "\${1:-}" = clone ] || [ "\${3:-}" = clone ] || [ "\${5:-}" = clone ]; then
  n=\$(cat "\$STUB_COUNT" 2>/dev/null || echo 0); n=\$((n + 1)); echo "\$n" > "\$STUB_COUNT"
  if [ "\$n" -le "\${STUB_FAIL:-0}" ]; then
    eval "tgt=\\\${\$#}"; mkdir -p "\$tgt/.git"; echo partial > "\$tgt/.git/HEAD"
    echo "fatal: unable to access 'https://github.com/x/y/': Connection timed out after 300003 milliseconds" >&2
    exit 128
  fi
fi
exec "$REAL_GIT" "\$@"
STUB
chmod +x "$T/stub/git"

# run <fail count> <env words...> -- <dest>: runs git_clone_retry in a fresh shell with the stub first on PATH.
run() {
  local nfail=$1; shift
  rm -f "$T/count"
  ( export STUB_FAIL="$nfail" STUB_COUNT="$T/count" PATH="$T/stub:$PATH" GIT_CLONE_DELAY_S=0; export "$@"; . "$ROOT/runtime/git-clone-retry.sh" && git_clone_retry "file://$T/src" "$T/out/$DEST" ) >"$T/log" 2>&1
  RC=$?
  CALLS=$(cat "$T/count" 2>/dev/null || echo 0)
  LEFT=$(find "$T/out" -name '*.try.*' 2>/dev/null | wc -l | tr -d ' ')
}

# #3092 review item 3: every clone carries a low-speed limit, so a stalled transfer ends even where no timeout command exists.
rm -f "$T/argv"; export STUB_ARGV="$T/argv"
DEST=lim; run 0 GIT_CLONE_TRIES=1
ok "every clone has -c http.lowSpeedLimit=1000 and -c http.lowSpeedTime=60 (a bound with no timeout command)" "$(grep -q 'http.lowSpeedLimit=1000' "$T/argv" && grep -q 'http.lowSpeedTime=60' "$T/argv" && echo 1 || echo 0)" "$(cat "$T/argv" 2>/dev/null)"
unset STUB_ARGV
DEST=a; run 2 GIT_CLONE_TRIES=4
ok "two failures then success: rc 0" "$([ "$RC" = 0 ] && echo 1 || echo 0)" "rc=$RC"
ok "two failures then success: three clones" "$([ "$CALLS" = 3 ] && echo 1 || echo 0)" "calls=$CALLS"
ok "two failures then success: the files are in the destination" "$([ -f "$T/out/a/f.txt" ] && [ -d "$T/out/a/.git" ] && echo 1 || echo 0)"
ok "two failures then success: no half-made directory is left" "$([ "$LEFT" = 0 ] && echo 1 || echo 0)" "left=$LEFT"
ok "two failures then success: git's own failure text was shown" "$(grep -q 'Connection timed out' "$T/log" && echo 1 || echo 0)"

DEST=b; run 99 GIT_CLONE_TRIES=4
ok "a failure on every try: rc is not 0 (never masked)" "$([ "$RC" != 0 ] && echo 1 || echo 0)" "rc=$RC"
ok "a failure on every try: exactly 4 clones" "$([ "$CALLS" = 4 ] && echo 1 || echo 0)" "calls=$CALLS"
ok "a failure on every try: the destination does not exist" "$([ ! -e "$T/out/b" ] && echo 1 || echo 0)"
ok "a failure on every try: nothing is left behind" "$([ "$LEFT" = 0 ] && echo 1 || echo 0)" "left=$LEFT"

DEST=i; run 3 GIT_CLONE_NOOP=1
ok "the shipped default allows 4 tries: three failures then success, rc 0, 4 clones" "$([ "$RC" = 0 ] && [ "$CALLS" = 4 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
DEST=j; run 99 GIT_CLONE_NOOP=1
ok "the shipped default stops at 4 tries: rc not 0, 4 clones" "$([ "$RC" != 0 ] && [ "$CALLS" = 4 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"

DEST=c; run 99 GIT_CLONE_TRIES=1
ok "GIT_CLONE_TRIES=1: one clone, rc not 0" "$([ "$CALLS" = 1 ] && [ "$RC" != 0 ] && echo 1 || echo 0)" "calls=$CALLS rc=$RC"

DEST=d; run 0 GIT_CLONE_TRIES=9
ok "GIT_CLONE_TRIES=9 is refused (rc 2, no clone)" "$([ "$RC" = 2 ] && [ "$CALLS" = 0 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
DEST=e; run 0 GIT_CLONE_TRIES=abc
ok "GIT_CLONE_TRIES=abc is refused (rc 2, no clone)" "$([ "$RC" = 2 ] && [ "$CALLS" = 0 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
DEST=f; run 0 GIT_CLONE_DELAY_S=21
ok "GIT_CLONE_DELAY_S=21 is refused (rc 2, no clone)" "$([ "$RC" = 2 ] && [ "$CALLS" = 0 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"

DEST=z1; run 0 GIT_CLONE_TRIES=08
ok "GIT_CLONE_TRIES=08 (leading zero, octal in Bash) is refused: rc 2, no clone" "$([ "$RC" = 2 ] && [ "$CALLS" = 0 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
DEST=z2; run 0 GIT_CLONE_DELAY_S=010
ok "GIT_CLONE_DELAY_S=010 (leading zero) is refused: rc 2, no clone" "$([ "$RC" = 2 ] && [ "$CALLS" = 0 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
DEST=z3; run 0 GIT_CLONE_TIMEOUT_S=020
ok "GIT_CLONE_TIMEOUT_S=020 (leading zero) is refused: rc 2, no clone" "$([ "$RC" = 2 ] && [ "$CALLS" = 0 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"

mkdir -p "$T/out/g"
DEST=g; run 0 GIT_CLONE_TRIES=4
ok "an existing destination is refused (rc 2, no clone)" "$([ "$RC" = 2 ] && [ "$CALLS" = 0 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"

# Run as a script, not sourced.
rm -f "$T/count"
STUB_FAIL=1 STUB_COUNT="$T/count" PATH="$T/stub:$PATH" GIT_CLONE_DELAY_S=0 bash "$ROOT/runtime/git-clone-retry.sh" "file://$T/src" "$T/out/h" >"$T/log" 2>&1
rc=$?
ok "run as a script: one failure then success, rc 0, two clones" "$([ "$rc" = 0 ] && [ "$(cat "$T/count")" = 2 ] && [ -f "$T/out/h/f.txt" ] && echo 1 || echo 0)" "rc=$rc"

# The wiring.
CI="$ROOT/.github/workflows/ci.yml"
nstep=$(grep -c '^      - name: Fetch the SQLite driver$' "$CI")
nbare=$(grep -cE '^[[:space:]]*git clone ' "$CI")
nretry=$(grep -cE '^[[:space:]]*git_clone_retry https://github\.com/WordPress/sqlite-database-integration runtime/build/cache/sqlite-database-integration$' "$CI")
nsrc=$(grep -cE '^[[:space:]]*\. runtime/git-clone-retry\.sh$' "$CI")
ok "ci.yml has Fetch the SQLite driver steps (the control: the count is not 0; got $nstep)" "$([ "$nstep" -ge 1 ] && echo 1 || echo 0)"
ok "ci.yml: no step runs a bare git clone ($nbare found)" "$([ "$nbare" = 0 ] && echo 1 || echo 0)"
ok "ci.yml: every Fetch the SQLite driver step clones through git_clone_retry ($nretry of $nstep)" "$([ "$nretry" = "$nstep" ] && echo 1 || echo 0)"
ok "ci.yml: every one of them sources runtime/git-clone-retry.sh ($nsrc of $nstep)" "$([ "$nsrc" = "$nstep" ] && echo 1 || echo 0)"
ok "runtime/build.sh clones through git_clone_retry" "$(grep -qE '^[[:space:]]*git_clone_retry https://github\.com/WordPress/sqlite-database-integration ' "$ROOT/runtime/build.sh" && ! grep -qE '^[[:space:]]*git clone ' "$ROOT/runtime/build.sh" && echo 1 || echo 0)"
# The curl fetches of a github.com file: each carries --retry N (N from 1 to 9), --retry-all-errors, --connect-timeout, --max-time and
# --retry-max-time, and the numbers keep one file's worst case small: --max-time 60 or less, --retry-max-time 120 or less.
for spec in "$CI:raw.githubusercontent.com" "$ROOT/.github/workflows/workflow-lint.yml:github.com/rhysd/actionlint"; do
  f=${spec%%:*}; pat=${spec#*:}
  n=$(grep -c "curl .*$pat" "$f")
  ok "$(basename "$f"): the curl of $pat is there (the control; $n found)" "$([ "$n" -ge 1 ] && echo 1 || echo 0)"
  while IFS= read -r line; do
    good=1
    for opt in '--retry [0-9]+' '--max-time [0-9]+' '--retry-max-time [0-9]+' '--connect-timeout [0-9]+'; do
      [ "$(printf '%s\n' "$line" | grep -oE -e "$opt( |$)" | wc -l | tr -d ' ')" = 1 ] || good=0   # curl obeys the LAST one: exactly one of each
    done
    printf '%s\n' "$line" | grep -qE -e '--retry [1-9]( |$)' || good=0
    printf '%s\n' "$line" | grep -q -e '--retry-all-errors' || good=0
    printf '%s\n' "$line" | grep -qE -e '--connect-timeout [0-9]+' || good=0
    mt=$(printf '%s\n' "$line" | sed -n 's/.*--max-time \([0-9][0-9]*\).*/\1/p')
    rm_=$(printf '%s\n' "$line" | sed -n 's/.*--retry-max-time \([0-9][0-9]*\).*/\1/p')
    { [ -n "$mt" ] && [ "$mt" -ge 1 ] && [ "$mt" -le 60 ]; } || good=0
    { [ -n "$rm_" ] && [ "$rm_" -ge 1 ] && [ "$rm_" -le 120 ]; } || good=0
    ok "$(basename "$f"): the curl of $pat has --retry 1-9, --retry-all-errors, --connect-timeout, --max-time <= 60, --retry-max-time <= 120" "$good" "$line"
  done < <(grep "curl .*$pat" "$f")
done
# The control of the checker: a line with --retry 0, or with no --max-time, is refused by the same tests.
for bad in 'curl -q -fsSL --retry 0 --retry-all-errors --connect-timeout 10 --max-time 30 --retry-max-time 90 x raw.githubusercontent.com' \
           'curl -q -fsSL --retry 3 --retry-all-errors --connect-timeout 10 --retry-max-time 90 x raw.githubusercontent.com' \
           'curl -q -fsSL --retry 3 --retry 0 --retry-all-errors --connect-timeout 10 --max-time 30 --retry-max-time 90 x raw.githubusercontent.com' \
           'curl -q -fsSL --retry 3 --retry-all-errors --connect-timeout 10 --max-time 30 --max-time 600 --retry-max-time 90 x raw.githubusercontent.com'; do
  good=1
  for opt in '--retry [0-9]+' '--max-time [0-9]+'; do
    [ "$(printf '%s\n' "$bad" | grep -oE -e "$opt( |$)" | wc -l | tr -d ' ')" = 1 ] || good=0
  done
  printf '%s\n' "$bad" | grep -qE -e '--retry [1-9]( |$)' || good=0
  mt=$(printf '%s\n' "$bad" | sed -n 's/.*--max-time \([0-9][0-9]*\).*/\1/p'); [ -n "$mt" ] || good=0
  ok "the checker refuses: ${bad:0:60}..." "$([ "$good" = 0 ] && echo 1 || echo 0)"
done

# #3092 round 2: with no `timeout` or `gtimeout` on PATH (macOS), GIT_CLONE_TIMEOUT_S is still obeyed: a watchdog ends a git that hangs,
# the try counts as failed (status 124) and is retried. PATH holds only symlinks to the tools the function uses, plus a stub git.
NT="$T/nt"; mkdir -p "$NT"
for tool in mktemp mv rm mkdir dirname sleep pkill kill cat date; do
  src=$(command -v "$tool" 2>/dev/null) && [ -x "$src" ] && ln -sf "$src" "$NT/$tool"
done
cat > "$NT/git" <<STUB
#!/bin/bash
# A hang on the first STUB_HANG clones (a unique sleep so the test can look for a leftover), then the real git.
case " \$* " in *" clone "*)
  n=\$(cat "\$STUB_COUNT" 2>/dev/null || echo 0); n=\$((n + 1)); echo "\$n" > "\$STUB_COUNT"
  if [ "\$n" -le "\${STUB_HANG:-0}" ]; then exec sleep 297; fi ;;
esac
exec "$REAL_GIT" "\$@"
STUB
chmod +x "$NT/git"
ok "the control: timeout and gtimeout are not on the test's PATH" "$(PATH="$NT" command -v timeout gtimeout >/dev/null 2>&1 && echo 0 || echo 1)"
BASH_BIN=$(command -v bash)
# nt_run <hang count> <tries> <dest>: a hard outer limit of 40 s stops a watchdog that does not work.
nt_run() {
  rm -f "$T/count"; S0=$(date +%s)
  ( PATH="$NT" STUB_HANG="$1" STUB_COUNT="$T/count" GIT_CLONE_TRIES="$2" GIT_CLONE_DELAY_S=0 GIT_CLONE_TIMEOUT_S=2 \
      "$BASH_BIN" -c ". '$ROOT/runtime/git-clone-retry.sh' && git_clone_retry 'file://$T/src' '$T/out/$3'" ) >"$T/log" 2>&1 &
  P=$!
  ( sleep 40; kill -9 "$P" 2>/dev/null; pkill -f "sleep 297" 2>/dev/null ) >/dev/null 2>&1 &
  W=$!
  wait "$P"; RC=$?
  kill "$W" 2>/dev/null; wait "$W" 2>/dev/null
  EL=$(( $(date +%s) - S0 )); CALLS=$(cat "$T/count" 2>/dev/null || echo 0)
}
nt_run 99 2 w1
ok "no timeout command, git hangs on every try: rc not 0 after exactly 2 tries, each cut near the 2 s limit (took ${EL} s)" "$([ "$RC" != 0 ] && [ "$RC" != 137 ] && [ "$CALLS" = 2 ] && [ "$EL" -lt 15 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS el=$EL"
ok "no timeout command: nothing is left behind (no half-made directory, no stray hung git)" "$([ ! -e "$T/out/w1" ] && [ "$(find "$T/out" -name '*.try.*' | wc -l | tr -d ' ')" = 0 ] && ! pgrep -f 'sleep 297' >/dev/null 2>&1 && echo 1 || echo 0)"
nt_run 1 4 w2
ok "no timeout command: one hang then success: rc 0 after 2 clones, the files are there" "$([ "$RC" = 0 ] && [ "$CALLS" = 2 ] && [ -f "$T/out/w2/f.txt" ] && [ "$EL" -lt 15 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS el=$EL"
nt_run 0 4 w3
ok "no timeout command: a clone that does not hang passes at once, and no watchdog is left" "$([ "$RC" = 0 ] && [ "$CALLS" = 1 ] && [ "$EL" -lt 5 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS el=$EL"

echo "$fails failed"
[ "$fails" = 0 ]
