#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 2 ] || [ ! -d "$2" ]; then
  echo "Usage: $0 <jspi|asyncify> <private-output-directory>" >&2
  exit 2
fi

mode=$1
output=$(cd "$2" && pwd -P)
cd "$(dirname "$0")/../.."
root=$PWD
case "$mode" in
  jspi)
    . runtime/engine.sh
    . runtime/engine.lock
    export PF_ENGINE_CACHE="$output/engine"
    engine_resolve
    loader=$PF_ENGINE_JS
    url="$LEAN_BASE_URL/$LEAN_WASM_ASSET"
    hash=$LEAN_WASM_SHA256
    ;;
  asyncify)
    package="runtime/node_modules/@php-wasm/web-8-3"
    node -e 'if (require(process.argv[1]).version !== "3.1.62") process.exit(1)' "$root/$package/package.json"
    loader="$package/asyncify/php_8_3.js"
    url="https://cdn.jsdelivr.net/npm/@php-wasm/web-8-3@3.1.62/asyncify/8_3_36/php_8_3.wasm"
    hash=474c4dd02f79f2719558fbe8ecbcbeae0580933f465861c9c357b715ca0f59ee
    ;;
  *)
    echo "Expected engine mode jspi or asyncify" >&2
    exit 2
    ;;
esac

cp research/azion-edge/probe.mjs research/azion-edge/engine-probe.mjs "$output/"
cp "$loader" "$output/php-loader.js"
node -e 'const [mode, url, sha256] = process.argv.slice(1); console.log("export const engine = " + JSON.stringify({mode, url, sha256}));' \
  "$mode" "$url" "$hash" > "$output/engine-config.mjs"

# The WEB loader and direct PHP API do not use these Node-only paths.
cat > "$output/node-only.mjs" <<'NODE_ONLY'
throw new Error('The Azion PHP probe requires the web host');
NODE_ONLY

npm_config_cache="$output/npm-cache" npm exec --yes --package=esbuild@0.28.2 -- esbuild \
  "$output/engine-probe.mjs" --bundle --format=esm --platform=browser --minify \
  "--banner:js=$(cat research/azion-edge/web-file.js)" \
  --log-override:duplicate-object-key=silent \
  "--alias:worker_threads=$output/node-only.mjs" "--alias:events=$output/node-only.mjs" \
  "--alias:@php-wasm/universal=$root/runtime/node_modules/@php-wasm/universal/index.js" \
  "--outfile=$output/worker.mjs"
