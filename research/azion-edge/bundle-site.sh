#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -lt 2 ] || [ "$#" -gt 3 ] || [ ! -f "$1" ] || [ ! -d "$2" ]; then
  echo "Usage: $0 <WordPress-only site.zip> <private-output-directory> [asset-url]" >&2
  exit 2
fi
archive="$(cd "$(dirname "$1")" && pwd -P)/$(basename "$1")"
output=$(cd "$2" && pwd -P)
cd "$(dirname "$0")/../.."
root=$PWD
. runtime/engine.sh
. runtime/engine.lock
export PF_ENGINE_CACHE="$output/engine"
engine_resolve
cp "$PF_ENGINE_JS" "$output/php-loader.mjs"
python3 - "$archive" "$output/site-config.mjs" "$LEAN_BASE_URL/$LEAN_WASM_ASSET" "$LEAN_WASM_SHA256" "${3:-}" <<'PY'
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
archive, output, wasm_url, wasm_hash, site_url = sys.argv[1:]
site_bytes = Path(archive).read_bytes()
config = {
    "siteBase64": "" if site_url else base64.b64encode(site_bytes).decode(),
    "siteUrl": site_url,
    "siteHash": hashlib.sha256(site_bytes).hexdigest(),
    "wasmUrl": wasm_url,
    "wasmHash": wasm_hash,
    "wooUrl": "https://downloads.wordpress.org/plugin/woocommerce.11.2.1.zip",
    "wooHash": "5317434cb381b5fdc7c1dd6ee258324f08c390976aaf8d1199f2a0e9a3ab8586",
}
woo_archive = os.environ.get("PF_AZION_WOO_ARCHIVE")
woo_url = os.environ.get("PF_AZION_WOO_URL")
if woo_archive or woo_url:
    if not woo_archive or not woo_url or not woo_url.startswith("https://"):
        raise SystemExit("Set both the WooCommerce archive and its HTTPS URL")
    config["wooUrl"] = woo_url
    config["wooHash"] = hashlib.sha256(Path(woo_archive).read_bytes()).hexdigest()
Path(output).write_text("export const config = " + json.dumps(config) + ";\n")
PY
cat > "$output/node-only.mjs" <<'NODE_ONLY'
throw new Error('The Azion site requires the web host');
NODE_ONLY
npm_config_cache="$output/npm-cache" npm exec --yes --package=esbuild@0.28.2 -- esbuild \
  research/azion-edge/sqlite-site.mjs --bundle --format=esm --platform=browser --minify \
  --loader:.php=text "--banner:js=$(cat research/azion-edge/web-file.js)" \
  --log-override:duplicate-object-key=silent \
  "--alias:worker_threads=$output/node-only.mjs" "--alias:events=$output/node-only.mjs" \
  "--alias:pagefeather-probe-loader=$output/php-loader.mjs" \
  "--alias:pagefeather-probe-config=$output/site-config.mjs" \
  "--alias:@php-wasm/universal=$root/runtime/node_modules/@php-wasm/universal/index.js" \
  "--outfile=$output/site.mjs"
