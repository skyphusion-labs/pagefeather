#!/usr/bin/env bash
# Build one arm of the #4380 repeat with this harness, unchanged.
#   ./prepare-arm.sh <clean checkout of the arm> <arm commit sha>
# It copies this directory into the checkout, builds approach A primed with remote packs, puts the ledger
# mu-plugin into site.zip, and proves with check_arm.py that no runtime file differs from the arm's commit.
set -euo pipefail
[ $# = 2 ] || { echo "usage: $0 <checkout> <sha>" >&2; exit 2; }
SRC=$(cd "$(dirname "$0")" && pwd)
ARM=$(cd "$1" && pwd)
SHA=$2
[ "$(git -C "$ARM" rev-parse HEAD)" = "$SHA" ] || { echo "$ARM is not at $SHA" >&2; exit 1; }
[ -z "$(git -C "$ARM" status --porcelain)" ] || { echo "$ARM is not clean" >&2; exit 1; }
mkdir -p "$ARM/research/repeat-4380"
if [ "$SRC" != "$ARM/research/repeat-4380" ]; then
  cp "$SRC"/*.mjs "$SRC"/*.py "$SRC"/*.php "$SRC"/*.sh "$ARM/research/repeat-4380/"
fi
( cd "$ARM" && npm ci --prefix deploy/tools && npm ci --prefix runtime )
( cd "$ARM/runtime" && bash ./prepare.sh )
cd "$ARM/runtime"
# The primed build of approach A: the steps of deploy/a-settings.sh a_build_primed, with the ledger added
# to site.zip before its remote pack is cut.
TRACE=1 WOO=1 WOO_ACTIVE=1 ./opcache-a.sh
python3 -B ../research/repeat-4380/seed.py build/site.zip
python3 -I opcache-remote.py build/opcache.zip build/file-trace.json build/build-id.js
python3 -I site-remote.py build/site.zip build/file-trace.json build/build-id.js
python3 -B ../research/repeat-4380/check_arm.py "$ARM" "$SHA"
