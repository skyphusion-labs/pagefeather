#!/bin/bash
# build-id.sh (#377): a primed and an unprimed build of one sha must have different ids, or
# deploy/wfp/site update skips the primed one as "already at build" (ggc-test, 2026-11-12).
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
fails=0
check() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: got '$2', want '$3'"; fails=$((fails + 1)); fi; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/wp-content/plugins/woocommerce" "$T/wp-content/themes" "$T/wp-content/mu-plugins"
echo x > "$T/wp-content/plugins/woocommerce/woocommerce.php"
# #771: PHP_ENGINE=npm keeps these cases offline (the default, lean, is fetched: tests/engine-resolve-test.sh);
# a case with an explicit engine pair clears it (PHP_ENGINE=), since npm and a pair together are refused.
id() { env -u BUILD_ID_OVERRIDE -u PLUGINS -u IMPORT_CONTENT -u WOO_ACTIVE -u ENGINE -u PF_ENGINE_JS -u PF_ENGINE_WASM -u WP_CLI_ENDPOINT PHP_ENGINE=npm "$@" "$HERE/build-id.sh" "$T/wp-content"; }
base=$(id)
check "a plain build: the sha (and -dirty in a dirty tree), no suffix" "$(echo "$base" | grep -cE '^[0-9a-f]{12}(-dirty)?$')" 1
check "WOO_ACTIVE=1 adds -wooprimed" "$(id WOO_ACTIVE=1)" "$base-wooprimed"
check "WP_CLI_ENDPOINT=on adds -wpcli" "$(id WP_CLI_ENDPOINT=on)" "$base-wpcli"
check "WP_CLI_ENDPOINT=on and WOO_ACTIVE=1 still ends -wooprimed" "$(id WP_CLI_ENDPOINT=on WOO_ACTIVE=1)" "$base-wpcli-wooprimed"
check "WP_CLI_ENDPOINT unset adds nothing" "$(id)" "$base"
check "WOO_ACTIVE=0 adds nothing" "$(id WOO_ACTIVE=0)" "$base"
check "THE GGC-TEST CASE: primed and unprimed builds of one sha differ" "$([ "$(id WOO_ACTIVE=1)" != "$(id)" ] && echo yes || echo no)" yes
c=$(id IMPORT_CONTENT="$T/wp-content" IMPORT_PLUGINS=woocommerce WOO_ACTIVE=1)
check "content inputs and WOO_ACTIVE=1: <sha>-c<8 hex>-wooprimed" "$(echo "$c" | grep -cE "^${base}-c[0-9a-f]{8}-wooprimed$")" 1
cw=$(id WP_CLI_ENDPOINT=on IMPORT_CONTENT="$T/wp-content" IMPORT_PLUGINS=woocommerce WOO_ACTIVE=1)
check "-wpcli sits before the -c<8 hex>-wooprimed tail" "$(echo "$cw" | grep -cE "^${base}-wpcli-c[0-9a-f]{8}-wooprimed$")" 1
check "BUILD_ID_OVERRIDE wins whole" "$(id BUILD_ID_OVERRIDE=x-forced WOO_ACTIVE=1)" x-forced
# #431: the approach-A build carries -a, right after the sha (and -dirty), so the b-dosql and the
# approach-A build of one sha never share an id; the d1 engine and an unset ENGINE add nothing.
check "ENGINE=a adds -a" "$(id ENGINE=a)" "$base-a"
check "ENGINE=a and WOO_ACTIVE=1: <sha>-a-wooprimed" "$(id ENGINE=a WOO_ACTIVE=1)" "$base-a-wooprimed"
check "ENGINE=d1 adds nothing" "$(id ENGINE=d1)" "$base"
check "the a and b-dosql builds of one sha differ" "$([ "$(id ENGINE=a WOO_ACTIVE=1)" != "$(id WOO_ACTIVE=1)" ] && echo yes || echo no)" yes
ca=$(id ENGINE=a IMPORT_CONTENT="$T/wp-content" IMPORT_PLUGINS=woocommerce WOO_ACTIVE=1)
check "the -a marker leaves the -c<8 hex>(-wooprimed) tail that deploy/wfp reads" "$(echo "$ca" | grep -cE "^${base}-a-c[0-9a-f]{8}-wooprimed$")" 1
# #642: a build with another engine (PF_ENGINE_JS and PF_ENGINE_WASM, the lean engine) carries
# -e<8 hex> of the two files, after -a and before -c, so a lean and an npm build of one sha never share
# an id and the -c<8 hex>(-wooprimed) tail deploy/wfp reads stays the tail. npm (unset) adds nothing.
printf 'lean js' > "$T/e1.js"; printf 'lean wasm 1' > "$T/e1.wasm"; printf 'lean wasm 2' > "$T/e2.wasm"
e1=$(id PHP_ENGINE= PF_ENGINE_JS="$T/e1.js" PF_ENGINE_WASM="$T/e1.wasm")
check "an engine pair adds -e<8 hex>" "$(echo "$e1" | grep -cE "^${base}-e[0-9a-f]{8}$")" 1
check "two engines of one sha differ" "$([ "$e1" != "$(id PHP_ENGINE= PF_ENGINE_JS="$T/e1.js" PF_ENGINE_WASM="$T/e2.wasm")" ] && echo yes || echo no)" yes
check "the same engine twice: the same id" "$([ "$e1" = "$(id PHP_ENGINE= PF_ENGINE_JS="$T/e1.js" PF_ENGINE_WASM="$T/e1.wasm")" ] && echo yes || echo no)" yes
ec=$(id PHP_ENGINE= PF_ENGINE_JS="$T/e1.js" PF_ENGINE_WASM="$T/e1.wasm" IMPORT_CONTENT="$T/wp-content" IMPORT_PLUGINS=woocommerce WOO_ACTIVE=1)
check "-e sits before the -c<8 hex>-wooprimed tail" "$(echo "$ec" | grep -cE "^${base}-e[0-9a-f]{8}-c[0-9a-f]{8}-wooprimed$")" 1
check "ENGINE=a with an engine: <sha>-a-e<8 hex>" "$(id PHP_ENGINE= ENGINE=a PF_ENGINE_JS="$T/e1.js" PF_ENGINE_WASM="$T/e1.wasm" | grep -cE "^${base}-a-e[0-9a-f]{8}$")" 1
id PHP_ENGINE= PF_ENGINE_JS="$T/e1.js" > "$T/one.out" 2>&1; rc=$?
check "only one of the pair: refused (exit 2), never a misnamed build" "$rc:$(grep -c 'both or neither' "$T/one.out")" "2:1"
id PHP_ENGINE= PF_ENGINE_JS="$T/e1.js" PF_ENGINE_WASM="$T/missing.wasm" > "$T/miss.out" 2>&1; rc=$?
check "an engine file that is missing: refused (exit 2)" "$rc" 2
# Run the real priming wrapper with offline build and cache stubs. The
# log records the WooCommerce settings each stage actually received.
mkdir -p "$T/prime/build"
cp "$HERE/opcache-a.sh" "$T/prime/"
cat > "$T/prime/port.sh" <<'STUB'
opcache_a_port() { echo 9182; }
STUB
cat > "$T/prime/build.sh" <<'STUB'
#!/bin/bash
printf '%s %s %s\n' "${ENGINE:-d1}" "$WOO" "${WOO_ACTIVE:-unset}" >> build/calls
STUB
cat > "$T/prime/opcache.sh" <<'STUB'
#!/bin/bash
printf 'prime %s\n' "$WOO_ACTIVE" >> build/calls
python3 - <<'ZIP'
from zipfile import ZipFile
with ZipFile('build/opcache.zip', 'w') as cache:
    cache.writestr('root/wordpress/wp-content/db.php.bin', 'D1 drop-in')
    cache.writestr('root/wordpress/index.php.bin', 'shared PHP')
ZIP
STUB
chmod +x "$T/prime/build.sh" "$T/prime/opcache.sh"
prime() {
  : > "$T/prime/build/calls"
  env -u WOO -u WOO_ACTIVE -u ENGINE TRACE=0 "$@" bash "$T/prime/opcache-a.sh" > "$T/prime/out" 2>&1
}
prime WOO_ACTIVE=0; rc=$?
check "a plain approach A site omits WooCommerce in both builds" "$rc:$(paste -sd, "$T/prime/build/calls")" "0:d1 0 0,prime 0,a 0 0"
prime; rc=$?
check "the default still builds and primes a WooCommerce store" "$rc:$(paste -sd, "$T/prime/build/calls")" "0:d1 1 1,prime 1,a 1 1"
prime WOO=1 WOO_ACTIVE=0; rc=$?
check "an explicit inactive WooCommerce bundle keeps its files" "$rc:$(paste -sd, "$T/prime/build/calls")" "0:d1 1 0,prime 0,a 1 0"
prime WOO=0 WOO_ACTIVE=1; rc=$?
check "activation without WooCommerce files is refused before any build" "$rc:$(cat "$T/prime/build/calls")" "2:"
check "build.sh takes its id from build-id.sh" "$(grep -c 'BUILD_ID=$(./build-id.sh "$wp/wp-content")' "$HERE/build.sh")" 1
check "build_dosql passes WOO_ACTIVE to build.sh" "$(grep -c 'WOO_ACTIVE=$woo ./build.sh' "$HERE/../deploy/wfp/lib.sh")" 1
check "build-id.sh hashes the public tree too (a JS-only change, #385 follow-up)" "$(grep -c 'content-id.py "${1:?usage: build-id.sh <wp-content dir>}" build/public/wp-content' "$HERE/build-id.sh")" 1
check "the recorded content id (#379) hashes the same two trees as the build id" "$(grep -c 'content-id.py build/wordpress/wp-content build/public/wp-content' "$HERE/../deploy/wfp/lib.sh")" 1
echo "$fails failing case(s)"
[ "$fails" = 0 ]
