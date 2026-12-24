#!/bin/bash
# #4368: deploy.sh's build step for a variant a lean site, in the tree $1. build.mjs runs it with a clean environment.
set -euo pipefail
ROOT=$1
. "$ROOT/deploy/a-settings.sh"
. "$ROOT/deploy/lib/remote-packs.sh"
export VARIANT=a WOO_ACTIVE=1
a_remote_pack_defaults
cd "$ROOT/runtime"
npm ci --silent
./prepare.sh
a_build_primed
