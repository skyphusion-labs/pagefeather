#!/bin/bash
# Mutation runs of the "can this request write" test (pagefeather#4037). Each mutant breaks one part in a copy of the runtime;
# the named TEST of tests/method-override.test.mjs (by its title) must be `not ok`. A red file for another reason is not a
# pass: the title is matched, never the exit code. A mutant whose text is not found once is itself a failure (the edit did not
# load). The unmutated copy must be green first. GitHub CI runs this; a laptop runs only the test files.
#   bash runtime/tests/method-override-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
RT=$(cd "$HERE/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
# The engine also imports deploy/provision/*.mjs by a relative path, so the copy keeps that layout.
copy() { rm -rf "$T/rt" "$T/deploy" && mkdir -p "$T/rt/tests" "$T/deploy/provision" && cp "$RT"/*.mjs "$RT/package.json" "$T/rt/" && cp -R "$RT/index" "$T/rt/" && cp "$RT"/../deploy/provision/*.mjs "$RT"/../deploy/provision/*.json "$T/deploy/provision/" && cp "$HERE/method-override.test.mjs" "$T/rt/tests/"; }
run() { (cd "$T/rt" && node --test --test-reporter=tap tests/method-override.test.mjs) > "$T/out" 2>&1; }
edit() { # edit <file> <old> <new>: exactly one match, or exit 1
  python3 -I - "$1" "$2" "$3" <<'PY'
import sys
p, old, new = sys.argv[1:4]
s = open(p).read()
if s.count(old) != 1:
    sys.exit(1)
open(p, "w").write(s.replace(old, new))
PY
}
copy
if run && ! grep -q '^ *not ok' "$T/out"; then echo "PASS base: green"; else echo "FAIL base: red before any mutant"; grep -E '^ *not ok|Error' "$T/out" | head -5; fails=$((fails + 1)); fi

mutant() { # mutant <label> <file> <words of the test title that must be not ok> <old> <new>
  copy
  edit "$T/rt/$2" "$4" "$5" || { echo "FAIL $1: the mutation text is not in $2 exactly once"; fails=$((fails + 1)); return; }
  run
  if grep -F -- "$3" "$T/out" | grep -q '^ *not ok [0-9]* - '; then
    echo "PASS $1: not ok -- $3"
  else
    echo "FAIL $1: \"$3\" is not a failing test"; grep -E '^ *not ok|Error' "$T/out" | head -3; fails=$((fails + 1))
  fi
}

TABLE='agrees with PHP over a table of names'
QUERY='exactly when PHP sets'
OVER='an overridden read is not repeated'
PLAIN='an ordinary read keeps its one retry'
GATE='sends an overridden GET to the object once'
CORE=object-error.mjs

mutant "the method alone" $CORE "$OVER" 'return mayHaveWritten(request.method) || overridesMethod(request);' 'return mayHaveWritten(request.method);'
mutant "every read may write" $CORE "$PLAIN" 'return mayHaveWritten(request.method) || overridesMethod(request);' 'return true;'
mutant "one header spelling" $CORE "$OVER" "phpHeaderKey(name) === 'HTTP_X_HTTP_METHOD_OVERRIDE'" "name === 'x-http-method-override'"
mutant "a dot in a header name kept" $CORE "$OVER" "phpHeaderKey(name) === 'HTTP_X_HTTP_METHOD_OVERRIDE'" "'HTTP_' + name.toUpperCase().replace(/-/g, '_') === 'HTTP_X_HTTP_METHOD_OVERRIDE'"
mutant "the raw query name" $CORE "$QUERY" 'if (isPhpMethodName(name)) return true;' "if (name === '_method') return true;"
mutant "no NUL cut" $CORE "$TABLE" ".split('\\0')[0]" ''
mutant "leading spaces kept" $CORE "$TABLE" ".replace(/^ +/, '')" ''
mutant "dots kept" $CORE "$TABLE" '.replace(/[ .]/g,' '.replace(/ /g,'
mutant "an unclosed bracket counts" $CORE "$TABLE" "if (open !== -1 && s.indexOf(']', open) === -1) return false;" ''
mutant "array names missed" $CORE "$TABLE" '(open === -1 ? s : s.slice(0, open))' 's'
mutant "reset retry by method" $CORE "$OVER" 'return isResetKind(kind) && attempt === 0 && !mayWrite(request);' 'return isResetKind(kind) && attempt === 0 && !mayHaveWritten(request.method);'
mutant "deadline retry by method" $CORE "$OVER" 'return attempt === 0 && !mayWrite(request);' 'return attempt === 0 && !mayHaveWritten(request.method);'
mutant "outcome by method" $CORE "$OVER" '(mayWrite(request) || unsafe === true)' '(mayHaveWritten(request.method) || unsafe === true)'
mutant "deadline answer by method" object-deadline.mjs "$OVER" 'if (mayWrite(request)) {' "if (request.method === 'POST') {"
mutant "disconnect answer by method" start-by.mjs "$OVER" 'const safe = !mayWrite(request);' "const safe = request.method !== 'POST';"
mutant "statement advice by method" write-loss.mjs "$OVER" '(request === null || !mayWrite(request))' "(request === null || request.method !== 'POST')"
mutant "the gateway hides the override" index/object-transport.mjs "$GATE" "		req,
		async (e, a)" "		{ method: req.method, headers: new Headers(), url: 'https://site.invalid/' },
		async (e, a)"

if [ "$fails" -ne 0 ]; then echo "method-override-mutations: $fails failure(s)"; exit 1; fi
echo "method-override-mutations: all mutants red, each on its named test"
