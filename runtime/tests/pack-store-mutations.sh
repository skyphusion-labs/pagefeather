#!/bin/bash
# Mutation runs of the pack store's per-turn handle (pagefeather#3221, REVIEW-3255-ERNST F1 to F3, D2, D3). Each mutant breaks one part
# in a copy of the tree; the named TEST (by its title) must then be `not ok`. A red file for another reason (an import, a syntax error)
# is not a pass: the title is matched, never the exit code. A mutant whose text is not found once is itself a failure (the edit did not
# load). The unmutated copy must be green first. GitHub CI runs this; a laptop runs only the test files.
#   bash runtime/tests/pack-store-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
RT=$(cd "$HERE/.." && pwd)
ROOT=$(cd "$RT/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0

# A copy of the repo layout the runtime tests import: runtime/ (node_modules, build and vendor linked) and deploy/provision
# (runtime/versions-guard.mjs imports ../deploy/provision/provider-caps.mjs).
copy() {
  rm -rf "$T/repo" && mkdir -p "$T/repo/runtime" "$T/repo/deploy"
  for e in "$RT"/* "$RT"/.[!.]*; do
    [ -e "$e" ] || continue
    case "$(basename "$e")" in node_modules|build|vendor) ln -s "$e" "$T/repo/runtime/$(basename "$e")" ;; *) cp -R "$e" "$T/repo/runtime/" ;; esac
  done
  cp -R "$ROOT/deploy/provision" "$T/repo/deploy/provision"
}
# TAP on purpose: the default reporter is not TAP on every Node, and a mutant is judged by its `not ok <n> - <title>` line.
run() { (cd "$T/repo/runtime" && node --test --test-reporter=tap "$1") > "$T/out" 2>&1; }

copy
for f in tests/pack-store.test.mjs tests/cron-area.test.mjs tests/packs.test.mjs tests/entrypoints.test.mjs; do
  if run "$f" && ! grep -q '^ *not ok' "$T/out"; then echo "PASS base $f: green"; else echo "FAIL base $f: red before any mutant"; grep -E '^ *not ok|Error' "$T/out" | head -5; fails=$((fails + 1)); fi
done

mutant() { # mutant <label> <file in runtime/> <test file> <a words of the test title that must be not ok> <old> <new>
  copy
  python3 -I - "$T/repo/runtime/$2" "$5" "$6" <<'PY' || { echo "FAIL $1: the mutation text is not in $2 exactly once"; fails=$((fails + 1)); return; }
import sys
p, old, new = sys.argv[1:4]
s = open(p).read()
if s.count(old) != 1:
    sys.exit(1)
open(p, "w").write(s.replace(old, new))
PY
  run "$3"
  if grep -F -- "$4" "$T/out" | grep -q '^ *not ok [0-9]* - '; then
    echo "PASS $1: not ok -- $4"
  else
    echo "FAIL $1: \"$4\" is not a failing test of $3"; grep -E '^ *not ok|Error' "$T/out" | head -3; fails=$((fails + 1))
  fi
}

# F3: the store keeps the FIRST handle it saw (the #3221 defect, inside the new code).
mutant "cur keeps the first handle" pack-store.mjs tests/pack-store.test.mjs 'the store follows the new handle' \
  'if (viaOf && viaOf.of === s) return viaOf;' 'if (viaOf) return viaOf;'
# F3: a read with no object storage reaches a null handle (a Bad, not a miss).
mutant "read without the null handle miss" pack-store.mjs tests/pack-store.test.mjs 'a request with no object storage (null handle) is a miss' \
  '		if (!h) return null; // no object storage for this request: a miss
' ''
# F1: the marker list is kept before it is read whole.
mutant "a partial marker list is kept" pack-store.mjs tests/pack-store.test.mjs 'a marker list that throws part way is not kept' \
  '		const fresh = new Map();' '		const fresh = new Map(); listing = fresh; last = h.of;'
# D3: a late fetch is written to the handle of NOW (the next turn's object), not the one its load started under.
mutant "a late fetch goes to the current handle" remote-packs.mjs tests/pack-store.test.mjs 'writes only into the object it started under' \
  '					localWrite(pk, bytes, at);' '					localWrite(pk, bytes);'
# D3: a late fetch is thrown away (the epoch gate of fd0c1fe5): fetched again on every request.
mutant "a late fetch is not stored" remote-packs.mjs tests/pack-store.test.mjs 'a read-ahead that lands after its request is stored once' \
  '					localWrite(pk, bytes, at);' "					if (mine !== epoch) throw new Error(pk.name + ': its request ended before the fetch did'); localWrite(pk, bytes, at);"
# The log: no usable storage is said once per store.
mutant "no usable storage is silent" pack-store.mjs tests/pack-store.test.mjs 'and logs that once' \
  'if (log && !offLogged) {' 'if (false) {'
# F2: the cron leg does not bind the alarm object inside the lock.
mutant "the cron leg binds no handle" index/cron.mjs tests/cron-area.test.mjs 'binds the alarm object' \
  '		if (frame && frame.ctx) bindPackStorage(x.packs, frame.ctx);' '		if (false) bindPackStorage(x.packs, frame.ctx);'
# F2: the object request binds the handle outside the PHP lock again.
mutant "the request binds outside the lock" index/object-request.mjs tests/packs.test.mjs 'packs.storage is set only by bindPackStorage' \
  '	mailState.objStorage = this.ctx.storage;' '	bindPackStorage(packs, this.ctx); mailState.objStorage = this.ctx.storage;'

# The log (REVIEW-3255-ERNST, a3631412): a late write that fails names the object of NOW, not the one it went to.
mutant "a failed pinned write logs the handle of now" remote-packs.mjs tests/pack-store.test.mjs 'logs the object it went to (the pinned one)' \
  $'\t\t\tif (local.write(pk, bytes, at) === \'ok\') stats[K(\'Put\')]++;\n\t\t} catch (e) {\n\t\t\tstats[K(\'Bad\')]++;\n\t\t\tlog({ m: \'remote\', kind: prefix, store: String((e && e.message) || e).slice(0, 200), ...where(at) });' \
  $'\t\t\tif (local.write(pk, bytes, at) === \'ok\') stats[K(\'Put\')]++;\n\t\t} catch (e) {\n\t\t\tstats[K(\'Bad\')]++;\n\t\t\tlog({ m: \'remote\', kind: prefix, store: String((e && e.message) || e).slice(0, 200), ...where() });'

if [ "$fails" -ne 0 ]; then echo "pack-store-mutations: $fails failure(s)"; exit 1; fi
echo "pack-store-mutations: all mutants red, each on its named test"
