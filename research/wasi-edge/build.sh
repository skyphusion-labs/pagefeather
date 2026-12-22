#!/bin/bash
# Build the research component using the toolchain described in README.md.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=${1:?usage: build.sh OUTPUT_DIRECTORY [--embed WORDPRESS_FIXTURE]}
shift
fixture=
if [ "$#" -ne 0 ]; then
    if [ "$#" -ne 2 ] || [ "$1" != --embed ] || { [ ! -f "$2/boot.php" ] && [ ! -f "$2/wp-assets-only" ]; }; then
        echo "usage: build.sh OUTPUT_DIRECTORY [--embed WORDPRESS_FIXTURE]" >&2
        exit 2
    fi
    fixture=$(cd "$2" && pwd)
    : "${WASI_VFS:?set WASI_VFS to the wasi-vfs executable}"
    : "${WASI_VFS_LIB:?set WASI_VFS_LIB to libwasi_vfs.a}"
    : "${WASM_TOOLS:?set WASM_TOOLS to the wasm-tools executable}"
    : "${WASI_REACTOR_ADAPTER:?set WASI_REACTOR_ADAPTER to the Preview 1 reactor adapter}"
fi
: "${WASI_SDK:?set WASI_SDK to the unpacked WASI SDK}"
: "${PHP_WASI_SDK:?set PHP_WASI_SDK to the unpacked PHPX WASI SDK}"
: "${WIT_BINDGEN:?set WIT_BINDGEN to the wit-bindgen executable}"
: "${WASI_HTTP_WIT:?set WASI_HTTP_WIT to the wasi-http wit directory}"

: "${WORDPRESS_ARCHIVE:?set WORDPRESS_ARCHIVE to the ZIP pinned by runtime/build.sh}"

mkdir -p "$out"
http_wit=$WASI_HTTP_WIT
host_options=()
component_kind=normal
if [ -n "$fixture" ] && { [ -f "$fixture/wordpress/wp-content/mu-plugins/pf-conformance-throwaway.php" ] || [ -f "$fixture/wp-assets-only" ]; }; then
    if [ "${CONFORMANCE:-}" != on ] || [ "${THROWAWAY:-}" != 1 ]; then
        echo "Refusing a throwaway marker outside a conformance build" >&2
        exit 2
    fi
    host_options+=(-DPF_WASI_CONFORMANCE)
    component_kind=rehearsal
    if [ -f "$fixture/wp-assets-only" ]; then
        component_kind=assets
    fi
fi
if [ "${WASI_SQLITE_SEED_PAGE_DIGESTS:-0}" = 1 ]; then
    if [ -z "$fixture" ]; then
        echo "WASI_SQLITE_SEED_PAGE_DIGESTS requires an embedded SQLite seed" >&2
        exit 2
    fi
    python3 "$here/seed-page-digests.py" "$fixture/fixture.sqlite" "$out/sqlite-seed-page-digests.h"
    host_options+=(-DPF_WASI_SEED_PAGE_DIGESTS)
fi
if [ -n "${WASI_BUILD_ID:-}" ]; then
    if [[ ! "$WASI_BUILD_ID" =~ ^[0-9a-f]{12}$ ]]; then
        echo "WASI_BUILD_ID must contain 12 lowercase hexadecimal digits" >&2
        exit 2
    fi
    host_options+=("-DPF_WASI_BUILD_ID=\"$WASI_BUILD_ID\"")
fi
if [ -n "${FASTEDGE_SECRET_WIT:-}${FASTEDGE_CACHE_WIT:-}" ]; then
    http_wit="$out/fastedge-wit"
    mkdir -p "$http_wit/deps/fastedge"
    cp -R "$WASI_HTTP_WIT/." "$http_wit/"
    printf 'package gcore:fastedge;\n' > "$http_wit/deps/fastedge/package.wit"
    if [ -n "${FASTEDGE_SECRET_WIT:-}" ]; then
        cp "$FASTEDGE_SECRET_WIT" "$http_wit/deps/fastedge/secret.wit"
        host_options+=(-DPF_FASTEDGE_SECRET)
    fi
    if [ -n "${FASTEDGE_CACHE_WIT:-}" ]; then
        cp "$FASTEDGE_CACHE_WIT/cache-sync.wit" "$FASTEDGE_CACHE_WIT/cache-types.wit" "$http_wit/deps/fastedge/"
        host_options+=(-DPF_FASTEDGE_CACHE)
    fi
    awk -v secret="${FASTEDGE_SECRET_WIT:-}" -v cache="${FASTEDGE_CACHE_WIT:-}" '
        { print }
        /^world proxy {/ {
            if (secret != "") print "    import gcore:fastedge/secret;"
            if (cache != "") print "    import gcore:fastedge/cache-sync;"
        }
    ' "$WASI_HTTP_WIT/proxy.wit" > "$http_wit/proxy.wit"
fi
python3 "$here/wordpress.py" pack "$WORDPRESS_ARCHIVE" "$out/php-probe.h"
# PHP's outbound HTTP wrapper ships bindings for the same WASI interfaces.
"$WIT_BINDGEN" c --world proxy --type-section-suffix pagefeather \
    --rename 'wasi:clocks/monotonic-clock@0.2.8=pf_monotonic_clock' \
    --rename 'wasi:io/poll@0.2.8=pf_io_poll' \
    --rename 'wasi:io/error@0.2.8=pf_io_error' \
    --rename 'wasi:io/streams@0.2.8=pf_io_streams' \
    --rename 'wasi:http/types@0.2.8=pf_http_types' \
    --rename 'wasi:http/outgoing-handler@0.2.8=pf_http_outgoing' \
    --out-dir "$out" "$http_wit"

headers="$PHP_WASI_SDK/include/php"
source_files=("$here/http.c" "$here/sqlite-fixture.c" "$out/proxy.c" "$out/proxy_component_type.o")
php_options=("$PHP_WASI_SDK/lib/libphp.a")
pack_dirs=()
if [ -n "${WASI_OPCACHE_SOURCE:-}${WASI_OPCACHE_CACHE:-}${WASI_OPCACHE_PRIME:-}" ]; then
    : "${WASI_OPCACHE_SOURCE:?set WASI_OPCACHE_SOURCE to the pinned PHP/WASI checkout}"
    if [ -z "$fixture" ]; then
        echo "File OPcache requires an embedded fixture" >&2
        exit 2
    fi
    if [ "${WASI_OPCACHE_PRIME:-0}" = 1 ]; then
        if [ -n "${WASI_OPCACHE_CACHE:-}${FASTEDGE_SECRET_WIT:-}${FASTEDGE_CACHE_WIT:-}" ]; then
            echo "The writable OPcache build is for local priming only" >&2
            exit 2
        fi
        host_options+=(-DPF_WASI_OPCACHE_PRIME)
    else
        cache=${WASI_OPCACHE_CACHE:-}
        if [ -n "$cache" ]; then
            python3 "$here/opcache-cache.py" verify "$PHP_WASI_SDK" "$fixture" "$cache"
        else
            cache="$out/opcache-empty"
            mkdir -p "$cache"
            touch "$cache/.pagefeather-cache"
        fi
        pack_dirs+=(--dir "$cache::/pf-cache")
    fi
    bash "$here/build-file-opcache.sh" "$WASI_OPCACHE_SOURCE" "$out"
    host_options+=(-DPF_WASI_OPCACHE)
    php_options=("$out/opcache-wasi.a" "${php_options[@]}" -lwasi-emulated-process-clocks)
fi
if [ -n "${WASI_COMPACT_FILEINFO_SOURCE:-}" ]; then
    source_revision=$(git -C "$WASI_COMPACT_FILEINFO_SOURCE" rev-parse HEAD)
    if [ "$source_revision" != 4dafa96bf68d3b832ec9ebfbd9958980b110edfa ] ||
        ! git -C "$WASI_COMPACT_FILEINFO_SOURCE" diff --quiet HEAD -- ext/fileinfo; then
        echo "WASI_COMPACT_FILEINFO_SOURCE must use unmodified fileinfo sources from PHPX 8.5.9" >&2
        exit 2
    fi
    fileinfo="$WASI_COMPACT_FILEINFO_SOURCE/ext/fileinfo"
    "$WASI_SDK/bin/llvm-ar" p "$PHP_WASI_SDK/lib/libphp.a" apprentice.o > "$out/original-apprentice.o"
    python3 "$here/compact-fileinfo.py" "$out/original-apprentice.o" "$out/pf-fileinfo-data.h"
    cp "$fileinfo/libmagic/apprentice.c" "$out/fileinfo-apprentice.c"
    patch -fs "$out/fileinfo-apprentice.c" "$here/patches/compact-fileinfo.patch"
    "$WASI_SDK/bin/clang" --target=wasm32-wasip2 -O2 -D_GNU_SOURCE \
        -fwasm-exceptions -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false \
        -I"$out" -I"$fileinfo" -I"$fileinfo/libmagic" -I"$PHP_WASI_SDK/include" \
        -I"$headers" -I"$headers/main" -I"$headers/Zend" -I"$headers/TSRM" \
        -c "$out/fileinfo-apprentice.c" -o "$out/fileinfo-apprentice.o"
    source_files+=("$out/fileinfo-apprentice.o")
fi

target=wasm32-wasip2
link_options=(-Wl,--strip-all -o "$out/pagefeather-wasi.wasm")
if [ -n "$fixture" ]; then
    # Pack the core while the filesystem calls still use the Preview 1 ABI.
    # The final artifact exposes the same Preview 2 WASI HTTP interface.
    target=wasm32-wasip1
    link_options=("$here/service-database.c"
        -Wl,--whole-archive "$WASI_VFS_LIB" -Wl,--no-whole-archive
        -Wl,--export-if-defined=__wasi_vfs_rt_init -Wl,--strip-debug
        -o "$out/pagefeather-core.wasm")
    if [ -n "${WASI_VFS_STACK_SIZE:-}" ]; then
        link_options+=("-Wl,-z,stack-size=$WASI_VFS_STACK_SIZE")
    fi
fi

"$WASI_SDK/bin/clang" --target="$target" --no-wasm-opt -mexec-model=reactor -O2 \
    "${host_options[@]}" -D_GNU_SOURCE -fwasm-exceptions -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false \
    -I"$out" -I"$PHP_WASI_SDK/include" -I"$headers" -I"$headers/main" -I"$headers/Zend" -I"$headers/TSRM" \
    "${source_files[@]}" "${php_options[@]}" -lwasi-emulated-signal -lsetjmp -lunwind -ldl -lm \
    "${link_options[@]}"

if [ -n "$fixture" ]; then
    "$WASI_VFS" pack "$out/pagefeather-core.wasm" --dir "$fixture::/pf-site" \
        ${pack_dirs[@]+"${pack_dirs[@]}"} \
        -o "$out/pagefeather-packed-core.wasm"
    "$WASM_TOOLS" component new "$out/pagefeather-packed-core.wasm" \
        --adapt "$WASI_REACTOR_ADAPTER" -o "$out/pagefeather-wordpress.wasm"
    if [ -n "${WASI_BUILD_ID:-}" ]; then
        python3 -I "$here/component_kind.py" "$out/pagefeather-wordpress.wasm" "$component_kind" "$WASI_BUILD_ID"
    fi
    "$WASM_TOOLS" validate "$out/pagefeather-wordpress.wasm"
fi
