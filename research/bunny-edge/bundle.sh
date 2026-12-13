#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
  echo "Usage: $0 <existing-private-output-directory>" >&2
  exit 2
fi
output=$(cd "$1" && pwd -P)
cd "$(dirname "$0")/../.."
npm exec --yes --package=esbuild@0.28.2 -- esbuild   research/bunny-edge/wordpress.mjs research/bunny-edge/prepare-fixture.mjs   --bundle --format=esm --minify '--external:npm:*' '--external:node:*' --external:events   --loader:.php=text --log-override:duplicate-object-key=silent   --out-extension:.js=.mjs --outdir="$output"
