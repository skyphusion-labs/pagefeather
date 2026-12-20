#!/bin/bash
# The direct-child-only fixture must fail the same grandchild assertion as the real test.
set -euo pipefail
output=$(mktemp "${TMPDIR:-/tmp}/pf-process-control.XXXXXX")
trap 'rm -f "$output"' EXIT
if deno test -A management/fixtures/execution-direct-child-control.mjs >"$output" 2>&1; then
  cat "$output"
  echo "Direct-child control unexpectedly passed" >&2
  exit 1
fi
if ! grep -Fq 'fixture grandchild still alive' "$output"; then
  cat "$output"
  echo "Direct-child control failed for an unexpected reason" >&2
  exit 1
fi
echo "Direct-child control failed on the surviving grandchild as expected"
