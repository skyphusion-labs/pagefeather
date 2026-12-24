#!/bin/bash
# Mutation runs of the second close of an ended database run (pagefeather#4412). Each mutant breaks one part in a copy of the
# runtime; the named test (by its title) must be `not ok`. A red file for another reason is not a pass. A mutant whose text
# is not found once is itself a failure. The unmutated copy must be green first. GitHub CI runs this; a laptop runs only the
# test files.
#   bash runtime/tests/db-lifecycle-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
RT=$(cd "$HERE/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
copy() { rm -rf "$T/rt" && mkdir -p "$T/rt/tests" && cp "$RT"/*.mjs "$RT"/*.js "$RT/package.json" "$T/rt/" && cp -R "$RT/index" "$T/rt/" && cp "$HERE/engine-src.mjs" "$HERE/db-lifecycle.test.mjs" "$HERE/connector.test.mjs" "$T/rt/tests/"; }
run() { (cd "$T/rt" && node --test --test-reporter=tap tests/db-lifecycle.test.mjs tests/connector.test.mjs) > "$T/out" 2>&1; }
copy
if run && ! grep -q '^ *not ok' "$T/out"; then echo "PASS base: green"; else echo "FAIL base: red before any mutant"; grep -E '^ *not ok|Error' "$T/out" | head -5; exit 1; fi

mutant() { # mutant <label> <file> <words of the test title that must be not ok> <old> <new>
  copy
  python3 -I - "$T/rt/$2" "$4" "$5" <<'PY' || { echo "FAIL $1: the mutation text is not in $2 exactly once"; fails=$((fails + 1)); return; }
import sys
p, old, new = sys.argv[1:4]
s = open(p).read()
if s.count(old) != 1:
    sys.exit(1)
open(p, "w").write(s.replace(old, new))
PY
  run
  if grep '^ *not ok' "$T/out" | grep -qF -- "$3"; then echo "PASS $1"; else echo "FAIL $1: \"$3\" stayed green"; fails=$((fails + 1)); fi
}

mutant "the newest entry, not the run's own" db-lifecycle.mjs "settle in start order" \
  'closers.get(dbHandler)?.get(mine);' '[...(closers.get(dbHandler)?.values() ?? [])].at(-1);'
mutant "a settled run stays in the map" db-lifecycle.mjs "no longer takes a place under the cap" \
  'closers.get(dbHandler).delete(mine);' ''
mutant "no cap" db-lifecycle.mjs "past the cap" \
  'if (waiting.size > CLOSERS_MAX) waiting.delete(waiting.keys().next().value);' ''
mutant "a second close with no connection" connector.mjs "only when there was a connection" \
  'if (!c) return undefined;' ''

[ "$fails" -eq 0 ] || { echo "$fails failed"; exit 1; }
