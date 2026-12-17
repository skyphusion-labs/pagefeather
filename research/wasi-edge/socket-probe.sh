#!/bin/bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=${1:?usage: socket-probe.sh OUTPUT_DIRECTORY}
: "${WASI_SDK:?set WASI_SDK to the unpacked SDK}"
: "${WASI_HTTP_WIT:?set WASI_HTTP_WIT to the wasi-http WIT directory}"
: "${WIT_BINDGEN:?set WIT_BINDGEN to the wit-bindgen executable}"
: "${WASM_TOOLS:?set WASM_TOOLS to the wasm-tools executable}"

mkdir -p "$out/wit"
cp -R "$WASI_HTTP_WIT/." "$out/wit/"
awk '{print} /^world proxy {/ {print "  import wasi:sockets/tcp-create-socket@0.2.8;"}' \
    "$WASI_HTTP_WIT/proxy.wit" > "$out/wit/proxy.wit"
"$WIT_BINDGEN" c --world proxy --out-dir "$out" "$out/wit"
sources=("$here/socket-probe.c" "$out/proxy.c" "$out/proxy_component_type.o")
"$WASI_SDK/bin/clang" --target=wasm32-wasip2 -mexec-model=reactor -O2 \
    -I"$out" "${sources[@]}" -o "$out/control.wasm"
"$WASI_SDK/bin/clang" --target=wasm32-wasip2 -mexec-model=reactor -O2 \
    -I"$out" -DPF_TEST_TCP "${sources[@]}" -o "$out/socket.wasm"
"$WASM_TOOLS" validate "$out/control.wasm"
"$WASM_TOOLS" validate "$out/socket.wasm"
