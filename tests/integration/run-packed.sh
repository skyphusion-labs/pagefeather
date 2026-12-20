#!/bin/bash
# Pack once and run the independent Deno comparison outside the checkout.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/pf-integration.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/state" "$scratch/install"
cd "$root"
npm pack --ignore-scripts --pack-destination "$scratch" --silent > "$scratch/archive-name"
archive="$scratch/$(cat "$scratch/archive-name")"
node --input-type=module - "$archive" <<'JS'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const archive = process.argv[2];
console.log(JSON.stringify({ revision: process.env.GITHUB_SHA || null,
  version: JSON.parse(readFileSync('package.json')).version,
  sha256: createHash('sha256').update(readFileSync(archive)).digest('hex'),
  node: process.version }));
JS
npm install --prefix "$scratch/install" --cache "$scratch/cache" --offline --ignore-scripts --no-audit --no-fund "$archive"
export PF_PACKED_ENTRY="$scratch/install/node_modules/pagefeather/bin/pagefeather.mjs"
export PF_PACKED_CWD="$scratch/state"
PF_PACKED_CWD=$(cd "$PF_PACKED_CWD" && pwd -P)
export PF_PACKED_CWD
PF_PACKED_ENTRY=$(cd "$(dirname "$PF_PACKED_ENTRY")" && pwd -P)/pagefeather.mjs
export PF_PACKED_ENTRY
export PF_TEST_NODE
PF_TEST_NODE=$(command -v node)
deno --version
test_file=${1:?pass the packed parity test path}
deno test -A "$root/$test_file"

for host in local container worker bunny; do
  deno run -A "$root/tests/integration/status-parity.mjs" "$scratch" "$PF_TEST_NODE" "$host"
done
