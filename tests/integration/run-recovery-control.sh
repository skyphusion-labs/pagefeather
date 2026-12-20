#!/bin/bash
# The hosted control skips recovery in a temporary copy of the integration test.
set -euo pipefail
control=$(python3 - <<'PY'
from pathlib import Path
import tempfile

source = Path("tests/integration/operation-recovery-test.mjs")
text = source.read_text()
needle = "operations.recover(300)"
if text.count(needle) != 1:
    raise SystemExit("recovery control anchor missing or ambiguous")
with tempfile.NamedTemporaryFile(mode="w", dir=source.parent, prefix=".recovery-control-",
                                 suffix=".mjs", delete=False) as output:
    output.write(text.replace(needle, "0", 1))
    print(output.name)
PY
)
output=$(mktemp "${TMPDIR:-/tmp}/pf-recovery-control.XXXXXX")
trap 'rm -f "$control" "$output"' EXIT
if node --test "$control" >"$output" 2>&1; then
  cat "$output"
  echo "Recovery control unexpectedly passed" >&2
  exit 1
fi
if ! grep -Fq 'one interrupted operation must be recovered' "$output"; then
  cat "$output"
  echo "Recovery control failed for an unexpected reason" >&2
  exit 1
fi
echo "Skipped-recovery control failed on the interrupted operation as expected"
