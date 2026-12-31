#!/bin/bash
# Test of opcache-check.py, the floor of a shipped OPcache dump (#313). Synthetic zips; no build.
#   runtime/tests/opcache-check-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd); CHK="$HERE/../opcache-check.py"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
mkzip() { # mkzip <file> <core files> <woo files>
  python3 - "$@" <<'PY'
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1], "w")
for i in range(int(sys.argv[2])): z.writestr("h/wordpress/wp-includes/f%d.php.bin" % i, "x")
for i in range(int(sys.argv[3])): z.writestr("h/wordpress/wp-content/plugins/woocommerce/f%d.php.bin" % i, "x")
z.close()
PY
}
mkzip "$T/unprimed.zip" 620 0      # the fresh-clone dump of 2026-11-12
mkzip "$T/primed.zip" 625 1506     # the primed store dump of 2026-11-12
mkzip "$T/tiny.zip" 50 0
run() { python3 "$CHK" "$@" > "$T/out" 2>&1; echo $?; }
check "a store build (WOO_ACTIVE=1) with no WooCommerce scripts fails" "$(run "$T/unprimed.zip" 1)" 1
check "  and says why" "$(grep -c 'store pages were not primed' "$T/out")" 1
check "a store build with the WooCommerce scripts passes" "$(run "$T/primed.zip" 1)" 0
check "a non-store build (WOO_ACTIVE=0) with no WooCommerce passes" "$(run "$T/unprimed.zip" 0)" 0
check "a dump under the total floor fails, whatever WOO_ACTIVE" "$(run "$T/tiny.zip" 0)" 1
check "the floors are settable" "$(OPCACHE_WOO_MIN=2000 run "$T/primed.zip" 1)" 1
check "a bad WOO_ACTIVE is a usage error" "$(run "$T/primed.zip" yes)" 2
# --staged (#5225): opcache.zip plus the OPcache packs of the build id; each script once; the site packs not at all.
B="$T/build"; mkdir -p "$B/public/_pf/b1" "$B/public/_pf/b2"
mkzip "$B/opcache.zip" 100 0
python3 - "$B/public/_pf" <<'PY'
import sys, zipfile
def pack(path, names):
    with zipfile.ZipFile(path, "w") as z:
        for n in names: z.writestr(n, "x")
woo = ["h/wordpress/wp-content/plugins/woocommerce/f%d.php.bin" % i for i in range(600)]
core = ["h/wordpress/wp-includes/g%d.php.bin" % i for i in range(300)]
pack(sys.argv[1] + "/b1/oc-0.zip", woo + [n + "#h" for n in woo] + [n + ".hot" for n in woo])
pack(sys.argv[1] + "/b1/ocold-1.zip", [n + "#c" for n in woo])
pack(sys.argv[1] + "/b1/boot-0.zip", core)
pack(sys.argv[1] + "/b1/st-0.zip", ["site/wp-content/plugins/woocommerce/s%d.php" % i for i in range(50)])
pack(sys.argv[1] + "/b2/oc-0.zip", ["h/other%d.php.bin" % i for i in range(50)])
PY
check "--staged counts opcache.zip and the packs of the id, each script once" "$(run --staged "$B" b1; cat "$T/out")" "0
1000 400 600 500"
check "--staged: an id with no packs counts opcache.zip alone" "$(run --staged "$B" b3; cat "$T/out")" "0
100 400 0 500"
for bad in ../x .. a/b; do
  check "--staged: the build id '$bad' is not safe as a path: exit 3" "$(run --staged "$B" "$bad")" 3
  check "  and says why" "$(grep -c 'not safe as a path' "$T/out")" 1
done
rm "$B/opcache.zip"
check "--staged: no opcache.zip: exit 3" "$(run --staged "$B" b1)" 3
check "  and says it is not primed" "$(grep -c 'counts as not primed' "$T/out")" 1
[ "$fails" = 0 ] && echo "0 failing case(s)" || { echo "$fails failing case(s)"; exit 1; }
