#!/bin/bash
# #3140: every CI terraform init path runs each try under a per-try time limit (retry_limit_words, deploy/lib/retry.sh; #3092).
# A bounded attempt count alone lets the first try stall and use the whole job. Three paths predate #3092:
#   deploy/tests/tf-warm-cache.sh, deploy/tests/tf-lock-platforms-test.sh, deploy/lib/tf-init.sh (run in CI by tftest-roots-test.sh).
# This test reads each file and fails when it loses either half of the wiring:
#   1. a line that takes the limit words WITH their status:   VAR=$(retry_limit_words ...) || ...
#   2. the terraform command line puts those words in front:   ... $VAR terraform ...
# The check is one function; the controls feed it text with each half removed and it must say no.
#   bash deploy/tests/tf-init-limit-wired-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/tf-limit-wired.XXXXXX"); trap 'rm -rf "$T"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1${3:+ :: $3}"; fails=$((fails + 1)); fi; }
# wired <file> <var> <terraform command regex>: 0 when both halves are there. Comment lines do not count.
wired() {
  local f=$1 v=$2 cmd=$3 code
  code=$(grep -vE '^[[:space:]]*#' "$f")
  printf '%s\n' "$code" | grep -qE "(^|[[:space:];])$v=\\\$\\(retry_limit_words [^)]*\\) \\|\\|" || return 1
  printf '%s\n' "$code" | grep -qE "\\\$$v terraform $cmd" || return 1
  return 0
}
check_file() { # check_file <rel path> <var> <cmd regex>
  [ -f "$ROOT/$1" ] || { ok "$1 exists" 0; return; }
  wired "$ROOT/$1" "$2" "$3" && r=1 || r=0
  ok "$1: each try runs under \$$2 from retry_limit_words, and a refusal stops the caller" "$r"
}
check_file deploy/tests/tf-warm-cache.sh TF_LIM '(-chdir=[^ ]+ )?init'
check_file deploy/tests/tf-lock-platforms-test.sh TF_LIM 'providers lock'
check_file deploy/lib/tf-init.sh lim 'init'
# The controls: the same function on text that lacks one half.
GOOD='TF_LIM=$(retry_limit_words 180) || exit 1
retry_bounded 4 5 $TF_LIM terraform init -x'
printf '%s\n' "$GOOD" > "$T/good"
wired "$T/good" TF_LIM init && r=1 || r=0
ok "control: the checker accepts a wired file" "$r"
printf '%s\n' 'retry_bounded 4 5 $TF_LIM terraform init -x' > "$T/nolim"
wired "$T/nolim" TF_LIM init && r=0 || r=1
ok "control: the checker refuses a file that never takes the limit words" "$r"
printf '%s\n' 'TF_LIM=$(retry_limit_words 180)' 'retry_bounded 4 5 $TF_LIM terraform init -x' > "$T/nostatus"
wired "$T/nostatus" TF_LIM init && r=0 || r=1
ok "control: the checker refuses a limit taken without its status (|| exit)" "$r"
printf '%s\n' 'TF_LIM=$(retry_limit_words 180) || exit 1' 'retry_bounded 4 5 terraform init -x' > "$T/nouse"
wired "$T/nouse" TF_LIM init && r=0 || r=1
ok "control: the checker refuses a limit that is taken but not put in front of terraform" "$r"
printf '%s\n' '# TF_LIM=$(retry_limit_words 180) || exit 1' '# retry_bounded 4 5 $TF_LIM terraform init -x' > "$T/comment"
wired "$T/comment" TF_LIM init && r=0 || r=1
ok "control: the checker ignores comment lines" "$r"
echo "$fails failing check(s)"
[ "$fails" = 0 ]
