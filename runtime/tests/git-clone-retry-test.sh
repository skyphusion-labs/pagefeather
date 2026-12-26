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
  ( unset CI; export STUB_FAIL="$nfail" STUB_COUNT="$T/count" PATH="$T/stub:$PATH" GIT_CLONE_DELAY_S=0; export "$@"; . "$ROOT/runtime/git-clone-retry.sh" && git_clone_retry "file://$T/src" "$T/out/$DEST" ) >"$T/log" 2>&1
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
env -u CI STUB_FAIL=1 STUB_COUNT="$T/count" PATH="$T/stub:$PATH" GIT_CLONE_DELAY_S=0 bash "$ROOT/runtime/git-clone-retry.sh" "file://$T/src" "$T/out/h" >"$T/log" 2>&1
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
# curl obeys the LAST of a repeated option, and takes `--opt N` with any white space, or `--opt=N`. So the one function below counts each
# option in both spellings (exactly one is allowed) and reads its value; real lines and control lines go through it.
curl_opt_count() { printf '%s\n' "$1" | grep -oE -e "$2([[:space:]]+|=)[0-9]+" | wc -l | tr -d ' '; }
curl_opt_val() { printf '%s\n' "$1" | sed -nE "s/.*$2([[:space:]]+|=)([0-9]+).*/\2/p"; }
# curl_good <line>: 0 when the line meets every rule.
curl_good() {
  local line=$1 o v tok
  # Bash removes shell quotes before curl sees the words: `"-m" 0` is `-m 0`. So strip them first and judge the words curl gets.
  line=${line//\"/}; line=${line//\'/}
  # curl's short options override the long ones (a trailing `-m 0` beats `--max-time 30`), and a long option may be an abbreviation or
  # come from a config file. So every option word on the line must be on this allowlist: no other short option, no abbreviation, no -K.
  set -f
  for tok in $line; do
    case $tok in
      -q | -fsSL | -o) ;;
      --retry | --retry=* | --retry-all-errors | --retry-delay | --retry-delay=* | --retry-max-time | --retry-max-time=* | --connect-timeout | --connect-timeout=* | --max-time | --max-time=*) ;;
      -*) set +f; return 1 ;;
    esac
  done
  set +f
  [ "$(printf '%s\n' "$line" | grep -oE -e '--retry-all-errors([[:space:]]|$)' | wc -l | tr -d ' ')" = 1 ] || return 1
  for o in --retry --max-time --retry-max-time --connect-timeout; do
    [ "$(curl_opt_count "$line" "$o")" = 1 ] || return 1
  done
  printf '%s\n' "$line" | grep -qE -e '--retry-all-errors([[:space:]]|$)' || return 1
  v=$(curl_opt_val "$line" --retry); [ -n "$v" ] && [ "$v" -ge 1 ] && [ "$v" -le 9 ] || return 1
  v=$(curl_opt_val "$line" --max-time); [ -n "$v" ] && [ "$v" -ge 1 ] && [ "$v" -le 60 ] || return 1
  v=$(curl_opt_val "$line" --retry-max-time); [ -n "$v" ] && [ "$v" -ge 1 ] && [ "$v" -le 120 ] || return 1
  return 0
}
# #4693: ci.yml gets the pinned WordPress files through tests/ci/wp-includes-fetch.sh, so the rule reads the curl there. Its line names
# the file as $base/, so base= is held to the host; ci.yml has to run the script, and has no raw.githubusercontent.com curl of its own.
WPF="$ROOT/tests/ci/wp-includes-fetch.sh"
ok "wp-includes-fetch.sh: base= is on raw.githubusercontent.com (the control)" "$(grep -qE '^base=https://raw\.githubusercontent\.com/' "$WPF" && echo 1 || echo 0)"
ok "ci.yml runs tests/ci/wp-includes-fetch.sh" "$(grep -qE '^ *run: bash tests/ci/wp-includes-fetch\.sh ' "$CI" && echo 1 || echo 0)"
ok "ci.yml has no curl of raw.githubusercontent.com outside that script" "$(grep -q 'curl .*raw\.githubusercontent\.com' "$CI" && echo 0 || echo 1)"
for spec in "$WPF:\$base/" "$ROOT/.github/workflows/workflow-lint.yml:github.com/rhysd/actionlint"; do
  f=${spec%%:*}; pat=${spec#*:}
  n=$(grep -c "curl .*$pat" "$f")
  ok "$(basename "$f"): the curl of $pat is there (the control; $n found)" "$([ "$n" -ge 1 ] && echo 1 || echo 0)"
  while IFS= read -r line; do
    curl_good "$line" && good=1 || good=0
    ok "$(basename "$f"): the curl of $pat has one --retry 1-9, --retry-all-errors, one --connect-timeout, one --max-time <= 60, one --retry-max-time <= 120" "$good" "$line"
  done < <(grep "curl .*$pat" "$f")
done
# The controls of the checker (the same function): a good line passes, each of these is refused.
G='--retry-all-errors --connect-timeout 10 --max-time 30 --retry-max-time 90 x raw.githubusercontent.com'
curl_good "curl -q -fsSL --retry 3 $G" && r=1 || r=0
ok "the checker accepts a good line" "$r"
for bad in "curl -q -fsSL --retry 0 $G" "curl -q -fsSL --retry 3 --retry 0 $G" "curl -q -fsSL --retry 3 --retry  0 $G" "curl -q -fsSL --retry 3 --retry=0 $G" \
           "curl -q -fsSL --retry=0 $G" "curl -q -fsSL --retry  0 $G" "curl -q -fsSL --retry 3 $G --max-time 600" "curl -q -fsSL --retry 3 $G --max-time  600" \
           "curl -q -fsSL --retry 3 $G -m 0" "curl -q -fsSL --retry 3 $G \"-m\" 0" "curl -q -fsSL --retry 3 $G '-m' 0" "curl -q -fsSL --retry 3 $G -m0" "curl -q -fsSLm0 --retry 3 $G" "curl -q -fsSL --retry 3 $G -K cfg" "curl -q -fsSL --retry 3 $G --config cfg" \
           "curl -q -fsSL --retry 3 $G --max 0" "curl -q -fsSL --retry 3 $G --retry-all-errors" "curl -q -fsSL --retry 3 --retry-all-errors --retry-all-errors --connect-timeout 10 --max-time 30 --retry-max-time 90 x" \
           "curl -q -fsSL --retry 3 $G --max-time=600" "curl -q -fsSL --retry 3 $G --retry-max-time 900" \
           'curl -q -fsSL --retry 3 --retry-all-errors --connect-timeout 10 --retry-max-time 90 x raw.githubusercontent.com' \
           'curl -q -fsSL --retry 3 --retry-all-errors --max-time 30 --retry-max-time 90 x raw.githubusercontent.com' \
           "curl -q -fsSL --retry 3 --connect-timeout 10 --max-time 30 --retry-max-time 90 x raw.githubusercontent.com"; do
  curl_good "$bad" && r=0 || r=1
  ok "the checker refuses: ${bad:0:78}" "$r"
done
# The spellings with white space or = that are fine are read right: a tab, and --opt=N.
curl_good "$(printf 'curl -q --retry\t3 --retry-all-errors --connect-timeout=10 --max-time=30 --retry-max-time 90 x')" && r=1 || r=0
ok "the checker reads a tab and the --opt=N form (one of each is accepted)" "$r"

# #3092 round 4: with no `timeout` or `gtimeout` on PATH (macOS, or a bare image) the clone has only git's low-speed limit. Under CI
# (CI is set, as on GitHub runners) that is REFUSED (rc 2, git never runs); off CI it prints one warning line and clones.
# PATH holds only symlinks to the tools the function uses, plus a stub git that counts its clone calls and runs the real git.
NT="$T/nt"; mkdir -p "$NT"
for tool in mktemp mv rm mkdir dirname sleep cat; do
  src=$(command -v "$tool" 2>/dev/null) && [ -x "$src" ] && ln -sf "$src" "$NT/$tool"
done
cat > "$NT/git" <<STUB
#!/bin/bash
case " \$* " in *" clone "*) n=\$(cat "\$STUB_COUNT" 2>/dev/null || echo 0); echo \$((n + 1)) > "\$STUB_COUNT" ;; esac
exec "$REAL_GIT" "\$@"
STUB
chmod +x "$NT/git"
ok "the control: timeout and gtimeout are not on the test's PATH" "$(PATH="$NT" command -v timeout gtimeout >/dev/null 2>&1 && echo 0 || echo 1)"
BASH_BIN=$(command -v bash); ENV_BIN=$(command -v env)
# nt_run <dest> <env words...>: git_clone_retry with the hidden-timeout PATH.
nt_run() {
  local dest=$1; shift
  rm -f "$T/count"
  "$ENV_BIN" -u CI "$@" PATH="$NT" STUB_COUNT="$T/count" GIT_CLONE_TRIES=2 GIT_CLONE_DELAY_S=0 \
    "$BASH_BIN" -c ". '$ROOT/runtime/git-clone-retry.sh' && git_clone_retry 'file://$T/src' '$T/out/$dest'" >"$T/log" 2>&1
  RC=$?
  CALLS=$(cat "$T/count" 2>/dev/null || echo 0)
}
nt_run n1 CI=true
ok "no timeout command and CI=true: refused, rc 2" "$([ "$RC" = 2 ] && echo 1 || echo 0)" "rc=$RC"
ok "no timeout command and CI=true: git never ran (stub clone count 0)" "$([ "$CALLS" = 0 ] && [ ! -e "$T/out/n1" ] && echo 1 || echo 0)" "calls=$CALLS"
ok "no timeout command and CI=true: the message says why" "$(grep -q 'no timeout or gtimeout command and CI is set' "$T/log" && echo 1 || echo 0)" "$(cat "$T/log")"
nt_run n2
ok "no timeout command, CI unset: clones, rc 0, the files are there" "$([ "$RC" = 0 ] && [ "$CALLS" = 1 ] && [ -f "$T/out/n2/f.txt" ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
ok "no timeout command, CI unset: exactly one warning line about git's low-speed limit" "$([ "$(grep -c "no timeout command; this clone is bounded only by git's low-speed limit" "$T/log")" = 1 ] && echo 1 || echo 0)" "$(cat "$T/log")"
nt_run n3 CI=
ok "no timeout command, CI set but empty counts as unset: clones" "$([ "$RC" = 0 ] && [ "$CALLS" = 1 ] && echo 1 || echo 0)" "rc=$RC calls=$CALLS"
# The timeout stub LOGS its args. Each clone must go through it, with the configured limit as its first argument and git after it.
# (a) `timeout` on PATH; (b) only `gtimeout` on PATH. A try that skips the wrapper leaves no line, so the count would be short.
for kind in timeout gtimeout; do
  TD="$T/lim-$kind"; mkdir -p "$TD"; cp -P "$NT"/* "$TD/"
  printf '#!/bin/bash\necho "$*" >> "$STUB_TLOG"\nshift\nexec "$@"\n' > "$TD/$kind"; chmod +x "$TD/$kind"
  rm -f "$T/count" "$T/tlog"
  # git fails twice (a stub that counts and fails the clone, then the real git), so there are 3 tries.
  cat > "$TD/git" <<STUB
#!/bin/bash
case " \$* " in *" clone "*)
  n=\$(cat "\$STUB_COUNT" 2>/dev/null || echo 0); n=\$((n + 1)); echo "\$n" > "\$STUB_COUNT"
  if [ "\$n" -le 2 ]; then for tgt; do :; done; mkdir -p "\$tgt/.git"; echo "fatal: unable to access: Connection timed out" >&2; exit 128; fi ;;
esac
exec "$REAL_GIT" "\$@"
STUB
  chmod +x "$TD/git"
  "$ENV_BIN" -u CI PATH="$TD" STUB_COUNT="$T/count" STUB_TLOG="$T/tlog" GIT_CLONE_TRIES=4 GIT_CLONE_DELAY_S=0 GIT_CLONE_TIMEOUT_S=37 \
    "$BASH_BIN" -c ". '$ROOT/runtime/git-clone-retry.sh' && git_clone_retry 'file://$T/src' '$T/out/L$kind'" >"$T/log" 2>&1
  rc=$?
  nl=$(wc -l < "$T/tlog" 2>/dev/null | tr -d ' ' || echo 0)
  good=$(grep -c '^37 git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 clone ' "$T/tlog" 2>/dev/null || true)
  ok "$kind on PATH: 3 tries, each one went through $kind with limit 37 and git after it (log lines $nl, good $good)" "$([ "$rc" = 0 ] && [ "$(cat "$T/count")" = 3 ] && [ "$nl" = 3 ] && [ "$good" = 3 ] && [ -f "$T/out/L$kind/f.txt" ] && echo 1 || echo 0)" "rc=$rc $(cat "$T/tlog" 2>/dev/null)"
done

# With a timeout command present there is no warning and no refusal, even under CI.
mkdir -p "$T/wt"; cp -P "$NT"/* "$T/wt/"; printf '#!/bin/bash\nshift\nexec "$@"\n' > "$T/wt/timeout"; chmod +x "$T/wt/timeout"
rm -f "$T/count"
"$ENV_BIN" CI=true PATH="$T/wt" STUB_COUNT="$T/count" GIT_CLONE_TRIES=1 "$BASH_BIN" -c ". '$ROOT/runtime/git-clone-retry.sh' && git_clone_retry 'file://$T/src' '$T/out/w1'" >"$T/log" 2>&1
rc=$?
ok "a timeout command on PATH and CI=true: clones with no warning" "$([ "$rc" = 0 ] && [ -f "$T/out/w1/f.txt" ] && ! grep -q 'low-speed' "$T/log" && echo 1 || echo 0)" "rc=$rc $(cat "$T/log")"

echo "$fails failed"
[ "$fails" = 0 ]
