#!/bin/bash
# Mutation runs of the /_evict decision (pagefeather#3294, Part of #1572). Each mutant breaks one part of evict.mjs in a copy; the
# named TEST of tests/evict.test.mjs (by its title) must then be `not ok`. A red file for another reason is not a pass: the title is
# matched, never the exit code. A mutant whose text is not found once is itself a failure (the edit did not load). The unmutated
# copy must be green first. GitHub CI runs this; a laptop runs only the test file.
#   bash runtime/tests/evict-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
RT=$(cd "$HERE/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
copy() { rm -rf "$T/rt" && mkdir -p "$T/rt/tests" && cp "$RT/evict.mjs" "$T/rt/" && cp "$RT/tests/evict.test.mjs" "$T/rt/tests/"; }
run() { (cd "$T/rt" && node --test --test-reporter=tap tests/evict.test.mjs) > "$T/out" 2>&1; }
copy
if run && ! grep -q '^ *not ok' "$T/out"; then echo "PASS base: green"; else echo "FAIL base: red before any mutant"; grep -E '^ *not ok|Error' "$T/out" | head -5; fails=$((fails + 1)); fi

mutant() { # mutant <label> <words of the test title that must be not ok> <old> <new>
  copy
  python3 -I - "$T/rt/evict.mjs" "$3" "$4" <<'PY' || { echo "FAIL $1: the mutation text is not in evict.mjs exactly once"; fails=$((fails + 1)); return; }
import sys
p, old, new = sys.argv[1:4]
s = open(p).read()
if s.count(old) != 1:
    sys.exit(1)
open(p, "w").write(s.replace(old, new))
PY
  run
  if grep -F -- "$2" "$T/out" | grep -q '^ *not ok [0-9]* - '; then
    echo "PASS $1: not ok -- $2"
  else
    echo "FAIL $1: \"$2\" is not a failing test"; grep -E '^ *not ok|Error' "$T/out" | head -3; fails=$((fails + 1))
  fi
}

# The #3294 strand: an evict resets the object under a live PHP run.
mutant "no busy refusal" 'refuses the evict with 409' \
  'if ((pending | 0) > 0 || (running | 0) > 0) {' 'if (false) {'
# A running cron leg (no queued request) is not seen.
mutant "running runs ignored" 'refuses the evict with 409' \
  'if ((pending | 0) > 0 || (running | 0) > 0) {' 'if ((pending | 0) > 0) {'
# The 500: the abort runs in the same turn as the answer.
mutant "abort in the same turn" 'the abort runs after the answer' \
  'waitUntil(new Promise((ok) => setTimeout(ok, delayMs)).then(() => abort(EVICT_ABORT_REASON)));' 'abort(EVICT_ABORT_REASON); waitUntil(Promise.resolve());'
# The #3294 stacking: every evict drops the runtime again.
mutant "always drop" 'the x-pf-evict-drop opt-in drops' \
  'drop: !!drop };' 'drop: true };'
# No ctx.abort: the route must say 501, not claim an evict.
mutant "no 501" 'no ctx.abort is a 501' \
  'if (!abortable) return' 'if (false) return'

if [ "$fails" -ne 0 ]; then echo "evict-mutations: $fails failure(s)"; exit 1; fi
echo "evict-mutations: all mutants red, each on its named test"
