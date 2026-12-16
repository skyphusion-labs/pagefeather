#!/bin/bash
# Build the Pagefeather PHP CLI and HTTP SAPI for Wasmer WASIX.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../UPSTREAM
. "$here/../UPSTREAM"
out=${1:?usage: engine/wasix/build.sh OUTPUT_DIR}
mkdir -p "$out"
out=$(cd "$out" && pwd)
work=$(mktemp -d "$out/build.XXXXXX")
source="$work/php"
deps="$work/deps"

php_commit=809183b90c6faabe76b67dba36ce9009228aadb7
php_sha256=3d6f997be4e1c92f5321830615dcec99fdea09640cf1516634f8d7ead92c1107
deps_commit=b77ecbede97aba2df32c86eaeb54ff9f5e44f543
deps_sha256=96b1c8cca17a255548d791be509f1dd9973dbb3c547ae3d32482f44cb56725fa

fetch_tree() {
  local project=$1 commit=$2 checksum=$3 dest=$4
  local archive="$dest.tar.gz"
  curl -q --fail --location --silent --show-error --retry 3 \
    "https://codeload.github.com/wasix-org/$project/tar.gz/$commit" --output "$archive"
  printf '%s  %s\n' "$checksum" "$archive" | shasum -a 256 -c
  mkdir "$dest"
  tar -xzf "$archive" -C "$dest" --strip-components=1
}

fetch_tree php "$php_commit" "$php_sha256" "$source"
fetch_tree php-wasix-deps "$deps_commit" "$deps_sha256" "$deps"
cd "$source"
git init -q
grep -Fx "#define PHP_VERSION \"$PHP_VERSION\"" main/php_version.h
# The WASIX fork exposes OPcache startup to statically linked PHP and has a
# different locking setup. Use its startup hunks with the shared patch.
git apply --whitespace=error --exclude=ext/opcache/ZendAccelerator.c "$here/../opcache/pf-lazy-bodies.patch"
git apply --whitespace=error "$here/opcache-startup.patch" "$here/no-fibers.patch"
# The prebuilt SQLite and libxml2 libraries use ICU even without PHP intl.
git apply --whitespace=error "$here/link-icu.patch"

# Use the upstream extension and compiler recipes for this PHP revision.
# Remove extensions outside the lean profile. Keep native curl and MySQL.
export PHP_WASIX_DEPS="$deps"
export WASIXCC_WASM_EXCEPTIONS=legacy WASIXCC_INCLUDE_CPP_SYMBOLS=yes
export WASIX_EXTRA_CONFIGURE_FLAGS="--disable-intl --disable-ftp --disable-igbinary --without-imagick --disable-soap --without-pgsql --without-pdo-pgsql --without-sodium --without-freetype --disable-mbregex --without-tidy"
run_logged() {
  local stage=$1
  shift
  if ! "$@" > "$work/$stage.log" 2>&1; then
    tail -60 "$work/$stage.log" >&2
    printf 'Full log: %s\n' "$work/$stage.log" >&2
    return 1
  fi
}

run_logged fileinfo "$here/../fileinfo/build-db.sh" "$source"
run_logged configure bash wasix-configure-eh-32.sh
run_logged make make -j"${PF_WASIX_BUILD_JOBS:-6}" sapi/cli/php
# Translate the legacy exception instructions emitted by the dependency
# toolchain to the form supported by Wasmer. Preserve WASIX snapshot support.
run_logged wasm-opt wasm-opt -O2 --emit-exnref --all-features --disable-compact-imports \
  --strip-debug --asyncify --pass-arg=asyncify-imports@wasix_32v1.proc_snapshot \
  --pass-arg=asyncify-ignore-indirect --pass-arg=max-func-params@32 \
  sapi/cli/php -o "$work/php.wasm"
mv "$work/php.wasm" "$out/php.wasm"
(cd "$out" && shasum -a 256 php.wasm > SHA256SUMS)
