#!/bin/bash
# Build the research component using the toolchain described in README.md.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=${1:?usage: build.sh OUTPUT_DIRECTORY}
: "${WASI_SDK:?set WASI_SDK to the unpacked WASI SDK}"
: "${PHP_WASI_SDK:?set PHP_WASI_SDK to the unpacked PHPX WASI SDK}"
: "${WIT_BINDGEN:?set WIT_BINDGEN to the wit-bindgen executable}"
: "${WASI_HTTP_WIT:?set WASI_HTTP_WIT to the wasi-http wit directory}"

: "${WORDPRESS_ARCHIVE:?set WORDPRESS_ARCHIVE to the ZIP pinned by runtime/build.sh}"

mkdir -p "$out"
python3 "$here/wordpress.py" pack "$WORDPRESS_ARCHIVE" "$out/php-probe.h"
# PHP's outbound HTTP wrapper ships bindings for the same WASI interfaces.
"$WIT_BINDGEN" c --world proxy --type-section-suffix pagefeather \
    --rename 'wasi:clocks/monotonic-clock@0.2.8=pf_monotonic_clock' \
    --rename 'wasi:io/poll@0.2.8=pf_io_poll' \
    --rename 'wasi:io/error@0.2.8=pf_io_error' \
    --rename 'wasi:io/streams@0.2.8=pf_io_streams' \
    --rename 'wasi:http/types@0.2.8=pf_http_types' \
    --rename 'wasi:http/outgoing-handler@0.2.8=pf_http_outgoing' \
    --out-dir "$out" "$WASI_HTTP_WIT"

headers="$PHP_WASI_SDK/include/php"
"$WASI_SDK/bin/clang" --target=wasm32-wasip2 --no-wasm-opt -mexec-model=reactor -O2 -D_GNU_SOURCE -fwasm-exceptions -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false \
    -I"$out" -I"$headers" -I"$headers/main" -I"$headers/Zend" -I"$headers/TSRM" \
    "$here/http.c" "$out/proxy.c" "$out/proxy_component_type.o" \
    "$PHP_WASI_SDK/lib/libphp.a" \
    -lwasi-emulated-signal -lsetjmp -lunwind -ldl -lm \
    -Wl,--strip-all -o "$out/pagefeather-wasi.wasm"
