#!/bin/bash
# Prints the per-case logs that tests/l1-e2e.sh keeps when a case fails (#1851): build/l1-e2e-<label>.log (e2e.sh) and
# build/l1-woo-<label>.log (tests/woo.py), the tail of each in a collapsed group, and the tail of dev.log. The
# opcache-build workflow calls it when l1-e2e.sh fails: a failure line with no output behind it proves nothing.
# Usage: tests/l1-fail-logs.sh [lines]   (from spikes/b2-wordpress; lines per log, default 80). Always exits 0.
cd "$(dirname "$0")/.." || exit 0
n=${1:-80}
found=0
for f in build/l1-e2e-*.log build/l1-woo-*.log; do
  [ -f "$f" ] || continue
  found=$((found + 1))
  echo "::group::$f (last $n lines)"
  tail -n "$n" "$f"
  echo "::endgroup::"
done
[ "$found" -gt 0 ] || echo "l1-fail-logs: no build/l1-*.log found (the case did not get as far as writing one)"
if [ -f dev.log ]; then
  echo "::group::dev.log (last $n lines)"
  tail -n "$n" dev.log
  echo "::endgroup::"
fi
exit 0
