#!/bin/bash
# Run the engine checks locally with Wasmer.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../UPSTREAM
. "$here/../UPSTREAM"
wasm=${1:?usage: engine/wasix/verify.sh PHP_WASM}
wasm_dir=$(cd "$(dirname "$wasm")" && pwd)
PF_WASIX_WASM="$wasm_dir/$(basename "$wasm")"
export PF_WASIX_WASM
work=$(mktemp -d "${TMPDIR:-/tmp}/pf-wasix-check.XXXXXX")
trap 'rm -rf "$work"' EXIT
export PF_WASIX_CHECK_DIR="$work"
cat > "$work/php" <<'RUN'
#!/bin/bash
exec wasmer run --volume "$PF_WASIX_CHECK_DIR:$PF_WASIX_CHECK_DIR" "$PF_WASIX_WASM" -- "$@"
RUN
chmod +x "$work/php"
# shellcheck disable=SC2016
"$work/php" -n -r '
    if (PHP_VERSION !== $argv[1]) {
        fwrite(STDERR, "Unexpected PHP version: " . PHP_VERSION . "\n");
        exit(1);
    }
    foreach (["curl", "fileinfo", "gd", "mbstring", "mysqli", "openssl", "pdo_mysql",
              "pdo_sqlite", "Zend OPcache", "zip", "zlib"] as $extension) {
        if (!extension_loaded($extension)) {
            fwrite(STDERR, "Missing PHP extension: " . $extension . "\n");
            exit(1);
        }
    }
    if (ini_get("opcache.pagefeather_lazy_load") === false) {
        fwrite(STDERR, "Missing Pagefeather lazy-body OPcache setting\n");
        exit(1);
    }
    $db = new PDO("sqlite::memory:");
    if ((int) $db->query("SELECT 17 * 19")->fetchColumn() !== 323) {
        exit(1);
    }
    $mime = new finfo(FILEINFO_MIME_TYPE);
    if ($mime->buffer("GIF89a\x01\x00\x01\x00\x80\x00\x00") !== "image/gif"
        || $mime->buffer("<?php echo 323;") !== "text/x-php"
        || $mime->buffer("SQLite format 3\0" . str_repeat("\0", 4096)) !== "application/octet-stream") {
        fwrite(STDERR, "Unexpected fileinfo result from the Pagefeather database\n");
        exit(1);
    }
    try {
        (new Fiber(static function () {}))->start();
        fwrite(STDERR, "Unexpected Fiber support\n");
        exit(1);
    } catch (Error $error) {
        if ($error->getMessage() !== "Fibers are not supported on this platform") {
            throw $error;
        }
    }
    echo "PHP ", PHP_VERSION, " extensions and SQLite smoke passed\n";
' "$PHP_VERSION"

TMPDIR="$work" bash "$here/../opcache/lazy/run-native.sh" "$work/php" builtin no-fibers
