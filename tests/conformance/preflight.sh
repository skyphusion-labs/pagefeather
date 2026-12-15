#!/bin/bash
# The offline preflight of a conformance round (#2546). One command, laptop only, no network, no credentials:
#   bash tests/conformance/preflight.sh --plan <plan.json> [--only <job>] [--keep]
# Exits 1 and names each failed check. A window opens only after it exits 0 (docs/engineering/conformance.md).
# Runs under macOS /bin/bash 3.2 and on ubuntu. Needs python3 and shellcheck; a missing tool is a failure, never a skip.
set -u
here=$(cd "$(dirname "$0")" && pwd) || exit 2
command -v python3 >/dev/null 2>&1 || { echo "PREFLIGHT FAILED: python3 is missing"; exit 2; }
exec python3 -I "$here/preflight.py" "$@"
