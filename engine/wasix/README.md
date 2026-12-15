# Pagefeather engine for WASIX

This experimental target builds the pinned PHP version for Wasmer. It
uses the WASIX PHP CLI and built-in HTTP server. It links Pagefeather's
lazy-body OPcache patch statically and uses the shared trimmed fileinfo database. The WASIX fork has a separate
OPcache startup path, so `opcache-startup.patch` supplies those hunks.

The build uses native PHP MySQL and curl extensions for database and HTTP
access, and PDO SQLite for local databases. Host mounts and sockets are
provided by WASIX. The Worker and Deno JavaScript bridge modules and the
existing OPcache archives require their own builds. Prime a WASIX cache
from the WASIX binary.

## Build and verify locally

Install the toolchain below and put its programs on `PATH`.

| Tool | Version used |
| --- | --- |
| wasixcc | 0.4.7 |
| WASIX LLVM | 21.1.206 |
| WASIX sysroot | v2026-07-03.1 |
| Binaryen | 132 |
| Wasmer | 7.6.0 |
| Autoconf, Bison, re2c | 2.73, 3.8.2, 4.6 |

Set `WASIXCC_LLVM_LOCATION` and `WASIXCC_SYSROOT_PREFIX` if the
toolchain is outside its default directories. The build also uses Git,
curl, Make, pkg-config, Python 3 and shasum. It verifies the PHP and extension
dependency archives before unpacking them.

```sh
engine/wasix/build.sh /tmp/pagefeather-wasix
engine/wasix/verify.sh /tmp/pagefeather-wasix/php.wasm
```

The build puts its logs under the output directory. It writes
`php.wasm` and `SHA256SUMS` after linking. Verification checks the
PHP version, required extensions, the fileinfo database, and a SQLite query. It also runs
the shared lazy-body file-cache suite in Wasmer.

The [experimental Wasmer deployment](../../research/wasmer-edge/README.md)
uses this artifact for WordPress and WooCommerce on Azure MySQL.
