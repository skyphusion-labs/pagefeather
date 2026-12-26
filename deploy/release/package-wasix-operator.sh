#!/bin/bash
# Package the checked Wasmer operator and its engine as one release asset.
set -euo pipefail
export COPYFILE_DISABLE=1 # macOS tar adds no ._* entries
root=$(cd "$(dirname "$0")/../.." && pwd)
engine=${1:?usage: package-wasix-operator.sh WASIX_BUILD_DIR RELEASE_DIR}
output=${2:?usage: package-wasix-operator.sh WASIX_BUILD_DIR RELEASE_DIR}
if ! [ -s "$engine/php.wasm" ] || ! grep -Exq '[a-f0-9]{64}  php\.wasm' "$engine/SHA256SUMS" \
  || [ "$(wc -l < "$engine/SHA256SUMS")" -ne 1 ]; then
  echo "Expected a WASIX php.wasm build and its SHA256SUMS." >&2
  exit 1
fi
(cd "$engine" && shasum -a 256 -c SHA256SUMS)

stage=$(mktemp -d "${TMPDIR:-/tmp}/pf-wasix-package.XXXXXX")
trap 'rm -rf "$stage"' EXIT
for file in \
  LICENSE \
  deploy/export.sh deploy/import/mysql-login.sh \
  deploy/import/{cancel-emails,check-statement,mysql-prepare,search-replace,transfer-bundle,untar}.py \
  deploy/azure-mysql/site_db.py deploy/lib/mysql_connection.py deploy/onboard/azure-ca.mjs deploy/wfp/grants_check.py \
  research/wasmer-edge/{bundle,deploy-example,diagnostics,firewall,releases,site_transfer,volume,wasmer}.py \
  research/wasmer-edge/{README.md,wasmer.toml} \
  research/theme-redis.php research/theme_redis.py runtime/php/{object-cache,object-cache-js,theme-json-cache}.php \
  research/wasmer-edge/wordpress/{redis,cron,guest-cache,mysql,router,wasmer-policy,wp-config}.php; do
  mkdir -p "$stage/$(dirname "$file")"
  cp "$root/$file" "$stage/$file"
done
mkdir -p "$stage/runtime" "$stage/wasix"
# The deployer reads the release versions and digests as text.
for pin in WP_VERSION WP_SHA1 WOO_VERSION WOO_SHA256; do
  value=$(grep -E "^${pin}=[a-z0-9.]+$" "$root/runtime/build.sh")
  [ "$(printf '%s\n' "$value" | wc -l | tr -d ' ')" -eq 1 ]
  printf '%s\n' "$value" >> "$stage/runtime/build.sh"
done
cp -R "$root/engine/notices/LICENSES" "$stage/"
{
  printf 'Pagefeather WASIX operator\n\n'
  printf 'Pagefeather source and build recipe: https://github.com/skyphusion-labs/pagefeather/tree/%s\n' "$(git -C "$root" rev-parse HEAD)"
  printf 'The inputs below are pinned in engine/wasix/build.sh and engine/wasix/install-linux-toolchain.sh.\n'
  for project in php php-wasix-deps; do
    case "$project" in
      php) key=php_commit ;;
      php-wasix-deps) key=deps_commit ;;
    esac
    commit=$(sed -n "s/^$key=//p" "$root/engine/wasix/build.sh")
    printf 'https://github.com/wasix-org/%s/tree/%s\n' "$project" "$commit"
  done
} > "$stage/SOURCE"
# Scan the operator files before adding the engine. The engine embeds
# file-type signatures, including private-key headers, in libmagic.
bash "$root/tests/ci/tarball-scan.sh" --dir "$stage"
cp "$engine/php.wasm" "$engine/SHA256SUMS" "$stage/wasix/"
mkdir -p "$output"
tar -czf "$output/wasix.operator.tar.gz" -C "$stage" LICENSE LICENSES SOURCE deploy research runtime wasix
