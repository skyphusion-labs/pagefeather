#!/bin/bash
# Mutation runs of the three Cloudflare API retry helpers (#2078). Each mutant breaks one part of the rule in a copy
# of a helper; the test for that language must then go red. A mutant that did not change the copy is itself a failure
# (the edit did not load). The unmutated helpers must be green first.
#   bash deploy/tests/cf-retry-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
SH_T="python3 -I $HERE/cf-retry-shell-test.py"
PY_T="python3 -I $HERE/cf-retry-py-test.py"
JS_T="node $ROOT/deploy/provision/tests/cf-retry-test.mjs"

base() { # base <label> <env var> <helper> <test>
  if env "$2=$3" $4 > "$T/out" 2>&1; then echo "PASS $1: the real helper is green"; else echo "FAIL $1: the real helper is red"; tail -5 "$T/out"; fails=$((fails + 1)); fi
}
mutant() { # mutant <label> <env var> <helper> <test> <python old> <python new>
  local label=$1 var=$2 src=$3 test=$4 m
  m=$T/$(basename "$src")
  mkdir -p "$T/m" && m=$T/m/$(basename "$src")
  python3 -I - "$src" "$m" "$5" "$6" <<'PY' || { echo "FAIL $label: the mutation text is not in the helper"; fails=$((fails + 1)); return; }
import sys
s = open(sys.argv[1]).read()
if sys.argv[3] not in s:
    sys.exit(1)
open(sys.argv[2], "w").write(s.replace(sys.argv[3], sys.argv[4]))
PY
  if cmp -s "$src" "$m"; then echo "FAIL $label: the mutant equals the helper"; fails=$((fails + 1)); return; fi
  if env "$var=$m" $test > "$T/out" 2>&1; then
    echo "FAIL $label: the test stayed green"; fails=$((fails + 1))
  else
    echo "PASS $label: red ($(grep -c '^FAIL' "$T/out") failing check(s))"
  fi
}

SH=$ROOT/deploy/lib/cf-api.sh PY=$ROOT/deploy/lib/cf_retry.py JS=$ROOT/deploy/provision/cf.mjs
base shell CF_API_SH "$SH" "$SH_T"
base python CF_RETRY_HELPER "$PY" "$PY_T"
base node CF_MJS "$JS" "$JS_T"

# 1. A helper that never retries.
mutant "shell never retries" CF_API_SH "$SH" "$SH_T" '[ -n "$why" ] || break' 'break'
mutant "python never retries" CF_RETRY_HELPER "$PY" "$PY_T" 'if why is None or give_up:' 'if True:'
mutant "node never retries" CF_MJS "$JS" "$JS_T" 'if (!why || giveUp) {' 'if (true) {'
# 2. A helper that retries a 4xx.
mutant "shell retries a 4xx" CF_API_SH "$SH" "$SH_T" 'case "$code" in 5??) why=' 'case "$code" in [45]??) why='
mutant "python retries a 4xx" CF_RETRY_HELPER "$PY" "$PY_T" 'elif 500 <= status <= 599:' 'elif 400 <= status <= 599:'
mutant "node retries a 4xx" CF_MJS "$JS" "$JS_T" '} else if (res.status >= 500 && res.status <= 599) {' '} else if (res.status >= 400 && res.status <= 599) {'
# 3. A helper that retries a call that is not idempotent.
mutant "shell retries a POST 500" CF_API_SH "$SH" "$SH_T" 'if [ "$any" = 0 ] && [ "$idem" = 0 ]; then' 'if false; then'
mutant "python retries a POST 500" CF_RETRY_HELPER "$PY" "$PY_T" 'if why is not None and not anytime and not idem:' 'if False:'
mutant "node retries a POST 500" CF_MJS "$JS" "$JS_T" 'if (why && !anytime && !idem) {' 'if (false) {'
# 4. A helper that ignores Retry-After.
mutant "shell ignores Retry-After" CF_API_SH "$SH" "$SH_T" 'if [ -n "$ra" ]; then wait=$ra;' 'if false; then wait=$ra;'
mutant "python ignores Retry-After" CF_RETRY_HELPER "$PY" "$PY_T" 'wait = min(int(ra), ramax)' 'pass'
mutant "node ignores Retry-After" CF_MJS "$JS" "$JS_T" "if (/^[0-9]+\$/.test(ra)) waitMs" "if (false) waitMs"
# 5. A helper that does not see 10002.
mutant "shell misses 10002" CF_API_SH "$SH" "$SH_T" '10002([^0-9]|$)' '99999([^0-9]|$)'
mutant "python misses 10002" CF_RETRY_HELPER "$PY" "$PY_T" "10002(?![0-9])')" "99999(?![0-9])')"
mutant "node misses 10002" CF_MJS "$JS" "$JS_T" '10002(?![0-9])/;' '99999(?![0-9])/;'
# 6. A helper that prints the full URL (account id and query) in a retry line.
mutant "shell prints the raw URL" CF_API_SH "$SH" "$SH_T" 'path=$(cf_api_path "$url")' 'path=$url'
mutant "python prints the raw URL" CF_RETRY_HELPER "$PY" "$PY_T" 'path = api_path(req.full_url)' 'path = req.full_url'
mutant "node prints the raw URL" CF_MJS "$JS" "$JS_T" 'const path = cfApiPath(url);' 'const path = String(url);'

echo "$fails failing mutation check(s)"
exit $fails
