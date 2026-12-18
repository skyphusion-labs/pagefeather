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
if [ "\${1:-}" = clone ]; then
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
# The curl fetches of a github.com file: each carries --retry, --retry-all-errors and a connect timeout.
for spec in "$CI:raw.githubusercontent.com" "$ROOT/.github/workflows/workflow-lint.yml:github.com/rhysd/actionlint"; do
  f=${spec%%:*}; pat=${spec#*:}
  n=$(grep -c "curl .*$pat" "$f")
  good=$(grep "curl .*$pat" "$f" | grep -c -e '--retry [0-9]' | tr -d ' ')
  all=$(grep "curl .*$pat" "$f" | grep -c -e '--retry-all-errors')
  ct=$(grep "curl .*$pat" "$f" | grep -c -e '--connect-timeout')
  ok "$(basename "$f"): the curl of $pat is there (the control; $n found)" "$([ "$n" -ge 1 ] && echo 1 || echo 0)"
  ok "$(basename "$f"): every curl of $pat has --retry N, --retry-all-errors and --connect-timeout" "$([ "$good" = "$n" ] && [ "$all" = "$n" ] && [ "$ct" = "$n" ] && echo 1 || echo 0)" "n=$n retry=$good all=$all ct=$ct"
done

echo "$fails failed"
[ "$fails" = 0 ]
