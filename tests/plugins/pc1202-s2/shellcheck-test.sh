#!/bin/bash
# The linter at -S warning over every script of tests/plugins/pc1202-s2 (the box job, the untrusted and prep phases, the laptop prep, and the two test scripts), RED on any finding.
# s2f-b STOP (2026-12-04): `local s=$SITE hdef B=$RT/x-$s` died on a box with "s: unbound variable"; shellcheck SC2318 reports it, and no test did. Control: the planted
# old line, in a copy of the real job script, must FAIL this check with SC2318, so a check that cannot go red does not pass here. A missing shellcheck FAILS (never a skip).
#   bash tests/plugins/pc1202-s2/shellcheck-test.sh [dir]
set -u
D=${1:-$(cd "$(dirname "$0")" && pwd)}
fails=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fails=$((fails + 1)); }
command -v shellcheck > /dev/null || { bad "shellcheck is not installed (a missing linter is a failure, not a skip)"; echo "$fails failing check(s)"; exit 1; }
T=$(mktemp -d "${TMPDIR:-/tmp}/s2sc.XXXXXX"); trap 'rm -rf "$T"' EXIT
n=0; for f in "$D"/*.sh; do [ -e "$f" ] && n=$((n + 1)); done
[ "$n" -ge 6 ] || bad "only $n scripts found in $D (6 or more expected: a glob that matches nothing lints nothing)"
if out=$(shellcheck -S warning "$D"/*.sh 2>&1); then ok "shellcheck -S warning is clean over $n scripts"; else bad "shellcheck -S warning found problems: $(printf '%s\n' "$out" | head -8)"; fi
# control: the exact old line, planted in a copy of the job script
cp "$D/pc1202-s2-job.sh" "$T/job.sh"
python3 -I -c 'import sys
p = sys.argv[1]; s = open(p).read()
new = "  local s=$SITE hdef B   # NOT"
old = "  local s=$SITE hdef B=$RT/bindings-api-$s.json   # NOT"
assert s.count(new) == 1, "the fixed line is not there once: the plant did not load"
open(p, "w").write(s.replace(new, old))' "$T/job.sh" || bad "the plant did not load"
if out=$(shellcheck -S warning "$T/job.sh" 2>&1); then bad "CONTROL: the old line (local B=...\$s) passed shellcheck"; else case "$out" in *SC2318*) ok "control: the old line fails shellcheck with SC2318";; *) bad "control: the old line failed, but not with SC2318: $(printf '%s\n' "$out" | head -3)";; esac; fi
echo "$fails failing check(s)"
exit $((fails > 0))
