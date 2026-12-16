#!/bin/bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source_dir=${1:?PHP/WASI source checkout required}
out=${2:?Output directory required}
headers="$PHP_WASI_SDK/include/php"

if [ "$(git -C "$source_dir" rev-parse HEAD)" != 4dafa96bf68d3b832ec9ebfbd9958980b110edfa ] ||
    ! git -C "$source_dir" diff --quiet HEAD -- ext/opcache; then
    echo "Use the unmodified PHPX 8.5.9 OPcache sources" >&2
    exit 2
fi

mkdir -p "$out/opcache-source" "$out/opcache-objects"
cp -R "$source_dir/ext/opcache/." "$out/opcache-source/"
patch -fs -d "$out/opcache-source" -p0 < "$here/patches/opcache-file-only.patch"

objects=()
for input in "$out/opcache-source/"*.c; do
    name=$(basename "$input" .c)
    if [ "$name" = shared_alloc_win32 ]; then
        continue
    fi
    object="$out/opcache-objects/$name.o"
    "$WASI_SDK/bin/clang" --target=wasm32-wasip2 -O2 -D_GNU_SOURCE -DHAVE_OPCACHE=1 \
        -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_SIGNAL -DZEND_ENABLE_STATIC_TSRMLS_CACHE=1 \
        -fwasm-exceptions -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false \
        -I"$out/opcache-source" -I"$PHP_WASI_SDK/include" -I"$headers" -I"$headers/main" \
        -I"$headers/Zend" -I"$headers/TSRM" -c "$input" -o "$object"
    objects+=("$object")
done
"$WASI_SDK/bin/llvm-ar" rcs "$out/opcache-wasi.a" "${objects[@]}"
