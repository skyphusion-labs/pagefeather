#!/bin/bash
# #3140: every CI terraform init path runs each try under a per-try time limit (retry_limit_words, deploy/lib/retry.sh; #3092).
# A bounded attempt count alone lets a stalled try use the whole job. Three paths predate #3092:
#   deploy/tests/tf-warm-cache.sh (two inits: the mirror try and the registry tries), deploy/tests/tf-lock-platforms-test.sh,
#   deploy/lib/tf-init.sh (two init lines; run in CI by tftest-roots-test.sh).
# This test reads each file and fails when any of these is missing:
#   1. a line that takes the limit words WITH their status, and passes that status on:  VAR=$(retry_limit_words ...) || { rc=$?; ...; exit "$rc"; }   or   || return 2
#      (exit 2 stays exit 2: a refusal is not a plain failure)
#   2. EVERY command line that runs `terraform init` or `terraform providers lock` puts the words in front:  ... $VAR terraform ...
#      The number of such lines must also equal the expected count, so a new unbounded line cannot hide.
# The check is one function; the controls feed it text with each half removed and it must say no.
# It also RUNS the two scripts with no timeout command under CI=true: each must exit 2 and run no terraform.
#   bash deploy/tests/tf-init-limit-wired-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/tf-limit-wired.XXXXXX"); trap 'rm -rf "$T"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1${3:+ :: $3}"; fails=$((fails + 1)); fi; }
# invocations <file>: the code lines that run terraform init or providers lock (comments and echo, printf, check and ok lines do not count).
invocations() { grep -vE '^[[:space:]]*(#|echo|printf|check|ok)[[:space:]]' "$1" | grep -E 'terraform( -chdir=[^ ]+)? (init|providers lock)'; }
# wired <file> <var> <expected number of invocation lines>: 0 when every half is there.
wired() {
  local f=$1 v=$2 want=$3 n b
  grep -vE '^[[:space:]]*#' "$f" | grep -qE "(^|[[:space:];])$v=\\\$\\(retry_limit_words [^)]*\\) \\|\\| (\\{ rc=\\\$\\?; .*exit \"\\\$rc\"|return 2)" || return 1
  n=$(invocations "$f" | wc -l | tr -d ' ')
  b=$(invocations "$f" | grep -cE "\\\$$v terraform( -chdir=[^ ]+)? (init|providers lock)")
  [ "$n" = "$want" ] && [ "$b" = "$n" ]
}
check_file() { # check_file <rel path> <var> <expected invocation lines>
  [ -f "$ROOT/$1" ] || { ok "$1 exists" 0; return; }
  wired "$ROOT/$1" "$2" "$3" && r=1 || r=0
  ok "$1: its $3 terraform line(s) all run under \$$2 from retry_limit_words, and a refusal exits with its own status" "$r" "lines=$(invocations "$ROOT/$1" | wc -l | tr -d ' ') bounded=$(invocations "$ROOT/$1" | grep -cE "\\\$$2 terraform")"
}
check_file deploy/tests/tf-warm-cache.sh TF_LIM 2
check_file deploy/tests/tf-lock-platforms-test.sh TF_LIM 1
check_file deploy/lib/tf-init.sh lim 2
# The controls: the same function on text that lacks one half, or has one line of two unbounded.
TAKE='TF_LIM=$(retry_limit_words 180) || { rc=$?; echo no; exit "$rc"; }'
printf '%s\n' "$TAKE" 'retry_bounded 4 5 $TF_LIM terraform init -x' > "$T/good"
wired "$T/good" TF_LIM 1 && r=1 || r=0
ok "control: the checker accepts a wired file" "$r"
printf '%s\n' 'retry_bounded 4 5 $TF_LIM terraform init -x' > "$T/nolim"
wired "$T/nolim" TF_LIM 1 && r=0 || r=1
ok "control: the checker refuses a file that never takes the limit words" "$r"
printf '%s\n' 'TF_LIM=$(retry_limit_words 180) || exit 1' 'retry_bounded 4 5 $TF_LIM terraform init -x' > "$T/exit1"
wired "$T/exit1" TF_LIM 1 && r=0 || r=1
ok "control: the checker refuses a refusal turned into exit 1 (the status must pass through)" "$r"
printf '%s\n' "$TAKE" 'retry_bounded 4 5 terraform init -x' > "$T/nouse"
wired "$T/nouse" TF_LIM 1 && r=0 || r=1
ok "control: the checker refuses a limit that is taken but not put in front of terraform" "$r"
printf '%s\n' "$TAKE" 'retry_bounded 4 5 $TF_LIM terraform init -x' 'terraform init -y' > "$T/one"
wired "$T/one" TF_LIM 2 && r=0 || r=1
ok "control: the checker refuses a file where ONE of two init lines is unbounded" "$r"
printf '%s\n' "$TAKE" 'retry_bounded 4 5 $TF_LIM terraform init -x' 'terraform init -y' > "$T/count"
wired "$T/count" TF_LIM 1 && r=0 || r=1
ok "control: the checker refuses an unexpected extra init line (the count differs)" "$r"
printf '%s\n' "# $TAKE" '# retry_bounded 4 5 $TF_LIM terraform init -x' > "$T/comment"
wired "$T/comment" TF_LIM 1 && r=0 || r=1
ok "control: the checker ignores comment lines" "$r"
# Run both scripts with no timeout command under CI: exit 2, terraform never runs. PATH holds links to the tools they use and a
# terraform stand-in that records a call.
NT="$T/nt"; mkdir -p "$NT"
for tool in dirname basename mktemp mkdir rm cat sed awk grep tr cut sort find wc du git env head tail uname; do
  src=$(command -v "$tool" 2>/dev/null) && [ -x "$src" ] && ln -sf "$src" "$NT/$tool"
done
printf '#!/bin/sh\necho call >> "%s/tfcalls"\nexit 0\n' "$T" > "$NT/terraform"; chmod +x "$NT/terraform"
BASH_BIN=$(command -v bash)
: > "$T/tfcalls"
env -i PATH="$NT" CI=true HOME="$T" TMPDIR="$T" TF_CLI_CONFIG_FILE="$T/rc/cli.tfrc" "$BASH_BIN" "$ROOT/deploy/tests/tf-warm-cache.sh" "$T/mirror" > "$T/out1" 2>&1; rc=$?
ok "tf-warm-cache.sh with no timeout command under CI exits 2 and runs no terraform" "$([ "$rc" = 2 ] && [ ! -s "$T/tfcalls" ] && grep -q 'CI never runs a try with no time limit' "$T/out1" && echo 1 || echo 0)" "rc=$rc $(tail -2 "$T/out1" | tr '\n' ' ')"
env -i PATH="$NT" CI=true HOME="$T" TMPDIR="$T" "$BASH_BIN" "$ROOT/deploy/tests/tf-lock-platforms-test.sh" > "$T/out2" 2>&1; rc=$?
ok "tf-lock-platforms-test.sh with no timeout command under CI exits 2 and runs no terraform" "$([ "$rc" = 2 ] && [ ! -s "$T/tfcalls" ] && grep -q 'CI never runs a try with no time limit' "$T/out2" && echo 1 || echo 0)" "rc=$rc $(tail -2 "$T/out2" | tr '\n' ' ')"
echo "$fails failing check(s)"
[ "$fails" = 0 ]
