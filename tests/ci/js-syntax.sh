#!/bin/bash
# The "JS syntax" ci step: node --check on the Worker and engine entry files (and runtime/index/*.mjs, #1995). The Workers are ES modules but
# package.json says commonjs, so each is checked as a copy named .mjs. deploy/tests/precheck.sh calls this same script.
set -u
cd "$(dirname "$0")/../.." || exit 1
work=$(mktemp -d "${TMPDIR:-/tmp}/js-syntax.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT
bad=0
for f in research/b1-boot/index.js runtime/index.js runtime/sql-import.js research/c1-woo-container/worker.js research/c1-woo-container/warm.js runtime/index/*.mjs; do
  cp "$f" "$work/check.mjs" && node --check "$work/check.mjs" || { echo "node --check failed: $f"; bad=1; }
done
exit "$bad"
