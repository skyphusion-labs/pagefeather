#!/bin/bash
# The do-migrations check (tests/ci/do-migrations.py, #1812) must pass on the real tree and go
# RED on a planted bad migration, in a copy of the tree, for each destructive key and each
# place a migration lives. A check that cannot fail would read green on the day it matters.
#   tests/ci/do-migrations-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
CHK="$HERE/do-migrations.py"
fails=0
work=$(mktemp -d "${TMPDIR:-/tmp}/do-migrations.XXXXXX")
trap 'rm -rf "$work"' EXIT
check() { if [ "$2" = "$3" ]; then printf '%s\n' "PASS $1"; else printf '%s\n' "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }

run() { python3 -I "$CHK" "$1" > "$work/out" 2>&1; echo $?; }
copy() { # copy <dest>: the files the check reads
  d=$1; mkdir -p "$d/spikes/b2-wordpress" "$d/deploy/provision"
  cp "$ROOT"/spikes/b2-wordpress/wrangler*.toml "$d/spikes/b2-wordpress/"
  for f in deploy/render-conf.sh deploy/a-settings.sh deploy/a-cron.mjs deploy/provision/wrangler-toml.mjs deploy/provision/provision.mjs; do cp "$ROOT/$f" "$d/$f"; done
}

check "the real tree passes" "$(run "$ROOT")" "0"
cat "$work/out"

i=0
bad() { # bad <name> <file> <text to append> <expected fragment>
  i=$((i + 1)); d="$work/t$i"; copy "$d"
  printf '\n%s\n' "$3" >> "$d/$2"
  check "RED: $1" "$(run "$d")" "1"
  check "RED names it: $1" "$(grep -c -F "$4" "$work/out")" "1"
}
bad "deleted_classes PhpRuntime in an env"  spikes/b2-wordpress/wrangler.toml $'[[env.dosql-free.migrations]]\ntag = "v9"\ndeleted_classes = ["PhpRuntime"]' "deleted_classes names PhpRuntime"
bad "deleted_classes PhpRuntime top level"  spikes/b2-wordpress/wrangler.toml $'[[migrations]]\ntag = "v9"\ndeleted_classes = ["PhpRuntime", "X"]' "deleted_classes names PhpRuntime"
bad "renamed_classes from PhpRuntime"       spikes/b2-wordpress/wrangler.toml $'[[env.a-paid-do-lean.migrations]]\ntag = "v9"\nrenamed_classes = [{ from = "PhpRuntime", to = "Other" }]' "renamed_classes names PhpRuntime"
bad "renamed_classes to PhpRuntime"         spikes/b2-wordpress/wrangler.toml $'[[env.do-free.migrations]]\ntag = "v9"\nrenamed_classes = [{ from = "Other", to = "PhpRuntime" }]' "renamed_classes names PhpRuntime"
bad "a renderer that deletes a class"       deploy/render-conf.sh "echo 'deleted_classes = [\"WooCheckout\"]'" "deploy/render-conf.sh"
bad "a renderer that renames a class"       deploy/provision/wrangler-toml.mjs "// renamed_classes = []" "deploy/provision/wrangler-toml.mjs"
i=$((i + 1)); d="$work/t$i"; copy "$d"; mkdir -p "$d/deploy/purge-budget"; cp "$ROOT/deploy/purge-budget/wrangler.template.toml" "$d/deploy/purge-budget/"
printf '\n%s\n' 'deleted_classes = ["PhpRuntime"]' >> "$d/deploy/purge-budget/wrangler.template.toml"
check "RED: a deploy template that deletes a class" "$(run "$d")" "1"
check "RED names it: a deploy template" "$(grep -c -F 'deploy/purge-budget/wrangler.template.toml' "$work/out")" "1"
# A file the check does not read must not turn it green on zero: remove the engine tomls.
d="$work/empty"; copy "$d"; rm "$d"/spikes/b2-wordpress/wrangler*.toml
check "RED: read nothing" "$(run "$d")" "1"

# A deletion of another class (the WooCheckout step in the real file) must stay legal.
check "WooCheckout v2 delete is in the real file" "$(grep -c -F 'deleted_classes = ["WooCheckout"]' "$ROOT/spikes/b2-wordpress/wrangler.toml")" "1"
if [ "$fails" -ne 0 ]; then printf '%s\n' "$fails failing case(s)"; exit 1; fi
printf '%s\n' "all cases pass"
