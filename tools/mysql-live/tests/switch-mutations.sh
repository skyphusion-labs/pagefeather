#!/usr/bin/env bash
# pagefeather#4317: take out each guard line of switch.mjs in turn; switch.test.mjs must go red for every one.
# CI only. The mutant sits next to switch.mjs so that its imports still resolve.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
mutant=.mutant-switch.mjs
trap 'rm -f "$mutant"' EXIT
# #5009: each run has a time limit (timeout exits 124). A run that the limit kills proves nothing about its guard.
run() { SWITCH_UNDER_TEST="file://$PWD/$mutant" timeout "${MUTANT_LIMIT_S:-120}" node --test tests/switch.test.mjs >/dev/null 2>&1; }

cp switch.mjs "$mutant"
run || { echo "FAIL: the unchanged copy does not pass, so a red result would prove nothing"; exit 1; }
failed=0
for guard in account mode host source stale stays stayed lost settings noreply logswrite; do
  [ "$(grep -c "// guard:$guard\$" switch.mjs)" = 1 ] || { echo "FAIL: guard:$guard is not on exactly one line"; failed=1; continue; }
  grep -v "// guard:$guard\$" switch.mjs > "$mutant"
  node --check "$mutant" || { echo "FAIL: guard:$guard leaves a file that does not parse"; failed=1; continue; }
  run; rc=$?
  if [ "$rc" = 0 ]; then echo "FAIL: stayed green without guard:$guard"; failed=1
  elif [ "$rc" = 124 ]; then echo "FAIL: the time limit ended the run without guard:$guard, so it is not caught"; failed=1
  else echo "ok: red without guard:$guard"; fi
done
exit "$failed"
