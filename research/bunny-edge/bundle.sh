#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ] || [ ! -d "$1" ]; then
  echo "Usage: $0 <existing-private-output-directory> [release-json]" >&2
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
  "--define:BUNNY_RELEASE=${2:-null}" \
  --bundle --format=esm --minify '--external:npm:*' '--external:node:*' --external:events \
  --loader:.php=text --log-override:duplicate-object-key=silent \
  --out-extension:.js=.mjs --outdir="$output"
