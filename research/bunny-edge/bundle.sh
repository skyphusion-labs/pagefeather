#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
  echo "Usage: $0 <existing-private-output-directory>" >&2
  exit 2
fi
output=$(cd "$1" && pwd -P)
cd "$(dirname "$0")/../.."
tools="$output/tools"
mkdir -p "$tools"
cp research/bunny-edge/package.json research/bunny-edge/package-lock.json "$tools/"
env -u BUNNYNET_API_KEY npm ci --prefix "$tools" --ignore-scripts --no-audit --no-fund
"$tools/node_modules/.bin/esbuild" \
  research/bunny-edge/wordpress.mjs research/bunny-edge/prepare-fixture.mjs \
  --bundle --format=esm --minify '--external:npm:*' '--external:node:*' --external:events \
  --loader:.php=text --log-override:duplicate-object-key=silent \
  --out-extension:.js=.mjs --outdir="$output"
