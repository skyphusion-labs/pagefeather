#!/bin/bash
# Mutation runs of the pack store's per-request handle (pagefeather#3221, REVIEW-3255-ERNST F1 to F3). Each mutant breaks one part in a
# copy of the runtime tree; the named test file must then go red. A mutant whose text is not found is itself a failure (the edit did not
# load). The unmutated tree must be green first. GitHub CI runs this; a laptop runs only the test files.
#   bash runtime/tests/pack-store-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
RT=$(cd "$HERE/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0

# A copy of the runtime sources (no node_modules, build or vendor: those are linked), so a mutant never touches the checkout.
copy() {
  rm -rf "$T/rt" && mkdir -p "$T/rt"
  for e in "$RT"/* "$RT"/.[!.]*; do
    [ -e "$e" ] || continue
    case "$(basename "$e")" in node_modules|build|vendor) ln -s "$e" "$T/rt/$(basename "$e")" ;; *) cp -R "$e" "$T/rt/" ;; esac
  done
}
run() { (cd "$T/rt" && node --test "$1") > "$T/out" 2>&1; }

copy
for f in tests/pack-store.test.mjs tests/cron-area.test.mjs tests/packs.test.mjs tests/entrypoints.test.mjs; do
  if run "$f"; then echo "PASS base $f: green"; else echo "FAIL base $f: red before any mutant"; tail -5 "$T/out"; fails=$((fails + 1)); fi
done

mutant() { # mutant <label> <file in runtime/> <test file> <old> <new>
  copy
  python3 -I - "$T/rt/$2" "$4" "$5" <<'PY' || { echo "FAIL $1: the mutation text is not in $2"; fails=$((fails + 1)); return; }
import sys
p, old, new = sys.argv[1:4]
s = open(p).read()
if s.count(old) != 1:
    sys.exit(1)
open(p, "w").write(s.replace(old, new))
PY
  if run "$3"; then echo "FAIL $1: $3 stayed green"; fails=$((fails + 1)); else echo "PASS $1: red ($(grep -c '^not ok' "$T/out") failing)"; fi
}

# F3: the store keeps the FIRST handle it saw (the #3221 defect, inside the new code).
mutant "cur keeps the first handle" pack-store.mjs tests/pack-store.test.mjs \
  'if (viaOf && viaOf.of === s) return viaOf;' 'if (viaOf) return viaOf;'
# F3: a read with no object storage reaches a null handle (a Bad, not a miss).
mutant "read without the null handle miss" pack-store.mjs tests/pack-store.test.mjs \
  '		if (!h) return null; // no object storage for this request: a miss
' ''
# F1: the marker list is kept before it is read whole.
mutant "a partial marker list is kept" pack-store.mjs tests/pack-store.test.mjs \
  '		const fresh = new Map();' '		const fresh = new Map(); listing = fresh; last = h.of;'
# F2: a fetch that ends after its request is still stored (into the next turn's object).
mutant "a late fetch is stored" remote-packs.mjs tests/pack-store.test.mjs \
  "					if (mine !== epoch) throw new Error(pk.name + ': its request ended before the fetch did');
					localWrite(pk, bytes);" "					localWrite(pk, bytes);"
# F2: the cron leg does not bind the alarm object inside the lock.
mutant "the cron leg binds no handle" index/cron.mjs tests/cron-area.test.mjs \
  '		if (frame && frame.ctx) bindPackStorage(x.packs, frame.ctx);' '		if (false) bindPackStorage(x.packs, frame.ctx);'
# F2: the object request binds the handle outside the PHP lock again.
mutant "the request binds outside the lock" index/object-request.mjs tests/packs.test.mjs \
  '	mailState.objStorage = this.ctx.storage;' '	bindPackStorage(packs, this.ctx); mailState.objStorage = this.ctx.storage;'

if [ "$fails" -ne 0 ]; then echo "pack-store-mutations: $fails failure(s)"; exit 1; fi
echo "pack-store-mutations: all mutants red"
