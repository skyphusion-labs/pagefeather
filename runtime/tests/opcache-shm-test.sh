#!/bin/bash
# Test of opcache-shm.py, the #610 shared-memory reading. Synthetic /_mem JSON and dump
# zips; no wrangler. Also the wiring of opcache-shm.sh and the unchanged runtime default.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
PY="$HERE/opcache-shm.py"
SH="$HERE/opcache-shm.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/opcache-shm-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
IDX="$T/engine.js"; sh "$HERE/engine-src.sh" > "$IDX"
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }

python3 -I -c '
import json, zipfile, sys
mem48 = {"bootMs": {}, "wasmMemoryBytes": 118816768, "ini": {
  "opcache": "1", "mc": "48", "fco": "0", "cached": 1314,
  "mem": {"used_memory": 50330272, "free_memory": 1376, "wasted_memory": 0},
  "lb": {"split_scripts": 1314, "lazy_scripts": 0, "eager_scripts": 0, "body_bytes": 31457280}
}}
mem128 = {"bootMs": {}, "wasmMemoryBytes": 180617216, "ini": {
  "opcache": "1", "mc": "128", "fco": "0", "cached": 2079,
  "mem": {"used_memory": 69793219, "free_memory": 64451837, "wasted_memory": 0},
  "lb": {"split_scripts": 2079, "lazy_scripts": 0, "eager_scripts": 0, "body_bytes": 44040192}
}}
json.dump(mem48, open(sys.argv[1] + "/mem48.json", "w"))
json.dump(mem128, open(sys.argv[1] + "/mem128.json", "w"))
z = zipfile.ZipFile(sys.argv[1] + "/dump2078.zip", "w")
for i in range(2078):
    z.writestr("h/wordpress/wp-includes/f%d.php.bin" % i, "x")
z.writestr("h/internal/eval.php.bin", "x")
z.writestr("h/wordpress/wp-runtime.php.bin", "x")
z.close()
' "$T"

run() { python3 -I "$PY" "$@" > "$T/out" 2>"$T/err"; echo $?; }

check "48 MB against a 2,078-file dump: fallbacks 765 (dump skips wp-runtime.php.bin)" "$(run "$T/mem48.json" "$T/dump2078.zip")" 0
j() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$T/out" "$1"; }
check "  cached 1314" "$(j cached)" 1314
check "  dump_bins 2078 (eval.php.bin and wp-runtime.php.bin skipped)" "$(j dump_bins)" 2078
check "  fallbacks 765" "$(j fallbacks)" 765
check "  shm_full 1 (free under 1 MiB)" "$(j shm_full)" True
check "  wasm_mib_round 113" "$(j wasm_mib_round)" 113
check "  split_scripts 1314" "$(j split_scripts)" 1314

check "128 MB against a dump one file short of cached: fallbacks 0 (not full)" "$(run "$T/mem128.json" "$T/dump2078.zip")" 0
check "  dump_bins 2078" "$(j dump_bins)" 2078
check "  cached 2079" "$(j cached)" 2079
check "  fallbacks 0" "$(j fallbacks)" 0
check "  shm_full 0" "$(j shm_full)" False
check "  shm_used_mib 66.56" "$(j shm_used_mib)" 66.56

check "no dump: fallbacks is null, exit 0" "$(run "$T/mem48.json")" 0
check "  dump_bins null" "$(j dump_bins)" None
check "  fallbacks null" "$(j fallbacks)" None

check "usage: exit 2" "$(run)" 2
check "missing mem: exit 1" "$(run "$T/missing.json")" 1
check "malformed ini: exit 1" "$(printf '%s\n' '{"ini":{}}' > "$T/bad.json"; run "$T/bad.json")" 1

# Extra fields from the runner (e2e wall time, engine hashes) merge through OPCACHE_SHM_EXTRA.
OPCACHE_SHM_EXTRA='{"e2e_s":321,"commit":"abc"}' python3 -I "$PY" "$T/mem48.json" "$T/dump2078.zip" > "$T/extra.json"
check "extra e2e_s merges" "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["e2e_s"])' "$T/extra.json")" 321
check "extra does not drop fallbacks" "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["fallbacks"])' "$T/extra.json")" 765

# Wiring: the runner is the issue's method, and it does not change the default.
check "opcache-shm.sh empties opcache.zip" "$(grep -c 'zipfile.ZipFile('\''build/opcache.zip'\'', '\''w'\'')' "$SH")" 1
check "opcache-shm.sh sets PHP_INI memory_consumption" "$(grep -c 'opcache.memory_consumption' "$SH")" 1
check "opcache-shm.sh runs e2e.sh" "$(grep -c '^\./e2e.sh ' "$SH")" 1
check "opcache-shm.sh reads /_mem" "$(grep -c '/_mem"' "$SH")" 1
check "opcache-shm.sh dumps the file cache" "$(grep -c '/_opcache-dump"' "$SH")" 1
check "opcache-shm.sh pins local creds" "$(grep -c 'local_creds' "$SH")" 1
check "opcache-shm.sh turns PHP_RECYCLE off" "$(grep -c 'PHP_RECYCLE:off' "$SH")" 1
# #610: the size follows the site (opcache-size.mjs): a store's build renders OPCACHE_MC = "64"; every other site keeps 48.
check "engine boot takes memory_consumption from opcacheMemoryMib" "$(grep -Fc "opcache.memory_consumption': opcacheMemoryMib(ctx.env, remoteOn() ? OPCACHE_REMOTE : null)" "$IDX")" 1
check "a non-store site's default memory_consumption stays 48" "$(node --input-type=module -e "import { opcacheMemoryMib } from '$HERE/../opcache-size.mjs'; console.log(opcacheMemoryMib({}) === '48' ? 1 : 0)")" 1

# #610, the priming gate: --require-fit exits 3 when the primed set no longer fits shared memory (its red case), 0 when it fits.
check "--require-fit, 48 MB full against a 2,078-file dump: exit 3 (the set does not fit)" "$(run "$T/mem48.json" "$T/dump2078.zip" --require-fit)" 3
check "  the row is still printed (fallbacks 765)" "$(j fallbacks)" 765
check "  and the refusal names the cause" "$(grep -c 'ships the overflow whole' "$T/err")" 1
check "--require-fit, full and no dump: exit 3 (fullness alone refuses)" "$(run "$T/mem48.json" --require-fit)" 3
check "--require-fit, 128 MB with 61 MiB free: exit 0 (the set fits)" "$(run "$T/mem128.json" "$T/dump2078.zip" --require-fit)" 0
check "no --require-fit, 48 MB full: exit 0 (the reading stays a report)" "$(run "$T/mem48.json" "$T/dump2078.zip")" 0
# The priming default (engine.sh engine_prime_mib): only a lazy-body engine (lean) primes big; npm and custom engines print nothing.
ES="$HERE/../engine.sh"
check "engine_prime_mib lean is 128" "$(bash -c '. "$1"; engine_prime_mib lean' _ "$ES")" 128
check "engine_prime_mib npm is empty (the eager zips are unchanged)" "$(bash -c '. "$1"; engine_prime_mib npm' _ "$ES")" ""
check "engine_prime_mib of no engine is empty" "$(bash -c '. "$1"; engine_prime_mib' _ "$ES")" ""
# Wiring of opcache.sh: the default, an explicit size wins, the gate runs before the dump is kept.
OS="$HERE/../opcache.sh"
check "opcache.sh defaults PRIME_OPCACHE_MB from engine_prime_mib" "$(grep -Fc 'PRIME_OPCACHE_MB=${PRIME_OPCACHE_MB:-$(engine_prime_mib "$PF_ENGINE_NAME")}' "$OS")" 1
check "opcache.sh gates the fit with --require-fit" "$(grep -c 'tests/opcache-shm.py build/opcache-fit.json build/opcache.zip.new --require-fit' "$OS")" 1
check "opcache.sh runs the gate before it keeps the dump" "$(awk '/--require-fit/ {g=NR} /^mv build\/opcache.zip.new build\/opcache.zip/ {m=NR} END {print (g && m && g < m) ? 1 : 0}' "$OS")" 1
check "opcache.sh gates only a lazy-body engine" "$(grep -c 'if \[ -n "$(engine_prime_mib "$PF_ENGINE_NAME")" \]; then' "$OS")" 1

echo "$fails failing case(s)"
[ "$fails" = 0 ]
