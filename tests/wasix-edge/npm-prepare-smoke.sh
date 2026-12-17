#!/bin/bash
# Proof from the packed npm bin with the release archive and a fresh npx directory.
# Only the GitHub asset response is substituted. The actual Python preparation runs.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
archive=$(cd "$(dirname "${1:?usage: npm-prepare-smoke.sh WASIX_OPERATOR_ARCHIVE}")" && pwd)/$(basename "$1")
work=$(mktemp -d "${TMPDIR:-/tmp}/wasmer-npx-smoke.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/empty" "$work/unpack"
name=$(cd "$root" && npm pack --silent --ignore-scripts --pack-destination "$work")
tar -xzf "$work/$name" -C "$work/unpack"
version=$(cat "$root/VERSION")
digest=$(shasum -a 256 "$archive" | cut -d' ' -f1)
printf '{"tag":"v%s","sha256Wasmer":"%s"}\n' "$version" "$digest" > "$work/unpack/package/deploy/provision/bundle-pin.json"
name=$(cd "$work/unpack/package" && npm pack --silent --ignore-scripts --pack-destination "$work")
export npm_config_cache="$work/cache" npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
cat > "$work/asset.mjs" <<'JS'
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
globalThis.fetch = async (url) => {
  assert.match(url, /^https:\/\/github\.com\/skyphusion-labs\/pagefeather\/releases\/download\/v[0-9.]+\/wasix\.operator\.tar\.gz$/);
  return new Response(await readFile(process.env.WASIX_SMOKE_ASSET));
};
JS
cd "$work/empty"
spec="file:$work/$name"
export WASIX_SMOKE_ASSET="$archive" NODE_OPTIONS="--import=$work/asset.mjs"
unset WASMER_TOKEN
args=(--owner smoke --name smoke --admin-email smoke@example.com --managed-mysql --persistent-uploads --prepare-only)
# First show that a substituted download fails before the run directory is created.
echo tampered > "$work/tampered"
if WASIX_SMOKE_ASSET="$work/tampered" npx --offline --yes "$spec" wasmer add rejected "${args[@]}" > "$work/out" 2>&1; then
  echo 'FAIL a tampered Wasmer archive was accepted' >&2
  exit 1
fi
grep -Fq 'download failed its SHA-256 check' "$work/out"
[ ! -e rejected ]
echo 'PASS the packed CLI refused the changed release archive before preparation'

npx --offline --yes "$spec" wasmer add 'private run' "${args[@]}"
node - "$version" <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const run = 'private run';
const config = JSON.parse(fs.readFileSync(run + '/deployment.json', 'utf8'));
assert.equal(config.npm_release, 'v' + process.argv[2]);
assert.equal(config.managed_mysql, true);
assert.equal(config.region, 'fr-roub1');
assert.equal(config.public, false);
assert.equal(config.persistent_uploads, true);
assert.equal(fs.statSync(run + '/credentials.json').mode & 0o777, 0o600);
assert.ok(fs.statSync(run + '/package/php.wasm').size > 8);
assert.ok(fs.existsSync(run + '/package/wordpress/wp-includes/class-wpdb.php'));
assert.ok(!fs.existsSync(run + '/progress.json'));
JS
echo 'PASS the packed CLI assembled a private managed MySQL run from an empty directory'
