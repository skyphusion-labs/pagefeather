#!/bin/bash
# Mutation runs of the static-file guards (pagefeather#4489). Each mutant breaks one guard in a copy of runtime/; the named
# TEST of tests/static-not-held.test.mjs (by its title) must be `not ok`. A red file for another reason is not a pass: the
# title is matched, never the exit code. A mutant whose text is not found once is itself a failure (the edit did not load).
# The unmutated copy must be green first. GitHub CI runs this; a laptop runs only the test file.
#   bash runtime/tests/static-not-held-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
RT=$(cd "$HERE/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
copy() {
  rm -rf "$T/rt" && mkdir -p "$T/rt" || exit 1
  # runtime modules import ../deploy/provision, so the copy keeps deploy/ beside it
  ln -sfn "$RT/../deploy" "$T/deploy" || exit 1
  local entry
  for entry in "$RT"/*; do
    case ${entry##*/} in
      node_modules|vendor) ln -s "$entry" "$T/rt/${entry##*/}" ;;
      *) cp -R "$entry" "$T/rt/" ;;
    esac
  done
}
run() { (cd "$T/rt" && node --test --test-reporter=tap tests/static-not-held.test.mjs) > "$T/out" 2>&1; }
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
if run && ! grep -q '^ *not ok' "$T/out"; then echo "PASS base: tests green"; else echo "FAIL base: tests red before any mutant"; grep -E '^ *not ok|Error' "$T/out" | head -5; exit 1; fi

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

mutant "a site file without its bytes is a file" php-source-guard.mjs 'bytes not held is not a file for the handler' \
  "return !(typeof node?.pfNotHeld === 'function' && node.pfNotHeld());" 'return true;'
mutant "a written file counts as not held" index/lazy-fs.mjs 'a site file written empty is still a file' \
  "contents = v ?? new Uint8Array(0);" "contents = v;"
mutant "the failed read has no answer" index/php-request.mjs 'answers it at the handler call' \
  '.catch(staticReadAnswer)' ''
mutant "every errno is marked" static-read.mjs 'every other error keeps its own path' \
  'errno === EIO && ' ''
mutant "every path is marked" static-read.mjs 'every other error keeps its own path' \
  " && String(path).startsWith(root + '/')" ''
mutant "has() is always true" remote-packs.mjs 'has() answers for held bytes only' \
  'return !!(m && m.get(name));' 'return true;'

if [ "$fails" -ne 0 ]; then echo "static-not-held-mutations: $fails failure(s)"; exit 1; fi
echo "static-not-held-mutations: all mutants red, each on its named test"
