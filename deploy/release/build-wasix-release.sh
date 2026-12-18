#!/bin/bash
# Build the release operator with the same Linux toolchain as the WASIX smoke.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
tools=${1:?usage: build-wasix-release.sh TOOL_DIR ENGINE_DIR RELEASE_DIR}
build=${2:?usage: build-wasix-release.sh TOOL_DIR ENGINE_DIR RELEASE_DIR}
release=${3:?usage: build-wasix-release.sh TOOL_DIR ENGINE_DIR RELEASE_DIR}
bash "$root/engine/wasix/install-linux-toolchain.sh" "$tools"
tools=$(cd "$tools" && pwd)
export PATH="$tools/bin:$tools/binaryen/bin:$tools/wasmer/bin:$PATH"
export WASIXCC_LLVM_LOCATION="$tools/llvm" WASIXCC_SYSROOT_PREFIX="$tools/sysroots"
export WASIXCC_BINARYEN_LOCATION="$tools/binaryen" PF_WASIX_BUILD_JOBS=4
bash "$root/engine/wasix/build.sh" "$build"
bash "$root/engine/wasix/verify.sh" "$build/php.wasm"
bash "$root/deploy/release/package-wasix-operator.sh" "$build" "$release"
