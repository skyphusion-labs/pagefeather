#!/bin/bash
# #1994: tests/ci/engine-src-guard.sh must go RED on a test that reads runtime/index.js directly, in each
# language the tests are written in, and stay green on one that reads through the helper. A guard that is
# never seen red proves nothing, so each case builds a small tree and runs the real guard on it.
#   tests/ci/engine-src-guard-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
G="$HERE/engine-src-guard.sh"
fails=0
W=$(mktemp -d "${TMPDIR:-/tmp}/engine-src-guard.XXXXXX")
trap 'rm -rf "$W"' EXIT
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }

# run the guard on a tree holding one test file (the path under the root, its text on stdin)
run() { # run <relpath> -> prints "rc names-file"
  local d; d=$(mktemp -d "$W/t.XXXXXX")
  mkdir -p "$d/runtime/tests" "$d/tests" "$d/deploy"
  mkdir -p "$d/$(dirname "$1")"; cat > "$d/$1"
  local out rc; out=$(bash "$G" "$d" 2>&1); rc=$?
  local named=no; echo "$out" | grep -qF "DIRECT READ $1:" && named=yes
  echo "$rc $named"
}

check "the real tree reads the engine only through the helpers" "$(bash "$G" "$ROOT" >/dev/null 2>&1; echo $?)" 0
check "a test that reads through engineSrc() is green" "$(printf "import { engineSrc } from './engine-src.mjs';\nconst src = engineSrc();\n" | run runtime/tests/a.test.mjs)" "0 no"
check "a comment that names index.js is green" "$(printf "// reads runtime/index.js through the helper\nconst x = 1;\n" | run runtime/tests/a.test.mjs)" "0 no"
check "a test title that says index.js is green" "$(printf "test('index.js: the gate is first', () => { grep(1); });\n" | run runtime/tests/a.test.mjs)" "0 no"
check "index-a.js and a pack index are not the engine" "$(printf "const a = readFileSync(new URL('../index-a.js', import.meta.url), 'utf8');\nconst b = readFileSync(join(d, 'opcache-boot-index.js'), 'utf8');\n" | run runtime/tests/a.test.mjs)" "0 no"
check "RED: node readFileSync of ../index.js" "$(printf "const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');\n" | run runtime/tests/a.test.mjs)" "1 yes"
check "RED: node join(here, '..', 'index.js')" "$(printf "const s = readFileSync(join(here, '..', 'index.js'), 'utf8');\n" | run runtime/tests/a.test.mjs)" "1 yes"
check "RED: node readFile of runtime/index.js from the repo root" "$(printf "const s = await readFile(join(HERE, '..', 'runtime', 'index.js'), 'utf8');\n" | run deploy/oneclick/tests/a-test.mjs)" "1 yes"
check "RED: shell grep of \$HERE/../index.js" "$(printf 'IDX="$HERE/../index.js"\ngrep -c x "$IDX"\n' | run runtime/tests/a-test.sh)" "1 yes"
check "RED: shell grep of \$ROOT/runtime/index.js" "$(printf 'grep -c x "$ROOT/runtime/index.js"\n' | run deploy/tests/a-test.sh)" "1 yes"
check "RED: PHP file_get_contents of index.js" "$(printf "<?php\n\$idx = file_get_contents( \$root . '/index.js' );\n" | run runtime/tests/a-test.php)" "1 yes"
check "RED: python open of runtime/index.js" "$(printf 'src = open("runtime/index.js").read()\n' | run tests/a_test.py)" "1 yes"
check "RED: a path list that names ../index.js" "$(printf "const SOURCES = [['index.js', '../index.js']];\n" | run runtime/tests/a.test.mjs)" "1 yes"
check "an empty tree is red (it measured nothing)" "$(d=$(mktemp -d "$W/e.XXXXXX"); mkdir -p "$d/runtime/tests" "$d/tests" "$d/deploy"; bash "$G" "$d" >/dev/null 2>&1; echo $?)" 1
echo "$fails failing case(s)"
exit $((fails > 0))
