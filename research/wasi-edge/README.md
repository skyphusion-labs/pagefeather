# Standard WASI HTTP research

Can a standard WASI HTTP runtime execute PHP and the WordPress core
without a server process? This experimental component accepts a WASI
Preview 2 HTTP request, starts embedded PHP, and reads four files from
the WordPress archive pinned in `runtime/build.sh`. The PHP probe writes
to an in-memory SQLite database, reads the result, and runs that result
through a WordPress filter.

The probe uses a PHP 8.5.9 SDK to test the host interface. Pagefeather's
pinned PHP build, WordPress bootstrap and routing, durable databases,
and writable media remain outside this probe. No provider
credentials, deployment, or conformance bucket are needed.

## Build and verify

Use the [WASI SDK 33.0 release](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-33),
the [PHP WASI SDK 2.9.8 archive](https://github.com/swoole/phpx/releases/tag/v2.9.8),
[wit-bindgen 0.64.1](https://github.com/bytecodealliance/wit-bindgen/releases/tag/v0.64.1)
and the [WASI HTTP 0.2.8 WIT files](https://github.com/WebAssembly/wasi-http/tree/v0.2.8/wit).
The PHP SDK and the HTTP adapter use the same WASI interfaces. The
generator gives the adapter's C symbols separate names at link time.
The exported interface is `wasi:http/incoming-handler@0.2.8`.

From the repository root, supply paths to the unpacked tools and the
WordPress ZIP. The build checks the ZIP against the runtime pin.

```sh
WASI_SDK="$wasi_sdk" PHP_WASI_SDK="$php_sdk" WIT_BINDGEN="$wit_bindgen" \
  WASI_HTTP_WIT="$wasi_http_wit" WORDPRESS_ARCHIVE="$wordpress_zip" \
  bash research/wasi-edge/build.sh "$out"

wasm-tools validate "$out/pagefeather-wasi.wasm"
python3 research/wasi-edge/smoke.py fastedge "$out/pagefeather-wasi.wasm" --runner "$fastedge_run"
python3 research/wasi-edge/smoke.py spin "$out/pagefeather-wasi.wasm" --runner "$spin"
```

The smoke checks two successful requests and two refused requests
on each host. The FastEdge smoke sets a 1 second execution limit
and a 128 MiB memory limit. The test does not measure peak memory.

## Local result

On December 16, 2026, the same 23,837,295-byte component passed on macOS
arm64 in FastEdge Run 0.23.0 and Spin 4.3.1. PHP reported 8.5.9,
WordPress core reported 7.2, the SQLite query returned 323, and the
WordPress filter returned 324. The component was validated with
wasm-tools 1.264.0. Its SHA-256 was
`d999c14fbf18febb061d5ba6e1fafd689dd789aaa80f6a5017d51b57c7c02e1c`.
