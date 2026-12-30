#!/bin/bash
# #2124 (TM-FI1211-40): tfr with local state refuses a backend_override.tf this run did not write, offline.
#   deploy/wfp/tests/tf-local-override-test.sh
# An earlier WFP_STATE=r2 run on a clone leaves deploy/wfp/terraform/<root>/backend_override.tf. A later run with local state would
# still have terraform honour it, so a run that looks local reads and writes the R2 state. tfr and tfr_init must refuse (exit 2, name
# the file) before ANY terraform call, and must not delete the file. WFP_STATE=r2 still works. Runs on a COPY of the tree with a
# stand-in terraform that logs every call. The MUTANT lines put the old behaviour back and expect the checks to go red.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/tf-local-override.XXXXXX")
trap 'rm -rf "$T"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
mkdir -p "$T/bin"
printf '#!/bin/bash\necho "$*" >> "$TF_LOG"\nexit 0\n' > "$T/bin/terraform"; chmod +x "$T/bin/terraform"

# mkcopy <name>: a fresh copy of deploy/wfp with no override in any root
mkcopy() {
  mkdir -p "$T/$1"; cp -R "$HERE/.." "$T/$1/wfp" 2>/dev/null; cp -R "$HERE/../../lib" "$T/$1/lib"
  rm -f "$T/$1/wfp/terraform/shared/backend_override.tf" "$T/$1/wfp/terraform/site/backend_override.tf"
}
# run <copy> <env assignments...> -- <function line>: sets RC, OUT; $T/tf.log holds the terraform calls
run() {
  local c=$1; shift
  : > "$T/tf.log"
  OUT=$(env -i PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" TF_LOG="$T/tf.log" ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa "$@" 2>&1)
  RC=$?
}
tfcalls() { wc -l < "$T/tf.log" | tr -d ' '; }
mkdir -p "$T/home"
PLANTED='terraform { backend "s3" { bucket = "someone-elses-state" } }'

try() { # try <copy> <state env> <function line>
  local c=$1 st=$2 fn=$3
  run "$c" ${st:+WFP_STATE=$st} bash -c ". \"\$1/lib.sh\" || exit 99; $fn" _ "$T/$c/wfp"
}

mkcopy a
printf '%s\n' "$PLANTED" > "$T/a/wfp/terraform/shared/backend_override.tf"
for fn in 'tfr shared version' 'tfr_init shared -input=false' 'tfr shared init -input=false'; do
  try a "" "$fn"
  ok "override present, WFP_STATE unset: '$fn' exits 2 (rc $RC)" "$([ "$RC" = 2 ] && echo 1 || echo 0)"
  ok "...zero terraform calls ($(tfcalls))" "$([ "$(tfcalls)" = 0 ] && echo 1 || echo 0)"
  ok "...it names the file" "$(printf '%s' "$OUT" | grep -q "terraform/shared/backend_override.tf" && echo 1 || echo 0)"
  ok "...the file is still there and unchanged (not deleted, not rewritten)" "$([ "$(cat "$T/a/wfp/terraform/shared/backend_override.tf")" = "$PLANTED" ] && echo 1 || echo 0)"
done
try a local 'tfr shared version'
ok "WFP_STATE=local is the same as unset: exit 2, zero terraform calls (rc $RC, calls $(tfcalls))" "$([ "$RC" = 2 ] && [ "$(tfcalls)" = 0 ] && echo 1 || echo 0)"
# the site root has its own file: a stale override on the OTHER root does not refuse a root that has none, and refuses its own
try a "" 'SITE_TF_WORKSPACE=one tfr site version'
ok "control: no override in the site root: tfr site runs (rc $RC, calls $(tfcalls))" "$([ "$RC" = 0 ] && [ "$(tfcalls)" = 1 ] && echo 1 || echo 0)"
printf '%s\n' "$PLANTED" > "$T/a/wfp/terraform/site/backend_override.tf"
try a "" 'SITE_TF_WORKSPACE=one tfr site version'
ok "an override in the site root refuses the site root (rc $RC, calls $(tfcalls))" "$([ "$RC" = 2 ] && [ "$(tfcalls)" = 0 ] && printf '%s' "$OUT" | grep -q "terraform/site/backend_override.tf" && echo 1 || echo 0)"
# a link, even a dangling one, is refused as well
mkcopy b
ln -s /nonexistent/override "$T/b/wfp/terraform/shared/backend_override.tf"
try b "" 'tfr shared version'
ok "a dangling link named backend_override.tf is refused too (rc $RC, calls $(tfcalls))" "$([ "$RC" = 2 ] && [ "$(tfcalls)" = 0 ] && echo 1 || echo 0)"

# WFP_STATE=r2 still passes and writes its own file
try a r2 'tfr shared version'
ok "WFP_STATE=r2 with an override present: runs (rc $RC, calls $(tfcalls))" "$([ "$RC" = 0 ] && [ "$(tfcalls)" = 1 ] && echo 1 || echo 0)"
ok "...and the file is this run's (names the state bucket)" "$(grep -q 'wp-on-cf-tfstate' "$T/a/wfp/terraform/shared/backend_override.tf" && echo 1 || echo 0)"
mkcopy c
try c r2 'tfr_init shared -input=false'
ok "WFP_STATE=r2, no file yet: tfr_init runs init (rc $RC, calls $(tfcalls))" "$([ "$RC" = 0 ] && grep -q '^init' "$T/tf.log" && echo 1 || echo 0)"
# local with no override still passes
mkcopy d
try d "" 'tfr_init shared -input=false'
ok "local state, no override: tfr_init runs init (rc $RC)" "$([ "$RC" = 0 ] && grep -q '^init' "$T/tf.log" && echo 1 || echo 0)"

# MUTANT: the old local branch (no check). The refusal checks above must go red.
mkcopy m
python3 -I - "$T/m/wfp/lib.sh" <<'PY'
import sys
s = open(sys.argv[1]).read()
old = '  elif [ -e "$WFP/terraform/$r/backend_override.tf" ] || [ -L "$WFP/terraform/$r/backend_override.tf" ]; then'
assert s.count(old) == 1, "the text to mutate is not in lib.sh"
open(sys.argv[1], "w").write(s.replace(old, '  elif false; then'))
PY
printf '%s\n' "$PLANTED" > "$T/m/wfp/terraform/shared/backend_override.tf"
try m "" 'tfr shared version'
ok "MUTANT the old local branch: tfr goes on to terraform (rc $RC, calls $(tfcalls)), so the refusal checks above go red" "$([ "$RC" = 0 ] && [ "$(tfcalls)" = 1 ] && echo 1 || echo 0)"
# MUTANT: the refusal returns 1 and the callers do not pass it on
mkcopy n
python3 -I - "$T/n/wfp/lib.sh" <<'PY'
import sys
s = open(sys.argv[1]).read()
old = 'tfr_backend "$r" || return $?\n  (cd'
assert s.count(old) == 1, "the text to mutate is not in lib.sh"
open(sys.argv[1], "w").write(s.replace(old, 'tfr_backend "$r" || return 1\n  (cd'))
PY
printf '%s\n' "$PLANTED" > "$T/n/wfp/terraform/shared/backend_override.tf"
try n "" 'tfr shared version'
ok "MUTANT tfr turns the 2 into 1: rc $RC, so the exit-2 check above goes red" "$([ "$RC" = 1 ] && echo 1 || echo 0)"

echo "$fails failing check(s)"
exit "$fails"
