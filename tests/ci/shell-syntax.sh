#!/bin/bash
# The "Shell syntax" ci step: bash -n over every tracked shell file. deploy/tests/precheck.sh calls this same script.
set -u
cd "$(dirname "$0")/../.." || exit 1
bad=0
for f in $(git ls-files '*.sh'); do
  bash -n "$f" || bad=1
done
exit "$bad"
